//! macOS 原生全屏的进出是异步的。隐藏或最小化必须在全屏 Space 退出后执行。

#[cfg(target_os = "macos")]
mod appkit;
#[cfg(target_os = "macos")]
pub use appkit::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
enum Mode {
    #[default]
    Windowed,
    Entering,
    Fullscreen,
    Exiting,
}

impl Mode {
    #[cfg(target_os = "macos")]
    fn transitioning(self) -> bool {
        matches!(self, Self::Entering | Self::Exiting)
    }
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(target_os = "macos", derive(serde::Deserialize))]
#[cfg_attr(target_os = "macos", serde(rename_all = "kebab-case"))]
pub enum Action {
    #[cfg_attr(target_os = "macos", serde(skip))]
    Hide,
    Minimize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TitlebarDoubleClick {
    Zoom,
    Minimize,
    None,
}

fn titlebar_double_click_action(value: Option<&str>, legacy_minimize: bool) -> TitlebarDoubleClick {
    match value {
        Some("Minimize") => TitlebarDoubleClick::Minimize,
        Some("None") => TitlebarDoubleClick::None,
        Some(_) => TitlebarDoubleClick::Zoom,
        None if legacy_minimize => TitlebarDoubleClick::Minimize,
        _ => TitlebarDoubleClick::Zoom,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Effect {
    Hide,
    Minimize,
    SetFullscreen(bool),
}

#[derive(Default)]
struct WindowFlow {
    mode: Mode,
    deferred: Option<Effect>,
    completed: Option<Mode>,
    timed_out: bool,
}

impl WindowFlow {
    fn request(&mut self, action: Action) -> Option<Effect> {
        if self.timed_out {
            // An explicit retry replaces the earlier request if the OS has not completed it.
            self.timed_out = false;
            self.cancel_deferred();
        }
        match action {
            Action::Hide | Action::Minimize => {
                // The first close/minimize click owns this exit, including while entering.
                self.deferred.get_or_insert(match action {
                    Action::Hide => Effect::Hide,
                    _ => Effect::Minimize,
                });
                self.after_transition()
            }
        }
    }

    fn after_transition(&mut self) -> Option<Effect> {
        self.deferred?;
        match self.mode {
            Mode::Windowed => self.deferred.take(),
            Mode::Fullscreen => {
                self.mode = Mode::Exiting;
                Some(Effect::SetFullscreen(false))
            }
            Mode::Entering | Mode::Exiting => None,
        }
    }

    fn cancel_deferred(&mut self) {
        self.deferred = None;
    }

    fn observe_start(&mut self, mode: Mode) {
        self.completed = None;
        self.timed_out = false;
        self.mode = mode;
    }

    fn observe_completion(&mut self, mode: Mode) {
        self.completed = Some(mode);
    }

    fn finish_observed(&mut self) -> Option<Effect> {
        self.mode = self.completed.take()?;
        self.timed_out = false;
        self.after_transition()
    }

    fn wait_expired(&mut self, actual: Mode) {
        // Keep the user's action for the late native completion, but allow an explicit retry.
        self.mode = actual;
        self.timed_out = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fullscreen_close_waits_for_windowed_and_only_hides_once() {
        let mut flow = WindowFlow {
            mode: Mode::Fullscreen,
            ..Default::default()
        };
        assert_eq!(
            flow.request(Action::Hide),
            Some(Effect::SetFullscreen(false))
        );
        assert_eq!(flow.mode, Mode::Exiting);
        assert_eq!(flow.request(Action::Hide), None);
        assert_eq!(flow.request(Action::Minimize), None);
        flow.mode = Mode::Windowed;
        assert_eq!(flow.after_transition(), Some(Effect::Hide));
        assert_eq!(flow.after_transition(), None);
    }

    #[test]
    fn minimize_requested_while_entering_finishes_both_transitions() {
        let mut flow = WindowFlow::default();
        flow.observe_start(Mode::Entering);
        assert_eq!(flow.request(Action::Minimize), None);
        flow.mode = Mode::Fullscreen;
        assert_eq!(flow.after_transition(), Some(Effect::SetFullscreen(false)));
        flow.mode = Mode::Windowed;
        assert_eq!(flow.after_transition(), Some(Effect::Minimize));
    }

    #[test]
    fn open_panel_supersedes_pending_hide() {
        let mut flow = WindowFlow {
            mode: Mode::Exiting,
            ..Default::default()
        };
        assert_eq!(flow.request(Action::Hide), None);
        flow.cancel_deferred();
        flow.mode = Mode::Windowed;
        assert_eq!(flow.after_transition(), None);
    }

    #[test]
    fn late_exit_after_timeout_consumes_original_action_once() {
        let mut flow = WindowFlow {
            mode: Mode::Fullscreen,
            ..Default::default()
        };
        assert_eq!(
            flow.request(Action::Hide),
            Some(Effect::SetFullscreen(false))
        );
        flow.wait_expired(Mode::Fullscreen);
        flow.observe_completion(Mode::Windowed);
        assert_eq!(flow.finish_observed(), Some(Effect::Hide));
        assert_eq!(flow.mode, Mode::Windowed);
        assert_eq!(flow.finish_observed(), None);
    }

    #[test]
    fn explicit_retry_after_timeout_can_replace_the_previous_action() {
        let mut flow = WindowFlow {
            mode: Mode::Fullscreen,
            ..Default::default()
        };
        assert_eq!(
            flow.request(Action::Hide),
            Some(Effect::SetFullscreen(false))
        );
        flow.wait_expired(Mode::Fullscreen);
        assert_eq!(
            flow.request(Action::Minimize),
            Some(Effect::SetFullscreen(false))
        );
        flow.observe_completion(Mode::Windowed);
        assert_eq!(flow.finish_observed(), Some(Effect::Minimize));
    }

    #[test]
    fn a_new_native_transition_invalidates_a_queued_completion() {
        let mut flow = WindowFlow::default();
        flow.observe_completion(Mode::Windowed);
        flow.observe_start(Mode::Entering);
        assert_eq!(flow.finish_observed(), None);
        assert_eq!(flow.mode, Mode::Entering);
    }

    #[test]
    fn windowed_minimize_and_close_are_immediate() {
        let mut flow = WindowFlow::default();
        assert_eq!(flow.request(Action::Minimize), Some(Effect::Minimize));
        assert_eq!(flow.request(Action::Hide), Some(Effect::Hide));
    }

    #[test]
    fn titlebar_double_click_uses_system_choice_and_legacy_fallback() {
        assert_eq!(
            titlebar_double_click_action(Some("Fill"), false),
            TitlebarDoubleClick::Zoom
        );
        assert_eq!(
            titlebar_double_click_action(Some("Maximize"), false),
            TitlebarDoubleClick::Zoom
        );
        assert_eq!(
            titlebar_double_click_action(Some("Minimize"), false),
            TitlebarDoubleClick::Minimize
        );
        assert_eq!(
            titlebar_double_click_action(Some("None"), true),
            TitlebarDoubleClick::None
        );
        assert_eq!(
            titlebar_double_click_action(None, true),
            TitlebarDoubleClick::Minimize
        );
        assert_eq!(
            titlebar_double_click_action(None, false),
            TitlebarDoubleClick::Zoom
        );
        assert_eq!(
            titlebar_double_click_action(Some("unknown"), true),
            TitlebarDoubleClick::Zoom
        );
    }
}
