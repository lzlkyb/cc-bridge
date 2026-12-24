//! 手机入口的 HTTP 层：路由、守卫、鉴权、配对。
//!
//! 与 `mcp/http.rs` 完全分开：那个端口挂着 `/mcp` 与 `/transfer`，是给远端 AI 用的；
//! 这里只有手机需要的几样，`/mcp*`、`/transfer` 在这个入口上不存在（方案 §16.2）。
//!
//! 普通响应带 `Content-Length`，不使用分块流。终端长连接单独走 WebSocket，
//! 隧道的 Upgrade 补丁见 vendor/CC-BRIDGE-PATCHES.md。

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use axum::{
    extract::{ConnectInfo, Path, Query, Request, State},
    http::{header, request::Parts, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;

use super::frame::ReadResult as FrameRead;
use super::guard::{self, Entry, GuardInput, GuardPolicy};
use super::handoff::{self, HandoffError};
use super::history::Page as HistoryPage;
use super::http_write::{
    session_approval, session_input, session_keys, session_mouse, session_wheel,
};
use super::pair::PairError;
use super::store::{self, Authed};
use super::{runtime, token, web};
use crate::state::AppState;

/// 回环入口的首选端口：隧道指向它。
pub const LOOPBACK_PORT: u16 = 7824;
/// 局域网入口的首选端口。
pub const LAN_PORT: u16 = 7825;
/// 首选端口被占时向后顺延的次数。
const PORT_ATTEMPTS: u16 = 8;

const BODY_LIMIT: usize = 64 * 1024;
const CONCURRENCY: usize = 64;
const TIMEOUT: Duration = Duration::from_secs(20);
/// 每个来源每秒的 `/health` 次数。
const HEALTH_PER_SEC: usize = 10;
/// 每个来源每分钟的配对相关请求数（查信息 + 提交配对共用一个桶）。
const PAIR_PER_MIN: usize = 20;
/// 已验证设备的非键盘请求预算：容纳双标签页轮询与滚轮，设备之间不争额度。
const API_PER_MIN: usize = 600;
/// 来源总包络在查库前生效；有效令牌也不能绕过来源的滥用上限。
const TRAFFIC_PER_MIN: usize = 6000;
/// 每个来源每分钟的鉴权尝试数——在查库**之前**限，别让人拿乱造的令牌刷数据库。
const AUTH_PER_MIN: usize = 240;
/// 每台设备每分钟能往终端里发几句话。人打字一条条发，30 已经是「不太可能是手打」的量；
/// 拿到令牌的脚本也不该能连续灌命令（这条比审批更该收着——它直接往远端打字节）。
pub(super) const INPUT_PER_MIN: usize = 30;
/// 每台设备每分钟能发多少次滚轮。一次上滑就是十几格，且手机会把连续格数合并成一个请求，
/// 所以正常使用远低于这个数；它只用来挡住「拿着令牌无限刷」这一种情况。
///
/// 滚轮不写字节，但它能改远端应用的状态（vim 里滚、对话框里移选项），所以仍要收着。
pub(super) const WHEEL_PER_MIN: usize = 300;
/// 每台设备每分钟能按多少个键。比正文的 30 宽一档：连按 ↑ 选菜单、连按 Tab 补都是
/// 每秒好几下的动作，用正文那个额度会让「按住不放」直接撞限流。
///
/// 这个额度只管「手速上限」，挡的是拿着令牌的脚本，不是人。键不携带正文，
/// 所以它比 [`INPUT_PER_MIN`] 宽松一档不会放宽任何内容层面的限制。
pub(super) const KEY_PER_MIN: usize = 600;
/// 逐字符插入与整句提交分开计数，外接键盘不消耗命令额度。
pub(super) const INSERT_PER_MIN: usize = 600;
/// 有效写令牌的鉴权包络，覆盖插字、按键、点按与提交；不占读取预算。
const WRITE_AUTH_PER_MIN: usize = INSERT_PER_MIN + KEY_PER_MIN * 2 + INPUT_PER_MIN + 30;
/// 令牌长度上限（`mb_` + 64 位十六进制，留点余量）。超长直接拒，不进哈希。
const MAX_TOKEN_LEN: usize = 128;

/// 守卫放行后关于这次请求的事实，后面的处理器与鉴权都用它。
#[derive(Debug, Clone, Copy)]
pub struct ReqCtx {
    pub ip: IpAddr,
    pub entry: Entry,
}

/// 一个已经在跑的监听。
pub struct Listener {
    pub port: u16,
    pub task: tauri::async_runtime::JoinHandle<()>,
}

fn text_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn pair_key(ip: IpAddr) -> String {
    format!("pair:{ip}")
}

fn api_key(device_id: &str) -> String {
    format!("api:{device_id}")
}

fn entry_name(entry: Entry) -> &'static str {
    match entry {
        Entry::Lan => store::ENTRY_LAN,
        Entry::Loopback => store::ENTRY_TUNNEL,
    }
}

pub(super) fn json_error(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": code, "message": message })),
    )
        .into_response()
}

pub(super) fn too_many() -> Response {
    json_error(
        StatusCode::TOO_MANY_REQUESTS,
        "rate-limited",
        "请求过于频繁，请稍后再试",
    )
}

pub(super) fn internal(context: &str, err: String) -> Response {
    log::error!("[mobile] {context}：{err}");
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "电脑端出了点问题，请稍后重试",
    )
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then_some(token)
}

async fn default_permission(state: &AppState) -> String {
    let raw = state.config.read().await.mobile_default_permission.clone();
    if store::permission_valid(&raw) {
        raw
    } else {
        store::PERMISSION_APPROVE.to_string()
    }
}

fn device_info(authed: &Authed, token_hash: &str) -> serde_json::Value {
    serde_json::json!({
        "id": authed.device_id,
        "name": authed.name,
        "permission": authed.permission,
        "tail": token::tail(token_hash),
        "expiresAtMs": authed.last_seen_ms + store::SESSION_TTL_MS,
    })
}

/// 配对、撤销、审批这类手机相关动作写进桥的审计（方案 §十六）。受审计总开关管；
/// 令牌与配对码**不进**参数，只记设备名、尾号与来源。
pub(crate) async fn audit(
    state: &AppState,
    tool: &str,
    params: serde_json::Value,
    success: bool,
    error: Option<String>,
    ip: Option<IpAddr>,
) {
    if !state.config.read().await.audit_enabled {
        return;
    }
    let entry = crate::audit::new_entry(
        tool,
        &params.to_string(),
        success,
        error,
        ip.map(|i| i.to_string()),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    );
    if let Err(e) = crate::audit::write_audit_log(&state.data_dir, &entry) {
        log::warn!("[mobile] 写审计失败（{tool}）：{e}");
    }
}

// ── 守卫 ──────────────────────────────────────────────────

#[derive(Clone)]
struct Gate {
    state: std::sync::Arc<AppState>,
    entry: Entry,
    port: u16,
    /// 这个监听是不是 TLS 的。守卫据此把局域网入口的明文请求全部挡掉。
    tls: bool,
}

/// 这个入口此刻是否仍然开放。
///
/// 停止监听只是 abort 了接受新连接的循环；axum 给每条连接单独 spawn，已建立的
/// keep-alive / h2 / WebSocket 连接不会随之断开。所以每个请求（以及实时通道的每一轮）
/// 都要复查开关：关掉「同一网络直连」或整体关闭手机连接后，旧连接上的请求一律拒绝。
pub(crate) async fn entry_open(state: &AppState, entry: Entry) -> bool {
    let config = state.config.read().await;
    config.mobile_enabled && (entry != Entry::Lan || config.mobile_lan_enabled)
}

async fn gate_mw(State(gate): State<Gate>, mut req: Request, next: Next) -> Response {
    if !entry_open(&gate.state, gate.entry).await {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "entry-closed",
            "这个入口已在电脑上关闭",
        );
    }
    let headers = req.headers().clone();
    let lan_ips = gate.state.cached_lan_ips();
    let (host_name, _) = guard::split_host_port(text_header(&headers, "host").unwrap_or("").trim());
    let tunnel_host = gate.state.mobile.tunnel_host_for(host_name);
    let policy = GuardPolicy {
        port: gate.port,
        lan_ips: &lan_ips,
        tunnel_host: tunnel_host.as_deref(),
        // 这个监听是不是 TLS 由 `listen_tls` 决定，不在这里猜。局域网入口一定是 TLS，
        // 回环入口永远不是（它只给本机的隧道客户端用）。
        lan_tls: gate.tls,
    };
    let input = GuardInput {
        entry: gate.entry,
        method: req.method().clone(),
        host: text_header(&headers, "host"),
        origin: text_header(&headers, "origin"),
        fetch_site: text_header(&headers, "sec-fetch-site"),
        fetch_mode: text_header(&headers, "sec-fetch-mode"),
        fetch_dest: text_header(&headers, "sec-fetch-dest"),
        // Only `/api/sessions/<id>/live` may upgrade; it still passes the same Host/Origin
        // checks. 判定本身在 `http_live::is_live_upgrade`（有单测），这里只负责取头。
        upgrade: headers.contains_key(header::UPGRADE)
            && !super::http_live::is_live_upgrade(
                req.method(),
                req.uri().path(),
                text_header(&headers, "upgrade"),
                text_header(&headers, "origin"),
            ),
        forwarded_proto: text_header(&headers, "x-forwarded-proto"),
    };
    let rejected = guard::check(&input, &policy).err();
    if let Some(reject) = rejected {
        log::debug!("[mobile] {:?} 入口拒绝：{:?}", gate.entry, reject);
        return json_error(
            reject.status(),
            reject.code(),
            if reject == guard::Rejection::TlsRequired {
                "这个入口不是加密的，已拒绝访问；请用手机扫码打开加密入口"
            } else {
                "访问方式不受支持，请用手机相机扫码打开"
            },
        );
    }
    // 没拿到对端地址（不该发生）时记成 0.0.0.0：所有「未知来源」共用一个限流桶。
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip())
        .unwrap_or(IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED));
    let ip = guard::client_ip(gate.entry, peer, text_header(&headers, "cf-connecting-ip"));
    if !gate.state.mobile.ban().check(ip) {
        return json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "banned",
            "失败次数过多，已暂时拒绝连接",
        );
    }
    req.extensions_mut().insert(ReqCtx {
        ip,
        entry: gate.entry,
    });

    let mut res = next.run(req).await;
    let out = res.headers_mut();
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    out.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

// ── 鉴权 ──────────────────────────────────────────────────

/// 已通过设备令牌鉴权的调用者。
pub struct DeviceAuth {
    pub authed: Authed,
    pub token_hash: String,
    pub ip: IpAddr,
    pub demand_epoch: u64,
}

impl axum::extract::FromRequestParts<std::sync::Arc<AppState>> for DeviceAuth {
    type Rejection = Response;

    fn from_request_parts(
        parts: &mut Parts,
        state: &std::sync::Arc<AppState>,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        let state = state.clone();
        async move {
            let unauthorized = || {
                json_error(
                    StatusCode::UNAUTHORIZED,
                    "unauthorized",
                    "连接已失效，请重新扫码配对",
                )
            };
            let Some(ctx) = parts.extensions.get::<ReqCtx>().copied() else {
                return Err(unauthorized());
            };
            let Some(presented) = bearer(&parts.headers) else {
                return Err(json_error(StatusCode::UNAUTHORIZED, "no-token", "尚未配对"));
            };
            if presented.len() > MAX_TOKEN_LEN {
                return Err(unauthorized());
            }
            let limiter = state.mobile.limiter();
            if !limiter.allow(
                &format!("traffic:{}", ctx.ip),
                TRAFFIC_PER_MIN,
                Duration::from_secs(60),
            ) {
                return Err(too_many());
            }
            let auth_key = format!("auth:{}", ctx.ip);
            let Some(auth_ticket) =
                limiter.reserve(&auth_key, AUTH_PER_MIN, Duration::from_secs(60))
            else {
                return Err(too_many());
            };
            let token_hash = token::hash(presented);
            let now = store::now_ms();
            let demand_epoch = state.mobile.demand().epoch();
            let found = {
                let conn = state.db.lock().await;
                store::authenticate(&conn, &token_hash, now)
                    .map_err(|e| internal("查询手机令牌失败", e))?
            };
            let Some(authed) = found else {
                state.mobile.ban().record_failure(ctx.ip);
                return Err(unauthorized());
            };
            // 旧 LAN 明文令牌不得转用 HTTPS 入口；必须重新安全配对。
            if authed.entry != entry_name(ctx.entry) {
                return Err(unauthorized());
            }
            // 令牌有效：记一笔「这台设备此刻在」。桌面端的「N 台手机已连接」读的是它。
            state.mobile.note_seen(&authed.device_id, Instant::now());
            // 有效读取退还鉴权票据，改用设备预算；无效令牌和只读写入仍占来源鉴权预算。
            let path = parts.uri.path();
            let write_channel =
                path.ends_with("/key") || path.ends_with("/input") || path.ends_with("/mouse");
            if write_channel && authed.permission == store::PERMISSION_APPROVE {
                if !limiter.allow(
                    &format!("write-auth:{}", authed.device_id),
                    WRITE_AUTH_PER_MIN,
                    Duration::from_secs(60),
                ) {
                    limiter.refund(&auth_key, auth_ticket);
                    return Err(too_many());
                }
                limiter.refund(&auth_key, auth_ticket);
            } else if !write_channel {
                limiter.refund(&auth_key, auth_ticket);
                if !limiter.allow(
                    &api_key(&authed.device_id),
                    API_PER_MIN,
                    Duration::from_secs(60),
                ) {
                    return Err(too_many());
                }
            }
            {
                let conn = state.db.lock().await;
                if let Err(e) = store::touch(&conn, &token_hash, authed.last_seen_ms, now) {
                    log::warn!("[mobile] 续期失败：{e}");
                }
            }
            Ok(DeviceAuth {
                authed,
                token_hash,
                ip: ctx.ip,
                demand_epoch,
            })
        }
    }
}

// ── 处理器 ────────────────────────────────────────────────

async fn health(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
) -> Response {
    if !state.mobile.limiter().allow(
        &format!("health:{}", ctx.ip),
        HEALTH_PER_SEC,
        Duration::from_secs(1),
    ) {
        return too_many();
    }
    Json(serde_json::json!({
        "status": "ok",
        "service": "cc-bridge-mobile",
        "entry": ctx.entry.as_str(),
    }))
    .into_response()
}

async fn page() -> Response {
    let mut res = (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CONTENT_SECURITY_POLICY, web::CSP),
        ],
        // debug 构建每次现读磁盘（见 `web::page_live`），所以这个响应不能进缓存：
        // 否则改完代码刷新手机，拿到的还是浏览器里那份旧的，白白多一次「怎么没变」。
        web::page_live(),
    )
        .into_response();
    if cfg!(debug_assertions) {
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    res
}

async fn notification_worker() -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                "application/javascript; charset=utf-8",
            ),
            (header::CACHE_CONTROL, "no-store"),
            (
                header::HeaderName::from_static("service-worker-allowed"),
                "/",
            ),
        ],
        super::web::notification_worker_live(),
    )
        .into_response()
}

#[derive(Deserialize)]
struct PairInfoQuery {
    /// 二维码链接里带的配对码。手机在配对前先问一次「这是哪台电脑」。
    code: Option<String>,
}

async fn pair_info(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    query: Result<Query<PairInfoQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    if !state
        .mobile
        .limiter()
        .allow(&pair_key(ctx.ip), PAIR_PER_MIN, Duration::from_secs(60))
    {
        return too_many();
    }
    let permission = default_permission(&state).await;
    // 🔴 这个接口在鉴权之前（手机还没有令牌），所以**主机名只给手里拿着当前那张码的人**。
    // 否则任何拿到入口地址的人——隧道域名会进证书透明度日志、也会被随机扫描——都能问出
    // 这台机器叫什么（主机名常带用户名或公司名）。码不对就返回空串，手机页显示「这台电脑」。
    let code = query.ok().and_then(|Query(q)| q.code).unwrap_or_default();
    let known = state
        .mobile
        .pairing()
        .matches(&code, store::now_ms().max(0) as u64);
    Json(serde_json::json!({
        "computerName": if known { crate::config::device_hostname() } else { String::new() },
        "defaultPermission": permission,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
}

async fn pair(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    headers: HeaderMap,
    body: Result<Json<PairBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if !state
        .mobile
        .limiter()
        .allow(&pair_key(ctx.ip), PAIR_PER_MIN, Duration::from_secs(60))
    {
        return too_many();
    }
    let Ok(Json(body)) = body else {
        return json_error(StatusCode::BAD_REQUEST, "invalid", "请求格式不正确");
    };
    if body.code.is_empty() || body.code.len() > 128 {
        return json_error(StatusCode::BAD_REQUEST, "invalid", "配对码无效或已被使用");
    }
    let now = store::now_ms();
    match state
        .mobile
        .pairing()
        .consume(&body.code, now.max(0) as u64)
    {
        Ok(()) => {}
        Err(PairError::Expired) => {
            // 🔴 过期不记失败次数：码本来就只有 60 秒，手机解锁 + 隧道首开经常就要十几秒，
            // 手慢一点很正常。记进去会让用户在完全没猜错的情况下被自己的 IP 封 15 分钟
            // （走隧道时封的是手机公网出口），而手机只显示「失败次数过多」，刷新二维码也没用。
            // 能持续猜错的只有 `Invalid`，那才是需要计数的那一种。
            log::warn!(
                "[手机连接] 配对失败：二维码已过期（{}）",
                entry_name(ctx.entry)
            );
            return json_error(
                StatusCode::GONE,
                "expired",
                "二维码已过期，请在电脑上刷新后重新扫码",
            );
        }
        Err(PairError::Invalid) => {
            state.mobile.ban().record_failure(ctx.ip);
            log::warn!(
                "[手机连接] 配对失败：配对码无效或已被使用（{}）",
                entry_name(ctx.entry)
            );
            return json_error(StatusCode::BAD_REQUEST, "invalid", "配对码无效或已被使用");
        }
    }

    // 码已消费。从这里开始出错就该让用户重扫，而不是再试同一个码——所以失败一律 500 并留日志。
    let permission = default_permission(&state).await;
    let name = store::device_name(text_header(&headers, "user-agent").unwrap_or(""));
    let entry = entry_name(ctx.entry);
    let authed = Authed {
        device_id: uuid::Uuid::new_v4().simple().to_string(),
        name,
        permission,
        entry: entry.to_string(),
        last_seen_ms: now,
    };
    {
        let conn = state.db.lock().await;
        if let Err(e) = store::create_device(
            &conn,
            &authed.device_id,
            &authed.name,
            &authed.permission,
            now,
        ) {
            return internal("写入手机设备失败", e);
        }
    }
    let (token, token_hash) = match mint_token(&state, &authed.device_id, entry, now).await {
        Ok(minted) => minted,
        Err(e) => {
            // 设备行留着就是一条永远没有令牌的孤儿记录，当场收回。
            let conn = state.db.lock().await;
            let _ = store::revoke_device(&conn, &authed.device_id);
            return internal("写入手机令牌失败", e);
        }
    };
    let (host, _) = guard::split_host_port(text_header(&headers, "host").unwrap_or("").trim());
    if state.mobile.is_fixed_host(host) {
        let conn = state.db.lock().await;
        if let Err(e) = store::mark_fixed(&conn, &token_hash) {
            log::warn!("[mobile] {e}");
        }
    }
    state.mobile.ban().record_success(ctx.ip);
    audit(
        &state,
        "mobile_pair",
        serde_json::json!({
            "device": authed.name,
            "tail": token::tail(&token_hash),
            "entry": entry,
            "permission": authed.permission,
        }),
        true,
        None,
        Some(ctx.ip),
    )
    .await;
    log::info!("[mobile] 设备已配对：{}（{entry}）", authed.name);
    super::notify_changed();
    token_response(authed, token, &token_hash)
}

/// 给一台设备新发一枚令牌并落盘，返回（明文令牌，只发给手机这一次；它的哈希，留在库里）。
/// 配对与局域网交接都从这里出：令牌的形态与写法只此一处。
/// 调用方手里的码 / 票已经用掉了，所以失败由调用方回 500——再试同一个也没有意义。
async fn mint_token(
    state: &AppState,
    device_id: &str,
    entry: &str,
    now: i64,
) -> Result<(String, String), String> {
    let token = token::new_token();
    let token_hash = token::hash(&token);
    let conn = state.db.lock().await;
    store::create_token(&conn, &token_hash, device_id, entry, now)?;
    Ok((token, token_hash))
}

/// 配对成功与交接成功共用的回包。`entry` 告诉手机这枚令牌是为哪个入口发的——
/// 浏览器存储按源隔离，手机页在两个源上各有一枚；画「已连接 · 直连」与「切换到直连」要看它。
fn token_response(authed: Authed, token: String, token_hash: &str) -> Response {
    Json(serde_json::json!({
        "token": token,
        "computerName": crate::config::device_hostname(),
        "entry": authed.entry,
        "device": device_info(&authed, token_hash),
    }))
    .into_response()
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivityQuery {
    activity_after: Option<u64>,
    activity_epoch: Option<String>,
}

async fn app_state(
    State(state): State<std::sync::Arc<AppState>>,
    device: DeviceAuth,
    query: Result<Query<ActivityQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    state
        .mobile
        .demand()
        .note_sessions(&device.authed.device_id, device.demand_epoch);
    // 局域网入口开着时，告诉外网页面它能切到哪（「切换到直连」）。
    let lan = state
        .mobile
        .lan_port()
        .await
        .map(|port| runtime::lan_urls(&state.cached_lan_ips(), port));
    let query = query.map(|Query(query)| query).unwrap_or_default();
    // 第三个返回值是「快照内容变过几次」。桌面端 `replace` 只在内容真变化时递增（有单测钉住），
    // 但手机页每轮 `/api/state` 都是整份拉取、拿到就整体替换，没有任何地方需要它——
    // 所以**不上 wire**。下发过一次，结果没人读；留着只会诱使后来的人拿它当
    // 「要不要重画」的判据，而那个判据在整份替换的模型下本来就不成立。
    let (sessions, activity, _revision) = state
        .mobile
        .sessions()
        .state_view(query.activity_after, query.activity_epoch.as_deref());
    Json(serde_json::json!({
        "computerName": crate::config::device_hostname(),
        "device": device_info(&device.authed, &device.token_hash),
        "entry": device.authed.entry,
        "lan": lan,
        "sessions": sessions,
        "activity": activity,
        "desktop": crate::mcp::desktop::trail::brief(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct Known {
    #[serde(default)]
    known: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Since {
    /// 手机手里那一帧的 `seq`。第一次拉不传。
    #[serde(default)]
    since: Option<u64>,
    #[serde(default)]
    epoch: Option<String>,
}

/// 手机看某个会话的**当前一屏**（方案 §三「乙 屏幕镜像」）。
///
/// 帧由桌面前端每 500 毫秒推到这里的内存缓存（`mobile_terminal_frames_report`），
/// 这个接口只负责按 `since` 决定发多少：一样就一个字节不发，落后一帧发增量，落后更多发整屏。
/// 一台手机盯着看时 2 秒一轮询，静止时每轮只有 `{"seq":N,"unchanged":true}`。
pub(super) async fn session_terminal(
    State(state): State<std::sync::Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<Since>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let query = query.ok().map(|Query(query)| query);
    let epoch = query.as_ref().and_then(|query| query.epoch.as_deref());
    let since = query.as_ref().and_then(|query| query.since);
    let frame = state
        .mobile
        .sessions()
        .with_connected(&id, None, || {
            state
                .mobile
                .demand()
                .note_terminal(&device.authed.device_id, &id, device.demand_epoch);
            state.mobile.frames().read_with_epoch(&id, since, epoch)
        })
        .unwrap_or(FrameRead::NotFound);
    match frame {
        FrameRead::NotFound => json_error(
            StatusCode::NOT_FOUND,
            "screen-unavailable",
            "这个会话还没有画面：可能刚打开，或已经关掉了",
        ),
        // 零字节不行——手机上那层 fetch 要解析 JSON。给一个和「有内容」同构的短回包。
        FrameRead::Unchanged { seq } => {
            Json(serde_json::json!({ "seq": seq, "epoch": epoch, "unchanged": true }))
                .into_response()
        }
        FrameRead::Frame { body, .. } => Json(body).into_response(),
    }
}

/// 手机打开一个会话：读这个终端里的会话记录。`known` 是手机手里那份的 `rev`（上次给的），
#[derive(Deserialize)]
struct Before {
    /// 手机手里那一屏的编号。不传 = 要最新一屏。
    #[serde(default)]
    before: Option<u64>,
    /// 搜索结果指定的精确屏号，与 before 互斥。
    #[serde(default)]
    n: Option<u64>,
}

/// 手机往上翻：给 `before` 之前的一屏（不传 `before` 就取最新一屏）。
///
/// 一屏一屏给的理由：每屏约 10 KB（30 行 × run-length spans），预取三屏就是 30 KB，
/// 而隧道 RTT 0.5–1.2 秒本来就慢，预取只会让第一屏更晚到、总流量更大。
async fn session_history(
    State(state): State<std::sync::Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<Before>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid-query", "历史画面参数无效");
    };
    if query.before.is_some() && query.n.is_some() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid-query",
            "不能同时指定翻页和屏号",
        );
    }
    let page = state
        .mobile
        .sessions()
        .with_connected(&id, None, || {
            state
                .mobile
                .demand()
                .note_terminal(&device.authed.device_id, &id, device.demand_epoch);
            match query.n {
                Some(n) => state.mobile.history().read_exact(&id, n),
                None => state.mobile.history().read(&id, query.before),
            }
        })
        .unwrap_or(HistoryPage::NotFound);
    match page {
        // 404 = 「这个会话还没有历史」，手机端据此安静地回一句「还没有可回翻的内容」，
        // 不当错误报——刚进会话、或视频还没重绘过时本来就没有。
        HistoryPage::NotFound => json_error(
            StatusCode::NOT_FOUND,
            "history-unavailable",
            "这个会话还没有可回翻的历史：可能刚打开，或已经关掉了",
        ),
        HistoryPage::Screens { body } => Json(body).into_response(),
    }
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

/// 搜索保留的历史画面，不触发 SSH、磁盘读取或审计内容记录。
async fn session_search(
    State(state): State<std::sync::Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<SearchQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return json_error(StatusCode::BAD_REQUEST, "invalid-query", "请输入搜索文字");
    };
    let text = query.q.trim();
    if text.is_empty()
        || query.q.len() > super::history::MAX_SEARCH_BYTES
        || query.q.chars().any(char::is_control)
    {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid-query",
            "搜索文字不能为空、包含控制字符或超过 128 字节",
        );
    }
    match state.mobile.sessions().with_connected(&id, None, || {
        state
            .mobile
            .demand()
            .note_terminal(&device.authed.device_id, &id, device.demand_epoch);
        state.mobile.history().search(&id, text)
    }) {
        Some(body) => Json(body).into_response(),
        None => json_error(
            StatusCode::NOT_FOUND,
            "session-not-found",
            "这个会话已经不在了，请回到列表重新进入",
        ),
    }
}

/// 手机打开一个会话：读这个终端里的会话记录。`known` 是手机手里那份的 `rev`（上次给的），
/// 远端文件没变就只回一句「未修改」——手机每几秒问一次，不该每次都重传一遍。
async fn session_transcript(
    State(state): State<std::sync::Arc<AppState>>,
    _device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<Known>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Some(session) = state.mobile.sessions().get(&id) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "session-not-found",
            "这个会话已经不在了，请回到列表重新进入",
        );
    };
    // 断开的标签不去建 SFTP：手机停在「记录」页每 5 秒一问，每次都会重新连远端。
    if !session.connected {
        return json_error(
            StatusCode::CONFLICT,
            "session-disconnected",
            "终端已断开，重连后才能读取会话记录",
        );
    }
    let known = query
        .ok()
        .and_then(|Query(query)| query.known)
        .filter(|known| !known.is_empty());
    match state
        .mobile
        .sessions()
        .transcript(&state, &session, known.as_deref())
        .await
    {
        Ok(reply) => {
            trace_transcript(&state, &session, &reply);
            Json(reply).into_response()
        }
        Err(e) => {
            // 连不上远端、没存凭据、走跳板机……
            // 🔴 原文只进自己的日志：`e` 里可能有远端绝对路径、登录用户名、SFTP 状态码，
            // 手机页拿它也没用（那边只有一句人话的展示位）。
            // 只在原因变化时记：同一句错每 5 秒一行会把滚动日志刷穿（与 trace_transcript 同理）。
            if state.mobile.sessions().note_failure(&session.id, &e) {
                log::info!("[mobile] 读不到「{}」的会话记录：{e}", session.label);
            }
            json_error(
                StatusCode::BAD_GATEWAY,
                "remote-unavailable",
                "暂时读不到这台服务器上的会话记录",
            )
        }
    }
}

/// 手机每 5 秒问一次会话记录，`unchanged` 是常态所以不记；「读不出记录」只在**结论变化**时记，
/// 「记录就绪」每收到一个新版本记一条。
/// 「手机上没同步过来」目前只能靠这几行定位（`logging.rs` 已把 `mobile` 的 info 放进 app.log）：
/// 到底是**没有工作目录**（远端 shell 不发 OSC 7）、**目录里没有记录**，还是根本没走到这。
///
/// 🔴 不能拿「手机有没有带 `known`」当「是不是首次」：读不到记录时它手里永远没有 `rev`，
/// 于是每次轮询都不带 `known`——按首次判断，这台机器（home 下没有 `.claude/projects`）
/// 每 5 秒就会记一条。12-06 实测 199 秒里 28 条，2 MB 的滚动日志会被它刷穿。
fn trace_transcript(
    state: &AppState,
    session: &super::sessions::SessionReport,
    reply: &super::sessions::TranscriptReply,
) {
    use super::sessions::{TranscriptReply, Unavailable};
    let sessions = state.mobile.sessions();
    match reply {
        TranscriptReply::Unchanged => {}
        TranscriptReply::Unavailable { reason } => {
            if sessions.note_unavailable(&session.id, *reason) {
                log::info!(
                    "[mobile] 会话「{}」读不出记录：{}（cwd={:?}）",
                    session.label,
                    match reason {
                        Unavailable::Ambiguous => "无法确认记录与当前终端的归属关系",
                        Unavailable::NoCwd => "还不知道工作目录（远端没有上报 OSC 7）",
                        Unavailable::NotFound => "这个目录下没有 Claude Code 的会话记录",
                        Unavailable::Denied => {
                            "记录目录不允许当前账号读取（Claude Code 以另一个账号运行）"
                        }
                    },
                    session.cwd
                );
            }
        }
        TranscriptReply::Ready(transcript) => {
            sessions.note_available(&session.id);
            log::info!(
                "[mobile] 会话「{}」记录就绪：{} 轮（cwd={:?} / rev={}）",
                session.label,
                transcript.turns.len(),
                session.cwd,
                transcript.rev
            );
        }
    }
}

/// 外网页面上点「切换到直连」：给这台设备发一张 60 秒单次的交接票，并告诉手机跳到哪。
/// 只在外网（回环）入口上有意义——已经在局域网上的手机不需要切换。
async fn handoff_issue(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    device: DeviceAuth,
) -> Response {
    if ctx.entry != Entry::Loopback {
        return json_error(StatusCode::NOT_FOUND, "not-found", "not found");
    }
    let Some(port) = state.mobile.lan_port().await else {
        return json_error(
            StatusCode::CONFLICT,
            "lan-offline",
            "电脑没有开启「允许同一网络直连」，无法切换",
        );
    };
    let urls = runtime::lan_urls(&state.cached_lan_ips(), port);
    let Some(lan_url) = urls.into_iter().next() else {
        return json_error(
            StatusCode::CONFLICT,
            "no-lan-address",
            "没有找到电脑的局域网地址，无法切换",
        );
    };
    let now = store::now_ms();
    let ticket = state
        .mobile
        .handoffs()
        .issue(&device.authed.device_id, now.max(0) as u64);
    Json(serde_json::json!({
        "ticket": ticket,
        "lanUrl": lan_url,
        "expiresAtMs": now + handoff::TICKET_TTL_MS as i64,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct HandoffBody {
    ticket: String,
}

/// 局域网入口凭交接票给同一台设备发第二个令牌。免登录——票本身就是凭证，
/// 所以它和配对码一样限流、失败计入封禁。
async fn handoff_redeem(
    State(state): State<std::sync::Arc<AppState>>,
    axum::Extension(ctx): axum::Extension<ReqCtx>,
    body: Result<Json<HandoffBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if ctx.entry != Entry::Lan {
        return json_error(StatusCode::NOT_FOUND, "not-found", "not found");
    }
    if !state
        .mobile
        .limiter()
        .allow(&pair_key(ctx.ip), PAIR_PER_MIN, Duration::from_secs(60))
    {
        return too_many();
    }
    let Ok(Json(body)) = body else {
        return json_error(StatusCode::BAD_REQUEST, "invalid", "请求格式不正确");
    };
    let invalid = |message: &str| json_error(StatusCode::BAD_REQUEST, "handoff-invalid", message);
    if body.ticket.is_empty() || body.ticket.len() > 128 {
        state.mobile.ban().record_failure(ctx.ip);
        return invalid("交接票无效，请回到刚才的页面重新切换");
    }
    let now = store::now_ms();
    let device_id = match state
        .mobile
        .handoffs()
        .redeem(&body.ticket, now.max(0) as u64)
    {
        Ok(device_id) => device_id,
        // 过期说明票是真的（只是来晚了），不是猜票：不计入封禁，免得手机切入口慢一步就把自己封掉。
        Err(HandoffError::Expired) => {
            return json_error(
                StatusCode::GONE,
                "handoff-expired",
                "交接票已过期，请回到刚才的页面重新切换",
            );
        }
        Err(HandoffError::Invalid) => {
            state.mobile.ban().record_failure(ctx.ip);
            return invalid("交接票无效，请回到刚才的页面重新切换");
        }
    };
    let entry = store::ENTRY_LAN;
    let brief = {
        let conn = state.db.lock().await;
        match store::device_brief(&conn, &device_id) {
            Ok(brief) => brief,
            Err(e) => return internal("查询手机设备失败", e),
        }
    };
    // 出票之后这台设备在电脑上被撤销了：票跟着作废，不发令牌。
    let Some(brief) = brief else {
        log::info!("[mobile] 交接票对应的设备已被撤销，拒绝发令牌");
        return invalid("这台设备已在电脑端被撤销，请重新扫码配对");
    };
    let (token, token_hash) = match mint_token(&state, &device_id, entry, now).await {
        Ok(minted) => minted,
        Err(e) => return internal("写入手机令牌失败", e),
    };
    audit(
        &state,
        "mobile_handoff",
        serde_json::json!({
            "device": brief.name,
            "tail": token::tail(&token_hash),
            "from": store::ENTRY_TUNNEL,
            "to": entry,
        }),
        true,
        None,
        Some(ctx.ip),
    )
    .await;
    log::info!("[mobile] 设备已切换到局域网直连：{}", brief.name);
    super::notify_changed();
    token_response(
        Authed {
            device_id,
            name: brief.name,
            permission: brief.permission,
            entry: entry.to_string(),
            last_seen_ms: now,
        },
        token,
        &token_hash,
    )
}

async fn logout(State(state): State<std::sync::Arc<AppState>>, device: DeviceAuth) -> Response {
    {
        let conn = state.db.lock().await;
        if let Err(e) = store::revoke_token(&conn, &device.token_hash) {
            return internal("注销手机令牌失败", e);
        }
    }
    state.mobile.demand().revoke(&device.authed.device_id);
    audit(
        &state,
        "mobile_logout",
        serde_json::json!({ "device": device.authed.name, "tail": token::tail(&device.token_hash) }),
        true,
        None,
        Some(device.ip),
    )
    .await;
    log::info!("[mobile] 设备已退出：{}", device.authed.name);
    super::notify_changed();
    Json(serde_json::json!({ "ok": true })).into_response()
}

async fn not_found() -> Response {
    json_error(StatusCode::NOT_FOUND, "not-found", "not found")
}

pub fn build_router(state: std::sync::Arc<AppState>, entry: Entry, port: u16) -> Router {
    build_router_tls(state, entry, port, false)
}

/// 同 [`build_router`]，但显式说明这个监听是不是 TLS 的。
///
/// 守卫据此决定要不要放行局域网入口：明文局域网会把令牌和转录一起送给同一个
/// Wi-Fi 上的所有人，所以「没 TLS」等于这个入口不存在。
pub fn build_router_tls(
    state: std::sync::Arc<AppState>,
    entry: Entry,
    port: u16,
    tls: bool,
) -> Router {
    let gate = Gate {
        state: state.clone(),
        entry,
        port,
        tls,
    };
    Router::new()
        .route("/health", get(health))
        .route("/", get(page))
        .route("/pair", get(page))
        // 二维码里写的是 `<入口>/pair/#code=…`，浏览器请求的路径**带尾斜杠**。
        // axum 的路径匹配是精确的：只注册 `/pair` 会让扫码直接落到 fallback 的 404 JSON
        // （手机屏上只有一行 `{"error":"not-found","message":"not found"}`）。
        // 两种形式都要收，且都必须是页面而不是重定向——重定向会丢掉片段里的码。
        .route("/pair/", get(page))
        .route("/index.html", get(page))
        .route("/mobile-notifications-sw.js", get(notification_worker))
        .route("/api/pair/info", get(pair_info))
        .route("/api/pair", post(pair))
        .route("/api/state", get(app_state))
        .route("/api/sessions/{id}/live", get(super::http_live::upgrade))
        .route(
            "/api/connections",
            get(super::http_session_actions::connections),
        )
        .route(
            "/api/session-actions",
            post(super::http_session_actions::session_action),
        )
        .route("/api/sessions/{id}/transcript", get(session_transcript))
        .route("/api/sessions/{id}/approval", post(session_approval))
        // 当前一屏。桌面前端推帧走 IPC（它在进程内，没必要自己再发 HTTP），这里只给手机拉。
        .route("/api/sessions/{id}/terminal", get(session_terminal))
        // 往上的历史屏：同样由桌面前端在 `CSI 3J` 擦掉之前抢下、经 IPC 推上来。
        .route("/api/sessions/{id}/history", get(session_history))
        .route("/api/sessions/{id}/search", get(session_search))
        // 往终端里发一句话。同样绕桌面端一圈：状态判定只有前端手里的实时值可信。
        .route("/api/sessions/{id}/input", post(session_input))
        // 按一个键（Esc / 方向 / Tab / Ctrl-C / 回车 / 数字）。与 input 的唯一区别是正文
        // 换成白名单符号名——控制字节永远由 Rust 决定，手机端构造不出来。
        .route("/api/sessions/{id}/key", post(session_keys))
        .route("/api/sessions/{id}/mouse", post(session_mouse))
        // 滚轮：手机把「上翻 / 下翻」的意图交给桌面，由桌面按自己的 xterm 状态决定发不发。
        .route("/api/sessions/{id}/wheel", post(session_wheel))
        // 文件写操作：新建目录、同目录改名、删除（不覆盖、不递归，见 http_files_ops）。
        .route(
            "/api/sessions/{id}/dir",
            post(super::http_files_ops::make_dir),
        )
        .route(
            "/api/sessions/{id}/rename",
            post(super::http_files_ops::rename),
        )
        .route(
            "/api/sessions/{id}/entry",
            axum::routing::delete(super::http_files_ops::delete),
        )
        // AI 的电脑操作：最近几步、每步的截图、停止。
        .route("/api/desktop", get(super::http_desktop::steps))
        .route("/api/desktop/{id}/image", get(super::http_desktop::image))
        .route("/api/desktop/stop", post(super::http_desktop::stop))
        .route("/api/handoff", post(handoff_issue))
        .route("/api/lan-handoff", post(handoff_redeem))
        .route("/api/device/logout", post(logout))
        .fallback(not_found)
        // 超时回 503：处理器迟迟不返回（转录在等远端 SFTP）时手机页据此提示「电脑处理超时」。
        .layer(tower_http::timeout::TimeoutLayer::with_status_code(
            StatusCode::SERVICE_UNAVAILABLE,
            TIMEOUT,
        ))
        .layer(tower_http::limit::RequestBodyLimitLayer::new(BODY_LIMIT))
        // File transfers alone get the larger body/time budget; ordinary writes stay at 64 KiB.
        .merge(
            Router::new()
                .route(
                    "/api/sessions/{id}/files",
                    get(super::http_files::list_files),
                )
                .route(
                    "/api/sessions/{id}/file",
                    get(super::http_files::read_file).post(super::http_files::upload_file),
                )
                .layer(tower_http::limit::RequestBodyLimitLayer::new(
                    super::http_files::MAX_FILE_BYTES,
                ))
                .layer(tower_http::timeout::TimeoutLayer::with_status_code(
                    StatusCode::SERVICE_UNAVAILABLE,
                    Duration::from_secs(60),
                )),
        )
        .layer(middleware::from_fn_with_state(gate, gate_mw))
        .layer(tower::limit::ConcurrencyLimitLayer::new(CONCURRENCY))
        .with_state(state)
}

/// 起一个监听：先 bind（成败当场知道），再把 serve 循环放到后台。
///
/// `preferred` 起的端口被占就向后试，最多 [`PORT_ATTEMPTS`] 个；传 `0` 由系统随便挑一个
///（测试用）。`Err` 时什么都没起。
pub async fn listen(
    state: std::sync::Arc<AppState>,
    entry: Entry,
    preferred: u16,
) -> Result<Listener, String> {
    let host = match entry {
        Entry::Loopback => "127.0.0.1",
        Entry::Lan => "0.0.0.0",
    };
    let mut last_err = String::new();
    for offset in 0..PORT_ATTEMPTS {
        match tokio::net::TcpListener::bind((host, preferred + offset)).await {
            Ok(listener) => {
                let port = listener
                    .local_addr()
                    .map_err(|e| format!("读取监听地址失败：{e}"))?
                    .port();
                let app = build_router(state.clone(), entry, port)
                    .into_make_service_with_connect_info::<SocketAddr>();
                let task = tauri::async_runtime::spawn(async move {
                    if let Err(e) = axum::serve(listener, app).await {
                        // 被 abort 是正常停止；其它错误意味着这个入口已经不在了，要让人看见。
                        log::error!("[mobile] {:?} 入口监听异常退出（端口 {port}）：{e}", entry);
                        state
                            .mobile
                            .note_listener_stopped(port, format!("手机入口（{port}）已停止：{e}"))
                            .await;
                    }
                });
                log::info!("[mobile] {:?} 入口监听 {host}:{port}", entry);
                return Ok(Listener { port, task });
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!(
        "{host} 上从 {preferred} 起 {PORT_ATTEMPTS} 个端口都无法监听：{last_err}"
    ))
}

/// 起一个 **TLS** 监听（局域网直连用）。
///
/// 证书与 MCP 的 HTTPS 服务是**同一张**（都在 `data_dir/certs`）：用户在接入向导里
/// 信任过一次，手机上就不必再信任第二张自签证书。SAN 里的 IP 集合每次启动重算，
/// 换了网络会重新签（`ensure_cert` 自己判断），旧地址的证书不会被继续用。
///
/// 端口顺延、异常上报的规则与 [`listen`] 一致；`axum::serve` 不支持 TLS，所以这里
/// 换 `axum_server::from_tcp_rustls`——它收 std listener，tokio 的要先转过去。
pub async fn listen_tls(
    state: std::sync::Arc<AppState>,
    entry: Entry,
    preferred: u16,
) -> Result<Listener, String> {
    let ips = crate::mcp::tls::detect_local_ips();
    crate::mcp::tls::ensure_cert(&state.data_dir, &ips)
        .map_err(|e| format!("生成局域网直连证书失败：{e}"))?;
    let tls_cfg = crate::mcp::tls::load_rustls_config(&state.data_dir).await?;

    let host: IpAddr = match entry {
        Entry::Loopback => IpAddr::from([127, 0, 0, 1]),
        Entry::Lan => IpAddr::from([0, 0, 0, 0]),
    };
    let mut last_err = String::new();
    for offset in 0..PORT_ATTEMPTS {
        let listener = match tokio::net::TcpListener::bind((host, preferred + offset)).await {
            Ok(listener) => listener,
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };
        let port = listener
            .local_addr()
            .map_err(|e| format!("读取监听地址失败：{e}"))?
            .port();
        let std_listener = match listener.into_std() {
            Ok(listener) => listener,
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };
        let app = build_router_tls(state.clone(), entry, port, true)
            .into_make_service_with_connect_info::<SocketAddr>();
        let inner_state = state.clone();
        let task = tauri::async_runtime::spawn(async move {
            let failed = match axum_server::from_tcp_rustls(std_listener, tls_cfg) {
                Ok(server) => server.serve(app).await.err().map(|e| e.to_string()),
                Err(e) => Some(e.to_string()),
            };
            // 被 abort 是正常停止；其它错误意味着这个入口已经不在了，要让人看见。
            if let Some(message) = failed {
                log::error!(
                    "[mobile] {:?} 入口（TLS）监听异常退出（端口 {port}）：{message}",
                    entry
                );
                inner_state
                    .mobile
                    .note_listener_stopped(port, format!("手机入口（{port}）已停止：{message}"))
                    .await;
            }
        });
        log::info!("[mobile] {entry:?} 入口（TLS）监听 {host}:{port}");
        return Ok(Listener { port, task });
    }
    Err(format!(
        "{host} 上从 {preferred} 起 {PORT_ATTEMPTS} 个端口都无法监听：{last_err}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(header: Option<&str>) -> IpAddr {
        guard::client_ip(Entry::Loopback, "127.0.0.1".parse().unwrap(), header)
    }

    #[test]
    fn cf_connecting_ip_is_only_read_on_the_loopback_entry() {
        assert_eq!(
            ip(Some("2409:8a00::1")).to_string(),
            "2409:8a00::1",
            "隧道来源的真实 IP 取自 CF-Connecting-IP"
        );
        assert_eq!(ip(None).to_string(), "127.0.0.1", "没有头就用对端地址");
        assert_eq!(
            guard::client_ip(
                Entry::Lan,
                "192.168.31.50".parse().unwrap(),
                Some("1.1.1.1")
            )
            .to_string(),
            "192.168.31.50",
            "局域网入口无视 CF-Connecting-IP"
        );
    }

    #[test]
    fn bearer_header_is_parsed_strictly() {
        let headers = |value: &str| {
            let mut map = HeaderMap::new();
            map.insert(header::AUTHORIZATION, HeaderValue::from_str(value).unwrap());
            map
        };
        assert_eq!(
            bearer(&headers("Bearer mb_abc")).map(str::to_string),
            Some("mb_abc".into())
        );
        assert_eq!(
            bearer(&headers("bearer   mb_abc ")).map(str::to_string),
            Some("mb_abc".into())
        );
        assert_eq!(bearer(&headers("Bearer ")), None, "空令牌不算带令牌");
        assert_eq!(bearer(&headers("Basic dXNlcjpwYXNz")), None);
        assert_eq!(bearer(&headers("mb_abc")), None);
        assert_eq!(bearer(&HeaderMap::new()), None);
    }

    #[test]
    fn limits_are_ordered_so_cheaper_checks_come_first() {
        // 有效设备会退还鉴权票据，设备额度与失败鉴权额度独立，但都必须受来源总量约束。
        const {
            assert!(API_PER_MIN < TRAFFIC_PER_MIN);
            assert!(AUTH_PER_MIN < TRAFFIC_PER_MIN);
        }
        const {
            assert!(PAIR_PER_MIN <= AUTH_PER_MIN);
        }
        const {
            assert!(BODY_LIMIT >= 16 * 1024);
        }
        assert_eq!(
            super::super::runtime::ban_policy(),
            (5, 15),
            "封禁阈值 / 窗口（分钟）"
        );
    }
}

/// 真起监听、真发请求（随机端口）。守卫与鉴权的规则在 `guard.rs` 里是纯函数测的；
/// 这里守的是「接到线上之后顺序没错」：先守卫再鉴权、拒绝时的状态码、
/// 配对码真的只能用一次、撤销立刻生效。
#[cfg(test)]
mod wire_tests {
    use super::super::approval;
    use super::*;
    use crate::config::BridgeConfig;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    use super::super::pair::QrKind;
    use super::super::sessions::{AgentReport, SessionReport};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    struct Server {
        state: Arc<AppState>,
        base: String,
        _listener: Listener,
    }

    async fn serve(entry: Entry) -> Server {
        let conn = rusqlite::Connection::open_in_memory().expect("in-mem db");
        store::ensure_table(&conn).expect("mobile tables");
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("cc-bridge-mobile-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("temp root");
        // 守卫会逐请求复查入口开关（`entry_open`），测试里的入口必须是「已开启」。
        let config = BridgeConfig {
            audit_enabled: false,
            mobile_enabled: true,
            ..Default::default()
        };
        let state = Arc::new(AppState::new(conn, config, root));
        // 固定一份局域网地址：二维码与地址列表只做字符串拼装，不该依赖测试机有没有网卡。
        *state.lan_ips.lock().unwrap() = vec!["192.0.2.10".to_string()];
        let listener = listen(state.clone(), entry, 0).await.expect("listen");
        Server {
            base: format!("http://127.0.0.1:{}", listener.port),
            state,
            _listener: listener,
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder().build().expect("client")
    }

    /// 停止监听不会断开已建立的连接：同一个客户端（复用 keep-alive）在关闭后发的请求必须被拒。
    #[tokio::test]
    async fn closed_entries_refuse_requests_on_connections_opened_before() {
        let server = serve(Entry::Loopback).await;
        let http = client();
        let url = format!("{}/api/state", server.base);
        assert_eq!(
            http.get(&url).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        server.state.config.write().await.mobile_enabled = false;
        let res = http.get(&url).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            res.json::<serde_json::Value>().await.unwrap()["error"],
            "entry-closed"
        );

        // 只关「同一网络直连」：局域网入口关、外网（回环）入口照常。
        {
            let mut config = server.state.config.write().await;
            config.mobile_enabled = true;
            config.mobile_lan_enabled = false;
        }
        assert!(!entry_open(&server.state, Entry::Lan).await);
        assert!(entry_open(&server.state, Entry::Loopback).await);
    }

    fn code_of(url: &str) -> &str {
        url.rsplit("#code=").next().unwrap()
    }

    /// 配对一台设备，返回（令牌，设备 ID）。
    ///
    /// 直接向配对状态机要码，不走 `issue_code`：那条路要先看运行时名下有没有入口，
    /// 而这里的监听是测试单独起的，不在它的名单里。
    async fn paired(server: &Server) -> (String, String) {
        let now = store::now_ms();
        let qr = server
            .state
            .mobile
            .pairing()
            .issue(&server.base, QrKind::Lan, now.max(0) as u64);
        let res = client()
            .post(format!("{}/api/pair", server.base))
            .json(&serde_json::json!({ "code": code_of(&qr.url) }))
            .header("user-agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Version/17.5 Mobile/15E148 Safari/604.1")
            .send()
            .await
            .expect("pair");
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value = res.json().await.expect("json");
        (
            body["token"].as_str().expect("token").to_string(),
            body["device"]["id"]
                .as_str()
                .expect("device id")
                .to_string(),
        )
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn public_paths_work_and_mcp_paths_do_not_exist() {
        let server = serve(Entry::Loopback).await;
        let client = client();

        let health = client
            .get(format!("{}/health", server.base))
            .send()
            .await
            .expect("health");
        assert_eq!(health.status(), StatusCode::OK);
        assert_eq!(health.headers()["cache-control"], "no-store");
        assert_eq!(health.headers()["x-content-type-options"], "nosniff");
        let body: serde_json::Value = health.json().await.expect("json");
        assert_eq!(body["service"], "cc-bridge-mobile");
        assert_eq!(body["entry"], "local");

        let page = client
            .get(format!("{}/pair", server.base))
            .send()
            .await
            .expect("page");
        assert_eq!(page.status(), StatusCode::OK);
        assert_eq!(page.headers()["cache-control"], "no-store");
        assert!(page.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'"));
        let html = page.text().await.expect("html");
        assert!(
            html.contains("window.CCB") && html.contains("<style>"),
            "页面必须是内联好的整站"
        );

        // 方案 §16.2 第 2 条：这个入口上不得存在给远端 AI 用的路径。
        for path in ["/mcp", "/mcp/sse", "/transfer", "/api/nope", "/api"] {
            let res = client
                .get(format!("{}{path}", server.base))
                .send()
                .await
                .expect("get");
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path} 必须是 404");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p1_routes_require_auth_and_keep_file_budgets_separate() {
        let server = serve(Entry::Loopback).await;
        let http = client();
        for path in [
            "/api/connections",
            "/api/sessions/t1/files",
            "/api/sessions/t1/file?path=/tmp/a",
        ] {
            assert_eq!(
                http.get(format!("{}{path}", server.base))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::UNAUTHORIZED
            );
        }
        assert_eq!(
            http.post(format!("{}/api/session-actions", server.base))
                .json(&serde_json::json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let (token, _) = paired(&server).await;
        let url = format!("{}/api/sessions/missing/file?path=/tmp/a", server.base);
        let res = http
            .post(&url)
            .bearer_auth(&token)
            .body(vec![0; BODY_LIMIT + 1])
            .send()
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::NOT_FOUND,
            "file handler must accept bodies above the ordinary limit"
        );
        // In-process requests avoid Windows resetting the socket when a large body is refused unread.
        use tower::ServiceExt;
        let router = build_router(server.state.clone(), Entry::Loopback, 7824);
        let request = |path: &str, size: usize| {
            axum::http::Request::builder()
                .method("POST")
                .uri(path)
                .header("host", "127.0.0.1:7824")
                .header("authorization", format!("Bearer {token}"))
                .header("content-length", size)
                .body(axum::body::Body::from(vec![0; size]))
                .unwrap()
        };
        let res = router
            .clone()
            .oneshot(request(
                "/api/sessions/missing/file?path=/tmp/a",
                super::super::http_files::MAX_FILE_BYTES + 1,
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let res = router
            .clone()
            .oneshot(request("/api/session-actions", BODY_LIMIT + 1))
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "ordinary action budget must remain 64 KiB"
        );
        let res = http
            .post(&url)
            .bearer_auth(&token)
            .header("origin", "https://evil.example")
            .body(vec![0; BODY_LIMIT + 1])
            .send()
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "merged file router must retain the origin guard"
        );
    }

    /// 滚轮接口必须真的注册上，而且没令牌一律 401。
    ///
    /// 这条守的不是限流也不是权限——是「路由有没有接上」。漏注册时 axum 回的是 404，
    /// 手机端把它读成 `not-found`：「电脑端不支持这个操作，请把 CC Bridge 更新到最新版」。
    /// 一个后端遗漏被伪装成版本问题，排查成本很高；所以这里只断言「不是 404」。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wheel_endpoint_is_registered_and_requires_a_token() {
        let server = serve(Entry::Loopback).await;
        let res = client()
            .post(format!("{}/api/sessions/t1/wheel", server.base))
            .json(&serde_json::json!({ "direction": -1, "steps": 1 }))
            .send()
            .await
            .expect("wheel");
        assert_ne!(
            res.status(),
            StatusCode::NOT_FOUND,
            "滚轮路由必须注册，否则手机端会读成「版本不支持」"
        );
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "没令牌不许翻页");
    }

    /// 按键接口同样必须真的注册上（漏注册 → 404 → 手机读成「版本不支持」）。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn key_endpoint_is_registered_and_requires_a_token() {
        let server = serve(Entry::Loopback).await;
        let res = client()
            .post(format!("{}/api/sessions/t1/key", server.base))
            .json(&serde_json::json!({ "key": "esc", "operationId": "op-0123456789abcdef" }))
            .send()
            .await
            .expect("key");
        assert_ne!(res.status(), StatusCode::NOT_FOUND, "按键路由必须注册");
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "没令牌不许按键");
    }

    /// 🔴 白名单之外的名字在**登记之前**就被拒，而且不留任何痕迹。
    /// 这是「手机端变不出表外字节」的唯一一道门，被绕过就等于正文通道那条红线失效。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unknown_key_is_refused_before_registration() {
        let server = serve(Entry::Loopback).await;
        let (token, _device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);

        let res = client()
            .post(format!("{}/api/sessions/t1/key", server.base))
            .header("authorization", format!("Bearer {token}"))
            // 这是一条真的方向键序列：手机端想自己拼字节，必须拼不出来。
            .json(&serde_json::json!({ "key": "\u{1b}[A", "operationId": "op-0123456789abcdef" }))
            .send()
            .await
            .expect("key");
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "unknown-key");
        assert_eq!(
            server.state.mobile.keys().pending(),
            0,
            "拒掉的键不能留下登记"
        );
    }

    fn mouse_body() -> serde_json::Value {
        serde_json::json!({
            "operationId": "op-mouse-0123456789abcdef",
            "target": {"row": 0, "column": 1, "cols": 80, "rows": 24,
                "viewport": 7, "buffer": "normal", "revision": 0,
                "rowToken": "0123456789abcdef"}
        })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mouse_http_requires_write_permission_valid_target_and_live_identity() {
        let server = serve(Entry::Loopback).await;
        let http = client();
        let url = format!("{}/api/sessions/t1/mouse", server.base);
        assert_eq!(
            http.post(&url)
                .json(&mouse_body())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let (token, device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);
        {
            let db = server.state.db.lock().await;
            store::set_permission(&db, &device, store::PERMISSION_READ).unwrap();
        }
        assert_eq!(
            http.post(&url)
                .bearer_auth(&token)
                .json(&mouse_body())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        {
            let db = server.state.db.lock().await;
            store::set_permission(&db, &device, store::PERMISSION_APPROVE).unwrap();
        }
        for (field, value) in [
            ("row", serde_json::json!(24)),
            ("column", serde_json::json!(80)),
            ("cols", serde_json::json!(0)),
            ("rows", serde_json::json!(1001)),
            ("buffer", serde_json::json!("history")),
            ("rowToken", serde_json::json!("0123456789abcde\n")),
            ("data", serde_json::json!("\u{1b}[<0;2;1M")),
        ] {
            let mut body = mouse_body();
            body["target"][field] = value;
            let response = http
                .post(&url)
                .bearer_auth(&token)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{field}");
        }
        let mut bad_operation = mouse_body();
        bad_operation["operationId"] = "old".into();
        assert_eq!(
            http.post(&url)
                .bearer_auth(&token)
                .json(&bad_operation)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        server.state.mobile.sessions().replace(vec![]);
        assert_eq!(
            http.post(&url)
                .bearer_auth(&token)
                .json(&mouse_body())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        let mut disconnected = report("t1", "c1");
        disconnected.connected = false;
        server.state.mobile.sessions().replace(vec![disconnected]);
        assert_eq!(
            http.post(&url)
                .bearer_auth(&token)
                .json(&mouse_body())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        let mut missing_identity = report("t1", "c1");
        missing_identity.ssh_session_id.clear();
        server
            .state
            .mobile
            .sessions()
            .replace(vec![missing_identity]);
        assert_eq!(
            http.post(&url)
                .bearer_auth(&token)
                .json(&mouse_body())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(server.state.mobile.mice().pending(), 0);
        assert_eq!(server.state.mobile.keys().pending(), 0);
        assert_eq!(server.state.mobile.inputs().pending(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mouse_http_replays_original_receipts_and_conflicts_on_changed_targets() {
        use crate::mobile::execution::Execution;
        let server = serve(Entry::Loopback).await;
        let (token, device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);
        let mut body = mouse_body();
        let target: crate::mobile::mouse::MouseTarget =
            serde_json::from_value(body["target"].clone()).unwrap();
        let data = serde_json::to_string(&target).unwrap();
        let waits = server.state.mobile.mice();
        let (id, rx) = waits
            .enqueue(
                format!("mouse:{device}:{}", body["operationId"].as_str().unwrap()),
                Execution {
                    session_id: "t1".into(),
                    ssh_session_id: "ssh-t1".into(),
                    token_hash: token::hash(&token),
                    data,
                    approval_id: None,
                    serial: false,
                },
            )
            .unwrap();
        assert!(waits.execute(&id, |_| Ok(())));
        assert_eq!(rx.await.unwrap(), approval::Outcome::Sent);
        // 即使没有可验证的当前帧，旧 operationId 也必须回放原回执，不重新执行或按 seq 拒绝。
        body["since"] = serde_json::json!(999);
        body["epoch"] = "old-frame".into();
        let http = client();
        let url = format!("{}/api/sessions/t1/mouse", server.base);
        let response = http
            .post(&url)
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap(),
            serde_json::json!({"status": "clicked"})
        );
        body["target"]["column"] = serde_json::json!(2);
        let response = http
            .post(&url)
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap()["error"],
            "operation-conflict"
        );
        assert_eq!(waits.pending(), 0);
        assert!(!waits.execute(&id, |_| panic!("replay must never write")));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mouse_http_rate_limit_is_separate_from_keys_and_reading() {
        let server = serve(Entry::Loopback).await;
        let (token, device) = paired(&server).await;
        let limiter = server.state.mobile.limiter();
        assert_eq!(KEY_PER_MIN, 600);
        for _ in 0..KEY_PER_MIN {
            assert!(limiter.allow(
                &format!("mouse:{device}"),
                KEY_PER_MIN,
                Duration::from_secs(60)
            ));
        }
        let response = client()
            .post(format!("{}/api/sessions/t1/mouse", server.base))
            .bearer_auth(&token)
            .json(&mouse_body())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(limiter.allow(
            &format!("key:{device}"),
            KEY_PER_MIN,
            Duration::from_secs(60)
        ));
        assert!(limiter.allow(&api_key(&device), API_PER_MIN, Duration::from_secs(60)));
        assert_eq!(server.state.mobile.mice().pending(), 0);
    }

    /// 键的登记表被打满时，正文仍然发得出去。
    ///
    /// 这条钉的是 BUG 的核心：键限流 120/min、回执留 600s，共用一张表时连按两分钟就把
    /// 256 条占满，之后正文得到 `Full`——而它根本没有「上一条」在等，用户只能去电脑上看
    /// 一个不存在的东西。键必须有自己的表（`runtime::MobileRuntime::keys`）。
    ///
    /// 这里直接把键表填满（走真登记 + 立即完结，模拟「连按了一堆」），再发一句正文。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_table_full_of_keys_does_not_block_a_sentence() {
        let server = serve(Entry::Loopback).await;
        let (token, _device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);

        // 把键表填到满：每个键都登记并立刻完结，等价于「连按了两分钟的已确认的键」。
        let keys = server.state.mobile.keys();
        let mut filled = 0;
        while keys.pending() + (256 - filled) > 0 && filled < 300 {
            let id = format!("key:dev:{filled:016}");
            let execution = super::super::execution::Execution {
                session_id: "t1".into(),
                ssh_session_id: "ssh-t1".into(),
                token_hash: "hash-only".into(),
                data: "\u{1b}[A".into(),
                approval_id: None,
                serial: false,
            };
            if let Ok((request_id, _rx)) = keys.enqueue(id, execution) {
                assert!(keys.execute(&request_id, |_| Ok(())));
                filled += 1;
            } else {
                break;
            }
        }
        assert!(filled >= 256, "键表应当真的被填满（实际 {filled}）");

        // 先钉住「键的 HTTP 请求登记在哪张表」：它必须落在 `keys()`。
        // 只填 `keys()` 而不查这一条的话，把键改回共用 `inputs()` 这个变异照样绿。
        let key_request = tokio::spawn({
            let base = server.base.clone();
            let token = token.clone();
            async move {
                client()
                    .post(format!("{base}/api/sessions/t1/key"))
                    .header("authorization", format!("Bearer {token}"))
                    .json(&serde_json::json!({
                        "key": "up",
                        "operationId": "op-key-0123456789"
                    }))
                    .send()
                    .await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(
            server.state.mobile.inputs().pending(),
            0,
            "键不能登记进正文的表——否则连按两分钟就把正文挤死"
        );
        assert_eq!(
            server.state.mobile.keys().pending(),
            1,
            "键必须登记在自己的表里"
        );
        server.state.mobile.keys().cancel_pending();
        key_request.await.expect("join").expect("key");

        // 现在发一句正文：它必须进登记，而不是被 `Full` 拒在门外。
        let request = tokio::spawn({
            let base = server.base.clone();
            let token = token.clone();
            async move {
                client()
                    .post(format!("{base}/api/sessions/t1/input"))
                    .header("authorization", format!("Bearer {token}"))
                    .json(&serde_json::json!({
                        "text": "继续",
                        "operationId": "op-0123456789abcdef"
                    }))
                    .send()
                    .await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(
            server.state.mobile.inputs().pending(),
            1,
            "键表满了也挡不住正文：正文有自己的表"
        );
        server.state.mobile.inputs().cancel_pending();
        let res = request.await.expect("join").expect("input");
        // 桌面端没回话，这里按「没写入」收尾（既有行为）；要守的是它不能是 `busy`：
        // 那才是「表被键占满」的信号。
        let body: serde_json::Value = res.json().await.expect("json");
        assert_ne!(body["error"], "busy", "正文不能因为键把表占满而拿到 busy");
    }

    /// 键请求不占全局 API 额度：连按方向键不该把画面轮询挤到 429。
    ///
    /// 键有自己的桶（`KEY_PER_MIN`，按设备算），再扣一次 `api:{ip}` 等于把速率算两遍：
    /// 连按到 90/min 时全局池就被键 + 画面轮询吃满，手机上看画面开始报「操作太频繁」，
    /// 正好抵消「按下即发、马上看到反馈」。这条守的是中间件里那个 `is_key` 判断。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn key_requests_do_not_consume_the_global_api_budget() {
        let server = serve(Entry::Loopback).await;
        let (token, _device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);
        let auth = format!("Bearer {token}");

        // 先用掉大半格键自己的桶（KEY_PER_MIN = 120）：表外的名字，400 且不留登记。
        for i in 0..100 {
            let res = client()
                .post(format!("{}/api/sessions/t1/key", server.base))
                .header("authorization", auth.clone())
                .json(&serde_json::json!({
                    "key": format!("nope-{i}"),
                    "operationId": "op-0123456789abcdef"
                }))
                .send()
                .await
                .expect("key");
            assert_eq!(res.status(), StatusCode::BAD_REQUEST, "第 {i} 次键请求");
        }

        // 全局 API 额度此时应当一点没动：再打 100 次 /api/state 全部成功。
        // 键若也扣 api:{ip}，100 + 100 > API_PER_MIN(120)，这里早就开始 429 了。
        for i in 0..100 {
            let res = client()
                .get(format!("{}/api/state", server.base))
                .header("authorization", auth.clone())
                .send()
                .await
                .expect("state");
            assert_eq!(res.status(), StatusCode::OK, "第 {i} 次状态请求被限流了");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn paired_devices_behind_one_ip_have_separate_read_budgets() {
        let server = serve(Entry::Loopback).await;
        let (first, first_device) = paired(&server).await;
        let (second, _) = paired(&server).await;
        let http = client();
        // 超过旧的来源 API(120) 与鉴权(240)预算，两台合法设备均仍可读取。
        for i in 0..160 {
            for token in [&first, &second] {
                let response = http
                    .get(format!("{}/api/state", server.base))
                    .bearer_auth(token)
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK, "paired read {i}");
            }
        }
        // 同一设备的不同标签共享限额，不得通过建立更多标签绕过设备桶。
        let limiter = server.state.mobile.limiter();
        while limiter.allow(
            &api_key(&first_device),
            API_PER_MIN,
            Duration::from_secs(60),
        ) {}
        let another_tab = client();
        assert_eq!(
            another_tab
                .get(format!("{}/api/state", server.base))
                .bearer_auth(&first)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            http.get(format!("{}/api/state", server.base))
                .bearer_auth(&second)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_tabs_and_wheel_traffic_fit_one_device_without_using_failed_auth_budget() {
        let server = serve(Entry::Loopback).await;
        let (token, _) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);
        server.state.mobile.frames().apply(
            serde_json::from_value(serde_json::json!({
                "id":"t1", "sshSessionId":"ssh-t1",
                "update":{"full":true,"cols":1,"rows":1,"changed":[0],"lines":{"0":[]}}
            }))
            .unwrap(),
        );
        let tabs = [client(), client()];
        for _ in 0..100 {
            for http in &tabs {
                assert_eq!(
                    http.get(format!("{}/api/state", server.base))
                        .bearer_auth(&token)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
            }
            assert_eq!(
                tabs[0]
                    .post(format!("{}/api/sessions/t1/wheel", server.base))
                    .bearer_auth(&token)
                    .json(&serde_json::json!({"direction":-1,"steps":1}))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
        }
        // 失败鉴权不退款；预填剩余预算以避免触发独立的猜令牌封禁规则。
        for _ in 0..AUTH_PER_MIN - 1 {
            assert!(server.state.mobile.limiter().allow(
                "auth:127.0.0.1",
                AUTH_PER_MIN,
                Duration::from_secs(60)
            ));
        }
        assert_eq!(
            tabs[0]
                .get(format!("{}/api/state", server.base))
                .bearer_auth("invalid-token")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            tabs[1]
                .get(format!("{}/api/state", server.base))
                .bearer_auth("another-invalid-token")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn validated_devices_still_obey_the_pre_database_source_envelope() {
        let server = serve(Entry::Loopback).await;
        let (token, _) = paired(&server).await;
        for _ in 0..TRAFFIC_PER_MIN {
            assert!(server.state.mobile.limiter().allow(
                "traffic:127.0.0.1",
                TRAFFIC_PER_MIN,
                Duration::from_secs(60)
            ));
        }
        assert_eq!(
            client()
                .get(format!("{}/api/state", server.base))
                .bearer_auth(&token)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn keyboard_inserts_do_not_exhaust_submit_read_auth_or_receipt_budgets() {
        use crate::mobile::execution::Execution;
        let server = serve(Entry::Loopback).await;
        let (token, _device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);
        let auth = format!("Bearer {token}");
        let hash = token::hash(&token);
        // 预先落地回执模拟桌面逐字符执行；每次 HTTP 仍经过完整设备鉴权、预算与回放。
        // 320 同时跨过原30条输入、240条鉴权和256条回执上限。
        for i in 0..320 {
            let operation = format!("op-insert-{i:016}");
            let execution = Execution {
                session_id: "t1".into(),
                ssh_session_id: "ssh-t1".into(),
                token_hash: hash.clone(),
                data: "x".into(),
                approval_id: None,
                serial: false,
            };
            let (id, _rx) = server
                .state
                .mobile
                .inserts()
                .enqueue(format!("input:{}:{operation}", _device), execution)
                .unwrap();
            assert!(server.state.mobile.inserts().execute(&id, |_| Ok(())));
            let response = client()
                .post(format!("{}/api/sessions/t1/input", server.base))
                .header("authorization", auth.clone())
                .json(&serde_json::json!({"text":"x","action":"insert","operationId":operation}))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "插入第 {i} 个字符");
        }
        assert_eq!(server.state.mobile.inputs().pending(), 0);
        let operation = "op-submit-0123456789abcdef";
        let execution = Execution {
            session_id: "t1".into(),
            ssh_session_id: "ssh-t1".into(),
            token_hash: hash,
            data: format!("echo ok{}", crate::mobile::input::SUBMIT),
            approval_id: None,
            serial: true,
        };
        let (id, _rx) = server
            .state
            .mobile
            .inputs()
            .enqueue(format!("input:{}:{operation}", _device), execution)
            .unwrap();
        assert!(server.state.mobile.inputs().execute(&id, |_| Ok(())));
        let response = client()
            .post(format!("{}/api/sessions/t1/input", server.base))
            .header("authorization", auth.clone())
            .json(&serde_json::json!({"text":"echo ok","operationId":operation}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "打字后仍可整句提交");
        for i in 0..100 {
            let response = client()
                .get(format!("{}/api/state", server.base))
                .header("authorization", auth.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "打字后第 {i} 次读取");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn insert_auth_exemption_does_not_accept_invalid_or_read_only_tokens() {
        let server = serve(Entry::Loopback).await;
        let (token, device) = paired(&server).await;
        let post = |token: String| {
            let base = server.base.clone();
            async move {
                client().post(format!("{base}/api/sessions/t1/input")).header("authorization", format!("Bearer {token}")).json(&serde_json::json!({"text":"x","action":"insert","operationId":"op-insert-0123456789"})).send().await.unwrap()
            }
        };
        assert_eq!(
            post("invalid-token".into()).await.status(),
            StatusCode::UNAUTHORIZED
        );
        {
            let db = server.state.db.lock().await;
            store::set_permission(&db, &device, store::PERMISSION_READ).unwrap();
        }
        assert_eq!(post(token).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(server.state.mobile.inserts().pending(), 0);
        // 无效和只读写入各自消耗原查库前预算，没有获得有效写令牌的退款。
        let auth_key = "auth:127.0.0.1";
        for _ in 0..(AUTH_PER_MIN - 2) {
            assert!(server.state.mobile.limiter().allow(
                auth_key,
                AUTH_PER_MIN,
                Duration::from_secs(60)
            ));
        }
        assert!(!server.state.mobile.limiter().allow(
            auth_key,
            AUTH_PER_MIN,
            Duration::from_secs(60)
        ));
        assert_eq!(
            post("another-invalid-token".into()).await.status(),
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    /// `working` 时也要能按 Esc：那正是打断的时机。
    ///
    /// 这条守的是「键不判 agent 状态」——把 `session_input` 那套状态判定抄过来就会红。
    /// 桌面端不回话时请求会等满超时，所以这里用 `cancel_pending` 提前收尾。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn esc_reaches_the_desk_while_the_agent_is_working() {
        let server = serve(Entry::Loopback).await;
        let (token, _device) = paired(&server).await;
        let _ = server.state.mobile.sessions().replace(vec![SessionReport {
            agent: Some(AgentReport {
                state: "working".into(),
                kind: None,
                app: Some("claude-code".into()),
                title: None,
                msg: None,
                progress: Some(20.0),
                approval_id: None,
            }),
            ..report("t1", "c1")
        }]);

        let request = tokio::spawn({
            let base = server.base.clone();
            let token = token.clone();
            async move {
                client()
                    .post(format!("{base}/api/sessions/t1/key"))
                    .header("authorization", format!("Bearer {token}"))
                    .json(&serde_json::json!({
                        "key": "esc",
                        "operationId": "op-0123456789abcdef"
                    }))
                    .send()
                    .await
            }
        });
        // 请求已经在等桌面端回话，登记必须在表里——说明它没被状态判定挡回去。
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(
            server.state.mobile.keys().pending(),
            1,
            "working 状态下的 Esc 也必须进登记"
        );
        server.state.mobile.keys().cancel_pending();
        let res = request.await.expect("join").expect("key");
        assert_eq!(res.status(), StatusCode::CONFLICT, "取消后按「没写入」回话");
    }

    /// 二维码写的是 `<入口>/pair/#code=…`，浏览器请求的路径带尾斜杠。
    /// axum 的路径匹配是精确的，只注册 `/pair` 会让扫码落到 fallback，
    /// 手机上就只剩一行 `{"error":"not-found","message":"not found"}`。
    /// 这条守的是「扫码能打开页面」本身，别把 `/pair/` 那条路由当成冗余删掉。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn scan_target_pair_slash_serves_the_page() {
        let server = serve(Entry::Loopback).await;
        for path in ["/pair", "/pair/"] {
            let res = client()
                .get(format!("{}{path}", server.base))
                .send()
                .await
                .expect("page");
            assert_eq!(res.status(), StatusCode::OK, "{path}");
            let html = res.text().await.expect("html");
            assert!(
                html.contains("window.CCB"),
                "{path} 必须是手机页，不能是 404 JSON"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn foreign_host_and_cross_site_requests_are_rejected() {
        let server = serve(Entry::Loopback).await;
        let client = client();

        // DNS rebinding：Host 不是这个入口自己的地址。
        let res = client
            .get(format!("{}/health", server.base))
            .header("host", "evil.com")
            .send()
            .await
            .expect("get");
        assert_eq!(res.status(), StatusCode::MISDIRECTED_REQUEST);

        // 别的网页借浏览器打这个入口。
        let res = client
            .post(format!("{}/api/pair", server.base))
            .header("origin", "https://evil.com")
            .json(&serde_json::json!({ "code": "x" }))
            .send()
            .await
            .expect("post");
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "cross-site");

        // 带跨站标记的取数请求同样不放；整页跳转打开本页则放行。
        let res = client
            .get(format!("{}/api/pair/info", server.base))
            .header("sec-fetch-site", "cross-site")
            .header("sec-fetch-mode", "cors")
            .send()
            .await
            .expect("get");
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let res = client
            .get(format!("{}/pair", server.base))
            .header("sec-fetch-site", "cross-site")
            .header("sec-fetch-mode", "navigate")
            .header("sec-fetch-dest", "document")
            .send()
            .await
            .expect("navigate");
        assert_eq!(res.status(), StatusCode::OK);

        // 只有 `/api/sessions/<id>/live` 允许 Upgrade；其它路径一律拒。
        let res = client
            .get(format!("{}/pair", server.base))
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .send()
            .await
            .expect("upgrade");
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "upgrade-unsupported");

        // 豁免真的接在守卫上（不是只有 `is_live_upgrade` 的单测绿）。这里不完成握手——
        // 没有 `Sec-WebSocket-Key`，提取器会给 400——只要求它**没被守卫 403**。
        // 这一条坏掉时手机页会静默退回 HTTP 轮询：功能还在，只是慢半拍，没人会报。
        let res = client
            .get(format!("{}/api/sessions/t1/live", server.base))
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("origin", server.base.trim_end_matches('/'))
            .send()
            .await
            .expect("live upgrade");
        assert_ne!(
            res.status(),
            StatusCode::FORBIDDEN,
            "守卫不能拦 /api/sessions/<id>/live 的握手"
        );

        // 同一个端点，不带 Origin：不是浏览器发起的，仍要 fail-closed。
        let res = client
            .get(format!("{}/api/sessions/t1/live", server.base))
            .header("connection", "Upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .send()
            .await
            .expect("live without origin");
        assert_eq!(
            res.status(),
            StatusCode::FORBIDDEN,
            "没有 Origin 的握手不能借 /live 的豁免"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pairing_code_is_single_use_and_token_scopes_one_device() {
        // 明文 HTTP 的协议规则用回环入口验证；LAN 入口现在是 TLS，另有守卫用例。
        let server = serve(Entry::Loopback).await;
        let client = client();
        let now = store::now_ms();
        let qr = server
            .state
            .mobile
            .pairing()
            .issue(&server.base, QrKind::Lan, now.max(0) as u64);
        let code = code_of(&qr.url).to_string();

        // 鉴权之前的「这是哪台电脑」：只对拿着**当前那张码**的人报主机名。
        // 否则拿到入口地址（隧道域名会进证书透明度日志）就能问出这台机器叫什么。
        let info = client
            .get(format!("{}/api/pair/info", server.base))
            .send()
            .await
            .expect("pair info");
        assert_eq!(info.status(), StatusCode::OK);
        let info: serde_json::Value = info.json().await.expect("json");
        assert_eq!(info["computerName"], "", "没带码不该报主机名：{info}");

        let info = client
            .get(format!("{}/api/pair/info?code={code}", server.base))
            .send()
            .await
            .expect("pair info with code");
        let info: serde_json::Value = info.json().await.expect("json");
        assert!(
            info["computerName"].as_str().is_some_and(|n| !n.is_empty()),
            "带对码要报主机名（空说明这条用例失去意义）：{info}"
        );
        // 看一眼不能作废桌面正在显示的那张二维码——紧接着的配对必须仍然成功。

        let res = client
            .post(format!("{}/api/pair", server.base))
            .json(&serde_json::json!({ "code": code }))
            .header("user-agent", "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36")
            .send()
            .await
            .expect("pair");
        assert_eq!(res.status(), StatusCode::OK, "第一次配对必须成功");
        let body: serde_json::Value = res.json().await.expect("json");
        let token = body["token"].as_str().expect("token");
        assert!(
            token.starts_with("mb_") && token.len() == 67,
            "令牌形态：{token}"
        );
        assert_eq!(body["device"]["name"], "Android · Chrome");
        assert_eq!(body["device"]["permission"], "approve");
        assert_eq!(body["device"]["tail"].as_str().unwrap().len(), 4);

        // 同一张码第二台设备再来：失败，且库里仍然只有一台设备。
        let again = client
            .post(format!("{}/api/pair", server.base))
            .json(&serde_json::json!({ "code": code }))
            .send()
            .await
            .expect("pair again");
        assert_eq!(again.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            again.json::<serde_json::Value>().await.expect("json")["error"],
            "invalid"
        );
        {
            let conn = server.state.db.lock().await;
            assert_eq!(
                store::list_devices(&conn, store::now_ms(), store::PublicAddress::None)
                    .unwrap()
                    .len(),
                1
            );
        }

        // 没带令牌 / 令牌是编的：都 401，响应体不泄露任何东西。
        for auth in [None, Some("Bearer mb_0000")] {
            let mut req = client.get(format!("{}/api/state", server.base));
            if let Some(value) = auth {
                req = req.header("authorization", value);
            }
            let res = req.send().await.expect("state");
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        }

        let res = client
            .get(format!("{}/api/state", server.base))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .expect("state");
        assert_eq!(res.status(), StatusCode::OK);
        let state: serde_json::Value = res.json().await.expect("json");
        assert_eq!(state["device"]["name"], "Android · Chrome");
        assert!(state["sessions"].as_array().unwrap().is_empty());
        let body_text = serde_json::to_string(&state).unwrap();
        assert!(!body_text.contains(token), "任何响应都不得回显令牌");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn expired_code_is_reported_as_gone() {
        // 明文 HTTP 的协议规则用回环入口验证；LAN 入口现在是 TLS，另有守卫用例。
        let server = serve(Entry::Loopback).await;
        // 把出码时刻拨到 1970 年：相对真实时钟早已过期，但没有任何人读过它（读了会被顺手清掉），
        // 所以这次请求走的是 consume 里的过期分支，而不是「没有码」。
        let qr =
            server
                .state
                .mobile
                .pairing()
                .issue(&server.base, super::super::pair::QrKind::Lan, 0);
        let res = client()
            .post(format!("{}/api/pair", server.base))
            .json(&serde_json::json!({ "code": code_of(&qr.url) }))
            .send()
            .await
            .expect("pair");
        assert_eq!(res.status(), StatusCode::GONE);
        assert_eq!(
            res.json::<serde_json::Value>().await.expect("json")["error"],
            "expired"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revoke_and_logout_take_effect_on_the_next_request() {
        // 明文 HTTP 的协议规则用回环入口验证；LAN 入口现在是 TLS，另有守卫用例。
        let server = serve(Entry::Loopback).await;
        let client = client();

        let (token, device_id) = paired(&server).await;
        {
            let conn = server.state.db.lock().await;
            assert!(store::revoke_device(&conn, &device_id).unwrap());
        }
        let res = client
            .get(format!("{}/api/state", server.base))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .expect("state");
        assert_eq!(
            res.status(),
            StatusCode::UNAUTHORIZED,
            "撤销后下一次请求就该被拒"
        );

        let (token, _) = paired(&server).await;
        let res = client
            .post(format!("{}/api/device/logout", server.base))
            .header("authorization", format!("Bearer {token}"))
            .json(&serde_json::json!({}))
            .send()
            .await
            .expect("logout");
        assert_eq!(res.status(), StatusCode::OK);
        let res = client
            .get(format!("{}/api/state", server.base))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .expect("state");
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "退出后令牌立刻失效");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn repeated_bad_codes_ban_the_source() {
        // 明文 HTTP 的协议规则用回环入口验证；LAN 入口现在是 TLS，另有守卫用例。
        let server = serve(Entry::Loopback).await;
        let client = client();
        let (threshold, _) = super::super::runtime::ban_policy();
        for i in 0..threshold {
            let res = client
                .post(format!("{}/api/pair", server.base))
                .json(&serde_json::json!({ "code": format!("wrong-{i}") }))
                .send()
                .await
                .expect("pair");
            assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        }
        let res = client
            .post(format!("{}/api/pair", server.base))
            .json(&serde_json::json!({ "code": "wrong-again" }))
            .send()
            .await
            .expect("pair");
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            res.json::<serde_json::Value>().await.expect("json")["error"],
            "banned"
        );
        // 连健康检查也不再回话：封禁在守卫之后、任何处理器之前。
        let res = client
            .get(format!("{}/health", server.base))
            .send()
            .await
            .expect("health");
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn plain_lan_listener_refuses_every_request_until_tls_exists() {
        // 生产已经不启动 LAN 监听；这里手动起一个，确认即使旧配置或手工调用开了监听，
        // 守卫仍在配对、鉴权、写入之前挡掉所有请求，不会泄漏令牌或进入执行链。
        let server = serve(Entry::Lan).await;
        let client = client();
        for path in ["/health", "/pair", "/api/state"] {
            let res = client
                .get(format!("{}{path}", server.base))
                .send()
                .await
                .expect("get");
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{path}");
            let body: serde_json::Value = res.json().await.expect("json");
            assert_eq!(body["error"], "tls-required", "{path}");
        }
        let pair = client
            .post(format!("{}/api/pair", server.base))
            .json(&serde_json::json!({ "code": "anything" }))
            .send()
            .await
            .expect("pair");
        assert_eq!(pair.status(), StatusCode::FORBIDDEN);
        let body: serde_json::Value = pair.json().await.expect("json");
        assert_eq!(body["error"], "tls-required");
    }

    // ── 带外网入口（假引擎；两个入口都是运行时自己起的，与生产同一条路）──────

    use super::super::engine::test_support::Scripted;
    use super::super::runtime::MobileRuntime;

    struct Running {
        state: Arc<AppState>,
        /// 回环入口的直连地址；带上 `Host: <外网域名>` 就是 Cloudflare 边缘送来的样子。
        tunnel_base: String,
        /// 局域网入口的直连地址；没开局域网时为 `None`。
        lan_base: Option<String>,
        host: String,
    }

    async fn serve_with_tunnel(
        tag: &str,
        engine: Arc<Scripted>,
        lan_enabled: bool,
        host: &str,
    ) -> Running {
        let state =
            super::super::testing::state_with(tag, Arc::new(MobileRuntime::with_engine(engine)));
        // 固定一份局域网地址：交接要告诉手机跳到哪，不该依赖测试机的网卡。
        *state.lan_ips.lock().unwrap() = vec!["192.0.2.10".to_string()];
        // 守卫逐请求复查入口开关：测试里的手机连接必须是「已开启」。
        state.config.write().await.mobile_enabled = true;
        state
            .mobile
            .start_on(&state, lan_enabled, 0, 0)
            .await
            .expect("start");
        let deadline = Instant::now() + Duration::from_secs(10);
        while state.mobile.tunnel_host().is_none() {
            assert!(Instant::now() < deadline, "外网入口没有及时建好");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let loopback_port = state.mobile.loopback_port().await.expect("回环入口");
        let lan_base = state
            .mobile
            .lan_port()
            .await
            .map(|port| format!("http://127.0.0.1:{port}"));
        Running {
            state,
            tunnel_base: format!("http://127.0.0.1:{loopback_port}"),
            lan_base,
            host: host.to_string(),
        }
    }

    /// 以 Cloudflare 边缘的口吻打回环入口：`Host` 是外网域名，真实来源在 `CF-Connecting-IP`。
    fn via_tunnel(
        client: reqwest::Client,
        running: &Running,
        path: &str,
    ) -> reqwest::RequestBuilder {
        client
            .request(
                reqwest::Method::POST,
                format!("{}{path}", running.tunnel_base),
            )
            .header("host", &running.host)
            .header("cf-connecting-ip", "203.0.113.7")
    }

    async fn wait_tunnel_down(state: &Arc<AppState>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while state.mobile.tunnel_host().is_some() {
            assert!(Instant::now() < deadline, "死掉的隧道没有被及时撤下");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_tunnel_hostname_passes_the_guard_only_while_the_tunnel_is_up() {
        let tunnel = Scripted::tunnel("abc-123.trycloudflare.com");
        let running = serve_with_tunnel(
            "tunnel-host",
            Scripted::new(vec![Scripted::ok(&tunnel)]),
            false,
            "abc-123.trycloudflare.com",
        )
        .await;
        let client = client();
        let get = |host: String| {
            client
                .get(format!("{}/health", running.tunnel_base))
                .header("host", host)
        };

        // 隧道把请求送到回环入口，Host 是外网域名：放行。
        let res = get("abc-123.trycloudflare.com".into())
            .send()
            .await
            .expect("get");
        assert_eq!(res.status(), StatusCode::OK);
        // 边缘有时会把端口一并写上。
        let res = get("abc-123.trycloudflare.com:443".into())
            .send()
            .await
            .expect("get");
        assert_eq!(res.status(), StatusCode::OK);
        // 别的外网域名、或者拿回环写法配隧道端口，都不是这个入口的名字。
        for host in [
            "other.trycloudflare.com",
            "abc-123.trycloudflare.com:8443",
            "127.0.0.1:443",
        ] {
            let res = get(host.into()).send().await.expect("get");
            assert_eq!(res.status(), StatusCode::MISDIRECTED_REQUEST, "{host}");
        }
        // 本机自己照旧走得通。
        let res = client
            .get(format!("{}/health", running.tunnel_base))
            .send()
            .await
            .expect("get");
        assert_eq!(res.status(), StatusCode::OK);

        // 库的重连预算用完、隧道死掉：同一个域名立刻进不来，不给 DNS rebinding 留窗口。
        tunnel
            .alive
            .store(false, std::sync::atomic::Ordering::SeqCst);
        wait_tunnel_down(&running.state).await;
        let res = get("abc-123.trycloudflare.com".into())
            .send()
            .await
            .expect("get");
        assert_eq!(res.status(), StatusCode::MISDIRECTED_REQUEST);

        running.state.mobile.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lan_handoff_only_ever_hands_out_https_direct_addresses() {
        let running = serve_with_tunnel(
            "handoff",
            Scripted::new(vec![Scripted::up("abc-123.trycloudflare.com")]),
            true,
            "abc-123.trycloudflare.com",
        )
        .await;
        let client = client();
        // 开关为真 ⇒ 起的是 TLS 监听。`lan_base` 只是「端口有没有起来」的标记，
        // 别拿它发请求（它是明文 URL，真实入口要 https + 自签证书）。
        assert!(running.lan_base.is_some(), "局域网 TLS 入口应该起来了");
        let snapshot = running.state.mobile.snapshot(&running.state).await;
        let lan = snapshot.lan.expect("手机页该看见直连地址");
        assert!(
            !lan.urls.is_empty() && lan.urls.iter().all(|url| url.starts_with("https://")),
            "🔴 直连地址必须全是 https，不能把手机引到明文端口：{:?}",
            lan.urls
        );
        assert!(
            !snapshot
                .last_error
                .as_deref()
                .is_some_and(|message| message.contains("TLS")),
            "TLS 已实现，不该还报「直连因尚无 TLS 暂停」"
        );

        let now = store::now_ms();
        let qr = running.state.mobile.pairing().issue(
            &running.tunnel_base,
            QrKind::Tunnel,
            now.max(0) as u64,
        );
        let res = via_tunnel(client.clone(), &running, "/api/pair")
            .header("user-agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Version/17.5 Mobile/15E148 Safari/604.1")
            .json(&serde_json::json!({ "code": code_of(&qr.url) }))
            .send()
            .await
            .expect("pair");
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value = res.json().await.expect("json");
        let tunnel_token = body["token"].as_str().expect("token").to_string();

        let state: serde_json::Value = client
            .get(format!("{}/api/state", running.tunnel_base))
            .header("host", &running.host)
            .header("authorization", format!("Bearer {tunnel_token}"))
            .send()
            .await
            .expect("state")
            .json()
            .await
            .expect("json");
        assert_eq!(state["entry"], "tunnel");
        let lan_urls = state["lan"].as_array().expect("手机页该拿到直连地址");
        assert!(
            !lan_urls.is_empty()
                && lan_urls
                    .iter()
                    .all(|url| url.as_str().is_some_and(|s| s.starts_with("https://"))),
            "🔴 /api/state 里的直连地址也只能是 https：{state}"
        );

        let res = via_tunnel(client.clone(), &running, "/api/handoff")
            .header("authorization", format!("Bearer {tunnel_token}"))
            .send()
            .await
            .expect("handoff");
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value = res.json().await.expect("json");
        assert!(
            body["lanUrl"]
                .as_str()
                .is_some_and(|url| url.starts_with("https://")),
            "🔴 交接票里的地址必须是 https：{body}"
        );
        assert!(body["ticket"].as_str().is_some_and(|t| !t.is_empty()));

        running.state.mobile.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn handoff_is_refused_while_the_lan_entrance_is_off() {
        let running = serve_with_tunnel(
            "handoff-lan-off",
            Scripted::new(vec![Scripted::up("abc-123.trycloudflare.com")]),
            false,
            "abc-123.trycloudflare.com",
        )
        .await;
        let client = client();
        assert!(running.lan_base.is_none());

        let now = store::now_ms();
        let qr = running.state.mobile.pairing().issue(
            &running.tunnel_base,
            QrKind::Tunnel,
            now.max(0) as u64,
        );
        let res = via_tunnel(client.clone(), &running, "/api/pair")
            .json(&serde_json::json!({ "code": code_of(&qr.url) }))
            .send()
            .await
            .expect("pair");
        let token = res.json::<serde_json::Value>().await.expect("json")["token"]
            .as_str()
            .expect("token")
            .to_string();

        let state: serde_json::Value = client
            .get(format!("{}/api/state", running.tunnel_base))
            .header("host", &running.host)
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .expect("state")
            .json()
            .await
            .expect("json");
        assert!(
            state["lan"].is_null(),
            "没有可切换的地址，手机页就不该画那张卡片"
        );

        let res = via_tunnel(client.clone(), &running, "/api/handoff")
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .expect("handoff");
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert_eq!(
            res.json::<serde_json::Value>().await.expect("json")["error"],
            "lan-offline"
        );

        running.state.mobile.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_phone_sees_desktop_steps_and_can_stop_them() {
        use crate::mcp::desktop::trail;
        let _one = trail::TESTS.lock().await;
        let server = serve(Entry::Loopback).await;
        let client = client();
        let (token, device) = paired(&server).await;
        {
            let mut config = server.state.config.write().await;
            (config.desktop_enabled, config.desktop_control) = (true, true);
        }
        // 测试库只建了手机的表，停止时要往设置表里写
        let table =
            "CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)";
        server
            .state
            .db
            .lock()
            .await
            .execute(table, [])
            .expect("建表");
        trail::allow();
        let id = trail::start("excel.exe", "点击「保存」");
        trail::finish(id, "画面变了".into(), true, vec![1, 2, 3]);
        let get = |path: String| {
            let req = client
                .get(format!("{}{path}", server.base))
                .header("authorization", format!("Bearer {token}"));
            async move {
                let res = req.send().await.expect("get");
                res.json::<serde_json::Value>().await.expect("json")
            }
        };
        let stop = || {
            client
                .post(format!("{}/api/desktop/stop", server.base))
                .header("authorization", format!("Bearer {token}"))
                .json(&serde_json::json!({}))
                .send()
        };
        let bare = client.get(format!("{}/api/desktop", server.base)).send();
        assert_eq!(bare.await.expect("get").status(), StatusCode::UNAUTHORIZED);

        let state = get("/api/state".into()).await;
        assert_eq!(state["desktop"]["title"], "点击「保存」");
        let body = get("/api/desktop".into()).await;
        assert_eq!(body["control"], true);
        assert_eq!(body["steps"][0]["note"], "画面变了");
        let id = &body["steps"][0]["id"];
        let image = get(format!("/api/desktop/{id}/image")).await;
        assert_eq!(image["image"], "data:image/jpeg;base64,AQID");

        for (permission, status) in [
            (store::PERMISSION_READ, StatusCode::FORBIDDEN),
            (store::PERMISSION_APPROVE, StatusCode::OK),
        ] {
            {
                let db = server.state.db.lock().await;
                store::set_permission(&db, &device, permission).expect("改权限");
            }
            assert_eq!(stop().await.expect("stop").status(), status);
            assert_eq!(trail::stopped(), status == StatusCode::OK);
        }
        let level = server.state.config.read().await.desktop_level();
        assert_eq!(level, crate::config::DesktopLevel::View);
        assert_eq!(get("/api/desktop".into()).await["control"], false);
        trail::allow();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_phone_lists_reported_sessions_and_is_told_why_a_transcript_is_missing() {
        let server = serve(Entry::Loopback).await;
        let client = client();
        let (token, _) = paired(&server).await;
        // 往下走到「按连接 ID 找配置」那一步，错误信息才是它的；默认配置里 SSH 是关的。
        server.state.config.write().await.ssh_enabled = true;
        let get = |path: &str| {
            client
                .get(format!("{}{path}", server.base))
                .header("authorization", format!("Bearer {token}"))
                .send()
        };

        // 没配对的不给看：会话清单与记录都要令牌。
        for path in ["/api/state", "/api/sessions/t1/transcript"] {
            let res = client
                .get(format!("{}{path}", server.base))
                .send()
                .await
                .expect("get");
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "{path}");
        }

        let _ = server.state.mobile.sessions().replace(vec![
            SessionReport {
                agent: Some(AgentReport {
                    state: "blocked".into(),
                    kind: Some("permission".into()),
                    app: Some("claude-code".into()),
                    title: None,
                    msg: Some("查看本次变更的文件摘要".into()),
                    progress: None,
                    approval_id: None,
                }),
                ..report("t1", "no-such-connection")
            },
            SessionReport {
                cwd: None,
                connected: false,
                agent: None,
                ..report("t2", "no-such-connection")
            },
        ]);
        let res = get("/api/state").await.expect("state");
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value = res.json().await.expect("json");
        assert!(
            body.get("sessionRevision").is_none(),
            "会话快照版本号不上 wire：手机整份替换，没人读它。{body}"
        );
        let sessions = body["sessions"].as_array().expect("sessions");
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0]["label"], "标签 t1");
        assert_eq!(
            sessions[0]["title"], "✳ 对话 t1",
            "标签页的 OSC 标题要原样下发"
        );
        assert_eq!(sessions[0]["agent"]["kind"], "permission");
        assert_eq!(sessions[1]["connected"], false);
        assert!(
            sessions[0].get("connectionId").is_none(),
            "连接 ID 是电脑内部的事：{sessions:?}"
        );

        // t2 已断开：不再为它建 SFTP（手机每 5 秒一问，每次都会重连远端），直接回 409。
        // 工作目录未知时退成「最近修改的那份」的兜底在 `mobile::sessions` 的 `unknown_cwd_falls_back_...` 里测。
        let res = get("/api/sessions/t2/transcript")
            .await
            .expect("transcript");
        assert_eq!(res.status(), StatusCode::CONFLICT);
        let body = res.json::<serde_json::Value>().await.expect("json");
        assert_eq!(body["error"], "session-disconnected");

        // 连不上远端：502，只带一句给人看的话。
        // 🔴 具体原因（SftpError 原文）留在电脑日志里：它可能含远端绝对路径与用户名。
        let res = get("/api/sessions/t1/transcript?known=stale")
            .await
            .expect("transcript");
        assert_eq!(res.status(), StatusCode::BAD_GATEWAY);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "remote-unavailable");
        assert_eq!(body["message"], "暂时读不到这台服务器上的会话记录");
        assert!(body.get("detail").is_none(), "不回原文：{body}");

        // 不在清单里的、以及清单已清空之后的：404，手机据此回到列表。
        for id in ["nope", "t1"] {
            if id == "t1" {
                server.state.mobile.sessions().clear();
            }
            let res = get(&format!("/api/sessions/{id}/transcript"))
                .await
                .expect("transcript");
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{id}");
            let body: serde_json::Value = res.json().await.expect("json");
            assert_eq!(body["error"], "session-not-found");
        }
    }

    fn report(id: &str, connection: &str) -> SessionReport {
        SessionReport {
            id: id.into(),
            connection_id: connection.into(),
            ssh_session_id: format!("ssh-{id}"),
            label: format!("标签 {id}"),
            server: "公司开发服务器".into(),
            title: Some(format!("✳ 对话 {id}")),
            cwd: Some("/workspace/nc".into()),
            connected: true,
            agent: None,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn demand_requires_authenticated_live_session_and_logout_clears_it() {
        let server = serve(Entry::Loopback).await;
        server.state.mobile.demand().set_enabled(true);
        let client = client();
        let terminal = format!("{}/api/sessions/t1/terminal", server.base);
        assert_eq!(
            client.get(&terminal).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert!(!server.state.mobile.demand().snapshot().sessions);
        let (token, _) = paired(&server).await;
        let auth = format!("Bearer {token}");
        client
            .get(format!("{}/api/state", server.base))
            .header("authorization", &auth)
            .send()
            .await
            .unwrap();
        let listing = server.state.mobile.demand().snapshot();
        assert!(listing.sessions && listing.terminal_ids.is_empty());
        assert_eq!(
            client
                .get(&terminal)
                .header("authorization", &auth)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert!(server
            .state
            .mobile
            .demand()
            .snapshot()
            .terminal_ids
            .is_empty());
        let mut closed = report("t2", "c2");
        closed.connected = false;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1"), closed]);
        client
            .get(format!("{}/api/sessions/t2/terminal", server.base))
            .header("authorization", &auth)
            .send()
            .await
            .unwrap();
        assert!(server
            .state
            .mobile
            .demand()
            .snapshot()
            .terminal_ids
            .is_empty());
        // 没有缓存帧时仍应唤醒采样，而不是陷入“没有帧所以永不采样”。
        client
            .get(&terminal)
            .header("authorization", &auth)
            .send()
            .await
            .unwrap();
        let snapshot = server.state.mobile.demand().snapshot();
        assert!(snapshot.enabled && snapshot.sessions);
        assert_eq!(snapshot.terminal_ids, ["t1"]);
        client
            .post(format!("{}/api/device/logout", server.base))
            .header("authorization", &auth)
            .json(&serde_json::json!({}))
            .send()
            .await
            .unwrap();
        assert!(!server.state.mobile.demand().snapshot().sessions);
        server.state.mobile.demand().set_enabled(false);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn activity_cursor_http_preserves_auth_origin_baselines_and_revoke() {
        let server = serve(Entry::Loopback).await;
        let client = client();
        let (token, device_id) = paired(&server).await;
        let path = format!("{}/api/state", server.base);
        let get = |after: Option<u64>, epoch: Option<&str>| {
            let mut url = url::Url::parse(&path).unwrap();
            if let Some(after) = after {
                url.query_pairs_mut()
                    .append_pair("activityAfter", &after.to_string());
            }
            if let Some(epoch) = epoch {
                url.query_pairs_mut().append_pair("activityEpoch", epoch);
            }
            client.get(url).bearer_auth(&token).send()
        };
        let make_agent = |state: &str| AgentReport {
            state: state.into(),
            kind: (state == "blocked").then(|| "permission".into()),
            app: None,
            title: None,
            msg: Some("PRIVATE_COMMAND".into()),
            progress: None,
            approval_id: Some("approval-1".into()),
        };
        let mut original = report("t1", "c1");
        original.agent = Some(make_agent("working"));
        server
            .state
            .mobile
            .sessions()
            .replace(vec![original.clone()]);
        let baseline: serde_json::Value = get(None, None).await.unwrap().json().await.unwrap();
        let epoch = baseline["activity"]["epoch"].as_str().unwrap();
        assert_eq!(baseline["activity"]["events"], serde_json::json!([]));
        let mut done = original.clone();
        done.agent = Some(make_agent("idle"));
        let _ = server.state.mobile.sessions().replace(vec![done]);
        let delta: serde_json::Value = get(Some(0), Some(epoch))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(delta["activity"]["cursor"], 1);
        assert_eq!(delta["activity"]["events"][0]["kind"], "completed");
        assert_eq!(delta["activity"]["events"][0].as_object().unwrap().len(), 5);
        assert!(!delta["activity"].to_string().contains("PRIVATE_COMMAND"));
        assert!(!delta["activity"].to_string().contains("ssh-t1"));
        let repeated: serde_json::Value = get(Some(1), Some(epoch))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(repeated["activity"]["events"], serde_json::json!([]));
        for (after, epoch) in [
            (None, None),
            (Some(0), Some("wrong-epoch")),
            (Some(2), Some(epoch)),
        ] {
            let body: serde_json::Value = get(after, epoch).await.unwrap().json().await.unwrap();
            assert_eq!(body["activity"]["cursor"], 1);
            assert_eq!(body["activity"]["events"], serde_json::json!([]));
        }
        let malformed: serde_json::Value = client
            .get(format!("{path}?activityAfter=invalid&unused=old-client"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(malformed["activity"]["events"], serde_json::json!([]));
        assert_eq!(
            client
                .get(&path)
                .bearer_auth(&token)
                .header("origin", "https://attacker.invalid")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client.get(&path).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        {
            let db = server.state.db.lock().await;
            store::set_permission(&db, &device_id, store::PERMISSION_READ).unwrap();
        }
        let read_only: serde_json::Value = get(Some(0), Some(epoch))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(read_only["device"]["permission"], store::PERMISSION_READ);
        assert_eq!(read_only["activity"]["events"].as_array().unwrap().len(), 1);
        server.state.mobile.sessions().clear();
        original.agent = Some(make_agent("blocked"));
        let _ = server.state.mobile.sessions().replace(vec![original]);
        let cleared: serde_json::Value = get(Some(1), Some(epoch))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_ne!(cleared["activity"]["epoch"], epoch);
        assert_eq!(cleared["activity"]["cursor"], 0);
        assert_eq!(cleared["activity"]["events"], serde_json::json!([]));
        {
            let db = server.state.db.lock().await;
            store::revoke_device(&db, &device_id).unwrap();
        }
        assert_eq!(
            get(Some(0), Some(epoch)).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn notification_worker_is_fixed_public_code_behind_the_same_origin_gate() {
        let server = serve(Entry::Loopback).await;
        let client = client();
        let url = format!("{}/mobile-notifications-sw.js", server.base);
        let response = client.get(&url).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "application/javascript; charset=utf-8"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()["service-worker-allowed"], "/");
        assert!(!response.text().await.unwrap().is_empty());
        assert_eq!(
            client
                .get(&url)
                .header("sec-fetch-site", "cross-site")
                .header("sec-fetch-mode", "same-origin")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .get(&url)
                .header("host", "attacker.invalid")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::MISDIRECTED_REQUEST
        );
        assert_eq!(
            client
                .get(format!("{}/arbitrary-sw.js", server.base))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn history_search_auth_validation_isolation_and_exact_open() {
        let server = serve(Entry::Loopback).await;
        let client = client();
        let with_query = |base: &str, pairs: &[(&str, &str)]| {
            let mut url = url::Url::parse(base).unwrap();
            url.query_pairs_mut().extend_pairs(pairs.iter().copied());
            url
        };
        let path = format!("{}/api/sessions/t1/search", server.base);
        assert_eq!(
            client
                .get(with_query(&path, &[("q", "error")]))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let (token, _) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1"), report("t2", "c2")]);
        for (id, text) in [("t1", "Error 中文"), ("t2", "private")] {
            server.state.mobile.history().apply(
                serde_json::from_value(serde_json::json!({
                    "id": id, "append": [{"cols":40,"rows":3,"lines":{"0":[[0,text,-1,-1,0]]}}]
                }))
                .unwrap(),
            );
        }
        let auth = format!("Bearer {token}");
        for query in ["", " ", "\n", "error\n", &"中".repeat(43)] {
            assert_eq!(
                client
                    .get(with_query(&path, &[("q", query)]))
                    .header("authorization", &auth)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        let found: serde_json::Value = client
            .get(with_query(&path, &[("q", "ERROR")]))
            .header("authorization", &auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            found,
            serde_json::json!({"matches":[{"n":1,"row":0,"text":"Error 中文"}],"truncated":false})
        );
        let other: serde_json::Value = client
            .get(with_query(&path, &[("q", "private")]))
            .header("authorization", &auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(other["matches"], serde_json::json!([]));
        let history_path = format!("{}/api/sessions/t1/history", server.base);
        let screen: serde_json::Value = client
            .get(with_query(&history_path, &[("n", "1")]))
            .header("authorization", &auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(screen["snaps"][0]["n"], 1);
        assert_eq!(
            client
                .get(with_query(&history_path, &[("n", "2")]))
                .header("authorization", &auth)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .get(with_query(&history_path, &[("n", "1"), ("before", "2")]))
                .header("authorization", &auth)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        server.state.mobile.sessions().clear();
        assert_eq!(
            client
                .get(with_query(&path, &[("q", "error")]))
                .header("authorization", &auth)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }

    /// 一个「Claude Code 正在等权限确认」的会话。
    fn permission_report(id: &str) -> SessionReport {
        SessionReport {
            agent: Some(AgentReport {
                state: "blocked".into(),
                kind: Some("permission".into()),
                app: Some("claude-code".into()),
                title: None,
                msg: Some("approve bash: echo ok".into()),
                progress: None,
                approval_id: Some("approval-A".into()),
            }),
            ..report(id, "c1")
        }
    }

    /// 提一次审批。`id` / `action` 用 `String`：闭包借不了引用（返回类型带生命周期）。
    async fn post_approval(
        server: &Server,
        token: &str,
        id: String,
        action: String,
    ) -> reqwest::Response {
        client()
            .post(format!("{}/api/sessions/{id}/approval", server.base))
            .header("authorization", format!("Bearer {token}"))
            .json(&serde_json::json!({ "action": action, "approvalId": "approval-A" }))
            .send()
            .await
            .expect("approval")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn approval_turns_away_read_only_devices_and_sessions_not_waiting() {
        let server = serve(Entry::Loopback).await;
        let (token, device) = paired(&server).await;
        let post = |id: &str, action: &str| {
            post_approval(&server, &token, id.to_string(), action.to_string())
        };

        // 会话不在清单里。
        let res = post("ghost", "allow").await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "session-not-found");

        // 在清单里但没在等确认。
        server
            .state
            .mobile
            .sessions()
            .replace(vec![report("t1", "c1")]);
        let res = post("t1", "allow").await;
        assert_eq!(res.status(), StatusCode::CONFLICT);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "not-waiting");

        // 只在等「回答问题 / 重新登录」：手机不能代按。
        let _ = server.state.mobile.sessions().replace(vec![SessionReport {
            agent: Some(AgentReport {
                state: "blocked".into(),
                kind: Some("question".into()),
                app: Some("claude-code".into()),
                title: None,
                msg: None,
                progress: None,
                approval_id: None,
            }),
            ..report("t1", "c1")
        }]);
        assert_eq!(post("t1", "allow").await.status(), StatusCode::CONFLICT);

        // 设备在电脑上被降为只读：即使提示真在等也不许提交。
        {
            let conn = server.state.db.lock().await;
            store::set_permission(&conn, &device, store::PERMISSION_READ).expect("降权");
        }
        server
            .state
            .mobile
            .sessions()
            .replace(vec![permission_report("t1")]);
        let res = post("t1", "allow").await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "read-only");

        // 这几条都不该留下登记。
        assert_eq!(server.state.mobile.approvals().pending(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn approval_reports_desktop_timeout_instead_of_hanging() {
        let server = serve(Entry::Loopback).await;
        let (token, _device) = paired(&server).await;
        server
            .state
            .mobile
            .sessions()
            .replace(vec![permission_report("t1")]);

        let started = std::time::Instant::now();
        let res = client()
            .post(format!("{}/api/sessions/t1/approval", server.base))
            .header("authorization", format!("Bearer {token}"))
            .json(&serde_json::json!({ "action": "allow", "approvalId": "approval-A" }))
            .send()
            .await
            .expect("approval");

        // 没有桌面端回话（测试里没人回），手机收到的必须是「电脑端没有响应」而不是挂死或 500。
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body: serde_json::Value = res.json().await.expect("json");
        assert_eq!(body["error"], "desktop-unavailable");
        assert!(started.elapsed() >= approval::ACK_TIMEOUT);
        // 登记必须清掉：手机重试时不能再被「还在处理」挡住。
        assert_eq!(server.state.mobile.approvals().pending(), 0);
    }
}
