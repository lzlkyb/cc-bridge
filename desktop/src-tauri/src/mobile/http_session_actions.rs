//! 会话列表仅投影公开字段；真正的新建/重连/改名/关闭由桌面状态层执行。
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;

use super::http::{audit, json_error, DeviceAuth};
use super::http_write::valid_operation_id;
use super::session_actions::{
    Action, ActionKind, Descriptor, Outcome, RegisterError, ACTION_TIMEOUT,
};
use super::store;
use crate::state::AppState;

pub async fn connections(State(state): State<Arc<AppState>>, device: DeviceAuth) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(StatusCode::FORBIDDEN, "read-only", "此设备仅可查看");
    }
    let config = state.config.read().await;
    let rows: Vec<_> = if config.ssh_enabled {
        config
            .ssh_connections
            .iter()
            .take(256)
            .map(|c| serde_json::json!({"id":c.id,"name":c.name,"host":c.host,"group":c.group}))
            .collect()
    } else {
        Vec::new()
    };
    Json(serde_json::json!({"connections":rows})).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Body {
    action: super::session_actions::ActionKind,
    connection_id: Option<String>,
    session_id: Option<String>,
    label: Option<String>,
    operation_id: String,
    #[serde(default)]
    reconcile: bool,
}

async fn audit_outcome(
    state: &AppState,
    device: &str,
    kind: ActionKind,
    outcome: &Outcome,
    ip: std::net::IpAddr,
) {
    let (success, error) = match outcome {
        Outcome::Done(_) => (true, None),
        Outcome::Refused(message) => (false, Some(message.clone())),
        Outcome::Unknown => (false, Some("会话操作结果未知".into())),
    };
    audit(
        state,
        "mobile_session_action",
        serde_json::json!({"device":device,"action":kind}),
        success,
        error,
        Some(ip),
    )
    .await;
}

pub async fn session_action(
    State(state): State<Arc<AppState>>,
    device: DeviceAuth,
    body: Result<Json<Body>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(StatusCode::FORBIDDEN, "read-only", "此设备仅可查看");
    }
    let Ok(Json(body)) = body else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid-action",
            "会话操作参数无效",
        );
    };
    let action = Action {
        action: body.action,
        connection_id: body.connection_id,
        session_id: body.session_id,
        label: body.label,
    };
    if !action.validate() || !valid_operation_id(&body.operation_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid-action",
            "会话操作参数无效",
        );
    }
    if !state.mobile.limiter().allow(
        &format!("session-action:{}", device.authed.device_id),
        20,
        Duration::from_secs(60),
    ) {
        return super::http::too_many();
    }
    let descriptor = Descriptor {
        ssh_session_id: action
            .session_id
            .as_ref()
            .and_then(|id| state.mobile.sessions().get(id).map(|s| s.ssh_session_id)),
        action,
        token_hash: device.token_hash.clone(),
    };
    let actions = state.mobile.session_actions();
    let operation_key = format!("{}:{}", device.authed.device_id, body.operation_id);
    if body.reconcile {
        return if actions.reconcile(&operation_key, &descriptor) {
            Json(serde_json::json!({"status":"reconciled"})).into_response()
        } else {
            json_error(
                StatusCode::CONFLICT,
                "reconcile-refused",
                "仅可恢复已核对的未知操作，请先刷新状态",
            )
        };
    }
    let outcome = match actions.enqueue(operation_key.clone(), descriptor.clone()) {
        Ok((request_id, rx)) => {
            super::emit_session_action(serde_json::json!({"requestId":request_id}));
            // 等回执与写审计放进独立任务：手机切页或隔道断开会取消这个处理器，但桌面照样
            // 新建 / 重连 / 关闭会话——审计不能跟着丢。
            let state = Arc::clone(&state);
            let device_name = device.authed.name.clone();
            let ip = device.ip;
            let kind = body.action;
            let task = tauri::async_runtime::spawn(async move {
                let outcome = match tokio::time::timeout(ACTION_TIMEOUT, rx).await {
                    Ok(Ok(outcome)) => outcome,
                    _ => state.mobile.session_actions().timeout(&request_id),
                };
                audit_outcome(&state, &device_name, kind, &outcome, ip).await;
                outcome
            });
            task.await.unwrap_or(Outcome::Unknown)
        }
        // 幂等回放不再记审计：真正执行的那一次已经记过，再记一条看起来像执行了两次。
        Err(RegisterError::Replay(outcome)) => outcome,
        Err(RegisterError::Conflict) => {
            return json_error(
                StatusCode::CONFLICT,
                "operation-conflict",
                "同一操作号不能更换内容",
            )
        }
        Err(RegisterError::Busy) => {
            if let Some(recovery) = actions.recovery_for(&device.authed.device_id, &descriptor) {
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "error": "busy",
                        "message": "此连接或会话的上一条操作结果未知，请核对后恢复",
                        "recovery": recovery
                    })),
                )
                    .into_response();
            }
            return json_error(
                StatusCode::CONFLICT,
                "busy",
                "此连接或会话的上一条操作尚未确认，请先核对电脑状态",
            );
        }
    };
    match outcome {
        Outcome::Done(id) => {
            // A desktop acknowledgement can arrive before its throttled session report. Replays
            // must compare against the original SSH identity, not the request's current snapshot.
            let original = actions
                .descriptor_for_key(&operation_key)
                .unwrap_or(descriptor);
            let state_ready = wait_for_report(
                state.mobile.sessions(),
                &original,
                id.as_deref(),
                Duration::from_secs(2),
            )
            .await;
            Json(serde_json::json!({"status":"done","sessionId":id,"stateReady":state_ready}))
                .into_response()
        }
        Outcome::Refused(message) => json_error(StatusCode::CONFLICT, "action-refused", &message),
        Outcome::Unknown => json_error(
            StatusCode::CONFLICT,
            "execution-unknown",
            "会话操作结果未知，请先查看列表；不要换操作号重复新建",
        ),
    }
}

async fn wait_for_report(
    sessions: &super::sessions::Sessions,
    descriptor: &Descriptor,
    result_id: Option<&str>,
    limit: Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let action = &descriptor.action;
        let id = if action.action == ActionKind::Create {
            result_id
        } else {
            action.session_id.as_deref()
        };
        let report = id.and_then(|id| sessions.get(id));
        let ready = match action.action {
            ActionKind::Create => {
                report.is_some_and(|s| Some(&s.connection_id) == action.connection_id.as_ref())
            }
            ActionKind::Reconnect => report.is_some_and(|s| {
                s.connected
                    && !s.ssh_session_id.is_empty()
                    && Some(&s.ssh_session_id) != descriptor.ssh_session_id.as_ref()
            }),
            ActionKind::Rename => report.is_some_and(|s| {
                Some(&s.label) == action.label.as_ref()
                    && Some(&s.ssh_session_id) == descriptor.ssh_session_id.as_ref()
            }),
            ActionKind::Close => id.is_some() && report.is_none(),
        };
        if ready {
            return true;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        tokio::time::sleep_until((now + Duration::from_millis(100)).min(deadline)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::{session_actions::ActionKind, testing};
    fn report(
        id: &str,
        ssh_id: &str,
        label: &str,
        connected: bool,
    ) -> super::super::sessions::SessionReport {
        super::super::sessions::SessionReport {
            id: id.into(),
            connection_id: "c1".into(),
            ssh_session_id: ssh_id.into(),
            label: label.into(),
            server: "server".into(),
            title: None,
            cwd: None,
            connected,
            agent: None,
        }
    }
    fn device(permission: &str) -> DeviceAuth {
        DeviceAuth {
            authed: store::Authed {
                device_id: "d".into(),
                name: "phone".into(),
                permission: permission.into(),
                entry: store::ENTRY_TUNNEL.into(),
                last_seen_ms: store::now_ms(),
            },
            token_hash: "token".into(),
            ip: "127.0.0.1".parse().unwrap(),
            demand_epoch: 0,
        }
    }
    #[tokio::test]
    async fn saved_connections_only_project_public_fields_and_deny_read_only() {
        let state = testing::state("session-action-connections");
        {
            let mut config = state.config.write().await;
            config.ssh_enabled = true;
            config.ssh_connections.push(crate::config::SshConnection {
                id: "c1".into(),
                name: "工作".into(),
                host: "example.test".into(),
                encrypted_password: "SECRET_PASSWORD".into(),
                encrypted_passphrase: "SECRET_PASSPHRASE".into(),
                key_path: "SECRET_KEY_PATH".into(),
                ..Default::default()
            });
        }
        let result = connections(State(state.clone()), device(store::PERMISSION_APPROVE)).await;
        let body = axum::body::to_bytes(result.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            serde_json::json!({"connections":[{"id":"c1","name":"工作","host":"example.test","group":""}]})
        );
        assert_eq!(
            connections(State(state), device(store::PERMISSION_READ))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    #[tokio::test]
    async fn completed_creation_replays_stable_tab_without_second_event() {
        let state = testing::state("session-action-replay");
        let action = Action {
            action: ActionKind::Create,
            connection_id: Some("c1".into()),
            session_id: None,
            label: None,
        };
        let (id, _rx) = state
            .mobile
            .session_actions()
            .enqueue(
                "d:operation-0123456789".into(),
                Descriptor {
                    action,
                    token_hash: "token".into(),
                    ssh_session_id: None,
                },
            )
            .unwrap();
        state.mobile.session_actions().claim(&id).unwrap();
        state
            .mobile
            .session_actions()
            .complete(&id, Outcome::Done(Some("tab-created".into())));
        state
            .mobile
            .sessions()
            .replace(vec![report("tab-created", "ssh-new", "server", true)]);
        let result = session_action(
            State(state),
            device(store::PERMISSION_APPROVE),
            Ok(Json(Body {
                action: ActionKind::Create,
                connection_id: Some("c1".into()),
                session_id: None,
                label: None,
                operation_id: "operation-0123456789".into(),
                reconcile: false,
            })),
        )
        .await;
        assert_eq!(result.status(), StatusCode::OK);
        let body = axum::body::to_bytes(result.into_body(), 4096)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({"status":"done","sessionId":"tab-created","stateReady":true})
        );
    }
    #[tokio::test(start_paused = true)]
    async fn completed_actions_wait_for_the_delayed_session_report() {
        for kind in [
            ActionKind::Create,
            ActionKind::Reconnect,
            ActionKind::Rename,
            ActionKind::Close,
        ] {
            let sessions = super::super::sessions::Sessions::default();
            if kind != ActionKind::Create {
                sessions.replace(vec![report(
                    "t1",
                    "ssh-old",
                    "old name",
                    kind != ActionKind::Reconnect,
                )]);
            }
            let descriptor = Descriptor {
                action: Action {
                    action: kind,
                    connection_id: (kind == ActionKind::Create).then(|| "c1".into()),
                    session_id: (kind != ActionKind::Create).then(|| "t1".into()),
                    label: (kind == ActionKind::Rename).then(|| "new name".into()),
                },
                token_hash: "token".into(),
                ssh_session_id: (kind != ActionKind::Create).then(|| "ssh-old".into()),
            };
            let start = tokio::time::Instant::now();
            let (ready, ()) = tokio::join!(
                wait_for_report(&sessions, &descriptor, Some("t1"), Duration::from_secs(2)),
                async {
                    tokio::time::sleep(Duration::from_millis(350)).await;
                    sessions.replace(if kind == ActionKind::Close {
                        vec![]
                    } else {
                        vec![report(
                            "t1",
                            if kind == ActionKind::Rename {
                                "ssh-old"
                            } else {
                                "ssh-new"
                            },
                            "new name",
                            true,
                        )]
                    });
                }
            );
            assert!(ready, "{kind:?}");
            assert!(start.elapsed() >= Duration::from_millis(350));
            assert!(start.elapsed() < Duration::from_secs(2));
        }
    }
    #[tokio::test(start_paused = true)]
    async fn vanished_create_and_unchanged_reconnect_reports_are_bounded() {
        let sessions = super::super::sessions::Sessions::default();
        let mut descriptor = Descriptor {
            action: Action {
                action: ActionKind::Create,
                connection_id: Some("c1".into()),
                session_id: None,
                label: None,
            },
            token_hash: "token".into(),
            ssh_session_id: None,
        };
        let start = tokio::time::Instant::now();
        assert!(
            !wait_for_report(
                &sessions,
                &descriptor,
                Some("gone-tab"),
                Duration::from_secs(2)
            )
            .await
        );
        assert_eq!(start.elapsed(), Duration::from_secs(2));
        descriptor.action.action = ActionKind::Reconnect;
        descriptor.action.connection_id = None;
        descriptor.action.session_id = Some("t1".into());
        descriptor.ssh_session_id = Some("ssh-old".into());
        sessions.replace(vec![report("t1", "ssh-old", "server", true)]);
        assert!(!wait_for_report(&sessions, &descriptor, Some("t1"), Duration::from_secs(2)).await);
        sessions.replace(vec![report("t1", "ssh-new", "server", true)]);
        assert!(wait_for_report(&sessions, &descriptor, Some("t1"), Duration::from_secs(2)).await);
    }
    #[tokio::test(start_paused = true)]
    async fn reconnect_replay_checks_the_original_identity_without_executing_again() {
        let state = testing::state("session-action-reconnect-report");
        let (id, _rx) = state
            .mobile
            .session_actions()
            .enqueue(
                "d:operation-0123456789".into(),
                Descriptor {
                    action: Action {
                        action: ActionKind::Reconnect,
                        connection_id: None,
                        session_id: Some("t1".into()),
                        label: None,
                    },
                    token_hash: "token".into(),
                    ssh_session_id: Some("ssh-old".into()),
                },
            )
            .unwrap();
        state.mobile.session_actions().claim(&id).unwrap();
        state
            .mobile
            .session_actions()
            .complete(&id, Outcome::Done(Some("t1".into())));
        state
            .mobile
            .sessions()
            .replace(vec![report("t1", "ssh-new", "server", true)]);
        let start = tokio::time::Instant::now();
        let response = session_action(
            State(state.clone()),
            device(store::PERMISSION_APPROVE),
            Ok(Json(Body {
                action: ActionKind::Reconnect,
                connection_id: None,
                session_id: Some("t1".into()),
                label: None,
                operation_id: "operation-0123456789".into(),
                reconcile: false,
            })),
        )
        .await;
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["stateReady"], true);
        assert_eq!(start.elapsed(), Duration::ZERO);
        assert!(state.mobile.session_actions().claim(&id).is_none());
    }
    #[tokio::test]
    async fn read_only_and_invalid_actions_never_register() {
        let state = testing::state("session-action-validation");
        let body = || {
            Ok(Json(Body {
                action: ActionKind::Rename,
                connection_id: None,
                session_id: Some("t1".into()),
                label: Some("invalid\nname".into()),
                operation_id: "operation-0123456789".into(),
                reconcile: false,
            }))
        };
        assert_eq!(
            session_action(State(state.clone()), device(store::PERMISSION_READ), body())
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            session_action(State(state), device(store::PERMISSION_APPROVE), body())
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    #[tokio::test]
    async fn explicit_reconciliation_rejects_executing_and_checks_unknown_action_and_token() {
        let state = testing::state("session-action-reconcile");
        let descriptor = Descriptor {
            action: Action {
                action: ActionKind::Create,
                connection_id: Some("c1".into()),
                session_id: None,
                label: None,
            },
            token_hash: "token".into(),
            ssh_session_id: None,
        };
        let (id, _rx) = state
            .mobile
            .session_actions()
            .enqueue("d:operation-0123456789".into(), descriptor.clone())
            .unwrap();
        state.mobile.session_actions().claim(&id).unwrap();
        let body = |connection: &str| {
            Ok(Json(Body {
                action: ActionKind::Create,
                connection_id: Some(connection.into()),
                session_id: None,
                label: None,
                operation_id: "operation-0123456789".into(),
                reconcile: true,
            }))
        };
        assert_eq!(
            session_action(
                State(state.clone()),
                device(store::PERMISSION_APPROVE),
                body("c1")
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        state.mobile.session_actions().timeout(&id);
        assert_eq!(
            session_action(
                State(state.clone()),
                device(store::PERMISSION_READ),
                body("c1")
            )
            .await
            .status(),
            StatusCode::FORBIDDEN
        );
        let mut other_device = device(store::PERMISSION_APPROVE);
        other_device.token_hash = "other-token".into();
        assert_eq!(
            session_action(State(state.clone()), other_device, body("c1"))
                .await
                .status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            session_action(
                State(state.clone()),
                device(store::PERMISSION_APPROVE),
                body("c2")
            )
            .await
            .status(),
            StatusCode::CONFLICT
        );
        let response = session_action(
            State(state.clone()),
            device(store::PERMISSION_APPROVE),
            body("c1"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let response = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&response).unwrap(),
            serde_json::json!({"status":"reconciled"})
        );
        assert!(state
            .mobile
            .session_actions()
            .enqueue("d:new-operation-0123456789".into(), descriptor.clone())
            .is_ok());
        assert!(matches!(
            state
                .mobile
                .session_actions()
                .enqueue("d:operation-0123456789".into(), descriptor),
            Err(RegisterError::Replay(Outcome::Unknown))
        ));
    }
    #[tokio::test]
    async fn busy_after_refresh_includes_only_the_own_unknown_original_operation() {
        let state = testing::state("session-action-recovery");
        let descriptor = Descriptor {
            action: Action {
                action: ActionKind::Rename,
                connection_id: None,
                session_id: Some("t1".into()),
                label: Some("original".into()),
            },
            token_hash: "token".into(),
            ssh_session_id: Some("ssh-old".into()),
        };
        let (id, _rx) = state
            .mobile
            .session_actions()
            .enqueue("d:old-operation-0123456789".into(), descriptor.clone())
            .unwrap();
        state.mobile.session_actions().claim(&id).unwrap();
        let request = || {
            Ok(Json(Body {
                action: ActionKind::Rename,
                connection_id: None,
                session_id: Some("t1".into()),
                label: Some("changed after refresh".into()),
                operation_id: "new-operation-0123456789".into(),
                reconcile: false,
            }))
        };
        let response = session_action(
            State(state.clone()),
            device(store::PERMISSION_APPROVE),
            request(),
        )
        .await;
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"], "busy");
        assert!(body.get("recovery").is_none());
        state.mobile.session_actions().timeout(&id);
        let response = session_action(
            State(state.clone()),
            device(store::PERMISSION_APPROVE),
            request(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body["recovery"],
            serde_json::json!({"operationId":"old-operation-0123456789","action":"rename","sessionId":"t1","label":"original","connectionId":null})
        );
        assert!(!body.to_string().contains("ssh-old"));
        assert!(body["recovery"].get("tokenHash").is_none());
        assert!(state
            .mobile
            .session_actions()
            .reconcile("d:old-operation-0123456789", &descriptor));
        assert!(state
            .mobile
            .session_actions()
            .recovery_for("d", &descriptor)
            .is_none());
    }
}
