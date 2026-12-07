//! 输入和审批共用的 HTTP 登记/等待/审计。执行权只由 mobile_execute 在 writer 前领取。
use super::approval::ApprovalAction;
use super::approval::{Outcome, RegisterError, ACK_TIMEOUT};
use super::execution::Execution;
use super::http::{
    audit, json_error, DeviceAuth, ReqCtx, INPUT_PER_MIN, INSERT_PER_MIN, KEY_PER_MIN,
    WHEEL_PER_MIN,
};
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
use std::time::{Duration, Instant};

pub(super) fn valid_operation_id(id: &str) -> bool {
    (16..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub(super) struct Submission {
    pub channel: Channel,
    pub key: String,
    pub data: String,
    pub approval_id: Option<String>,
    pub event: serde_json::Value,
    /// 审计里额外记下的「按了哪个键」（符号名）。只有键通道填。
    ///
    /// 正文与审批**不记内容**：正文可能是密钥。符号名不是敏感信息，而「谁按了 Ctrl+C
    /// 把服务杀了」这种问题只靠设备名答不出来——所以键必须记，注释与实现要一致。
    pub audit_key: Option<String>,
}

/// 手机提交的是哪一类东西。三者的登记表、事件名、审计名、回执状态字都不同，
/// 用一个枚举把它们绑在一起，免得以后有人只改了其中一两处（比如换了事件名却没换表）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Channel {
    /// 审批按键：只走 `approvals` 表，登记键包含审批 id。
    Approval,
    /// 用户正文：清洗后加回车，同会话串行。
    Input,
    /// 编辑文字独立登记，已完成回执可淘汰，避免打字挤满整句提交的表。
    Insert,
    /// 白名单按键：不串行（连按要跟手），不携带正文。
    Key,
}

impl Channel {
    /// 同一会话里是否只允许一条未完成。
    ///
    /// 见 `execution::Execution::serial`：键的语义是「现在按一下」，排队等回执会让
    /// 手机上的选菜单卡成一帧一帧；正文则必须串行，否则先发的后到。
    fn serial(self) -> bool {
        matches!(self, Self::Approval | Self::Input)
    }

    /// 审计里的动作名。
    fn audit(self) -> &'static str {
        match self {
            Self::Approval => "mobile_approval",
            Self::Input => "mobile_input",
            Self::Insert => "mobile_insert",
            Self::Key => "mobile_key",
        }
    }

    /// 登记在哪张表里。键单独一张（`runtime::MobileRuntime::keys`）：
    /// 它的限流额度是正文的好几倍，共用一张表时连按两分钟就把 256 条占满、正文再也进不来。
    fn waits(self, state: &AppState) -> &super::execution::Waits {
        match self {
            Self::Approval => state.mobile.approvals(),
            Self::Input => state.mobile.inputs(),
            Self::Insert => state.mobile.inserts(),
            Self::Key => state.mobile.keys(),
        }
    }

    /// 成功回执里的状态字。手机页只看「成功与否」，这个字是给人看日志的。
    fn status(self) -> &'static str {
        match self {
            Self::Approval => "submitted",
            Self::Input | Self::Insert => "sent",
            Self::Key => "keyed",
        }
    }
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
    let execution = Execution {
        session_id: session.id.clone(),
        ssh_session_id: session.ssh_session_id.clone(),
        token_hash: device.token_hash.clone(),
        data: submission.data,
        approval_id: submission.approval_id,
        serial: submission.channel.serial(),
    };
    let mut event = submission.event;
    let waits = submission.channel.waits(&state);
    let (outcome, timed_out) = match waits.enqueue(submission.key, execution) {
        Ok((id, rx)) => {
            event["requestId"] = id.clone().into();
            event["sessionId"] = session.id.clone().into();
            match submission.channel {
                Channel::Approval => super::emit_approval(event),
                Channel::Input | Channel::Insert => super::emit_input(event),
                Channel::Key => super::emit_key(event),
            }
            match tokio::time::timeout(ACK_TIMEOUT, rx).await {
                Ok(Ok(outcome)) => (outcome, false),
                _ => (waits.timeout(&id), true),
            }
        }
        Err(RegisterError::Replay(outcome)) => (outcome, false),
        Err(RegisterError::Busy | RegisterError::Full) => {
            // 键不串行（`serial()`），所以它只可能撞上 `Full`；有了独立表 + 淘汰旧回执，
            // 那也得是「256 条键全悬着没回话」，不是「上一条还没确认」。拿正文那句文案
            // 去回键，用户会跑去电脑上看一个根本不存在的东西。
            if matches!(submission.channel, Channel::Key | Channel::Insert) {
                return json_error(
                    StatusCode::CONFLICT,
                    "keys-busy",
                    "按键太多，电脑端还没处理完，请稍后再试",
                );
            }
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
    let audit_params = audit_params(
        &device.authed.name,
        &session.label,
        submission.audit_key.as_deref(),
    );
    audit(
        &state,
        submission.channel.audit(),
        audit_params,
        success,
        error,
        Some(ctx.ip),
    )
    .await;
    response(outcome, submission.channel, timed_out)
}

/// 审计里记什么。**正文与审批不记内容**（正文可能是密钥），键则必须记下符号名：
/// 「谁按了 Ctrl+C 把服务杀了」只靠设备名答不出来。
fn audit_params(device: &str, session: &str, key: Option<&str>) -> serde_json::Value {
    let mut params = serde_json::json!({"device":device,"session":session});
    if let Some(key) = key {
        params["key"] = key.into();
    }
    params
}

/// 键通道的登记内容。抽出来是为了让「审计带不带 key」这条能被单测钉住：
/// 它的第一次写法只记了设备名与标签，注释却承诺记符号名，两边对不上。
fn key_submission(
    device_id: &str,
    operation_id: &str,
    key: &str,
    bytes: &str,
    label: &str,
) -> Submission {
    Submission {
        channel: Channel::Key,
        key: format!("key:{device_id}:{operation_id}"),
        data: bytes.to_string(),
        approval_id: None,
        event: serde_json::json!({"label":label,"key":key}),
        audit_key: Some(key.to_string()),
    }
}

fn response(outcome: Outcome, channel: Channel, timed_out: bool) -> Response {
    match outcome {
        Outcome::Sent => {
            let mut body = serde_json::json!({"status":channel.status()});
            if channel == Channel::Approval {
                body["confirmation"] = "current-selection".into();
            }
            Json(body).into_response()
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
            } else if channel == Channel::Approval {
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
        channel: Channel::Approval,
        key: format!("approval:{}:{}", id, body.approval_id),
        data: body.action.key().to_string(),
        approval_id: Some(body.approval_id.clone()),
        event: serde_json::json!({"label":session.label,"action":body.action,"approvalId":body.approval_id}),
        audit_key: None,
    };
    submit(state, ctx, device, session, submission).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InputBody {
    text: String,
    operation_id: String,
    #[serde(default)]
    action: input::InputAction,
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
        &format!(
            "{}:{}",
            if body.action == input::InputAction::Insert {
                "insert"
            } else {
                "input"
            },
            device.authed.device_id
        ),
        if body.action == input::InputAction::Insert {
            INSERT_PER_MIN
        } else {
            INPUT_PER_MIN
        },
        Duration::from_secs(60),
    ) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate-limited",
            "发送太频繁了，请稍后再试",
        );
    }
    let text = match match body.action {
        input::InputAction::Submit => input::clean(&body.text),
        input::InputAction::Insert => input::clean_text(&body.text),
    } {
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
        channel: if body.action == input::InputAction::Insert {
            Channel::Insert
        } else {
            Channel::Input
        },
        key: format!("input:{}:{}", device.authed.device_id, body.operation_id),
        data: input::text_keystrokes(&text, body.action),
        approval_id: None,
        event: serde_json::json!({"label":session.label,"text":text,"action":body.action}),
        audit_key: None,
    };
    submit(state, ctx, device, session, submission).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct KeyBody {
    /// 符号名，不是字节。合法值见 `input::KEY_NAMES`。
    key: String,
    operation_id: String,
}

/// 手机按下一个键（Esc / 方向 / Tab / Ctrl-C / 回车 / 数字）。
///
/// 与 [`session_input`] 的差别只有三点，其余（权限、限流、登记、回话、唯一执行点）完全一样：
///
/// 1. **正文不过 `input::clean`**。键本来就不是正文；它靠 [`input::key_bytes`] 的白名单
///    换字节，手机端无论传什么都变不出表外的字节。这条是「正文通道绝不含控制字符」
///    那条不变量能继续成立的原因。
/// 2. **不判 `agent` 状态**，而且这条比输入更需要。`working` 时 Esc / Ctrl+C 的**意义就是**
///    打断；`blocked:question` 时方向键与数字就是答案。拿状态去卡它等于把这些键全废掉。
/// 3. **不串行**（`Channel::Key`）。连按 ↑↑↑ 的第二个不该得到 `busy`。
///
/// 审计只记「按了哪个符号名」，不记字节——和正文一样，字节可能是别的东西。
pub(super) async fn session_keys(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    device: DeviceAuth,
    Path(id): Path<String>,
    body: Result<Json<KeyBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "这台设备只有查看权限，不能操作终端按键",
        );
    }
    let Ok(Json(body)) = body else {
        return json_error(StatusCode::BAD_REQUEST, "bad-request", "请求格式不对");
    };
    if !state.mobile.limiter().allow(
        &format!("key:{}", device.authed.device_id),
        KEY_PER_MIN,
        Duration::from_secs(60),
    ) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate-limited",
            "按得太快了，请稍后再试",
        );
    }
    // 白名单之外一律 400：这是唯一能把「表外字节」挡在 PTY 外面的地方。
    let Some(bytes) = input::key_bytes(&body.key) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "unknown-key",
            "这个按键不在允许的列表里",
        );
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
    let submission = key_submission(
        &device.authed.device_id,
        &body.operation_id,
        &body.key,
        bytes,
        &session.label,
    );
    submit(state, ctx, device, session, submission).await
}

#[derive(Deserialize)]
pub(super) struct WheelBody {
    direction: i8,
    #[serde(default)]
    steps: Option<u8>,
    /// 手机手里那一帧的 `seq`。带上它，这一滚的**结果帧**就随响应一起回去，
    /// 手机不必再单独发一条 `/terminal` —— 那正好是隧道上最贵的一条往返。
    #[serde(default)]
    since: Option<u64>,
    /// 数字 seq 只在这一缓存代次内有意义；缓存重建后必须返回全量。
    #[serde(default)]
    epoch: Option<String>,
}

/// 一击落下之后最多等这么久，看桌面端有没有把结果画上来。
///
/// 这段是「SSH 回写 + 程序重绘 + 前端补采」的量级（实测补采点 80 / 300 毫秒），
/// 350 是它们的上界。**等不到不是错**：有的终端本来就不接滚轮（普通屏、没开鼠标
/// 追踪），桌面端会静默丢弃，那就回「没变化」，让手机把预测的位移收回去。
const WHEEL_SETTLE: Duration = Duration::from_millis(350);
const WHEEL_SETTLE_POLL: Duration = Duration::from_millis(25);

/// 手机把「上翻 / 下翻」的意图交给桌面端。
///
/// 与 [`session_input`] 的区别不是风格，是语义，写在这里免得以后照着抄错：
///
/// 1. **不写 PTY。** 滚轮不是字节：它必须由桌面端在自己的 xterm 上合成 `WheelEvent`，
///    因为「该不该滚」取决于 `buffer.type` 与 `mouseTrackingMode`（只有前端知道），
///    而且坐标要落在桌面真实的单元格上——`terminalScroll.ts` 里记着，坐标落错位置时
///    Claude Code 会把「滚动」当成「移动对话框选项」。
/// 2. **不等执行回执，但响应里带回结算后的画面。** 滚轮不是一次「操作」，手机要的是
///    「滚完之后那一屏」。`emit` 之后最多等 350ms 看桌面有没有补采到新帧，有就把帧
///    一起回、没有就回 `unchanged` —— 一次往返干两件事，省掉隧道上最贵的那条
///    `GET /terminal`（实测单请求 0.9–3.1 秒）。滚没滚动手机看画面就知道，不回话术。
/// 3. **不进 `Waits`、不审计。** 它不写字节，也不携带正文；逐条审计只会把审计日志刷穿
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
    // 只等「画面」这一件事，不等终端里发生什么：滚轮写不写 PTY 由桌面端判定，
    // 这里既不确认它有没有滚，也不因为没滚而报错。
    let frames = state.mobile.frames();
    frame_reply(
        settle_frame(
            frames,
            &id,
            body.since,
            body.epoch.as_deref(),
            WHEEL_SETTLE,
            WHEEL_SETTLE_POLL,
        )
        .await,
    )
}

/// 等这一滚结算成新的一屏。`since` 之前已经有帧、但一直没变 ⇒ 到点就把「没变化」回上去。
///
/// 只拿 `&Frames`、把预算与轮询间隔当参数传进来，是为了能直接拿内存里的帧缓存测：
/// 不用造 `AppState`，也不用让单测真去等 350 毫秒。
async fn settle_frame(
    frames: &super::frame::Frames,
    id: &str,
    since: Option<u64>,
    epoch: Option<&str>,
    budget: Duration,
    poll: Duration,
) -> super::frame::ReadResult {
    let deadline = Instant::now() + budget;
    loop {
        let read = frames.read_with_epoch(id, since, epoch);
        match read {
            super::frame::ReadResult::Frame { .. } | super::frame::ReadResult::NotFound => {
                return read
            }
            super::frame::ReadResult::Unchanged { .. } => {}
        }
        if Instant::now() >= deadline {
            // 到点再读一次：这一段里可能刚好补上了，别把最新的一屏漏掉。
            return frames.read_with_epoch(id, since, epoch);
        }
        tokio::time::sleep(poll).await;
    }
}

/// 与 `GET /terminal` 同构的回包，手机侧共用同一段 `applyFrame`。
fn frame_reply(read: super::frame::ReadResult) -> Response {
    use super::frame::ReadResult;
    match read {
        ReadResult::NotFound => json_error(
            StatusCode::NOT_FOUND,
            "screen-unavailable",
            "这个会话还没有画面：可能刚打开，或已经关掉了",
        ),
        // `forwarded` 只是说明这一滚发出去了；`unchanged` 才是手机要不要重画画面的判据。
        ReadResult::Unchanged { seq } => {
            Json(serde_json::json!({ "seq": seq, "unchanged": true, "forwarded": true }))
                .into_response()
        }
        ReadResult::Frame { body, .. } => Json(body).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::frame::{FrameReport, Frames, ReadResult};
    use axum::body::to_bytes;
    use serde_json::{json, Value};

    #[test]
    fn input_action_defaults_to_submit_and_only_accepts_known_actions() {
        let body = json!({"text":"hi","operationId":"op-0123456789abcdef"});
        let legacy: InputBody = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(legacy.action, input::InputAction::Submit);
        let mut inserted = body.clone();
        inserted["action"] = json!("insert");
        assert_eq!(
            serde_json::from_value::<InputBody>(inserted)
                .unwrap()
                .action,
            input::InputAction::Insert
        );
        let mut invalid = body;
        invalid["action"] = json!("raw");
        assert!(serde_json::from_value::<InputBody>(invalid).is_err());
    }

    /// `FrameReport` 本身不带 seq：帧缓存每收到一帧自己 +1。这里只用行内容区分两屏。
    fn report(id: &str, tag: u16) -> FrameReport {
        serde_json::from_value(json!({
            "id": id,
            "update": {
                "full": true,
                "cols": 10,
                "rows": 1,
                "changed": [0],
                "lines": { "0": [[0, format!("第 {tag} 屏"), -1, -1, 0]] },
                "defaultFg": "#ffffff",
                "defaultBg": "#000000",
                "cursor": { "x": 0, "y": 0, "visible": true }
            }
        }))
        .expect("帧报告")
    }

    async fn body_of(res: Response) -> Value {
        let bytes = to_bytes(res.into_body(), 64 * 1024).await.expect("响应体");
        serde_json::from_slice(&bytes).expect("响应体是 JSON")
    }

    #[tokio::test]
    async fn approval_receipt_only_promises_current_selection_confirmation() {
        let approved = body_of(response(Outcome::Sent, Channel::Approval, false)).await;
        assert_eq!(
            approved,
            json!({"status":"submitted","confirmation":"current-selection"})
        );
        let key = body_of(response(Outcome::Sent, Channel::Key, false)).await;
        assert_eq!(key, json!({"status":"keyed"}));
    }

    #[tokio::test]
    async fn wheel_with_an_old_cache_epoch_gets_a_full_frame_immediately() {
        let frames = Frames::new();
        frames.apply(report("t1", 1));
        let started = Instant::now();
        let read = settle_frame(
            &frames,
            "t1",
            Some(999),
            Some("old-cache-epoch"),
            Duration::from_secs(2),
            Duration::from_millis(1),
        )
        .await;
        let body = body_of(frame_reply(read)).await;
        assert_eq!(body["full"], json!(true));
        assert!(body["epoch"]
            .as_str()
            .is_some_and(|value| value != "old-cache-epoch"));
        assert!(started.elapsed() < Duration::from_millis(300));
    }

    #[test]
    fn wheel_request_accepts_epoch_without_breaking_older_clients() {
        let old: WheelBody = serde_json::from_value(json!({"direction":1,"since":5})).unwrap();
        assert!(old.epoch.is_none());
        let current: WheelBody =
            serde_json::from_value(json!({"direction":1,"since":5,"epoch":"cache-A"})).unwrap();
        assert_eq!(current.epoch.as_deref(), Some("cache-A"));
    }

    /// 键的审计必须带上符号名；正文与审批不带任何内容（正文可能是密钥）。
    ///
    /// 这条守的是 `session_keys` 注释里那句承诺——「审计只记按了哪个符号名，不记字节」。
    /// 实现一度只记了设备名与标签，出了「谁按了 Ctrl+C」这种问题日志里答不出来。
    /// 两段都要钉：登记里有没有带（`key_submission`），以及带进去会不会真的写进审计参数。
    #[test]
    fn audit_records_the_key_name_but_never_the_sentence() {
        let submission = key_submission("dev-1", "op-0123456789abcdef", "ctrl-c", "\u{3}", "编译");
        assert_eq!(submission.channel, Channel::Key);
        assert_eq!(
            submission.audit_key.as_deref(),
            Some("ctrl-c"),
            "键登记必须带上符号名，否则审计里只剩设备名"
        );
        assert_eq!(submission.data, "\u{3}", "写进终端的是白名单映射出的字节");

        let keyed = audit_params("我的手机", "编译 NC 补丁", submission.audit_key.as_deref());
        assert_eq!(keyed["key"], json!("ctrl-c"));
        assert_eq!(keyed["device"], json!("我的手机"));
        assert_eq!(keyed["session"], json!("编译 NC 补丁"));

        let plain = audit_params("我的手机", "编译 NC 补丁", None);
        assert!(
            plain.get("key").is_none(),
            "正文与审批不能带 key 字段，更不能带内容"
        );
        assert_eq!(plain.as_object().expect("对象").len(), 2);
    }

    #[tokio::test]
    async fn a_new_frame_ends_the_wait_immediately() {
        let frames = Frames::new();
        frames.apply(report("t1", 1));
        // 手机手里是 seq 0（还没拿过帧）：第一次读就该给整屏，不等预算。
        let got = settle_frame(
            &frames,
            "t1",
            Some(0),
            None,
            Duration::from_secs(2),
            Duration::from_millis(1),
        )
        .await;
        let ReadResult::Frame { seq, body } = got else {
            panic!("应该给一屏");
        };
        assert_eq!(seq, 1);
        assert_eq!(body["full"], json!(true));
    }

    #[tokio::test]
    async fn a_frame_that_arrives_during_the_wait_is_picked_up() {
        // 手机手里已经是 seq 1：此刻读是 Unchanged，必须继续等桌面补采。
        let shared = Arc::new(Frames::new());
        shared.apply(report("t1", 1));
        let writer = Arc::clone(&shared);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(12)).await;
            writer.apply(report("t1", 2));
        });
        let got = settle_frame(
            &shared,
            "t1",
            Some(1),
            None,
            Duration::from_millis(300),
            Duration::from_millis(2),
        )
        .await;
        let ReadResult::Frame { seq, body } = got else {
            panic!("等待期间补上的新帧要能拿到");
        };
        assert_eq!(seq, 2);
        assert_eq!(body["lines"]["0"][0][1], json!("第 2 屏"));
    }

    #[tokio::test]
    async fn no_new_frame_returns_unchanged_at_the_deadline() {
        let frames = Frames::new();
        frames.apply(report("t1", 1));
        let started = Instant::now();
        let got = settle_frame(
            &frames,
            "t1",
            Some(1),
            None,
            Duration::from_millis(20),
            Duration::from_millis(2),
        )
        .await;
        assert!(matches!(got, ReadResult::Unchanged { seq: 1 }));
        assert!(
            started.elapsed() < Duration::from_millis(300),
            "到点必须返回，不能一直挂着"
        );
    }

    #[tokio::test]
    async fn missing_session_does_not_wait_for_the_budget() {
        let frames = Frames::new();
        let started = Instant::now();
        let got = settle_frame(
            &frames,
            "gone",
            Some(1),
            None,
            Duration::from_secs(2),
            Duration::from_millis(1),
        )
        .await;
        assert!(matches!(got, ReadResult::NotFound));
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "没有帧就不该空等 350 毫秒"
        );
    }

    #[tokio::test]
    async fn wheel_reply_carries_the_settled_frame_or_unchanged() {
        // 有帧：回包与 GET /terminal 同构，手机直接塞给 applyFrame。
        let frames = Frames::new();
        frames.apply(report("t1", 1));
        let read = settle_frame(&frames, "t1", Some(0), None, Duration::ZERO, Duration::ZERO).await;
        let res = frame_reply(read);
        assert_eq!(res.status(), StatusCode::OK);
        let body = body_of(res).await;
        assert_eq!(body["seq"], json!(1));
        assert_eq!(body["rows"], json!(1));

        // 远端把这一滚丢了：回 unchanged，手机据此把预测位移缓动收回去。
        let res = frame_reply(ReadResult::Unchanged { seq: 7 });
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            body_of(res).await,
            json!({ "seq": 7, "unchanged": true, "forwarded": true })
        );

        // 没有画面：仍走既有错误码，手机端 errorText 有对应文案。
        let res = frame_reply(ReadResult::NotFound);
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(body_of(res).await["error"], json!("screen-unavailable"));
    }
}
