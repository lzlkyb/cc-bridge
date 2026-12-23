//! Windows：枚举应用窗口、截图（窗口用 PrintWindow，全屏用 BitBlt）、按窗口选 UIA 或 Java Access Bridge 读元素。
//! cc-bridge 进程按每显示器 DPI 感知运行，这里拿到的坐标都是物理像素。

use std::path::PathBuf;

use image::imageops::{self, FilterType};
use image::RgbImage;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE, HWND, LPARAM, POINT, RECT, TRUE};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, UOI_NAME,
};
use windows::Win32::System::Threading::{
    OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::*;

use super::{jab, label, native, overlay, uia, App, Elem, Rect, Shot};

/// 让 DWM 把硬件加速的内容（WebView2、Chromium）也画进来；被挡住的窗口也能截（第零期已验证）。
const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
const JAB_DLL: &str = "WindowsAccessBridge-64.dll";

unsafe extern "system" fn push(h: HWND, l: LPARAM) -> BOOL {
    (*(l.0 as *mut Vec<HWND>)).push(h);
    TRUE
}

fn top_level() -> Vec<HWND> {
    let mut v = Vec::new();
    let _ = unsafe { EnumWindows(Some(push), LPARAM(&mut v as *mut _ as isize)) };
    v
}

pub(super) fn descendants(h: HWND) -> Vec<HWND> {
    let mut v = Vec::new();
    let _ = unsafe { EnumChildWindows(h, Some(push), LPARAM(&mut v as *mut _ as isize)) };
    v
}

pub(super) fn title(h: HWND) -> String {
    let mut b = [0u16; 512];
    let n = unsafe { GetWindowTextW(h, &mut b) };
    String::from_utf16_lossy(&b[..n.max(0) as usize])
}

pub(super) fn class(h: HWND) -> String {
    let mut b = [0u16; 256];
    let n = unsafe { GetClassNameW(h, &mut b) };
    String::from_utf16_lossy(&b[..n.max(0) as usize])
}

fn pid_of(h: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
    pid
}

fn exe_path(pid: u32) -> Option<PathBuf> {
    unsafe {
        let p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut n = buf.len() as u32;
        let r = QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut n);
        let _ = CloseHandle(p);
        r.ok()?;
        Some(PathBuf::from(String::from_utf16_lossy(&buf[..n as usize])))
    }
}

fn to_rect(r: RECT) -> Rect {
    Rect {
        x: r.left,
        y: r.top,
        w: r.right - r.left,
        h: r.bottom - r.top,
    }
}

/// 窗口看得见的边界。GetWindowRect 含了看不见的阴影边框，偏大约 13 像素。
pub(super) fn frame(h: HWND) -> Rect {
    let mut r = RECT::default();
    let size = std::mem::size_of::<RECT>() as u32;
    unsafe {
        if DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut _ as _, size)
            .is_err()
        {
            let _ = GetWindowRect(h, &mut r);
        }
    }
    to_rect(r)
}

pub(super) fn monitor_dpi(h: HWND) -> u32 {
    let (mut x, mut y) = (96, 96);
    let _ = unsafe {
        GetDpiForMonitor(
            MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST),
            MDT_EFFECTIVE_DPI,
            &mut x,
            &mut y,
        )
    };
    x
}

/// 窗口不在主显示器上时，返回它左上角的物理坐标。
pub(super) fn off_primary(h: HWND) -> Option<(i32, i32)> {
    let mut m = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let mut r = RECT::default();
    unsafe {
        let _ = GetMonitorInfoW(MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST), &mut m);
        GetWindowRect(h, &mut r).ok()?;
    }
    ((m.rcMonitor.left, m.rcMonitor.top) != (0, 0)).then_some((r.left, r.top))
}

pub(super) const HUNG: &str = "这个程序没有响应（可能卡住了），稍后再试";

/// 用户看得到的应用窗口：可见、没被系统隐藏（cloaked，如其它虚拟桌面上的）、不是工具窗口、有标题。
fn is_app_window(h: HWND) -> bool {
    let mut cloaked = 0u32;
    unsafe {
        let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, &mut cloaked as *mut _ as _, 4);
        IsWindowVisible(h).as_bool()
            && cloaked == 0
            && GetWindowLongW(h, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 == 0
            && !title(h).is_empty()
    }
}

/// 屏幕上看得见的所有顶层窗口（程序名，范围），含菜单和弹出层，给全屏截图遮挡用。
/// 鼠标能点穿的透明层不算：整屏大小的浮层会把全部画面涂黑。
pub fn shown() -> Vec<(String, Rect)> {
    top_level()
        .into_iter()
        .filter(|&h| unsafe {
            let mut cloaked = 0u32;
            let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, &mut cloaked as *mut _ as _, 4);
            IsWindowVisible(h).as_bool()
                && !IsIconic(h).as_bool()
                && cloaked == 0
                && GetWindowLongW(h, GWL_EXSTYLE) as u32 & WS_EX_TRANSPARENT.0 == 0
        })
        .filter_map(|h| {
            let app = exe_path(pid_of(h))?
                .file_name()?
                .to_string_lossy()
                .into_owned();
            Some((app, frame(h)))
        })
        .collect()
}

/// 进程的完整性级别（普通 0x2000，管理员 0x3000），数值越大权限越高。
fn integrity(pid: u32) -> Option<u32> {
    unsafe {
        let p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut token = HANDLE::default();
        let opened = OpenProcessToken(p, TOKEN_QUERY, &mut token);
        let _ = CloseHandle(p);
        opened.ok()?;
        // 结构里带指针，缓冲区按 8 字节对齐
        let mut buf = [0u64; 16];
        let mut n = 0;
        let r = GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr().cast()),
            std::mem::size_of_val(&buf) as u32,
            &mut n,
        );
        let _ = CloseHandle(token);
        r.ok()?;
        let sid = (*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL)).Label.Sid;
        let last = (*GetSidSubAuthorityCount(sid)).checked_sub(1)?;
        Some(*GetSidSubAuthority(sid, last as u32))
    }
}

pub fn windows() -> Result<Vec<App>, String> {
    let own = integrity(std::process::id());
    Ok(top_level()
        .into_iter()
        .filter(|&h| is_app_window(h))
        .filter_map(|h| {
            let pid = pid_of(h);
            let app = exe_path(pid)?.file_name()?.to_string_lossy().into_owned();
            let minimized = unsafe { IsIconic(h).as_bool() };
            let elevated = match (own, integrity(pid)) {
                (Some(own), Some(level)) => level > own,
                // 权限更高的进程，连它的令牌都不让看
                (_, level) => level.is_none(),
            };
            Some(App {
                window_id: h.0,
                app,
                pid,
                title: title(h),
                rect: frame(h),
                minimized,
                elevated,
            })
        })
        .collect())
}

/// 这个程序开着的全部窗口（含弹窗，以及嵌在里面的 Java 进程弹出的）。
pub fn app_windows(app: &App) -> Vec<App> {
    let mut all = windows().unwrap_or_default();
    all.retain(|w| same_program(HWND(app.window_id), HWND(w.window_id)));
    all
}

/// 各显示器范围，主显示器（原点在 0,0）排第一。
pub fn monitors() -> Result<Vec<Rect>, String> {
    unsafe extern "system" fn cb(_: HMONITOR, _: HDC, r: *mut RECT, l: LPARAM) -> BOOL {
        (*(l.0 as *mut Vec<Rect>)).push(to_rect(*r));
        TRUE
    }
    let mut v: Vec<Rect> = Vec::new();
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(cb), LPARAM(&mut v as *mut _ as isize)) };
    v.sort_by_key(|r| (r.x, r.y) != (0, 0));
    Ok(v)
}

/// 在 w×h 的内存位图上执行 `draw(内存DC, 屏幕DC)`，再取回 RGB 像素。
fn gdi_capture(w: i32, h: i32, draw: impl FnOnce(HDC, HDC) -> bool) -> Result<RgbImage, String> {
    if w <= 0 || h <= 0 {
        return Err("窗口大小为 0，截不到".into());
    }
    unsafe {
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(screen);
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp);
        let drawn = draw(mem, screen);
        // GetDIBits 要求位图已从 DC 里选出
        SelectObject(mem, old);
        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let lines = GetDIBits(
            screen,
            bmp,
            0,
            h as u32,
            Some(buf.as_mut_ptr().cast()),
            &mut bi,
            DIB_RGB_COLORS,
        );
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        if !drawn || lines == 0 {
            return Err("截图失败".into());
        }
        let rgb = buf
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|p| [p[2], p[1], p[0]])
            .collect();
        Ok(RgbImage::from_raw(w as u32, h as u32, rgb).expect("缓冲区大小与尺寸一致"))
    }
}

/// 块里只有一种颜色。
fn flat(shot: &Shot, r: Rect) -> bool {
    let (w, h) = shot.image.dimensions();
    let all = Rect {
        x: shot.origin.0,
        y: shot.origin.1,
        w: w as i32,
        h: h as i32,
    };
    let Some(r) = r.intersect(&all) else {
        return false;
    };
    let at = |x: i32, y: i32| shot.image.get_pixel((x - all.x) as u32, (y - all.y) as u32);
    let first = at(r.x, r.y);
    (r.y..r.bottom()).all(|y| (r.x..r.right()).all(|x| at(x, y) == first))
}

pub fn capture_window(app: &App) -> Result<Shot, String> {
    let h = HWND(app.window_id);
    let mut shot = capture_once(app)?;
    // NC 是嵌在 UClient 里的另一个进程画的，偶尔只截到外壳、里面一片空白（实测）：
    // Java 区域顶部一条是纯色就重截
    let java = descendants(h)
        .into_iter()
        .find(|&c| class(c) == "SunAwtFrame");
    if let Some(c) = java {
        // 往里缩 20 像素，避开外壳标题栏下面的分隔线和边框
        let f = frame(c);
        let strip = Rect {
            x: f.x + 20,
            y: f.y + 20,
            w: f.w - 40,
            h: 60,
        };
        for _ in 0..4 {
            if !flat(&shot, strip) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
            shot = capture_once(app)?;
        }
    }
    Ok(shot)
}

fn capture_once(app: &App) -> Result<Shot, String> {
    let h = HWND(app.window_id);
    unsafe {
        if !IsWindow(h).as_bool() {
            return Err("窗口已经关闭，请重新调 list_apps".into());
        }
        if IsIconic(h).as_bool() {
            return Err(format!(
                "{} 的窗口已最小化，截不到。请用户把它还原（不必放到最前面）",
                app.app
            ));
        }
        // 截图要目标程序自己画，卡死的程序会让这里一直等
        if IsHungAppWindow(h).as_bool() {
            return Err(HUNG.into());
        }
        let mut wr = RECT::default();
        GetWindowRect(h, &mut wr).map_err(|e| e.to_string())?;
        let (w, hh) = (wr.right - wr.left, wr.bottom - wr.top);
        // 不感知缩放的窗口（如 NC）画出来是未放大的原始画面，只占左上一块（第零期约 80%）；
        // 按主屏缩放的程序放到缩放更小的副屏上则相反，画出来比窗口大。
        // 裁出实际画面再缩放回窗口大小，图上像素才与屏幕物理像素对得上。
        let (wd, md) = (GetDpiForWindow(h) as i32, monitor_dpi(h) as i32);
        let (cw, ch) = if wd == 0 {
            (w, hh)
        } else {
            (w * wd / md, hh * wd / md)
        };
        let mut img = gdi_capture(w.max(cw), hh.max(ch), |mem, _| {
            PrintWindow(h, mem, PW_RENDERFULLCONTENT).as_bool()
        })?;
        if (cw, ch) != (w, hh) {
            img = imageops::resize(
                &imageops::crop_imm(&img, 0, 0, cw as u32, ch as u32).to_image(),
                w as u32,
                hh as u32,
                FilterType::Triangle,
            );
        }
        let f = frame(h);
        let (dx, dy) = ((f.x - wr.left).max(0) as u32, (f.y - wr.top).max(0) as u32);
        let img = imageops::crop_imm(&img, dx, dy, f.w as u32, f.h as u32).to_image();
        Ok(Shot {
            image: img,
            origin: (f.x, f.y),
        })
    }
}

/// 锁屏、UAC 确认框时输入桌面不是 Default，截出来是黑的：直接报原因，不返回黑图。
fn ensure_input_desktop() -> Result<(), String> {
    const MSG: &str = "屏幕已锁定或正在显示管理员确认（UAC）窗口，截不到屏幕";
    unsafe {
        let d = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            .map_err(|_| MSG.to_string())?;
        let mut name = [0u16; 64];
        let ok = GetUserObjectInformationW(
            HANDLE(d.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            128,
            None,
        );
        let _ = CloseDesktop(d);
        let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
        if ok.is_err() || String::from_utf16_lossy(&name[..len]) != "Default" {
            return Err(MSG.into());
        }
    }
    Ok(())
}

/// 截虚拟桌面上的一块（默认全部显示器），`hide` 里的矩形涂黑。
pub fn capture_screen(region: Option<Rect>, hide: &[Rect]) -> Result<Shot, String> {
    ensure_input_desktop()?;
    let all = unsafe {
        Rect {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN),
            y: GetSystemMetrics(SM_YVIRTUALSCREEN),
            w: GetSystemMetrics(SM_CXVIRTUALSCREEN),
            h: GetSystemMetrics(SM_CYVIRTUALSCREEN),
        }
    };
    let r = match region {
        Some(r) => r.intersect(&all).ok_or("区域不在屏幕范围内")?,
        None => all,
    };
    let mut img = gdi_capture(r.w, r.h, |mem, screen| unsafe {
        BitBlt(mem, 0, 0, r.w, r.h, screen, r.x, r.y, SRCCOPY | CAPTUREBLT).is_ok()
    })?;
    for b in hide.iter().filter_map(|b| b.intersect(&r)) {
        label::fill(
            &mut img,
            Rect {
                x: b.x - r.x,
                y: b.y - r.y,
                ..b
            },
            label::BLACK,
        );
    }
    Ok(Shot {
        image: img,
        origin: (r.x, r.y),
    })
}

/// Java 程序（NC 的 SunAwtFrame 是嵌在 UClient 窗口里的跨进程子窗口）走 Java Access Bridge，其余走 UIA。
/// `tables`：Java 表格连内容一起读（比较慢）。
pub fn elements(app: &App, tables: bool) -> Result<Vec<Elem>, String> {
    let Some((frame, dll, scale)) = java_target(app)? else {
        return uia::read(HWND(app.window_id));
    };
    let mut v = jab::read(frame.0, dll, scale, tables)?;
    super::pair_labels(&mut v);
    Ok(v)
}

/// 在后台动手：Java 程序走 Java Access Bridge，老式控件发消息；都不是返回 None，由调用方改用前台。
pub fn back_act(app: &App, e: &Elem, action: super::BackAct) -> Result<Option<String>, String> {
    if super::trail::stopped() {
        return Err(super::trail::STOPPED.into());
    }
    let done = match java_target(app)? {
        Some((frame, dll, scale)) => {
            // 填字段会短暂抢前台，不能和前台操作同时做
            let _one = match action {
                super::BackAct::SetText(_) => Some(super::input::exclusive()?),
                super::BackAct::Click => None,
            };
            jab::act(frame.0, dll, scale, &e.kind, e.rect, action).map(Some)?
        }
        None => native::act(app, e.rect, &action)?,
    };
    let (x, y) = (e.rect.x + e.rect.w / 2, e.rect.y + e.rect.h / 2);
    // 目标被别的窗口挡住时不闪，免得看着像点了上面那个窗口
    let on_top = unsafe { WindowFromPoint(POINT { x, y }) };
    if done.is_some() && same_program(HWND(app.window_id), on_top) {
        overlay::ring(x, y);
    }
    Ok(done)
}

/// `h` 是不是目标程序的窗口：目标窗口自己、同进程的弹窗和菜单，
/// 或者嵌在目标窗口里的子进程的（NC 的界面是嵌在 UClient 里的 javaw）。
pub(super) fn same_program(target: HWND, h: HWND) -> bool {
    let pid = pid_of(h);
    (unsafe { GetAncestor(h, GA_ROOT) }) == target
        || pid_of(target) == pid
        || descendants(target).into_iter().any(|c| pid_of(c) == pid)
}

/// 与 `h` 同一个进程的、用户看得到的窗口。
pub(super) fn own_windows(h: HWND) -> Vec<HWND> {
    let pid = pid_of(h);
    top_level()
        .into_iter()
        .filter(|&w| pid_of(w) == pid && is_app_window(w))
        .collect()
}

/// 与 `frame` 同一个 Java 进程的、显示着的弹窗。
pub(super) fn java_dialogs(frame: HWND) -> Vec<HWND> {
    let pid = pid_of(frame);
    top_level()
        .into_iter()
        .filter(|&h| {
            unsafe { IsWindowVisible(h) }.as_bool()
                && pid_of(h) == pid
                && class(h) == "SunAwtDialog"
        })
        .collect()
}

/// 窗口里的 Java 窗体、桥的 DLL、Java 逻辑像素到屏幕物理像素的倍数。不是 Java 程序返回 None。
fn java_target(app: &App) -> Result<Option<(HWND, std::path::PathBuf, f64)>, String> {
    let h = HWND(app.window_id);
    let java = std::iter::once(h)
        .chain(descendants(h))
        .find(|&c| matches!(class(c).as_str(), "SunAwtFrame" | "SunAwtDialog"));
    let Some(frame) = java else {
        return Ok(None);
    };
    // DLL 从目标 Java 进程自己的运行环境里加载：JRE 布局在 bin 下，JDK 布局（NC 自带的就是）在 jre\bin 下
    let exe = exe_path(pid_of(frame)).ok_or("找不到这个 Java 程序的安装位置")?;
    let bin = exe.parent().ok_or("找不到这个 Java 程序的安装位置")?;
    let dll = [bin.join(JAB_DLL), bin.join("..").join("jre").join("bin").join(JAB_DLL)]
        .into_iter()
        .find(|p| p.exists())
        .ok_or("这个 Java 程序的运行环境里没有 Java Access Bridge（WindowsAccessBridge-64.dll），读不了界面元素")?;
    // Java 给的是它自己的逻辑像素；不感知缩放时要乘显示器缩放才是物理像素
    let scale = monitor_dpi(frame) as f64 / unsafe { GetDpiForWindow(frame) }.max(1) as f64;
    Ok(Some((frame, dll, scale)))
}

/// 启动应用但不抢前台。`target` 可以是程序名（走系统的 App Paths 登记，如 excel）、完整路径或文档路径。
pub fn open(target: &str) -> Result<(), String> {
    use windows::core::{w, HSTRING};
    use windows::Win32::UI::Shell::ShellExecuteW;
    let r = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(target),
            None,
            None,
            SW_SHOWNOACTIVATE,
        )
    };
    // 返回值大于 32 表示成功（ShellExecute 的历史约定）
    if r.0 as usize <= 32 {
        return Err(format!(
            "启动「{target}」失败（错误码 {}），确认程序名或路径是否正确",
            r.0
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_looks_only_inside_the_given_area() {
        let mut image = RgbImage::new(100, 100);
        image.put_pixel(50, 50, image::Rgb([255; 3]));
        let shot = Shot {
            image,
            origin: (-10, 20),
        };
        let area = |y, h| Rect {
            x: -10,
            y,
            w: 100,
            h,
        };
        assert!(flat(&shot, area(20, 50)));
        assert!(!flat(&shot, area(20, 51)));
        assert!(!flat(&shot, area(500, 10)));
    }
}
