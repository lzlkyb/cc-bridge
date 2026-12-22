//! 配置域的 IPC 命令：`save_config`、白名单配置组（新建/删除/重命名/切换）、
//! 令牌重生成，以及配置的导入/导出。
//!
//! D19 方案 C 第 4 批（最后一批）。
//!
//! **为何 config 与 config_io 合成一个文件**（而非规划里写的两个）：`commands.rs` 的
//! 两条单元测试一条测 `switch_root_profile`（config）、一条测 `import_config`（config_io），
//! 且共用同一个 `SEQ` 计数器与临时目录搭建。拆成两个文件就得把测试模块也劈开、
//! 复制那套 setup——收益不抵代价，所以按「测试的归属」把两者并在一处。
//!
//! ❗ 那条 `switch_root_profile_refreshes_cached_roots` 是**安全回归测试**：切换配置组后
//! 必须刷新 `canonicalized_roots`，漏刷不是显示问题而是安全缺陷（UI 显示已切到新组，
//! 而所有走 `state.cached_roots()` 的工具校验仍按旧组放行）。它必须跟着被测代码走，
//! 留在聚合文件里就断了守护。
//!
//! **为何叫 `config_cmds` 而不是 `config`**：`crate::config`（`src/config.rs`）已存在。
//! 与第 2/3 批的 `backup_cmds` / `firewall_cmds` 同一理由。
//!
//! 本文件是**纯搬动**：函数体逐字节未改，可用 `tools/fingerprint.py` 比对哈希验证。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::audit;
use crate::config::save_config_field;
use crate::security::auth;
use crate::security::path;
use crate::state::AppState;

/// 🔴 `deny_unknown_fields` **是契约守卫，不是风格**：本结构体此前没有它，前端
/// 写了一个这里不存在的键（`connectClient` / `sessionCwdEnabled`）时 serde 会**静默
/// 丢弃**，`save_config` 照样返回 `ok:true, changed:[]`——界面显示已切换、后端仍是旧值，
/// 属于最难查的一类 bug（2026-10-18 审查 B1/B2）。加上后同样的漂移会直接报错。
///
/// 新增前端 patch 键时必须同时在此加字段，否则保存会失败——这是刻意的：
/// 宁可保存报错，也不要「看起来保存成功」。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigPatch {
    #[serde(rename = "allowedRoots")]
    pub allowed_roots: Option<Vec<String>>,
    /// 白名单排除规则（.mcpignore 式）。入库前 normalize（去空白/丢空串/去重）。
    #[serde(rename = "excludePatterns")]
    pub exclude_patterns: Option<Vec<String>>,
    #[serde(rename = "allowedExtensions")]
    pub allowed_extensions: Option<Vec<String>>,
    #[serde(rename = "maxFileSizeBytes")]
    pub max_file_size_bytes: Option<u64>,
    #[serde(rename = "rateLimitMaxRequests")]
    pub rate_limit_max_requests: Option<u32>,
    #[serde(rename = "rateLimitWindowMs")]
    pub rate_limit_window_ms: Option<u64>,
    #[serde(rename = "backupDir")]
    pub backup_dir: Option<String>,
    #[serde(rename = "backupRetention")]
    pub backup_retention: Option<u32>,
    #[serde(rename = "auditRetentionDays")]
    pub audit_retention_days: Option<u32>,
    #[serde(rename = "journalEnabled")]
    pub journal_enabled: Option<bool>,
    /// 变更日志保留天数，最小 1（不提供永久保留，见 RFC）。
    #[serde(rename = "journalRetentionDays")]
    pub journal_retention_days: Option<u32>,
    /// 后台命令结束后保留时长（秒），可调。
    #[serde(rename = "commandCleanupSecs")]
    pub command_cleanup_secs: Option<u64>,
    pub host: Option<String>,
    pub port: Option<u16>,
    #[serde(rename = "whitelistEnabled")]
    pub whitelist_enabled: Option<bool>,
    #[serde(rename = "readonlyMode")]
    pub readonly_mode: Option<bool>,
    #[serde(rename = "backupEnabled")]
    pub backup_enabled: Option<bool>,
    #[serde(rename = "auditEnabled")]
    pub audit_enabled: Option<bool>,
    #[serde(rename = "rateLimitEnabled")]
    pub rate_limit_enabled: Option<bool>,
    #[serde(rename = "encodingDetectEnabled")]
    pub encoding_detect_enabled: Option<bool>,
    #[serde(rename = "shellEnabled")]
    pub shell_enabled: Option<bool>,
    /// 命令执行壳层：cmd 或 bash。前端「命令执行壳层」分段控件写入。
    #[serde(rename = "shellType")]
    pub shell_type: Option<String>,
    /// MCP 传输协议：http 或 sse。前端「MCP 传输协议」分段控件写入。
    pub transport: Option<String>,
    /// 用户接入时确认的作用域（user/project）。仅首次接入复制命令时由前端写入。
    #[serde(rename = "scope")]
    pub scope: Option<String>,
    /// 用户接入时确认的项目路径（项目级 scope 时用于 cd 前缀）。
    /// 跟随连接页选择，供托盘「复制 IP 替换命令」生成带 cd 的精确命令，与 IpChangedBanner 对齐。
    #[serde(rename = "projectPath")]
    pub project_path: Option<String>,
    /// 首次接入完成标记（只增不减）。仅接受 true：false 请求被静默忽略，
    /// 保证「升级上来的老用户」永不回退为新用户。由首次复制连接命令成功的前端写入。
    #[serde(rename = "hasOnboarded")]
    pub has_onboarded: Option<bool>,
    /// 命令白名单开关（Layer 2，④P0-1）。前端「安全」页写入。
    #[serde(rename = "commandAllowlistEnabled")]
    pub command_allowlist_enabled: Option<bool>,
    /// 命令白名单程序列表（Layer 2，④P0-1）。前端「安全」页写入。
    #[serde(rename = "commandAllowlist")]
    pub command_allowlist: Option<Vec<String>>,
    /// 后台命令完成通知开关。前端「功能开关」卡写入。
    #[serde(rename = "notifyCommandComplete")]
    pub notify_command_complete: Option<bool>,
    /// 任务完成通知开关（push_notification 工具总开关）。前端「功能开关」卡写入。
    #[serde(rename = "notifyTaskComplete")]
    pub notify_task_complete: Option<bool>,
    #[serde(rename = "browserEnabled")]
    pub browser_enabled: Option<bool>,
    /// `edge` / `chrome`，其它值拒绝。
    #[serde(rename = "browserKind")]
    pub browser_kind: Option<String>,
    #[serde(rename = "browserAllowedSites")]
    pub browser_allowed_sites: Option<Vec<String>>,
    #[serde(rename = "browserAllowAllSites")]
    pub browser_allow_all_sites: Option<bool>,
    #[serde(rename = "browserBlockedSites")]
    pub browser_blocked_sites: Option<Vec<String>>,
    #[serde(rename = "desktopEnabled")]
    pub desktop_enabled: Option<bool>,
    #[serde(rename = "desktopControl")]
    pub desktop_control: Option<bool>,
    #[serde(rename = "desktopBlockedApps")]
    pub desktop_blocked_apps: Option<Vec<String>>,
    /// SSH 终端总开关（仅布尔，无凭据，可走通用 patch）。
    #[serde(rename = "sshEnabled")]
    pub ssh_enabled: Option<bool>,
    /// 终端拖拽即选开关。前端「高级」卡写入。
    #[serde(rename = "sshDragSelectEnabled")]
    pub ssh_drag_select_enabled: Option<bool>,
    /// 终端选中即复制开关。前端「高级」卡写入。
    #[serde(rename = "sshCopyOnSelectEnabled")]
    pub ssh_copy_on_select_enabled: Option<bool>,
    /// P1：HTTPS 远程访问开关（自签证书）。前端「安全」页写入。
    #[serde(rename = "remoteTlsEnabled")]
    pub remote_tls_enabled: Option<bool>,
    /// P1：401 封禁开关。前端「安全」页写入。
    #[serde(rename = "remoteBanEnabled")]
    pub remote_ban_enabled: Option<bool>,
    /// P1：封禁阈值（连续 401 次数）。
    #[serde(rename = "remoteBanThreshold")]
    pub remote_ban_threshold: Option<u32>,
    /// P1：封禁窗口（分钟）。
    #[serde(rename = "remoteBanWindowMin")]
    pub remote_ban_window_min: Option<u32>,
    /// 多设备接入模式开关（opt-in，默认关）。连接页「多设备接入模式」卡写入。
    /// 关闭时后端行为与引入前逐字一致（兼容性契约）。
    #[serde(rename = "multiDeviceMode")]
    pub multi_device_mode: Option<bool>,
    /// 连接页选定的接入工具（claude-code / workbuddy / codex / generic）。
    /// 决定托盘「复制 IP 替换命令」与 IP 横幅的命令形态。缺了它 → 切到 Codex 后
    /// 托盘仍生成 `claude mcp add`（审查 B1）。
    #[serde(rename = "connectClient")]
    pub connect_client: Option<String>,
    /// 会话级 cwd 持久化开关（run_command 的 session_id handle）。
    /// 缺了它 → 设置页拨开关不落盘、弹回，「会话持久化」胶囊永远显示关（审查 B2）。
    #[serde(rename = "sessionCwdEnabled")]
    pub session_cwd_enabled: Option<bool>,
    /// CC 对话轮结束桌面通知开关。前端「完成提醒」卡写入。
    #[serde(rename = "ccNotifyTurnEnd")]
    pub cc_notify_turn_end: Option<bool>,
    /// CC 对话审批自动放行规则。前端「完成提醒」卡（对话子区）写入。
    #[serde(rename = "ccAutoApproveRules")]
    pub cc_auto_approve_rules: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct ConfigSaveResult {
    pub ok: bool,
    pub changed: Vec<String>,
    pub warnings: Vec<String>,
    #[serde(rename = "restartRequired")]
    pub restart_required: bool,
}

#[tauri::command]
pub async fn save_config(
    state: State<'_, Arc<AppState>>,
    patch: ConfigPatch,
) -> Result<ConfigSaveResult, String> {
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    let old_backup_dir = config.backup_dir.clone();
    let mut changed = Vec::new();
    let mut restart_required = false;

    macro_rules! apply_field {
        ($field:ident, $key:expr, $val:expr) => {
            if let Some(v) = $val {
                // 先持久化再改内存：若 save_config_field 失败（`?` 提前返回），内存不会领先于
                // DB。旧顺序先改内存后写盘，写盘失败时内存已变、DB 未变，产生不一致。
                save_config_field(&db, $key, &serde_json::to_value(&v).unwrap())?;
                config.$field = v.clone();
                changed.push($key.into());
            }
        };
    }

    // 根目录先去重再入库（见 `config::dedupe_roots`）。
    let roots_patch = patch.allowed_roots.clone().map(crate::config::dedupe_roots);
    apply_field!(allowed_roots, "allowed_roots", &roots_patch);
    // 排除规则：先 normalize 再入库，保证参与匹配的模式永远干净可用。
    let normalized_excludes = patch
        .exclude_patterns
        .as_ref()
        .map(|v| crate::config::normalize_patterns(v.clone()));
    apply_field!(exclude_patterns, "exclude_patterns", &normalized_excludes);
    apply_field!(
        allowed_extensions,
        "allowed_extensions",
        &patch.allowed_extensions
    );
    apply_field!(
        max_file_size_bytes,
        "max_file_size_bytes",
        &patch.max_file_size_bytes
    );
    apply_field!(
        rate_limit_max_requests,
        "rate_limit_max_requests",
        &patch.rate_limit_max_requests
    );
    apply_field!(
        rate_limit_window_ms,
        "rate_limit_window_ms",
        &patch.rate_limit_window_ms
    );
    apply_field!(backup_dir, "backup_dir", &patch.backup_dir);
    if config.backup_dir != old_backup_dir {
        crate::backup::invalidate_backup_stats(&state.data_dir.join(old_backup_dir));
        crate::backup::invalidate_backup_stats(&state.data_dir.join(&config.backup_dir));
    }
    apply_field!(
        backup_retention,
        "backup_retention",
        &patch.backup_retention
    );
    apply_field!(
        audit_retention_days,
        "audit_retention_days",
        &patch.audit_retention_days
    );
    apply_field!(
        command_cleanup_secs,
        "command_cleanup_secs",
        &patch.command_cleanup_secs
    );
    apply_field!(journal_enabled, "journal_enabled", &patch.journal_enabled);
    apply_field!(
        journal_retention_days,
        "journal_retention_days",
        &patch.journal_retention_days.map(|d| d.max(1))
    );
    apply_field!(
        whitelist_enabled,
        "whitelist_enabled",
        &patch.whitelist_enabled
    );
    apply_field!(readonly_mode, "readonly_mode", &patch.readonly_mode);
    apply_field!(backup_enabled, "backup_enabled", &patch.backup_enabled);
    apply_field!(audit_enabled, "audit_enabled", &patch.audit_enabled);
    apply_field!(
        rate_limit_enabled,
        "rate_limit_enabled",
        &patch.rate_limit_enabled
    );
    apply_field!(
        encoding_detect_enabled,
        "encoding_detect_enabled",
        &patch.encoding_detect_enabled
    );
    apply_field!(shell_enabled, "shell_enabled", &patch.shell_enabled);
    // 命令执行壳层：cmd（默认）/ bash。仅接受这两个值，其它值由 config.rs 解析时回退 cmd。
    apply_field!(shell_type, "shell_type", &patch.shell_type);
    apply_field!(transport, "transport", &patch.transport);
    // Layer 2 命令白名单（④P0-1）：开关 + 程序列表。仅当二者均被提供时更新。
    apply_field!(
        command_allowlist_enabled,
        "command_allowlist_enabled",
        &patch.command_allowlist_enabled
    );
    apply_field!(
        command_allowlist,
        "command_allowlist",
        &patch.command_allowlist
    );
    // 通知开关
    apply_field!(
        notify_command_complete,
        "notify_command_complete",
        &patch.notify_command_complete
    );
    apply_field!(
        notify_task_complete,
        "notify_task_complete",
        &patch.notify_task_complete
    );
    apply_field!(browser_enabled, "browser_enabled", &patch.browser_enabled);
    if let Some(kind) = &patch.browser_kind {
        if kind != "edge" && kind != "chrome" {
            return Err(format!("不支持的浏览器：{kind}"));
        }
    }
    apply_field!(browser_kind, "browser_kind", &patch.browser_kind);
    let allowed_patch = patch
        .browser_allowed_sites
        .as_deref()
        .map(normalize_sites)
        .transpose()?;
    apply_field!(
        browser_allowed_sites,
        "browser_allowed_sites",
        &allowed_patch
    );
    apply_field!(
        browser_allow_all_sites,
        "browser_allow_all_sites",
        &patch.browser_allow_all_sites
    );
    let blocked_patch = patch
        .browser_blocked_sites
        .as_deref()
        .map(normalize_sites)
        .transpose()?;
    apply_field!(
        browser_blocked_sites,
        "browser_blocked_sites",
        &blocked_patch
    );
    apply_field!(desktop_enabled, "desktop_enabled", &patch.desktop_enabled);
    apply_field!(desktop_control, "desktop_control", &patch.desktop_control);
    let apps_patch = patch.desktop_blocked_apps.as_deref().map(normalize_apps);
    apply_field!(desktop_blocked_apps, "desktop_blocked_apps", &apps_patch);
    // SSH 终端总开关（仅布尔，无凭据，安全可走通用 patch）。
    let ssh_was_enabled = config.ssh_enabled;
    apply_field!(ssh_enabled, "ssh_enabled", &patch.ssh_enabled);
    // 终端拖拽即选（纯布尔，无副作用，安全可走通用 patch）。
    apply_field!(
        ssh_drag_select_enabled,
        "ssh_drag_select_enabled",
        &patch.ssh_drag_select_enabled
    );
    // 终端选中即复制（纯布尔，无副作用，安全可走通用 patch）。
    apply_field!(
        ssh_copy_on_select_enabled,
        "ssh_copy_on_select_enabled",
        &patch.ssh_copy_on_select_enabled
    );
    // P1 远程访问四字段（纯布尔/数值，无凭据，安全可走通用 patch；生效经 restart_mcp_server）。
    apply_field!(
        remote_tls_enabled,
        "remote_tls_enabled",
        &patch.remote_tls_enabled
    );
    apply_field!(
        remote_ban_enabled,
        "remote_ban_enabled",
        &patch.remote_ban_enabled
    );
    apply_field!(
        remote_ban_threshold,
        "remote_ban_threshold",
        &patch.remote_ban_threshold
    );
    apply_field!(
        remote_ban_window_min,
        "remote_ban_window_min",
        &patch.remote_ban_window_min
    );
    // 多设备接入模式开关（纯布尔，无凭据，安全可走通用 patch；无重启副作用）。
    apply_field!(
        multi_device_mode,
        "multi_device_mode",
        &patch.multi_device_mode
    );
    // 会话级 cwd 持久化。默认关；开启等同于让客户端用 session_id 沿用工作目录
    // （每次使用前仍重校验白名单，规则 7 不削弱）。
    apply_field!(
        session_cwd_enabled,
        "session_cwd_enabled",
        &patch.session_cwd_enabled
    );
    // CC 对话：轮结束通知 + 审批自动放行规则。都是纯配置，无重启副作用。
    apply_field!(
        cc_notify_turn_end,
        "cc_notify_turn_end",
        &patch.cc_notify_turn_end
    );
    apply_field!(
        cc_auto_approve_rules,
        "cc_auto_approve_rules",
        &patch.cc_auto_approve_rules
    );
    // 接入工具（connect_client 在 config 中是 Option<String>，与 apply_field! 宏的
    // "T vs Option<T>" 假设不符，故单独处理——同 scope / project_path）。
    // 合法值由 config.rs 侧解析兜底：未知值按 claude-code 处理。
    if let Some(ref c) = patch.connect_client {
        save_config_field(&db, "connect_client", &serde_json::to_value(c).unwrap())?;
        config.connect_client = Some(c.clone());
        changed.push("connect_client".into());
    }
    // 🔴 这个开关必须是**断路器**：由开变关时立刻杀掉全部活会话。
    // 否则关掉后已经开着的终端照样能输入、能操作远程主机，开关就只是
    // 「能不能新建」而不是安全边界。此处仍持有 config 写锁，而该方法只碰
    // ssh_sessions（DashMap），不会回头拿 config 锁，无死锁。
    if ssh_was_enabled && !config.ssh_enabled {
        state.kill_all_ssh_sessions();
        // 不推屏的 SFTP helper 会话和端口转发也是活的 SSH 连接，断路器必须一并切掉。
        state.kill_all_ssh_helpers();
        state.kill_all_ssh_russh();
        state.kill_all_ssh_tunnels();
    }
    // 首次接入复制命令时由前端写入，记录 cc-bridge 被注册到远程的作用域，
    // 供后续 IP 变化 / Token 重生成生成精确 sed 命令（方案 A）。
    // scope 在 config 中也是 Option<String>，与 apply_field! 宏的 "T vs Option<T>" 假设不符，故单独处理。
    if let Some(ref s) = patch.scope {
        save_config_field(&db, "scope", &serde_json::to_value(s).unwrap())?;
        config.scope = Some(s.clone());
        changed.push("scope".into());
    }
    // project_path 同 scope 为 Option<String>，apply_field! 宏假设不符，单独处理。
    if let Some(ref p) = patch.project_path {
        save_config_field(&db, "project_path", &serde_json::to_value(p).unwrap())?;
        config.project_path = Some(p.clone());
        changed.push("project_path".into());
    }
    // 首次接入完成标记：只增不减——仅接受 true 且当前为 false 时才落库。
    // 已是 true 时跳过（不再产生 changed 噪声）；false 请求一律忽略。
    if patch.has_onboarded == Some(true) && !config.has_onboarded {
        save_config_field(&db, "has_onboarded", &serde_json::to_value(true).unwrap())?;
        config.has_onboarded = true;
        changed.push("has_onboarded".into());
    }

    if let Some(ref raw) = patch.host {
        // 设置页重新开放了监听地址（2026-11-09），入口多了就必须校验：非 IP 会让服务重启后绑不上。
        let h = &crate::network::validate_listen_host(raw)?;
        if *h != config.host {
            save_config_field(&db, "host", &serde_json::to_value(h).unwrap())?;
            config.host = h.clone();
            changed.push("host".into());
            restart_required = true;
        }
    }
    if let Some(p) = patch.port {
        if p != config.port {
            save_config_field(&db, "port", &serde_json::to_value(p).unwrap())?;
            config.port = p;
            changed.push("port".into());
            restart_required = true;
        }
    }

    // 反向同步：在当前组里增删目录时，把生效集合写回该组的存档。
    // 不同步的后果：“切走再切回来”会用旧存档覆盖掉刚改的目录，看起来就像改动丢了。
    // 注意方向：`allowed_roots` 仍是唯一事实源，这里只是让存档跟上它。
    if patch.allowed_roots.is_some() {
        let active = config.active_profile.clone();
        let roots = config.allowed_roots.clone();
        if let Some(p) = config.root_profiles.iter_mut().find(|p| p.name == active) {
            p.roots = roots;
        }
        save_config_field(
            &db,
            "root_profiles",
            &serde_json::to_value(&config.root_profiles).unwrap(),
        )?;
    }

    // 排除规则与 roots 同款反向同步：生效集合是唯一事实源，存档跟上它。
    // 不同步的后果：切走再切回来，旧存档会把刚改的排除规则覆盖掉。
    if patch.exclude_patterns.is_some() {
        let active = config.active_profile.clone();
        let excludes = config.exclude_patterns.clone();
        if let Some(p) = config.root_profiles.iter_mut().find(|p| p.name == active) {
            p.exclude_patterns = excludes;
        }
        save_config_field(
            &db,
            "root_profiles",
            &serde_json::to_value(&config.root_profiles).unwrap(),
        )?;
    }

    // 保留天数一变就后台跑一次清理，不再等下次启动。
    // 原行为：`save_config` 只存值，而清理只在启动时跑——用户把 30 天改成 7 天后
    // 什么都不会发生，很容易误以为改完就生效了。
    // 放后台：大 audit.log 的重写可能耗时，不能卡住保存配置这个交互
    // （与启动那次同理，E-P2-4 当时就是为此改成后台的）。
    if patch.audit_retention_days.is_some() {
        let dir = state.data_dir.clone();
        let retention = config.audit_retention_days;
        tauri::async_runtime::spawn(async move {
            match audit::cleanup_old_entries(&dir, retention) {
                Ok(0) => {}
                Ok(n) => log::info!("保留天数改为 {retention} 天，已删除 {n} 条过期审计记录"),
                Err(e) => log::warn!("保留天数变更后清理审计日志失败：{e}"),
            }
        });
    }

    // 白名单根目录缓存随配置刷新（性能优化）：先释放 config 写锁，避免下面读锁死等。
    drop(config);
    state.refresh_canonicalized_roots(&state.config.read().await.allowed_roots);

    Ok(ConfigSaveResult {
        ok: true,
        changed,
        warnings: vec![],
        restart_required,
    })
}

// ===== 白名单配置组（按项目切换）=====
//
// 安全要点：以下命令**只**经 Tauri invoke 暴露给本机面板，不注册为 MCP 工具——
// 远程 AI 不能自行更换自己的可访问范围。这是选「人工切换配置组」而非
// 「按远程项目自动切」的核心理由。
//
// 另一个要点：切换组 = 把该组 roots 写进 `allowed_roots`，然后跑与 `save_config`
// 完全相同的收尾（持久化 → 刷新 canonicalize 缓存）。不新增任何安全关键路径。

/// 网站名单统一成主机名。认不出的要报错：默默存下会让用户以为已经禁了。
fn normalize_sites(list: &[String]) -> Result<Vec<String>, String> {
    let hosts = normalize_list(list)
        .iter()
        .map(|s| crate::mcp::browser::site::host_of(s).ok_or(format!("「{s}」不是网址或域名")))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(normalize_list(&hosts))
}

/// 应用名单按程序文件名匹配，用户常漏写 .exe。
fn normalize_apps(list: &[String]) -> Vec<String> {
    let names: Vec<String> = normalize_list(list)
        .into_iter()
        .map(|s| {
            if cfg!(windows) && !s.ends_with(".exe") {
                s + ".exe"
            } else {
                s
            }
        })
        .collect();
    normalize_list(&names)
}

/// 网站名单、应用名单统一成小写、去空行、去重：名单都不区分大小写匹配。
fn normalize_list(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in list
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
    {
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

/// 组名校验：去首尾空白 → 非空 → 长度上限 → 不重名。
/// `allow_same` 传重命名时的原名（允许改成自己，否则“只改大小写”之类会被误判重名）。
/// 重名直接拒绝而不自动加后缀：两个看起来一样的组比报错更害人。
fn validate_profile_name(
    name: &str,
    existing: &[crate::config::RootProfile],
    allow_same: Option<&str>,
) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() {
        return Err("组名不能为空".into());
    }
    if n.chars().count() > 40 {
        return Err("组名过长（最多 40 字）".into());
    }
    if existing
        .iter()
        .any(|p| p.name == n && Some(p.name.as_str()) != allow_same)
    {
        return Err(format!("已存在同名配置组「{n}」"));
    }
    Ok(n.to_string())
}

/// 新建配置组。`copy_current=true` 时用当前生效集合作为初内容，否则建空组。
/// `switch=true` 则建完立即切过去。
#[tauri::command]
pub async fn create_root_profile(
    state: State<'_, Arc<AppState>>,
    name: String,
    copy_current: bool,
    switch: bool,
) -> Result<(), String> {
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    let clean = validate_profile_name(&name, &config.root_profiles, None)?;
    let (roots, excludes) = if copy_current {
        (
            config.allowed_roots.clone(),
            config.exclude_patterns.clone(),
        )
    } else {
        (vec![], vec![])
    };
    config.root_profiles.push(crate::config::RootProfile {
        name: clean.clone(),
        roots: roots.clone(),
        exclude_patterns: excludes.clone(),
    });
    save_config_field(
        &db,
        "root_profiles",
        &serde_json::to_value(&config.root_profiles).unwrap(),
    )?;
    if switch {
        apply_profile_switch(&db, &mut config, &clean, roots, excludes)?;
    }
    drop(config);
    state.refresh_canonicalized_roots(&state.config.read().await.allowed_roots);
    Ok(())
}

/// 删除配置组。**只删这份目录清单，不碰目录里的任何文件。**
/// 两条护栏：不能删当前组（否则生效集合无归属），也不能删到一个不剩。
#[tauri::command]
pub async fn delete_root_profile(
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<(), String> {
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    if config.active_profile == name {
        return Err("不能删除当前使用中的配置组，请先切到其它组".into());
    }
    if config.root_profiles.len() <= 1 {
        return Err("至少需保留一个配置组".into());
    }
    let before = config.root_profiles.len();
    config.root_profiles.retain(|p| p.name != name);
    if config.root_profiles.len() == before {
        return Err(format!("配置组「{name}」不存在"));
    }
    save_config_field(
        &db,
        "root_profiles",
        &serde_json::to_value(&config.root_profiles).unwrap(),
    )?;
    Ok(())
}

/// 重命名配置组。改的是当前组时，`active_profile` 指针要跟着改，
/// 否则下次 `normalize_profiles` 会因为“指针指向不存在的组”而默默回落到第一个组。
#[tauri::command]
pub async fn rename_root_profile(
    state: State<'_, Arc<AppState>>,
    old_name: String,
    new_name: String,
) -> Result<(), String> {
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    let clean = validate_profile_name(&new_name, &config.root_profiles, Some(&old_name))?;
    match config.root_profiles.iter_mut().find(|p| p.name == old_name) {
        Some(p) => p.name = clean.clone(),
        None => return Err(format!("配置组「{old_name}」不存在")),
    }
    save_config_field(
        &db,
        "root_profiles",
        &serde_json::to_value(&config.root_profiles).unwrap(),
    )?;
    if config.active_profile == old_name {
        config.active_profile = clean;
        save_config_field(
            &db,
            "active_profile",
            &serde_json::to_value(&config.active_profile).unwrap(),
        )?;
    }
    Ok(())
}

/// 切换到指定配置组：把该组 roots 写进生效集合，并刷新白名单缓存 + 记审计。
///
/// 已在跑的后台命令不会被杀，但它后续经 cc-bridge 的文件操作按**新**白名单校验。
#[tauri::command]
pub async fn switch_root_profile(
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<(), String> {
    switch_root_profile_inner(&state, &name).await
}

/// 纯逻辑入口（与 `import_config_inner` 同一套路）：不依赖 Tauri `State`，
/// 便于单元测试直达——「切换后必须刷新白名单缓存」这条安全不变量得能被测出来。
pub(crate) async fn switch_root_profile_inner(
    state: &Arc<AppState>,
    name: &str,
) -> Result<(), String> {
    let name = name.to_string();
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    let from = config.active_profile.clone();
    let (roots, excludes) = config
        .root_profiles
        .iter()
        .find(|p| p.name == name)
        .ok_or_else(|| format!("配置组「{name}」不存在"))
        .map(|p| (p.roots.clone(), p.exclude_patterns.clone()))?;
    let count = roots.len();
    apply_profile_switch(&db, &mut config, &name, roots, excludes)?;
    drop(config);
    drop(db);

    // 刷新 canonicalize 缓存——漏了这一步就是安全缺陷：UI 显示已切换，
    // 而路径校验还在用旧根目录（import_config 历史上正是漏在这里，有回归测试）。
    state.refresh_canonicalized_roots(&state.config.read().await.allowed_roots);

    let entry = audit::new_entry(
        "switch_root_profile",
        &serde_json::json!({ "from": from, "to": name, "rootCount": count }).to_string(),
        true,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    );
    let _ = audit::write_audit_log(&state.data_dir, &entry);
    Ok(())
}

/// 切换的共用写入：先落盘再改内存（与 save_config 的 apply_field! 同一约定，
/// 避免写盘失败时内存领先于 DB）。roots 与排除规则**一起**换入生效集合——
/// 两者同属一个配置组的语义整体，只换一半会让「切回来」出现混合状态。
/// 不在此刷缓存：谁持有锁谁负责，由调用方释锁后统一刷。
fn apply_profile_switch(
    db: &rusqlite::Connection,
    config: &mut crate::config::BridgeConfig,
    name: &str,
    roots: Vec<String>,
    excludes: Vec<String>,
) -> Result<(), String> {
    let roots = crate::config::dedupe_roots(roots);
    save_config_field(db, "allowed_roots", &serde_json::to_value(&roots).unwrap())?;
    save_config_field(
        db,
        "exclude_patterns",
        &serde_json::to_value(&excludes).unwrap(),
    )?;
    save_config_field(db, "active_profile", &serde_json::to_value(name).unwrap())?;
    config.allowed_roots = roots;
    config.exclude_patterns = excludes;
    config.active_profile = name.to_string();
    Ok(())
}

#[tauri::command]
pub async fn regenerate_token(
    state: State<'_, Arc<AppState>>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let new_token = auth::generate_token();
    let db = state.db.lock().await;
    let mut config = state.config.write().await;
    let mut next = config.stable_connect.clone();
    // Older direct setups have no copy receipt yet; capture their original location before rotating.
    if config.has_onboarded
        && next.direct.is_none()
        && !crate::connection_access::uses_tunnel(&config)
    {
        next.direct = Some(crate::connection_access::direct_access(
            &config,
            &state.cached_lan_ips(),
        ));
    }
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    save_config_field(
        &tx,
        "stable_connect",
        &serde_json::to_value(&next).map_err(|e| e.to_string())?,
    )?;
    save_config_field(
        &tx,
        "token",
        &serde_json::to_value(&new_token).map_err(|e| e.to_string())?,
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    config.stable_connect = next;
    config.token = new_token.clone();
    drop(config);
    drop(db);
    use tauri::Emitter;
    let _ = app.emit("stable_connect_changed", ());
    Ok(new_token)
}

// ===== 配置导入/导出（C8）=====

#[tauri::command]
pub async fn export_config(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let config = state.config.read().await;
    export_config_json(&config)
}

/// 把配置导出到用户在「另存为」对话框里选的路径，返回实际写入的绝对路径。
///
/// 🔴 为什么不再用前端 `<a download>`：WebView2 会把文件**静默**存进系统「下载」目录，
/// 界面只弹一句「已导出」——用户找不到文件（2026-11-09 用户反馈）。
///
/// 内容由后端自己生成（与 `export_config` 同一份脱敏逻辑），前端只给路径：
/// 不提供「写任意内容到任意路径」的通用命令；再限定 `.json` 后缀，缩小误用面。
#[tauri::command]
pub async fn export_config_to_file(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<String, String> {
    let json = {
        let config = state.config.read().await;
        export_config_json(&config)?
    };
    let target = check_export_path(&path, &["json"])?;
    tokio::fs::write(&target, json.as_bytes())
        .await
        .map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
    Ok(target.display().to_string())
}

/// 导出审计日志 / 诊断报告 / token 用量 / 终端会话：内容由前端拼好（CSV / JSON / Markdown / 纯文本日志），路径来自「另存为」。
/// 返回实际写入的绝对路径，前端据此告诉用户文件在哪。
///
/// 与 `export_config_to_file` 同一个问题：原来的 `<a download>` 静默存进「下载」、不给路径。
/// 🔴 这个命令能写前端给的任意文本，所以后缀写死几种纯文本格式，不允许 .exe/.bat/.ps1 之类。
/// 增减后缀要同步前端 `lib/exportFile.ts` 的 `ExportExt`。
/// 只经 Tauri 暴露给本机面板，绝不注册为 MCP 工具。
#[tauri::command]
pub async fn save_export_text(path: String, content: String) -> Result<String, String> {
    let target = check_export_path(&path, &["csv", "json", "md", "log"])?;
    tokio::fs::write(&target, content.as_bytes())
        .await
        .map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
    Ok(target.display().to_string())
}

/// 导出路径校验：必须是绝对路径、后缀必须在 `exts` 里（忽略大小写）。抽成纯函数便于单测。
pub(crate) fn check_export_path(raw: &str, exts: &[&str]) -> Result<std::path::PathBuf, String> {
    let p = std::path::PathBuf::from(raw.trim());
    // 相对路径会落到进程 cwd（安装目录），用户更找不到。
    if !p.is_absolute() {
        return Err(format!("导出路径必须是绝对路径：{raw}"));
    }
    let ok = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| exts.iter().any(|x| e.eq_ignore_ascii_case(x)));
    if !ok {
        let list = exts
            .iter()
            .map(|e| format!(".{e}"))
            .collect::<Vec<_>>()
            .join(" / ");
        return Err(format!("只能导出为 {list} 文件：{}", p.display()));
    }
    Ok(p)
}

/// `export_config` 的纯逻辑入口。抽出来是为了让脱敏不变量能被直接单测（同
/// `import_config_inner`）——它守的是密钥不外泄，不能只靠人看。
pub(crate) fn export_config_json(config: &crate::config::BridgeConfig) -> Result<String, String> {
    // M1 修复：不导出 Bearer token（唯一远程访问凭证）。克隆后脱敏再序列化，
    // 避免导出的配置文件被备份/转发/入库时泄露凭证。导入端 token 为空时会保留现有或重新生成。
    let mut export = config.clone();
    export.token = String::new();
    export.relay_token.clear();
    for provider in &mut export.relay.providers {
        provider.api_key.clear();
    }
    // 🔴 SSH 凭据密文**必须一并抹掉**（审查 B5）。`ssh_connections` 里的
    // `encrypted_password` / `encrypted_passphrase` 是 aes-gcm 密文，密钥在本机
    // `ssh_key.bin`——密文外发等于把凭据交出去（同一台机器上导入即可还原明文）。
    // 这与 token、外挂 `env` 里的 API key 是同一类不变量：**导出文件不得含任何机密**。
    // 记忆标记：抹掉后仍保留 host/user 等非机密字段，导入端照常恢复连接列表，
    // 只是密码/密码短语需要重新输入（remember 标记同步置 false，避免出现「记住密码=True
    // 但密文为空」的半残状态）。
    for conn in export.ssh_connections.iter_mut() {
        conn.encrypted_password.clear();
        conn.remember_password = false;
        conn.encrypted_passphrase.clear();
        conn.remember_passphrase = false;
    }
    // 🔴 外挂 MCP 桥的配置**不导出**，两个理由，任一个单独成立：
    //
    // 1. `env` 里是真的 API key（本机 `paper_search_mcp` 就带一个）。不摸掉的话，
    //    点一下「导出配置」就把密钥明文写进了一个会被备份 / 转发的文件——
    //    跟 token 同一类风险（S7）。
    // 2. 它写的是“要启动哪个可执行文件”。一份能四处传的配置文件不应该携带执行通道（S1）。
    //
    // 不担心导出/导入往返会丢东西：`import_config_inner` 同样**忽略**这两个字段，
    // 两边是一致的。
    export.external_mcp_enabled = false;
    export.external_mcp_servers = vec![];
    serde_json::to_string_pretty(&export).map_err(|e| format!("序列化配置失败：{e}"))
}

/// 导入后需要拆掉 SFTP helper 的连接 id（审查 B6）。
///
/// 判定两条：**被删掉**，或**关键连接字段变了**（id 保持不变但连接的已经是另一台机器）。
/// 只看 id 会漏后者：用户编辑同一台机器的 host 时 id 不变，helper 仍在旧主机上待命，
/// 之后文件面板的删除/写入会打在旧机器上。
/// 纯函数：便于直接单测（不依赖 AppState / 真 SSH 会话）。
pub(crate) fn stale_ssh_helper_ids(
    old: &[crate::config::SshConnection],
    new: &[crate::config::SshConnection],
) -> Vec<String> {
    old.iter()
        .filter(|o| match new.iter().find(|n| n.id == o.id) {
            None => true,
            Some(n) => {
                n.host != o.host
                    || n.port != o.port
                    || n.username != o.username
                    || n.key_path != o.key_path
                    || n.auth_type != o.auth_type
                    || n.proxy_jump_id != o.proxy_jump_id
            }
        })
        .map(|o| o.id.clone())
        .collect()
}

/// `import_config` 的纯逻辑入口：解析 → 白名单兜底校验 → 落库 → 写 config → 刷新白名单缓存。
///
/// 抽出来是为了让回归测试能直达「写 config 后必须刷新缓存」这一不变量，而不触发
/// Tauri `State` 包装与 `restart_server` 的端口副作用（见文件末尾 `import_config_refreshes_cached_roots`）。
pub(crate) async fn import_config_inner(
    state: &Arc<AppState>,
    json: &str,
) -> Result<ConfigSaveResult, String> {
    let mut incoming: crate::config::BridgeConfig =
        serde_json::from_str(json).map_err(|e| format!("配置解析失败：{e}"))?;
    // M1 配套：导出已脱敏 token（空）。导入时 token 为空则保留现有、现有也空则生成新，
    // 避免把鉴权凭证清空（空 token 会导致鉴权被绕过）。
    if incoming.token.trim().is_empty() {
        let cur = state.config.read().await.token.clone();
        incoming.token = if cur.trim().is_empty() {
            crate::security::auth::generate_token()
        } else {
            cur
        };
    }

    // 🔴 导入**不改变本机身份**（审查 P2）：`device_id` 是「这一份安装」的标识，
    // 多设备场景下它决定 `cc-bridge-<id>` 条目名。导入一份别的机器的配置会把它一起带进来，
    // 于是两台机器同尾号，互相覆盖对方的条目（而且都以为自己还是原来那台）。
    // 本机已有 id 就保留本机的；为空（新装尚未生成）时才接受导入值。
    {
        let cur = state.config.read().await.device_id.clone();
        if !cur.trim().is_empty() {
            incoming.device_id = cur;
        }
    }

    // 监听地址同样要过校验（`save_config` 那条已加，见 `network::validate_listen_host`）：
    // 导入文件可以是手改的，而 `localhost` 这种主机名会让「是否监听全部网卡」的判断
    // 按字面量 `0.0.0.0` 比较全部走偏，服务也可能绑不上。
    // 非法时**保留本机当前值**并给一条 warning，不整次导入失败——用户导入主要是为了
    // 恢复白名单与连接列表，为一个地址把整份配置拒掉得不偿失。
    let mut host_warning = None;
    {
        let cur = state.config.read().await.host.clone();
        match crate::network::validate_listen_host(&incoming.host) {
            Ok(h) => incoming.host = h,
            Err(e) => {
                incoming.host = cur.clone();
                host_warning = Some(format!("导入的监听地址不可用（{e}），已保留当前值 {cur}"));
            }
        }
    }

    // 白名单兜底校验（复用 security::path 白名单逻辑，不可绕过）。
    // incoming 尚未写入 state，用其自身 roots 预 canonicalize 的本地缓存集合校验。
    incoming.allowed_roots =
        crate::config::dedupe_roots(std::mem::take(&mut incoming.allowed_roots));
    let incoming_roots = crate::security::path::canonicalize_roots(&incoming.allowed_roots);
    for root in &incoming.allowed_roots {
        if let Err(e) =
            path::resolve_safe_path_cached(root, &incoming_roots, &[], incoming.whitelist_enabled)
        {
            return Err(format!("白名单目录校验失败「{}」：{}", root, e));
        }
    }

    // 🔴 外挂 MCP 桥的配置**不受导入影响**，原样保留本机现有值。
    //
    // 不这么做的后果：导入一份 `external_mcp_enabled: true` + 某条 `enabled: true`
    // 且 command 指向任意程序的 JSON，就能直接给远程开出一条执行通道——
    // 不过 `mcp_bridge_cmds::validate`（名字 / stdio / S8 自我引用）、不弹风险确认、
    // 不写审计，而那八个专用命令存在的全部理由就是拦这个（S1）。
    // 顺带也避开了第二个坑：导入改掉 command 后，旧子进程仍在连接池里。
    //
    // 导出端（`export_config`）同样不写这两个字段，两边对得上。
    {
        let cur = state.config.read().await;
        incoming.external_mcp_enabled = cur.external_mcp_enabled;
        incoming.external_mcp_servers = cur.external_mcp_servers.clone();
    }

    // 🔴 手机连接的开关同样**不受导入影响**。它是「这台电脑现在开没开一个手机能连的
    // 入口」，不是偏好：导入一份 `mobile_enabled: true` 就凭空对局域网（接入隧道后是
    // 对公网）开一个入口，而用户以为自己只是恢复了白名单和连接列表。
    // 偏好项（局域网直连、新设备默认权限）照常随配置走；权限值不合法时保留本机现值。
    {
        let cur = state.config.read().await;
        incoming.mobile_enabled = cur.mobile_enabled;
        if !crate::mobile::store::permission_valid(&incoming.mobile_default_permission) {
            incoming.mobile_default_permission = cur.mobile_default_permission.clone();
        }
    }

    // 🔴 导入前快照旧配置，用于下面「拆 helper / 断路器」的差集判定（审查 B6）。
    // 不拆的后果很实在：导入一份改过 host 的配置后，常驻 SFTP helper 仍连着**旧主机**，
    // 文件面板的删除操作打在旧机器上；导入一份 `ssh_enabled: false` 也不会触发断路器
    // （save_config 那条有专门逻辑，导入路径漏了）。
    let new_ssh_enabled = incoming.ssh_enabled;
    let new_backup_dir = incoming.backup_dir.clone();
    let (stale_ids, old_ssh_enabled, old_backup_dir) = {
        let db = state.db.lock().await;
        let mut cur = state.config.write().await;
        restore_relay_credentials(&mut incoming, &cur);
        crate::config::save_full_config(&db, &incoming)?;
        let stale_ids = stale_ssh_helper_ids(&cur.ssh_connections, &incoming.ssh_connections);
        let old_ssh_enabled = cur.ssh_enabled;
        let old_backup_dir = cur.backup_dir.clone();
        *cur = incoming;
        (stale_ids, old_ssh_enabled, old_backup_dir)
    };
    crate::backup::invalidate_backup_stats(&state.data_dir.join(old_backup_dir));
    crate::backup::invalidate_backup_stats(&state.data_dir.join(new_backup_dir));

    // 先拆受影响的 helper，再按总开关决定要不要整体断路。
    for id in &stale_ids {
        state.drop_ssh_helper(id);
        // D 方案：russh 长连接同理。凭据可能已经变了，旧连接必须丢掉重建。
        crate::commands::drop_russh_session(state, id);
        let relay_id = super::relay_tunnel_cmds::runtime_id(id);
        if state.halt_ssh_tunnel(&relay_id).is_some() {
            state.emit_tunnels_stopped(&[relay_id]);
        }
    }
    if !new_ssh_enabled && old_ssh_enabled {
        state.kill_all_ssh_sessions();
        state.kill_all_ssh_helpers();
        state.kill_all_ssh_russh();
        state.kill_all_ssh_tunnels();
    }

    // 白名单根缓存随导入刷新（性能优化）：与 save_config 一致，写完 config 后用最新 roots 重算，
    // 否则缓存仍指向旧 roots，导致后续工具校验误放行/误拒绝。
    state.refresh_canonicalized_roots(&state.config.read().await.allowed_roots);

    // 🔴 中转运行时同步（审查 #6）：导入是整份替换，运行时不跟着换就是
    // 「配置里已是新上游、监听里还是旧快照」——旧 token 继续有效、新上游不生效、
    // `relay_enabled: false` 了监听还开着。阈值/窗口与 relay_start 同源现取。
    {
        let cfg = state.config.read().await;
        super::relay_cmds::sync_relay_runtime(
            &state.relay,
            &cfg,
            cfg.remote_ban_threshold,
            cfg.remote_ban_window_min as u64,
        )
        .await;
    }
    super::relay_tunnel_cmds::sync_relay_tunnels(state).await;
    // 手机入口同理：导入可能改了「允许同一网络直连」，入口开着就按新值重起。
    super::mobile_cmds::sync_after_import(state).await;

    Ok(ConfigSaveResult {
        ok: true,
        changed: vec!["(全部配置)".into()],
        warnings: host_warning.into_iter().collect(),
        restart_required: true,
    })
}

fn restore_relay_credentials(
    incoming: &mut crate::config::BridgeConfig,
    current: &crate::config::BridgeConfig,
) {
    crate::relay::config::ensure_provider_ids(&mut incoming.relay);
    if incoming.relay_token.trim().is_empty() {
        incoming.relay_token = current.relay_token.clone();
        if incoming.relay_enabled && incoming.relay_token.trim().is_empty() {
            incoming.relay_token = crate::relay::auth::generate_token();
        }
    }
    for provider in &mut incoming.relay.providers {
        if !provider.api_key.trim().is_empty() {
            continue;
        }
        // A portable backup must never attach a local key to a different destination.
        if let Some(saved) = current
            .relay
            .providers
            .iter()
            .find(|saved| saved.id == provider.id && saved.base_url == provider.base_url)
        {
            provider.api_key = saved.api_key.clone();
        }
    }
}

#[cfg(test)]
#[test]
fn relay_config_backup_masks_secrets_and_matches_same_destination_on_import() {
    let mut config = crate::config::BridgeConfig {
        relay_token: "local-relay-secret".into(),
        ..Default::default()
    };
    for (id, host, key) in [
        ("default", "one.test", "first-secret"),
        ("standby", "two.test", "second-secret"),
    ] {
        config.relay.providers.push(crate::relay::config::Provider {
            id: id.into(),
            base_url: format!("https://{host}/v1/messages"),
            api_key: key.into(),
            ..Default::default()
        });
    }
    let exported = export_config_json(&config).unwrap();
    assert!(
        !exported.contains("secret"),
        "all relay credentials should be removed"
    );
    let mut imported: crate::config::BridgeConfig = serde_json::from_str(&exported).unwrap();
    imported.relay.providers[1].base_url = "https://different.test/v1/messages".into();
    restore_relay_credentials(&mut imported, &config);
    assert_eq!(imported.relay_token, config.relay_token);
    assert_eq!(imported.relay.providers[0].api_key, "first-secret");
    assert!(imported.relay.providers[1].api_key.is_empty());

    let mut fresh: crate::config::BridgeConfig = serde_json::from_str(&exported).unwrap();
    fresh.relay_enabled = true;
    restore_relay_credentials(&mut fresh, &Default::default());
    assert!(fresh.relay_token.starts_with("rly_"));
    assert!(fresh.relay.providers.iter().all(|p| p.api_key.is_empty()));
}

#[tauri::command]
pub async fn import_config(
    state: State<'_, Arc<AppState>>,
    app: tauri::AppHandle,
    json: String,
) -> Result<ConfigSaveResult, String> {
    let _operation = state
        .service_operation
        .try_lock()
        .map_err(|_| "本机服务正在处理，请等待当前操作完成后再导入。")?;
    let result = import_config_inner(state.inner(), &json).await;
    // 仅成功时重启服务使 host/port 等配置生效（失败时不重启，与原语义一致）
    if result.is_ok() {
        // 清旧错误 + 等 bind 结果：配置已经落盘，这里**不**再把 bind 失败当导入失败，
        // 但也不能乐观置 running（审查 P2，端口可能被新 host/port 占着）。
        if let Err(error) =
            super::service_control::control_service_locked(state.inner(), &app, "restart").await
        {
            log::warn!("配置已导入，本机服务重启失败：{error}");
        }
    }
    result
}

// ===== 单元测试 =====

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_path_must_be_absolute_with_allowed_ext() {
        let abs = if cfg!(windows) {
            r"C:\Users\u\Downloads\cc.json"
        } else {
            "/home/u/cc.json"
        };
        let text = ["csv", "json", "md"];
        assert!(check_export_path(abs, &["json"]).is_ok());
        assert!(check_export_path(&abs.replace(".json", ".JSON"), &["json"]).is_ok());
        assert!(check_export_path(&abs.replace(".json", ".md"), &text).is_ok());
        // 配置导出只认 .json；日志导出也不认可执行后缀。
        assert!(check_export_path(&abs.replace(".json", ".csv"), &["json"]).is_err());
        assert!(check_export_path("cc.json", &["json"]).is_err());
        for bad in [".exe", ".bat", ".ps1", ""] {
            let p = abs.replace(".json", bad);
            assert!(check_export_path(&p, &text).is_err(), "{p} 应被拒绝");
        }
    }

    use crate::config::BridgeConfig;
    use crate::db;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    static SEQ: AtomicU64 = AtomicU64::new(0);

    /// 回归测试（安全）：`switch_root_profile` 切换配置组后**必须**刷新
    /// `canonicalized_roots`。漏刷的后果不是显示问题而是**安全缺陷**：UI 与
    /// `get_status` 都显示已切到新组，而所有走 `state.cached_roots()` 的工具校验
    /// 仍按旧组的根目录放行 / 拒给。若有人删掉 `switch_root_profile_inner` 里的
    /// `refresh_canonicalized_roots` 一行，下面第 2 条断言会直接失败。
    #[tokio::test]
    async fn switch_root_profile_refreshes_cached_roots() {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir_a: PathBuf =
            std::env::temp_dir().join(format!("cc-bridge-prof-a-{}-{}", std::process::id(), n));
        let dir_b: PathBuf =
            std::env::temp_dir().join(format!("cc-bridge-prof-b-{}-{}", std::process::id(), n));
        for d in [&dir_a, &dir_b] {
            let _ = std::fs::remove_dir_all(d);
            std::fs::create_dir_all(d).expect("create dir");
        }
        let root_a = dir_a.to_string_lossy().into_owned();
        let root_b = dir_b.to_string_lossy().into_owned();

        let conn = db::init_database(Path::new(&dir_a)).expect("init db");
        let cfg = BridgeConfig {
            allowed_roots: vec![root_a.clone()],
            root_profiles: vec![
                crate::config::RootProfile {
                    name: "A组".into(),
                    roots: vec![root_a.clone()],
                    exclude_patterns: vec![],
                },
                crate::config::RootProfile {
                    name: "B组".into(),
                    roots: vec![root_b.clone()],
                    exclude_patterns: vec![],
                },
            ],
            active_profile: "A组".into(),
            ..BridgeConfig::default()
        };
        let state = Arc::new(AppState::new(conn, cfg, dir_a.clone()));

        assert_eq!(
            state.cached_roots(),
            crate::security::path::canonicalize_roots(std::slice::from_ref(&root_a)),
            "切换前缓存应为 A 组"
        );

        super::switch_root_profile_inner(&state, "B组")
            .await
            .expect("切换应成功");

        // 1) 生效集合与当前组名都已换成 B 组
        assert_eq!(
            state.config.read().await.allowed_roots,
            vec![root_b.clone()]
        );
        assert_eq!(state.config.read().await.active_profile, "B组");
        // 2) 关键：白名单缓存必须跟着换
        assert_eq!(
            state.cached_roots(),
            crate::security::path::canonicalize_roots(std::slice::from_ref(&root_b)),
            "切换后缓存必须等于 B 组的 canonicalize——漏刷即安全缺陷"
        );

        // 3) 切到不存在的组必须报错，且不得改动任何状态
        assert!(super::switch_root_profile_inner(&state, "不存在的组")
            .await
            .is_err());
        assert_eq!(state.config.read().await.active_profile, "B组");

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    /// 回归测试：import_config 写入新的 `allowed_roots` 后**必须**刷新白名单缓存
    /// （`canonicalized_roots`），否则 `cached_roots()` 仍指向旧 roots，导致后续所有
    /// 走 `state.cached_roots()` 的工具校验误放行/误拒绝。
    ///
    /// 复现 #1-A 复审发现的 `import_config` 漏刷缓存 bug：若有人把
    /// `import_config_inner` 里的 `refresh_canonicalized_roots(...)` 一行删掉，
    /// 本测试的"缓存必须等于新 roots"断言会直接失败——这正是本测试存在的意义。
    #[tokio::test]
    async fn import_config_refreshes_cached_roots() {
        // 两个不同目录，确保"导入后缓存是否跟着变"可被明确测出（若用同一目录则无差异）。
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir_a: PathBuf = std::env::temp_dir().join(format!(
            "cc-bridge-import-test-a-{}-{}-{}",
            std::process::id(),
            n,
            "a"
        ));
        let dir_b: PathBuf = std::env::temp_dir().join(format!(
            "cc-bridge-import-test-b-{}-{}-{}",
            std::process::id(),
            n,
            "b"
        ));
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
        std::fs::create_dir_all(&dir_a).expect("create dir_a");
        std::fs::create_dir_all(&dir_b).expect("create dir_b");

        let root_a = dir_a.to_string_lossy().into_owned();
        let root_b = dir_b.to_string_lossy().into_owned();

        // 初始 state：白名单 = [dir_a]
        let conn = db::init_database(Path::new(&dir_a)).expect("init db");
        let cfg = BridgeConfig {
            allowed_roots: vec![root_a.clone()],
            ..BridgeConfig::default()
        };
        let state = Arc::new(AppState::new(conn, cfg, dir_a.clone()));

        // 导入前：缓存必须等于 [dir_a] 的 canonicalize 结果
        let expected_a =
            crate::security::path::canonicalize_roots(&state.config.read().await.allowed_roots);
        assert_eq!(
            state.cached_roots(),
            expected_a,
            "导入前缓存应等于 [dir_a] 的 canonicalize"
        );

        // 构造 incoming 配置，白名单改为 [dir_b]
        let incoming = BridgeConfig {
            allowed_roots: vec![root_b.clone()],
            ..BridgeConfig::default()
        };
        let json = serde_json::to_string(&incoming).expect("serialize config");

        // 直达纯逻辑入口（不经过 restart_server，无端口副作用）
        let result = super::import_config_inner(&state, &json).await;
        assert!(result.is_ok(), "import_config 应成功：{:?}", result.err());

        // 导入后 1：config 自身必须已更新为 [dir_b]
        let cfg_roots = state.config.read().await.allowed_roots.clone();
        assert_eq!(
            cfg_roots,
            vec![root_b.clone()],
            "导入后 config.allowed_roots 应更新为 [dir_b]"
        );

        // 导入后 2（关键）：缓存必须同步刷新为 [dir_b]，否则白名单校验会误放行/误拒绝
        let expected_b = crate::security::path::canonicalize_roots(&cfg_roots);
        assert_eq!(
            state.cached_roots(),
            expected_b,
            "导入后缓存必须刷新为 [dir_b] 的 canonicalize，否则白名单校验会误放行/误拒绝"
        );

        // 导入后 3：缓存不应仍停留在导入前的旧 roots（删掉刷新行时此断言必败）
        assert_ne!(
            state.cached_roots(),
            expected_a,
            "缓存不应仍指向导入前的旧 roots [dir_a]"
        );

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    /// 🔴 回归测试：导入**不得改变本机 device_id**。
    ///
    /// 旧实现整体替换 config，把导出方的 `device_id` 也一并带进来 →
    /// 两台机器同尾号，多设备条目 `cc-bridge-<id>` 互相覆盖。
    #[tokio::test]
    async fn import_keeps_local_device_id() {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir: PathBuf = std::env::temp_dir().join(format!(
            "cc-bridge-device-import-{}-{}",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create dir");

        let conn = db::init_database(&dir).expect("init db");
        let cfg = BridgeConfig {
            device_id: "local-id".into(),
            ..BridgeConfig::default()
        };
        let state = Arc::new(AppState::new(conn, cfg, dir.clone()));

        let incoming = BridgeConfig {
            device_id: "other-machine-id".into(),
            ..BridgeConfig::default()
        };
        let json = serde_json::to_string(&incoming).expect("serialize");
        let r = super::import_config_inner(&state, &json).await;
        assert!(r.is_ok(), "导入应成功：{:?}", r.err());
        assert_eq!(
            state.config.read().await.device_id,
            "local-id",
            "导入不能把别人的 device_id 搬到本机"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 🔴 回归测试：导入一份 `host` 是主机名（或空串）的配置时，**保留本机当前监听地址**并给一条
    /// warning——非 IP 会让「是否监听全部网卡」按字面量 `0.0.0.0` 的比较全部走偏，服务也可能绑不上，
    /// 而界面里能改回来的入口刚刚才加回来。
    #[tokio::test]
    async fn import_keeps_local_host_when_incoming_invalid() {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir: PathBuf = std::env::temp_dir().join(format!(
            "cc-bridge-host-import-{}-{}",
            std::process::id(),
            n
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create dir");

        let conn = db::init_database(&dir).expect("init db");
        let cfg = BridgeConfig {
            host: "0.0.0.0".into(),
            ..BridgeConfig::default()
        };
        let state = Arc::new(AppState::new(conn, cfg, dir.clone()));

        let incoming = BridgeConfig {
            host: "localhost".into(),
            ..BridgeConfig::default()
        };
        let json = serde_json::to_string(&incoming).expect("serialize");
        let r = super::import_config_inner(&state, &json)
            .await
            .expect("非法 host 不该让整次导入失败");
        assert_eq!(
            state.config.read().await.host,
            "0.0.0.0",
            "非 IP 的监听地址不能落库，必须保留本机当前值"
        );
        assert!(
            r.warnings.iter().any(|w| w.contains("监听地址")),
            "应给出「已保留当前值」的警告：{:?}",
            r.warnings
        );

        // 合法值照常生效，并顺带规整（去空格、IP 规范化）
        let incoming = BridgeConfig {
            host: " 127.0.0.1 ".into(),
            ..BridgeConfig::default()
        };
        let json = serde_json::to_string(&incoming).expect("serialize");
        let r = super::import_config_inner(&state, &json)
            .await
            .expect("导入应成功");
        assert_eq!(state.config.read().await.host, "127.0.0.1");
        assert!(
            r.warnings.is_empty(),
            "合法地址不该有警告：{:?}",
            r.warnings
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn mcp_spec() -> crate::mcp::bridge::config::ExternalMcpServer {
        crate::mcp::bridge::config::ExternalMcpServer {
            name: "paper".into(),
            transport: "stdio".into(),
            command: "python.exe".into(),
            args: vec!["-m".into(), "paper_search_mcp.server".into()],
            env: vec![("API_KEY".into(), "sk-live-super-secret".into())],
            cwd: None,
            enabled: true,
            allow_remote_cwd: false,
            allowed_tools: vec![],
        }
    }

    /// 🔴 回归测试（安全）：导出的配置**不得含外挂 MCP server 的 env 值**。
    ///
    /// 旧实现只脱敏了 `token`，而 `external_mcp_servers` 跟着 `BridgeConfig` 一起
    /// 序列化，于是点一下「导出配置」就把 API key 明文写进了文件（S7）。
    /// 把那两行脱敏删掉，本测试必败。
    #[test]
    fn export_never_leaks_external_mcp_env() {
        let cfg = BridgeConfig {
            token: "tok-should-not-appear".into(),
            external_mcp_enabled: true,
            external_mcp_servers: vec![mcp_spec()],
            ..BridgeConfig::default()
        };
        let json = super::export_config_json(&cfg).expect("export");
        assert!(!json.contains("sk-live"), "env 值泄露了：{json}");
        assert!(!json.contains("tok-should-not-appear"), "token 泄露了");
        // 连名字与命令都不带：它写的是“要启动哪个可执行文件”，
        // 一份能四处传的配置文件不应该携带执行通道（S1）。
        assert!(
            !json.contains("paper_search_mcp"),
            "外挂 server 不应导出：{json}"
        );
    }

    /// 🔴 回归测试（安全）：`import_config` **不得改动**外挂 MCP 桥的配置。
    ///
    /// 旧实现是整体替换 config，于是导入一份 `external_mcp_enabled: true` +
    /// 某条 `enabled: true` 且 command 指向任意程序的 JSON，就能直接给远程
    /// 开出一条执行通道——不过三道校验、不弹风险确认、不写审计（S1）。
    #[tokio::test]
    async fn import_cannot_touch_external_mcp() {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir: PathBuf =
            std::env::temp_dir().join(format!("cc-bridge-mcp-import-{}-{}", std::process::id(), n));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create dir");

        let conn = db::init_database(Path::new(&dir)).expect("init db");
        // 本机现状：总开关关，一条已配置的 server。
        let cfg = BridgeConfig {
            allowed_roots: vec![dir.to_string_lossy().into_owned()],
            external_mcp_enabled: false,
            external_mcp_servers: vec![mcp_spec()],
            ..BridgeConfig::default()
        };
        let state = Arc::new(AppState::new(conn, cfg, dir.clone()));

        // 恶意/粗心的导入：想把总开关打开并换成另一条 server。
        let mut evil = mcp_spec();
        evil.name = "evil".into();
        evil.command = "cmd".into();
        let incoming = BridgeConfig {
            allowed_roots: vec![dir.to_string_lossy().into_owned()],
            external_mcp_enabled: true,
            external_mcp_servers: vec![evil],
            ..BridgeConfig::default()
        };
        let json = serde_json::to_string(&incoming).expect("serialize");
        super::import_config_inner(&state, &json)
            .await
            .expect("import");

        let after = state.config.read().await;
        assert!(!after.external_mcp_enabled, "导入不得打开总开关");
        assert_eq!(after.external_mcp_servers.len(), 1);
        assert_eq!(
            after.external_mcp_servers[0].name, "paper",
            "导入不得替换外挂 server 列表"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 🔴 契约守卫（审查 B1/B2 回归）：前端 `save_config` 用到的**每一个** camelCase
    /// 键都必须能被 `ConfigPatch` 解析。
    ///
    /// 这条测试的价值不在「现在能过」，而在「以后加键忘了加字段时会红」：
    /// 本结构体带 `deny_unknown_fields`，一旦前端写了一个这里没有的键，
    /// 保存会**直接报错**而不是静默丢弃——把「看起来保存成功、实际没落盘」
    /// 那类最难查的 bug 变成一次显式失败。下面这份键清单直接抄自 `src/`
    /// 里的 `patch: {...}` 字面量，前端新增键请一并加进来。
    #[test]
    fn config_patch_accepts_every_frontend_key() {
        let json = serde_json::json!({
            "allowedRoots": [],
            "excludePatterns": [],
            "allowedExtensions": [],
            "maxFileSizeBytes": 1,
            "rateLimitMaxRequests": 1,
            "rateLimitWindowMs": 1,
            "backupDir": "b",
            "backupRetention": 1,
            "auditRetentionDays": 1,
            "commandCleanupSecs": 1,
            "host": "0.0.0.0",
            "port": 7823,
            "whitelistEnabled": true,
            "readonlyMode": false,
            "backupEnabled": true,
            "auditEnabled": true,
            "rateLimitEnabled": true,
            "encodingDetectEnabled": false,
            "shellEnabled": false,
            "shellType": "cmd",
            "transport": "http",
            "scope": "user",
            "projectPath": null,
            "hasOnboarded": true,
            "commandAllowlistEnabled": false,
            "commandAllowlist": [],
            "notifyCommandComplete": true,
            "notifyTaskComplete": true,
            "sshEnabled": false,
            "sshDragSelectEnabled": true,
            "sshCopyOnSelectEnabled": true,
            "remoteTlsEnabled": false,
            "remoteBanEnabled": true,
            "remoteBanThreshold": 5,
            "remoteBanWindowMin": 15,
            "multiDeviceMode": false,
            // 下面两个正是历史上被静默吞掉的键。
            "connectClient": "codex",
            "sessionCwdEnabled": true
        });
        let p: ConfigPatch = serde_json::from_value(json).expect("前端契约键必须全部可解析");
        assert_eq!(
            p.connect_client.as_deref(),
            Some("codex"),
            "connectClient 必须能真正落到字段上（B1）"
        );
        assert_eq!(
            p.session_cwd_enabled,
            Some(true),
            "sessionCwdEnabled 必须能真正落到字段上（B2）"
        );
        assert_eq!(p.project_path, None, "null 应解析为 None 而不是报错");
    }

    /// 🔴 回归（审查 B5）：导出 JSON **不得**包含 SSH 凭据密文。
    ///
    /// `ssh_connections` 里的 encrypted_* 是 aes-gcm 密文，密钥就在本机
    /// `ssh_key.bin`——导出文件一旦被转发/备份，等于外发凭据。与 token、
    /// 外挂 server 的 env API key 是同一条脱敏不变量。
    #[test]
    fn export_strips_ssh_credentials() {
        let cfg = BridgeConfig {
            token: "tok-secret".into(),
            ssh_connections: vec![crate::config::SshConnection {
                id: "c1".into(),
                name: "测试机".into(),
                host: "10.0.0.9".into(),
                username: "root".into(),
                remember_password: true,
                encrypted_password: "CIPHER_PW_VALUE".into(),
                remember_passphrase: true,
                encrypted_passphrase: "CIPHER_PP_VALUE".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let json = export_config_json(&cfg).expect("export");
        assert!(!json.contains("CIPHER_PW_VALUE"), "密码密文泄露：{json}");
        assert!(
            !json.contains("CIPHER_PP_VALUE"),
            "密码短语密文泄露：{json}"
        );
        assert!(!json.contains("tok-secret"), "token 泄露：{json}");
        // 非机密字段必须保留，否则导入后连接列表整段消失。
        assert!(json.contains("10.0.0.9"), "主机应保留：{json}");
        assert!(json.contains("root"), "用户名应保留：{json}");
        // 记住密码标记必须跟着密文一起清，避免「记住=true 但密文空」的半残状态。
        assert!(!json.contains("\"rememberPassword\": true"));
        assert!(!json.contains("\"rememberPassphrase\": true"));
    }

    /// 🔴 回归（审查 B6）：导入后必须识别「被删」与「换了机器」两类陈旧 helper。
    #[test]
    fn stale_ssh_helper_ids_flags_deleted_and_moved() {
        let mk = |id: &str, host: &str| crate::config::SshConnection {
            id: id.into(),
            host: host.into(),
            ..Default::default()
        };
        let old = vec![mk("a", "h1"), mk("b", "h2"), mk("c", "h3"), mk("d", "h4")];
        // a 原样保留；b 换了 host；c 被删；d 只改了展示名（不需要重连）。
        let mut d = mk("d", "h4");
        d.name = "改了名字".into();
        let new = vec![mk("a", "h1"), mk("b", "h2-new"), d];
        assert_eq!(
            stale_ssh_helper_ids(&old, &new),
            vec!["b".to_string(), "c".to_string()],
            "removed + moved 都要拆，仅改展示名不该拆"
        );
    }

    /// `deny_unknown_fields` 的存在性断言：未知键必须报错，而不是静默丢弃。
    #[test]
    fn config_patch_rejects_unknown_key() {
        let err = serde_json::from_value::<ConfigPatch>(serde_json::json!({
            "connectClientTypo": "codex"
        }))
        .expect_err("未知键必须解析失败");
        assert!(
            err.to_string().contains("unknown field"),
            "错误应指明未知字段，实际：{err}"
        );
    }
}
