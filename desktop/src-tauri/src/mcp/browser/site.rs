//! 网站授权：浏览器工具操作一个网站前，要么它在设置的名单里，要么用户在桌面弹窗里允许过。
//!
//! 对齐 Claude 桌面应用的「按网站授权」：被拒就告诉模型去跟用户说，不绕过。
//! 按主域名授权（批准 www.example.com 即放行 example.com 及其子域名），免得同一网站的
//! 各个子域名和登录跳转反复弹窗。允许分两种：只本次运行有效（记在内存），或加入名单（写进配置）。
//!
//! 设置里打开「允许所有网站」后不再弹窗；「不允许的网站」两种模式下都优先拦下。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

use crate::state::AppState;

const WAIT: Duration = Duration::from_secs(120);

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

#[derive(Default)]
pub struct SiteGate {
    allowed_this_run: StdMutex<HashSet<String>>,
    pending: StdMutex<HashMap<u64, (SiteRequest, oneshot::Sender<Answer>)>>,
    next: AtomicU64,
}

impl SiteGate {
    /// 前端点了允许/拒绝。返回 false 表示请求已经超时或被处理过。
    pub fn respond(&self, id: u64, answer: Answer) -> bool {
        match self.pending.lock().unwrap().remove(&id) {
            Some((_, tx)) => tx.send(answer).is_ok(),
            None => false,
        }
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

/// 检查模型要操作的页面地址。没授权过的网站弹窗问用户，最多等 2 分钟。
pub async fn authorize(state: &Arc<AppState>, page_url: &str) -> Result<(), String> {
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
            "浏览器工具只操作 http/https 页面，当前地址是 {page_url}。请先用 navigate 打开一个网页。"
        ));
    }
    let host = bare_host(&url);
    let site = site_of(&url);
    let gate = &state.browser.sites;
    {
        let c = state.config.read().await;
        if host_listed(&c.browser_blocked_sites, &host) {
            return Err(format!(
                "用户已在 cc-bridge 设置里禁止操作 {host}。请告诉用户，不要绕过。"
            ));
        }
        if c.browser_allow_all_sites
            || host_listed(&c.browser_allowed_sites, &host)
            || gate.allowed_this_run.lock().unwrap().contains(&site)
        {
            return Ok(());
        }
    }

    let id = gate.next.fetch_add(1, Ordering::SeqCst);
    let req = SiteRequest {
        id,
        site: site.clone(),
        url: page_url.to_string(),
    };
    let (tx, rx) = oneshot::channel();
    gate.pending.lock().unwrap().insert(id, (req.clone(), tx));
    if !ask_user(state, &req) {
        gate.pending.lock().unwrap().remove(&id);
        return Err(format!(
            "{site} 不在允许名单里，且无法弹出确认框。请让用户在 cc-bridge 设置里把它加入浏览器允许名单。"
        ));
    }
    let answer = tokio::time::timeout(WAIT, rx).await;
    gate.pending.lock().unwrap().remove(&id);
    match answer {
        Ok(Ok(a)) if a.allow => {
            // 「以后都允许」只记进名单，用户从名单里删掉就立即失效
            if a.always {
                remember(state, &site).await?;
            } else {
                gate.allowed_this_run.lock().unwrap().insert(site.clone());
            }
            Ok(())
        }
        Ok(Ok(_)) => Err(format!(
            "用户拒绝了对 {site} 的操作。请告诉用户并换别的办法，不要绕过。"
        )),
        _ => Err(format!(
            "等待用户确认操作 {site} 超过 2 分钟，已按拒绝处理。请告诉用户。"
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
        .body(format!(
            "{}：请到 cc-bridge 窗口里确认，2 分钟内不处理按拒绝",
            req.site
        ))
        .show();
    true
}

#[cfg(not(feature = "notifications"))]
fn ask_user(_state: &AppState, _req: &SiteRequest) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::{host_listed, host_of, site_of};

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
