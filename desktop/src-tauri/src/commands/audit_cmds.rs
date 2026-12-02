//! 审计日志的 IPC 命令：分页读取、清空、立即清理、按临时天数清理。
//!
//! D19 方案 C 第 4 批。**为何叫 `audit_cmds`**：`crate::audit`（`src/audit.rs`）已存在。
//!
//! 注意这四个命令在原 `commands.rs` 里**并不相邻**——`cleanup_audit_before` 被备份域
//! 隔在了后面（原 1313 行），本次归并到一处。
//!
//! 本文件是**纯搬动**：函数体逐字节未改。

use std::sync::Arc;

use tauri::State;

use crate::audit;
use crate::state::AppState;

#[tauri::command(rename_all = "snake_case")]
pub async fn get_audit_log(
    state: State<'_, Arc<AppState>>,
    page: Option<u32>,
    page_size: Option<u32>,
    // 兼容旧前端：传 limit 等价于 (page=1, page_size=limit)
    limit: Option<u32>,
    filter: Option<audit::AuditFilter>,
) -> Result<audit::AuditPage, String> {
    // 策略 A：页码分页。page 默认 1；page_size 默认 50；兼容旧 limit 参数。clamp 到 1..=500。
    let page = page.unwrap_or(1).max(1) as usize;
    let page_size = match (page_size, limit) {
        (Some(ps), _) => ps as usize,
        (None, Some(l)) => l as usize,
        (None, None) => 50,
    }
    .clamp(1, 500);
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || match filter {
        Some(filter) => audit::read_filtered_page(&data_dir, page, page_size, &filter),
        None => audit::read_page(&data_dir, page, page_size),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 按一次缓存快照导出，避免前端逐页抓取时被新日志插入而漏行/重复。
#[tauri::command(rename_all = "snake_case")]
pub async fn get_audit_export(
    state: State<'_, Arc<AppState>>,
    filter: Option<audit::AuditFilter>,
) -> Result<Vec<audit::AuditEntry>, String> {
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        audit::read_filtered_page(&data_dir, 1, usize::MAX, &filter.unwrap_or_default())
            .map(|page| page.entries)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 订阅/取消订阅 `audit:appended` 事件流（日志页挂载且窗口可见时开，离开即关）。
///
/// 🔴 **为什么是「订阅制」而不是「一直发、前端自己防抖」**：`emit` 是「每个 WebView 执行
/// 一段 JS」，macOS 上跑在 WebContent 进程、Windows 上落在 UI 线程的消息泵里，都是单线程
/// 资源；多 agent 时审计每秒几十~几百条，而 Tauri 的 emit **不看有没有监听者**。
/// 关掉之后这条链在本进程内零成本（见 `audit::set_audit_stream` 的注释）。
///
/// 幂等：重复开/关都是覆盖语义，前端不必判断当前状态。
#[tauri::command(rename_all = "snake_case")]
pub async fn set_audit_stream(on: bool) {
    audit::set_audit_stream(on);
}

/// 连接页「最近活动」：尾部读取最近 n 条审计（默认 3）。
///
/// 🔴 **不能用 `get_audit_log` 代替**：`read_filtered_page` 会为了「总数/工具清单」持有
/// 整份解析快照，连接页是**默认停留页**，没必要为 3 条记录把整个缓存建起来。
/// 详见 `audit::read_recent_tail` 头注释（O(窗口) 而非 O(文件)）。
#[tauri::command(rename_all = "snake_case")]
pub async fn get_recent_activity(
    state: State<'_, Arc<AppState>>,
    n: Option<u32>,
) -> Result<Vec<audit::AuditEntry>, String> {
    audit::read_recent_tail(&state.data_dir, n.unwrap_or(3) as usize)
}

/// Token 用量估算报告（近 `days` 天按日聚合 + 按工具排行 Top 10，days 默认 7、clamp 1..=120，见 audit.rs）。
///
/// 复用 `AUDIT_CACHE`，与日志页共享解析缓存；首页用量卡 30s 轮询，稳态零解析。
/// 口径是**估算**（约 4 字节 ≈ 1 token），见 `audit::read_usage_report` 头注释。
#[tauri::command(rename_all = "snake_case")]
pub async fn get_token_usage(
    state: State<'_, Arc<AppState>>,
    days: Option<u32>,
) -> Result<audit::TokenUsageReport, String> {
    audit::read_usage_report(&state.data_dir, days.unwrap_or(7))
}

#[tauri::command]
pub async fn clear_audit_log(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    audit::clear_all(&state.data_dir)
}

/// 按当前保留天数**立即**清理一次，返回删掉的条数（供前端提示「已清理 N 条」）。
///
/// 为何需要它：之前手动只有「清空全部」（`clear_audit_log`，直接删整个文件），
/// 想「只删旧的、留最近几天」唯一办法是改保留天数然后重启应用——中间没任何反馈。
/// 这个命令把那个中间档补上了。
#[tauri::command]
pub async fn cleanup_audit_now(state: State<'_, Arc<AppState>>) -> Result<u64, String> {
    let retention = state.config.read().await.audit_retention_days;
    let removed = audit::cleanup_old_entries(&state.data_dir, retention)?;
    log::info!("手动清理审计日志：已删除 {removed} 条（保留 {retention} 天）");
    Ok(removed)
}

/// 审计：按**临时**天数清一次，不改配置里的保留天数。
/// 与备份侧「清理早于 N 天」操作心智一致。
#[tauri::command]
pub async fn cleanup_audit_before(
    state: State<'_, Arc<AppState>>,
    days: u32,
) -> Result<u64, String> {
    if days == 0 {
        return Err("天数需大于 0（想全删请用日志页的「清空全部」）".into());
    }
    let removed = audit::cleanup_old_entries(&state.data_dir, days)?;
    log::info!("按临时天数清理审计日志：早于 {days} 天的已删 {removed} 条");
    Ok(removed)
}
