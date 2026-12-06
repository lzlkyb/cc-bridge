//! 输入和审批共用的 HTTP 登记/等待/审计。执行权只由 mobile_execute 在 writer 前领取。
use super::approval::ApprovalAction;
use super::approval::{Outcome, RegisterError, ACK_TIMEOUT};
use super::execution::Execution;
use super::http::{audit, json_error, DeviceAuth, ReqCtx, INPUT_PER_MIN, WHEEL_PER_MIN};
use super::sessions::SessionReport;
use super::{input, store};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;

pub(super) fn valid_operation_id(id: &str) -> bool {
    (16..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub(super) struct Submission {
    pub key: String,
    pub data: String,
    pub approval_id: Option<String>,
    pub event: serde_json::Value,
}

pub(super) async fn submit(
    state: Arc<AppState>,
    ctx: ReqCtx,
    device: DeviceAuth,
    session: SessionReport,
    submission: Submission,
) -> Response {
    if !session.connected || session.ssh_session_id.is_empty() {
        return json_error(
            StatusCode::CONFLICT,
            "not-now",
            "终端已断开或桌面版本不支持安全写入",
        );
    }
    let is_approval = submission.approval_id.is_some();
    let waits = if is_approval {
        state.mobile.approvals()
    } else {
        state.mobile.inputs()
    };
    let execution = Execution {
        session_id: session.id.clone(),
        ssh_session_id: session.ssh_session_id.clone(),
        token_hash: device.token_hash.clone(),
        data: submission.data,
        approval_id: submission.approval_id,
    };
    let mut event = submission.event;
    let (outcome, timed_out) = match waits.enqueue(submission.key, execution) {
        Ok((id, rx)) => {
            event["requestId"] = id.clone().into();
            event["sessionId"] = session.id.clone().into();
            if is_approval {
                super::emit_approval(event)
            } else {
                super::emit_input(event)
            }
            match tokio::time::timeout(ACK_TIMEOUT, rx).await {
                Ok(Ok(outcome)) => (outcome, false),
                _ => (waits.timeout(&id), true),
            }
        }
        Err(RegisterError::Replay(outcome)) => (outcome, false),
        Err(RegisterError::Busy | RegisterError::Full) => {
            return json_error(
                StatusCode::CONFLICT,
                "busy",
                "上一条操作尚未确认，请先查看电脑终端，勿重复提交",
            );
        }
        Err(RegisterError::Conflict) => {
            return json_error(
                StatusCode::CONFLICT,
                "operation-conflict",
                "这次操作已经提交过，不能换内容重复执行",
            );
        }
    };
    let (success, error) = match &outcome {
        Outcome::Sent => (true, None),
        Outcome::Refused(message) | Outcome::Unknown(message) => (false, Some(message.clone())),
    };
    audit(
        &state,
        if is_approval {
            "mobile_approval"
        } else {
            "mobile_input"
        },
        serde_json::json!({"device":device.authed.name,"session":session.label}),
        success,
        error,
        Some(ctx.ip),
    )
    .await;
    response(outcome, is_approval, timed_out)
}

fn response(outcome: Outcome, approval: bool, timed_out: bool) -> Response {
    match outcome {
        Outcome::Sent => {
            Json(serde_json::json!({"status":if approval {"submitted"} else {"sent"}}))
                .into_response()
        }
        Outcome::Unknown(message) => {
            json_error(StatusCode::CONFLICT, "execution-unknown", &message)
        }
        Outcome::Refused(message) => json_error(
            if timed_out {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::CONFLICT
            },
            if timed_out {
                "desktop-unavailable"
            } else if approval {
                "not-waiting"
            } else {
                "not-now"
            },
            &message,
        ),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApproveBody {
    action: ApprovalAction,
    approval_id: String,
}

/// 手机点「允许 / 拒绝」。
///
/// 三道门在前：设备得有 `approve` 权限、会话还在清单里、**此刻**真的在等确认（`blocked:kind=permission`）。
/// 过了之后才登记并通知桌面端——按键必须落在「现在还在等」的终端上，而实时状态只有前端知道
///（Rust 的快照可能已经旧了）。桌面端最多 [`approval::ACK_TIMEOUT`] 内回话。
pub(super) async fn session_approval(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    device: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<ApproveBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "这台设备只有查看权限，请在电脑上处理审批",
        );
    }
    let Ok(Json(body)) = body else {
        return json_error(StatusCode::BAD_REQUEST, "bad-request", "请求格式不对");
    };
    let Some(session) = state.mobile.sessions().get(&id) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "session-not-found",
            "这个会话已经不在了，请回到列表重新进入",
        );
    };
    let waiting = session
        .agent
        .as_ref()
        .is_some_and(|a| a.state == "blocked" && a.kind.as_deref() == Some("permission"));
    if !waiting {
        return json_error(
            StatusCode::CONFLICT,
            "not-waiting",
            "这个会话现在没有在等你确认，请到电脑上看看",
        );
    }
    let current_id = session
        .agent
        .as_ref()
        .and_then(|a| a.approval_id.as_deref());
    if body.approval_id.is_empty() || current_id != Some(body.approval_id.as_str()) {
        return json_error(
            StatusCode::CONFLICT,
            "not-waiting",
            "审批内容已经变化，请刷新后重新核对",
        );
    }
    let submission = Submission {
        key: format!("approval:{}:{}", id, body.approval_id),
        data: body.action.key().to_string(),
        approval_id: Some(body.approval_id.clone()),
        event: serde_json::json!({"label":session.label,"action":body.action,"approvalId":body.approval_id}),
    };
    submit(state, ctx, device, session, submission).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InputBody {
    text: String,
    operation_id: String,
}

/// 手机往终端里发一句话。
///
/// 四道门在前：设备得有 `approve` 权限（能看 ≠ 能写）、每设备限流、正文清洗、会话还在清单里。
///
/// 🔴 **这里刻意不判 `agent` 状态**，和审批相反。审批只在 `blocked:kind=permission` 有意义，
/// 那个状态不会 300 毫秒内反复变；而输入要在 `idle` 放行、`working` 拒绝，这两个状态
/// 在一次工具调用前后高频切换，Rust 手里这份去抖快照总是偏旧——拿它判会误拒
/// 「明明已经回到输入框」的消息。所以状态判定只在前端做（它读的是 OSC 7501 的实时值），
/// 拒绝原因随 ack 回给手机。
pub(super) async fn session_input(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    device: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<InputBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "这台设备只有查看权限，不能向终端发送内容",
        );
    }
    let Ok(Json(body)) = body else {
        return json_error(StatusCode::BAD_REQUEST, "bad-request", "请求格式不对");
    };
    // 按**设备**限流，不按 IP：换一张网不该让同一台手机多打几句。
    if !state.mobile.limiter().allow(
        &format!("input:{}", device.authed.device_id),
        INPUT_PER_MIN,
        Duration::from_secs(60),
    ) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate-limited",
            "发送太频繁了，请稍后再试",
        );
    }
    let text = match input::clean(&body.text) {
        Ok(text) => text,
        Err(e) => {
            return json_error(StatusCode::BAD_REQUEST, e.code(), e.message());
        }
    };
    let Some(session) = state.mobile.sessions().get(&id) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "session-not-found",
            "这个会话已经不在了，请回到列表重新进入",
        );
    };
    if !valid_operation_id(&body.operation_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "缺少有效的单次操作编号，请刷新手机页面",
        );
    }
    let submission = Submission {
        key: format!("input:{}:{}", device.authed.device_id, body.operation_id),
        data: input::keystrokes(&text),
        approval_id: None,
        event: serde_json::json!({"label":session.label,"text":text}),
    };
    submit(state, ctx, device, session, submission).await
}

#[derive(Deserialize)]
pub(super) struct WheelBody {
    direction: i8,
    #[serde(default)]
    steps: Option<u8>,
}

/// 手机把「上翻 / 下翻」的意图交给桌面端。
///
/// 与 [`session_input`] 的区别不是风格，是语义，写在这里免得以后照着抄错：
///
/// 1. **不写 PTY、不进 `Waits`、不等回执。** 滚轮不是字节：它必须由桌面端在自己的
///    xterm 上合成 `WheelEvent`，因为「该不该滚」取决于 `buffer.type` 与
///    `mouseTrackingMode`（只有前端知道），而且坐标要落在桌面真实的单元格上——
///    `terminalScroll.ts` 里记着，坐标落错位置时 Claude Code 会把「滚动」当成
///    「移动对话框选项」。
/// 2. **不回话。** 滚轮可丢可合并；让手机等一次隧道往返（0.5–1.2 秒）会把滑动变成
///    一顿一顿的。滚没滚动，手机看画面就知道。
/// 3. **不审计。** 它不写字节，也不携带正文；逐条审计只会把审计日志刷穿
///    （一次上滑十几条）。限流与「只有 `approve` 权限能用」是这一层的边界。
pub(super) async fn session_wheel(
    State(state): State<std::sync::Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<WheelBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "这台设备只有查看权限，不能操作终端画面",
        );
    }
    let Ok(Json(body)) = body else {
        return json_error(StatusCode::BAD_REQUEST, "bad-request", "请求格式不对");
    };
    if body.direction != -1 && body.direction != 1 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "bad-request",
            "滚动方向只能是上或下",
        );
    }
    // 一次请求最多带 8 格：手机在快滑时会把连续格数合并进一个请求，给个上限防止
    // 「一步跨过整段历史」——那种跨度量在 TUI 里和按了 Home/End 没区别。
    let steps = body.steps.unwrap_or(1).clamp(1, 8);
    if !state.mobile.limiter().allow(
        &format!("wheel:{}", device.authed.device_id),
        WHEEL_PER_MIN,
        Duration::from_secs(60),
    ) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate-limited",
            "翻得太快了，请稍后再试",
        );
    }
    let Some(session) = state.mobile.sessions().get(&id) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "session-not-found",
            "这个会话已经不在了，请回到列表重新进入",
        );
    };
    if !session.connected || session.ssh_session_id.is_empty() {
        return json_error(StatusCode::CONFLICT, "not-now", "终端已断开");
    }
    super::emit_wheel(serde_json::json!({
        "sessionId": session.id,
        "label": session.label,
        "direction": body.direction,
        "steps": steps,
    }));
    Json(serde_json::json!({"status":"forwarded"})).into_response()
}
