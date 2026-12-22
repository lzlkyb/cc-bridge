//! 屏幕提示层：标出 AI 正在操作的窗口和点击的位置。
//!
//! 每个标记是一个用窗口形状抠出来的置顶小窗口：鼠标点得穿、不抢焦点、不进截图。
//! 画不出来只是少了提示，不影响操作，所以这里的失败都不上报。

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Once;
use std::time::{Duration, Instant};

use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;

use super::win::{frame, monitor_dpi};
use super::Rect;

/// 橙色 #FF7A00，COLORREF 是 BGR 顺序。
const COLOR: COLORREF = COLORREF(0x007AFF);
const TEXT: &str = "AI 正在操作 · 动一下鼠标就停";
/// 做完后再留一会儿：单次点击只有一两百毫秒，马上消失就看不清。
const LINGER: Duration = Duration::from_millis(500);

unsafe extern "system" fn on_message(h: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // 底色由窗口类的画刷填，这里只管写字；边框和圆环没有字
    if msg == WM_PAINT {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(h, &mut ps);
        let mut text: Vec<u16> = super::win::title(h).encode_utf16().collect();
        if !text.is_empty() {
            let mut r = RECT::default();
            let _ = GetClientRect(h, &mut r);
            let font = CreateFontW(
                -(r.bottom * 13 / 28),
                0,
                0,
                0,
                FW_NORMAL.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                CLEARTYPE_QUALITY.0 as u32,
                0,
                w!("Microsoft YaHei UI"),
            );
            let old = SelectObject(dc, font);
            SetTextColor(dc, COLORREF(0xFFFFFF));
            SetBkMode(dc, TRANSPARENT);
            DrawTextW(
                dc,
                &mut text,
                &mut r,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE,
            );
            SelectObject(dc, old);
            let _ = DeleteObject(font);
        }
        let _ = EndPaint(h, &ps);
        return LRESULT(0);
    }
    DefWindowProcW(h, msg, w, l)
}

/// 建一个标记窗口。`shape` 是相对窗口左上角的形状，None 就是整块矩形。
fn create(r: Rect, shape: Option<HRGN>, text: &str) -> HWND {
    static CLASS: Once = Once::new();
    unsafe {
        let module = GetModuleHandleW(None)
            .map(|h| HINSTANCE(h.0))
            .unwrap_or_default();
        CLASS.call_once(|| {
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(on_message),
                hInstance: module,
                hbrBackground: CreateSolidBrush(COLOR),
                lpszClassName: w!("CcBridgeOverlay"),
                ..Default::default()
            });
        });
        let h = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            w!("CcBridgeOverlay"),
            &HSTRING::from(text),
            WS_POPUP,
            r.x,
            r.y,
            r.w,
            r.h,
            None,
            None,
            module,
            None,
        );
        if let Some(shape) = shape {
            SetWindowRgn(h, shape, false);
        }
        let _ = SetLayeredWindowAttributes(h, COLORREF(0), 230, LWA_ALPHA);
        // 做不到不进截图（Windows 10 2004 之前）就不显示，免得 AI 把提示当成程序界面
        if SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE).is_ok() {
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        }
        h
    }
}

/// 从 `outer` 里挖掉 `inner`。
unsafe fn hollow(outer: HRGN, inner: HRGN) -> HRGN {
    CombineRgn(outer, outer, inner, RGN_DIFF);
    let _ = DeleteObject(inner);
    outer
}

/// 在专用线程里建窗口并泵消息，`alive` 的发送端销毁后再留 LINGER 就消失。
fn show(make: impl FnOnce() -> Vec<HWND> + Send + 'static, alive: Receiver<()>) {
    std::thread::spawn(move || {
        let windows = make();
        let mut end = None;
        while end.is_none_or(|e| Instant::now() < e) {
            let mut m = MSG::default();
            unsafe {
                while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                    DispatchMessageW(&m);
                }
            }
            if end.is_some() {
                std::thread::sleep(Duration::from_millis(15));
            } else if alive.recv_timeout(Duration::from_millis(15))
                == Err(RecvTimeoutError::Disconnected)
            {
                end = Some(Instant::now() + LINGER);
            }
        }
        for h in windows {
            let _ = unsafe { DestroyWindow(h) };
        }
    });
}

/// 给窗口描边并写上提示，返回值销毁后消失。
pub fn outline(target: HWND) -> Sender<()> {
    let r = frame(target);
    let px = move |v: i32| v * monitor_dpi(target) as i32 / 96;
    let (tx, rx) = channel();
    show(
        move || {
            let t = px(4);
            let border = unsafe {
                hollow(
                    CreateRectRgn(0, 0, r.w, r.h),
                    CreateRectRgn(t, t, r.w - t, r.h - t),
                )
            };
            let (w, h) = (px(240), px(28));
            let label = Rect {
                x: r.x + (r.w - w) / 2,
                y: r.y,
                w,
                h,
            };
            vec![create(r, Some(border), ""), create(label, None, TEXT)]
        },
        rx,
    );
    tx
}

/// 在屏幕上这一点闪一个圈。
pub fn ring(x: i32, y: i32) {
    // 发送端当场销毁：只留 LINGER 那么久
    show(
        move || {
            let (d, t) = (44, 5);
            let shape = unsafe {
                hollow(
                    CreateEllipticRgn(0, 0, d, d),
                    CreateEllipticRgn(t, t, d - t, d - t),
                )
            };
            let r = Rect {
                x: x - d / 2,
                y: y - d / 2,
                w: d,
                h: d,
            };
            vec![create(r, Some(shape), "")]
        },
        channel().1,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::desktop::win::capture_screen;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };

    /// 真机：给靶窗口描边，确认点得穿、不抢焦点、不进截图。先开着 cc-bridge-spike 的 target.ps1。
    #[test]
    #[ignore = "真机：需要靶窗口"]
    fn overlay_live() {
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let target = unsafe { FindWindowW(None, w!("CCB-Spike-Target")) };
        assert_ne!(target.0, 0, "先开靶窗口");
        // 靶窗口置顶，免得截到盖在上面的用户窗口
        let _ = unsafe {
            SetWindowPos(
                target,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
        };
        std::thread::sleep(Duration::from_millis(200));
        let r = frame(target);
        let center = POINT {
            x: r.x + r.w / 2,
            y: r.y + r.h / 2,
        };
        let label = POINT {
            x: center.x,
            y: r.y + 5,
        };
        let look = || unsafe {
            (
                WindowFromPoint(label),
                WindowFromPoint(center),
                GetForegroundWindow(),
            )
        };
        let orange = || {
            let shot = capture_screen(Some(r), &[]).unwrap().image;
            if let Ok(p) = std::env::var("CCB_SHOT") {
                shot.save(p).unwrap();
            }
            let near = |p: &&image::Rgb<u8>| p[0] > 220 && (90..160).contains(&p[1]) && p[2] < 60;
            shot.pixels().filter(near).count()
        };
        let (before, plain) = (look(), orange());
        let alive = outline(target);
        ring(center.x, center.y);
        std::thread::sleep(Duration::from_millis(250));
        let shown = unsafe { FindWindowW(w!("CcBridgeOverlay"), None) };
        let visible = unsafe { IsWindowVisible(shown) }.as_bool();
        let (during, marked) = (look(), orange());
        drop(alive);
        std::thread::sleep(Duration::from_millis(900));
        let left = unsafe { FindWindowW(w!("CcBridgeOverlay"), None) };
        println!("显示={visible} 橙色像素 {plain} → {marked}");
        assert!(visible);
        assert_eq!(before, during);
        assert_eq!(plain, marked);
        assert_eq!(left.0, 0);
    }
}
