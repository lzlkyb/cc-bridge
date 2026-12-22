//! 手机查看 AI 最近的电脑操作，以及让它停下。记录本身在 `mcp::desktop::trail`。

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde_json::json;

use super::http::{audit, internal, json_error, DeviceAuth};
use super::store;
use crate::config::DesktopLevel;
use crate::mcp::desktop::trail;
use crate::state::AppState;

pub(super) async fn steps(State(state): State<Arc<AppState>>, _: DeviceAuth) -> Response {
    let control = state.config.read().await.desktop_level() == DesktopLevel::Control;
    Json(json!({ "control": control, "steps": trail::steps() })).into_response()
}

/// 页面的 CSP 只放行 data: 图片，而且请求要带令牌，所以不能直接给图片地址。
pub(super) async fn image(_: DeviceAuth, Path(id): Path<u64>) -> Response {
    match trail::jpeg(id) {
        Some(jpeg) => {
            let url = format!("data:image/jpeg;base64,{}", B64.encode(jpeg));
            Json(json!({ "image": url })).into_response()
        }
        None => json_error(StatusCode::NOT_FOUND, "not-found", "这张截图已经清掉了"),
    }
}

/// 停下正在做的操作，并把设置从「可以操作」降为「只看」；要恢复只能在电脑上改。
pub(super) async fn stop(State(state): State<Arc<AppState>>, device: DeviceAuth) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "这台设备只有查看权限，请在电脑上停止",
        );
    }
    let saved = {
        // 加锁顺序与 save_config 一致：先 db 后 config。
        let db = state.db.lock().await;
        let mut config = state.config.write().await;
        config.desktop_control = false;
        // 要在写锁里置位：动手工具是读着配置解除停止的，否则可能把这一次冲掉
        trail::stop();
        crate::config::save_config_field(&db, "desktop_control", &json!(false))
    };
    let error = saved.as_ref().err().cloned();
    audit(
        &state,
        "mobile_desktop_stop",
        json!({ "device": device.authed.name }),
        error.is_none(),
        error,
        Some(device.ip),
    )
    .await;
    super::notify_status_changed();
    match saved {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => internal("保存「只看」失败", e),
    }
}
