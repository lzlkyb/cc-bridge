//! Windows：枚举应用窗口、截图（窗口用 PrintWindow，全屏用 BitBlt）、按窗口选 UIA 或 Java Access Bridge 读元素。
//! cc-bridge 进程按每显示器 DPI 感知运行，这里拿到的坐标都是物理像素。

use std::path::PathBuf;

use image::imageops;
use image::RgbImage;
use windows::core::PWSTR;
use windows::Win32::Foundation::{
    CloseHandle, BOOL, HANDLE, HWND, LPARAM, POINT, RECT, TRUE, WPARAM,
};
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

use super::{jab, label, native, overlay, uia, App, Elem, Rect, Shot, Tables};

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

pub const HUNG: &str = "这个程序没有响应（可能卡住了），稍后再试";
pub const CLOSED: &str = "窗口已经关闭，请重新调 list_apps";

/// 嵌在窗口里的 Java 界面（NC 在 UClient 里就是这样）。
fn java_child(h: HWND) -> Option<HWND> {
    descendants(h)
        .into_iter()
        .find(|&c| class(c) == "SunAwtFrame")
}

/// 程序还在处理消息。读元素、截图都要它自己配合，卡死时会一直等下去，所以先问一声。
/// 系统要卡住 5 秒后才认定「未响应」，不能只靠 IsHungAppWindow。
pub fn check_alive(app: &App) -> Result<(), String> {
    let h = HWND(app.window_id);
    for w in std::iter::once(h).chain(java_child(h)) {
        let answered = unsafe {
            SendMessageTimeoutW(
                w,
                WM_NULL,
                WPARAM(0),
                LPARAM(0),
                SMTO_ABORTIFHUNG,
                2000,
                None,
            )
        };
        if answered.0 == 0 {
            let open = unsafe { IsWindow(h) }.as_bool();
            return Err(if open { HUNG } else { CLOSED }.into());
        }
    }
    Ok(())
}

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

/// 屏幕上的这一块只有一种颜色。
fn flat(shot: &Shot, r: Rect) -> bool {
    let Some(r) = shot.area(r) else {
        return false;
    };
    let at = |x: i32, y: i32| shot.image.get_pixel(x as u32, y as u32);
    let first = at(r.x, r.y);
    (r.y..r.bottom()).all(|y| (r.x..r.right()).all(|x| at(x, y) == first))
}

pub fn capture_window(app: &App) -> Result<Shot, String> {
    let mut shot = capture_once(app)?;
    // NC 是嵌在 UClient 里的另一个进程画的，偶尔只截到外壳、里面一片空白（实测）：
    // Java 区域顶部一条是纯色就重截
    if let Some(c) = java_child(HWND(app.window_id)) {
        // 往里缩 20 像素，避开外壳标题栏下面的分隔线和边框
        let f = frame(c);
        let inside = Rect {
            x: f.x + 20,
            y: f.y + 20,
            w: f.w - 40,
            h: f.h - 40,
        };
        let strip = Rect { h: 60, ..inside };
        for _ in 0..2 {
            if !flat(&shot, strip) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
            shot = capture_once(app)?;
        }
        // 还是整片空白：换成只截 Java 那一块贴回去，再不行就如实标出来
        shot.blank = flat(&shot, inside) && !patch(&mut shot, c, inside);
    }
    Ok(shot)
}

fn patch(shot: &mut Shot, child: HWND, inside: Rect) -> bool {
    let f = frame(child);
    let dpi = unsafe { GetDpiForWindow(child) }.max(1);
    let zoom = monitor_dpi(child) as f64 / dpi as f64;
    let px = |v: i32| (v as f64 / zoom).round() as i32;
    [PRINT_WINDOW_FLAGS(0), PW_RENDERFULLCONTENT]
        .into_iter()
        .any(|flag| {
            let img = gdi_capture(px(f.w), px(f.h), |mem, _| unsafe {
                PrintWindow(child, mem, flag).as_bool()
            });
            let (Ok(img), Some(to)) = (img, shot.area(f)) else {
                return false;
            };
            let mut piece = Shot::new(img, (f.x, f.y));
            piece.zoom = zoom;
            if flat(&piece, inside) {
                return false;
            }
            let img = imageops::thumbnail(&piece.image, to.w as u32, to.h as u32);
            imageops::replace(&mut shot.image, &img, to.x as i64, to.y as i64);
            true
        })
}

fn capture_once(app: &App) -> Result<Shot, String> {
    let h = HWND(app.window_id);
    unsafe {
        if !IsWindow(h).as_bool() {
            return Err(CLOSED.into());
        }
        if IsIconic(h).as_bool() {
            return Err(format!(
                "{} 的窗口已最小化，截不到。请用户把它还原（不必放到最前面）",
                app.app
            ));
        }
        // 截图要目标程序自己画
        check_alive(app)?;
        let mut wr = RECT::default();
        GetWindowRect(h, &mut wr).map_err(|e| e.to_string())?;
        // 不感知缩放的窗口（如 NC）画出来是未放大的原始画面（第零期约 80%）；
        // 按主屏缩放的程序放到缩放更小的副屏上则相反，画出来比窗口大。
        // 保留原始画面，比例记在 zoom 里：放大再缩小白白花时间。
        let (wd, md) = (GetDpiForWindow(h), monitor_dpi(h));
        let zoom = if wd == 0 { 1.0 } else { md as f64 / wd as f64 };
        let px = |v: i32| (v as f64 / zoom).round() as i32;
        let img = gdi_capture(px(wr.right - wr.left), px(wr.bottom - wr.top), |mem, _| {
            PrintWindow(h, mem, PW_RENDERFULLCONTENT).as_bool()
        })?;
        let f = frame(h);
        let (dx, dy) = (px(f.x - wr.left).max(0), px(f.y - wr.top).max(0));
        let img = imageops::crop_imm(&img, dx as u32, dy as u32, px(f.w) as u32, px(f.h) as u32);
        let mut shot = Shot::new(img.to_image(), (f.x, f.y));
        shot.zoom = zoom;
        // 光标宽度跟着屏幕缩放变
        let caret = |v: u32| (v as f64 * md as f64 / 96.0 / zoom).round() as u32;
        shot.caret = (caret(4), caret(60));
        Ok(shot)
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
    Ok(Shot::new(img, (r.x, r.y)))
}

/// Java 程序（NC 的 SunAwtFrame 是嵌在 UClient 窗口里的跨进程子窗口）走 Java Access Bridge，其余走 UIA。
pub fn elements(app: &App, tables: Tables) -> Result<Vec<Elem>, String> {
    check_alive(app)?;
    let Some((frame, dll, scale)) = java_target(app)? else {
        return uia::read(HWND(app.window_id));
    };
    let mut v = jab::read(frame.0, dll, scale, tables)?;
    super::pair_labels(&mut v);
    Ok(v)
}

/// 上一次读或点 Java 界面还没返回。
pub fn java_busy() -> bool {
    jab::busy()
}

pub fn is_java(app: &App) -> bool {
    let h = HWND(app.window_id);
    class(h).starts_with("SunAwt") || java_child(h).is_some()
}

/// 在后台动手：Java 程序走 Java Access Bridge，老式控件发消息；都不是返回 None，由调用方改用前台。
pub fn back_act(app: &App, e: &Elem, action: super::BackAct) -> Result<Option<String>, String> {
    if super::trail::stopped() {
        return Err(super::trail::STOPPED.into());
    }
    let done = match java_target(app)? {
        // 用接口点按钮，Java 那边要等它弹出的窗口关掉才返回，期间谁都读不了弹窗里的内容（实测，
        // 换个进程也一样）。真实鼠标点没有这个问题。窗口最小化时没法用鼠标，还走接口
        Some(_)
            if matches!(action, super::BackAct::Click)
                && matches!(e.kind.as_str(), "push button" | "menu item")
                && !app.minimized =>
        {
            None
        }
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
        overlay::point(x, y);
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
        let shot = Shot::new(image, (-10, 20));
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
