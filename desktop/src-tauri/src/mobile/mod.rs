//! 手机扫码连桥：手机浏览器经「手机专用入口」查看桥上 Claude Code 的会话并处理审批。
//!
//! 方案见 `docs/手机扫码连桥接入方案-2026-12-04.md`。落地时的几条硬约束：
//!
//! - **入口只有手机要的东西**。`/mcp`、`/transfer` 不在这里（§16.2）——隧道指向的是
//!   这个入口而不是 MCP 端口，所以去掉邮箱验证后它们没有暴露在公网。
//! - **身份门是两道**：60 秒一次性的配对码 + 每台设备自己的令牌（只存哈希）。
//!   没有桌面批准弹窗，靠「新设备配对通知 + 设备列表 + 撤销」兜底（§16.3）。
//! - **不碰终端**：不碰 `OutputFlow`、不碰 xterm。会话状态由桌面前端上报，
//!   审批时由前端核对实时状态后走现有的 `ssh_input`。
//! - **普通响应只带 `Content-Length`**：长连接使用单独的 WebSocket Upgrade 通道；
//!   隧道代理对 Upgrade 的逐跳头有本地补丁，普通流式响应仍不使用。
//!
//! 模块划分：`guard`（谁来、能不能进）→ `http`（路由与处理器）→ `pair` / `store` / `handoff`
//! （配对码、设备与令牌、局域网交接票）；`engine` + `tunnel` + `reach` 管外网入口
//! （起隧道、盯着它活没活、确认地址真的能访问到）、`keepawake` 在开启期间阻止 mac 把进程
//! 降频导致隧道重建；`sessions` 留着桌面前端上报的会话快照并读会话记录；`runtime` 把监听、
//! 隧道与快照收在一处放进 `AppState`。

mod activity;
pub mod approval;
pub mod demand;
pub mod engine;
pub mod execution;
mod failover;
pub mod frame;
pub mod guard;
pub mod handoff;
pub mod history;
pub mod http;
mod http_desktop;
pub(super) mod http_files;
mod http_files_ops;
mod http_live;
pub mod http_session_actions;
mod http_write;
pub mod input;
mod keepawake;
pub mod mouse;
pub mod pair;
pub mod ratelimit;
pub mod reach;
pub mod relay_link;
pub mod runtime;
pub mod session_actions;
mod session_report;
pub mod sessions;
pub mod store;
pub mod token;
pub mod tunnel;
pub mod web;

pub use runtime::MobileRuntime;

/// 入口起停、设备配对或撤销时发给桌面端的事件；界面收到后重新拉一次 `mobile_status`。
pub const EVENT_CHANGED: &str = "mobile:changed";
pub const EVENT_DEMAND_CHANGED: &str = "mobile:demand-changed";

/// 手机提交了一条审批，请桌面端按实时状态核对后往终端写键。
/// 载荷：`{ requestId, sessionId, action, label }`；桌面端必须用 `mobile_approval_result` 回话，
/// 超过 [`approval::ACK_TIMEOUT`] 没回就按「电脑端没有响应」处理。
pub const EVENT_APPROVAL: &str = "mobile:approval-request";

/// 手机发了一句话，请桌面端核对实时状态后写进终端。
/// 载荷：`{ requestId, sessionId, label, text }`（`text` 已清洗过，不含回车）；
/// 桌面端必须用 `mobile_input_result` 回话，超 [`approval::ACK_TIMEOUT`] 按「电脑端没有响应」处理。
pub const EVENT_INPUT: &str = "mobile:input-request";

/// 手机要上翻 / 下翻画面，请桌面端在对应终端上合成滚轮。
/// 载荷：`{ sessionId, label, direction, steps }`，`direction` 是 `-1`（上）或 `1`（下）。
///
/// **桌面端不回话**：能滚则滚，不能滚（普通屏、没开鼠标追踪）就静默丢掉——滚轮可丢可合并，
/// 手机看画面就知道动没动。详见 `http_write.rs::session_wheel` 的头注释。
pub const EVENT_WHEEL: &str = "mobile:wheel-request";

/// 手机按了一个键，请桌面端写进终端。
/// 载荷：`{ requestId, sessionId, label, key }`——`key` 是**符号名**（`esc` / `up` / …），
/// 不是字节；字节由 Rust 的白名单决定，手机端传不进来。
///
/// 与 [`EVENT_INPUT`] 分两条事件，是因为桌面端对它们的判定相反：正文要等程序回到输入框
/// （`working` 拒绝），而 Esc / Ctrl+C / 方向键的**用途就是**在 `working`、`blocked` 时按。
/// 混成一条会让那套判定要么误拒打断键、要么误放正文。
///
/// 桌面端必须用 `mobile_key_result` 回话，超 [`approval::ACK_TIMEOUT`] 按「电脑端没有响应」处理。
pub const EVENT_KEY: &str = "mobile:key-request";
/// 载荷：{ requestId, sessionId, label, target: MouseTarget }；桌面核对实时目标后调用 mobile_execute。
pub const EVENT_MOUSE: &str = "mobile:mouse-request";
pub const EVENT_SESSION_ACTION: &str = "mobile:session-action-request";

/// 桌面端事件句柄。启动时由 main.rs 注入，与审计那份（`audit::set_emit_handle`）
/// 同样的做法与理由：不跟着通知插件那个 feature 门控走；没注入时静默跳过。
/// 这里的 emit 只发生在配对、撤销、入口起停这类低频时刻，不走按请求发射的路。
static EMIT_HANDLE: std::sync::OnceLock<Option<tauri::AppHandle>> = std::sync::OnceLock::new();

pub fn set_emit_handle(handle: Option<tauri::AppHandle>) {
    let _ = EMIT_HANDLE.set(handle);
}

pub(crate) fn notify_changed() {
    if let Some(Some(handle)) = EMIT_HANDLE.get() {
        use tauri::Emitter as _;
        let _ = handle.emit(EVENT_CHANGED, ());
    }
}

/// 手机改了电脑上的设置，让打开着的设置页重新读一遍。
fn notify_status_changed() {
    if let Some(Some(handle)) = EMIT_HANDLE.get() {
        use tauri::Emitter as _;
        let _ = handle.emit("mcp-status-changed", ());
    }
}

pub(crate) fn notify_demand(snapshot: &demand::DemandSnapshot) {
    if let Some(Some(handle)) = EMIT_HANDLE.get() {
        use tauri::Emitter as _;
        let _ = handle.emit(EVENT_DEMAND_CHANGED, snapshot);
    }
}

/// 把一条待处理审批推给桌面端。低频（用户点一下才发一次），所以直接走事件；
/// 没注入句柄时静默丢掉——手机那边会等足超时后回「电脑端没有响应」。
pub(crate) fn emit_approval(payload: serde_json::Value) {
    emit(EVENT_APPROVAL, payload, "审批");
}

/// 把手机上刚发的一句话推给桌面端。频率同审批（一次提交一条），同样走事件。
///
/// 🔴 正文只走内存里的这条事件通道：不进日志、不进审计、不落盘（可能是密钥或内部路径）。
pub(crate) fn emit_input(payload: serde_json::Value) {
    emit(EVENT_INPUT, payload, "手机输入");
}

/// 把手机的上翻 / 下翻推给桌面端。频率比输入高（一次上滑十几条），所以这条**不落任何日志**：
/// 有问题的表现是「手机滚了画面不动」，那件事看画面就够，不需要日志佐证。
pub(crate) fn emit_wheel(payload: serde_json::Value) {
    emit(EVENT_WHEEL, payload, "手机翻页");
}

/// 把手机按的那个键推给桌面端。频率与输入同档（一次点击一条），但连按会比打字密一些。
///
/// 载荷里只有符号名，不含字节——日志里出现一个 `key: "up"` 不会泄露任何东西。
pub(crate) fn emit_key(payload: serde_json::Value) {
    emit(EVENT_KEY, payload, "手机按键");
}

/// 目标与行 token 只走内存事件，不记录在日志或审计中。
pub(crate) fn emit_mouse(payload: serde_json::Value) {
    emit(EVENT_MOUSE, payload, "手机点按");
}

pub(crate) fn emit_session_action(payload: serde_json::Value) {
    emit(EVENT_SESSION_ACTION, payload, "手机会话操作");
}

fn emit(event: &str, payload: serde_json::Value, what: &str) {
    match EMIT_HANDLE.get() {
        Some(Some(handle)) => {
            use tauri::Emitter as _;
            if let Err(e) = handle.emit(event, payload) {
                log::warn!("[mobile] {what}事件没有发出去：{e}");
            }
        }
        _ => log::warn!("[mobile] {what}事件无人接收（桌面事件句柄未注入）"),
    }
}

/// 单测共用的 `AppState`：内存库、关审计、独立的数据目录。手机相关的那张表一并建好。
#[cfg(test)]
pub(crate) mod testing {
    use std::sync::Arc;

    use crate::config::BridgeConfig;
    use crate::state::AppState;

    use super::runtime::MobileRuntime;

    pub fn state(tag: &str) -> Arc<AppState> {
        build(tag, None)
    }

    /// 带上指定的手机运行时（通常是装了假引擎的那份）。
    pub fn state_with(tag: &str, mobile: Arc<MobileRuntime>) -> Arc<AppState> {
        build(tag, Some(mobile))
    }

    fn build(tag: &str, mobile: Option<Arc<MobileRuntime>>) -> Arc<AppState> {
        let conn = rusqlite::Connection::open_in_memory().expect("in-mem db");
        super::store::ensure_table(&conn).expect("mobile tables");
        let root =
            std::env::temp_dir().join(format!("cc-bridge-mobile-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("temp root");
        let config = BridgeConfig {
            audit_enabled: false,
            ..Default::default()
        };
        let app_state = match mobile {
            Some(mobile) => AppState::with_mobile_runtime(conn, config, root, mobile),
            None => AppState::new(conn, config, root),
        };
        Arc::new(app_state)
    }
}
