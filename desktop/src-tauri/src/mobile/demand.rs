//! 手机实际查看产生的短租约。无人访问时没有循环计时器，也不要求桌面探测需求。

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::Notify;

const LEASE: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DemandSnapshot {
    pub enabled: bool,
    pub sessions: bool,
    pub terminal_ids: Vec<String>,
    pub revision: u64,
}

#[derive(Default)]
struct Leases {
    snapshot: DemandSnapshot,
    epoch: u64,
    sessions: HashMap<String, Instant>,
    terminals: HashMap<(String, String), Instant>,
    worker: bool,
}

impl Leases {
    fn refresh(&mut self, now: Instant) -> bool {
        self.sessions.retain(|_, until| *until > now);
        self.terminals.retain(|_, until| *until > now);
        let ids: BTreeSet<_> = self.terminals.keys().map(|(_, id)| id.clone()).collect();
        let sessions = self.snapshot.enabled && (!self.sessions.is_empty() || !ids.is_empty());
        let terminal_ids: Vec<_> = ids.into_iter().collect();
        if self.snapshot.sessions == sessions && self.snapshot.terminal_ids == terminal_ids {
            return false;
        }
        self.snapshot.sessions = sessions;
        self.snapshot.terminal_ids = terminal_ids;
        self.snapshot.revision += 1;
        true
    }

    fn next_expiry(&self) -> Option<Instant> {
        self.sessions
            .values()
            .chain(self.terminals.values())
            .copied()
            .min()
    }
}

#[derive(Default)]
struct Shared {
    leases: Mutex<Leases>,
    wake: Notify,
    screens: Option<(Arc<super::frame::Frames>, Arc<super::history::History>)>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Leases> {
        self.leases.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn publish(&self, snapshot: &DemandSnapshot) {
        if snapshot.terminal_ids.is_empty() {
            if let Some((frames, history)) = &self.screens {
                frames.clear();
                history.clear();
            }
        }
        super::notify_demand(snapshot);
    }
}

#[derive(Default)]
pub struct Demand(Arc<Shared>);

impl Demand {
    pub fn epoch(&self) -> u64 {
        self.0.lock().epoch
    }

    pub fn with_screens(
        frames: Arc<super::frame::Frames>,
        history: Arc<super::history::History>,
    ) -> Self {
        Self(Arc::new(Shared {
            screens: Some((frames, history)),
            ..Default::default()
        }))
    }

    pub fn snapshot(&self) -> DemandSnapshot {
        let mut leases = self.0.lock();
        if leases.refresh(Instant::now()) {
            self.0.publish(&leases.snapshot);
        }
        leases.snapshot.clone()
    }

    pub fn set_enabled(&self, enabled: bool) {
        let mut leases = self.0.lock();
        if leases.snapshot.enabled == enabled {
            return;
        }
        leases.snapshot.enabled = enabled;
        leases.epoch += 1;
        leases.snapshot.revision += 1;
        if !enabled {
            leases.sessions.clear();
            leases.terminals.clear();
        }
        leases.refresh(Instant::now());
        self.0.publish(&leases.snapshot);
        self.0.wake.notify_one();
    }

    pub fn note_sessions(&self, device: &str, epoch: u64) {
        self.note(device, None, epoch);
    }

    pub fn note_terminal(&self, device: &str, terminal: &str, epoch: u64) {
        self.note(device, Some(terminal), epoch);
    }

    fn note(&self, device: &str, terminal: Option<&str>, epoch: u64) {
        let mut leases = self.0.lock();
        if !leases.snapshot.enabled || leases.epoch != epoch {
            return;
        }
        let now = Instant::now();
        let until = now + LEASE;
        if let Some(terminal) = terminal {
            leases
                .terminals
                .insert((device.to_owned(), terminal.to_owned()), until);
        } else {
            leases.sessions.insert(device.to_owned(), until);
        }
        if leases.refresh(now) {
            self.0.publish(&leases.snapshot);
        }
        if !leases.worker {
            leases.worker = true;
            let weak = Arc::downgrade(&self.0);
            // 仅首个租约启动一个任务；续租不新建计时器，末租约过期后任务退出。
            tauri::async_runtime::spawn(async move {
                while let Some(shared) = weak.upgrade() {
                    let next = {
                        let mut leases = shared.lock();
                        if leases.refresh(Instant::now()) {
                            shared.publish(&leases.snapshot);
                        }
                        let next = leases.next_expiry();
                        if next.is_none() {
                            leases.worker = false;
                        }
                        next
                    };
                    let Some(next) = next else { break };
                    tokio::select! {
                        _ = tokio::time::sleep(next.saturating_duration_since(Instant::now())) => {}
                        _ = shared.wake.notified() => {}
                    }
                }
            });
        }
    }

    pub fn revoke(&self, device: &str) {
        let mut leases = self.0.lock();
        // 鉴权与处理器之间有 await。撤销后，所有旧鉴权请求均不得再唤醒采样；
        // 其他设备的现有租约保留，其下一次请求会拿到新代次。
        leases.epoch += 1;
        leases.sessions.remove(device);
        leases.terminals.retain(|(owner, _), _| owner != device);
        if leases.refresh(Instant::now()) {
            self.0.publish(&leases.snapshot);
        }
        self.0.wake.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_and_enabled_without_requests_have_no_worker() {
        let demand = Demand::default();
        demand.note_terminal("a", "t1", demand.epoch());
        assert_eq!(demand.snapshot(), DemandSnapshot::default());
        demand.set_enabled(true);
        assert!(demand.snapshot().enabled);
        assert!(!demand.0.lock().worker);
        assert!(demand.0.lock().next_expiry().is_none());
    }

    #[test]
    fn renewals_do_not_change_revision_and_expiry_stops_demand() {
        let now = Instant::now();
        let mut leases = Leases::default();
        leases.snapshot.enabled = true;
        leases.sessions.insert("a".into(), now + LEASE);
        assert!(leases.refresh(now));
        let revision = leases.snapshot.revision;
        leases.sessions.insert("a".into(), now + LEASE + LEASE);
        assert!(!leases.refresh(now + LEASE));
        assert_eq!(leases.snapshot.revision, revision);
        assert!(leases.refresh(now + LEASE + LEASE));
        assert!(!leases.snapshot.sessions);
        assert_eq!(leases.next_expiry(), None);
    }

    #[test]
    fn terminal_union_keeps_another_device_after_revocation() {
        let now = Instant::now();
        let mut leases = Leases::default();
        leases.snapshot.enabled = true;
        for (device, id) in [("a", "t2"), ("b", "t1"), ("b", "t2")] {
            leases
                .terminals
                .insert((device.into(), id.into()), now + LEASE);
        }
        assert!(leases.refresh(now));
        assert_eq!(leases.snapshot.terminal_ids, ["t1", "t2"]);
        let demand = Demand(Arc::new(Shared {
            leases: Mutex::new(leases),
            wake: Notify::new(),
            screens: None,
        }));
        demand.revoke("a");
        assert_eq!(demand.snapshot().terminal_ids, ["t1", "t2"]);
        demand.revoke("b");
        assert!(!demand.snapshot().sessions);
        assert!(demand.snapshot().terminal_ids.is_empty());
    }

    #[test]
    fn stop_clears_all_leases() {
        let mut leases = Leases::default();
        leases.snapshot.enabled = true;
        leases
            .terminals
            .insert(("a".into(), "t1".into()), Instant::now() + LEASE);
        let demand = Demand(Arc::new(Shared {
            leases: Mutex::new(leases),
            wake: Notify::new(),
            screens: None,
        }));
        demand.set_enabled(false);
        let snapshot = demand.snapshot();
        assert!(!snapshot.enabled && !snapshot.sessions && snapshot.terminal_ids.is_empty());
        assert!(demand.0.lock().next_expiry().is_none());
    }

    #[tokio::test]
    async fn worker_exits_after_last_lease_and_can_restart() {
        let demand = Demand::default();
        demand.set_enabled(true);
        demand.note_sessions("a", demand.epoch());
        assert!(demand.0.lock().worker);
        let revision = demand.snapshot().revision;
        demand.note_sessions("a", demand.epoch());
        assert_eq!(demand.snapshot().revision, revision);
        demand.revoke("a");
        for _ in 0..100 {
            if !demand.0.lock().worker {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(!demand.0.lock().worker);
        demand.note_terminal("b", "t1", demand.epoch());
        assert!(demand.0.lock().worker);
        demand.set_enabled(false);
        for _ in 0..100 {
            if !demand.0.lock().worker {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(!demand.0.lock().worker);
    }

    #[tokio::test]
    async fn late_authenticated_requests_cannot_revive_revoked_or_restarted_demand() {
        let demand = Demand::default();
        demand.set_enabled(true);
        let authenticated = demand.epoch();
        demand.note_terminal("revoked", "t1", authenticated);
        demand.revoke("revoked");
        demand.note_sessions("revoked", authenticated);
        demand.note_terminal("revoked", "t1", authenticated);
        assert!(!demand.snapshot().sessions);
        let before_stop = demand.epoch();
        demand.set_enabled(false);
        demand.set_enabled(true);
        demand.note_terminal("other", "t2", before_stop);
        assert!(!demand.snapshot().sessions);
        demand.note_terminal("other", "t2", demand.epoch());
        assert_eq!(demand.snapshot().terminal_ids, ["t2"]);
        demand.set_enabled(false);
    }
}
