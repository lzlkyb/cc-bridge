use super::{SshClosed, SshConnectFailed, OUTPUT_DRAIN_GRACE};
use crate::state::AppState;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

pub(super) const SSH_CONNECT_FAIL_GRACE: Duration = Duration::from_secs(5);

// EOF、进程退出和主动断开可能同时到达。只有成功移除会话的一方能发通知。
pub(super) fn finish_session(app: &AppHandle, state: &AppState, id: &str, eof: Instant) {
    let Some((session_id, session)) = state.ssh_sessions.remove(id) else {
        return;
    };
    session.output.detach(None);
    let exited = session.exited.unwrap_or(eof);
    let short = &session_id[..8.min(session_id.len())];
    let secs = exited.saturating_duration_since(session.started).as_secs();
    if exited.saturating_duration_since(session.started) < SSH_CONNECT_FAIL_GRACE
        || !session.startup_ready.load(Ordering::Acquire)
    {
        let reason = session.startup_error.get().copied().unwrap_or(
            "SSH 进程过早退出，连接未能建立。请检查主机地址、端口、用户名与凭据是否正确，以及网络是否可达。",
        );
        log::warn!("[SSH] 会话 {short} 没连上（{secs} 秒）：{reason}");
        let _ = app.emit(
            "ssh_connect_failed",
            SshConnectFailed {
                session_id,
                reason: reason.into(),
            },
        );
    } else {
        log::warn!("[SSH] 会话 {short} 已断开，连接了 {secs} 秒");
        let _ = app.emit("ssh_closed", SshClosed { session_id });
    }
}

fn child_exited(app: &AppHandle, state: &Arc<AppState>, id: String) {
    let Some(mut entry) = state.ssh_sessions.get_mut(&id) else {
        return;
    };
    if entry.exited.is_some() {
        return;
    }
    let now = Instant::now();
    entry.exited = Some(now);
    let master = entry
        .master
        .get_mut()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    drop(entry);
    // ClosePseudoConsole 可能等待读取尾批，必须在锁外执行，并保留 ACK 路由。
    // 超时任务独立运行，即使 reader 卡在已满的输出队列也能解除背压。
    tauri::async_runtime::spawn_blocking(move || drop(master));
    let state = state.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(OUTPUT_DRAIN_GRACE).await;
        finish_session(&app, &state, &id, now);
    });
}

#[cfg(windows)]
pub(super) fn watch_child(app: &AppHandle, state: &Arc<AppState>, id: &str) {
    let handle = app.clone();
    let sessions = state.clone();
    let session_id = id.to_owned();
    wait_for_exit(state, id, move || {
        child_exited(&handle, &sessions, session_id)
    });
}

#[cfg(windows)]
fn wait_for_exit(state: &AppState, id: &str, on_exit: impl FnOnce() + Send + 'static) {
    use std::os::windows::io::{AsRawHandle, BorrowedHandle};
    use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{WaitForSingleObject, INFINITE};

    let handle = state.ssh_sessions.get(id).and_then(|session| {
        let raw = session.child.as_raw_handle()?;
        // SAFETY: 表项借用期间 child 持有句柄，等待线程只使用自己的副本。
        unsafe { BorrowedHandle::borrow_raw(raw) }
            .try_clone_to_owned()
            .ok()
    });
    let Some(handle) = handle else { return };
    // 系统阻塞等待，没有按会话轮询。资源紧张时由共享检查兜底。
    let _ = std::thread::Builder::new()
        .name("ssh-exit".into())
        .spawn(move || {
            // SAFETY: handle 在等待返回前始终归该线程所有。
            let result =
                unsafe { WaitForSingleObject(HANDLE(handle.as_raw_handle() as isize), INFINITE) };
            if result == WAIT_OBJECT_0 {
                on_exit();
            }
        });
}

#[cfg(windows)]
mod power {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, PowerUnregisterSuspendResumeNotification,
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC};

    pub static RESUMED: tokio::sync::Notify = tokio::sync::Notify::const_new();
    pub struct Subscription(HPOWERNOTIFY);

    // Windows 桌面事件循环不转发系统唤醒。只发信号，避免阻塞电源管理线程。
    unsafe extern "system" fn on_power(_: *const c_void, event: u32, _: *const c_void) -> u32 {
        if event == PBT_APMRESUMEAUTOMATIC {
            RESUMED.notify_one();
        }
        0
    }

    pub fn subscribe() -> Option<Subscription> {
        let params = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
            Callback: Some(on_power),
            Context: std::ptr::null_mut(),
        };
        let mut handle = std::ptr::null_mut();
        // SAFETY: 系统在注册时复制回调与上下文，回调只使用静态信号。
        let status = unsafe {
            PowerRegisterSuspendResumeNotification(
                DEVICE_NOTIFY_CALLBACK,
                HANDLE(std::ptr::addr_of!(params) as isize),
                &mut handle,
            )
        };
        if let Err(e) = status.ok() {
            log::warn!("无法订阅系统唤醒事件：{e}");
            return None;
        }
        Some(Subscription(HPOWERNOTIFY(handle as isize)))
    }

    impl Drop for Subscription {
        fn drop(&mut self) {
            // SAFETY: 仅注销本次成功注册的句柄。
            let _ = unsafe { PowerUnregisterSuspendResumeNotification(self.0) };
        }
    }
}

pub async fn watch_ssh_sessions(app: AppHandle, state: Arc<AppState>) {
    #[cfg(unix)]
    let mut exits = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child()).ok();
    loop {
        while state.ssh_sessions.is_empty() {
            state.ssh_session_added.notified().await;
        }
        #[cfg(windows)]
        let _subscription = power::subscribe();
        while !state.ssh_sessions.is_empty() {
            let timeout = tokio::time::sleep(Duration::from_secs(5));
            #[cfg(windows)]
            tokio::select! {
                _ = timeout => (),
                _ = power::RESUMED.notified() => { let _ = app.emit("app:resume", ()); }
            }
            #[cfg(unix)]
            if let Some(signal) = &mut exits {
                tokio::select! {
                    _ = timeout => (),
                    result = signal.recv() => { if result.is_none() { exits = None; } }
                }
            } else {
                timeout.await;
            }
            for id in state.exited_ssh_sessions() {
                child_exited(&app, &state, id);
            }
        }
    }
}

/// 本地批量复核。探测失败不能把一个安静的终端判成断线。
#[tauri::command]
pub async fn ssh_closed_sessions(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    session_ids: Vec<String>,
) -> Result<Vec<String>, String> {
    for id in state.exited_ssh_sessions() {
        child_exited(&app, &state, id);
    }
    // 退出收尾期间让 reader 先送达具体的认证或 tmux 错误，避免通用断线提示抢先覆盖。
    Ok(session_ids
        .into_iter()
        .filter(|id| !state.ssh_sessions.contains_key(id))
        .collect())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::mcp::tools::testutil::make_state;
    use crate::state::SshSession;
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::sync::{mpsc, Mutex};

    #[test]
    fn ssh_exit_event_arrives_while_conpty_is_still_open() {
        let (state, _dir) = make_state(|_| {});
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.args(["/d", "/q", "/k"]);
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let writer = pair.master.take_writer().unwrap();
        state.ssh_sessions.insert(
            "test".into(),
            SshSession {
                label: "test".into(),
                output: Arc::default(),
                startup_ready: Arc::new(true.into()),
                master: Mutex::new(Some(pair.master)),
                child,
                writer: Arc::new(Mutex::new(writer)),
                dimensions: (24, 80),
                started: Instant::now(),
                exited: None,
                startup_error: Arc::default(),
            },
        );
        let (tx, rx) = mpsc::channel();
        wait_for_exit(&state, "test", move || tx.send(()).unwrap());
        assert!(state.exited_ssh_sessions().is_empty());
        state
            .ssh_sessions
            .get_mut("test")
            .unwrap()
            .child
            .kill()
            .unwrap();
        rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(state.exited_ssh_sessions(), ["test"]);
        state.disconnect_ssh_session("test");
        assert!(state.ssh_sessions.is_empty());
    }

    #[test]
    fn ssh_exit_monitor_registers_windows_wake_notification() {
        assert!(power::subscribe().is_some());
    }
}
