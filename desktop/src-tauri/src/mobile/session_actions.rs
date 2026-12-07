//! 手机会话操作的单次领取与回执。异步建连不能在 HTTP 超时后被再次执行。
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

pub const ACTION_TIMEOUT: Duration = Duration::from_secs(15);
const TTL: Duration = Duration::from_secs(600);
const MAX_ACTIONS: usize = 256;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Action {
    pub action: ActionKind,
    pub connection_id: Option<String>,
    pub session_id: Option<String>,
    pub label: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ActionKind {
    Create,
    Reconnect,
    Rename,
    Close,
}

impl Action {
    fn conflicts_with(&self, other: &Self) -> bool {
        match (self.action, other.action) {
            (ActionKind::Create, ActionKind::Create) => self.connection_id == other.connection_id,
            (ActionKind::Create, _) | (_, ActionKind::Create) => false,
            _ => self.session_id == other.session_id,
        }
    }
    pub fn validate(&self) -> bool {
        let id = |value: &Option<String>| {
            value.as_ref().is_some_and(|v| {
                !v.is_empty() && v.len() <= 128 && !v.chars().any(char::is_control)
            })
        };
        match self.action {
            ActionKind::Create => {
                id(&self.connection_id) && self.session_id.is_none() && self.label.is_none()
            }
            ActionKind::Reconnect | ActionKind::Close => {
                id(&self.session_id) && self.connection_id.is_none() && self.label.is_none()
            }
            ActionKind::Rename => {
                id(&self.session_id)
                    && self.connection_id.is_none()
                    && self.label.as_ref().is_some_and(|v| {
                        v.chars().count() <= 64 && !v.chars().any(char::is_control)
                    })
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Done(Option<String>),
    Refused(String),
    Unknown,
}
#[derive(Debug)]
pub enum RegisterError {
    Replay(Outcome),
    Conflict,
    Busy,
}
#[derive(Clone)]
pub struct Descriptor {
    pub action: Action,
    pub token_hash: String,
    pub ssh_session_id: Option<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub operation_id: String,
    #[serde(flatten)]
    pub action: Action,
}
enum Phase {
    Pending,
    Executing,
    Finished(Outcome),
}
struct Entry {
    key: String,
    descriptor: Descriptor,
    created: Instant,
    phase: Phase,
    reconciled: bool,
    tx: Option<oneshot::Sender<Outcome>>,
}
#[derive(Default)]
struct Inner {
    seq: u64,
    entries: HashMap<String, Entry>,
}
#[derive(Default)]
pub struct Actions {
    inner: Mutex<Inner>,
}

impl Actions {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }
    pub fn enqueue(
        &self,
        key: String,
        descriptor: Descriptor,
    ) -> Result<(String, oneshot::Receiver<Outcome>), RegisterError> {
        let mut inner = self.lock();
        inner.entries.retain(|_, e| {
            matches!(
                e.phase,
                Phase::Executing | Phase::Finished(Outcome::Unknown)
            ) || e.created.elapsed() < TTL
        });
        if let Some(e) = inner.entries.values().find(|e| e.key == key) {
            if e.descriptor.action != descriptor.action
                || e.descriptor.token_hash != descriptor.token_hash
            {
                return Err(RegisterError::Conflict);
            }
            return Err(match &e.phase {
                Phase::Finished(outcome) => RegisterError::Replay(outcome.clone()),
                _ => RegisterError::Busy,
            });
        }
        if inner.entries.len() >= MAX_ACTIONS
            || inner.entries.values().any(|e| {
                e.descriptor.token_hash == descriptor.token_hash
                    && !e.reconciled
                    // Keep an uncertain operation reserved without freezing unrelated sessions.
                    && e.descriptor.action.conflicts_with(&descriptor.action)
                    && !matches!(
                        e.phase,
                        Phase::Finished(Outcome::Done(_) | Outcome::Refused(_))
                    )
            })
        {
            return Err(RegisterError::Busy);
        }
        inner.seq += 1;
        let id = format!("sa{}", inner.seq);
        let (tx, rx) = oneshot::channel();
        inner.entries.insert(
            id.clone(),
            Entry {
                key,
                descriptor,
                created: Instant::now(),
                phase: Phase::Pending,
                reconciled: false,
                tx: Some(tx),
            },
        );
        Ok((id, rx))
    }
    pub fn descriptor(&self, id: &str) -> Option<Descriptor> {
        self.lock().entries.get(id).map(|e| e.descriptor.clone())
    }
    pub fn descriptor_for_key(&self, key: &str) -> Option<Descriptor> {
        self.lock()
            .entries
            .values()
            .find(|e| e.key == key)
            .map(|e| e.descriptor.clone())
    }
    pub fn reconcile(&self, key: &str, descriptor: &Descriptor) -> bool {
        let mut inner = self.lock();
        let Some(entry) = inner.entries.values_mut().find(|e| e.key == key) else {
            return false;
        };
        if entry.descriptor.action != descriptor.action
            || entry.descriptor.token_hash != descriptor.token_hash
            || !matches!(entry.phase, Phase::Finished(Outcome::Unknown))
        {
            return false;
        }
        // Release only target exclusion. The original unknown receipt stays non-executable,
        // and a late desktop acknowledgement can still settle it.
        entry.reconciled = true;
        true
    }
    pub fn recovery_for(&self, device_id: &str, descriptor: &Descriptor) -> Option<Recovery> {
        self.lock().entries.values().find_map(|entry| {
            let (owner, operation_id) = entry.key.split_once(':')?;
            (owner == device_id
                && entry.descriptor.token_hash == descriptor.token_hash
                && !entry.reconciled
                && matches!(entry.phase, Phase::Finished(Outcome::Unknown))
                && entry.descriptor.action.conflicts_with(&descriptor.action))
            .then(|| Recovery {
                operation_id: operation_id.into(),
                action: entry.descriptor.action.clone(),
            })
        })
    }
    pub fn claim(&self, id: &str) -> Option<Action> {
        let mut inner = self.lock();
        let e = inner.entries.get_mut(id)?;
        if !matches!(e.phase, Phase::Pending) {
            return None;
        }
        if e.created.elapsed() >= ACTION_TIMEOUT || e.tx.as_ref().is_none_or(|tx| tx.is_closed()) {
            Self::finish(e, Outcome::Refused("请求已过期，未执行".into()));
            return None;
        }
        e.phase = Phase::Executing;
        Some(e.descriptor.action.clone())
    }
    pub fn complete(&self, id: &str, outcome: Outcome) -> bool {
        let mut inner = self.lock();
        let Some(e) = inner.entries.get_mut(id) else {
            return false;
        };
        if !matches!(
            e.phase,
            Phase::Executing | Phase::Finished(Outcome::Unknown)
        ) {
            return false;
        }
        Self::finish(e, outcome);
        true
    }
    pub fn refuse(&self, id: &str, message: &str) {
        if let Some(e) = self.lock().entries.get_mut(id) {
            if matches!(e.phase, Phase::Pending) {
                Self::finish(e, Outcome::Refused(message.into()));
            }
        }
    }
    pub fn timeout(&self, id: &str) -> Outcome {
        let mut inner = self.lock();
        let Some(e) = inner.entries.get_mut(id) else {
            return Outcome::Refused("请求不存在".into());
        };
        let outcome = match &e.phase {
            Phase::Pending => Outcome::Refused("电脑未响应，未执行".into()),
            Phase::Executing => Outcome::Unknown,
            Phase::Finished(outcome) => outcome.clone(),
        };
        Self::finish(e, outcome.clone());
        outcome
    }
    pub fn cancel_pending(&self) {
        for e in self.lock().entries.values_mut() {
            if matches!(e.phase, Phase::Pending) {
                Self::finish(e, Outcome::Refused("手机连接已停止，未执行".into()));
            }
        }
    }
    fn finish(e: &mut Entry, outcome: Outcome) {
        e.phase = Phase::Finished(outcome.clone());
        if let Some(tx) = e.tx.take() {
            let _ = tx.send(outcome);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn descriptor() -> Descriptor {
        Descriptor {
            action: Action {
                action: ActionKind::Create,
                connection_id: Some("c1".into()),
                session_id: None,
                label: None,
            },
            token_hash: "token".into(),
            ssh_session_id: None,
        }
    }
    #[test]
    fn creation_is_claimed_once_and_replayed() {
        let actions = Actions::default();
        let d = descriptor();
        let (id, _rx) = actions.enqueue("one".into(), d.clone()).unwrap();
        assert!(actions.claim(&id).is_some());
        assert!(actions.claim(&id).is_none());
        assert!(actions.complete(&id, Outcome::Done(Some("tab-1".into()))));
        assert!(
            matches!(actions.enqueue("one".into(), d), Err(RegisterError::Replay(Outcome::Done(Some(id)))) if id == "tab-1")
        );
    }
    #[test]
    fn pending_timeout_never_executes_but_started_timeout_can_settle_late() {
        let actions = Actions::default();
        let (id, _rx) = actions.enqueue("one".into(), descriptor()).unwrap();
        assert!(matches!(actions.timeout(&id), Outcome::Refused(_)));
        assert!(actions.claim(&id).is_none());
        let (id, _rx) = actions.enqueue("two".into(), descriptor()).unwrap();
        actions.claim(&id).unwrap();
        assert_eq!(actions.timeout(&id), Outcome::Unknown);
        assert!(matches!(
            actions.enqueue("three".into(), descriptor()),
            Err(RegisterError::Busy)
        ));
        assert!(actions.complete(&id, Outcome::Done(Some("tab-2".into()))));
        assert!(actions.enqueue("three".into(), descriptor()).is_ok());
    }
    #[test]
    fn unknown_creation_only_blocks_the_same_connection_and_keeps_original_receipt() {
        let actions = Actions::default();
        let (id, _rx) = actions.enqueue("one".into(), descriptor()).unwrap();
        actions.claim(&id).unwrap();
        assert_eq!(actions.timeout(&id), Outcome::Unknown);
        actions.lock().entries.get_mut(&id).unwrap().created = Instant::now() - TTL;
        let mut other = descriptor();
        other.action.connection_id = Some("c2".into());
        assert!(actions.enqueue("other".into(), other).is_ok());
        assert!(actions
            .enqueue(
                "rename".into(),
                session_descriptor(ActionKind::Rename, "t1")
            )
            .is_ok());
        assert!(matches!(
            actions.enqueue("different-number".into(), descriptor()),
            Err(RegisterError::Busy)
        ));
        assert!(matches!(
            actions.enqueue("one".into(), descriptor()),
            Err(RegisterError::Replay(Outcome::Unknown))
        ));
        assert!(actions.claim(&id).is_none());
    }
    fn session_descriptor(action: ActionKind, session: &str) -> Descriptor {
        Descriptor {
            action: Action {
                action,
                connection_id: None,
                session_id: Some(session.into()),
                label: (action == ActionKind::Rename).then(|| "new name".into()),
            },
            token_hash: "token".into(),
            ssh_session_id: Some(format!("ssh-{session}")),
        }
    }
    #[test]
    fn active_and_unknown_session_actions_only_block_the_same_stable_tab() {
        let actions = Actions::default();
        let (id, _rx) = actions
            .enqueue(
                "reconnect".into(),
                session_descriptor(ActionKind::Reconnect, "t1"),
            )
            .unwrap();
        assert!(matches!(
            actions.enqueue(
                "same-pending".into(),
                session_descriptor(ActionKind::Close, "t1")
            ),
            Err(RegisterError::Busy)
        ));
        assert!(actions
            .enqueue(
                "different-rename".into(),
                session_descriptor(ActionKind::Rename, "t2")
            )
            .is_ok());
        actions.claim(&id).unwrap();
        assert_eq!(actions.timeout(&id), Outcome::Unknown);
        assert!(actions
            .enqueue(
                "different-close".into(),
                session_descriptor(ActionKind::Close, "t3")
            )
            .is_ok());
        let mut replaced = session_descriptor(ActionKind::Close, "t1");
        replaced.ssh_session_id = Some("replacement-ssh-id".into());
        assert!(matches!(
            actions.enqueue("same-unknown".into(), replaced),
            Err(RegisterError::Busy)
        ));
        assert!(actions.complete(&id, Outcome::Done(Some("t1".into()))));
        assert!(actions
            .enqueue(
                "settled".into(),
                session_descriptor(ActionKind::Close, "t1")
            )
            .is_ok());
    }
    #[test]
    fn operation_cannot_change_target_or_execute_after_receiver_disappears() {
        let actions = Actions::default();
        let (id, rx) = actions.enqueue("one".into(), descriptor()).unwrap();
        let mut changed = descriptor();
        changed.action.connection_id = Some("c2".into());
        assert!(matches!(
            actions.enqueue("one".into(), changed),
            Err(RegisterError::Conflict)
        ));
        drop(rx);
        assert!(actions.claim(&id).is_none());
    }
    #[test]
    fn reconciliation_only_releases_unknown_target_and_keeps_old_receipt() {
        let actions = Actions::default();
        let d = descriptor();
        let (id, _rx) = actions.enqueue("one".into(), d.clone()).unwrap();
        assert!(!actions.reconcile("one", &d));
        actions.claim(&id).unwrap();
        assert!(!actions.reconcile("one", &d));
        assert_eq!(actions.timeout(&id), Outcome::Unknown);
        let mut changed = d.clone();
        changed.token_hash = "other-token".into();
        assert!(!actions.reconcile("one", &changed));
        changed = d.clone();
        changed.action.connection_id = Some("different-connection".into());
        assert!(!actions.reconcile("one", &changed));
        assert!(actions.reconcile("one", &d));
        assert!(actions.enqueue("two".into(), d.clone()).is_ok());
        assert!(matches!(
            actions.enqueue("one".into(), d),
            Err(RegisterError::Replay(Outcome::Unknown))
        ));
        assert!(actions.claim(&id).is_none());
        assert!(actions.complete(&id, Outcome::Done(Some("late-tab".into()))));
        assert!(!actions.reconcile("one", &descriptor()));
    }
    #[test]
    fn recovery_only_exposes_same_device_token_unknown_conflicts_until_reconciled() {
        let actions = Actions::default();
        let d = session_descriptor(ActionKind::Rename, "t1");
        let (id, _rx) = actions
            .enqueue("phone:old-operation".into(), d.clone())
            .unwrap();
        let mut request = session_descriptor(ActionKind::Rename, "t1");
        request.action.label = Some("changed after page refresh".into());
        assert!(actions.recovery_for("phone", &request).is_none());
        actions.claim(&id).unwrap();
        assert!(actions.recovery_for("phone", &request).is_none());
        actions.timeout(&id);
        let recovery = actions.recovery_for("phone", &request).unwrap();
        assert_eq!(recovery.operation_id, "old-operation");
        assert_eq!(recovery.action, d.action);
        assert!(actions.recovery_for("another-phone", &request).is_none());
        request.token_hash = "another-token".into();
        assert!(actions.recovery_for("phone", &request).is_none());
        request = session_descriptor(ActionKind::Close, "t2");
        assert!(actions.recovery_for("phone", &request).is_none());
        assert!(actions.reconcile("phone:old-operation", &d));
        assert!(actions.recovery_for("phone", &d).is_none());
    }
    #[test]
    fn action_shape_and_labels_are_bounded() {
        let mut a = descriptor().action;
        assert!(a.validate());
        a.label = Some("ignored".into());
        assert!(!a.validate());
        a = Action {
            action: ActionKind::Rename,
            session_id: Some("t1".into()),
            connection_id: None,
            label: Some("".into()),
        };
        assert!(a.validate());
        a.label = Some("x\n".into());
        assert!(!a.validate());
        a.label = Some("字".repeat(65));
        assert!(!a.validate());
    }
}
