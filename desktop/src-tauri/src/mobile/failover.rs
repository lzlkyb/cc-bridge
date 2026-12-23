//! 主备切换：自建中转为主，Cloudflare 临时地址兜底。只在配置了中转时才有这一层。
//!
//! 两条入口各由一个 `tunnel::spawn_with` 监督、各写各的状态；这里只决定备用要不要开、
//! 对外显示哪一条。备用要向 Cloudflare 申请地址（同一出口 IP 共用额度），地址一变手机
//! 还得重新扫码，所以短暂断线不开它，中转站稳之前也不关它。

use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::watch;

use super::engine::Engine;
use super::reach::Reachability;
use super::tunnel::{self, TunnelCell, TunnelState, TunnelTask};
use crate::state::AppState;

#[derive(Debug, Clone, Copy)]
struct Timing {
    /// 中转不可用满这么久才开备用。
    grace: Duration,
    /// 中转恢复后站稳这么久才切回、关备用。
    stable: Duration,
    tick: Duration,
}

const PRODUCTION: Timing = Timing {
    grace: Duration::from_secs(30),
    stable: Duration::from_secs(60),
    tick: Duration::from_secs(1),
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    Relay,
    Backup,
}

/// 切换的决策部分，时刻由调用方传入。
#[derive(Debug)]
struct Plan {
    timing: Timing,
    relay_ready: bool,
    /// 中转进入现在这个（可用 / 不可用）状态的时刻。
    since: Duration,
    backup_on: bool,
    show: Source,
}

impl Plan {
    fn new(timing: Timing) -> Self {
        Self {
            timing,
            relay_ready: false,
            since: Duration::ZERO,
            backup_on: false,
            show: Source::Relay,
        }
    }

    fn update(&mut self, now: Duration, relay_ready: bool, backup_ready: bool) {
        if relay_ready != self.relay_ready {
            self.relay_ready = relay_ready;
            self.since = now;
        }
        let lasted = now.saturating_sub(self.since);
        if relay_ready {
            if lasted >= self.timing.stable {
                self.backup_on = false;
            }
            // 备用自己都不能用（比如被限流）时，不必等中转站稳才给人用。
            if !self.backup_on || !backup_ready {
                self.show = Source::Relay;
            }
        } else {
            if lasted >= self.timing.grace {
                self.backup_on = true;
            }
            if self.backup_on {
                self.show = Source::Backup;
            }
        }
    }
}

/// 两条入口各自的状态。守卫两个域名都要认：备用在用时，中转恢复与否要靠经它域名进来的
/// 校验请求确认。
#[derive(Clone, Default)]
pub(super) struct Cells {
    pub relay: Arc<TunnelCell>,
    pub backup: Arc<TunnelCell>,
}

pub(super) struct Engines {
    pub relay: Arc<dyn Engine>,
    pub backup: Arc<dyn Engine>,
}

/// `public` 是界面与二维码读的那一格，内容跟着当前显示的那条走。
pub(super) fn spawn(
    state: Arc<AppState>,
    engines: Engines,
    reach: Arc<dyn Reachability>,
    local_port: u16,
    public: Arc<TunnelCell>,
    cells: Cells,
) -> TunnelTask {
    spawn_with(state, engines, reach, local_port, public, cells, PRODUCTION)
}

fn spawn_with(
    state: Arc<AppState>,
    engines: Engines,
    reach: Arc<dyn Reachability>,
    local_port: u16,
    public: Arc<TunnelCell>,
    cells: Cells,
    timing: Timing,
) -> TunnelTask {
    TunnelTask::spawn(move |stop| async move {
        let start = |engine: &Arc<dyn Engine>, cell: &Arc<TunnelCell>, cadence| {
            tunnel::spawn_with(
                Arc::clone(&state),
                Arc::clone(engine),
                Arc::clone(&reach),
                local_port,
                Arc::clone(cell),
                cadence,
            )
        };
        let relay = start(&engines.relay, &cells.relay, tunnel::RELAY_CADENCE);
        let mut backup = None;
        run(&public, &cells, timing, stop, |on| {
            if on && backup.is_none() {
                log::warn!("[mobile] 自建中转一直连不上，启用 Cloudflare 备用地址");
                backup = Some(start(
                    &engines.backup,
                    &cells.backup,
                    tunnel::PRODUCTION_CADENCE,
                ));
            } else if !on {
                if let Some(task) = backup.take() {
                    log::info!("[mobile] 自建中转已恢复，关掉 Cloudflare 备用地址");
                    TunnelTask::stop(task);
                }
            }
        })
        .await;
        relay.stop();
        if let Some(task) = backup {
            task.stop();
        }
    })
}

async fn run(
    public: &TunnelCell,
    cells: &Cells,
    timing: Timing,
    mut stop: watch::Receiver<bool>,
    mut set_backup: impl FnMut(bool),
) {
    let ready = |cell: &TunnelCell| {
        cell.get()
            .is_some_and(|status| status.state == TunnelState::Ready)
    };
    let started = Instant::now();
    let mut plan = Plan::new(timing);
    while !*stop.borrow() {
        plan.update(started.elapsed(), ready(&cells.relay), ready(&cells.backup));
        set_backup(plan.backup_on);
        let shown = match plan.show {
            Source::Relay => &cells.relay,
            Source::Backup => &cells.backup,
        };
        // 刚起来的那条还没写过状态：空着会被当成「手机连接没开」。
        let status = shown.get().unwrap_or_else(|| tunnel::connecting(0, None));
        tunnel::publish(public, Some(status));
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = public.retry_requested() => {
                cells.relay.wake_retry();
                cells.backup.wake_retry();
            }
            _ = tokio::time::sleep(timing.tick) => {}
        }
    }
    tunnel::publish(public, None);
}

#[cfg(test)]
mod tests {
    use super::super::engine::test_support::Scripted;
    use super::super::engine::BoxFuture;
    use super::super::testing::state;
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    const SECOND: Duration = Duration::from_secs(1);

    /// 依次喂 `(第几秒, 中转可用, 备用可用)`，返回每步之后的 `(备用开着, 显示哪条)`。
    fn play(steps: &[(u32, bool, bool)]) -> Vec<(bool, Source)> {
        let mut plan = Plan::new(PRODUCTION);
        steps
            .iter()
            .map(|&(at, relay, backup)| {
                plan.update(SECOND * at, relay, backup);
                (plan.backup_on, plan.show)
            })
            .collect()
    }

    #[test]
    fn a_short_drop_never_opens_the_backup() {
        use Source::Relay;
        assert_eq!(
            play(&[
                (1, true, false),
                (100, false, false),
                (129, false, false),
                (130, true, false),
                (131, false, false),
                (160, false, false),
            ]),
            vec![(false, Relay); 6],
            "每次都不到 30 秒，重新数"
        );
    }

    #[test]
    fn a_long_drop_opens_the_backup_until_the_relay_stood_stable() {
        use Source::{Backup, Relay};
        assert_eq!(
            play(&[
                (0, false, false),
                (30, false, false),
                (40, false, true),
                (50, true, true),
                (109, true, true),
                (110, true, true),
            ]),
            vec![
                (false, Relay),
                (true, Backup),
                (true, Backup),
                (true, Backup),
                (true, Backup),
                (false, Relay),
            ]
        );
    }

    #[test]
    fn a_relay_that_keeps_flapping_does_not_reopen_the_backup_each_time() {
        use Source::Backup;
        assert_eq!(
            play(&[
                (30, false, false),
                (35, false, true),
                (40, true, true),
                (80, false, true),
                (85, true, true),
                (144, true, true),
            ]),
            vec![(true, Backup); 6],
            "每次都没站稳 60 秒，备用一直开着、地址不变"
        );
    }

    #[test]
    fn a_recovered_relay_is_used_at_once_when_the_backup_is_not_usable() {
        use Source::{Backup, Relay};
        assert_eq!(
            play(&[
                (30, false, false),
                (40, true, false),
                (50, true, true),
                (100, true, true)
            ]),
            vec![(true, Backup), (true, Relay), (true, Relay), (false, Relay)],
            "备用后来通了也不再换回去"
        );
    }

    /// 中转域名通不通由开关决定，其余域名一律通。
    struct RelaySwitch(AtomicBool);

    impl Reachability for RelaySwitch {
        fn verify(&self, host: String) -> BoxFuture<'static, Result<(), String>> {
            let ok = host != "pc.m.test" || self.0.load(Ordering::SeqCst);
            Box::pin(async move { ok.then_some(()).ok_or_else(|| "证书不对".into()) })
        }
    }

    async fn wait_host(cell: &TunnelCell, host: &str) {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let now = cell.get();
            if now
                .as_ref()
                .is_some_and(|s| s.state == TunnelState::Ready && s.host.as_deref() == Some(host))
            {
                return;
            }
            assert!(Instant::now() < deadline, "等不到 {host}，现在是 {now:?}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// 长连接通、公网地址却打不开（泛解析或证书坏了）：同样要切到备用，修好后切回。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unreachable_public_address_counts_as_down() {
        let relay = Scripted::new(vec![Scripted::up("pc.m.test")]);
        let backup = Scripted::new(vec![Scripted::up("abc.trycloudflare.com")]);
        let reach = Arc::new(RelaySwitch(AtomicBool::new(false)));
        let public = Arc::new(TunnelCell::default());
        let cells = Cells::default();
        let task = spawn_with(
            state("failover"),
            Engines {
                relay: relay.clone(),
                backup: backup.clone(),
            },
            reach.clone(),
            1,
            Arc::clone(&public),
            cells.clone(),
            Timing {
                grace: Duration::from_millis(50),
                stable: Duration::from_millis(50),
                tick: Duration::from_millis(5),
            },
        );
        wait_host(&public, "abc.trycloudflare.com").await;

        reach.0.store(true, Ordering::SeqCst);
        wait_host(&public, "pc.m.test").await;
        assert_eq!(
            (relay.starts(), backup.starts()),
            (1, 1),
            "中转没有重连、备用只申请过一次"
        );

        task.stop();
        let deadline = Instant::now() + Duration::from_secs(10);
        while [&public, &cells.relay, &cells.backup]
            .iter()
            .any(|cell| cell.get().is_some())
        {
            assert!(Instant::now() < deadline, "停了之后状态要全部撤下");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}
