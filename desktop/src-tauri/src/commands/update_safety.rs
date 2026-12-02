use crate::state::AppState;
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateActivity {
    conversations: usize,
    agents: usize,
    commands: usize,
    transfers: usize,
    terminals: usize,
    terminal_names: Vec<String>,
    relay_requests: usize,
}

impl UpdateActivity {
    /// 「更新」与「重启」共用的**唯一**口径：只拦真正会丢工作的活动。
    ///
    /// 终端与中转请求刻意不在此列：
    /// - 安装/重启本来就会断开终端，界面已经把这件事写在提示里；
    /// - 中转请求的客户端会重试。
    ///
    /// 反过来，把它们算作「忙」的代价是：只要用户开着一个空 shell，按钮就永远停在
    /// 「重新检查任务」，点下去结果不变 —— 表现出来就是「点重启没反应」。
    /// **这条错误被踩过两次**：2026-11-30 的 `ready`（重启）、2026-12-02 的 `staged`
    /// （立即更新，`is_idle` 严格口径）。两次都是「开着终端 ≠ 在干活」这一个判断。
    /// 所以这里只有一份实现，`staged` 与 `ready` 必须走同一份。
    pub(super) fn blocks_work_loss(&self) -> bool {
        self.conversations > 0 || self.agents > 0 || self.commands > 0 || self.transfers > 0
    }
}

/// 安装（`staged`）之前的判定结果。
///
/// 与重启共用 `blocks_work_loss`：两个动作都会让「在跑的东西」中断（Windows 是
/// `app.exit(0)` 立刻断，macOS 是替换 `.app` 后等用户重启才断），没有理由两套口径。
#[derive(Debug, PartialEq, Eq)]
pub(super) enum InstallDecision {
    Proceed,
    /// 有会丢工作的活动。`force`（用户已确认「仍要更新」）可越过。
    Blocked,
    /// 读不到活动状态。既不能当「空闲」（会在探测坏掉时悄悄丢掉在跑的对话），
    /// 也不能当「有活」（那会在探测坏掉时把强制更新遮罩焊死 —— 用户点多少次
    /// 「重新检查任务」结论都不变）。所以单独一档，前端据此给出「仍要更新」。
    Unverified,
}

pub(super) fn judge_install(activity: Option<&UpdateActivity>, force: bool) -> InstallDecision {
    if force {
        return InstallDecision::Proceed;
    }
    match activity {
        None => InstallDecision::Unverified,
        Some(activity) if activity.blocks_work_loss() => InstallDecision::Blocked,
        Some(_) => InstallDecision::Proceed,
    }
}

/// 判定 + 落日志。
///
/// 🔴 日志**必须**写在本模块：`logging.rs` 的 `DEFAULT_FILTER` 只放行
/// `cc_bridge_desktop::commands::update_safety` 这一个 target，写在 `update.rs` 里的
/// `log::info!` 一个字都进不了 `app.log`。而「点了立即更新没反应」这类反馈最需要的
/// 就是当前的活动计数 —— 它能直接回答是哪些计数把安装挡住了。
pub(super) fn judge_install_logged(
    activity: Option<&UpdateActivity>,
    force: bool,
) -> InstallDecision {
    let decision = judge_install(activity, force);
    log::info!("更新安装请求：force={force} 判定={decision:?} 活动={activity:?}");
    decision
}

/// 「重启」按钮的实时判定结果。
///
/// 为什么不让前端先 `update_activity` 再 `relaunch`：那是两次调用，中间隔着一个
/// 网络往返，用户可能正好在这期间发出新一轮对话。判定与（下一步的）重启都发生在
/// 后端同一时刻，才谈得上「点下去的那一刻是什么状态」。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartVerdict {
    pub blocked: bool,
    pub activity: UpdateActivity,
}

/// 记录一次用户点击「重启」的判定，并把结果回给前端。
///
/// 前端没有日志通道，而「点了重启没反应」这类反馈最需要现场：这里把完整活动计数
/// 写进 `app.log`，下次再有反馈可以直接看是哪些计数把重启挡住了。
#[tauri::command]
pub async fn check_restart_readiness(
    state: State<'_, Arc<AppState>>,
    force: bool,
) -> Result<RestartVerdict, String> {
    let activity = read_update_activity(&state).await?;
    let blocked = !force && activity.blocks_work_loss();
    log::info!("更新重启请求：force={force} blocked={blocked} 活动={activity:?}");
    Ok(RestartVerdict { blocked, activity })
}

/// Read live backend state rather than counting whichever conversation page is mounted.
#[tauri::command]
pub async fn update_activity(state: State<'_, Arc<AppState>>) -> Result<UpdateActivity, String> {
    read_update_activity(&state).await
}

pub(super) async fn read_update_activity(state: &AppState) -> Result<UpdateActivity, String> {
    let (conversations, agents) = state.cc.update_activity()?;
    let mut commands = 0;
    let exits: Vec<_> = state
        .running_commands
        .iter()
        .filter(|command| command.child.is_some())
        .map(|command| Arc::clone(&command.exit_code))
        .collect();
    for exit in exits {
        if exit.lock().await.is_none() {
            commands += 1;
        }
    }
    let terminal_names = state
        .ssh_sessions
        .iter()
        .take(8)
        .map(|session| session.label.chars().take(60).collect())
        .collect();
    Ok(UpdateActivity {
        conversations,
        agents,
        commands,
        transfers: state.ssh_transfers.len(),
        terminals: state.ssh_sessions.len(),
        terminal_names,
        relay_requests: state.relay.log().in_flight_count(),
    })
}

#[cfg(test)]
mod tests {
    use super::{judge_install, InstallDecision, UpdateActivity};

    fn work(
        conversations: usize,
        agents: usize,
        commands: usize,
        transfers: usize,
    ) -> UpdateActivity {
        UpdateActivity {
            conversations,
            agents,
            commands,
            transfers,
            terminals: 0,
            terminal_names: Vec::new(),
            relay_requests: 0,
        }
    }

    fn ssh(conversations: usize, terminals: usize, relay_requests: usize) -> UpdateActivity {
        UpdateActivity {
            terminals,
            relay_requests,
            ..work(conversations, 0, 0, 0)
        }
    }

    /// 两次 macOS 反馈（11-30 重启、12-02 立即更新）的同一个回归点：
    /// 开着终端必须两条路都能走。
    #[test]
    fn open_terminals_block_neither_install_nor_restart() {
        let busy = ssh(0, 2, 1);
        assert!(!busy.blocks_work_loss());
        assert_eq!(judge_install(Some(&busy), false), InstallDecision::Proceed);
    }

    #[test]
    fn work_that_would_be_lost_blocks_both_paths() {
        for activity in [
            ssh(1, 0, 0),
            work(0, 1, 0, 0),
            work(0, 0, 1, 0),
            work(0, 0, 0, 1),
        ] {
            assert!(activity.blocks_work_loss());
            assert_eq!(
                judge_install(Some(&activity), false),
                InstallDecision::Blocked
            );
        }
    }

    #[test]
    fn idle_activity_allows_both_paths() {
        let idle = ssh(0, 0, 0);
        assert!(!idle.blocks_work_loss());
        assert_eq!(judge_install(Some(&idle), false), InstallDecision::Proceed);
    }

    /// 探测失败不能当成「有活」：那会让强制更新遮罩在 `update_activity` 挂掉时死锁
    /// （按钮永远是「重新检查任务」，点多少次结论都不变）。
    #[test]
    fn unreadable_activity_is_its_own_verdict_not_blocked() {
        assert_eq!(judge_install(None, false), InstallDecision::Unverified);
    }

    /// `force` 是用户在「仍有任务」提示下确认过，两档都必须能越过；
    /// 否则强制更新在探测坏掉时会退化成「退出软件」一条路。
    #[test]
    fn force_overrides_blocked_and_unverified() {
        let busy = work(1, 1, 1, 1);
        assert_eq!(judge_install(Some(&busy), true), InstallDecision::Proceed);
        assert_eq!(judge_install(None, true), InstallDecision::Proceed);
    }
}
