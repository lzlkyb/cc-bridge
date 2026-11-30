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
    /// 「立即更新」（`staged`）的严格口径：只要有任何活动就不安装。
    ///
    /// 它走的是**装进当前进程**的路径（Windows 起 NSIS、macOS 替换 .app），
    /// 之后进程会被结束，任何在飞的东西都会被拦腰砍断，所以口径不能放宽。
    pub(super) fn is_idle(&self) -> bool {
        self.conversations == 0
            && self.agents == 0
            && self.commands == 0
            && self.transfers == 0
            && self.terminals == 0
            && self.relay_requests == 0
    }

    /// 「重启」（`ready`）的口径：只拦**真正会丢工作**的活动。
    ///
    /// 终端与中转请求刻意不在此列：
    /// - 重启本来就会断开终端，底栏已经写明「重启会关闭终端连接，请先保存终端中的工作」；
    /// - 中转请求的客户端会重试。
    ///
    /// 反过来，把它们算作「忙」的代价是：只要用户开着一个空 shell，按钮就永远停在
    /// 「重新检查任务」，点下去结果不变 —— 表现出来就是「点重启没反应」，用户只能
    /// 自己退出再打开（2026-11-30 macOS 反馈）。开着不等于在跑任务。
    pub(super) fn blocks_restart(&self) -> bool {
        self.conversations > 0 || self.agents > 0 || self.commands > 0 || self.transfers > 0
    }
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
    let blocked = !force && activity.blocks_restart();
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
    use super::UpdateActivity;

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

    /// 这是本次 macOS 反馈的核心回归点：开着终端必须仍能重启。
    #[test]
    fn restart_is_allowed_while_terminals_are_open() {
        let busy = ssh(0, 2, 1);
        assert!(!busy.blocks_restart());
        // 严格口径不动：`staged` 的「立即更新」仍然要求完全空闲。
        assert!(!busy.is_idle());
    }

    #[test]
    fn restart_is_blocked_by_work_that_would_be_lost() {
        assert!(ssh(1, 0, 0).blocks_restart());
        assert!(work(0, 1, 0, 0).blocks_restart());
        assert!(work(0, 0, 1, 0).blocks_restart());
        assert!(work(0, 0, 0, 1).blocks_restart());
    }

    #[test]
    fn idle_activity_allows_both_paths() {
        let idle = ssh(0, 0, 0);
        assert!(!idle.blocks_restart());
        assert!(idle.is_idle());
    }
}
