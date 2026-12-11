use super::{Action, Effect, Mode, WindowFlow};
use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::{
    rc::Retained,
    runtime::{NSObjectProtocol, ProtocolObject},
    MainThreadMarker,
};
use objc2_app_kit::{
    NSWindow, NSWindowButton, NSWindowDidDeminiaturizeNotification,
    NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification,
    NSWindowDidMiniaturizeNotification, NSWindowStyleMask, NSWindowWillEnterFullScreenNotification,
    NSWindowWillExitFullScreenNotification,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSNotificationName};
use std::{
    cell::RefCell,
    ptr::NonNull,
    sync::atomic::{AtomicU64, AtomicU8, Ordering},
    time::Duration,
};
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow, Wry};

const MODE_EVENT: &str = "app:mac-window-mode";
type Visibility = fn(&AppHandle, bool);
type Observer = Retained<ProtocolObject<dyn NSObjectProtocol>>;

struct Controller {
    id: u64,
    epoch: u64,
    native: Retained<NSWindow>,
    window: WebviewWindow,
    flow: WindowFlow,
    report_visibility: Visibility,
    observers: Vec<Observer>,
}

thread_local! {
    static MAIN: RefCell<Option<Controller>> = const { RefCell::new(None) };
}
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static MODE: AtomicU8 = AtomicU8::new(Mode::Windowed as u8);

impl Drop for Controller {
    fn drop(&mut self) {
        let center = NSNotificationCenter::defaultCenter();
        for observer in &self.observers {
            let token: &ProtocolObject<dyn NSObjectProtocol> = observer;
            // SAFETY: These tokens all came from this notification center.
            unsafe { center.removeObserver(token.as_ref()) };
        }
    }
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::Windowed => "windowed",
            Self::Entering => "entering",
            Self::Fullscreen => "fullscreen",
            Self::Exiting => "exiting",
        }
    }
}

pub fn is_windowed() -> bool {
    MODE.load(Ordering::Acquire) == Mode::Windowed as u8
}

pub fn configure(context: &mut tauri::Context<Wry>) {
    if let Some(main) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        main.decorations = true;
        main.title_bar_style = tauri::TitleBarStyle::Overlay;
        main.hidden_title = true;
    }
}

fn native_window(window: &WebviewWindow, _main: MainThreadMarker) -> Option<Retained<NSWindow>> {
    // SAFETY: Tauri returns this live window's NSWindow. The caller is on the AppKit thread.
    unsafe { Retained::retain(window.ns_window().ok()?.cast::<NSWindow>()) }
}

fn hide_system_buttons(window: &NSWindow) {
    for kind in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        if let Some(button) = window.standardWindowButton(kind) {
            button.setHidden(true);
        }
    }
}

fn stable_mode(window: &NSWindow) -> Mode {
    if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
        Mode::Fullscreen
    } else {
        Mode::Windowed
    }
}

fn observe(
    window: &NSWindow,
    name: &NSNotificationName,
    action: impl Fn() + Send + 'static,
) -> Observer {
    let block = RcBlock::new(move |_: NonNull<NSNotification>| action());
    // SAFETY: The observer is scoped to this window. AppKit posts its window notifications on
    // the main thread, and the block captures only Send data.
    unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(name),
            Some(window),
            None,
            &block,
        )
    }
}

fn install(window: &WebviewWindow, native: &Retained<NSWindow>, report_visibility: Visibility) {
    let already_installed = MAIN.with_borrow(|slot| {
        slot.as_ref().is_some_and(|controller| {
            Retained::as_ptr(&controller.native) == Retained::as_ptr(native)
        })
    });
    if already_installed {
        cancel_pending();
        return;
    }

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let mode = stable_mode(native);
    // SAFETY: These are the public AppKit notification constants.
    let observers = unsafe {
        vec![
            observe(native, NSWindowWillEnterFullScreenNotification, move || {
                started(id, Mode::Entering)
            }),
            observe(native, NSWindowDidEnterFullScreenNotification, move || {
                finished(id, Mode::Fullscreen)
            }),
            observe(native, NSWindowWillExitFullScreenNotification, move || {
                started(id, Mode::Exiting)
            }),
            observe(native, NSWindowDidExitFullScreenNotification, move || {
                finished(id, Mode::Windowed)
            }),
            observe(native, NSWindowDidMiniaturizeNotification, move || {
                visibility_changed(id, true)
            }),
            observe(native, NSWindowDidDeminiaturizeNotification, move || {
                visibility_changed(id, false)
            }),
        ]
    };
    MAIN.with(|slot| {
        drop(slot.replace(Some(Controller {
            id,
            epoch: 0,
            native: native.clone(),
            window: window.clone(),
            flow: WindowFlow {
                mode,
                ..Default::default()
            },
            report_visibility,
            observers,
        })));
    });
    publish_mode(window, mode);
}

pub fn show(window: &WebviewWindow, report_visibility: Visibility) {
    let window = window.clone();
    DispatchQueue::main().exec_async(move || {
        let main = MainThreadMarker::new().expect("main dispatch queue");
        if let Some(native) = native_window(&window, main) {
            install(&window, &native, report_visibility);
            hide_system_buttons(&native);
        }
        let _ = window.unminimize();
        if window.show().is_ok() {
            report_visibility(window.app_handle(), false);
        }
        let _ = window.set_focus();
    });
}

pub fn detach() {
    MAIN.with(|slot| drop(slot.take()));
    MODE.store(Mode::Windowed as u8, Ordering::Release);
}

pub fn cancel_pending() {
    MAIN.with_borrow_mut(|slot| {
        if let Some(controller) = slot {
            controller.flow.cancel_deferred();
        }
    });
}

fn publish_mode(window: &WebviewWindow, mode: Mode) {
    MODE.store(mode as u8, Ordering::Release);
    let _ = window.emit_to(EventTarget::window(window.label()), MODE_EVENT, mode.name());
}

fn visibility_changed(id: u64, hidden: bool) {
    let target = MAIN.with_borrow(|slot| {
        slot.as_ref()
            .filter(|controller| controller.id == id)
            .map(|controller| {
                (
                    controller.window.app_handle().clone(),
                    controller.report_visibility,
                )
            })
    });
    if let Some((app, report)) = target {
        report(&app, hidden);
    }
}

fn update(id: u64, change: impl FnOnce(&mut WindowFlow) -> Option<Effect>) {
    let current = MAIN.with_borrow_mut(|slot| {
        let controller = slot.as_mut().filter(|controller| controller.id == id)?;
        let previous = controller.flow.mode;
        let effect = change(&mut controller.flow);
        let mode = controller.flow.mode;
        let changed = (previous != mode).then(|| {
            controller.epoch += 1;
            (mode, controller.epoch)
        });
        Some((controller.window.clone(), changed, effect))
    });
    let Some((window, changed, effect)) = current else {
        return;
    };
    if let Some((mode, epoch)) = changed {
        publish_mode(&window, mode);
        if mode.transitioning() {
            watch_transition(id, epoch);
        }
    }
    if let Some(effect) = effect {
        execute(id, &window, effect);
    }
}

fn execute(id: u64, window: &WebviewWindow, effect: Effect) {
    let result = match effect {
        Effect::SetFullscreen(enter) => window.set_fullscreen(enter),
        Effect::Hide => window.hide().map(|()| visibility_changed(id, true)),
        Effect::Minimize => window.minimize(),
        Effect::ToggleMaximize => window.is_maximized().and_then(|maximized| {
            if maximized {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }),
    };
    if let Err(error) = result {
        log::warn!("macOS main window {effect:?} failed: {error}");
    }
}

fn started(id: u64, mode: Mode) {
    update(id, |flow| {
        flow.observe_start(mode);
        None
    });
}

fn finished(id: u64, mode: Mode) {
    // Record the notification immediately. The watchdog must not run ahead of a completion
    // whose AppKit delegate is still restoring the window on this run-loop turn.
    MAIN.with_borrow_mut(|slot| {
        if let Some(controller) = slot.as_mut().filter(|controller| controller.id == id) {
            controller.flow.observe_completion(mode);
        }
    });
    // Let Tao's NSWindow delegate restore the style and normal frame before hiding or minimizing.
    DispatchQueue::main().exec_async(move || {
        let native = MAIN.with_borrow(|slot| {
            slot.as_ref()
                .filter(|controller| controller.id == id && controller.flow.completed.is_some())
                .map(|controller| controller.native.clone())
        });
        if let Some(native) = native {
            hide_system_buttons(&native);
        }
        update(id, WindowFlow::finish_observed);
    });
}

fn watch_transition(id: u64, epoch: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(6)).await;
        DispatchQueue::main().exec_async(move || {
            let current = MAIN.with_borrow(|slot| {
                slot.as_ref()
                    .filter(|controller| {
                        controller.id == id
                            && controller.epoch == epoch
                            && controller.flow.completed.is_none()
                    })
                    .map(|controller| (controller.native.clone(), controller.window.clone()))
            });
            if let Some((native, window)) = current {
                // Tao clears fullscreen in its did-exit delegate. The style mask alone may
                // have changed while the window is still leaving the native fullscreen Space.
                let mode = if window.is_fullscreen().unwrap_or(true) {
                    Mode::Fullscreen
                } else {
                    stable_mode(&native)
                };
                update(id, |flow| {
                    flow.wait_expired(mode);
                    None
                });
                let _ = window.emit("app:mac-window-transition-delayed", ());
                log::warn!("macOS main window fullscreen transition did not complete");
            }
        });
    });
}

fn dispatch_action(action: Action) {
    DispatchQueue::main().exec_async(move || {
        let id = MAIN.with_borrow(|slot| slot.as_ref().map(|controller| controller.id));
        if let Some(id) = id {
            update(id, |flow| flow.request(action));
        }
    });
}

pub fn hide() {
    dispatch_action(Action::Hide);
}

#[tauri::command]
pub fn mac_main_window_action(window: WebviewWindow, action: Action) {
    if window.label() == "main" {
        dispatch_action(action);
    }
}

#[tauri::command]
pub fn mac_main_window_mode() -> &'static str {
    match MODE.load(Ordering::Acquire) {
        x if x == Mode::Entering as u8 => Mode::Entering,
        x if x == Mode::Fullscreen as u8 => Mode::Fullscreen,
        x if x == Mode::Exiting as u8 => Mode::Exiting,
        _ => Mode::Windowed,
    }
    .name()
}
