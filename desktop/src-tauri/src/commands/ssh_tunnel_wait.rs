//! 隧道断开后什么时候再连：先探服务器有没有回应，探不通就停，等本机网络变化或用户点重试。
//!
//! VPN 没连上时登录多少次都没用，所以这里只探端口，不起 ssh 进程、不登录。

use std::cell::Cell;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use tauri::AppHandle;
use tokio::io::AsyncReadExt;

use super::ssh_cmds::SshLink;
use super::ssh_tunnel_cmds::publish;
use crate::connection_access::now_ms;
use crate::ip_watch;
use crate::ssh_tunnel::TunnelStatus;

/// 一轮探 6 次，每次之前等这么久。
const PROBE_GAPS: [u64; 6] = [0, 2, 4, 8, 16, 30];
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(4);
/// 连上 VPN 会连着改好几次地址和路由，稍等一下合成一次。
const SETTLE: Duration = Duration::from_millis(600);
/// 没法直接探的服务器（ssh 配置里带代理），连续真连这么多次后停。
pub(super) const BLIND_TRIES: usize = PROBE_GAPS.len();

#[derive(PartialEq)]
enum Wake {
    Elapsed,
    /// 网络变了，或用户点了「立即重试」。
    Retry,
    Stopped,
}

/// 等到该重连时返回 true，隧道被停掉时返回 false。
///
/// `backoff` 只在断开后服务器仍有回应时用：说明问题出在登录或转发，连得太密会被服务器
/// 当成攻击。`pause(None)` 表示一直等到有变化。
fn wait(
    backoff: Duration,
    mut probe: impl FnMut() -> bool,
    mut pause: impl FnMut(Option<Duration>) -> Wake,
) -> bool {
    let mut backoff = Some(backoff);
    'round: loop {
        for gap in PROBE_GAPS {
            if gap > 0 {
                match pause(Some(Duration::from_secs(gap))) {
                    Wake::Elapsed => {}
                    Wake::Retry => continue 'round,
                    Wake::Stopped => return false,
                }
            }
            if probe() {
                let Some(delay) = backoff.take() else {
                    return true;
                };
                match pause(Some(delay)) {
                    Wake::Elapsed => return true,
                    Wake::Retry => continue 'round,
                    Wake::Stopped => return false,
                }
            }
            backoff = None;
        }
        if pause(None) == Wake::Stopped {
            return false;
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn wait_to_reconnect(
    app: &AppHandle,
    ssh: &Path,
    link: &SshLink,
    stop: &AtomicBool,
    status: &StdMutex<TunnelStatus>,
    reason: &str,
    backoff: Duration,
    blind_tries: &Cell<usize>,
) -> bool {
    let mut seen = ip_watch::epoch();
    let show = |delay: Duration| {
        publish(app, stop, status, |s| {
            s.wait_for_retry(reason.into(), now_ms(), delay.as_millis() as u64);
            true
        });
    };
    show(Duration::ZERO);
    let endpoint = tauri::async_runtime::block_on(resolve(ssh, link));
    let probe = || match &endpoint {
        Some((host, port)) => answers(host, *port, stop),
        None => {
            let left = blind_tries.get();
            blind_tries.set(left.saturating_sub(1));
            left > 0
        }
    };
    let pause = |delay: Option<Duration>| {
        match delay {
            Some(delay) => show(delay),
            None => {
                log::warn!("[隧道] 连不上服务器，已停止重试，等网络变化：{reason}");
                publish(app, stop, status, |s| {
                    s.wait_for_network();
                    true
                });
            }
        }
        let until = delay.map(|delay| Instant::now() + delay);
        loop {
            if stop.load(Ordering::SeqCst) {
                return Wake::Stopped;
            }
            let changed = ip_watch::epoch() != seen;
            let asked = status
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .retry_requested;
            if changed || asked {
                if changed {
                    std::thread::sleep(SETTLE);
                    seen = ip_watch::epoch();
                }
                blind_tries.set(BLIND_TRIES);
                status
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .retry_requested = false;
                show(Duration::ZERO);
                return Wake::Retry;
            }
            if until.is_some_and(|until| Instant::now() >= until) {
                return Wake::Elapsed;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    wait(backoff, probe, pause)
}

/// 第一跳的真实地址。连接里填的可能是 `~/.ssh/config` 的别名，直接拿去探永远不通，
/// 所以让 ssh 自己解析（`-G` 只读本机配置，不联网）。配置里带代理时探不了，返回 None。
async fn resolve(ssh: &Path, link: &SshLink) -> Option<(String, u16)> {
    let first = link.jump.as_ref().unwrap_or(&link.conn);
    let mut command = tokio::process::Command::new(ssh);
    command
        .args(["-G", "-p", &first.port.to_string(), "--"])
        .arg(format!("{}@{}", first.username, first.host))
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let output = tokio::time::timeout(RESOLVE_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    parse_endpoint(&String::from_utf8_lossy(&output.stdout))
}

fn parse_endpoint(settings: &str) -> Option<(String, u16)> {
    let field = |name: &str| {
        settings
            .lines()
            .filter_map(|line| line.split_once(' '))
            .find_map(|(key, value)| (key == name).then_some(value.trim()))
    };
    if ["proxycommand", "proxyjump"]
        .into_iter()
        .any(|name| field(name).is_some_and(|v| !v.eq_ignore_ascii_case("none")))
    {
        return None;
    }
    Some((field("hostname")?.to_string(), field("port")?.parse().ok()?))
}

/// 要等到服务器先开口（sshd 一连上就会发版本号）才算通：有的代理软件会替不存在的服务器
/// 接受连接，只看端口能不能连会误判。
fn answers(host: &str, port: u16, stop: &AtomicBool) -> bool {
    tauri::async_runtime::block_on(async {
        let greeting = async {
            let mut stream = tokio::net::TcpStream::connect((host, port)).await?;
            stream.read_u8().await
        };
        let stopped = async {
            while !stop.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        tokio::select! {
            result = tokio::time::timeout(PROBE_TIMEOUT, greeting) => matches!(result, Ok(Ok(_))),
            _ = stopped => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// 按给定的探测结果与唤醒跑一遍，返回（是否重连，每次等了几秒，探了几次）。
    fn run(probes: &[bool], wakes: Vec<Wake>) -> (bool, Vec<Option<u64>>, usize) {
        let (mut probed, mut pauses) = (0, Vec::new());
        let mut wakes = wakes.into_iter();
        let again = wait(
            Duration::from_secs(60),
            || {
                probed += 1;
                probes.get(probed - 1).copied().unwrap_or(false)
            },
            |delay| {
                pauses.push(delay.map(|d| d.as_secs()));
                wakes.next().unwrap_or(Wake::Stopped)
            },
        );
        (again, pauses, probed)
    }

    fn elapsed(n: usize) -> Vec<Wake> {
        (0..n).map(|_| Wake::Elapsed).collect()
    }

    #[test]
    fn unreachable_server_is_probed_six_times_then_left_alone() {
        let (again, pauses, probed) = run(&[], elapsed(5));
        assert!(!again, "只有停止隧道才会结束等待");
        assert_eq!(probed, 6);
        assert_eq!(
            pauses,
            [Some(2), Some(4), Some(8), Some(16), Some(30), None]
        );
    }

    #[test]
    fn a_network_change_restarts_the_round_and_reconnects_at_once() {
        // 停下之后网络变了：立刻探，通了马上连，不再等退避。
        let mut wakes = elapsed(5);
        wakes.push(Wake::Retry);
        let probes = [false, false, false, false, false, false, true];
        assert!(run(&probes, wakes).0);
        // 还在等下一次探测时网络变了：从头数 6 次。
        let mut wakes = vec![Wake::Elapsed, Wake::Retry];
        wakes.extend(elapsed(5));
        assert_eq!(run(&[], wakes).2, 2 + 6);
    }

    #[test]
    fn a_reachable_server_keeps_the_login_backoff() {
        assert_eq!(run(&[true], elapsed(1)), (true, vec![Some(60)], 1));
        // 先不通、后来通了，是网络恢复，不必再等。
        assert_eq!(run(&[false, true], elapsed(1)), (true, vec![Some(2)], 2));
    }

    #[test]
    fn endpoint_follows_the_ssh_config_and_gives_up_on_proxies() {
        let direct = "user a\nhostname 10.0.0.8\nport 2222\nproxycommand none\n";
        assert_eq!(parse_endpoint(direct), Some(("10.0.0.8".into(), 2222)));
        assert_eq!(
            parse_endpoint("hostname h\nport 22\nproxyjump gate\n"),
            None
        );
        assert_eq!(parse_endpoint(""), None);
    }

    #[test]
    fn only_a_server_that_speaks_counts_as_reachable() {
        let stop = AtomicBool::new(false);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(
            !answers("127.0.0.1", port, &stop),
            "接受连接但不说话，不算通"
        );
        let _silent = listener.accept().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.write_all(b"SSH-2.0-test\r\n").unwrap();
        });
        assert!(answers("127.0.0.1", port, &stop));
        server.join().unwrap();
        assert!(!answers("127.0.0.1", port, &stop), "端口关了");
    }
}
