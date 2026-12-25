//! 前台输入：用 SendInput 模拟鼠标键盘（第三期第 3 层，后台做不了的程序走这里）。
//!
//! - 每次发输入前都核对目标窗口确实在前台：SetForegroundWindow 返回成功不代表已经切过去
//!   （激活是异步的，探针曾因此把按键打进了别的窗口）。
//! - 动手期间挂低级钩子，用户一动鼠标或键盘（不带我们记号的输入）就停，这就是紧急停止。
//! - 打字一律走 Unicode：普通虚拟键会被中文输入法截走（探针实测）。
//! - 做完把用户原来的前台窗口和光标位置还回去；用户中途动过就不还，免得和用户抢。

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

use super::{Act, Button};

static INTERRUPTED: AtomicBool = AtomicBool::new(false);
const STOPPED: &str = "用户动了鼠标或键盘，操作已停下";

/// 我们发出的输入都带这个记号（"CCBR"）。不能看系统的「注入」标志：用户用远程控制软件操作时也是注入的。
const MARK: usize = 0x4343_4252;

unsafe extern "system" fn on_mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && (*(l.0 as *const MSLLHOOKSTRUCT)).dwExtraInfo != MARK {
        INTERRUPTED.store(true, Ordering::Release);
    }
    CallNextHookEx(None, code, w, l)
}

unsafe extern "system" fn on_key(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && (*(l.0 as *const KBDLLHOOKSTRUCT)).dwExtraInfo != MARK {
        INTERRUPTED.store(true, Ordering::Release);
    }
    CallNextHookEx(None, code, w, l)
}

/// 低级钩子要在一条泵消息的线程里，只在前台动作期间挂上。
struct Guard {
    thread: u32,
    handle: Option<JoinHandle<()>>,
}

impl Guard {
    fn start() -> Result<Guard, String> {
        INTERRUPTED.store(false, Ordering::Release);
        let (tx, rx) = channel();
        let handle = std::thread::spawn(move || unsafe {
            let mut m = MSG::default();
            // 先建好消息队列，否则退出时 PostThreadMessage 会丢
            let _ = PeekMessageW(&mut m, None, 0, 0, PM_NOREMOVE);
            let module = GetModuleHandleW(None)
                .map(|h| HINSTANCE(h.0))
                .unwrap_or_default();
            let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module, 0);
            let key = SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0);
            let ok = mouse.is_ok() && key.is_ok();
            let _ = tx.send(ok.then(|| GetCurrentThreadId()));
            while ok && GetMessageW(&mut m, None, 0, 0).as_bool() {}
            for h in [mouse, key].into_iter().flatten() {
                let _ = UnhookWindowsHookEx(h);
            }
        });
        match rx.recv() {
            Ok(Some(thread)) => Ok(Guard {
                thread,
                handle: Some(handle),
            }),
            _ => Err("挂不上输入钩子，就没法在用户操作时及时停下，所以不动手".into()),
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        unsafe {
            let _ = PostThreadMessageW(self.thread, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

pub(super) fn set_foreground(h: HWND) {
    unsafe {
        // 后台进程直接 SetForegroundWindow 会被系统拦下；挂到当前前台线程的输入上就行（探针实测）
        let cur = GetForegroundWindow();
        let (me, their) = (GetCurrentThreadId(), GetWindowThreadProcessId(cur, None));
        let _ = AttachThreadInput(me, their, true);
        let _ = SetForegroundWindow(h);
        let _ = AttachThreadInput(me, their, false);
    }
}

fn send(inputs: &[INPUT]) -> Result<(), String> {
    let n = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if n as usize != inputs.len() {
        return Err("系统拒绝了模拟输入（目标可能以管理员身份运行）".into());
    }
    Ok(())
}

fn key_input(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: flags,
                dwExtraInfo: MARK,
                ..Default::default()
            },
        },
    }
}

fn mouse_input(dx: i32, dy: i32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: flags,
                dwExtraInfo: MARK,
                ..Default::default()
            },
        },
    }
}

/// 导航键要带扩展标记，否则有的程序会当成小键盘上的同名键。
const EXTENDED: &[u16] = &[0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E];

/// 把 `ctrl+shift+s`、`Page_Down` 这类写法解析成虚拟键码，修饰键在前。
pub fn parse_combo(combo: &str) -> Result<Vec<u16>, String> {
    combo
        .split('+')
        .map(|part| {
            let name = part.trim().to_lowercase().replace(['_', ' '], "");
            let vk = match name.as_str() {
                "ctrl" | "control" => 0x11,
                "alt" => 0x12,
                "shift" => 0x10,
                // win+r 一类会离开目标程序，还能打开「运行」框执行命令
                "win" | "meta" | "super" | "cmd" => {
                    return Err("不支持 Win 键，启动程序请用 open_application".into())
                }
                "enter" | "return" => 0x0D,
                "esc" | "escape" => 0x1B,
                "tab" => 0x09,
                "backspace" => 0x08,
                "delete" | "del" => 0x2E,
                "insert" => 0x2D,
                "home" => 0x24,
                "end" => 0x23,
                "pageup" | "prior" => 0x21,
                "pagedown" | "next" => 0x22,
                "left" => 0x25,
                "up" => 0x26,
                "right" => 0x27,
                "down" => 0x28,
                "space" => 0x20,
                n if n.len() == 1 && n.as_bytes()[0].is_ascii_alphanumeric() => {
                    n.to_ascii_uppercase().as_bytes()[0] as u16
                }
                n => match n.strip_prefix('f').and_then(|d| d.parse::<u16>().ok()) {
                    Some(i @ 1..=24) => 0x6F + i,
                    _ => return Err(format!("不认识的按键「{}」", part.trim())),
                },
            };
            Ok(vk)
        })
        .collect()
}

/// 一次前台会话：窗口已经在前台、钩子挂着，会话里可以连续做多步。
pub struct Session {
    target: HWND,
    /// 刚切到前台，还没按过键
    fresh: Cell<bool>,
}

impl Session {
    /// 返回打字的核对结果，其它动作是空的。
    pub fn step(&self, act: &Act) -> Result<&'static str, String> {
        if matches!(act, Act::Type(_) | Act::Key { .. } | Act::Hold { .. })
            && self.fresh.replace(false)
        {
            wait_focus();
        }
        if let Act::Type(t) = act {
            check(self.target)?;
            if super::native::insert(t)? {
                return Ok("读回核对一致");
            }
        }
        step(self.target, act)?;
        // 给程序一点时间处理，也让下一步前的「是否弹窗」检查有意义
        std::thread::sleep(Duration::from_millis(80));
        Ok(match act {
            Act::Type(_) => "没有读回核对",
            _ => "",
        })
    }

    /// 连续点击用：不固定等 80 毫秒。下一下之前要先读界面，对方处理完这次点击才会回应。
    pub fn click(&self, act: &Act) -> Result<(), String> {
        step(self.target, act)?;
        std::thread::sleep(Duration::from_millis(20));
        Ok(())
    }

    /// 等一会儿；期间用户动了、或前台换成别的窗口就立即停。
    pub fn pause(&self, ms: u64) -> Result<(), String> {
        pause(self.target, ms)
    }

    /// 现在该看哪个窗口：前台是这个程序自己弹出来的窗口就看它，否则看目标窗口。
    pub fn front(&self) -> isize {
        let fg = unsafe { GetForegroundWindow() };
        if super::win::same_program(self.target, fg) {
            fg.0
        } else {
            self.target.0
        }
    }
}

fn pause(target: HWND, ms: u64) -> Result<(), String> {
    let end = Instant::now() + Duration::from_millis(ms);
    loop {
        check(target)?;
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        std::thread::sleep(left.min(Duration::from_millis(30)));
    }
}

/// 记事本切到前台后有几十毫秒焦点是空的，这时按的键会丢（实测）。有的窗口本来就没有焦点，不久等。
fn wait_focus() {
    let end = Instant::now() + Duration::from_millis(150);
    while super::native::focused().is_none() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// 会抢前台的操作同时只做一个：并发调用会互相抢前台，还会清掉对方的「用户动了」标记。
pub(super) fn exclusive() -> Result<MutexGuard<'static, ()>, String> {
    static ONE: Mutex<()> = Mutex::new(());
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        match ONE.try_lock() {
            Ok(g) => return Ok(g),
            Err(TryLockError::Poisoned(e)) => return Ok(e.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() > end => {
                return Err("另一个前台操作还没做完，稍后再试".into())
            }
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// 挂钩子 → 把目标提到前台并确认 → 执行 `f` → 还原用户原来的前台窗口和光标。
pub fn session<R>(
    window: isize,
    f: impl FnOnce(&Session) -> Result<R, String>,
) -> Result<R, String> {
    let _one = exclusive()?;
    let guard = Guard::start()?;
    let target = unsafe { GetAncestor(HWND(window), GA_ROOT) };
    let prev = unsafe { GetForegroundWindow() };
    let mut cursor = POINT::default();
    let _ = unsafe { GetCursorPos(&mut cursor) };
    let result = bring_to_front(target).and_then(|_| {
        let _shown = super::overlay::outline(target);
        f(&Session {
            target,
            fresh: Cell::new(true),
        })
    });
    let interrupted = INTERRUPTED.load(Ordering::Acquire);
    drop(guard);
    if !interrupted {
        unsafe {
            if prev != target && IsWindow(prev).as_bool() {
                set_foreground(prev);
            }
            let _ = SetCursorPos(cursor.x, cursor.y);
        }
    }
    result
}

fn bring_to_front(target: HWND) -> Result<(), String> {
    unsafe {
        if IsHungAppWindow(target).as_bool() {
            return Err(super::win::HUNG.into());
        }
        if IsIconic(target).as_bool() {
            // 同步还原要等对方处理，对方卡住时会一直占着前台操作的锁
            let _ = ShowWindowAsync(target, SW_RESTORE);
            let end = Instant::now() + Duration::from_secs(1);
            while IsIconic(target).as_bool() && Instant::now() < end {
                std::thread::sleep(Duration::from_millis(30));
            }
        }
    }
    set_foreground(target);
    let end = Instant::now() + Duration::from_millis(1500);
    while unsafe { GetForegroundWindow() } != target {
        if Instant::now() > end {
            return Err("没能把窗口切到前台，未操作".to_string());
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    Ok(())
}

/// 依次执行一串动作，返回成功执行的动作数、最后一步的核对结果（或停下的原因）。
pub fn run(window: isize, acts: &[Act]) -> (usize, Result<&'static str, String>) {
    let mut done = 0;
    let result = session(window, |s| {
        let mut note = "";
        for act in acts {
            note = s.step(act)?;
            done += 1;
        }
        Ok(note)
    });
    (done, result)
}

/// 每步前核对：用户没动、目标仍在前台（没被弹窗或别的窗口替掉）。
fn check(target: HWND) -> Result<(), String> {
    if INTERRUPTED.load(Ordering::Acquire) {
        return Err(STOPPED.into());
    }
    if super::trail::stopped() {
        return Err(super::trail::STOPPED.into());
    }
    let fg = unsafe { GetForegroundWindow() };
    if fg != target {
        let title = super::win::title(fg);
        return Err(format!(
            "前台变成了「{title}」（可能弹出了对话框），已停下，请先截图看看"
        ));
    }
    Ok(())
}

/// 把光标移到屏幕物理像素 (x, y) 的输入事件。
fn move_to(x: i32, y: i32) -> INPUT {
    let (vx, vy, vw, vh) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    // 绝对坐标归一到 0..65535，覆盖整个虚拟桌面（多显示器）
    let nx = ((x - vx) as i64 * 65535 / (vw - 1).max(1) as i64) as i32;
    let ny = ((y - vy) as i64 * 65535 / (vh - 1).max(1) as i64) as i32;
    mouse_input(
        nx,
        ny,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )
}

/// 落点必须是目标程序自己的窗口（含它的下拉菜单）：可能有置顶的别的程序盖在上面。
fn check_point(target: HWND, x: i32, y: i32) -> Result<(), String> {
    let h = unsafe { WindowFromPoint(POINT { x, y }) };
    if super::win::same_program(target, h) {
        return Ok(());
    }
    let title = super::win::title(unsafe { GetAncestor(h, GA_ROOT) });
    Err(format!("坐标 ({x}, {y}) 处是别的窗口「{title}」，没有操作"))
}

/// 按下（或松开）一组键。
fn keys_input(keys: &[u16], up: bool) -> Vec<INPUT> {
    let one = |&vk: &u16| {
        let mut flags = KEYBD_EVENT_FLAGS(0);
        if EXTENDED.contains(&vk) {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if up {
            flags |= KEYEVENTF_KEYUP;
        }
        key_input(vk, 0, flags)
    };
    if up {
        keys.iter().rev().map(one).collect()
    } else {
        keys.iter().map(one).collect()
    }
}

/// 模拟的是物理按键：用户在系统里对调了左右键时，要反过来按。
fn button_flags(button: Button) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
    match button {
        Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ if (button == Button::Left) != swapped => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        _ => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
    }
}

fn step(target: HWND, act: &Act) -> Result<(), String> {
    check(target)?;
    match act {
        Act::With { mods, act } => {
            let keys = parse_combo(mods)?;
            send(&keys_input(&keys, false))?;
            let r = step(target, act);
            // 无论成败都要松开，不能把修饰键留在按下状态
            send(&keys_input(&keys, true)).and(r)
        }
        Act::Move { x, y } => {
            check_point(target, *x, *y)?;
            send(&[move_to(*x, *y)])
        }
        Act::Drag { from, to } => {
            check_point(target, from.0, from.1)?;
            check_point(target, to.0, to.1)?;
            let (down, up) = button_flags(Button::Left);
            send(&[move_to(from.0, from.1), mouse_input(0, 0, down)])?;
            // 分几段移过去：一步到位的话，不少程序认不出是拖动
            let r = (1..=10).try_for_each(|i| {
                std::thread::sleep(Duration::from_millis(20));
                check(target)?;
                let at = |a: i32, b: i32| a + (b - a) * i / 10;
                send(&[move_to(at(from.0, to.0), at(from.1, to.1))])
            });
            std::thread::sleep(Duration::from_millis(50));
            // 中途停下时先按 Esc 取消拖动，否则松手就把东西放在半路上了
            if r.is_err() && unsafe { GetForegroundWindow() } == target {
                let _ = send(&[
                    key_input(0x1B, 0, KEYBD_EVENT_FLAGS(0)),
                    key_input(0x1B, 0, KEYEVENTF_KEYUP),
                ]);
                std::thread::sleep(Duration::from_millis(50));
            }
            send(&[mouse_input(0, 0, up)]).and(r)
        }
        Act::Scroll { x, y, dx, dy } => {
            check_point(target, *x, *y)?;
            let mut inputs = vec![move_to(*x, *y)];
            for (n, flag) in [(*dy, MOUSEEVENTF_WHEEL), (*dx, MOUSEEVENTF_HWHEEL)] {
                for _ in 0..n.abs() {
                    let mut i = mouse_input(0, 0, flag);
                    i.Anonymous.mi.mouseData = (n.signum() * WHEEL_DELTA as i32) as u32;
                    inputs.push(i);
                }
            }
            send(&inputs)
        }
        Act::Hold { combo, ms } => {
            let keys = parse_combo(combo)?;
            send(&keys_input(&keys, false))?;
            let r = pause(target, *ms);
            send(&keys_input(&keys, true)).and(r)
        }
        Act::Click {
            x,
            y,
            button,
            count,
        } => {
            check_point(target, *x, *y)?;
            super::overlay::ring(*x, *y);
            let (down, up) = button_flags(*button);
            let mut inputs = vec![move_to(*x, *y)];
            for _ in 0..*count {
                inputs.push(mouse_input(0, 0, down));
                inputs.push(mouse_input(0, 0, up));
            }
            send(&inputs)
        }
        Act::Type(text) => {
            if super::uia::password_focused() {
                return Err("当前焦点是密码框，不往里填，请让用户自己输入".into());
            }
            // 分批发，批与批之间再核对一次，长文本也能及时停。换行后必须断开：回车可能弹出对话框
            let chars: Vec<char> = text.chars().filter(|&c| c != '\r').collect();
            let lines = chars.split_inclusive(|&c| c == '\n');
            for chunk in lines.flat_map(|l| l.chunks(32)) {
                check(target)?;
                let mut inputs = Vec::new();
                for &c in chunk {
                    match c {
                        '\n' | '\t' => {
                            let vk = if c == '\n' { 0x0D } else { 0x09 };
                            inputs.push(key_input(vk, 0, KEYBD_EVENT_FLAGS(0)));
                            inputs.push(key_input(vk, 0, KEYEVENTF_KEYUP));
                        }
                        _ => {
                            let mut buf = [0u16; 2];
                            for &u in c.encode_utf16(&mut buf).iter() {
                                inputs.push(key_input(0, u, KEYEVENTF_UNICODE));
                                inputs.push(key_input(0, u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                            }
                        }
                    }
                }
                send(&inputs)?;
                let wait = if chunk.ends_with(&['\n']) { 100 } else { 20 };
                std::thread::sleep(Duration::from_millis(wait));
            }
            Ok(())
        }
        Act::Key { combo, repeat } => {
            let keys = parse_combo(combo)?;
            for _ in 0..*repeat {
                check(target)?;
                let mut inputs = keys_input(&keys, false);
                inputs.extend(keys_input(&keys, true));
                send(&inputs)?;
                std::thread::sleep(Duration::from_millis(30));
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::w;
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };

    fn text(h: HWND) -> String {
        let mut buf = [0u16; 256];
        let n = unsafe {
            SendMessageW(
                h,
                WM_GETTEXT,
                WPARAM(buf.len()),
                LPARAM(buf.as_mut_ptr() as isize),
            )
        };
        String::from_utf16_lossy(&buf[..n.0 as usize])
    }

    fn center(h: HWND) -> (i32, i32) {
        let mut r = RECT::default();
        let _ = unsafe { GetWindowRect(h, &mut r) };
        ((r.left + r.right) / 2, (r.top + r.bottom) / 2)
    }

    /// 真机：`CCB_SPIKE_TARGET=...\cc-bridge-spike\target.ps1 cargo test --lib act_live -- --ignored --nocapture`。
    /// 会短暂切前台；跑的时候别动鼠标键盘（动了应当报「已停下」）。
    #[test]
    #[ignore = "真机：会切前台，需要靶窗口脚本"]
    fn act_live() {
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let script = std::env::var("CCB_SPIKE_TARGET").expect("设 CCB_SPIKE_TARGET");
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", &script])
            .spawn()
            .unwrap();
        let mut top = HWND::default();
        for _ in 0..100 {
            top = unsafe { FindWindowW(None, w!("CCB-Spike-Target")) };
            if top.0 != 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        std::thread::sleep(Duration::from_millis(800));
        let button = unsafe { FindWindowExW(top, None, None, w!("ClickMe")) };
        let mut kids = Vec::new();
        let mut c = unsafe { FindWindowExW(top, None, None, None) };
        while c.0 != 0 {
            kids.push(c);
            c = unsafe { FindWindowExW(top, c, None, None) };
        }
        let edit = *kids
            .iter()
            .find(|&&k| {
                let read_only = unsafe { GetWindowLongW(k, GWL_STYLE) } & ES_READONLY != 0;
                !read_only && super::super::win::class(k).to_uppercase().contains("EDIT")
            })
            .unwrap();
        let label = *kids
            .iter()
            .find(|&&k| text(k).starts_with("clicked"))
            .unwrap();
        let (bx, by) = center(button);
        let (ex, ey) = center(edit);
        let t = Instant::now();
        let (done, r) = run(
            top.0,
            &[
                Act::Click {
                    x: bx,
                    y: by,
                    button: Button::Left,
                    count: 1,
                },
                Act::Click {
                    x: ex,
                    y: ey,
                    button: Button::Left,
                    count: 1,
                },
                Act::Type("中文ab".into()),
                Act::Key {
                    combo: "end".into(),
                    repeat: 1,
                },
            ],
        );
        println!(
            "做了 {done} 步 {r:?} {} ms；计数=「{}」 输入框=「{}」 前台=「{}」",
            t.elapsed().as_millis(),
            text(label),
            text(edit),
            super::super::win::title(unsafe { GetForegroundWindow() })
        );
        let typed = text(edit);
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!((done, typed.as_str()), (4, "中文ab"));
    }

    #[test]
    fn combos_parse_modifiers_and_named_keys() {
        assert_eq!(parse_combo("ctrl+s").unwrap(), vec![0x11, b'S' as u16]);
        assert_eq!(
            parse_combo("Ctrl + Shift + Page_Down").unwrap(),
            vec![0x11, 0x10, 0x22]
        );
        assert_eq!(parse_combo("Return").unwrap(), vec![0x0D]);
        assert_eq!(parse_combo("F5").unwrap(), vec![0x74]);
        assert_eq!(parse_combo("alt+F24").unwrap(), vec![0x12, 0x87]);
        assert!(parse_combo("ctrl+F25").is_err());
        assert!(parse_combo("win+r").is_err());
        assert!(parse_combo("ctrl+中").is_err());
    }
}
