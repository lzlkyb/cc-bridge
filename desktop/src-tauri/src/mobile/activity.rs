//! Bounded, in-memory transition journal. Snapshot owners serialize observe/read/clear.
use std::collections::VecDeque;

use serde::Serialize;

use super::sessions::SessionReport;

const CAPACITY: usize = 64;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Event {
    pub id: u64,
    pub session_id: String,
    pub kind: Kind,
    pub label: String,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Approval,
    Completed,
    Disconnected,
}

#[derive(Debug, Serialize)]
pub(super) struct Page {
    pub epoch: String,
    pub cursor: u64,
    pub events: Vec<Event>,
    pub truncated: bool,
}

pub(super) struct Activity {
    epoch: String,
    cursor: u64,
    initialized: bool,
    events: VecDeque<Event>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            epoch: uuid::Uuid::new_v4().to_string(),
            cursor: 0,
            initialized: false,
            events: VecDeque::new(),
        }
    }
}

fn approval(report: &SessionReport) -> bool {
    report.connected
        && report
            .agent
            .as_ref()
            .is_some_and(|a| a.state == "blocked" && a.kind.as_deref() == Some("permission"))
}

fn agent_state(report: &SessionReport) -> Option<&str> {
    report.agent.as_ref().map(|a| a.state.as_str())
}

impl Activity {
    pub(super) fn observe(&mut self, old: &[SessionReport], new: &[SessionReport], at: i64) {
        if !self.initialized {
            self.initialized = true;
            return;
        }
        for report in new {
            let previous = old.iter().find(|p| p.id == report.id);
            let same_identity = previous.is_some_and(|p| p.ssh_session_id == report.ssh_session_id);
            let new_approval = approval(report) && previous.is_none_or(|p| {
                !same_identity || !approval(p) || matches!((p.agent.as_ref().and_then(|a| a.approval_id.as_ref()), report.agent.as_ref().and_then(|a| a.approval_id.as_ref())), (Some(a), Some(b)) if a != b)
            });
            if new_approval {
                self.append(report, Kind::Approval, at);
            }
            if let Some(previous) =
                previous.filter(|_| same_identity && !report.ssh_session_id.is_empty())
            {
                if previous.connected && !report.connected {
                    self.append(report, Kind::Disconnected, at);
                } else if previous.connected
                    && report.connected
                    && agent_state(previous) == Some("working")
                    && agent_state(report) == Some("idle")
                {
                    self.append(report, Kind::Completed, at);
                }
            }
        }
    }

    fn append(&mut self, report: &SessionReport, kind: Kind, at: i64) {
        self.cursor += 1;
        self.events.push_back(Event {
            id: self.cursor,
            session_id: report.id.clone(),
            kind,
            label: report.label.clone(),
            at,
        });
        if self.events.len() > CAPACITY {
            self.events.pop_front();
        }
    }

    pub(super) fn page(&self, after: Option<u64>, epoch: Option<&str>) -> Page {
        let valid_epoch = epoch == Some(self.epoch.as_str());
        let valid_after = after.filter(|after| *after <= self.cursor);
        let events = if valid_epoch {
            valid_after
                .map(|after| {
                    self.events
                        .iter()
                        .filter(|event| event.id > after)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let truncated = valid_epoch
            && after.is_some_and(|after| {
                after > self.cursor
                    || self
                        .events
                        .front()
                        .is_some_and(|first| after < first.id.saturating_sub(1))
            });
        Page {
            epoch: self.epoch.clone(),
            cursor: self.cursor,
            events,
            truncated,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mobile::sessions::{AgentReport, Sessions};

    fn report(id: &str, state: &str) -> SessionReport {
        SessionReport {
            id: id.into(),
            connection_id: "c1".into(),
            ssh_session_id: format!("ssh-{id}"),
            label: "工作终端".into(),
            server: "server".into(),
            title: None,
            cwd: None,
            connected: true,
            agent: Some(AgentReport {
                state: state.into(),
                kind: (state == "blocked").then(|| "permission".into()),
                app: None,
                title: None,
                msg: Some("PRIVATE_COMMAND".into()),
                progress: None,
                approval_id: Some("approval-1".into()),
            }),
        }
    }

    #[test]
    fn first_report_is_baseline_but_later_new_permission_session_is_an_event() {
        let mut activity = Activity::default();
        let first = report("t1", "blocked");
        activity.observe(&[], std::slice::from_ref(&first), 1);
        assert_eq!(activity.cursor, 0);
        let second = report("t2", "blocked");
        activity.observe(std::slice::from_ref(&first), &[first.clone(), second], 2);
        assert_eq!(activity.events.len(), 1);
        assert_eq!(activity.events[0].kind, Kind::Approval);
        assert_eq!(activity.events[0].session_id, "t2");
        assert_eq!(activity.events[0].at, 2);
    }

    #[test]
    fn idle_additions_renames_metadata_and_removals_do_not_create_events() {
        let mut activity = Activity::default();
        activity.observe(&[], &[], 1);
        let original = report("t1", "idle");
        activity.observe(&[], std::slice::from_ref(&original), 2);
        let mut edited = original.clone();
        edited.label = "renamed".into();
        edited.title = Some("updated".into());
        edited.cwd = Some("/tmp".into());
        edited.agent.as_mut().unwrap().progress = Some(90.0);
        activity.observe(&[original], std::slice::from_ref(&edited), 3);
        activity.observe(&[edited], &[], 4);
        assert!(activity.events.is_empty());
    }

    #[test]
    fn confirmed_completion_and_disconnect_are_distinct_and_reconnect_is_not_completion() {
        let mut activity = Activity::default();
        let working = report("t1", "working");
        activity.observe(&[], std::slice::from_ref(&working), 1);
        let mut idle = report("t1", "idle");
        idle.ssh_session_id = "reconnected".into();
        activity.observe(
            std::slice::from_ref(&working),
            std::slice::from_ref(&idle),
            2,
        );
        assert!(activity.events.is_empty());
        idle.ssh_session_id = working.ssh_session_id.clone();
        activity.observe(&[working], std::slice::from_ref(&idle), 3);
        let mut disconnected = idle.clone();
        disconnected.connected = false;
        activity.observe(&[idle], std::slice::from_ref(&disconnected), 4);
        activity.observe(
            std::slice::from_ref(&disconnected),
            std::slice::from_ref(&disconnected),
            5,
        );
        assert_eq!(
            activity.events.iter().map(|e| e.kind).collect::<Vec<_>>(),
            [Kind::Completed, Kind::Disconnected]
        );
    }

    #[test]
    fn approvals_only_repeat_for_a_new_confirmed_request_or_identity() {
        let mut activity = Activity::default();
        let idle = report("t1", "idle");
        activity.observe(&[], std::slice::from_ref(&idle), 1);
        let first = report("t1", "blocked");
        activity.observe(&[idle], std::slice::from_ref(&first), 2);
        activity.observe(
            std::slice::from_ref(&first),
            std::slice::from_ref(&first),
            3,
        );
        let mut second = first.clone();
        second.agent.as_mut().unwrap().approval_id = Some("approval-2".into());
        activity.observe(&[first], std::slice::from_ref(&second), 4);
        let mut third = second.clone();
        third.ssh_session_id = "new-ssh".into();
        activity.observe(&[second], &[third], 5);
        assert_eq!(activity.events.len(), 3);
        assert!(activity.events.iter().all(|e| e.kind == Kind::Approval));
    }

    #[test]
    fn legacy_empty_ssh_identity_cannot_confirm_completion_or_repeat_identical_approval() {
        let mut activity = Activity::default();
        let mut working = report("t1", "working");
        working.ssh_session_id.clear();
        activity.observe(&[], std::slice::from_ref(&working), 1);
        let mut idle = report("t1", "idle");
        idle.ssh_session_id.clear();
        activity.observe(&[working], std::slice::from_ref(&idle), 2);
        let mut blocked = report("t1", "blocked");
        blocked.ssh_session_id.clear();
        activity.observe(&[idle], std::slice::from_ref(&blocked), 3);
        activity.observe(
            std::slice::from_ref(&blocked),
            std::slice::from_ref(&blocked),
            4,
        );
        assert_eq!(activity.events.len(), 1);
    }

    #[test]
    fn bounded_log_and_cursor_edges_never_replay_on_an_invalid_baseline() {
        let mut activity = Activity::default();
        let working = report("t1", "working");
        let idle = report("t1", "idle");
        activity.observe(&[], std::slice::from_ref(&working), 0);
        for n in 1..=70 {
            activity.observe(
                std::slice::from_ref(&working),
                std::slice::from_ref(&idle),
                n,
            );
        }
        let epoch = activity.epoch.clone();
        let page = activity.page(Some(0), Some(&epoch));
        assert_eq!(page.events.len(), CAPACITY);
        assert_eq!(page.cursor, 70);
        assert!(page.truncated);
        assert_eq!(page.events.first().unwrap().id, 7);
        assert!(!activity.page(Some(6), Some(&epoch)).truncated);
        assert!(activity.page(Some(5), Some(&epoch)).truncated);
        assert_eq!(activity.page(Some(69), Some(&epoch)).events[0].id, 70);
        assert!(activity.page(Some(70), Some(&epoch)).events.is_empty());
        assert!(activity.page(Some(71), Some(&epoch)).events.is_empty());
        assert!(activity.page(Some(71), Some(&epoch)).truncated);
        for page in [
            activity.page(None, None),
            activity.page(None, Some(&epoch)),
            activity.page(Some(0), Some("old-epoch")),
            activity.page(Some(0), None),
        ] {
            assert!(page.events.is_empty());
            assert!(!page.truncated);
            assert_eq!(page.cursor, 70);
        }
    }

    #[test]
    fn sessions_clear_changes_epoch_and_first_new_snapshot_is_a_sanitized_baseline() {
        let sessions = Sessions::default();
        sessions.replace(vec![]);
        let old = sessions.state_view(None, None).1;
        let mut blocked = report("t1", "blocked");
        blocked.label = "字".repeat(250);
        sessions.replace(vec![blocked.clone()]);
        let page = sessions.state_view(Some(0), Some(&old.epoch)).1;
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].label.chars().count(), 200);
        let body = serde_json::to_value(&page.events[0]).unwrap();
        assert_eq!(body.as_object().unwrap().len(), 5);
        let json = body.to_string();
        assert!(!json.contains("PRIVATE_COMMAND"));
        assert!(!json.contains("ssh-t1"));
        assert!(!json.contains("approval-1"));
        sessions.clear();
        sessions.replace(vec![blocked]);
        let (reports, fresh, _) = sessions.state_view(Some(page.cursor), Some(&page.epoch));
        assert_eq!(reports.len(), 1);
        assert_ne!(fresh.epoch, page.epoch);
        assert_eq!(fresh.cursor, 0);
        assert!(fresh.events.is_empty());
    }

    #[test]
    fn concurrent_duplicate_reports_append_one_event_with_a_consistent_snapshot() {
        let sessions = std::sync::Arc::new(Sessions::default());
        sessions.replace(vec![]);
        let epoch = sessions.state_view(None, None).1.epoch;
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let sessions = sessions.clone();
                std::thread::spawn(move || sessions.replace(vec![report("t1", "blocked")]))
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        let (reports, page, _) = sessions.state_view(Some(0), Some(&epoch));
        assert_eq!(reports.len(), 1);
        assert_eq!(page.cursor, 1);
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].session_id, reports[0].id);
    }
}
