//! 隧道监督：把「起一条隧道」变成本机常驻的一个外网入口。
//!
//! 库自己会扛短暂掉线（同一条隧道内重连，地址不变）。这里管的是库管不了的三件事：
//! 库的重连预算用完、整条隧道死掉——那时要另起一条，外网地址随之改变；
//! 拿到域名之后先确认它真的能访问到手机入口（可达性校验，见 `reach.rs`），
//! 确认之前不置 `Ready`、不出二维码；
//! 以及起不来的时候按 5 秒 / 15 秒 / 45 秒 / 2 分钟 / 5 分钟（封顶）退避，而不是空转着敲接口；
//! 从没连上过的，档位用完就停下，等用户点「重试」。
//!
//! 决策（[`TunnelPlan`]）不含定时器与网络，时钟由调用方传入，可以完整单测；
//! 任务循环（[`supervise`]）只把定时器接到它上面，让出点全是 `select!`，停止信号永远排在前面。

use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use rand::Rng;
use serde::Serialize;
use tokio::sync::{watch, Notify};

use super::engine::{Engine, Tunnel};
use super::http::audit;
use super::reach::{Reachability, RECHECK_INTERVAL};
use super::runtime::unix_ms;
use crate::state::AppState;

/// 失败后的等待档位（毫秒）：5 秒、15 秒、45 秒、2 分钟，之后封顶 5 分钟。
pub const BACKOFF_MS: [u64; 5] = [5_000, 15_000, 45_000, 120_000, 300_000];
/// 一条隧道活满这么久才算「站稳」。站稳之后断掉，重试从第一档重新数——
/// 否则隔夜的隧道死一次，就要先等 5 分钟才肯试。
pub const STABLE_MS: u64 = 60_000;
/// 手动重试的最短间隔：Cloudflare 按出口 IP 限流，连着点只会让限流更久。
const MANUAL_RETRY_INTERVAL: Duration = Duration::from_secs(30);
/// 每隔这么久看一眼手里的隧道还活着吗。
const TICK: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TunnelState {
    /// 正在申请地址、握手。
    Connecting,
    /// 拿到了外网地址，正在确认它此刻能不能真的访问到；还不能出二维码。
    Verifying,
    /// 外网地址可用。
    Ready,
    /// 起不来或断了，等下一轮重试。
    Retry,
}

/// 桌面端与守卫读的那一份。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub state: TunnelState,
    /// 外网主机名；`Verifying` 与 `Ready` 时有。校验中的域名守卫也要认，校验请求本身要经它进来。
    pub host: Option<String>,
    /// 这条隧道是什么时候确认可用的（毫秒）；只有 `Ready` 时有。设备列表据此判断谁要重扫。
    pub ready_at_ms: Option<i64>,
    /// 下一轮重试或再次确认的时刻（毫秒）；`Retry` 时没有 = 已停止自动重试，
    /// `Verifying` 等下一轮确认时有。
    pub retry_at_ms: Option<u64>,
    /// 已经连续失败几次。
    pub attempt: u32,
    /// 最近一次失败的原因。
    pub last_error: Option<String>,
}

/// 监督任务写、请求线程与桌面快照读的那一格。`None` = 没有在监督（手机连接没开）。
#[derive(Debug, Default)]
pub struct TunnelCell {
    slot: StdMutex<Option<TunnelStatus>>,
    /// 用户点了「重试」：叫醒正在等下一轮的监督任务。
    retry: Notify,
    /// 上一次手动重试的时刻。
    retried_at: StdMutex<Option<Instant>>,
    /// 测试专用：按时间顺序记下每一份**变过的**状态。
    ///
    /// 为什么需要它：监督任务的重试中间态窗口很短（单测把退避压到 10ms / 20ms 一档），
    /// 而测法原本是每 2ms 采样 `get()` 看有没有经过某个状态。全量并行跑、机器一忙，
    /// 采样线程被抢占就会**整个窗口都错过**，然后永远等不到 —— 表现为「10 秒后超时，
    /// 而现在明明是 Ready」。这是测法对调度器做了时序假设，不是被测逻辑有问题。
    /// 记历史之后，断言只关心「发生过没有」，与采样时机无关。
    #[cfg(test)]
    history: StdMutex<Vec<TunnelStatus>>,
}

impl TunnelCell {
    pub fn get(&self) -> Option<TunnelStatus> {
        self.lock().clone()
    }

    /// 不等退避，立刻重新申请外网地址。只在等待重试时有事可做；点得太密时报还要等几秒。
    pub(super) fn retry_now(&self) -> Result<(), String> {
        if self.get().map(|status| status.state) != Some(TunnelState::Retry) {
            return Ok(());
        }
        let mut retried_at = self
            .retried_at
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(at) = *retried_at {
            let left = MANUAL_RETRY_INTERVAL.saturating_sub(at.elapsed());
            if !left.is_zero() {
                return Err(format!(
                    "刚刚重新申请过，请过 {} 秒再试",
                    left.as_secs() + 1
                ));
            }
        }
        *retried_at = Some(Instant::now());
        self.retry.notify_waiters();
        Ok(())
    }

    /// 等到用户点「重试」。
    pub(super) async fn retry_requested(&self) {
        self.retry.notified().await;
    }

    /// 叫醒正在等下一轮的监督任务，不限次数：限次数在 [`Self::retry_now`]。
    pub(super) fn wake_retry(&self) {
        self.retry.notify_waiters();
    }

    /// 此刻守卫该认的域名。`Verifying` 也算：校验请求本身要经它进来。
    pub(super) fn active_host(&self) -> Option<String> {
        self.get()
            .filter(|status| matches!(status.state, TunnelState::Ready | TunnelState::Verifying))
            .and_then(|status| status.host)
    }

    /// 换一份；返回是否真的变了（没变就别惊动桌面端）。
    fn set(&self, status: Option<TunnelStatus>) -> bool {
        let mut slot = self.lock();
        if *slot == status {
            return false;
        }
        #[cfg(test)]
        if let Some(snapshot) = &status {
            self.history
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .push(snapshot.clone());
        }
        *slot = status;
        true
    }

    /// 测试专用：到目前为止**出现过**的所有状态（按时间顺序，只含变化）。
    #[cfg(test)]
    fn history(&self) -> Vec<TunnelStatus> {
        self.history
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }

    /// 立刻撤下状态。停止路径上不等监督任务自己收尾：撤了之后不能再有人拿着旧地址去连。
    pub(super) fn reset(&self) {
        publish(self, None);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<TunnelStatus>> {
        // 锁里只有一次 Option 比较，毒化也只能是别处 panic 的余波；数据本身仍然完整。
        self.slot.lock().unwrap_or_else(|err| err.into_inner())
    }
}

pub(super) fn publish(cell: &TunnelCell, status: Option<TunnelStatus>) {
    if cell.set(status) {
        super::notify_changed();
    }
}

/// 退避参数。生产用 [`PRODUCTION`]；单测传一份缩到毫秒级的。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Backoff {
    /// 每一档等多久；用完最后一档就一直停在它上面。
    pub steps_ms: &'static [u64],
    /// 活满多久算站稳（毫秒）。
    pub stable_ms: u64,
    /// 从没连上过时，档位用完就停。
    pub give_up: bool,
}

pub const PRODUCTION: Backoff = Backoff {
    steps_ms: &BACKOFF_MS,
    stable_ms: STABLE_MS,
    give_up: true,
};

/// 监督的决策部分：下一次失败该往上数一档，还是从头数。
#[derive(Debug, PartialEq, Eq)]
pub struct TunnelPlan {
    backoff: Backoff,
    /// 连续失败次数，决定下一档。
    failures: u32,
    /// 手里这条隧道是什么时候起来的；`None` = 手里没有隧道。
    ready_at_ms: Option<u64>,
    /// 这次开启以来连上过没有。
    connected_once: bool,
}

impl TunnelPlan {
    pub fn new(backoff: Backoff) -> Self {
        assert!(
            !backoff.steps_ms.is_empty(),
            "退避档位至少要有一档，否则失败之后不知道等多久"
        );
        Self {
            backoff,
            failures: 0,
            ready_at_ms: None,
            connected_once: false,
        }
    }

    pub fn failures(&self) -> u32 {
        self.failures
    }

    /// 起来了。失败次数先不清零：清不清，要看它这次活没活稳（见 [`Self::on_lost`]）。
    pub fn on_ready(&mut self, now_ms: u64) {
        self.ready_at_ms = Some(now_ms);
        self.connected_once = true;
    }

    /// 起不来。返回要等多久（毫秒）；`None` = 不再自动重试。
    ///
    /// 从没连上过多半是网络本身不通，试下去也没用；连上过再断的要一直试，
    /// 人在外面时没法回电脑前点「重试」。
    pub fn on_failed(&mut self) -> Option<u64> {
        self.ready_at_ms = None;
        self.failures = self.failures.saturating_add(1);
        let used_up = self.failures as usize > self.backoff.steps_ms.len();
        (!self.backoff.give_up || self.connected_once || !used_up).then(|| self.delay_ms())
    }

    /// 手里那条隧道死了。站稳过的从头数，没站稳的接着往上数。
    pub fn on_lost(&mut self, now_ms: u64) -> Option<u64> {
        let stood_stable = self
            .ready_at_ms
            .is_some_and(|t| now_ms.saturating_sub(t) >= self.backoff.stable_ms);
        if stood_stable {
            self.failures = 0;
        }
        self.on_failed()
    }

    fn delay_ms(&self) -> u64 {
        let last = self.backoff.steps_ms.len() - 1;
        self.backoff.steps_ms[(self.failures.saturating_sub(1) as usize).min(last)]
    }
}

/// 监督任务跑多勤、退避多陡、校验不过隔多久再确认。生产用默认值；单测把它压到毫秒级。
#[derive(Debug, Clone, Copy)]
pub(super) struct Cadence {
    backoff: Backoff,
    tick: Duration,
    recheck: Duration,
}

pub(super) const PRODUCTION_CADENCE: Cadence = Cadence {
    backoff: PRODUCTION,
    tick: TICK,
    recheck: RECHECK_INTERVAL,
};

/// 中转的节奏：先试得勤，短暂断线很快接上；一直不通就放到 5 分钟一次。不停下——备用地址
/// 顶着的时候，全靠它继续试才知道中转恢复了。
pub(super) const RELAY_CADENCE: Cadence = Cadence {
    backoff: Backoff {
        steps_ms: &[1_000, 2_000, 5_000, 15_000, 30_000, 60_000, 300_000],
        stable_ms: STABLE_MS,
        give_up: false,
    },
    ..PRODUCTION_CADENCE
};

enum Phase {
    /// 一次建立尝试在跑。另起一个任务，停止时才能当场掐掉一次卡住的握手。
    Starting(tokio::task::JoinHandle<Result<Arc<dyn Tunnel>, String>>),
    /// 拿到地址之后的一轮可达性校验在跑；`rounds` 是此前失败的轮数。
    Verifying {
        tunnel: Arc<dyn Tunnel>,
        attempt: tokio::task::JoinHandle<Result<(), String>>,
        rounds: u32,
    },
    /// 隧道还活着，但上一轮校验没过：等到这个时刻再校一轮。
    Recheck {
        tunnel: Arc<dyn Tunnel>,
        until: Instant,
        rounds: u32,
        last_error: String,
    },
    Running(Arc<dyn Tunnel>),
    /// 等到这个时刻再试；`None` = 只等用户点「重试」。
    Waiting(Option<Instant>),
}

/// 在跑的监督任务。放开它**不会**停隧道——要停就调 [`TunnelTask::stop`]。
pub(super) struct TunnelTask {
    stop: watch::Sender<bool>,
    _handle: tauri::async_runtime::JoinHandle<()>,
}

impl TunnelTask {
    pub fn spawn<F>(run: impl FnOnce(watch::Receiver<bool>) -> F) -> Self
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let (stop, rx) = watch::channel(false);
        Self {
            stop,
            _handle: tauri::async_runtime::spawn(run(rx)),
        }
    }

    /// 发停止信号。不等任务收尾：退出路径上不能被一次网络握手拖住，任务自己会把状态清掉。
    pub fn stop(self) {
        let _ = self.stop.send(true);
    }
}

/// 起监督任务。`cell` 同时交给运行时：守卫与快照读它，任务写它。
pub(super) fn spawn(
    state: Arc<AppState>,
    engine: Arc<dyn Engine>,
    reach: Arc<dyn Reachability>,
    local_port: u16,
    cell: Arc<TunnelCell>,
) -> TunnelTask {
    spawn_with(state, engine, reach, local_port, cell, PRODUCTION_CADENCE)
}

pub(super) fn spawn_with(
    state: Arc<AppState>,
    engine: Arc<dyn Engine>,
    reach: Arc<dyn Reachability>,
    local_port: u16,
    cell: Arc<TunnelCell>,
    cadence: Cadence,
) -> TunnelTask {
    TunnelTask::spawn(|stop| supervise(state, engine, reach, local_port, cell, stop, cadence))
}

struct Ctx {
    state: Arc<AppState>,
    cell: Arc<TunnelCell>,
    engine: Arc<dyn Engine>,
    reach: Arc<dyn Reachability>,
    local_port: u16,
    cadence: Cadence,
    plan: TunnelPlan,
}

async fn supervise(
    state: Arc<AppState>,
    engine: Arc<dyn Engine>,
    reach: Arc<dyn Reachability>,
    local_port: u16,
    cell: Arc<TunnelCell>,
    mut stop: watch::Receiver<bool>,
    cadence: Cadence,
) {
    let mut ctx = Ctx {
        state,
        cell,
        engine,
        reach,
        local_port,
        cadence,
        plan: TunnelPlan::new(cadence.backoff),
    };
    // 任务还没轮到跑就被叫停（开了又立刻关）：一次建立都不发起。
    if *stop.borrow() {
        publish(&ctx.cell, None);
        return;
    }
    publish(&ctx.cell, Some(connecting(0, None)));
    let mut phase = Phase::Starting(start_attempt(&ctx.engine, local_port));
    loop {
        // 信号可能是在两个分支之间到的：每一轮开头先看一眼。
        if *stop.borrow() {
            break;
        }
        // `step` 接管手里的 phase：返回 `Stop` 时它已在函数末尾放开——放开句柄就是停隧道，
        // 库的 Drop 会通知它名下的连接收尾。
        match step(&mut ctx, &mut stop, phase).await {
            Step::Continue(next) => phase = next,
            Step::Stop => break,
        }
    }
    log::info!("[mobile] 外网入口已停止");
    publish(&ctx.cell, None);
}

enum Step {
    Continue(Phase),
    Stop,
}

async fn step(ctx: &mut Ctx, stop: &mut watch::Receiver<bool>, phase: Phase) -> Step {
    match phase {
        Phase::Starting(mut attempt) => {
            tokio::select! {
                biased;
                _ = stop.changed() => {
                    attempt.abort();
                    Step::Stop
                }
                result = &mut attempt => Step::Continue(finish_attempt(ctx, result).await),
            }
        }
        Phase::Verifying {
            tunnel,
            mut attempt,
            rounds,
        } => {
            tokio::select! {
                biased;
                _ = stop.changed() => {
                    attempt.abort();
                    Step::Stop
                }
                result = &mut attempt => Step::Continue(finish_verify(ctx, tunnel, rounds, result).await),
            }
        }
        Phase::Recheck {
            tunnel,
            until,
            rounds,
            last_error,
        } => {
            tokio::select! {
                biased;
                _ = stop.changed() => return Step::Stop,
                _ = tokio::time::sleep_until(until.into()) => {}
            }
            if !tunnel.is_alive() {
                return Step::Continue(lost_tunnel(ctx, tunnel).await);
            }
            let host = tunnel.host().to_string();
            publish(
                &ctx.cell,
                Some(verifying(
                    host.clone(),
                    rounds,
                    None,
                    Some(last_error.clone()),
                )),
            );
            Step::Continue(Phase::Verifying {
                attempt: start_verify(&ctx.reach, host),
                tunnel,
                rounds,
            })
        }
        Phase::Running(tunnel) => {
            tokio::select! {
                biased;
                _ = stop.changed() => return Step::Stop,
                _ = tokio::time::sleep(ctx.cadence.tick) => {}
            }
            if tunnel.is_alive() {
                return Step::Continue(Phase::Running(tunnel));
            }
            Step::Continue(lost_tunnel(ctx, tunnel).await)
        }
        Phase::Waiting(until) => {
            tokio::select! {
                biased;
                _ = stop.changed() => return Step::Stop,
                _ = ctx.cell.retry.notified() => log::info!("[mobile] 手动重试外网入口"),
                _ = async {
                    match until {
                        Some(at) => tokio::time::sleep_until(at.into()).await,
                        None => std::future::pending().await,
                    }
                } => {}
            }
            let last_error = ctx.cell.get().and_then(|status| status.last_error);
            publish(&ctx.cell, Some(connecting(ctx.plan.failures(), last_error)));
            Step::Continue(Phase::Starting(start_attempt(&ctx.engine, ctx.local_port)))
        }
    }
}

/// 隧道死了或心跳断了：撤下状态、记一次失败并按退避排出下一轮重建。
async fn lost_tunnel(ctx: &mut Ctx, tunnel: Arc<dyn Tunnel>) -> Phase {
    let now = unix_ms();
    log::warn!("[mobile] 外网入口已断开：{}", tunnel.host());
    audit(
        &ctx.state,
        "mobile_tunnel_lost",
        serde_json::json!({ "host": tunnel.host() }),
        true,
        None,
        None,
    )
    .await;
    drop(tunnel);
    let delay = ctx.plan.on_lost(now);
    Phase::Waiting(schedule(ctx, now, delay, "外网入口已断开".into()))
}

fn start_attempt(
    engine: &Arc<dyn Engine>,
    local_port: u16,
) -> tokio::task::JoinHandle<Result<Arc<dyn Tunnel>, String>> {
    let engine = Arc::clone(engine);
    tokio::spawn(async move { engine.start(local_port).await })
}

fn start_verify(
    reach: &Arc<dyn Reachability>,
    host: String,
) -> tokio::task::JoinHandle<Result<(), String>> {
    let reach = Arc::clone(reach);
    tokio::spawn(async move { reach.verify(host).await })
}

async fn finish_attempt(
    ctx: &mut Ctx,
    result: Result<Result<Arc<dyn Tunnel>, String>, tokio::task::JoinError>,
) -> Phase {
    let now = unix_ms();
    match result {
        Ok(Ok(tunnel)) => {
            // 拿到域名还不算可用：先经过一轮可达性校验，确认本机能解析、边缘能打到手机入口，
            // 才置 Ready 并出二维码。见 `reach.rs` 头注释。
            let host = tunnel.host().to_string();
            log::info!("[mobile] 外网入口已分配地址，开始确认可达性：{host}");
            publish(&ctx.cell, Some(verifying(host.clone(), 0, None, None)));
            Phase::Verifying {
                attempt: start_verify(&ctx.reach, host),
                tunnel,
                rounds: 0,
            }
        }
        Ok(Err(message)) => {
            log::warn!("[mobile] 外网入口没有建立：{message}");
            let delay = ctx.plan.on_failed();
            Phase::Waiting(schedule(ctx, now, delay, message))
        }
        // 只有建立尝试被 abort 时才会走到这里，而 abort 只发生在停止路径上——留着它是因为
        // 漏掉这一支会让循环在运行时取消之后变成「永远在连接」。
        Err(e) => {
            let message = format!("建立外网入口的任务异常退出：{e}");
            log::error!("[mobile] {message}");
            let delay = ctx.plan.on_failed();
            Phase::Waiting(schedule(ctx, now, delay, message))
        }
    }
}

async fn finish_verify(
    ctx: &mut Ctx,
    tunnel: Arc<dyn Tunnel>,
    rounds: u32,
    result: Result<Result<(), String>, tokio::task::JoinError>,
) -> Phase {
    let now = unix_ms();
    let host = tunnel.host().to_string();
    let outcome = match result {
        Ok(inner) => inner,
        Err(e) => Err(format!("可达性校验任务异常退出：{e}")),
    };
    match outcome {
        Ok(()) if tunnel.is_alive() => {
            ctx.plan.on_ready(now);
            let status = TunnelStatus {
                state: TunnelState::Ready,
                host: Some(host.clone()),
                ready_at_ms: Some(now as i64),
                retry_at_ms: None,
                attempt: 0,
                last_error: None,
            };
            log::info!("[mobile] 外网入口已建立：{host}");
            audit(
                &ctx.state,
                "mobile_tunnel_ready",
                serde_json::json!({ "host": host }),
                true,
                None,
                None,
            )
            .await;
            publish(&ctx.cell, Some(status));
            Phase::Running(tunnel)
        }
        Ok(()) => lost_tunnel(ctx, tunnel).await,
        Err(_reason) if !tunnel.is_alive() => {
            log::warn!("[mobile] 外网入口校验期间断开：{host}");
            lost_tunnel(ctx, tunnel).await
        }
        Err(reason) => {
            // 域名已经分配、隧道连接也还在，只是此刻还访问不到：不重建隧道、不换域名，
            // 隔一会儿再校一轮。界面据此区分「隧道没建好」与「地址还在生效」。
            let next_rounds = rounds.saturating_add(1);
            let delay_ms = ctx.cadence.recheck.as_millis() as u64;
            log::warn!(
                "[mobile] 外网入口校验失败：{host}：{reason}；{} 毫秒后再次确认",
                delay_ms
            );
            publish(
                &ctx.cell,
                Some(verifying(
                    host,
                    next_rounds,
                    Some(now + delay_ms),
                    Some(reason.clone()),
                )),
            );
            Phase::Recheck {
                tunnel,
                until: Instant::now() + ctx.cadence.recheck,
                rounds: next_rounds,
                last_error: reason,
            }
        }
    }
}

/// 记一次失败并排出下一轮重试，返回要等到哪个时刻；`delay_ms` 为 `None` 就停下。
fn schedule(ctx: &mut Ctx, now_ms: u64, delay_ms: Option<u64>, message: String) -> Option<Instant> {
    // 同一出口 IP 下的多台电脑共用 Cloudflare 的申请额度，随机多等一点，免得同时去申请。
    let delay_ms = delay_ms.map(|ms| ms + rand::thread_rng().gen_range(0..=ms / 4));
    let failures = ctx.plan.failures();
    match delay_ms {
        Some(ms) => log::warn!("[mobile] {ms} 毫秒后第 {failures} 次重试建立外网入口"),
        None => log::warn!("[mobile] 连续 {failures} 次没连上，停止自动重试"),
    }
    let status = TunnelStatus {
        state: TunnelState::Retry,
        host: None,
        ready_at_ms: None,
        retry_at_ms: delay_ms.map(|ms| now_ms + ms),
        attempt: failures,
        last_error: Some(message),
    };
    publish(&ctx.cell, Some(status));
    delay_ms.map(|ms| Instant::now() + Duration::from_millis(ms))
}

pub(super) fn connecting(attempt: u32, last_error: Option<String>) -> TunnelStatus {
    TunnelStatus {
        state: TunnelState::Connecting,
        host: None,
        ready_at_ms: None,
        retry_at_ms: None,
        attempt,
        last_error,
    }
}

/// 拿到域名后、确认可访问之前的状态。`host` 此时就已经给出来：界面要显示「这个地址还在生效」，
/// 守卫也要据此放行校验请求（它经隧道进来时 `Host` 就是这个域名）。`attempt` 是已失败的轮数。
fn verifying(
    host: String,
    rounds: u32,
    retry_at_ms: Option<u64>,
    last_error: Option<String>,
) -> TunnelStatus {
    TunnelStatus {
        state: TunnelState::Verifying,
        host: Some(host),
        ready_at_ms: None,
        retry_at_ms,
        attempt: rounds,
        last_error,
    }
}

/// 真起一条隧道、从外网地址访问本机的手机入口。要联网，默认不跑：
/// `CCBRIDGE_LIVE_TUNNEL=1 cargo test --lib mobile::tunnel::live_tests -- --ignored --nocapture`
#[cfg(test)]
mod live_tests {
    use super::*;

    /// 隧道建好最多要这么久（库的发现超时是 30 秒，两批 HA 连接再加握手）。
    const BRING_UP: Duration = Duration::from_secs(90);
    /// 注册成功之后，边缘还要几秒才肯按新域名转发（实测第一次访问曾被直接断开握手）。
    const EDGE_WARMUP: Duration = Duration::from_secs(45);
    /// 与 Cloudflare 边缘之间的那一跳要过公网；手机入口自己的超时层是 20 秒，客户端放宽一些。
    const REQUEST: Duration = Duration::from_secs(30);

    /// 公网域名能不能打到本机的手机入口：按系统代理设置（reqwest 的默认行为）与直连各试一遍，
    /// 每条路都等到边缘把新域名接好为止。返回第一条走得通的那条路的客户端。
    ///
    /// 这条用例是人工跑的，哪条路不通、为什么不通本身就是要看的输出，所以两边的结果都打印出来。
    async fn reach(host: &str) -> reqwest::Client {
        let url = format!("https://{host}/health");
        let builder = |proxy: bool| {
            let builder = reqwest::Client::builder().timeout(REQUEST);
            if proxy {
                builder
            } else {
                builder.no_proxy()
            }
        };
        for proxy in [true, false] {
            let client = builder(proxy).build().expect("client");
            let deadline = Instant::now() + EDGE_WARMUP;
            let outcome = loop {
                let attempt = match client.get(&url).send().await {
                    Ok(res) if res.status().as_u16() == 200 => break Ok(()),
                    Ok(res) => format!("HTTP {}", res.status().as_u16()),
                    Err(e) => e.to_string(),
                };
                // 连接被断、或边缘说它还没接好这个域名（5xx）：都可能是新域名还没生效，等一下再试。
                if Instant::now() >= deadline {
                    break Err(attempt);
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            };
            let path = if proxy {
                "按系统代理设置"
            } else {
                "直连"
            };
            match outcome {
                Ok(()) => {
                    eprintln!("[live] {path}访问 {url}：HTTP 200");
                    return client;
                }
                Err(text) => eprintln!("[live] {path}访问 {url}：{text}"),
            }
        }
        panic!("公网域名两条路都不通，原因见上面的输出");
    }

    async fn wait_until_ready(state: &Arc<AppState>) -> String {
        let deadline = Instant::now() + BRING_UP;
        loop {
            let status = state.mobile.snapshot(state).await.tunnel;
            if let Some(TunnelStatus {
                state: TunnelState::Ready,
                host: Some(host),
                ..
            }) = status
            {
                return host;
            }
            assert!(
                Instant::now() < deadline,
                "外网入口没有在 {BRING_UP:?} 内建好：{status:?}"
            );
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore]
    async fn real_tunnel_serves_the_mobile_entry_on_its_public_hostname() {
        if std::env::var_os("CCBRIDGE_LIVE_TUNNEL").is_none() {
            eprintln!("skip: set CCBRIDGE_LIVE_TUNNEL=1 to run");
            return;
        }
        let state = super::super::testing::state_with(
            "live",
            Arc::new(super::super::runtime::MobileRuntime::with_engine(Arc::new(
                super::super::engine::QuickTunnelEngine,
            ))),
        );
        // 隧道要跑在 `AppState` 自己的那份运行时里：接口 handler 是从它那里问「当前隧道域名」的。
        state.mobile.start(&state, false).await.expect("start");

        let host = wait_until_ready(&state).await;
        assert!(host.ends_with(".trycloudflare.com"), "主机名形态：{host}");

        let client = reach(&host).await;
        let health = client
            .get(format!("https://{host}/health"))
            .send()
            .await
            .expect("health over the public hostname");
        assert_eq!(health.status(), reqwest::StatusCode::OK);
        assert_eq!(
            health
                .headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "响应头原样穿过隧道"
        );
        let body: serde_json::Value = health.json().await.expect("json");
        assert_eq!(body["service"], "cc-bridge-mobile");
        assert_eq!(body["entry"], "local", "隧道指向的是回环入口");

        let page = client
            .get(format!("https://{host}/pair"))
            .send()
            .await
            .expect("page over the public hostname");
        assert_eq!(page.status(), reqwest::StatusCode::OK);
        let csp = page
            .headers()
            .get("content-security-policy")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        let html = page.text().await.expect("html");
        assert!(
            html.contains("window.CCB"),
            "页面必须是内联好的整站（{} 字节，CSP：{csp}）",
            html.len()
        );
        assert!(
            csp.contains("frame-ancestors 'none'"),
            "CSP 头要原样穿过隧道：{csp}"
        );

        // 方案 §16.2 第 2 条：给远端 AI 用的路径在外网入口上同样不存在。
        for path in ["/mcp", "/mcp/sse", "/transfer"] {
            let res = client
                .get(format!("https://{host}{path}"))
                .send()
                .await
                .expect("get");
            assert_eq!(
                res.status(),
                reqwest::StatusCode::NOT_FOUND,
                "{path} 必须是 404"
            );
        }

        state.mobile.stop().await;
    }
}

#[cfg(test)]
mod tests {
    use super::super::engine::test_support::Scripted;
    use super::super::testing::state;
    use super::*;
    use std::sync::atomic::Ordering;

    fn small() -> Backoff {
        Backoff {
            steps_ms: &[10, 20, 30],
            stable_ms: 1_000,
            give_up: true,
        }
    }

    #[test]
    fn production_curve_is_five_seconds_to_five_minutes() {
        assert_eq!(BACKOFF_MS, [5_000, 15_000, 45_000, 120_000, 300_000]);
        let mut plan = TunnelPlan::new(PRODUCTION);
        assert_eq!(
            std::array::from_fn(|_| plan.on_failed()),
            BACKOFF_MS.map(Some)
        );
        assert_eq!(plan.on_failed(), None, "从没连上过：档位用完就停");
        assert_eq!(plan.on_failed(), None, "手动重试一次仍不通，还是停着");
        assert_eq!(plan.failures(), 7, "次数照实累计");

        plan.on_ready(0);
        assert_eq!(
            plan.on_failed(),
            Some(300_000),
            "连上过的一直重试：人可能在外面，等着它恢复"
        );
    }

    #[test]
    fn a_tunnel_that_stood_stable_resets_the_curve() {
        let mut plan = TunnelPlan::new(PRODUCTION);
        assert_eq!(plan.on_failed(), Some(5_000));
        assert_eq!(plan.on_failed(), Some(15_000));
        plan.on_ready(1_000_000);
        assert_eq!(
            plan.on_lost(1_000_000 + STABLE_MS),
            Some(5_000),
            "站稳过的隧道死了，从第一档重来"
        );
    }

    #[test]
    fn a_tunnel_that_keeps_dying_early_keeps_climbing() {
        let mut plan = TunnelPlan::new(small());
        assert_eq!(plan.on_failed(), Some(10), "第一次失败等 10 毫秒");
        plan.on_ready(100_000);
        assert_eq!(
            plan.on_lost(100_000 + 999),
            Some(20),
            "没站稳（差 1 毫秒）就死：接着上一档数"
        );
        plan.on_ready(200_000);
        assert_eq!(
            plan.on_lost(200_000 + 1_000),
            Some(10),
            "这次站稳了：从头数"
        );
        // 起来了又「起不来」也算没站稳。
        plan.on_ready(300_000);
        assert_eq!(plan.on_failed(), Some(20));
    }

    #[test]
    fn tunnel_state_is_lower_case_on_the_wire() {
        assert_eq!(
            serde_json::to_string(&TunnelState::Ready).unwrap(),
            "\"ready\""
        );
        assert_eq!(
            serde_json::to_string(&TunnelState::Connecting).unwrap(),
            "\"connecting\""
        );
        assert_eq!(
            serde_json::to_string(&TunnelState::Verifying).unwrap(),
            "\"verifying\""
        );
        assert_eq!(
            serde_json::to_string(&TunnelState::Retry).unwrap(),
            "\"retry\""
        );
    }

    // ── 任务循环（假引擎 + 毫秒级节奏）────────────────────────────

    /// 状态翻得比采样快时，只有历史能救回来 —— 这是本文件 2026-12-13 那次偶发红的根因。
    ///
    /// 刻意做成**确定性**用例：直接连发三份状态，中间不给任何 await 让出执行权，
    /// 使「当前值」在最后一刻已经是终态。随后断言历史里前两份仍在。
    ///
    /// 🔴 这条用例的价值就在于它能红：若把 `TunnelCell::set` 里写历史那段删掉，
    /// `history()` 只会剩最后一份，`position(..)` 找 `Retry` 找不到，本用例立即失败。
    /// 不要因为它「只测了测试基础设施」而删掉 —— 它锁住的正是那个我踩过一次的坑。
    #[test]
    fn history_keeps_states_that_flip_faster_than_any_sampler() {
        let cell = TunnelCell::default();
        let retry = |attempt: u32| TunnelStatus {
            state: TunnelState::Retry,
            host: None,
            ready_at_ms: None,
            retry_at_ms: Some(1),
            attempt,
            last_error: Some("限流".into()),
        };

        // 三份状态一口气写完，中间不让出线程：任何「只看当前值」的观测者都只能看到最后一份。
        assert!(cell.set(Some(retry(1))));
        assert!(cell.set(Some(retry(2))));
        assert!(cell.set(Some(connecting(0, None))));

        assert_eq!(
            cell.get().map(|s| s.state),
            Some(TunnelState::Connecting),
            "当前值应当已经是终态 —— 这就是「采样会漏」的现场"
        );
        let history = cell.history();
        assert_eq!(history.len(), 3, "三份变化都应被记下，实际：{history:?}");
        assert!(
            history
                .iter()
                .any(|s| s.state == TunnelState::Retry && s.attempt == 1),
            "被翻过去的 attempt=1 必须在历史里，否则采样漏掉就再也等不到：{history:?}"
        );
        assert!(
            history
                .iter()
                .any(|s| s.state == TunnelState::Retry && s.attempt == 2),
            "attempt=2 同样要留下：{history:?}"
        );

        // 同一份状态重复写入不该重复入账（`set` 返回 false 时就该什么都不做）。
        let before = cell.history().len();
        assert!(!cell.set(Some(connecting(0, None))), "没变就该返回 false");
        assert_eq!(cell.history().len(), before, "没变就不该往历史里塞");
    }

    fn cadence() -> Cadence {
        Cadence {
            backoff: small(),
            tick: Duration::from_millis(5),
            recheck: Duration::from_millis(20),
        }
    }

    /// 立刻判定可达的假校验：只关心监督循环本身、不关心校验过程的用例用。
    fn reachable() -> Arc<dyn super::super::reach::Reachability> {
        Arc::new(super::super::reach::test_support::AssumeReachable)
    }

    /// 等某个状态**出现过**（不要求此刻仍然是它）。
    ///
    /// 先扫历史再轮询当前值：中间态只存在一档退避那么久（单测里 10~30ms），
    /// 而全量并行跑时这个线程随时可能被抢占一整个窗口。只采样当前值会漏，
    /// 漏了之后就再也等不到 —— 实测表现为「超时，而现在明明已经 Ready」。
    /// 改成查历史后，断言与调度时机无关，只依赖「监督任务确实发布过这份状态」。
    ///
    /// 🔴 必须带游标：历史是累积的，同一个形状的状态会出现多次（三次 `Retry` 的
    /// `host` 都是 `None`）。不带游标就会在第二次等待时立刻命中**上一阶段**的记录，
    /// 断言随即张冠李戴（实测会把 attempt=1 当成 attempt=3 判过去）。
    struct Cursor(usize);

    impl Cursor {
        fn new() -> Self {
            Self(0)
        }
    }

    async fn wait_for(
        cell: &TunnelCell,
        cursor: &mut Cursor,
        met: impl Fn(&TunnelStatus) -> bool,
    ) -> TunnelStatus {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let history = cell.history();
            if let Some(offset) = history.iter().skip(cursor.0).position(&met) {
                cursor.0 += offset + 1;
                return history[cursor.0 - 1].clone();
            }
            assert!(
                Instant::now() < deadline,
                "等不到预期的隧道状态，现在 {}；已消费 {} / 共 {} 份历史，最后一份是 {:?}",
                match cell.get() {
                    Some(s) => format!("{s:?}"),
                    None => "None".to_string(),
                },
                cursor.0,
                history.len(),
                history.last()
            );
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn supervisor_retries_on_the_curve_then_publishes_the_new_host() {
        let cell = Arc::new(TunnelCell::default());
        let tunnel = Scripted::tunnel("abc-123.trycloudflare.com");
        let engine = Scripted::new(vec![
            Scripted::down("被限流"),
            Scripted::down("还是被限流"),
            Scripted::ok(&tunnel),
        ]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("curve"),
            engine.clone(),
            reachable(),
            7824,
            cell.clone(),
            rx,
            cadence(),
        ));

        let mut cursor = Cursor::new();
        let first = wait_for(&cell, &mut cursor, |s| {
            s.state == TunnelState::Retry && s.attempt == 1
        })
        .await;
        assert_eq!(first.last_error.as_deref(), Some("被限流"));
        assert!(first.retry_at_ms.is_some() && first.host.is_none());
        let second = wait_for(&cell, &mut cursor, |s| {
            s.state == TunnelState::Retry && s.attempt == 2
        })
        .await;
        assert_eq!(second.last_error.as_deref(), Some("还是被限流"));

        let ready = wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Ready).await;
        assert_eq!(ready.host.as_deref(), Some("abc-123.trycloudflare.com"));
        assert!(ready.ready_at_ms.is_some(), "设备列表靠它判断谁要重扫");
        assert_eq!(ready.last_error, None, "连上之后不再挂着旧错误");
        assert!(cell.get().is_some());

        // 库的重连预算用完：隧道死了。它没站稳，所以接着上一档数。
        tunnel.alive.store(false, Ordering::SeqCst);
        let lost = wait_for(&cell, &mut cursor, |s| {
            s.state == TunnelState::Retry && s.host.is_none()
        })
        .await;
        assert_eq!(lost.attempt, 3);
        assert_eq!(engine.starts(), 3, "死掉之后还没到下一轮重试的时刻");

        stop.send(true).expect("signal");
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("监督任务要及时退出")
            .expect("join");
        assert_eq!(cell.get(), None, "停止之后不再对外报告任何外网地址");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn never_connected_stops_after_the_curve_until_the_user_retries() {
        let cell = Arc::new(TunnelCell::default());
        let engine = Scripted::new(vec![
            Scripted::down("不通"),
            Scripted::down("不通"),
            Scripted::down("不通"),
            Scripted::down("不通"),
            Scripted::up("abc-123.trycloudflare.com"),
        ]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("stop-retrying"),
            engine.clone(),
            reachable(),
            7824,
            cell.clone(),
            rx,
            cadence(),
        ));

        let mut cursor = Cursor::new();
        let stopped = wait_for(&cell, &mut cursor, |s| {
            s.state == TunnelState::Retry && s.retry_at_ms.is_none()
        })
        .await;
        assert_eq!(stopped.attempt, 4, "首次加三档重试");
        assert_eq!(stopped.last_error.as_deref(), Some("不通"));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(engine.starts(), 4, "停下之后不再自己去试");

        cell.retry_now().expect("停下之后仍能手动重试");
        wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Ready).await;

        stop.send(true).expect("signal");
        task.await.expect("join");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn manual_retry_skips_the_wait_but_not_twice_in_a_row() {
        let cell = Arc::new(TunnelCell::default());
        assert_eq!(cell.retry_now(), Ok(()), "没在等重试时点了也不报错");
        let engine = Scripted::new(vec![Scripted::down("被限流"), Scripted::down("被限流")]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("manual-retry"),
            engine.clone(),
            reachable(),
            7824,
            cell.clone(),
            rx,
            Cadence {
                backoff: PRODUCTION,
                ..cadence()
            },
        ));

        let mut cursor = Cursor::new();
        wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Retry).await;
        // 状态先发布、任务随后才开始等：给它一点时间挂上去。
        tokio::time::sleep(Duration::from_millis(100)).await;
        let clicked = Instant::now();
        cell.retry_now().expect("第一次点要生效");
        wait_for(&cell, &mut cursor, |s| {
            s.state == TunnelState::Retry && s.attempt == 2
        })
        .await;
        assert!(
            clicked.elapsed() < Duration::from_secs(4),
            "不等第一档的 5 秒"
        );
        assert_eq!(engine.starts(), 2);

        let err = cell.retry_now().unwrap_err();
        assert!(err.contains("秒再试"), "{err}");
        assert_eq!(engine.starts(), 2, "连着点不再去申请");

        stop.send(true).expect("signal");
        task.await.expect("join");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_interrupts_an_attempt_that_never_comes_back() {
        let cell = Arc::new(TunnelCell::default());
        let engine = Scripted::new(vec![None]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("stop-mid-attempt"),
            engine,
            reachable(),
            7824,
            cell.clone(),
            rx,
            cadence(),
        ));
        let mut cursor = Cursor::new();
        wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Connecting).await;

        stop.send(true).expect("signal");
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("停止不必等那次卡住的握手")
            .expect("join");
        assert_eq!(cell.get(), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stop_signalled_before_the_task_runs_never_touches_the_engine() {
        let cell = Arc::new(TunnelCell::default());
        let engine = Scripted::new(Vec::new());
        let (stop, rx) = watch::channel(false);
        stop.send(true).expect("signal");
        tokio::time::timeout(
            Duration::from_secs(5),
            supervise(
                state("stop-early"),
                engine.clone(),
                reachable(),
                7824,
                cell.clone(),
                rx,
                cadence(),
            ),
        )
        .await
        .expect("prompt exit");
        assert_eq!(engine.starts(), 0);
        assert_eq!(cell.get(), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn host_is_not_ready_until_it_actually_reaches_the_mobile_entry() {
        let cell = Arc::new(TunnelCell::default());
        let tunnel = Scripted::tunnel("fresh-001.trycloudflare.com");
        let engine = Scripted::new(vec![Scripted::ok(&tunnel)]);
        let reach = super::super::reach::test_support::Scripted::new(vec![
            super::super::reach::test_support::Scripted::fail("域名解析失败（DNS 查不到这个地址）"),
            super::super::reach::test_support::Scripted::fail(
                "外网地址返回 HTTP 530（可能还在生效）",
            ),
            super::super::reach::test_support::Scripted::ok(),
        ]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("verify"),
            engine.clone(),
            reach.clone(),
            7824,
            cell.clone(),
            rx,
            cadence(),
        ));

        let mut cursor = Cursor::new();
        // 拿到域名先报「校验中」：域名已经给出来，但还不能出二维码。
        let first = wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Verifying).await;
        assert_eq!(first.host.as_deref(), Some("fresh-001.trycloudflare.com"));
        assert!(
            first.ready_at_ms.is_none(),
            "没确认可访问之前不能给 ready_at_ms"
        );
        assert_eq!(first.last_error, None);

        // 第一轮没过：不重建隧道、不换域名，隔一会儿再校一轮。
        let missed = wait_for(&cell, &mut cursor, |s| {
            s.state == TunnelState::Verifying && s.last_error.is_some()
        })
        .await;
        assert_eq!(missed.attempt, 1);
        assert!(missed
            .last_error
            .as_deref()
            .unwrap()
            .contains("域名解析失败"));
        assert!(missed.retry_at_ms.is_some(), "界面要显示多久后再确认");
        assert_eq!(missed.host.as_deref(), Some("fresh-001.trycloudflare.com"));

        let ready = wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Ready).await;
        assert_eq!(ready.host.as_deref(), Some("fresh-001.trycloudflare.com"));
        assert!(ready.ready_at_ms.is_some());
        assert_eq!(ready.last_error, None, "确认成功之后不再挂着旧错误");
        assert_eq!(engine.starts(), 1, "校验失败不重建隧道，域名不变");
        assert!(reach.calls() >= 3);

        stop.send(true).expect("signal");
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("监督任务要及时退出")
            .expect("join");
        assert_eq!(cell.get(), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_interrupts_a_verification_that_never_comes_back() {
        let cell = Arc::new(TunnelCell::default());
        let engine = Scripted::new(vec![Scripted::up("hang-001.trycloudflare.com")]);
        let reach = super::super::reach::test_support::Scripted::new(vec![
            super::super::reach::test_support::Scripted::pending(),
        ]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("stop-mid-verify"),
            engine,
            reach,
            7824,
            cell.clone(),
            rx,
            cadence(),
        ));
        let mut cursor = Cursor::new();
        wait_for(&cell, &mut cursor, |s| s.state == TunnelState::Verifying).await;

        stop.send(true).expect("signal");
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("停止不必等那次卡住的校验")
            .expect("join");
        assert_eq!(cell.get(), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn verification_keeps_rechecking_a_standing_tunnel_without_changing_its_host() {
        let cell = Arc::new(TunnelCell::default());
        let tunnel = Scripted::tunnel("pending-001.trycloudflare.com");
        let engine = Scripted::new(vec![Scripted::ok(&tunnel)]);
        let reach = super::super::reach::test_support::Scripted::new(vec![
            super::super::reach::test_support::Scripted::fail("域名解析失败（DNS 查不到这个地址）"),
            super::super::reach::test_support::Scripted::fail("域名解析失败（DNS 查不到这个地址）"),
            super::super::reach::test_support::Scripted::fail("域名解析失败（DNS 查不到这个地址）"),
        ]);
        let (stop, rx) = watch::channel(false);
        let task = tokio::spawn(supervise(
            state("verify-loop"),
            engine.clone(),
            reach.clone(),
            7824,
            cell.clone(),
            rx,
            cadence(),
        ));

        let mut cursor = Cursor::new();
        for round in 1..=3 {
            let missed = wait_for(&cell, &mut cursor, |s| {
                s.state == TunnelState::Verifying && s.attempt == round
            })
            .await;
            assert_eq!(
                missed.host.as_deref(),
                Some("pending-001.trycloudflare.com")
            );
            assert!(missed.last_error.is_some());
            assert!(missed.retry_at_ms.is_some());
        }
        assert_eq!(reach.calls(), 3, "每轮确认失败后应再校一轮");
        assert_eq!(
            engine.starts(),
            1,
            "确认失败不重建隧道：域名不变，手机不必反复重扫"
        );
        assert!(
            cell.history().iter().all(|s| s.state != TunnelState::Ready),
            "三轮都没通过，绝不能出现过 Ready"
        );

        stop.send(true).expect("signal");
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("监督任务要及时退出")
            .expect("join");
        assert_eq!(cell.get(), None);
    }
}
