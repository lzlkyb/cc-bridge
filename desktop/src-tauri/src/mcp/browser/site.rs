//! 网站授权：默认允许所有网站、不弹窗，只拦「不允许的网站」。
//!
//! 用户在设置里关掉「允许所有网站」后，没授权过的网站先弹窗问；被拒就告诉模型去跟用户说，不绕过。
//! 按主域名授权（批准 www.example.com 即放行 example.com 及其子域名），免得同一网站的
//! 各个子域名和登录跳转反复弹窗。允许分两种：只本次运行有效（记在内存），或加入名单（写进配置）。
//! 「不允许的网站」两种模式下都优先拦下。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::state::AppState;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteRequest {
    pub id: u64,
    /// 主域名，批准即放行它和它的子域名。
    pub site: String,
    pub url: String,
}

#[derive(Clone, Copy, Deserialize)]
pub struct Answer {
    pub allow: bool,
    pub always: bool,
}

/// 等用户回答的一次询问，和通知等待方的开关（`None` 是还没回答）。
type Pending = (SiteRequest, watch::Sender<Option<bool>>);

#[derive(Default)]
pub struct SiteGate {
    allowed_this_run: StdMutex<HashSet<String>>,
    pending: StdMutex<HashMap<u64, Pending>>,
    /// 用户点了拒绝，但那次调用已经不等了：下次重试时告诉模型
    denied_late: StdMutex<HashSet<String>>,
    next: AtomicU64,
}

impl SiteGate {
    /// 前端点了允许/拒绝，在这里就生效，不管当初那次调用还在不在等。
    /// 返回 `None` 表示没有这个请求（cc-bridge 重启过），否则返回要长期允许的网站。
    fn settle(&self, id: u64, answer: Answer) -> Option<Option<String>> {
        let (req, tx) = self.pending.lock().unwrap().remove(&id)?;
        if answer.allow {
            // 先放行这次运行，再去写名单：写名单慢或失败都不影响正在等的调用
            self.allowed_this_run
                .lock()
                .unwrap()
                .insert(req.site.clone());
        }
        if tx.send(Some(answer.allow)).is_err() && !answer.allow {
            self.denied_late.lock().unwrap().insert(req.site.clone());
        }
        Some((answer.allow && answer.always).then_some(req.site))
    }

    /// 等用户在弹窗里选，最多等到 `until`。同一个网站已经弹着窗就接着等那一个。
    /// 返回 `None` 是没等到：弹窗留着，之后点了照样有效。
    async fn wait(
        &self,
        site: &str,
        url: &str,
        until: Instant,
        ask: impl FnOnce(&SiteRequest) -> bool,
    ) -> Result<Option<bool>, String> {
        if self.denied_late.lock().unwrap().remove(site) {
            return Ok(Some(false));
        }
        let (mut rx, new) = {
            let mut pending = self.pending.lock().unwrap();
            match pending.values().find(|(r, _)| r.site == site) {
                Some((_, tx)) => (tx.subscribe(), None),
                None => {
                    let req = SiteRequest {
                        id: self.next.fetch_add(1, Ordering::SeqCst),
                        site: site.into(),
                        url: url.into(),
                    };
                    let (tx, rx) = watch::channel(None);
                    pending.insert(req.id, (req.clone(), tx));
                    (rx, Some(req))
                }
            }
        };
        if let Some(req) = new.filter(|r| !ask(r)) {
            self.pending.lock().unwrap().remove(&req.id);
            return Err(format!(
                "{site} 不在允许名单里，且无法弹出确认框。请让用户在 cc-bridge 设置里把它加到「不用问的网站」。"
            ));
        }
        let left = until.saturating_duration_since(Instant::now());
        let answer = tokio::time::timeout(left, rx.wait_for(Option::is_some)).await;
        Ok(match answer {
            Ok(Ok(a)) => *a,
            _ => None,
        })
    }

    /// 前端窗口晚于请求打开（或刷新过）时，用它补上还在等的请求。
    pub fn pending(&self) -> Vec<SiteRequest> {
        self.pending
            .lock()
            .unwrap()
            .values()
            .map(|(r, _)| r.clone())
            .collect()
    }
}

/// 名单里的 `example.com` 同时覆盖它的子域名。
pub fn host_listed(list: &[String], host: &str) -> bool {
    list.iter().any(|s| {
        let s = s.trim().to_ascii_lowercase();
        !s.is_empty() && (host == s || host.ends_with(&format!(".{s}")))
    })
}

/// 名单里填的网址或域名 → 匹配用的主机名（去掉协议、端口、路径，中文域名转成 punycode）。认不出返回 None。
pub fn host_of(entry: &str) -> Option<String> {
    let full = if entry.contains("://") {
        entry.to_string()
    } else {
        format!("https://{entry}")
    };
    let host = bare_host(&url::Url::parse(&full).ok()?);
    let host = host.trim_start_matches("*.");
    (!host.is_empty()).then(|| host.to_string())
}

/// 去掉结尾的点：`example.com.` 与 `example.com` 是同一个网站。
fn bare_host(url: &url::Url) -> String {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    host.trim_end_matches('.').to_string()
}

/// 授权用的主域名。IP 和 localhost 这类没有公共后缀的主机名原样返回：
/// 交给后缀表算会把 192.168.1.10 截成 1.10。
fn site_of(url: &url::Url) -> String {
    match url.host() {
        Some(url::Host::Domain(_)) => {
            let d = bare_host(url);
            psl::domain_str(&d).map(str::to_string).unwrap_or(d)
        }
        Some(h) => h.to_string(),
        None => String::new(),
    }
}

/// 用户在弹窗里选完后调用。返回 false 表示请求已经不在了。
pub async fn respond(state: &Arc<AppState>, id: u64, answer: Answer) -> Result<bool, String> {
    let Some(always) = state.browser.sites.settle(id, answer) else {
        return Ok(false);
    };
    if let Some(site) = always {
        remember(state, &site).await?;
        // 只记进名单，用户从名单里删掉就立即失效
        let gate = &state.browser.sites;
        gate.allowed_this_run.lock().unwrap().remove(&site);
    }
    Ok(true)
}

/// 地址属于「不允许的网站」。
pub fn blocked_url(blocked: &[String], page_url: &str) -> bool {
    url::Url::parse(page_url).is_ok_and(|u| host_listed(blocked, &bare_host(&u)))
}

/// 不弹窗，只看这个地址现在能不能操作。
pub async fn allowed(state: &Arc<AppState>, page_url: &str) -> bool {
    if page_url == "about:blank" {
        return true;
    }
    let Ok(url) = url::Url::parse(page_url) else {
        return false;
    };
    let host = bare_host(&url);
    let c = state.config.read().await;
    let run = &state.browser.sites.allowed_this_run;
    matches!(url.scheme(), "http" | "https")
        && !host_listed(&c.browser_blocked_sites, &host)
        && (c.browser_allow_all_sites
            || host_listed(&c.browser_allowed_sites, &host)
            || run.lock().unwrap().contains(&site_of(&url)))
}

/// 客户端约 60 秒断开单次请求，浏览器工具一次调用里的等待加起来不能超过这个时刻。
pub fn deadline() -> Instant {
    let most = Duration::from_secs(crate::mcp::tools::CLIENT_SAFE_WAIT_SECS);
    let batch = crate::mcp::tools::batch::remaining_budget();
    Instant::now() + batch.unwrap_or(most).min(most)
}

/// 检查模型要操作的页面地址。没授权过的网站弹窗问用户，最多等到 `until`。
pub async fn authorize(
    state: &Arc<AppState>,
    page_url: &str,
    until: Instant,
) -> Result<(), String> {
    if page_url == "about:blank" {
        return Ok(());
    }
    if page_url.is_empty() {
        return Err("页面还没打开，稍后再试".into());
    }
    let url = url::Url::parse(page_url).map_err(|_| format!("无法识别的地址：{page_url}"))?;
    // file:// 会绕过文件白名单，edge:// / chrome:// 能改浏览器自己的设置。
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "浏览器工具只能打开和操作 http/https 网页，不能用于 {page_url}"
        ));
    }
    let host = bare_host(&url);
    let site = site_of(&url);
    if host_listed(&state.config.read().await.browser_blocked_sites, &host) {
        return Err(format!(
            "用户已在 cc-bridge 设置里禁止操作 {host}。请告诉用户，不要绕过。"
        ));
    }
    if allowed(state, page_url).await {
        return Ok(());
    }
    let gate = &state.browser.sites;
    let answer = gate.wait(&site, page_url, until, |r| ask_user(state, r));
    match answer.await? {
        Some(true) => Ok(()),
        Some(false) => Err(format!(
            "用户拒绝了对 {site} 的操作。请告诉用户并换别的办法，不要绕过。"
        )),
        None => Err(format!(
            "还在等用户确认能不能操作 {site}：确认框开着，用户点了就生效。请告诉用户去 cc-bridge 窗口里点，然后重试这一步。"
        )),
    }
}

async fn remember(state: &Arc<AppState>, site: &str) -> Result<(), String> {
    // 加锁顺序与 save_config 一致：先 db 后 config。
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    if host_listed(&config.browser_allowed_sites, site) {
        return Ok(());
    }
    let mut sites = config.browser_allowed_sites.clone();
    sites.push(site.to_string());
    crate::config::save_config_field(
        &db,
        "browser_allowed_sites",
        &serde_json::to_value(&sites).unwrap(),
    )?;
    config.browser_allowed_sites = sites;
    Ok(())
}

/// 发事件让前端弹窗，并推一条系统通知：cc-bridge 常缩在托盘里，光弹窗用户看不到。
/// 不主动把窗口切到前台，那会打断用户正在做的事。
#[cfg(feature = "notifications")]
fn ask_user(state: &AppState, req: &SiteRequest) -> bool {
    use tauri::Emitter;
    use tauri_plugin_notification::NotificationExt;
    let Some(app) = state.app_handle.lock().unwrap().clone() else {
        return false;
    };
    if app.emit("browser_site_request", req).is_err() {
        return false;
    }
    let _ = app
        .notification()
        .builder()
        .title("AI 请求操作网站")
        .body(format!("{}：请到 cc-bridge 窗口里确认", req.site))
        .show();
    true
}

#[cfg(not(feature = "notifications"))]
fn ask_user(_state: &AppState, _req: &SiteRequest) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn soon(ms: u64) -> Instant {
        Instant::now() + Duration::from_millis(ms)
    }

    /// 用户点得比客户端断开还晚：允许照样生效，拒绝在下次重试时告诉模型。
    #[tokio::test]
    async fn a_late_answer_still_counts() {
        let gate = SiteGate::default();
        let ans = |allow, always| Answer { allow, always };
        let r = gate.wait("a.cn", "https://a.cn/", soon(20), |_| true).await;
        assert_eq!(r, Ok(None));
        assert_eq!(gate.pending().len(), 1, "弹窗留着");
        // 重试不再弹第二个窗
        let r = gate.wait("a.cn", "https://a.cn/", soon(20), |_| panic!("又弹了一次"));
        assert_eq!(r.await, Ok(None));
        assert_eq!(gate.settle(0, ans(true, true)), Some(Some("a.cn".into())));
        assert!(gate.allowed_this_run.lock().unwrap().contains("a.cn"));
        assert_eq!(gate.settle(0, ans(true, true)), None);

        let r = gate.wait("b.cn", "https://b.cn/", soon(20), |_| true).await;
        assert_eq!(r, Ok(None));
        assert_eq!(gate.settle(1, ans(false, false)), Some(None));
        let again = || gate.wait("b.cn", "https://b.cn/", soon(20), |_| true);
        assert_eq!(again().await, Ok(Some(false)));
        assert_eq!(again().await, Ok(None), "拒绝只告诉一次，再试会重新问");
    }

    #[tokio::test]
    async fn everyone_waiting_gets_the_answer() {
        let gate = SiteGate::default();
        let one = || gate.wait("a.cn", "https://a.cn/", soon(2000), |_| true);
        let click = async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let no = Answer {
                allow: false,
                always: false,
            };
            gate.settle(0, no)
        };
        let (a, b, _) = tokio::join!(one(), one(), click);
        assert_eq!((a, b), (Ok(Some(false)), Ok(Some(false))));
        assert!(gate.denied_late.lock().unwrap().is_empty());
    }

    #[test]
    fn list_entry_covers_subdomains_only_on_label_boundary() {
        let list = vec!["Example.com".to_string(), " ".to_string()];
        assert!(host_listed(&list, "example.com"));
        assert!(host_listed(&list, "www.example.com"));
        assert!(!host_listed(&list, "badexample.com"));
        assert!(!host_listed(&list, "example.com.evil.cn"));
    }

    #[test]
    fn site_is_registrable_domain_but_ips_stay_whole() {
        let site = |u: &str| site_of(&url::Url::parse(u).unwrap());
        assert_eq!(site("https://OA.Example.com/a"), "example.com");
        assert_eq!(site("https://www.aier.com.cn"), "aier.com.cn");
        assert_eq!(site("http://192.168.1.10:8080/"), "192.168.1.10");
        assert_eq!(site("http://localhost:5173/"), "localhost");
        assert_eq!(site("http://[::1]:3000/"), "[::1]");
        assert_eq!(site("https://www.example.com./"), "example.com");
    }

    #[test]
    fn list_entries_become_plain_hosts() {
        let host = |s: &str| host_of(s).unwrap();
        assert_eq!(host("https://x.com/a?b"), "x.com");
        assert_eq!(host("x.com:8080"), "x.com");
        assert_eq!(host("*.x.com."), "x.com");
        assert_eq!(host("例子.cn"), "xn--fsqu00a.cn");
        assert_eq!(host_of("a b"), None);
    }
}
