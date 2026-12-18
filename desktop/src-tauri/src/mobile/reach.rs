//! 外网入口的可达性校验：拿到 Cloudflare 分配的域名后，先确认它在本机真的解析得到、
//! 经边缘能打到手机入口，之后才把状态报成「就绪」并出二维码。
//!
//! 为什么必须在校验之后才出码：Quick Tunnel 的随机子域刚分配时有生效窗口，边缘可能还没按
//! 新域名转发，本地/手机解析器也可能先拿到 NXDOMAIN（按根域 SOA 还会负缓存一段时间）。
//! 以前拿到 hostname 就置 `Ready`，用户扫到的是一张解析不了的码——手机浏览器只显示
//! `ERR_NAME_NOT_RESOLVED`，看起来像软件坏了。
//!
//! 校验本身分两层：`HttpReachability` 每一轮在预算内反复尝试（单次带超时），
//! 监督任务拿到的是一轮的结果；一轮没过不重建隧道，隔一会儿再校一轮。

use std::future::Future;
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use super::engine::BoxFuture;

/// 单次解析 / HTTP 请求的超时。
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
/// 一轮校验最多等多久：覆盖边缘预热与域名刚生效的那一小段窗口。
pub const PROBE_BUDGET: Duration = Duration::from_secs(20);
/// 一轮里两次尝试之间歇多久。
pub const PROBE_INTERVAL: Duration = Duration::from_secs(2);
/// 一轮没过后，隔多久再校一轮。不重建隧道、不换域名——它可能只是还没生效。
pub const RECHECK_INTERVAL: Duration = Duration::from_secs(10);

/// 校验外网入口此刻能不能真的访问到。生产实现走网络；单测换成照剧本演的假实现。
pub trait Reachability: Send + Sync + 'static {
    /// 一整轮校验：成功返回 `Ok(())`；预算用完仍不通，返回最后一次的原因（给人看的一句话）。
    fn verify(&self, host: String) -> BoxFuture<'static, Result<(), String>>;
}

/// 生产实现：解析域名并请求 `https://<host>/health`。
pub struct HttpReachability;

impl Reachability for HttpReachability {
    fn verify(&self, host: String) -> BoxFuture<'static, Result<(), String>> {
        Box::pin(async move { retry_round(&host, PROBE_BUDGET, PROBE_INTERVAL).await })
    }
}

async fn retry_round(host: &str, budget: Duration, interval: Duration) -> Result<(), String> {
    retry_until_ok(budget, interval, || check_once(host)).await
}

/// 在 `budget` 内按 `interval` 反复尝试，直到 `attempt` 成功或预算用完。
/// 返回最后一次失败的原因，让界面/日志说清卡在哪（解析、连接还是边缘状态码）。
async fn retry_until_ok<F, Fut>(
    budget: Duration,
    interval: Duration,
    mut attempt: F,
) -> Result<(), String>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<(), String>>,
{
    let deadline = Instant::now() + budget;
    loop {
        let last = match attempt().await {
            Ok(()) => return Ok(()),
            Err(reason) => reason,
        };
        let now = Instant::now();
        if now >= deadline {
            return Err(last);
        }
        tokio::time::sleep(interval.min(deadline.saturating_duration_since(now))).await;
    }
}

async fn check_once(host: &str) -> Result<(), String> {
    let addrs = resolve(host).await?;
    let url = format!("https://{host}/health");
    // 先按系统代理设置试（用户开了代理时电脑访问外网走它），再试直连：
    // 校验要确认的是「电脑此刻能经外网地址打到手机入口」，两条路有一条通就该出码。
    // 注意必须把解析到的地址固定进客户端：否则 reqwest 会用系统解析器再查一次，
    // 本机 DNS 刚拿到 NXDOMAIN 负缓存时，这里会一直跟着失败。
    let mut last = String::new();
    for proxy in [true, false] {
        let mut builder = reqwest::Client::builder()
            .resolve_to_addrs(host, &addrs)
            .timeout(PROBE_TIMEOUT);
        if !proxy {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|e| format!("建立校验请求失败：{e}"))?;
        match client.get(&url).send().await {
            Ok(res) => {
                let status = res.status().as_u16();
                let body = res.text().await.unwrap_or_default();
                match check_health_response(status, &body) {
                    Ok(()) => return Ok(()),
                    Err(reason) => last = reason,
                }
            }
            Err(err) => last = describe_request_error(err),
        }
    }
    Err(last)
}

async fn resolve(host: &str) -> Result<Vec<SocketAddr>, String> {
    let lookup = tokio::time::timeout(PROBE_TIMEOUT, tokio::net::lookup_host((host, 443))).await;
    match lookup {
        Err(_) => Err("电脑解析外网地址超时（DNS 没有及时回应）".into()),
        Ok(Err(_)) => Err("电脑解析不到外网地址（DNS 查不到这个域名）".into()),
        Ok(Ok(addrs)) => {
            let addrs: Vec<SocketAddr> = addrs.collect();
            if addrs.is_empty() {
                Err("电脑解析不到外网地址（DNS 没有返回地址）".into())
            } else {
                Ok(addrs)
            }
        }
    }
}

fn describe_request_error(err: reqwest::Error) -> String {
    if err.is_timeout() {
        "访问外网地址超时".into()
    } else if err.is_connect() {
        "连不上外网地址（可能是 TLS 握手或端口不通）".into()
    } else {
        format!("访问外网地址失败：{err}")
    }
}

/// 边缘回了什么才算校验通过：必须是手机入口自己的 `/health` 200。
fn check_health_response(status: u16, body: &str) -> Result<(), String> {
    if status != 200 {
        return Err(format!("外网地址返回 HTTP {status}（可能还在生效）"));
    }
    if !body.contains("cc-bridge-mobile") {
        return Err("外网地址返回的内容不是手机入口".into());
    }
    Ok(())
}

/// 单测共用的假校验：不联网。
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Mutex;

    /// 立刻判定可达。只关心隧道监督本身、不关心校验过程的用例用。
    pub struct AssumeReachable;

    impl Reachability for AssumeReachable {
        fn verify(&self, _host: String) -> BoxFuture<'static, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
    }

    /// 照剧本演：每次 `verify` 弹出一项。`None` = 这一轮一直挂着，直到被 abort。
    pub struct Scripted {
        script: Mutex<VecDeque<Option<Result<(), String>>>>,
        calls: AtomicU32,
    }

    impl Scripted {
        pub fn new(script: Vec<Option<Result<(), String>>>) -> std::sync::Arc<Self> {
            std::sync::Arc::new(Self {
                script: Mutex::new(script.into()),
                calls: AtomicU32::new(0),
            })
        }

        pub fn ok() -> Option<Result<(), String>> {
            Some(Ok(()))
        }

        pub fn fail(reason: &str) -> Option<Result<(), String>> {
            Some(Err(reason.into()))
        }

        pub fn pending() -> Option<Result<(), String>> {
            None
        }

        pub fn calls(&self) -> u32 {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl Reachability for Scripted {
        fn verify(&self, _host: String) -> BoxFuture<'static, Result<(), String>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let next = self.script.lock().unwrap().pop_front();
            Box::pin(async move {
                match next {
                    Some(Some(result)) => result,
                    Some(None) => std::future::pending().await,
                    None => panic!("校验剧本演完了，却又发起了一轮校验"),
                }
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[tokio::test]
    async fn a_later_success_wins_within_the_budget() {
        let calls = AtomicU32::new(0);
        let result = retry_until_ok(Duration::from_secs(5), Duration::from_millis(2), || {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            async move {
                if n < 2 {
                    Err("域名解析失败（DNS 查不到这个地址）".to_string())
                } else {
                    Ok(())
                }
            }
        })
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn the_last_failure_reason_survives_when_the_budget_runs_out() {
        let calls = AtomicU32::new(0);
        let result = retry_until_ok(Duration::from_millis(30), Duration::from_millis(5), || {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            async move { Err(format!("第 {} 次失败", n + 1)) }
        })
        .await;
        let reason = result.expect_err("预算用完就该报失败");
        assert!(reason.starts_with("第 "), "{reason}");
        assert!(calls.load(Ordering::SeqCst) >= 2, "预算里应至少试了两次");
    }

    #[test]
    fn only_the_mobile_entrys_own_health_response_passes() {
        assert_eq!(
            check_health_response(200, r#"{"service":"cc-bridge-mobile"}"#),
            Ok(())
        );
        // 边缘预热期间常见的是 5xx（530 等）：不能当通过。
        assert!(check_health_response(530, "")
            .unwrap_err()
            .contains("HTTP 530"));
        assert!(check_health_response(200, "<html>not ours</html>")
            .unwrap_err()
            .contains("不是手机入口"));
    }
}
