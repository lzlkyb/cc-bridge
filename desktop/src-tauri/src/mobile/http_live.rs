//! One ordered input stream and latest-screen push. HTTP handlers remain the authority.
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::body::{to_bytes, Body};
use axum::extract::{
    ws::{Message, WebSocket, WebSocketUpgrade},
    FromRequestParts, OriginalUri, Path, State,
};
use axum::http::Request;
use axum::response::Response;
use axum::{
    routing::{get, post},
    Extension, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Semaphore};
use tower::ServiceExt;

use super::http::{session_terminal, DeviceAuth, ReqCtx};
use super::http_write::{
    session_approval, session_input, session_keys, session_mouse, session_wheel,
};
use crate::state::AppState;

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_MESSAGE: usize = 64 * 1024;
static CONNECTIONS: OnceLock<Arc<Semaphore>> = OnceLock::new();

#[derive(Deserialize)]
struct Hello {
    token: String,
    #[serde(default)]
    since: Option<u64>,
    #[serde(default)]
    epoch: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Command {
    Write {
        id: u64,
        action: Action,
        body: Value,
    },
    Ping {
        id: u64,
    },
    Resync,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Key,
    Mouse,
    Input,
    Approval,
    Wheel,
}
impl Action {
    fn path(&self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::Mouse => "mouse",
            Self::Input => "input",
            Self::Approval => "approval",
            Self::Wheel => "wheel",
        }
    }
}

/// 这次请求是不是「唯一被允许的 WebSocket 握手」。
///
/// 守卫（`http.rs` 的 `gate_mw`）默认拒绝一切带 `Upgrade` 的请求，只给这一个端点开口子。
/// 判定抽成纯函数放在这里、而不是写成 `gate_mw` 里的行内条件，是因为它坏掉的方式特别隐蔽：
/// 写错一个字符，所有握手都会被 403，而手机页会**静默退回 HTTP 轮询**——功能看起来正常，
/// 只是慢半拍，几乎不会有人报这个 bug。
///
/// 四个条件缺一不可：GET、`/api/sessions/<id>/live`、`Upgrade: websocket`、**带 Origin**。
/// 最后一条是 fail-closed 的关键：浏览器发起的 WS 一定带 Origin，不带的不是浏览器发的。
pub(super) fn is_live_upgrade(
    method: &axum::http::Method,
    path: &str,
    upgrade: Option<&str>,
    origin: Option<&str>,
) -> bool {
    *method == axum::http::Method::GET
        && path.starts_with("/api/sessions/")
        && path.ends_with("/live")
        && upgrade.is_some_and(|value| value.trim().eq_ignore_ascii_case("websocket"))
        && origin.is_some_and(|value| !value.trim().is_empty())
}

/// 令牌的**形态**校验：只约束「能不能安全地拿去查库」，有效性由 `DeviceAuth` 判定。
///
/// 令牌是 `mb_` + 64 位 hex，所以字符集是 ASCII 字母数字加下划线。先卡形态的好处是
/// 畸形输入（换行、斜杠、超长）根本走不到数据库与哈希那一步。
fn token_shape_ok(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 128
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// 首帧里的「接着上次」：`since`（帧序号）+ `epoch`（帧缓存代号）。
///
/// `epoch` 是桌面端生成的 UUID。手机可以在首帧里塞任意文本，所以先做形态约束；不合法时
/// **必须把 `since` 一起丢掉**——只清 `epoch` 而留着 `since`，会让另一台电脑（或重启后
/// 新建的缓存）被当成同一份，`read_with_epoch` 于是永远认为「没变化」，手机收不到整屏。
///
/// 空 `epoch` 是合法的：老客户端只传 `since`，由帧缓存自己决定要不要给整屏。
fn sanitize_resume(since: Option<u64>, epoch: String) -> (Option<u64>, String) {
    if epoch.len() > 128
        || !epoch
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return (None, String::new());
    }
    (since, epoch)
}

pub(super) async fn upgrade(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<ReqCtx>,
    Path(id): Path<String>,
    OriginalUri(uri): OriginalUri,
    ws: WebSocketUpgrade,
) -> Response {
    if !state
        .mobile
        .limiter()
        .allow(&format!("live:{}", ctx.ip), 30, Duration::from_secs(60))
    {
        return super::http::too_many();
    }
    let Ok(permit) = CONNECTIONS
        .get_or_init(|| Arc::new(Semaphore::new(32)))
        .clone()
        .try_acquire_owned()
    else {
        return super::http::too_many();
    };
    let prefix = uri.path().trim_end_matches("/live").to_string();
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            run(socket, state, ctx, id, prefix).await;
        })
}

fn routes(state: Arc<AppState>) -> Router {
    // Reuse the HTTP registration, rate limits, audit, and single-execution checks.
    Router::new()
        .route("/api/sessions/{id}/terminal", get(session_terminal))
        .route("/api/sessions/{id}/key", post(session_keys))
        .route("/api/sessions/{id}/mouse", post(session_mouse))
        .route("/api/sessions/{id}/input", post(session_input))
        .route("/api/sessions/{id}/approval", post(session_approval))
        .route("/api/sessions/{id}/wheel", post(session_wheel))
        .with_state(state)
}

fn request(ctx: ReqCtx, token: &str, path: &str, body: Option<Value>) -> Request<Body> {
    let mut req = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |v| Body::from(v.to_string())))
        .expect("validated live request");
    req.extensions_mut().insert(ctx);
    req
}

async fn authenticated(state: &Arc<AppState>, ctx: ReqCtx, token: &str) -> bool {
    if !token_shape_ok(token) {
        return false;
    }
    let (mut parts, _) = request(ctx, token, "/api/live", None).into_parts();
    DeviceAuth::from_request_parts(&mut parts, state)
        .await
        .is_ok()
        && super::http::entry_open(state, ctx.entry).await
}

async fn dispatch(
    router: &Router,
    ctx: ReqCtx,
    token: &str,
    path: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let response = router
        .clone()
        .oneshot(request(ctx, token, path, body))
        .await
        .expect("infallible router");
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap_or_default();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({"error":"internal"})),
    )
}

async fn send(
    socket: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    value: Value,
) -> bool {
    matches!(
        tokio::time::timeout(
            IO_TIMEOUT,
            socket.send(Message::Text(value.to_string().into()))
        )
        .await,
        Ok(Ok(()))
    )
}

async fn run(mut socket: WebSocket, state: Arc<AppState>, ctx: ReqCtx, id: String, prefix: String) {
    // Browser WebSockets cannot set Authorization. Authenticate in the first encrypted frame,
    // never in the URL/subprotocol (both can end up in access logs). No screen precedes auth.
    let Ok(Some(Ok(Message::Text(text)))) = tokio::time::timeout(IO_TIMEOUT, socket.recv()).await
    else {
        return;
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&text) else {
        return;
    };
    if !authenticated(&state, ctx, &hello.token).await {
        return;
    }
    let Some(session) = state
        .mobile
        .sessions()
        .get(&id)
        .filter(|s| s.connected && !s.ssh_session_id.is_empty())
    else {
        return;
    };
    let identity = session.ssh_session_id;
    let router = routes(state.clone());
    let (mut out, mut input) = socket.split();
    if !send(&mut out, json!({"type":"ready"})).await {
        return;
    }
    // Bounded reader allows writes to arrive without waiting a network RTT per key.
    // The executor below still awaits each local execution before starting the next.
    let (tx, mut rx) = mpsc::channel(16);
    let reader = tokio::spawn(async move {
        while let Some(Ok(message)) = input.next().await {
            match message {
                Message::Text(text) => {
                    let Ok(command) = serde_json::from_str::<Command>(&text) else {
                        break;
                    };
                    if tx.try_send(command).is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                Message::Ping(_) | Message::Pong(_) => {}
                _ => break,
            }
        }
    });
    // Epochs are generated UUIDs. Do not interpolate arbitrary query text.
    let (mut since, mut epoch) = sanitize_resume(hello.since, hello.epoch);
    let mut last_check = Instant::now() - Duration::from_secs(5);
    let mut hold_until = Instant::now();
    let mut tick = tokio::time::interval(Duration::from_millis(150));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        if reader.is_finished() {
            break;
        }
        // 关掉「同一网络直连」也要断：停止监听不会关掉已经升级的 WebSocket。
        if !super::http::entry_open(&state, ctx.entry).await
            || !state
                .mobile
                .sessions()
                .with_connected(&id, Some(&identity), || true)
                .unwrap_or(false)
        {
            break;
        }
        tokio::select! {
            command = rx.recv() => {
                let Some(command) = command else { break; };
                match command {
                    Command::Write { id: request_id, action, body } => {
                        // Acknowledgements and frames are independent on this transport.
                        let (status, body) = dispatch(&router, ctx, &hello.token, &format!("{prefix}/{}", action.path()), Some(body)).await;
                        if !send(&mut out, json!({"type":"result","id":request_id,"status":status,"body":body})).await { break; }
                    }
                    Command::Ping { id } => {
                        if !authenticated(&state, ctx, &hello.token).await || !send(&mut out, json!({"type":"pong","id":id})).await { break; }
                    }
                    Command::Resync => { since = None; epoch.clear(); }
                }
            }
            _ = tick.tick() => {
                if Instant::now() < hold_until { continue; }
                let read = state.mobile.frames().read_with_epoch(&id, since, Some(&epoch));
                let changed = match read {
                    super::frame::ReadResult::Unchanged { .. } => false,
                    super::frame::ReadResult::Frame { .. } => true,
                    // A new desktop terminal needs an initial sample; avoid hammering the HTTP handler meanwhile.
                    super::frame::ReadResult::NotFound => last_check.elapsed() >= Duration::from_millis(500),
                };
                if !changed && last_check.elapsed() < Duration::from_secs(5) { continue; }
                let path = format!("{prefix}/terminal?since={}&epoch={epoch}", since.unwrap_or(0));
                let (status, body) = dispatch(&router, ctx, &hello.token, &path, None).await;
                last_check = Instant::now();
                if status == 401 || status == 403 { break; }
                // 限流只是「这一拍先别拉」：滚轮 / 审批 / 拉帧共用同一个桶，因为拉帧拿到 429 就断开
                // 整条实时通道，会把正在等回执的写入一起判成「结果未知」。歇 1 秒再试。
                if status == 429 { hold_until = Instant::now() + Duration::from_secs(1); continue; }
                if status == 200 {
                    since = body["seq"].as_u64();
                    if let Some(value) = body["epoch"].as_str() { epoch = value.to_string(); }
                    if body["unchanged"] != true && !send(&mut out, json!({"type":"frame","body":body})).await { break; }
                }
            }
        }
    }
    reader.abort();
    let _ = tokio::time::timeout(IO_TIMEOUT, out.close()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Method;

    #[tokio::test]
    async fn mouse_live_action_reuses_authenticated_http_registration() {
        let command: Command = serde_json::from_value(json!({
            "type": "write", "id": 1, "action": "mouse",
            "body": {"operationId": "op-0123456789abcdef", "target": {
                "row": 0, "column": 0, "cols": 1, "rows": 1,
                "viewport": 0, "buffer": "normal", "revision": 0,
                "rowToken": "0123456789abcdef"
            }}
        }))
        .unwrap();
        let Command::Write { action, body, .. } = command else {
            panic!()
        };
        assert_eq!(action.path(), "mouse");
        let state = crate::mobile::testing::state("mouse-live");
        let ctx = ReqCtx {
            ip: "127.0.0.1".parse().unwrap(),
            entry: super::super::guard::Entry::Loopback,
        };
        let (status, body) = dispatch(
            &routes(state.clone()),
            ctx,
            "invalid-token",
            &format!("/api/sessions/t1/{}", action.path()),
            Some(body),
        )
        .await;
        assert_eq!(status, 401);
        assert_eq!(body["error"], "unauthorized");
        assert_eq!(state.mobile.mice().pending(), 0);
    }

    /// 守卫的 Upgrade 豁免只给这一个端点。
    ///
    /// 这条守卫坏掉不会让功能「不可用」——手机页会退回 HTTP 轮询，只是变慢，
    /// 所以必须由单测盯着，而不是靠人发现。
    #[test]
    fn only_the_live_endpoint_may_upgrade() {
        let origin = Some("https://ccb.example.com");
        let ws = Some("websocket");
        assert!(is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live",
            ws,
            origin
        ));
        // 头值大小写与空白不该影响判定（HTTP 头值是大小写不敏感的 token）。
        assert!(is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live",
            Some("WebSocket"),
            Some("http://127.0.0.1:7825")
        ));

        // 别的路径带 Upgrade 仍要被拒。
        assert!(!is_live_upgrade(&Method::GET, "/pair", ws, origin));
        assert!(!is_live_upgrade(&Method::GET, "/api/state", ws, origin));
        // 前缀/后缀都必须是完整的段，不能靠「包含」蒙过去。
        assert!(!is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live/extra",
            ws,
            origin
        ));
        assert!(!is_live_upgrade(&Method::GET, "/live", ws, origin));
        // 只放行 GET。
        assert!(!is_live_upgrade(
            &Method::POST,
            "/api/sessions/t1/live",
            ws,
            origin
        ));
        // 不是 websocket 的 upgrade（h2c 等）不能借这个口子。
        assert!(!is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live",
            Some("h2c"),
            origin
        ));
        assert!(!is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live",
            None,
            origin
        ));
        // 没有 Origin 的握手不是浏览器发的：fail-closed。
        assert!(!is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live",
            ws,
            None
        ));
        assert!(!is_live_upgrade(
            &Method::GET,
            "/api/sessions/t1/live",
            ws,
            Some("   ")
        ));
    }

    /// 首帧的令牌在查库之前先过形态校验。
    #[test]
    fn hello_token_shape_is_checked_before_the_database() {
        assert!(token_shape_ok("mb_0123456789abcdef"));
        assert!(token_shape_ok(&format!("mb_{}", "a".repeat(64))));
        // 长度上限按 128 算：129 个字符的令牌不可能是我们发的。
        assert!(token_shape_ok(&"a".repeat(128)));
        assert!(!token_shape_ok(&"a".repeat(129)));
        assert!(!token_shape_ok(""));
        // 换行、空格、斜杠、连字符都不该走到查库（`mb_` + hex 里没有它们）。
        for bad in ["mb 123", "mb-123", "mb/123", "mb_123\n", "mb_123\r"] {
            assert!(!token_shape_ok(bad), "{bad:?} 不该通过形态校验");
        }
    }

    /// 非法 `epoch` 必须把 `since` 一起丢掉，否则手机永远收不到整屏。
    #[test]
    fn a_bad_cache_epoch_drops_the_resume_point_too() {
        assert_eq!(
            sanitize_resume(Some(9), "3f2a-11".into()),
            (Some(9), "3f2a-11".into())
        );
        // 空 epoch 是「老客户端没传」：`since` 照旧生效。
        assert_eq!(
            sanitize_resume(Some(9), String::new()),
            (Some(9), String::new())
        );
        for bad in ["<script>", "a b", "a/b", "a\n"] {
            assert_eq!(
                sanitize_resume(Some(9), bad.into()),
                (None, String::new()),
                "{bad:?} 应同时清掉 epoch 与 since"
            );
        }
        assert_eq!(
            sanitize_resume(Some(9), "a".repeat(129)),
            (None, String::new())
        );
    }
}
