//! 浏览器工具的网站授权弹窗：前端收到 `browser_site_request` 事件后弹窗，用户选完调这里。

use std::sync::Arc;

use tauri::State;

use crate::mcp::browser::site::{Answer, SiteRequest};
use crate::state::AppState;

/// 返回 false：请求已超时（工具那边已按拒绝处理），前端应提示用户。
#[tauri::command]
pub async fn browser_site_respond(
    state: State<'_, Arc<AppState>>,
    id: u64,
    allow: bool,
    always: bool,
) -> Result<bool, String> {
    Ok(state.browser.sites.respond(id, Answer { allow, always }))
}

/// 窗口晚于请求打开或刷新过时，用它补上还在等的请求。
#[tauri::command]
pub async fn browser_site_pending(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<SiteRequest>, String> {
    Ok(state.browser.sites.pending())
}
