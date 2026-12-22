use super::{Action, Effect, Mode, WindowFlow};
use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::{
    rc::Retained,
    runtime::{NSObjectProtocol, ProtocolObject},
    MainThreadMarker,
};
use objc2_app_kit::{
    NSWindow, NSWindowButton, NSWindowDidBecomeKeyNotification,
    NSWindowDidChangeBackingPropertiesNotification, NSWindowDidDeminiaturizeNotification,
    NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification,
    NSWindowDidMiniaturizeNotification, NSWindowDidResignKeyNotification,
    NSWindowDidResizeNotification, NSWindowOcclusionState, NSWindowStyleMask,
    NSWindowWillEnterFullScreenNotification, NSWindowWillExitFullScreenNotification,
};
use objc2_foundation::{
    NSNotification, NSNotificationCenter, NSNotificationName, NSPoint, NSString, NSUserDefaults,
};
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
    titlebar_height: f64,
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

/// 窗口有没有露在屏幕上。被别的窗口完全挡住、锁屏、切到别的桌面时都是 false。
pub fn is_on_screen(window: &WebviewWindow) -> bool {
    MainThreadMarker::new()
        .and_then(|main| native_window(window, main))
        .is_some_and(|native| {
            native
                .occlusionState()
                .contains(NSWindowOcclusionState::Visible)
        })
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
            observe(native, NSWindowDidResizeNotification, move || recenter(id)),
            observe(native, NSWindowDidBecomeKeyNotification, move || {
                recenter(id)
            }),
            observe(native, NSWindowDidResignKeyNotification, move || {
                recenter(id)
            }),
            observe(
                native,
                NSWindowDidChangeBackingPropertiesNotification,
                move || recenter(id),
            ),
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
            titlebar_height: 52.0,
            report_visibility,
            observers,
        })));
    });
    publish_mode(window, mode);
    if mode == Mode::Windowed {
        center_buttons(native, 52.0);
    }
}

fn center_buttons(window: &NSWindow, titlebar_height: f64) {
    let Some(close) = window.standardWindowButton(NSWindowButton::CloseButton) else {
        return;
    };
    let Some(minimize) = window.standardWindowButton(NSWindowButton::MiniaturizeButton) else {
        return;
    };
    let Some(parent) = (unsafe { close.superview() }) else {
        return;
    };
    let Some(container) = (unsafe { parent.superview() }) else {
        return;
    };
    let spacing = minimize.frame().origin.x - close.frame().origin.x;

    // Tao's inset implementation adjusts this AppKit-owned container. Keeping the buttons
    // inside it avoids clipping when the overlay title bar is shorter than AppKit's default.
    let window_height = window.frame().size.height;
    let mut container_frame = container.frame();
    container_frame.size.height = titlebar_height;
    container_frame.origin.y = window_height - titlebar_height;
    container.setFrame(container_frame);

    for (index, kind) in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ]
    .into_iter()
    .enumerate()
    {
        let Some(button) = window.standardWindowButton(kind) else {
            continue;
        };
        let Some(parent) = (unsafe { button.superview() }) else {
            continue;
        };
        let center = parent.convertPoint_fromView(
            NSPoint {
                x: 14.0 + index as f64 * spacing + button.frame().size.width / 2.0,
                y: titlebar_height / 2.0,
            },
            Some(&container),
        );
        button.setFrameOrigin(NSPoint {
            x: center.x - button.frame().size.width / 2.0,
            y: center.y - button.frame().size.height / 2.0,
        });
    }
}

pub fn recenter_traffic_lights() {
    DispatchQueue::main().exec_async(|| {
        let id = MAIN.with_borrow(|slot| slot.as_ref().map(|controller| controller.id));
        if let Some(id) = id {
            recenter(id);
        }
    });
}

fn recenter(id: u64) {
    MAIN.with_borrow(|slot| {
        if let Some(controller) = slot.as_ref().filter(|controller| {
            controller.id == id
                && !controller.flow.mode.transitioning()
                && controller.flow.mode == Mode::Windowed
        }) {
            center_buttons(&controller.native, controller.titlebar_height);
        }
    });
}

pub fn show(window: &WebviewWindow, report_visibility: Visibility) {
    let window = window.clone();
    DispatchQueue::main().exec_async(move || {
        let main = MainThreadMarker::new().expect("main dispatch queue");
        if let Some(native) = native_window(&window, main) {
            install(&window, &native, report_visibility);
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

#[tauri::command]
pub fn mac_center_traffic_lights(height: f64) {
    if !matches!(height, 48.0 | 52.0) {
        return;
    }
    DispatchQueue::main().exec_async(move || {
        MAIN.with_borrow_mut(|slot| {
            if let Some(controller) = slot.as_mut() {
                controller.titlebar_height = height;
                if controller.flow.mode == Mode::Windowed {
                    center_buttons(&controller.native, height);
                }
            }
        });
    });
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
        update(id, WindowFlow::finish_observed);
        recenter(id);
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
pub fn mac_titlebar_double_click(window: WebviewWindow) {
    if window.label() != "main" {
        return;
    }
    DispatchQueue::main().exec_async(move || {
        let Some(main) = MainThreadMarker::new() else {
            return;
        };
        let Some(native) = native_window(&window, main) else {
            return;
        };
        let defaults = NSUserDefaults::standardUserDefaults();
        let key = NSString::from_str("AppleActionOnDoubleClick");
        let action = defaults.stringForKey(&key).map(|value| value.to_string());
        let legacy_key = NSString::from_str("AppleMiniaturizeOnDoubleClick");
        match super::titlebar_double_click_action(
            action.as_deref(),
            defaults.boolForKey(&legacy_key),
        ) {
            super::TitlebarDoubleClick::Zoom => native.performZoom(None),
            super::TitlebarDoubleClick::Minimize => dispatch_action(Action::Minimize),
            super::TitlebarDoubleClick::None => {}
        }
    });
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
