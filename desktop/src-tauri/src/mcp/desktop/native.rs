//! 老式 Win32 控件（Win32、MFC、WinForms、Delphi 的按钮和编辑框）：直接给控件发它自己的消息，不抢前台。

use windows::Win32::Foundation::{HWND, LPARAM, RECT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::*;

use super::{win, App, BackAct, Rect};

// 控件消息和样式（winuser.h）
const EM_GETSEL: u32 = 0x00B0;
const EM_SETSEL: u32 = 0x00B1;
const EM_REPLACESEL: u32 = 0x00C2;
const ES_MULTILINE: u32 = 0x0004;
const ES_PASSWORD: u32 = 0x0020;
const ES_READONLY: u32 = 0x0800;

fn is_button(class: &str) -> bool {
    ["BUTTON", "TBUTTON", "TCHECKBOX", "TRADIOBUTTON"].contains(&class)
        || class.contains(".BUTTON.")
}

fn is_edit(class: &str) -> bool {
    ["EDIT", "TEDIT", "TMEMO"].contains(&class)
        || class.starts_with("RICHEDIT")
        || class.contains(".EDIT.")
        || class.contains(".RICHEDIT")
}

/// 位置与元素一致、类名合适的子控件（容差 1 像素，缩放换算会有舍入）。
/// 要看类名：记事本的正文外面套着一个同样大小的外壳。
fn control_at(app: &App, r: Rect, fits: fn(&str) -> bool) -> Option<HWND> {
    win::descendants(HWND(app.window_id))
        .into_iter()
        .find(|&h| {
            let mut w = RECT::default();
            let near = |a: i32, b: i32| (a - b).abs() <= 1;
            let shown = unsafe { IsWindowVisible(h).as_bool() && GetWindowRect(h, &mut w).is_ok() };
            shown
                && near(w.left, r.x)
                && near(w.top, r.y)
                && near(w.right, r.right())
                && near(w.bottom, r.bottom())
                && fits(&win::class(h).to_uppercase())
        })
}

/// 发消息并等结果，程序卡住时最多等 2 秒。
fn send(h: HWND, msg: u32, w: usize, l: isize) -> Result<usize, String> {
    let mut out = 0;
    let r = unsafe {
        SendMessageTimeoutW(
            h,
            msg,
            WPARAM(w),
            LPARAM(l),
            SMTO_ABORTIFHUNG,
            2000,
            Some(&mut out),
        )
    };
    if r.0 == 0 {
        return Err("程序没有响应".into());
    }
    Ok(out)
}

fn text(h: HWND) -> Result<String, String> {
    let mut buf = vec![0u16; send(h, WM_GETTEXTLENGTH, 0, 0)? + 1];
    let n = send(h, WM_GETTEXT, buf.len(), buf.as_mut_ptr() as isize)?;
    Ok(String::from_utf16_lossy(&buf[..n.min(buf.len())]))
}

/// 前台程序里有键盘焦点的控件。
pub(super) fn focused() -> Option<HWND> {
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(0, &mut info) }.ok()?;
    (info.hwndFocus.0 != 0).then_some(info.hwndFocus)
}

/// 焦点在新版记事本的正文里时，把字直接插到光标处并读回核对；不是它就返回 false，由调用方模拟按键。
/// 它处理模拟按键要约 0.2 秒一个字，没处理完就切走窗口，剩下的字会丢（实测）。
pub(super) fn insert(t: &str) -> Result<bool, String> {
    let Some(h) = focused().filter(|&h| win::class(h) == "RichEditD2DPT") else {
        return Ok(false);
    };
    if unsafe { GetWindowLongW(h, GWL_STYLE) } as u32 & ES_READONLY != 0 {
        return Err("这里是只读的，没有输入".into());
    }
    let want = t.replace('\r', "");
    let w: Vec<u16> = want
        .replace('\n', "\r\n")
        .encode_utf16()
        .chain([0])
        .collect();
    send(h, EM_REPLACESEL, 1, w.as_ptr() as isize)?;
    let mut caret = 0u32;
    send(h, EM_GETSEL, &mut caret as *mut u32 as usize, 0)?;
    // 光标位置里一个换行算一个字符，读出来的文字里是两个
    let now = text(h)?.replace("\r\n", "\n");
    let units: Vec<u16> = now.encode_utf16().take(caret as usize).collect();
    if !String::from_utf16_lossy(&units).ends_with(&want) {
        return Err("已输入，但读回来不一致，先截图看清楚，不要直接重打".into());
    }
    Ok(true)
}

/// 不是老式控件、或这个动作只能靠真实键盘时返回 None，由调用方改用前台。
pub fn act(app: &App, r: Rect, action: &BackAct) -> Result<Option<String>, String> {
    let fits = match action {
        BackAct::Click => is_button,
        BackAct::SetText(_) => is_edit,
    };
    let Some(h) = control_at(app, r, fits) else {
        return Ok(None);
    };
    unsafe {
        // 后台消息不受模态对话框阻挡，要自己拦：用户这时也点不了主窗口
        if !IsWindowEnabled(GetAncestor(h, GA_ROOT)).as_bool() {
            return Err("这个窗口正被它弹出的对话框挡着，先处理对话框".into());
        }
        if !IsWindowEnabled(h).as_bool() {
            return Err("这个控件现在是灰的，不能操作".into());
        }
    }
    match action {
        BackAct::Click => click(h).map(Some),
        BackAct::SetText(t) => set_text(h, t),
    }
}

fn click(h: HWND) -> Result<String, String> {
    // 用 Post：按钮弹出模态框时 Send 要等它关掉才返回。效果由调用方比较画面、看新窗口
    unsafe { PostMessageW(h, BM_CLICK, WPARAM(0), LPARAM(0)) }.map_err(|e| e.to_string())?;
    Ok("已在后台点击。".into())
}

fn set_text(h: HWND, t: &str) -> Result<Option<String>, String> {
    let style = unsafe { GetWindowLongW(h, GWL_STYLE) } as u32;
    if style & ES_PASSWORD != 0 {
        return Err("不往密码框里填，请让用户自己输入".into());
    }
    if style & ES_READONLY != 0 {
        return Err("这个输入框是只读的，没有写入".into());
    }
    // 单行框里的换行意思是按回车，只能靠真实键盘
    if style & ES_MULTILINE == 0 && t.contains('\n') {
        return Ok(None);
    }
    let plain = |s: &str| s.replace("\r\n", "\n").replace('\r', "\n");
    let want = plain(t);
    let w: Vec<u16> = want
        .replace('\n', "\r\n")
        .encode_utf16()
        .chain([0])
        .collect();
    // 不用 WM_SETTEXT：多行框用它改内容不会通知程序「内容变了」
    send(h, EM_SETSEL, 0, -1)?;
    send(h, EM_REPLACESEL, 1, w.as_ptr() as isize)?;
    let now = plain(&text(h)?);
    if now.trim() != want.trim() {
        return Err(format!(
            "已填入，但读回来是「{}」，与要填的不一致",
            now.chars().take(80).collect::<String>()
        ));
    }
    Ok(Some(
        "已在后台填入并读回核对一致（没动鼠标键盘）。有的程序要离开这个输入框才生效。".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn class_names_cover_the_usual_toolkits_only() {
        assert!(is_button("BUTTON") && is_button("WINDOWSFORMS10.BUTTON.APP.0.141B42A_R6_AD1"));
        assert!(is_edit("EDIT") && is_edit("RICHEDIT50W") && is_edit("RICHEDITD2DPT"));
        assert!(is_edit("WINDOWSFORMS10.EDIT.APP.0.141B42A_R6_AD1"));
        assert!(!is_button("TOOLBARWINDOW32") && !is_edit("EXCEL6") && !is_edit("SCINTILLA"));
    }

    /// 真机：`CCB_SPIKE_TARGET=...\cc-bridge-spike\target.ps1 cargo test --lib native_live -- --ignored --nocapture`。
    /// 全程后台，断言前台窗口没变。
    #[test]
    #[ignore = "真机：需要靶窗口脚本"]
    fn native_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let script = std::env::var("CCB_SPIKE_TARGET").expect("设 CCB_SPIKE_TARGET");
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", &script])
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_secs(5));
        let apps = win::windows().unwrap();
        for a in &apps {
            println!("{} 管理员={}", a.app, a.elevated);
        }
        let app = apps
            .into_iter()
            .find(|a| a.title == "CCB-Spike-Target")
            .unwrap();
        let elems = win::elements(&app, super::super::Tables::Skip).unwrap();
        let at = |name: &str| elems.iter().find(|e| e.name == name).unwrap().rect;
        let fg = || unsafe { GetForegroundWindow() };
        let before = fg();
        let set = |s: &str| BackAct::SetText(s.into());
        let r = [
            act(&app, at("ClickMe"), &BackAct::Click),
            act(&app, at("InputBox"), &set("后台ab\n第二行")),
            act(&app, at("ReadOnlyBox"), &set("x")),
            act(&app, at("InputBox"), &BackAct::Click),
            act(&app, at("Modal"), &BackAct::Click),
            {
                std::thread::sleep(Duration::from_millis(500));
                act(&app, at("ClickMe"), &BackAct::Click)
            },
        ];
        let after = fg();
        let label = win::descendants(HWND(app.window_id))
            .into_iter()
            .map(win::title)
            .find(|t| t.starts_with("clicked"));
        let _ = child.kill();
        let _ = child.wait();
        for x in &r {
            println!("{x:?}");
        }
        println!("计数 {label:?}，前台 {before:?} → {after:?}");
        assert_eq!(label.as_deref(), Some("clicked 1"));
        assert!(r[1].is_ok() && r[2].is_err() && r[3] == Ok(None));
        assert!(r[4].is_ok());
        assert!(r[5].as_ref().unwrap_err().contains("对话框"));
    }
}
