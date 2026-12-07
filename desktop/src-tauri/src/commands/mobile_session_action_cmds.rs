//! 领取前再次核对设备与目标身份，事件本身不是执行授权。
use std::sync::Arc;

use tauri::State;

use crate::mobile::session_actions::{Action, ActionKind, Outcome};
use crate::mobile::store;
use crate::state::AppState;

pub(crate) async fn claim(state: &AppState, request_id: &str) -> Result<Option<Action>, String> {
    let actions = state.mobile.session_actions();
    let Some(request) = actions.descriptor(request_id) else {
        return Ok(None);
    };
    // 同设备撤销/配置变更的锁顺序；保持至领取，过期事件不能再次触发建连。
    let db = state.db.lock().await;
    let config = state.config.read().await;
    let authed = store::authenticate(&db, &request.token_hash, store::now_ms())?;
    if !config.mobile_enabled
        || !config.ssh_enabled
        || authed.is_none_or(|a| a.permission != store::PERMISSION_APPROVE)
    {
        actions.refuse(request_id, "手机入口已关闭，或设备已撤销/降为只读");
        return Ok(None);
    }
    let valid = if request.action.action == ActionKind::Create {
        config
            .ssh_connections
            .iter()
            .any(|c| Some(&c.id) == request.action.connection_id.as_ref())
    } else {
        request
            .action
            .session_id
            .as_ref()
            .and_then(|id| state.mobile.sessions().get(id))
            .is_some_and(|s| {
                Some(&s.ssh_session_id) == request.ssh_session_id.as_ref()
                    && (request.action.action != ActionKind::Reconnect || !s.connected)
            })
    };
    if !valid {
        actions.refuse(request_id, "连接或终端状态已变化，请刷新后重试");
        return Ok(None);
    }
    Ok(actions.claim(request_id))
}

#[tauri::command]
pub async fn mobile_session_action_claim(
    state: State<'_, Arc<AppState>>,
    request_id: String,
) -> Result<Option<ClaimedAction>, String> {
    let expected = state
        .mobile
        .session_actions()
        .descriptor(&request_id)
        .and_then(|r| r.ssh_session_id);
    Ok(claim(&state, &request_id)
        .await?
        .map(|action| ClaimedAction {
            action,
            ssh_session_id: expected,
        }))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedAction {
    #[serde(flatten)]
    action: Action,
    ssh_session_id: Option<String>,
}

#[tauri::command]
pub fn mobile_session_action_result(
    state: State<'_, Arc<AppState>>,
    request_id: String,
    ok: bool,
    session_id: Option<String>,
    message: Option<String>,
) -> bool {
    let outcome = if ok {
        Outcome::Done(session_id.filter(|id| id.len() <= 128 && !id.chars().any(char::is_control)))
    } else {
        Outcome::Refused(
            message
                .unwrap_or_else(|| "桌面未能完成会话操作".into())
                .chars()
                .take(300)
                .collect(),
        )
    };
    state
        .mobile
        .session_actions()
        .complete(&request_id, outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::{session_actions::Descriptor, testing};
    fn action() -> Action {
        Action {
            action: ActionKind::Create,
            connection_id: Some("c1".into()),
            session_id: None,
            label: None,
        }
    }
    #[tokio::test]
    async fn revoked_or_read_only_device_cannot_claim_even_a_valid_event() {
        let state = testing::state("session-action-revoked");
        {
            let mut config = state.config.write().await;
            config.mobile_enabled = true;
            config.ssh_enabled = true;
            config.ssh_connections.push(crate::config::SshConnection {
                id: "c1".into(),
                ..Default::default()
            });
        }
        let actions = state.mobile.session_actions();
        let (id, _rx) = actions
            .enqueue(
                "one".into(),
                Descriptor {
                    action: action(),
                    token_hash: "missing".into(),
                    ssh_session_id: None,
                },
            )
            .unwrap();
        assert_eq!(claim(&state, &id).await.unwrap(), None);
        let db = state.db.lock().await;
        let now = store::now_ms();
        store::create_device(&db, "d", "phone", store::PERMISSION_READ, now).unwrap();
        store::create_token(&db, "read-token", "d", store::ENTRY_TUNNEL, now).unwrap();
        drop(db);
        let (id, _rx) = actions
            .enqueue(
                "two".into(),
                Descriptor {
                    action: action(),
                    token_hash: "read-token".into(),
                    ssh_session_id: None,
                },
            )
            .unwrap();
        assert_eq!(claim(&state, &id).await.unwrap(), None);
    }
    #[tokio::test]
    async fn create_claim_checks_saved_connection_and_only_one_listener_receives_it() {
        let state = testing::state("session-action-once");
        {
            let mut config = state.config.write().await;
            config.mobile_enabled = true;
            config.ssh_enabled = true;
            config.ssh_connections.push(crate::config::SshConnection {
                id: "c1".into(),
                ..Default::default()
            });
        }
        {
            let db = state.db.lock().await;
            let now = store::now_ms();
            store::create_device(&db, "d", "phone", store::PERMISSION_APPROVE, now).unwrap();
            store::create_token(&db, "token", "d", store::ENTRY_TUNNEL, now).unwrap();
        }
        let (id, _rx) = state
            .mobile
            .session_actions()
            .enqueue(
                "one".into(),
                Descriptor {
                    action: action(),
                    token_hash: "token".into(),
                    ssh_session_id: None,
                },
            )
            .unwrap();
        assert_eq!(claim(&state, &id).await.unwrap(), Some(action()));
        assert_eq!(claim(&state, &id).await.unwrap(), None);
    }
}
