//! 手机连接的 IPC 命令层。
//!
//! 与中转那份（`relay_cmds`）一样按「谁受影响」划分：
//!
//! | 命令 | 影响 |
//! |---|---|
//! | `mobile_status` | 只读：一次拿齐开关、入口、二维码、设备 |
//! | `mobile_sessions_report` | 只写内存快照：电脑上开着哪些终端、各自在干什么（手机据此列会话） |
//! | `mobile_terminal_frames_report` | 只写内存帧缓存：终端当前一屏（手机据此看屏） |
//! | `mobile_terminal_history_report` | 只写内存历史缓存：`CSI 3J` 之前抢下的那几十屏（手机往上翻） |
//! | `mobile_approval_result` / `mobile_input_result` / `mobile_key_result` | 桌面端回话：按键 / 那句话 / 那个键写进终端了没有 |
//! | `mobile_enable` / `mobile_disable` | 总开关：**同时**改配置与监听 |
//! | `mobile_pair_code` | 出二维码（不动监听；关浮层再开地址不变） |
//! | `mobile_retry_tunnel` | 外网入口在等重试时立刻重新申请一次（30 秒内只生效一次） |
//! | `mobile_set_relay` | 保存或清除自建中转的连接码，并按新的重起外网入口 |
//! | `mobile_set_lan_enabled` | 局域网直连开关：改配置并按新值重起入口 |
//! | `mobile_set_default_permission` | 只改配置，影响之后配对的设备 |
//! | `mobile_device_revoke` / `mobile_device_set_permission` | 动设备记录，写审计 |
//! | `mobile_firewall_check` / `mobile_open_firewall` | 局域网端口的防火墙：查 / 放行 |
//!
//! 开关的失败语义与中转相同：配置写进去了、入口没起来，界面要能显示这个中间态
//! （快照里是 `enabled && !running` 加一条原因），而不是把开关弹回去。

use std::sync::Arc;

use tauri::State;

use crate::config::save_config_field;
use crate::mobile::frame::FrameReport;
use crate::mobile::history::HistoryReport;
use crate::mobile::pair::QrInfo;
use crate::mobile::runtime::MobileStatus;
use crate::mobile::sessions::SessionReport;
use crate::mobile::store;
use crate::state::AppState;

/// 写一个配置键并同步内存。锁的顺序固定为先 `db` 后 `config`，与其余命令一致。
async fn persist(
    state: &AppState,
    key: &str,
    value: &serde_json::Value,
    apply: impl FnOnce(&mut crate::config::BridgeConfig),
) -> Result<(), String> {
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    save_config_field(&db, key, value)?;
    apply(&mut config);
    Ok(())
}

#[tauri::command]
pub async fn mobile_status(state: State<'_, Arc<AppState>>) -> Result<MobileStatus, String> {
    Ok(state.mobile.snapshot(&state).await)
}

#[tauri::command]
pub fn mobile_runtime_demand(
    state: State<'_, Arc<AppState>>,
) -> crate::mobile::demand::DemandSnapshot {
    state.mobile.demand().snapshot()
}

/// 桌面前端把「开着哪些终端、各自在干什么」整份报上来（`hooks/useMobileBridgeSessions.ts`，
/// 内容变了才发）。仅在手机实际查看期间换内存快照：不落盘、不等数据库锁。
#[tauri::command]
pub fn mobile_sessions_report(state: State<'_, Arc<AppState>>, sessions: Vec<SessionReport>) {
    let demand = state.mobile.demand().snapshot();
    if !demand.enabled || !demand.sessions {
        return;
    }
    // 只记录计数与版本，不记录标签、目录或状态正文；这能定位「图标有动、手机却未知」
    // 是桌面是否带状态、Rust 是否接收到了，以及手机请求看到的是哪版快照。
    let with_cwd = sessions.iter().filter(|s| s.cwd.is_some()).count();
    let with_agent = sessions.iter().filter(|s| s.agent.is_some()).count();
    let working = sessions
        .iter()
        .filter(|s| s.agent.as_ref().is_some_and(|a| a.state == "working"))
        .count();
    let count = sessions.len();
    // 内容没变时 `replace` 返回 None 且不动快照：这时候再打一条 info 只是噪音，
    // 还会让人误以为收到了一份新快照（版本号根本没动）。
    if let Some(revision) = state.mobile.sessions().replace(sessions) {
        log::info!(
            "[mobile] 会话快照 r{revision}：{count} 个会话，{with_cwd} 个有工作目录，{with_agent} 个含程序状态（{working} 个处理中）"
        );
    }
}

/// 桌面前端把「终端当前一屏」推上来（`hooks/useMobileTerminalFrame.ts`，每 500 ms 采样，
/// 只推变了的那几行）。手机通过 `GET /api/terminal/{id}?since=` 来拉。
///
/// `active=false` 表示没有有效终端订阅。未订阅的目标与旧 SSH 身份不能写入缓存。
///
/// 参数里带 `State`，Tauri 要求 async 命令返回 `Result`，所以外面包一层——永远不返回 `Err`。
#[tauri::command]
pub async fn mobile_terminal_frames_report(
    state: State<'_, Arc<AppState>>,
    frames: Vec<FrameReport>,
    sessions: Option<Vec<FrameSession>>,
) -> Result<FrameAck, String> {
    Ok(report_terminal_frames(&state, frames, sessions))
}

fn report_terminal_frames(
    state: &Arc<AppState>,
    frames: Vec<FrameReport>,
    sessions: Option<Vec<FrameSession>>,
) -> FrameAck {
    let demand = state.mobile.demand().snapshot();
    let active = demand.enabled && !demand.terminal_ids.is_empty();
    let mut ack = FrameAck {
        active,
        resync: Vec::new(),
        history_resync: Vec::new(),
    };
    if !active {
        return ack;
    }
    let count = frames.len();
    let cache = state.mobile.frames();
    for frame in frames {
        if !demand.terminal_ids.contains(&frame.id) {
            continue;
        }
        let id = frame.id.clone();
        let ssh_id = frame.ssh_session_id.clone();
        let applied = ssh_id.as_deref().and_then(|ssh_id| {
            state
                .mobile
                .sessions()
                .with_identity(&id, ssh_id, || cache.apply_checked(frame))
        });
        if applied == Some(Some(true)) {
            // 每个标签只在第一次推帧时记一笔。手机看不到画面时，先看日志里有没有这一行：
            // 有 ⇒ 帧到了缓存，问题在 HTTP 那一侧；没有 ⇒ 桌面前端根本没采到（终端没挂载）。
            log::info!("[mobile] 收到一个新的终端画面（共 {count} 个标签）");
        } else if applied == Some(None) {
            ack.resync.push(id);
        }
    }
    for session in sessions.unwrap_or_default() {
        if !demand.terminal_ids.contains(&session.id) {
            continue;
        }
        state
            .mobile
            .sessions()
            .with_identity(&session.id, &session.ssh_session_id, || {
                if session.has_history && !state.mobile.history().touch(&session.id) {
                    ack.history_resync.push(session.id.clone());
                }
                if !cache.touch(&session.id) && !ack.resync.contains(&session.id) {
                    ack.resync.push(session.id.clone());
                }
            });
    }
    ack
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameSession {
    id: String,
    ssh_session_id: String,
    #[serde(default)]
    has_history: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameAck {
    active: bool,
    resync: Vec<String>,
    history_resync: Vec<String>,
}

/// 桌面前端把「擦除前的历史屏」推上来（`hooks/useMobileTerminalFrame.ts`，500 毫秒一跳；
/// 采集在 `lib/terminalScreenHistory.ts`）。手机通过 `GET /api/sessions/{id}/history?before=` 往上翻。
///
/// 一次可能带几屏新内容 + 一个「队尾最新版」：Claude Code 流式输出时同一屏会连续变化十几次，
/// 前端把那些中间态折叠成「替换队尾」，只有真的翻过去一屏才多一条。
///
/// 返回 `false` 表示没有终端查看需求；只接收已订阅目标的历史。
#[tauri::command]
pub async fn mobile_terminal_history_report(
    state: State<'_, Arc<AppState>>,
    screens: Vec<HistoryReport>,
) -> Result<bool, String> {
    let demand = state.mobile.demand().snapshot();
    if !demand.enabled || demand.terminal_ids.is_empty() {
        return Ok(false);
    }
    let history = state.mobile.history();
    let mut fresh = 0;
    for report in screens {
        if !demand.terminal_ids.contains(&report.id) {
            continue;
        }
        let id = report.id.clone();
        let ssh_id = report.ssh_session_id.clone();
        if ssh_id.as_deref().and_then(|ssh_id| {
            state
                .mobile
                .sessions()
                .with_identity(&id, ssh_id, || history.apply(report).first)
        }) == Some(true)
        {
            fresh += 1;
        }
    }
    // 逐屏记会把 app.log 刷穿（流式输出时每 500 毫秒就有一屏）。
    // 只在「某个标签刚开始记历史」时记一笔：手机翻不到历史时，先看日志里有没有这一行——
    // 有 ⇒ 屏到了缓存，问题在 HTTP 那一侧；没有 ⇒ 前端没抢到（终端没挂载、或根本没发 3J）。
    if fresh > 0 {
        log::info!(
            "[mobile] 开始记录终端历史：{} 个标签（共 {} 个在记）",
            fresh,
            history.count()
        );
    }
    Ok(true)
}

/// 桌面端把「按键写进去了没有」回给等着的手机请求（`hooks/useMobileApproval.ts`）。
/// 返回 `false` 只说明这条登记已经不在了（手机那头已经超时或撤销），不是错误——
/// 前端拿到 `false` 不必再补一次 `ssh_input`。
#[tauri::command]
pub fn mobile_approval_result(
    state: State<'_, Arc<AppState>>,
    request_id: String,
    ok: bool,
    message: Option<String>,
) -> bool {
    // 旧版的成功回话不能再产生成功结果；写入只能由 mobile_execute 完成。
    if ok {
        return false;
    }
    let delivered = state.mobile.approvals().refuse(
        &request_id,
        message.unwrap_or_else(|| "电脑端没能提交这次审批".to_string()),
    );
    if !delivered {
        log::info!("[mobile] 审批回话来晚了，登记已不在：{request_id}");
    }
    delivered
}

/// 桌面端把「那句话写进终端了没有」回给等着的手机请求（`hooks/useMobileInput.ts`）。
/// 语义与 `mobile_approval_result` 一样：`false` 只表示登记已经不在（手机超时了），不是错误。
#[tauri::command]
pub fn mobile_input_result(
    state: State<'_, Arc<AppState>>,
    request_id: String,
    ok: bool,
    message: Option<String>,
    action: Option<crate::mobile::input::InputAction>,
) -> bool {
    if ok {
        return false;
    }
    let waits = if action == Some(crate::mobile::input::InputAction::Insert) {
        state.mobile.inserts()
    } else {
        state.mobile.inputs()
    };
    let delivered = waits.refuse(
        &request_id,
        message.unwrap_or_else(|| "电脑端没能把这句发出去".to_string()),
    );
    if !delivered {
        log::info!("[mobile] 输入回话来晚了，登记已不在：{request_id}");
    }
    delivered
}

/// 桌面端把「那个键按下去了没有」回给等着的手机请求（`hooks/useMobileKeys.ts`）。
///
/// 与输入**同一套**登记-回话机制，但操作的是另一张表（`runtime::MobileRuntime::keys`）——
/// 键的限流额度是正文的好几倍，共用一张表会让连按两分钟之后正文再也进不来。
/// `false` 只表示登记已经不在（手机那头超时或已关闭页面），不是错误。
#[tauri::command]
pub fn mobile_key_result(
    state: State<'_, Arc<AppState>>,
    request_id: String,
    ok: bool,
    message: Option<String>,
) -> bool {
    if ok {
        return false;
    }
    let delivered = state.mobile.keys().refuse(
        &request_id,
        message.unwrap_or_else(|| "电脑端没能按下这个键".to_string()),
    );
    if !delivered {
        log::info!("[mobile] 按键回话来晚了，登记已不在：{request_id}");
    }
    delivered
}

/// 点按失败回话只允许拒绝；成功回执只能由 mobile_execute 在写入后产生。
#[tauri::command]
pub fn mobile_mouse_result(
    state: State<'_, Arc<AppState>>,
    request_id: String,
    ok: bool,
    message: Option<String>,
) -> bool {
    if ok {
        return false;
    }
    let delivered = state.mobile.mice().refuse(
        &request_id,
        message.unwrap_or_else(|| "电脑端没能完成这次点按".to_string()),
    );
    if !delivered {
        log::info!("[mobile] 点按回话来晚了，登记已不在：{request_id}");
    }
    delivered
}

#[tauri::command]
pub async fn mobile_enable(state: State<'_, Arc<AppState>>) -> Result<MobileStatus, String> {
    let lan_enabled = state.config.read().await.mobile_lan_enabled;
    persist(
        &state,
        "mobile_enabled",
        &serde_json::json!(true),
        |config| {
            config.mobile_enabled = true;
        },
    )
    .await?;
    if let Err(e) = state.mobile.start(&state, lan_enabled).await {
        log::warn!("[mobile] 开启后入口没有起来：{e}");
    }
    if lan_enabled {
        // 防火墙查询要走一次 PowerShell（约 1 秒），不挡开关本身。
        let st = state.inner().clone();
        tauri::async_runtime::spawn(async move {
            st.mobile.refresh_firewall(&st).await;
        });
    }
    log::info!("[mobile] 手机连接已开启（局域网直连：{lan_enabled}）");
    crate::mobile::notify_changed();
    Ok(state.mobile.snapshot(&state).await)
}

#[tauri::command]
pub async fn mobile_disable(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    persist(
        &state,
        "mobile_enabled",
        &serde_json::json!(false),
        |config| {
            config.mobile_enabled = false;
        },
    )
    .await?;
    state.mobile.stop().await;
    log::info!("[mobile] 手机连接已停止");
    crate::mobile::notify_changed();
    Ok(())
}

/// 给桌面端一张二维码。`force` 为真时无视手里那张还没过期的，直接换新的。
/// `lanUrl` 指定编码哪个局域网地址（多网卡时用）；不传或不在本机的地址列表里就用排第一的。
#[tauri::command]
pub async fn mobile_pair_code(
    state: State<'_, Arc<AppState>>,
    force: Option<bool>,
    lan_url: Option<String>,
) -> Result<QrInfo, String> {
    state
        .mobile
        .issue_code(&state, force.unwrap_or(false), lan_url.as_deref())
        .await
}

#[tauri::command]
pub async fn mobile_retry_tunnel(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.mobile.retry_tunnel()
}

/// `code` 为 `None` = 不再用自建中转，回到只用 Cloudflare 入口。
#[tauri::command]
pub async fn mobile_set_relay(
    state: State<'_, Arc<AppState>>,
    code: Option<String>,
) -> Result<MobileStatus, String> {
    crate::mobile::relay_link::save_code(&state.data_dir, code.as_deref())?;
    state.mobile.reload_relay(&state).await;
    crate::mobile::notify_changed();
    Ok(state.mobile.snapshot(&state).await)
}

#[tauri::command]
pub async fn mobile_set_lan_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<MobileStatus, String> {
    let was_running = state.mobile.is_running().await;
    let (mobile_enabled, changed) = {
        let config = state.config.read().await;
        (config.mobile_enabled, config.mobile_lan_enabled != enabled)
    };
    persist(
        &state,
        "mobile_lan_enabled",
        &serde_json::json!(enabled),
        move |config| config.mobile_lan_enabled = enabled,
    )
    .await?;
    if mobile_enabled && was_running && changed {
        if let Err(e) = state.mobile.start(&state, enabled).await {
            log::warn!("[mobile] 按新的直连设置重起入口失败：{e}");
        }
    }
    crate::mobile::notify_changed();
    Ok(state.mobile.snapshot(&state).await)
}

#[tauri::command]
pub async fn mobile_set_default_permission(
    state: State<'_, Arc<AppState>>,
    permission: String,
) -> Result<(), String> {
    if !store::permission_valid(&permission) {
        return Err("未知的设备权限".into());
    }
    let value = permission.clone();
    persist(
        &state,
        "mobile_default_permission",
        &serde_json::json!(permission),
        move |config| config.mobile_default_permission = value,
    )
    .await
}

/// 撤销一台设备：它的全部令牌立刻失效，正在用的手机下一次请求就会被告知已断开。
#[tauri::command]
pub async fn mobile_device_revoke(
    state: State<'_, Arc<AppState>>,
    device_id: String,
) -> Result<(), String> {
    let removed = {
        let conn = state.db.lock().await;
        store::revoke_device(&conn, &device_id).map_err(|e| {
            log::error!("[mobile] 撤销设备失败：{e}");
            "撤销失败，请稍后重试".to_string()
        })?
    };
    if removed {
        state.mobile.demand().revoke(&device_id);
        crate::mobile::http::audit(
            &state,
            "mobile_revoke",
            serde_json::json!({ "deviceId": device_id }),
            true,
            None,
            None,
        )
        .await;
        log::info!("[mobile] 已撤销设备 {device_id}");
    }
    crate::mobile::notify_changed();
    Ok(())
}

#[tauri::command]
pub async fn mobile_device_set_permission(
    state: State<'_, Arc<AppState>>,
    device_id: String,
    permission: String,
) -> Result<(), String> {
    if !store::permission_valid(&permission) {
        return Err("未知的设备权限".into());
    }
    let changed = {
        let conn = state.db.lock().await;
        store::set_permission(&conn, &device_id, &permission).map_err(|e| {
            log::error!("[mobile] 修改设备权限失败：{e}");
            "修改失败，请稍后重试".to_string()
        })?
    };
    if !changed {
        return Err("设备不存在或已被撤销".into());
    }
    crate::mobile::http::audit(
        &state,
        "mobile_device_permission",
        serde_json::json!({ "deviceId": device_id, "permission": permission }),
        true,
        None,
        None,
    )
    .await;
    crate::mobile::notify_changed();
    Ok(())
}

/// 重查局域网端口的防火墙状态（「重新检测」）。
#[tauri::command]
pub async fn mobile_firewall_check(
    state: State<'_, Arc<AppState>>,
) -> Result<MobileStatus, String> {
    state.mobile.refresh_firewall(&state).await;
    Ok(state.mobile.snapshot(&state).await)
}

/// 给局域网端口放行（仅 Windows；一次 UAC 授权内删旧规则并写入带正确 profile 的规则）。
///
/// 与 MCP 端口那条 `open_firewall_port` 分开：那条只认 MCP 的端口，不放宽它；
/// 这里也只认手机入口自己的端口。
#[tauri::command]
pub async fn mobile_open_firewall(state: State<'_, Arc<AppState>>) -> Result<MobileStatus, String> {
    #[cfg(windows)]
    {
        if !*state
            .firewall_available
            .lock()
            .unwrap_or_else(|err| err.into_inner())
        {
            return Err("这台电脑上无法操作防火墙规则，请按手动命令放行".into());
        }
        let port = state
            .mobile
            .lan_port()
            .await
            .ok_or_else(|| "局域网直连没有开启，不需要放行".to_string())?;
        let exe = std::env::current_exe()
            .map_err(|e| format!("无法定位自身路径：{e}"))?
            .to_string_lossy()
            .into_owned();
        // 要删的阻止规则 / 废规则按**这个端口**现查；状态缓存里那份是 MCP 端口的，不能混用。
        let script = tauri::async_runtime::spawn_blocking(move || {
            let diag = crate::firewall::query_full(port);
            crate::firewall_diag::build_repair_script(port, &exe, &diag.removable_rule_names())
        })
        .await
        .map_err(|e| format!("准备防火墙脚本任务异常：{e}"))?;
        // 提权过程可能长时间挂起（用户未处理 UAC 弹窗），放阻塞线程。
        let applied = tauri::async_runtime::spawn_blocking(move || {
            crate::firewall::elevate_cmd_script(&script)
        })
        .await
        .map_err(|e| format!("开放防火墙端口任务异常：{e}"))?;
        applied?;
        state.mobile.refresh_firewall(&state).await;
        Ok(state.mobile.snapshot(&state).await)
    }
    #[cfg(not(windows))]
    {
        // macOS 的防火墙按应用放行，没有按端口的规则可写。界面据此不提供这个动作。
        let _ = &state;
        Err("这个系统不需要按端口放行".into())
    }
}

/// 导入配置后的运行时同步：入口开着时按新设置重起（「允许同一网络直连」可能变了）。
/// 开关本身不受导入影响，见 `config_cmds::import_config_inner`。
pub(crate) async fn sync_after_import(state: &Arc<AppState>) {
    let (enabled, lan_enabled) = {
        let config = state.config.read().await;
        (config.mobile_enabled, config.mobile_lan_enabled)
    };
    if !enabled || !state.mobile.is_running().await {
        return;
    }
    if let Err(e) = state.mobile.start(state, lan_enabled).await {
        log::warn!("[mobile] 导入后重起入口失败：{e}");
    }
}

#[cfg(test)]
mod demand_tests {
    use super::*;

    fn frame(id: &str) -> FrameReport {
        serde_json::from_value(serde_json::json!({
            "id": id, "sshSessionId": format!("ssh-{id}"),
            "update": {"full": true, "cols": 2, "rows": 1, "lines": {"0": [[0,"ok",-1,-1,0]]},
                "changed": [0], "defaultFg": "#fff", "defaultBg": "#000",
                "cursor": {"x":0,"y":0,"visible":true}}
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn frame_reports_require_current_subscription_and_stop_rejects_queued_frames() {
        let state = crate::mobile::testing::state("frame-demand");
        let sessions: Vec<SessionReport> = serde_json::from_value(serde_json::json!([
            {"id":"t1","sshSessionId":"ssh-t1","connectionId":"c1","label":"one","server":"host","connected":true},
            {"id":"t2","sshSessionId":"ssh-t2","connectionId":"c1","label":"two","server":"host","connected":true}
        ])).unwrap();
        let _ = state.mobile.sessions().replace(sessions);
        assert!(!report_terminal_frames(&state, vec![frame("t1")], None).active);
        assert_eq!(state.mobile.frames().count(), 0);
        state.mobile.demand().set_enabled(true);
        assert!(!report_terminal_frames(&state, vec![frame("t1")], None).active);
        state
            .mobile
            .demand()
            .note_terminal("phone", "t1", state.mobile.demand().epoch());
        assert!(report_terminal_frames(&state, vec![frame("t1"), frame("t2")], None).active);
        assert_eq!(state.mobile.frames().count(), 1);
        state.mobile.stop().await;
        assert!(!report_terminal_frames(&state, vec![frame("t1")], None).active);
        assert_eq!(state.mobile.frames().count(), 0);
    }
}
