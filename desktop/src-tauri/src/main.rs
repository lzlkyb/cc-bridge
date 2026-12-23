#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Arc;

#[cfg(not(target_os = "macos"))]
use png::Decoder;
use tauri::tray::TrayIconBuilder;
use tauri::Emitter;
use tauri::Listener;
use tauri::Manager;
#[cfg(feature = "notifications")]
use tauri_plugin_notification::NotificationExt;

use cc_bridge_desktop::*;

#[cfg(any(target_os = "windows", target_os = "macos"))]
mod webview_crash;

/// 统一 toast 通知辅助：notifications feature 关闭时为 no-op。
/// 集中一处门控，避免每个调用点重复 #[cfg]。
#[cfg(feature = "notifications")]
fn notify_toast(handle: &tauri::AppHandle, body: &str) {
    // 失败必须留痕。mac 上桌面通知走 mac-notification-sys（NSUserNotification），
    // 应用不在 LaunchServices 认得的位置、或系统侧关掉了本应用通知时，show() 返回 Err。
    // 而插件 desktop 侧的 permission_state() / request_permission() 是硬编码返回 Granted 的
    // 空实现（tauri-plugin-notification 2.3.3/src/desktop.rs:61-66），查不出真实授权状态——
    // 所以这个 Err 是唯一的信号，原先 `let _ =` 吞掉后用户和日志都看不见。
    if let Err(e) = handle
        .notification()
        .builder()
        .title(branding::APP_DISPLAY_NAME)
        .body(body)
        .show()
    {
        log::warn!("桌面通知发送失败：{e}");
    }
}

#[cfg(not(feature = "notifications"))]
fn notify_toast(_handle: &tauri::AppHandle, _body: &str) {}

/// 窗口此刻是否「对用户可见」。**纯函数**，两个入参都是现成的 syscall 结果。
///
/// 为什么值得单开一个函数：**最小化必须算不可见**。Windows 上 `is_visible()` 走
/// `IsWindowVisible()`，而最小化并不改变 `WS_VISIBLE`，所以窗口缩在任务栏里时它
/// 依旧返回 `true`。前端暂停判断（[`sync_window_visibility`]）靠的就是这个区别；
/// 托盘三态判断也依赖同一事实，只是它用 `is_minimized()` 显式分了三支，没有走本函数。
///
/// 两个默认值刻意不同：读失败时 `visible` 按可见、`minimized` 按未最小化，合起来
/// 就是「宁可漏暂停，也不能把用户正看着的界面冻住」。
fn window_is_visible(visible: bool, minimized: bool) -> bool {
    visible && !minimized
}

/// 收到 `RunEvent::ExitRequested { code }` 时是否要拦下这次退出。
///
/// 两条规则的来源不同，别合并：
///
/// - `code: Some(_)` = 程序自己调了 `exit()`（托盘「退出」、更新安装后的重启）⇒ **永远放行**。
///   这里拦一下，用户从托盘点「退出」就会毫无反应。
/// - `code: None` = 用户交互触发的退出。tauri 的字段语义就是
///   「`None` when the exit is requested by user interaction」，**Cmd+Q 也算**。
///   此时看窗口还在不在：
///   - 窗口没了 ⇒ Windows 上「关掉最后一个窗口」的默认行为。cc-bridge 是常驻托盘服务，
///     MCP 服务不能跟着窗口一起死 ⇒ **拦下**。
///   - 窗口还在 ⇒ 只能是 Cmd+Q 这类显式退出（mac 上关窗只 hide 不 destroy，
///     永远不会走到这里）⇒ **放行**，让 `RunEvent::Exit` 去清理 SSH / MCP / claude 子进程。
///
/// 这段曾经无条件 `prevent_exit()`，代价是 **mac 上 Cmd+Q 彻底失效**，而且退出路径上的
/// 子进程清理从未被 Cmd+Q 触发过（用户只能强退，留下活的 sshd 会话）。
fn should_prevent_exit(code: Option<i32>, window_alive: bool) -> bool {
    match code {
        Some(_) => false,
        None => !window_alive,
    }
}

/// 主窗口「是否对用户不可见」的模块级状态。
///
/// 提升到模块级，是为了让四个写入点（托盘收起 / 关窗 / 系统最小化 / 5s 状态复核）
/// 共用同一个边沿判断，**只在真正翻转时才通知前端**。
///
/// 若各写各的 static（`sync_window_visibility` 与 `Resized` 原先各有一个），
/// 5s 复核那条路会每次都把自己判成「刚翻转」，重复给前端发同一方向的 IPC。
static MAIN_HIDDEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 「主窗口销毁后要按劫持自救重建一次」的待办标志。
///
/// 只由 `show_or_create_main_window` 在检测到 WebView2 劫持变量时置位，
/// 由 `run` 事件回调里的 `Destroyed` 分支消费。
///
/// **为什么要这个标志，而不是 destroy 之后 sleep 再判窗口**：`destroy()` 是异步投递
/// （见该调用点的长注释），在主线程上 sleep 会连自己要等的那条消息一起堵住。
/// 用「事件到了再重建」代替「轮询等它消失」，既不用阻塞任何线程，也不依赖时序假设。
#[cfg(target_os = "windows")]
static REBUILD_AFTER_DESTROY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 统一改写「主窗口对用户不可见」：只在边沿翻转时通知前端暂停 / 恢复轮询与动画。
///
/// 四个写入点都走这里，一个都不许多：任何一处自己 `emit`，都会和别处的边沿判断
/// 抢 [`MAIN_HIDDEN`]，表现为「有时不暂停」或重复 IPC。
///
/// 这里**只**负责前端暂停。窗口不再被自动销毁（「闲置后释放界面内存」已整体移除，
/// 见 CHANGELOG），所以没有令牌、计时器之类的跨时段状态需要维护。
fn set_main_window_hidden(app: &tauri::AppHandle, hidden: bool) {
    if MAIN_HIDDEN.swap(hidden, std::sync::atomic::Ordering::Relaxed) == hidden {
        return;
    }
    if let Some(st) = app.try_state::<Arc<state::AppState>>() {
        st.ui_hidden
            .store(hidden, std::sync::atomic::Ordering::Relaxed);
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.emit("app:visibility", !hidden);
    }
}

/// 显示主窗口；`get_webview_window("main")` 返回 None 时按 `tauri.conf.json`
/// 里的原配置重建。
///
/// **为何托盘与关窗都只隐藏、不销毁**：webview 那一组进程
/// （BROWSER / gpu-process / renderer / utility ×2 / crashpad）实测占约 **80MB**
/// 专用工作集，`hide()` 一个字节都不释放。早期为了这 80MB，关窗走真销毁，
/// 代价是重开要重新加载前端：页面白一下、终端缓冲清空、分屏布局与滚动位置
/// 全丢；SSH 会话虽然还活着，但输出流已 `detach`、历史不回补，用户眼里就是
/// 「终端断了」。收在托盘是 cc-bridge 的主要使用形态，这个代价每天都在付。
/// 那 80MB 现在是常驻成本——用「闲置多久就拆掉」去换，落在用户头上就是
/// 「窗口自己从任务栏消失」，比省下的内存更贵。
///
/// **为何还留重建分支**：正常路径下窗口只在退出时销毁，None 分支理论上走不到。
/// 留着是因为它一旦真的发生（平台异常、以后的改动），没有兜底就是「点托盘毫无
/// 反应」——与 01281a4 修掉的那个「用户以为应用已经死了」同一种病。
///
/// **安全前提（已逐条核实，隐藏路径同样成立）**：
/// - 托盘挂在 app 上（`TrayIconBuilder::build(app)`），不是窗口级；
/// - MCP 服务跑在 tokio runtime（setup 里 `spawn_mcp_server`）；
/// - 桌面通知全走 `handle.notification()`（IP 变化提示、后台命令完成、
///   MCP `push_notification`），均为 app 级；
/// - IP 变化检测整条链路（refresh_lan_ips → 托盘 tooltip → 通知）全在 Rust 侧；
///   前端的变化横幅靠 `get_status` 的 `ip_changed` 字段渲染，状态在后端，
///   重开窗口后照常显示。
fn show_or_create_main_window(app: &tauri::AppHandle) {
    // 先复位「不可见」标记：窗口可能已被销毁并重建，那一刻同样要复位，否则上一次
    // 收起留下的 true 会把下一次收起当成「没有翻转」吞掉，前端再也不会恢复。
    // 边沿触发，所以对「本来就可见」的情况是空操作，不会多发一次 IPC。
    #[cfg(not(target_os = "macos"))]
    set_main_window_hidden(app, false);
    // 🔴 两个分支都要先做准备，**不能**只放在重建分支。
    //
    // 历史上清理逻辑只写在重建分支里，而那条路在白屏现场根本执行不到：进程活着、
    // 窗口也没被销毁，`get_webview_window` 照样返回 `Some`，于是走下面「只 show
    // 不重建」的分支并直接 return。WebView2 的 loader 每次建环境都重读变量，所以
    // 「把已存在的窗口显示出来」这一步同样在碰它。
    //
    // 🔴 绑定本身要按平台分开：`hijacked` 只喂给下面的 Windows 自救分支，
    // 非 Windows 上它永远是 `false` 且没人读。写成无条件绑定就会在 macOS 的
    // clippy `-D warnings` 下报 `unused variable`（2026-12-13 实测，Windows 侧
    // 看不出来，这个 Build job 因此红了一次）。用 `_` 模式取掉，结构上就不可能出现。
    #[cfg(target_os = "windows")]
    let (hijacked, data_dir) = prepare_webview_environment(app);
    #[cfg(not(target_os = "windows"))]
    let (_, data_dir) = prepare_webview_environment(app);
    if let Some(w) = app.get_webview_window("main") {
        #[cfg(target_os = "macos")]
        mac_window::show(&w, set_main_window_hidden);
        // 最小化时 show() 只是 SW_SHOW，还原不了最小化，必须先 unminimize()。
        // 少了这一步，从任务栏 / 托盘点开会「没有反应」：窗口明明活着，却仍旧缩在
        // 任务栏里——而 is_visible() 在这种情况下依然返回 true，更难看出来。
        #[cfg(not(target_os = "macos"))]
        {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
        // 本次进来时确实清掉了一个仍在的劫持变量，说明有第三方软件**刚刚**还在写它。
        // 这个 webview 是在污染环境下建的，界面已经回不来（环境建失败时它就是一堵白墙，
        // `reload()` 也救不了——没有可重载的页面）。此时销毁重建才是真自救：重建会
        // 重新清变量、并显式钉住自己的 profile。
        //
        // 注意这里**不做自动重试**：只在「确实检测到劫持」时动作，且最多一次。
        // 没检测到劫持就只 show，与改造前完全一致，不给正常用户引入任何新行为。
        //
        // 🔴 **不能在 destroy() 之后 sleep 再判窗口还在不在**（2026-12-13 修）：
        // `Window::destroy()` 只是往事件循环投一条 `WindowMessage::Destroy`
        //（`tauri-runtime-wry` 的 `dispatcher.destroy()`），Windows 上真正摘除窗口是在
        // 主线程处理 `WM_DESTROY` 时（tao `event_loop.rs` 的 WM_DESTROY 分支）。
        // 这个函数绝大多数调用点**就在主线程**（托盘事件、`RunEvent::Reopen`、
        // `run_on_main_thread` 里），此时 sleep 只是把主线程自己堵住 —— 消息一条都
        // 没机会处理，紧接着的 `get_webview_window` 必然仍返回 `Some`，于是代码
        // 走进「保持原样返回」，自救分支等于空转，白屏依旧。非主线程那条路
        // （Windows 单实例的 WM_COPYDATA 回调）反而是正常的，所以这个 bug 只在
        // 用户真正点托盘时暴露。
        //
        // 正确做法是**挂一个待重建标志**，等 `Destroyed` 事件真的到了再重建：
        // 那时 manager 已经摘掉窗口，同 label 可以安全重建，且没有任何线程被阻塞。
        #[cfg(target_os = "windows")]
        if hijacked {
            log::warn!(
                "[WebView2] 劫持变量仍在被写入，销毁现有窗口后重建，让新环境用自己的 profile"
            );
            rebuild_main_window(&w);
        }
        // 本次到此为止。非 Windows 平台本来就只有「显示已有窗口」这一条语义
        // （没有劫持这个概念）；Windows 上即使真的投递了销毁，重建也由 `Destroyed`
        // 事件接手 —— 绝不能在这里往下走，否则会和尚未摘除的窗口撞 label 冲突。
        return;
    }
    // 从配置重建，保证尺寸 / 装饰 / 居中等与首次启动完全一致（不手写一份参数，
    // 否则以后改 tauri.conf.json 会两边不同步）。
    let cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned();
    let Some(cfg) = cfg else {
        log::error!("tauri.conf.json 里找不到 label=main 的窗口配置，无法重建窗口");
        return;
    };
    // 重建前**再清一次**：这条路径既可能是 `Destroyed` 回来后的自救重建，也可能是
    // 窗口早就没了（比如用户点托盘时窗口已被别处销毁）。两种情况下都可能有第三方
    // 软件在别的线程把变量写了回来，而 WebView2 的 loader 每建一个环境都重读它。
    // `remove_var` 幂等，变量本来就不存在时是空操作。
    pin_webview_data_dir();

    match tauri::WebviewWindowBuilder::from_config(app, &cfg) {
        // 配置里 visible=false（防启动闪烁），所以重建后需显式 show。
        Ok(builder) => match with_webview_data_dir(builder, &data_dir).build() {
            Ok(w) => show_new_main_window(&w),
            Err(e) => log::error!("重建主窗口失败: {e}"),
        },
        Err(e) => log::error!("从配置构造窗口 builder 失败: {e}"),
    }
}

/// 销毁主窗口，等 `Destroyed` 事件到了再按原配置重建（劫持自救与崩溃自救共用）。
#[cfg(target_os = "windows")]
fn rebuild_main_window(w: &tauri::WebviewWindow) {
    // 先置标志再 destroy：`Destroyed` 可能在 destroy 返回前就投递到回调，
    // 顺序反过来会漏掉这一次。
    REBUILD_AFTER_DESTROY.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Err(e) = w.destroy() {
        // 销毁没投出去，标志必须撤掉，否则下一次「真正」的销毁会被误当成自救重建。
        REBUILD_AFTER_DESTROY.store(false, std::sync::atomic::Ordering::SeqCst);
        log::error!("[WebView2] 销毁待重建的窗口失败：{e}");
    }
}

/// WebView2 进程崩溃后的自救（由 `webview_crash` 回调）。
///
/// 收在托盘里时只销毁、不重建：重建会把窗口弹出来，替用户做了他没要求的事。
/// 用户下次从托盘打开时，`show_or_create_main_window` 的重建分支会建一个新的。
/// 最小化时 `is_visible()` 仍为 true，照常重建——只销毁的话任务栏按钮会跟着消失。
#[cfg(target_os = "windows")]
fn recover_crashed_main_window(app: &tauri::AppHandle) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };
    if w.is_visible().unwrap_or(true) {
        log::warn!("[WebView2] 界面进程已崩溃，销毁窗口后重建");
        rebuild_main_window(&w);
    } else if let Err(e) = w.destroy() {
        log::error!("[WebView2] 销毁已崩溃的窗口失败：{e}");
    } else {
        log::warn!("[WebView2] 界面进程在后台崩溃，已销毁窗口，下次打开时重建");
    }
}

/// 给窗口打上平台特异的装饰（目前只有 Win11 DWM 圆角）。
///
/// **为何必须抽成函数**：这一步原先只写在 `setup` 里，只作用于启动时创建的
/// 那个窗口。窗口若被重建（`show_or_create_main_window` 的兜底分支），重建路径
/// 没补这一步 —— 于是窗口从圆角变成直角，同一个应用出现两种窗口外观。
/// 现在启动与重建两条路径共用它。
#[cfg(not(target_os = "macos"))]
fn apply_window_decorations(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE,
        };
        if let Ok(hwnd) = window.hwnd() {
            let preference: i32 = 2; // DWMWCP_ROUND = 2（标准圆角，DWM 绘制约 8px；ROUNDSMALL 实为 3）
            unsafe {
                if let Err(e) = DwmSetWindowAttribute(
                    HWND(hwnd.0 as isize),
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    &preference as *const i32 as *const _,
                    std::mem::size_of::<i32>() as u32,
                ) {
                    log::warn!("DWM 圆角设置失败: {:?}", e);
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

fn show_new_main_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    webview_crash::watch(window);
    #[cfg(target_os = "macos")]
    mac_window::show(window, set_main_window_hidden);
    #[cfg(not(target_os = "macos"))]
    {
        // 圆角要在 show 前打上，否则能看到一帧直角。
        apply_window_decorations(window);
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 非 macOS 的彩色小鲸托盘图标，右下角绿点表示运行，灰点表示停止。
#[cfg(not(target_os = "macos"))]
fn build_tray_icon(running: bool) -> tauri::image::Image<'static> {
    const S: u32 = 64;
    const ICON_PNG: &[u8] = include_bytes!("../icons/icon.png");

    // Decode PNG → RGBA pixels
    let decoder = Decoder::new(ICON_PNG);
    let mut reader = match decoder.read_info() {
        Ok(r) => r,
        Err(_) => return fallback_dot(running),
    };
    let info = reader.info();
    let (w, h) = (info.width, info.height);
    let mut src = vec![0u8; (w * h * 4) as usize];
    if reader.next_frame(&mut src).is_err() {
        return fallback_dot(running);
    }

    // Scale to S×S using nearest-neighbor
    let mut rgba = vec![0u8; (S * S * 4) as usize];
    for y in 0..S {
        // 修复：源行 sy 应按源高 h 缩放、源列 sx 应按源宽 w 缩放；此前 w/h 用反，
        // 非正方形图标下 sy 可能超过实际行数导致 si 越界 panic 或色彩错乱。
        let sy = (y as f64 * h as f64 / S as f64) as u32;
        for x in 0..S {
            let sx = (x as f64 * w as f64 / S as f64) as u32;
            let si = ((sy * w + sx) * 4) as usize;
            let di = ((y * S + x) * 4) as usize;
            rgba[di] = src[si];
            rgba[di + 1] = src[si + 1];
            rgba[di + 2] = src[si + 2];
            rgba[di + 3] = src[si + 3];
        }
    }

    // Draw status dot (bottom-right, 8px radius)
    let dot_r = 8;
    let dot_cx = S - dot_r - 1;
    let dot_cy = S - dot_r - 1;
    let (dr, dg, db) = if running {
        (34, 197, 134)
    } else {
        (148, 163, 184)
    };
    for y in 0..S {
        for x in 0..S {
            let dx = x as f32 - dot_cx as f32;
            let dy = y as f32 - dot_cy as f32;
            if (dx * dx + dy * dy) <= (dot_r * dot_r) as f32 {
                let idx = ((y * S + x) * 4) as usize;
                rgba[idx] = dr;
                rgba[idx + 1] = dg;
                rgba[idx + 2] = db;
                rgba[idx + 3] = 255;
            }
        }
    }

    let leaked: &'static [u8] = Box::leak(rgba.into_boxed_slice());
    tauri::image::Image::new(leaked, S, S)
}

/// 图标 PNG 解码失败时的兜底：纯色圆点。只被 `build_tray_icon`（非 mac）用到。
#[cfg(not(target_os = "macos"))]
fn fallback_dot(running: bool) -> tauri::image::Image<'static> {
    const S: u32 = 64;
    let mut rgba = vec![0u8; (S * S * 4) as usize];
    let (cr, cg, cb) = if running {
        (34, 197, 134)
    } else {
        (148, 163, 184)
    };
    let cx = S as f32 / 2.0;
    let cy = S as f32 / 2.0;
    let r = 18.0;
    for y in 0..S {
        for x in 0..S {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            let alpha = if dist <= r - 1.0 {
                255u8
            } else if dist >= r + 1.0 {
                0u8
            } else {
                let t = (r + 1.0 - dist) / 2.0;
                (t * 255.0) as u8
            };
            let idx = ((y * S + x) * 4) as usize;
            rgba[idx] = cr;
            rgba[idx + 1] = cg;
            rgba[idx + 2] = cb;
            rgba[idx + 3] = alpha;
        }
    }
    let leaked: &'static [u8] = Box::leak(rgba.into_boxed_slice());
    tauri::image::Image::new(leaked, S, S)
}

/// 缓存 macOS 彩色小鲸的两种状态，避免更新托盘时重复解码。
#[cfg(target_os = "macos")]
fn tray_icon(running: bool) -> tauri::image::Image<'static> {
    static ICONS: std::sync::OnceLock<(image::RgbaImage, image::RgbaImage)> =
        std::sync::OnceLock::new();
    let (running_icon, stopped_icon) = ICONS.get_or_init(|| {
        (
            tray_shape::mac_status_image(true),
            tray_shape::mac_status_image(false),
        )
    });
    let icon = if running { running_icon } else { stopped_icon };
    tauri::image::Image::new(icon.as_raw(), icon.width(), icon.height())
}

#[cfg(not(target_os = "macos"))]
fn tray_icon(running: bool) -> tauri::image::Image<'static> {
    static ICONS: std::sync::OnceLock<(
        tauri::image::Image<'static>,
        tauri::image::Image<'static>,
    )> = std::sync::OnceLock::new();
    let icons = ICONS.get_or_init(|| (build_tray_icon(true), build_tray_icon(false)));
    (if running { &icons.0 } else { &icons.1 }).clone()
}

/// 托盘状态刷新（带去重）：仅当 running 或 tooltip 文本真正变化时才重设图标/tooltip。
/// 三处刷新点（初始/状态事件/地址变化循环）共享同一 `last` 缓存，消除网络抖动导致的
/// 高频 set_icon 在 Windows 上表现为的图标闪烁（同状态重复重设即闪）。
fn refresh_tray(
    tray: &tauri::tray::TrayIcon,
    running: bool,
    tip: &str,
    last: &std::sync::Arc<std::sync::Mutex<(bool, String)>>,
) {
    let mut g = last.lock().unwrap();
    if g.0 == running && g.1 == tip {
        return; // 无变化，跳过重设（防高频重绘闪烁）
    }
    // 更新 macOS 托盘时会替换 NSImage，明确保留位图的品牌色。
    let _ = tray.set_icon_with_as_template(Some(tray_icon(running)), false);
    let _ = tray.set_tooltip(Some(tip));
    *g = (running, tip.to_string());
}

/// 刷新网卡缓存 → 判定地址是否变化 → 更新托盘 tooltip → 必要时弹通知。一整套。
///
/// **为何抽成函数**：这套逻辑原本只长在「本机地址变化事件」那个 task 里，而那个 task 在
/// 非 Windows 上（`ip_watch::spawn` 是空实现）会直接退出——于是 mac 上托盘提示与桌面通知
/// 就永远不会出现。现在两个 task 共用它：
/// - **5s 轮询 task**：主力。所有平台都跑，保证能力不依赖 OS 事件。
/// - **事件 task**（仅 Windows 实际生效）：低延迟加速器，收到 OS 通知就立即跑一轮。
///
/// `alerting` 必须是**两个 task 共享**的（所以是 `Arc<AtomicBool>` 而不是局部 `let mut`）：
/// 否则 Windows 上事件 task 弹完通知、轮询 task 5s 后看到自己那份 `alerting` 还是 false，
/// 会把同一次地址变化重复弹一遍。
async fn refresh_connection_tray(
    handle: &tauri::AppHandle,
    state: &std::sync::Arc<state::AppState>,
    last_tray: &std::sync::Arc<std::sync::Mutex<(bool, String)>>,
) -> connection_access::ConnectionAccess {
    let access = connection_tray::current_access(state).await;
    let running = state.mcp_running.load(std::sync::atomic::Ordering::Relaxed);
    if let Some(tray) = handle.tray_by_id("main-tray") {
        let service = state
            .service_control
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let tip = format!(
            "{}\n{} · {}\n{}",
            branding::APP_DISPLAY_NAME,
            if access.method == "stable" {
                "隧道连接"
            } else {
                "IP 直连"
            },
            access.short,
            if service.pending.is_some() {
                "本机服务处理中"
            } else if running {
                "本机服务运行中"
            } else {
                "本机服务已停止"
            }
        );
        refresh_tray(&tray, running, &tip, last_tray);
        connection_tray::refresh_menu(handle, state, &access, running);
    }
    access
}

async fn refresh_and_report_ip_change(
    handle: &tauri::AppHandle,
    state: &std::sync::Arc<state::AppState>,
    last_tray: &std::sync::Arc<std::sync::Mutex<(bool, String)>>,
    alerting: &std::sync::atomic::AtomicBool,
) {
    state.refresh_lan_ips();
    let access = refresh_connection_tray(handle, state, last_tray).await;
    let changed = access.method == "direct" && access.state == "ip-changed";
    let was = alerting.swap(changed, std::sync::atomic::Ordering::Relaxed);
    if changed && !was {
        notify_toast(
            handle,
            "直连地址已变化，请从托盘或接入卡复制 IP 替换命令，在服务器执行。",
        );
    }
}

/// 复核主窗口「是否对用户不可见」，仅在状态翻转时通知前端暂停 / 恢复轮询与动画。
///
/// **为何需要它（而不是只靠窗口事件）**：mac 上最小化到 Dock **不产生任何 tao 窗口事件**。
/// 查过 tao 0.37.2 的 macOS 实现，三条都对不上：
///   1. `WindowEvent::Resized` 全平台只从 `window_delegate.rs:122`（`windowDidResize:`）
///      一处发出，而 AppKit 最小化时窗口尺寸没变，根本不会调它；
///   2. 那份 window delegate 里没有 `windowDidMiniaturize` / `windowDidDeminiaturize`；
///   3. 遮挡事件（`Occluded` / `occlusionState`）整个 crate 一处都没有。
///
/// 于是 `on_window_event` 里的 `Resized` 分支在 mac 上永不触发，前端收不到
/// `app:visibility = false`，3s / 5s 两条轮询和 CSS 动画在最小化后照常跑。
///
/// **为何查状态而不是补事件**：状态检查天然覆盖「任何没发事件的隐藏路径」，比逐个平台
/// 补事件更不容易漏，也不必写 objc（那种代码在 Windows 上一行都测不到）。
///
/// **延迟**：mac 侧由 `setup` 里那个 1s 的轻量 tick 驱动（只做本函数的两次状态查询，
/// 不跑 5s tick 那套 IP 刷新 / 提示 / 通知），所以最小化后最多 1s 暂停。Windows 侧靠
/// 上面的 `Resized` 分支，是 0 延迟。三条路径读的是同一个真值，且前端 `recompute()`
/// 与 [`set_main_window_hidden`] 都自带去重，不会互相打架。
///
/// **两项必须都查**：只查 `is_minimized()` 会**破坏现有的托盘隐藏暂停**——收进托盘时窗口
/// `is_minimized()` 是 false，会误发 `visibility = true`，把已经暂停的轮询重新打开。
/// 合起来的判据就是 [`window_is_visible`]；托盘那边是靠 `is_minimized()` 显式分了三支
/// （还原 / 收起 / 唤回），依据的是同一个事实——`is_visible()` 在最小化时仍为 true。
fn sync_window_visibility(handle: &tauri::AppHandle) {
    // 窗口不存在（理论上只有退出途中）→ 没有前端可通知，跳过。
    let Some(w) = handle.get_webview_window("main") else {
        return;
    };
    // 任一成立即视为不可见：收进托盘 / 系统级隐藏应用 → is_visible 为 false；
    // 最小化到 Dock 或任务栏 → is_minimized 为 true。
    // 读失败一律按「可见」处理：宁可漏暂停，也不能误暂停，把用户正看着的界面冻住。
    let hidden = !window_is_visible(
        w.is_visible().unwrap_or(true),
        w.is_minimized().unwrap_or(false),
    );
    set_main_window_hidden(handle, hidden);
}

/// G1 修复：后台周期任务加 panic 恢复。之前 4 个 tauri::async_runtime::spawn 循环任一 panic 后，该循环会
/// 永久静默停止（托盘不刷新/命令注册表不回收/防火墙缓存过期等），用户和日志都无感知。
/// 用 JoinHandle 的 panic 检测做自愈：内层任务 panic → 记录错误日志 → 短暂延迟后重新 spawn。
fn spawn_supervised<F>(name: &'static str, make_task: F)
where
    F: Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        loop {
            let handle = tauri::async_runtime::spawn(make_task());
            match handle.await {
                Ok(()) => {
                    log::warn!("后台任务「{name}」意外正常退出（预期是永久循环），1s 后重启");
                }
                Err(e) => {
                    log::error!("后台任务「{name}」 panic，1s 后自愈重启：{e}");
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
    });
}

/// 清掉机器级的 `WEBVIEW2_USER_DATA_FOLDER`，让 tauri 自己传给 WebView2 的目录生效。
///
/// 🔴 **机器级的 `WEBVIEW2_USER_DATA_FOLDER` 会劫持所有 WebView2 应用的数据目录。**
/// 实测（2026-12-09）装了 GameViewer 的机器上它被写成 `C:\ProgramData\GameViewer\…`，
/// 于是 cc-bridge 与 GameViewer 共用同一个 Chromium profile：单例锁互相抢、`Local State`
/// 的版本对不上。症状不是启动报错，而是最难归因的那一类：
///
/// - 创建 webview 时 `HRESULT 0x8007139F`（「组或资源的状态不是执行请求操作的正确状态」）；
/// - 或页面渲染进程直接崩成 Edge 的「此页存在问题 / Out of Memory」错误页；
/// - 或点「刷新」后页面能出来，但整个窗口点不动。
///
/// 拨正入口只有「在 `Builder::build()` 之前动进程环境」这一条：这个环境变量的优先级
/// **高于**建 webview 时传的 `userDataFolder`（wry 一定会传 `%LOCALAPPDATA%\<identifier>`，
/// 见 tauri `manager::webview`）。变量还在，我们传什么都作废；删掉它，tauri 的目录规则
/// 才生效。删除对之后创建的每个 WebView2 环境都有效，包括重建的主窗口。
///
/// 🔴 **不要改成「自己算一个路径再写回去」**（v3.5.1 就是这么写的，已回滚）：
/// WebView2 会在给定目录**下面再建一层** profile 根目录，于是写 `<identifier>\EBWebView`
/// 实际落到 `<identifier>\EBWebView\EBWebView` —— 一个全新的空 profile。表现是老用户升级后
/// **重新弹出首次使用引导、主题 / 侧栏宽度 / 下载目录全回默认**，而 Rust 侧的 `config.json`
/// 完好无损，属于「看着像新装的」那种最难查的回归。
///
/// 所以这里只**删**不**写**：路径规则永远归 tauri，将来它改规则我们自动跟随；
/// 没被劫持的机器上变量本来就不存在，删除是空操作（零行为变化）。
///
/// 返回 `true` 表示这次调用**确实清掉了一个存在的变量**，也就是机器正被劫持。
/// 调用方据此写一条日志：它把「白屏的病因」变成可观测的事实，而不是事后猜。
#[cfg(target_os = "windows")]
fn pin_webview_data_dir() -> bool {
    // 被第三方软件（腾讯游戏管家 / GameViewer 等）写入的机器级变量名。
    //
    // 常量放在函数体内而不是模块级：它只被这一个 Windows-only 函数使用，
    // 放外面在 macOS 上就是 `never used` 的 dead_code（2026-12-13 clippy 实测）。
    const WEBVIEW2_DATA_VAR: &str = "WEBVIEW2_USER_DATA_FOLDER";
    // WebView2 的 loader 在创建环境时才读它，所以 `Builder::build()` 之前删掉即可。
    let hijacked = std::env::var_os(WEBVIEW2_DATA_VAR).is_some();
    std::env::remove_var(WEBVIEW2_DATA_VAR);
    hijacked
}

#[cfg(not(target_os = "windows"))]
fn pin_webview_data_dir() -> bool {
    false
}

/// 创建 webview 前的统一准备动作：清劫持变量 + 取出去要钉的数据目录。
///
/// **为什么两件事必须一起做**（这是本次调研得出的关键约束）：
///
/// 1. 光清变量、不传 `data_directory`：路径规则完全交给 tauri。tauri 在 Windows 上
///    一定会传 `%LOCALAPPDATA%\<identifier>`（见 tauri `manager/webview.rs` 的
///    「in `windows`, we need to force a data_directory」），所以行为正确，但**依赖
///    上游实现**——它哪天改规则我们就跟着漂。
/// 2. 光传 `data_directory`、不清变量：**无效**。wry 建环境时把 `data_directory` 作为
///    `userDataFolder` 传下去，而环境变量的优先级高于它（微软 WebView2 文档：环境变量
///    → 注册表策略 → 代码传参）。变量还在，传什么都不作数。
///
/// 所以两个动作是配对的，缺一个就白费。这里把它们锁在同一个函数里，让调用方没有
/// 「只做一半」的机会。
///
/// 🔴 目录口径以 tauri 为准：传的是 `app_local_data_dir()`，**不带 `EBWebView` 这层**。
/// wry 自己会在它下面建 profile 根目录。v3.5.1 手动拼过 `…\EBWebView`，结果 WebView2
/// 又在下面叠了一层，老用户升级后 profile 变空、重新弹首次引导 —— 这里不要重犯。
#[cfg(target_os = "windows")]
fn prepare_webview_environment(app: &tauri::AppHandle) -> (bool, Option<std::path::PathBuf>) {
    let hijacked = pin_webview_data_dir();
    if hijacked {
        let line = "检测到 WEBVIEW2_USER_DATA_FOLDER 被第三方软件写入，已在本进程内清除";
        log::warn!("[WebView2] {line}");
        crate::logging::note_ui("HIJACK", line);
    }
    // 拿不到应用目录时返回 None，让 tauri 自己决定（与改造前行为一致，不阻断启动）。
    let dir = app.path().app_local_data_dir().ok();
    (hijacked, dir)
}

#[cfg(not(target_os = "windows"))]
fn prepare_webview_environment(_app: &tauri::AppHandle) -> (bool, Option<std::path::PathBuf>) {
    (false, None)
}

/// 把显式数据目录装到 builder 上。
///
/// 只在拿到目录时调用 `data_directory`：`None` 时原样返回，交给 tauri 的默认规则。
/// 生命周期参数要显式写出——`WebviewWindowBuilder<'a, R, M>` 的 `'a` 来自
/// `from_config(manager: &'a M, ..)`，省略后编译器无法推断返回值该借谁。
fn with_webview_data_dir<'a>(
    builder: tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>,
    dir: &Option<std::path::PathBuf>,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle> {
    match dir {
        Some(dir) => builder.data_directory(dir.clone()),
        None => builder,
    }
}

#[cfg(all(test, target_os = "windows"))]
mod webview_data_dir_tests {
    /// 本文件源码，用来守住「只删不写」这条规则 —— 上面那种回归不能再犯第二次。
    const SRC: &str = include_str!("main.rs");
    const VAR: &str = "WEBVIEW2_USER_DATA_FOLDER";

    /// 本文件里**测试模块之外**的那部分（生产代码）。
    ///
    /// 🔴 为什么要切掉测试模块：`include_str!` 会把包含本文件在内的整份源码读进来，
    /// 于是一条断言里写的字符串字面量（比如 `contains("tauri::RunEvent::WindowEvent {")`）
    /// 本身就会出现在 `SRC` 里，而且往往**排在真实代码之前**。用 `split(..).nth(1)`
    /// 取片段时会先命中这个字面量，切出一段只有断言、没有实现的文本 —— 守卫于是
    /// 在语义上跑偏：要么莫名失败，要么更糟，把「什么都不含」当成「已经满足」放过去。
    ///
    /// 2026-12-13 实测踩到：`self_heal_never_blocks_waiting_for_destroy` 一开始就是这么
    /// 红的。所有「按字符串找位置」的断言都应改用这份切片，别再直接扫 `SRC`。
    ///
    /// ⚠️ 测试模块夹在中间，**后面还有 `fn main()`**。所以这里要把「测试模块之前」
    /// 和「`fn main()` 之后」两段拼起来，不能只取 `next()` —— 否则 `.run()` 回调
    /// （`Destroyed` 的消费端就在里面）会被整段丢掉，守卫退化成永远找不到锚点。
    fn prod_src() -> String {
        let head = SRC
            .split("#[cfg(all(test, target_os = \"windows\"))]\nmod webview_data_dir_tests {")
            .next()
            .expect("split 至少产出一段");
        let tail = SRC
            .split_once("\nfn main() -> Result<(), Box<dyn std::error::Error>> {")
            .expect("main 不见了");
        format!(
            "{head}\nfn main() -> Result<(), Box<dyn std::error::Error>> {{\n{}",
            tail.1
        )
    }

    /// 这些用例读写的是**进程级**环境变量，而 `cargo test` 默认多线程并行。
    ///
    /// 不加这把锁就会互相踩：A 刚 `set_var`，B 的 `remove_var` 把它清掉，
    /// 于是 A 看到 `false` 并断言失败。2026-12-13 的 pre-push 就是这么红的
    /// （单独跑 `cargo test webview_data_dir_tests` 却是绿的，因为只有这几条
    /// 用例在同一个进程里、且并行窗口更窄）。
    ///
    /// 用测试模块内的静态锁而不是引入 `serial_test`：只为几条用例加一个依赖
    /// 不划算，锁在这里也更容易看懂「为什么必须串行」。
    ///
    /// 拿锁的写法统一用 `let _guard = lock();`，别写成 `let _ = ...` ——
    /// 后者会立刻 drop，等于没锁（这是 Rust 里最容易写错的一处）。
    fn lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        // 前一条用例若 panic 会毒化锁；这里不关心数据，直接取回内部值。
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn clears_machine_wide_override() {
        let _guard = lock();
        // 模拟被 GameViewer 之类写坏的机器级变量。
        std::env::set_var(VAR, r"C:\ProgramData\GameViewer\EBWebView");
        let hijacked = super::pin_webview_data_dir();
        assert!(
            std::env::var_os(VAR).is_none(),
            "劫持变量必须被清掉，否则 WebView2 仍会用别人的 profile"
        );
        assert!(
            hijacked,
            "确实清掉了变量就必须如实返回 true，日志要靠它留痕"
        );
    }

    /// 变量本来就不存在时（没被劫持的正常机器）不能报成劫持。
    ///
    /// 这条守的是「别把日志搞成噪音」：正常机器每次启动都写一条 HIJACK，等于把真现场
    /// 淹掉，比不记更糟。
    #[test]
    fn absent_variable_is_not_reported_as_hijack() {
        let _guard = lock();
        std::env::remove_var(VAR);
        assert!(!super::pin_webview_data_dir(), "变量不存在时不该报劫持");
    }

    /// `pin_webview_data_dir` 必须幂等：连续调用第二次不能报劫持。
    #[test]
    fn second_call_does_not_report_again() {
        let _guard = lock();
        std::env::set_var(VAR, r"C:\SomeWhere\EBWebView");
        assert!(super::pin_webview_data_dir(), "第一次应当报劫持");
        assert!(
            !super::pin_webview_data_dir(),
            "已经把变量清掉了，第二次不该再报"
        );
    }

    /// 清理与「钉目录」两个动作必须在**同一个入口**里，且该入口早于窗口创建。
    ///
    /// 这条同时守两个曾经的缺口：
    /// 1. 清理只写在重建分支，而白屏现场走的是「窗口还在」的分支，永远执行不到；
    /// 2. 只清变量不传 `data_directory`（或反过来），二者缺一都无效 ——
    ///    环境变量优先级高于代码传参，见微软 WebView2 文档。
    #[test]
    fn both_actions_are_paired_and_run_before_any_webview_is_created() {
        let src = prod_src();
        let body = src
            .split("fn show_or_create_main_window(app: &tauri::AppHandle) {")
            .nth(1)
            .expect("show_or_create_main_window 不见了")
            .split("fn apply_window_decorations")
            .next()
            .expect("函数边界标记不见了");

        let prepare = body
            .find("prepare_webview_environment(app)")
            .expect("必须走统一入口 prepare_webview_environment");
        let branch = body
            .find("if let Some(w) = app.get_webview_window(\"main\")")
            .expect("窗口存在分支不见了");
        assert!(
            prepare < branch,
            "准备动作必须在分叉之前，否则「窗口还在」那条路又跳过了清理"
        );

        // 配对性：准备函数体内两件事都要有。
        let prep = src
            .split("fn prepare_webview_environment(")
            .nth(1)
            .expect("prepare_webview_environment 不见了")
            .split("#[cfg(not(target_os = \"windows\"))]")
            .next()
            .expect("函数边界标记不见了");
        assert!(
            prep.contains("pin_webview_data_dir()"),
            "必须清掉劫持变量：环境变量优先级高于代码传的目录，不清就传了也白传"
        );
        assert!(
            prep.contains("app_local_data_dir()"),
            "必须取出显式目录：只清变量会让路径规则完全依赖上游实现"
        );

        // 重建路径要把目录真的装到 builder 上。
        assert!(
            body.contains("with_webview_data_dir(builder, &data_dir)"),
            "重建时要把 data_directory 装上，否则第二道保险没生效"
        );
    }

    /// 显式目录必须用 tauri 的口径（`app_local_data_dir()`），**不带** `EBWebView`。
    ///
    /// v3.5.1 手动拼了 `…\EBWebView`，WebView2 又在下面叠一层，落到
    /// `…\EBWebView\EBWebView` —— 一个全新的空 profile，老用户升级后重新弹首次引导。
    #[test]
    fn never_appends_the_profile_subdirectory() {
        assert!(
            !prod_src().contains(".join(\"EBWebView\")"),
            "路径由 tauri 与 WebView2 决定，不要在 main.rs 里拼 profile 子目录名"
        );
    }

    #[test]
    fn never_writes_the_variable_back() {
        // 只判「有没有出现写的动作」，不判路径怎么拼：路径归 tauri，我们不参与。
        assert!(
            !prod_src().contains("env::set_var(\"WEBVIEW2_USER_DATA_FOLDER\""),
            "这里只允许删除该变量；自己写回去会顶掉 tauri 的 data_directory，\
             WebView2 再叠一层目录就把老用户的 profile 换成空的了"
        );
    }

    /// 自救分支**只能**靠 `Destroyed` 事件重建，不许在 destroy 之后阻塞等待。
    ///
    /// 这不是风格问题，是 2026-12-13 的实测缺陷：`Window::destroy()` 只往事件循环
    /// 投一条 `WindowMessage::Destroy`（`tauri-runtime-wry` 的 `dispatcher.destroy()`），
    /// Windows 上真正摘除窗口发生在主线程处理 `WM_DESTROY` 时（tao `event_loop.rs`）。
    /// 而这个函数绝大多数调用点就在主线程（托盘事件、`RunEvent::Reopen`、
    /// `run_on_main_thread`），于是 `thread::sleep` 会把「自己要等的那条消息」
    /// 一起堵住：醒来时窗口还在，`get_webview_window("main")` 仍返回 `Some`，
    /// 代码走进「保持原样返回」—— 自救空转，白屏照旧。
    ///
    /// 所以这里用源码断言把两类写法钉死：函数体里不许 sleep，重建必须由
    /// `REBUILD_AFTER_DESTROY` + `Destroyed` 这条链驱动。
    #[test]
    fn self_heal_never_blocks_waiting_for_destroy() {
        let src = prod_src();
        let body = src
            .split("fn show_or_create_main_window(app: &tauri::AppHandle) {")
            .nth(1)
            .expect("show_or_create_main_window 不见了")
            .split("fn apply_window_decorations")
            .next()
            .expect("函数边界标记不见了");

        assert!(
            !body.contains("thread::sleep"),
            "自救分支不能 sleep 等窗口消失：destroy 是异步投递，在主线程 sleep 会把\
             处理销毁消息的循环一起堵住，醒来时窗口还在，重建被跳过"
        );
        assert!(
            body.contains("REBUILD_AFTER_DESTROY.store(true"),
            "必须挂待重建标志，由 Destroyed 事件驱动重建"
        );
        assert!(
            body.contains("w.destroy()"),
            "检测到劫持时仍要真的销毁旧窗口，否则新 profile 起不来"
        );
        // 标志必须在 destroy **之前**置位：Destroyed 有可能在 destroy 返回前就被
        // 回调消费，顺序反了会白丢一次自救。
        let flag = body
            .find("REBUILD_AFTER_DESTROY.store(true")
            .expect("待重建标志不见了");
        let destroy = body.find("w.destroy()").expect("destroy 不见了");
        assert!(
            flag < destroy,
            "待重建标志必须先于 destroy 置位，否则可能漏掉紧随其后的 Destroyed"
        );

        // 消费端：Destroyed 事件里必须真的重建，且只消费一次。
        let consumer = src
            .split("tauri::RunEvent::WindowEvent {")
            .nth(1)
            .expect("RunEvent::WindowEvent 分支不见了")
            .split("真退出时把外挂 MCP 子进程关干净")
            .next()
            .expect("消费端边界标记不见了");
        assert!(
            consumer.contains("tauri::WindowEvent::Destroyed"),
            "必须在 Destroyed 上处理，而不是别的事件"
        );
        assert!(
            consumer.contains("swap(false"),
            "标志必须原子取反：否则重建后再次触发的 Destroyed 会把进程拖进循环"
        );
        assert!(
            consumer.contains("show_or_create_main_window(app_handle)"),
            "消费端要真的触发重建"
        );
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // 日志必须**最先**就绪：release 版没有控制台，白屏、启动失败这类问题全靠这份文件。
    // 目录在这里只能按平台规则自己推导（拿不到 AppHandle），`setup` 里会用真实的
    // `app_data_dir()` 复核一次（见 `logging::confirm_dir`）。
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    let context = {
        let mut context = context;
        mac_window::configure(&mut context);
        context
    };
    proc_stats::mark_started();
    let log_hint = logging::default_app_data_dir(context.config().identifier.as_str());
    logging::init(&log_hint);

    // 必须在 `Builder::build()`（它按 tauri.conf.json 创建主窗口）之前。
    // 启动这一次也要留痕：被劫持的机器上，这条日志是判断「白屏是不是又被打回原形」
    // 的第一手证据。没有它，用户反馈白屏时我们只能靠猜。
    if pin_webview_data_dir() {
        let line = "启动时检测到 WEBVIEW2_USER_DATA_FOLDER 被第三方软件写入，已在本进程内清除";
        log::warn!("[WebView2] {line}");
        crate::logging::note_ui("HIJACK", line);
    }

    // 紧跟日志之后、任何业务代码之前：setup 里的数据库 / 配置初始化若 panic，
    // 那一行必须先有地方落盘。放在这里也保证钩子捕获的是本进程全部线程。
    logging::install_panic_hook();

    // macOS：从 Finder / Dock / 启动台启动时，进程是 launchd 拉起来的，`PATH` 只有
    // `/usr/bin:/bin:/usr/sbin:/sbin`。用户装的 claude（`~/.local/bin`）、Homebrew、
    // nvm 目录一个都不在里面 —— 表现是「终端里能跑，双击图标就报找不到 claude」，
    // 而且从终端 `open -a` 启动又正常，属于最难排查的那类时好时坏。
    //
    // 放在这里（而不是 `setup` 里）：必须在**任何子进程 spawn 之前**改好环境，
    // 外挂 MCP server 与 AI 执行命令的壳层都靠继承。放在日志之后是为了让失败留痕。
    // 代价：一次登录 shell 启动（典型 100~300ms，2s 硬上限），见 `path_env` 模块注释。
    #[cfg(target_os = "macos")]
    path_env::hydrate_from_login_shell();

    // 抑制子进程（如 netsh）初始化失败时的「应用程序错误」硬弹窗（0xc0000142）。
    // 必须在 spawn 任何 netsh 之前调用，错误模式会被其后创建的子进程继承。
    #[cfg(windows)]
    crate::firewall::suppress_child_error_dialogs();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 重复启动：把界面唤到前台。走 or_create 是为了「窗口万一不存在」时
            // 也能重建——否则用户双击图标会没任何反应。
            show_or_create_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_process::init());

    #[cfg(feature = "notifications")]
    let builder = builder.plugin(tauri_plugin_notification::init());
    // mac 的网页内容进程被系统杀掉时留痕并重新加载（Windows 在 `show_new_main_window` 里挂）。
    #[cfg(target_os = "macos")]
    let builder =
        builder.on_web_content_process_terminate(webview_crash::on_web_content_terminated);

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            #[cfg(target_os = "macos")]
            if let Err(error) = commands::repair_macos_autostart(&handle) {
                log::warn!("检查 macOS 登录项失败：{error}");
            }
            let data_dir = handle
                .path()
                .app_data_dir()
                .map_err(|e| std::io::Error::other(format!("无法解析应用数据目录：{e}")))?;
            // 与 `main` 开头自己推导的目录对一下：不一致就是日志写到了用户找不到的地方。
            logging::confirm_dir(&data_dir);
            logging::prune(&logging::logs_dir(&data_dir));
            health::start(&logging::logs_dir(&data_dir));
            std::fs::create_dir_all(&data_dir)
                .map_err(|e| std::io::Error::other(format!("无法创建应用数据目录：{e}")))?;

            // 白屏看门狗：前端活着就每 15 秒报一声，这里发现「窗口可见却很久没报」
            // 就记一条。渲染进程崩溃另有回调（`webview_crash`），这里兜住前端卡死等没有回调的情况。
            commands::spawn_watchdog(handle.clone());

            let db_conn = db::init_database(&data_dir)
                .map_err(|e| std::io::Error::other(format!("初始化数据库失败：{e}")))?;
            let mut bridge_config = config::load_config(&db_conn)
                .map_err(|e| std::io::Error::other(format!("加载配置失败：{e}")))?;

            // 多设备（P0）：device_id 首启静默生成落盘，此后幂等跳过。兼容性契约：
            // 此步无任何 UI 呈现，multi_device_mode 关闭（默认）时行为与旧版逐字一致。
            if bridge_config.device_id.is_empty() {
                bridge_config.device_id = config::generate_device_id();
                config::save_config_field(
                    &db_conn,
                    "device_id",
                    &serde_json::to_value(&bridge_config.device_id).unwrap(),
                )
                .map_err(|e| std::io::Error::other(format!("写入设备标识失败：{e}")))?;
                log::info!("已生成本机设备身份尾号：{}", bridge_config.device_id);
            }

            // 中转开关要在 config 被 move 进 AppState 之前取出来（下面冷启动用）。
            let bridge_config_relay_enabled = bridge_config.relay_enabled;
            let bridge_config_mobile_enabled = bridge_config.mobile_enabled;
            let app_state = Arc::new(state::AppState::new(db_conn, bridge_config, data_dir));
            app.manage(app_state.clone());

            // mac 不注册，原因见该函数的注释。
            #[cfg(all(feature = "notifications", not(target_os = "macos")))]
            {
                let notification_handle = handle.clone();
                let notification_state = app_state.clone();
                if let Err(error) = commands::register_storage_notification(&handle, move || {
                    let handle = notification_handle.clone();
                    let state = notification_state.clone();
                    let _ = notification_handle.run_on_main_thread(move || {
                        commands::request_storage_navigation(&handle, &state);
                        show_or_create_main_window(&handle);
                    });
                }) {
                    log::warn!("存储提醒注册失败：{error}");
                }
            }

            // 注入 AppHandle 供 MCP 工具调用 Tauri 插件（notification 等）
            #[cfg(feature = "notifications")]
            {
                *app_state.app_handle.lock().unwrap() = Some(app.handle().clone());
            }

            // 审计落盘 → `audit:appended` 事件（日志页即时刷新的数据源）。
            // 无条件注入：它不走 notifications 那条 feature-gated 通道（见 audit.rs 注释）。
            //
            // 注意：注入了句柄**不等于**会发事件——真正要不要发由前端的订阅开关
            // （`set_audit_stream`，日志页挂载时开）决定，默认是**关**。原因见
            // `audit::schedule_notify` 的注释（多 agent 时 emit 会打满 UI/JS 线程）。
            crate::audit::set_emit_handle(Some(app.handle().clone()));
            // 手机连接的事件句柄（入口起停、设备配对 / 撤销 → 侧栏入口刷新）。
            // 只发低频事件，不按请求发射。
            mobile::set_emit_handle(Some(app.handle().clone()));

            // 桌面快捷方式改名迁移（仅 Windows）：安装器钩子只在安装/更新时执行，
            // 首次交互安装时 finish 页勾选创建的图标、以及还没升级的存量用户要在这里兜底。
            // 函数内部只在旧图标仍存在时才起 PowerShell（一次性），后台线程执行、失败静默
            // —— 不为一个图标推迟窗口出现。`log::warn!` 写这里也进不了 app.log
            // （DEFAULT_FILTER 基线是 error），所以干脆不记，避免制造「有日志」的错觉。
            #[cfg(windows)]
            std::thread::spawn(|| {
                let _ = commands::migrate_desktop_shortcut();
            });

            // 模型中转冷启动：开关为真就起监听。
            //
            // 🔴 必须 spawn 到异步运行时、且**不 await**：bind 虽然是毫秒级，但失败时
            // 要退避重试；把这段挂在 setup 主线程上会推迟窗口出现，而窗口出不来
            // 恰恰是用户最直接的不适（下面防火墙探测那段踩过同样的坑）。
            // 失败写进 startup_error 供界面显示，不 panic —— 一个可选服务的端口被占，
            // 不该让整个应用起不来。
            if bridge_config_relay_enabled {
                let relay_state = app_state.clone();
                tauri::async_runtime::spawn(async move {
                    let (threshold, window) = {
                        let config = relay_state.config.read().await;
                        (
                            config.remote_ban_threshold,
                            config.remote_ban_window_min as u64,
                        )
                    };
                    match relay_state.relay.start(threshold, window).await {
                        Ok(addr) => {
                            log::info!("模型中转冷启动成功：{addr}");
                            commands::sync_relay_tunnels(&relay_state).await;
                        }
                        Err(e) => {
                            log::warn!("模型中转冷启动失败：{e}");
                            *relay_state.startup_error.lock().unwrap() = Some(e);
                        }
                    }
                });
            }

            // 手机连接冷启动：上次退出时开关是开的就恢复入口。理由同中转那段——
            // bind 与端口顺延不在 setup 主线程上等；失败记进快照的 lastError 供界面显示。
            if bridge_config_mobile_enabled {
                let mobile_state = app_state.clone();
                tauri::async_runtime::spawn(async move {
                    let lan_enabled = mobile_state.config.read().await.mobile_lan_enabled;
                    if let Err(e) = mobile_state.mobile.start(&mobile_state, lan_enabled).await {
                        log::warn!("手机连接冷启动失败：{e}");
                    }
                });
            }

            // 防火墙能力探测（PowerShell NetSecurity / netsh 是否可用）不在 setup 里做同步调用。
            //
            // 🔴 为什么（2026-11-10）：原实现是 `probe_available()` 直接写在这里，位置在
            // 下面的 `window.show()` **之前**、且跑在主线程上。它内部 `Command::output()`
            // 没有上限，本机实测一次 1.4s（PowerShell 冷启动 + NetSecurity 模块加载），
            // 断网 / 杀软云查杀 / 组策略环境下可以膨胀到几十秒 —— 窗口迟迟不出现，
            // Windows 直接判「未响应」并提示结束进程，正是用户反馈的「断网后卡死」。
            // 现在挪到「防火墙缓存刷新」后台任务里、在第一次查询之前执行（见下方），
            // 探测结果异步写回 `firewall_available`；初值保持 true（乐观），
            // 探测完成前前端不会闪「防火墙检测不可用」告警。

            {
                let state = app_state.clone();
                let handle = app.handle().clone();
                spawn_supervised("SSH 终端进程复核", move || {
                    Box::pin(commands::watch_ssh_sessions(handle.clone(), state.clone()))
                });
            }
            // D2 修复：后台周期性回收空闲路径锁，避免 path_locks 随运行时间无界增长。
            // G1 修复：套 spawn_supervised，panic 后自愈重启而非永久静默停止。
            {
                let gc_state = app_state.clone();
                spawn_supervised("path_locks/cwd_sessions GC", move || {
                    let gc_state = gc_state.clone();
                    Box::pin(async move {
                        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
                        loop {
                            ticker.tick().await;
                            gc_state.gc_path_locks();
                            gc_state.gc_cwd_sessions();
                            gc_state.gc_ssh_helpers();
                            // D 方案：russh 长连接的兜底回收（主要释放是显式 drop）。
                            // 本就在 async 块里，直接 await，不必再套一层 spawn。
                            commands::gc_russh_sessions(&gc_state).await;
                            // 手机已配对设备：全部令牌都过了 7 天的随手清掉，列表才不会越攒越长。
                            // try_lock：这一刻有人正好在读写设备表就跳过，下一轮再来。
                            if let Ok(conn) = gc_state.db.try_lock() {
                                if let Err(e) = crate::mobile::store::purge_expired(
                                    &conn,
                                    crate::mobile::store::now_ms(),
                                ) {
                                    log::warn!("清理过期手机设备失败：{e}");
                                }
                            }
                        }
                    })
                });
            }

            // Updater 插件容错注册：pubkey 已与签名私钥配对（见 tauri.conf.json 的 plugins.updater.pubkey）。
            // 更新源优先级：环境变量 CCBRIDGE_UPDATE_ENDPOINT（逗号分隔多 URL，按顺序故障转移）>
            // tauri.conf.json 的 plugins.updater.endpoints。端点解析在 commands.rs 的 build_updater() 统一处理。
            // 用 match 兜底，避免 dev 环境端点不可达或配置误改导致 updater 初始化失败时拖垮整个应用启动。
            match app
                .handle()
                .plugin(tauri_plugin_updater::Builder::new().build())
            {
                Ok(_) => log::info!(
                    "Updater 插件已启用（更新源默认 tauri.conf.json 的 plugins.updater.endpoints，可用环境变量 CCBRIDGE_UPDATE_ENDPOINT 覆盖）"
                ),
                Err(e) => log::warn!("初始化 Updater 插件失败，已跳过：{e}"),
            }

            tauri::async_runtime::spawn(commands::autostart_ssh_tunnels(
                app.handle().clone(),
                app_state.clone(),
            ));
            tauri::async_runtime::spawn(commands::autostart_stable_connections(
                app.handle().clone(), app_state.clone(),
            ));

            // Spawn MCP HTTP server
            let mcp_state = app_state.clone();
            let mcp_handle = tauri::async_runtime::spawn(async move {
                mcp::http::spawn_mcp_server(mcp_state).await;
            });
            {
                let s = app_state.clone();
                tauri::async_runtime::spawn(async move {
                    let mut h = s.mcp_server_handle.lock().await;
                    *h = Some(mcp_handle);
                });
            }

            // 设置窗口外观与原生事件后再显示（配置初始为 visible=false）。
            if let Some(window) = app.get_webview_window("main") {
                show_new_main_window(&window);
            }

            // System tray
            let menu = connection_tray::menu(app.handle(), None, &commands::ServiceControl::default(),
                app_state.mcp_running.load(std::sync::atomic::Ordering::Relaxed))?;

            let tray_state = app_state.clone();
            let tray_initial_running = tray_state
                .mcp_running
                .load(std::sync::atomic::Ordering::Relaxed);
            TrayIconBuilder::with_id("main-tray")
                .tooltip(branding::APP_DISPLAY_NAME)
                .menu(&menu)
                .icon(tray_icon(tray_initial_running))
                // macOS 直接显示彩色小鲸资源。
                .icon_as_template(false)
                // **必须显式设它**：Tauri 的 `show_menu_on_left_click` 默认为 `true`，
                // 而我们又在 `on_tray_icon_event` 里自己接了左键——于是左键会**同时**
                // 弹菜单（Tauri 默认行为）+ 切换窗口（我们的 handler）。
                //
                // 两个平台惯例相反，所以这里按平台分开：
                // - Windows：左键 = 开/收面板，右键 = 菜单。所以关掉它。
                // - macOS：菜单栏图标的惯例是**左键就开菜单**（右键在菜单栏几乎无人用），
                //   而菜单里已经有「打开面板」，所以保留 true，并在下面的 handler 里
                //   跳过左键 toggle（否则同样会弹菜单 + 切窗口）。
                .show_menu_on_left_click(cfg!(target_os = "macos"))
                .on_tray_icon_event(move |tray_app, event| {
                    // mac 上左键已由系统用于展开菜单，不再额外 toggle 窗口；
                    // 两个参数在该平台下无用，显式丢弃以免变成未使用参数
                    // （CI 的 clippy 跑在 macOS 且带 -D warnings）。
                    #[cfg(target_os = "macos")]
                    let _ = (tray_app, &event);
                    // 左键抬起：toggle 主窗口显隐（右键由 menu 接管）
                    #[cfg(not(target_os = "macos"))]
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        // 三个分支必须分开判：最小化时 is_visible() 仍返回 true
                        // （Windows 上 WS_VISIBLE 不受最小化影响），只凭它一个判，
                        // 「还原最小化」会被误判成「收起」——窗口连同任务栏项一起
                        // 消失，之后再点托盘也只会把它重新藏起来，用户只能杀进程。
                        match tray_app.app_handle().get_webview_window("main") {
                            Some(w) if w.is_minimized().unwrap_or(false) => {
                                show_or_create_main_window(tray_app.app_handle())
                            }
                            Some(w) if w.is_visible().unwrap_or(false) => {
                                // 收起：只隐藏，不销毁。销毁的代价是重开要重新
                                // 加载前端——终端缓冲、分屏布局、滚动位置全丢，
                                // 用户眼里就是终端断了。
                                let _ = w.hide();
                                set_main_window_hidden(tray_app.app_handle(), true);
                            }
                            // 窗口存在但不可见（隐藏态）→ 恢复；窗口万一不存在 → 重建。
                            // 两种情况同一个入口。
                            _ => show_or_create_main_window(tray_app.app_handle()),
                        }
                    }
                })
                .on_menu_event(move |tray_app, event| {
                    // 强制更新期间只放行「打开面板 / 重新加载界面 / 退出」。菜单刷新有周期
                    // （见 refresh_menu 的 key），所以事件可能来自上一拍的旧菜单 —— 必须在
                    // 这里再拦一次。`reload_ui` 放行是安全的：重载后遮罩会重新盖上，它拿不到
                    // 任何绕过更新的能力，只是白屏时唯一的自救口。
                    if tray_state.force_update_active.load(std::sync::atomic::Ordering::SeqCst)
                        && !matches!(event.id.as_ref(), "show" | "reload_ui" | "quit")
                    {
                        return;
                    }
                    match event.id.as_ref() {
                    "show" => show_or_create_main_window(tray_app.app_handle()),
                    "reload_ui" => {
                        let handle = tray_app.app_handle();
                        // 复用 `show_or_create`：它还负责复位「不可见」标记并发
                        // `app:visibility=true`——少了它，重载后的界面会以为自己仍在后台，
                        // 轮询与动画全都停着，看着还是「死的」。
                        let existed = handle.get_webview_window("main").is_some();
                        show_or_create_main_window(handle);
                        // 窗口本来在：重载它。窗口已销毁：`show_or_create` 的重建分支
                        // 已经是完整重载，再 reload 一次只会多闪一帧。
                        if existed {
                            match handle.get_webview_window("main") {
                                Some(window) => {
                                    if let Err(error) = window.reload() {
                                        log::error!("托盘重新加载界面失败：{error}");
                                    } else {
                                        log::info!("用户从托盘重新加载界面");
                                    }
                                }
                                None => log::error!("重新加载界面：显示后仍拿不到主窗口"),
                            }
                        } else {
                            log::warn!("重新加载界面时主窗口不存在，已按重建处理");
                        }
                    }
                    "storage_maintenance" => {
                        commands::request_storage_navigation(tray_app.app_handle(), &tray_state);
                        show_or_create_main_window(tray_app.app_handle());
                    }
                    "configure_access" | "check_access" => {
                        connection_tray::request_navigation(&tray_state, tray_app.app_handle());
                        show_or_create_main_window(tray_app.app_handle());
                    }
                    "copy_address" | "copy_cmd" | "copy_ip_sed" | "copy_token_update" => {
                        let kind = match event.id.as_ref() {
                            "copy_address" => "address", "copy_ip_sed" => "ip-update",
                            "copy_token_update" => "token-update", _ => "command",
                        };
                        let state = tray_state.clone();
                        let handle = tray_app.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            match connection_tray::copy(&state, &handle, kind).await {
                                Ok(()) => notify_toast(&handle, if kind == "address" { "当前接入地址已复制" } else { "当前目标的命令已复制，请在服务器执行后验证" }),
                                Err(error) => notify_toast(&handle, &error),
                            }
                        });
                    }
                    "start_service" | "stop_service" | "restart" => {
                        let action = match event.id.as_ref() { "start_service" => "start", "stop_service" => "stop", _ => "restart" };
                        let state = tray_state.clone();
                        let handle = tray_app.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            match commands::control_service(&state, &handle, action).await {
                                Ok(()) => notify_toast(&handle, if action == "stop" { "本机服务已停止，全部接入受影响" } else { "本机服务已就绪" }),
                                Err(error) => notify_toast(&handle, &format!("本机服务操作失败：{error}")),
                            }
                        });
                    }
                    "quit" => tray_app.exit(0),
                    _ => {}
                    }
                })
                .build(app)?;

            // 托盘状态去重缓存：三处刷新点（初始/状态事件/地址变化循环）共享，
            // 仅在 (running, tooltip) 真正变化时才重设图标，消除网络抖动下的高频重绘闪烁。
            let last_tray =
                std::sync::Arc::new(std::sync::Mutex::new((false, String::new())));

            // Native menus consume the same facts; destroying the webview does not stop this subscription.
            {
                let handle = app.handle().clone();
                let state = app_state.clone();
                let previous = last_tray.clone();
                tauri::async_runtime::spawn(async move { refresh_connection_tray(&handle, &state, &previous).await; });
            }
            for event in ["mcp-status-changed", "stable_connect_changed"] {
                let handle = app.handle().clone();
                let state = app_state.clone();
                let previous = last_tray.clone();
                app.listen(event, move |_| {
                    let handle = handle.clone();
                    let state = state.clone();
                    let previous = previous.clone();
                    tauri::async_runtime::spawn(async move { refresh_connection_tray(&handle, &state, &previous).await; });
                });
            }

            // 本机地址变更检测（方案 C：轮询为主 + OS 事件加速）。
            // 之前用 tokio::select! 把「15s 兜底」与「OS 事件」合在一个 task，OS 事件高频时
            // 兜底分支长期抢不到执行，导致 DHCP 续租 / 同网卡换 IP 这类 OS 不通知的变化漏检、
            // 前端连接页 IP 不刷新。现拆成两个独立 task，彻底消除 select 竞争：
            //   - 轮询 task：每 5s 跑全套（刷新缓存 + 判定变化 + 托盘 tooltip + 通知）。**所有平台**。
            //   - 事件 task：OS 通知触发时做防抖合并后跑同一套，仅作低延迟加速（实际仅 Windows 生效）。
            //
            // 为何轮询 task 必须跑全套（而不是只 `refresh_lan_ips()`）：事件 task 在非 Windows 上
            // 会因通道关闭而直接退出（`ip_watch::spawn` 是空实现）。若只有事件 task 做判定，
            // mac 上托盘提示与桌面通知就永远不会出现。之前就是这么写的，而那个能力在 mac 上
            // “能用”只是因为那个 task 当时在以 100% CPU 空转——修掉热循环后它就露馅了。
            //
            // `ip_alerting` 两个 task 共享，防止同一次地址变化被弹两次通知。
            let ip_alerting = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            {
                let poll_state = app_state.clone();
                let poll_handle = app.handle().clone();
                let poll_last_tray = last_tray.clone();
                let poll_alerting = ip_alerting.clone();
                spawn_supervised("本机地址轮询刷新", move || {
                    let poll_state = poll_state.clone();
                    let poll_handle = poll_handle.clone();
                    let poll_last_tray = poll_last_tray.clone();
                    let poll_alerting = poll_alerting.clone();
                    Box::pin(async move {
                        let mut poll = tokio::time::interval(std::time::Duration::from_secs(5));
                        loop {
                            poll.tick().await;
                            crate::ip_watch::poll();
                            refresh_and_report_ip_change(
                                &poll_handle,
                                &poll_state,
                                &poll_last_tray,
                                &poll_alerting,
                            )
                            .await;
                            // 顺带复核窗口可见性（原因见该函数头注释：mac 最小化不发任何窗口事件）。
                            // 这条是**所有平台**的兜底（事件丢失时仍能纠回来）；mac 另有上面那个
                            // 1s 的专用轻量 tick，负责把最小化后的暂停延迟压进 1s。
                            sync_window_visibility(&poll_handle);
                        }
                    })
                });
            }
            // macOS：最小化到 Dock 时 tao 不发任何窗口事件（依据见 `sync_window_visibility`
            // 头注释），只能轮询。搭在上面那个 5s tick 上的话，最小化后前端动画与轮询最长
            // 还会白跑 5 秒；这里为 mac 单起一个 1s 的**轻量** tick —— 只做两次状态查询，
            // 翻转时才发一次 IPC，不碰 5s tick 那套缓存刷新 / 托盘提示 / 桌面通知。
            // Windows 不需要：它最小化会真发 `Resized`，已经是 0 延迟。
            #[cfg(target_os = "macos")]
            {
                let vis_handle = app.handle().clone();
                spawn_supervised("mac 窗口可见性复核", move || {
                    let vis_handle = vis_handle.clone();
                    Box::pin(async move {
                        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
                        loop {
                            tick.tick().await;
                            sync_window_visibility(&vis_handle);
                        }
                    })
                });
            }
            {
                let handle = app.handle().clone();
                let watch_state = app_state.clone();
                let last_tray = last_tray.clone();
                let event_alerting = ip_alerting.clone();
                crate::ip_watch::spawn_routes();
                // 事件驱动 IP 变化检测（Windows iphlpapi NotifyAddrChange）。
                // ip_watch::spawn 在专用阻塞线程上等待 OS 通知，通过 channel 通知 async 端。
                spawn_supervised("本机地址变化事件", move || {
                    let handle = handle.clone();
                    let watch_state = watch_state.clone();
                    let last_tray = last_tray.clone();
                    let event_alerting = event_alerting.clone();
                    // 每次 panic 自愈重启时重建 channel；旧监听线程会在下次地址变化时
                    // 发现 send 失败并自行退出（它全程阻塞不吃 CPU）。
                    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                    crate::ip_watch::spawn(tx);
                    Box::pin(async move {
                        loop {
                            // 通道关闭（recv 返回 None）说明生产端已经没了，必须退出。
                            //
                            // 🔴 不这么写的后果（mac 用户从 v2.4.0 起 100% 单核占用的真因）：
                            // 非 Windows 平台上 `ip_watch::spawn` 是空实现，参数 `_tx` 一进函数就被 drop，
                            // 于是这里的 `recv()` **立即且永远**返回 None。旧代码用 `let _ =` 把这个信号
                            // 丢掉，而外层 loop 尾部没有任何 sleep —— 整个循环就以 CPU 极限速度转，
                            // 而且每轮都要跑下面的 `refresh_lan_ips()`——那是真去枚举一遍网卡的系统调用。
                            //
                            // Windows 上 sender 由监听线程全程持有，永远走不到这个 break，行为不变。
                            if rx.recv().await.is_none() {
                                log::info!(
                                    "本机地址变化事件：通道已关闭（本平台无 OS 级地址监听），\
                                     退出该监听任务，地址变化改由上层 5s 轮询兜底"
                                );
                                break;
                            }
                            // 防抖：收到首个通知后，在 600ms 窗口内合并后续连续的网络抖动
                            // （Wi-Fi 重连/VPN/DHCP 续租常一次变化伴随多条通知），只处理一次，
                            // 以最终状态为准，避免风暴式重扫网卡与托盘重绘。
                            //
                            // 吸收必须有上限：旧版这里是无限 while，一旦生产端异常刷事件（ip_watch 那个
                            // WSAEFAULT 空转 bug），`is_ok()` 恒真 → 循环永不退出 → 下面的
                            // refresh_lan_ips / 托盘更新从来执行不到，IP 变化检测整个失效。
                            // 现在最多吸 32 条就强制往下走：就算生产端再出问题，功能也不会被拖死。
                            const MAX_COALESCE: usize = 32;
                            let mut coalesced = 0usize;
                            // 必须区分「窗口内又来了一条」与「通道已关闭」：`timeout()` 包着一个
                            // **立即完成**的 future 时返回的是 `Ok(None)`，而 `.is_ok()` 对它是 **true**
                            // —— 于是通道关闭会被误判成「还有事件」，瞬间吸满 32 条。
                            // 上面的 break 已经不会再让它烧 CPU，但这是同一个认知错误，留着下一个人还会踩。
                            while coalesced < MAX_COALESCE
                                && matches!(
                                    tokio::time::timeout(
                                        std::time::Duration::from_millis(600),
                                        rx.recv(),
                                    )
                                    .await,
                                    Ok(Some(()))
                                )
                            {
                                // 窗口内仍有通知到达，继续吸收
                                coalesced += 1;
                            }
                            // OS 通知到达：跑与轮询 task 完全相同的一套（共享 `ip_alerting`，
                            // 所以不会与轮询重复弹通知）。本 task 的唯一价值就是**低延迟**：
                            // 不用等到下一个 5s tick。
                            refresh_and_report_ip_change(
                                &handle,
                                &watch_state,
                                &last_tray,
                                &event_alerting,
                            )
                            .await;
                        }
                    })
                });
            }

            // 后台命令定时清理：每 60s 扫一次，把超过配置的宽限期（默认 2 分钟）的已结束命令从
            // running_commands 注册表里移除（见 commands::cleanup_finished_commands）。
            {
                let cleanup_state = app_state.clone();
                // G1 修复：套 spawn_supervised，panic 后自愈重启而非永久静默停止。
                spawn_supervised("后台命令定时清理", move || {
                    let cleanup_state = cleanup_state.clone();
                    Box::pin(async move {
                        loop {
                            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                            cleanup_state.cleanup_finished_commands().await;
                        }
                    })
                });
            }

            {
                let state = app_state.clone();
                let handle = handle.clone();
                spawn_supervised("存储维护", move || {
                    let state = state.clone();
                    let handle = handle.clone();
                    Box::pin(async move {
                        loop {
                            if let Err(error) = commands::storage_maintenance_tick(&handle, &state).await {
                                log::warn!("存储维护失败：{error}");
                            }
                            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                        }
                    })
                });
            }

            // 防火墙状态定时刷新：初次立即检查一次（保证首屏拿到真实状态），之后每 5 分钟复查，
            // 覆盖「用户在应用运行中开关防火墙 / 增删规则」的场景。get_status 读的是缓存，
            // 不在此间隔内反复跑 netsh（守规则8 的轻量原则）。
            {
                let fw_state = app_state.clone();
                // G1 修复：套 spawn_supervised，panic 后自愈重启而非永久静默停止。
                spawn_supervised("防火墙缓存刷新", move || {
                    let fw_state = fw_state.clone();
                    Box::pin(async move {
                        // 首次先探测「PowerShell(NetSecurity) / netsh 是否可用」，再查缓存。
                        //
                        // 探测本身也是拉起子进程（实测 1.4s），必须放在阻塞线程上：占住
                        // async 工作线程一样会拖慢启动期的其它命令。原实现把这步放在
                        // Tauri setup 主线程、窗口 show 之前 —— 断网环境下就是死等。
                        //
                        // 结果写回 `firewall_available`：false 时后续 `refresh_cache`
                        // 只更新时间戳直接返回，不再反复 spawn 损坏的 netsh / powershell。
                        #[cfg(windows)]
                        {
                            let probe = tauri::async_runtime::spawn_blocking(
                                crate::firewall::probe_available,
                            )
                            .await
                            .unwrap_or(false);
                            *fw_state.firewall_available.lock().unwrap() = probe;
                            log::info!("防火墙能力探测完成：available={probe}");
                        }

                        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(300));
                        {
                            let port = fw_state.config.read().await.port;
                            crate::firewall::refresh_cache(&fw_state, port).await;
                        }
                        loop {
                            ticker.tick().await;
                            let port = fw_state.config.read().await.port;
                            crate::firewall::refresh_cache(&fw_state, port).await;
                        }
                    })
                });
            }

            Ok(())
        })
        .invoke_handler(health::traced(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            mac_window::mac_center_traffic_lights,
            #[cfg(target_os = "macos")]
            mac_window::mac_titlebar_double_click,
            #[cfg(target_os = "macos")]
            mac_window::mac_main_window_mode,
            commands::get_status,
            // 界面异常上报：release 没有 devtools，前端报错只能靠这条通道进日志。
            commands::report_ui_error,
            // 前端诊断（info 级）：手机滑动这类「只有跑起来才知道」的链路取证。
            commands::report_ui_diag,
            // 界面心跳：白屏时前端已死，只能靠「活着就报一声」反推它死了。
            commands::ui_heartbeat,
            // 反馈用诊断包：版本 / 系统 / WebView2 状态 / 日志尾部，一次导出成文本。
            commands::export_diagnostics,
            // 运行日志弹窗：只读读取三份日志尾部，并在文件管理器中定位日志目录。
            commands::read_runtime_logs,
            commands::open_logs_dir,
            // 前端主动推桌面通知（终端 OSC 7501 的 blocked）。受 notify_task_complete 开关控制。
            commands::notify_desktop,
            commands::get_storage_overview,
            commands::preview_storage_cleanup,
            commands::apply_storage_cleanup,
            commands::save_storage_policy,
            commands::take_storage_navigation,
            commands::save_config,
            commands::regenerate_token,
            commands::get_audit_log,
            commands::set_audit_stream,
            // 手机扫码连桥：入口开关、二维码、已配对设备、局域网端口的防火墙。
            commands::mobile_status,
            commands::mobile_runtime_demand,
            commands::mobile_sessions_report,
            commands::mobile_enable,
            commands::mobile_disable,
            commands::mobile_pair_code,
            commands::mobile_retry_tunnel,
            commands::mobile_set_relay,
            commands::mobile_set_lan_enabled,
            commands::mobile_set_default_permission,
            commands::mobile_device_revoke,
            commands::mobile_device_set_permission,
            commands::mobile_firewall_check,
            commands::mobile_open_firewall,
            commands::mobile_execute,
            commands::mobile_session_action_claim,
            commands::mobile_session_action_result,
            commands::mobile_approval_result,
            commands::mobile_input_result,
            commands::mobile_key_result,
            commands::mobile_mouse_result,
            commands::mobile_terminal_frames_report,
            commands::mobile_terminal_history_report,
            commands::get_audit_export,
            commands::get_token_usage,
            commands::get_tls_status,
            commands::read_tls_cert_pem,
            commands::regen_tls_cert,
            commands::browse_directory,
            commands::restart_mcp_server,
            commands::stop_mcp_server,
            commands::start_mcp_server,
            commands::clear_audit_log,
            commands::get_lan_ips,
            commands::probe_lan_ips,
            commands::refresh_bash_detection,
            commands::set_selected_ip,
            commands::get_ip_sed_command,
            commands::get_connection_copy,
            commands::connection_command_copied,
            commands::connection_update_copied,
            commands::confirm_connection_update,
            commands::take_connection_navigation,
            commands::refresh_firewall,
            commands::open_firewall_port,
            commands::get_firewall_diagnosis,
            commands::cleanup_audit_now,
            commands::cleanup_audit_before,
            commands::preview_backup_cleanup,
            commands::cleanup_backups,
            commands::delete_backup,
            commands::delete_backups_of_file,
            commands::create_root_profile,
            commands::delete_root_profile,
            commands::rename_root_profile,
            commands::switch_root_profile,
            commands::get_autostart,
            commands::set_autostart,
            commands::install_dir,
            commands::reveal_install_dir,
            commands::create_desktop_shortcut,
            commands::list_running_commands,
            commands::stop_running_command,
            commands::get_command_output,
            commands::start_update,
            commands::install_prepared_update,
            commands::check_update,
            commands::cancel_update,
            commands::update_install_kind,
            commands::check_update_policy,
            commands::update_activity,
            commands::check_restart_readiness,
            commands::export_config,
            commands::export_config_to_file,
            commands::save_export_text,
            // 外挂 MCP 桥（阶段 6）。这八个**只经 Tauri 暴露给本机面板**，
            // 绝不注册为 MCP 工具——能改它们的配置 = 能以本机用户身份执行任意程序（S1）。
            commands::mcp_bridge_list,
            commands::mcp_bridge_scan,
            commands::mcp_bridge_import,
            commands::mcp_bridge_upsert,
            commands::mcp_bridge_remove,
            commands::mcp_bridge_set_enabled,
            commands::mcp_bridge_set_master,
            commands::mcp_bridge_set_remote_cwd,
            commands::mcp_bridge_set_allowed_tools,
            commands::mcp_bridge_probe,
            commands::mcp_bridge_inspect,
            commands::import_config,
            commands::restore_file,
            commands::get_file_diff,
            commands::get_recent_activity,
            commands::diff_backups,
            commands::reveal_backup_dir,
            commands::reveal_journal_dir,
            commands::browser_site_respond,
            commands::browser_site_pending,
            commands::desktop_running_apps,
            commands::desktop_java_bridge_enabled,
            commands::desktop_enable_java_bridge,
            commands::list_backups,
            // SSH 终端（面板内交互终端，首版密码登录）。仅经 Tauri 暴露给本机面板，
            // 绝不注册为 MCP 工具——凭据只走本机 IPC，不对远程 Claude Code 暴露（S1）。
            commands::ssh_check,
            commands::ssh_connect,
            commands::ssh_closed_sessions,
            commands::ssh_wait_terminal_startup,
            commands::ssh_input,
            commands::ssh_resize,
            commands::ssh_disconnect,
            commands::ssh_output_attach,
            commands::ssh_output_ack,
            commands::ssh_output_detach,
            commands::ssh_list_connections,
            commands::ssh_update_group,
            commands::ssh_save_connection,
            commands::ssh_read_openssh_config,
            commands::ssh_probe_clients,
            commands::ssh_import_read,
            commands::ssh_import_pick_securecrt,
            commands::ssh_import_decode_file,
            commands::ssh_decrypt_secret,
            commands::ssh_delete_connection,
            // 端口转发（同一安全闸 ssh_enabled，不进 MCP）。
            commands::ssh_tunnel_start,
            commands::ssh_tunnel_stop,
            commands::ssh_tunnel_list,
            commands::stable_tunnel_retry,
            commands::ssh_tunnel_retry,
            commands::ssh_forward_context,
            commands::stable_connect_get,
            commands::stable_connect_select,
            commands::stable_connect_start,
            commands::stable_connect_stop,
            commands::stable_connect_cancel,
            commands::stable_connect_inspect,
            commands::stable_connect_folders,
            // 只读：把已保存的凭据解密给本机面板看（不进 MCP、不进审计）。
            commands::ssh_reveal_credential,
            // SFTP 文件传输（同一安全闸 ssh_enabled，仍只经 Tauri 暴露给本机面板）。
            commands::ssh_sftp_list,
            commands::ssh_sftp_get,
            commands::ssh_sftp_put,
            commands::ssh_sftp_cancel,
            commands::ssh_sftp_mkdir,
            commands::ssh_sftp_remove,
            commands::ssh_sftp_remove_compared_file,
            // 重命名 / 移动（批次③；同一 ssh_enabled 闸，仅本机面板）。
            // rename 只改名称、move 只换目录，目标路径都由后端算。
            commands::ssh_sftp_rename,
            commands::ssh_sftp_move,
            // 远程文件读/写/本机编辑器打开（A+C，同一 ssh_enabled 闸，仅本机面板）。
            commands::ssh_file_read,
            commands::ssh_file_write,
            commands::ssh_file_open_external,
            commands::ssh_file_upload_edited,
            // 远端登录身份（uid/gid/组）：文件面板据此预标「你不可读」。
            // 只读一条 `id`，同样过 ssh_enabled 闸、仅本机面板。
            commands::ssh_file_viewer,
            // 批量传输（多源 scp 合并；同一 ssh_enabled 闸，仅本机面板）。
            commands::ssh_sftp_get_many,
            commands::ssh_prepare_download_folder,
            commands::ssh_sftp_put_many,
            // 拖拽上传：只读本机路径的元数据（分辨文件/目录），不读内容。
            commands::local_path_info,
            // 剪贴板图片上传的中转文件（写/删临时目录，带前缀+目录双守卫）。
            commands::temp_file_write,
            commands::read_terminal_clipboard,
            commands::ssh_clipboard_upload_home,
            commands::temp_file_remove,
            // CC 对话：一轮一进程 + --resume，内容全走 `cc-event` 事件 + `cc_snapshot` 快照。
            commands::cc_probe,
            // 铸发内部会话 id：进对话页调一次，之后所有命令带它寻址（3-1a）。
            commands::cc_new_session,
            // 关闭一条会话：侧栏「关闭会话」用（中断 → 落盘 → 摘表，见命令注释）。
            commands::cc_close_session,
            commands::cc_start,
            commands::cc_send,
            commands::cc_steer,
            commands::cc_respond,
            commands::cc_interrupt,
            commands::cc_stop_task,
            commands::cc_snapshot,
            commands::cc_restore,
            // 侧栏「历史」区：库里落盘过的会话摘要（不含正文，见命令注释）。
            commands::cc_list_stored,
            // 侧栏改名 / 归档（3-1d）：只动 `cc_sessions` 的两列，不碰内容。
            commands::cc_rename_session,
            commands::cc_archive_session,
            commands::cc_delete_session,
            commands::cc_reset,
            // 审批卡「以后都放行这类」：规则文本在 Rust 侧拼（glob 转义不能让前端猜）。
            commands::cc_approval_rule,
            // 润色：一次性 `claude -p --bare` 子进程，结果只回输入框，不进会话。
            commands::cc_polish,
            commands::cc_history_list,
            commands::cc_history_open,
            // 会话用量账（对话侧真实 token / 成本，按 session id）。
            commands::cc_session_usage,
            // 批 4-1：一条会话的上下文构成（工具结果按工具名分解 + 越线告警）。
            commands::cc_context_tax,
            // 批 4-2：这条会话里哪些改动有备份（前端据此判断「能不能撤销」）。
            commands::cc_session_backups,
            // 批 4-2：用反向补丁撤销一次内置 Edit（没有备份时的唯一还原手段）。
            commands::restore_edit_patch,
            // 批 4-2：撤销「新建文件」——内容未被改动过才删。
            commands::restore_delete_created,
            // 模型中转（P1）：中转页与设置开关的命令面（一发上游探测也在内）。
            // reqwest 的流式转发代码不被 LTO 剔除，体积测量才有意义。
            commands::relay_status,
            commands::relay_logs,
            commands::relay_history,
            commands::relay_save,
            commands::relay_manage_provider,
            commands::relay_set_enabled,
            commands::relay_start,
            commands::relay_stop,
            commands::relay_restart,
            commands::relay_tunnel_start,
            commands::relay_deploy_config,
            commands::relay_last_deploy,
            commands::relay_regenerate_token,
            commands::relay_test_upstream,
            commands::relay_list_models,
        ]))
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Destroyed if window.label() == "main" => {
                #[cfg(target_os = "macos")]
                mac_window::detach();
                // WebView 销毁不会保证送达前端 cleanup；释放额度等待，但保留 SSH 会话。
                let state = window.app_handle().state::<Arc<state::AppState>>();
                for session in state.ssh_sessions.iter() {
                    session.output.detach(None);
                }
                // 报会话清单的就是这个前端：它没了，清单不能再留着给手机看。
                state.mobile.sessions().clear();
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                // 一律只隐藏：销毁的代价（重载前端 + 终端断流）远大于那 80MB。
                // 托盘左键与这里是同一条路径，用户从哪个入口收起行为都一致。
                api.prevent_close();
                #[cfg(target_os = "macos")]
                if window.label() == "main" {
                    mac_window::hide();
                    return;
                }
                let _ = window.hide();
                set_main_window_hidden(window.app_handle(), true);
            }
            // Windows 通过 Resized 感知最小化。macOS 缩到 Dock 时尺寸不变，由
            // AppKit 的 miniaturize / deminiaturize 通知同步可见性。
            // 为何还要保留这条事件路径：它在 Windows 上是 0 延迟的，兜底要等下一个 tick。
            // 1. Windows 上最小化只会触发 `Resized`，Tauri 没有独立的 Minimized 事件；
            // 2. WebView2 在宿主窗口最小化时**不发** visibilitychange（实测最小化前后
            //    webview CPU 从 19.9% → 17.2% 单核，几乎没降），所以前端的
            //    `document.hidden` 兜底在此场景下拿不到信号。
            // 不处理的后果：暂停动画只在「收进托盘」路径生效，最小化照旧烧 CPU。
            tauri::WindowEvent::Resized(_) => {
                // Resized 在拖动窗口边框时高频触发，所以不能在这里直接发事件 ——
                // 边沿判断统一收在 set_main_window_hidden 里（原因见 MAIN_HIDDEN
                // 的注释：几处各写一个 static 会互相抢状态）。
                #[cfg(not(target_os = "macos"))]
                {
                    let minimized = window.is_minimized().unwrap_or(false);
                    set_main_window_hidden(window.app_handle(), minimized);
                }
            }
            // 原生标题栏的几何交给 AppKit，避免旧的无边框自愈打断平铺与全屏动画。
            #[cfg(target_os = "macos")]
            tauri::WindowEvent::ThemeChanged(_) if window.label() == "main" => {
                mac_window::recenter_traffic_lights();
            }
            _ => {}
        })
        .build(context)?
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::Resumed) {
                let _ = app_handle.emit("app:resume", ());
            }
            // macOS：点 Dock 图标。
            //
            // 不处理的后果：窗口收在托盘里（隐藏态）时，Dock 上图标还在但点下去
            // 什么都不发生——用户只能从菜单栏图标唤回，而他很可能以为应用已经死了。
            //
            // 窗口还在屏幕上时由系统提到前面，同时取消未执行的关窗/最小化。
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = event
            {
                let minimized = app_handle
                    .get_webview_window("main")
                    .is_some_and(|window| window.is_minimized().unwrap_or(false));
                if !has_visible_windows || minimized {
                    show_or_create_main_window(app_handle);
                } else {
                    mac_window::cancel_pending();
                }
                return;
            }
            // 白屏自救的第二步：主窗口刚被销毁，且是「检测到劫持」时主动销毁的。
            //
            // 放在 `Destroyed` 而不是 `destroy()` 之后：只有走到这里，manager 才真的
            // 摘掉了窗口（`on_window_close`），同 label 重建才不会撞冲突。这一步跑在
            // 事件循环里，不阻塞任何线程；`show_or_create_main_window` 会重新清变量、
            // 并把 `data_directory` 钉到 `app_local_dir`。
            //
            // 只消费一次：标志先原子取反，避免重建过程中再次触发的 `Destroyed`
            // （例如重建失败后窗口又被销毁）把我们拖进循环。
            #[cfg(target_os = "windows")]
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } = &event
            {
                if label == "main"
                    && REBUILD_AFTER_DESTROY.swap(false, std::sync::atomic::Ordering::SeqCst)
                {
                    log::info!("[WebView2] 旧窗口已销毁，按自救流程重建主窗口");
                    show_or_create_main_window(app_handle);
                    return;
                }
            }
            // 真退出时把外挂 MCP 子进程关干净。
            //
            // 不关的后果不是“多几个残留进程”那么轻：它们按本机用户身份跑着，
            // 而用户已经退出了 cc-bridge——他有理由认为这条通道已经断了。
            // 用 `Exit` 而非 `ExitRequested`：后者会被下面那条拦住（关窗不算退出）。
            // 写在前面：`ExitRequested` 的模式会把 `api` 从 `event` 里 move 走。
            if matches!(event, tauri::RunEvent::Exit) {
                health::exited();
                let st = app_handle.state::<std::sync::Arc<state::AppState>>();
                st.mcp_bridge.shutdown_all();
                // 🔴 SSH 也必须在这里收尾：`SshSession` 没有 `Drop`，`ssh` 子进程
                // 与远端登录会话在父进程退出后**不会**跟着死（Windows 上尤其明显）。
                // 用户退了应用却还能从别处看到一个活着的 sshd 会话，是安全错觉。
                // 顺序无关：helper 是按连接 id 存在的 SFTP 会话，会话是 pty 主进程。
                st.kill_all_ssh_sessions();
                st.kill_all_ssh_helpers();
                // D 方案：russh 长连接也要在这里收尾，否则退出后服务器端仍留着一个
                // 已认证的 session（用户以为关了，其实没关）。
                st.kill_all_ssh_russh();
                st.kill_all_ssh_tunnels();
                // 手机入口同理：用户退了应用，手机那边就不该还连得上。
                st.mobile.stop_best_effort();
                // CC 对话轮次同理：`Run` 没有 `Drop` 杀，claude 还会再拉 Bash 子进程。
                // 宽限期给短一点 —— 用户已经关窗，多等只会拖慢退出。
                //
                // 🔴 落盘必须**先于** shutdown：异步落盘是另一个线程，进程一退就被强杀，
                // 而「关掉 app 再看还在」正是这个功能存在的理由。shutdown 里的宽限期
                // （600ms）会让 claude 收到 EOF、写完最后一条 jsonl，但那时读线程
                // 可能已经随进程消失了 —— 那 600ms 里的内容只能靠这里的同步落盘保住。
                //
                // 用 `try_lock`：`db` 是 tokio 的 Mutex，这里既不能 await（同步回调）
                // 也不该 `blocking_lock`（可能跑在 runtime 线程上）。退出这一刻持有 `db`
                // 的只可能是毫秒级查询，拿不到就跳过 —— 上一次 `TurnEnd` 已经落过盘。
                if let Ok(conn) = st.db.try_lock() {
                    st.cc.persist_all(&conn);
                }
                st.cc.shutdown_all(std::time::Duration::from_millis(600));
                // 必须放最后：可能直接结束本进程
                mcp::desktop::exit_if_java_stuck();
            }
            // 关掉最后一个窗口**不应**退出应用。
            //
            // Tauri 默认行为是“所有窗口关闭 → 退出进程”，而 cc-bridge 是常驻托盘服务：
            // 主窗口若真的不存在了（重建兜底触发过、或平台层面的意外销毁），若不拦住
            // 这里，MCP 服务会跟着一起死——远程那边直接断连。
            //
            // 只拦 `code: None`：那是“窗口全关”触发的退出。托盘菜单「退出」走的是
            // `tray_app.exit(0)`，会带 `code: Some(0)`，不在此列，因此真退出仍然正常。
            //
            // 🔴 但 `code: None` ≠ 窗口全关。tauri 的字段语义是
            // 「`None` = 退出由**用户交互**触发」（`tauri-2.12.5/src/app.rs:226-228`），
            // 而 **macOS 的 Cmd+Q 正是 user interaction**。原来无条件 `prevent_exit`
            // 的后果：mac 上按 Cmd+Q 毫无反应（窗口不关、进程不退、也无报错），用户
            // 只能去强制退出；而强退不跑 `RunEvent::Exit`，于是上面那段 SSH / MCP /
            // claude 子进程清理在 mac 上从未被 Cmd+Q 触发过，留下一堆活着的 sshd 会话。
            //
            // 判据改成「主窗口是否还活着」：
            // - mac：`CloseRequested` 只 hide 不 destroy（见上），窗口永远存在 ⇒ 这里
            //   的 `code: None` 只可能来自 Cmd+Q ⇒ 放行，让退出走到 `Exit` 做清理。
            // - Windows：关掉最后一个窗口会真的销毁窗口 ⇒ `is_some()` 为 false ⇒ 拦住，
            //   常驻托盘的 MCP 服务不被带走（原有行为逐字不变）。
            if let tauri::RunEvent::ExitRequested { code, api, .. } = event {
                let window_alive = app_handle.get_webview_window("main").is_some();
                if should_prevent_exit(code, window_alive) {
                    api.prevent_exit();
                }
                // 放行时**不写日志**：main.rs 的日志 target 是 crate 根
                // （`cc_bridge_desktop`），而 `logging::DEFAULT_FILTER` 的基线只有
                // `error` ⇒ 这里的 info 永远进不了 app.log。与其留一条永远不会出现的
                // 日志（下一个人会以为它在工作），不如把判断依据全留在
                // `should_prevent_exit` 的文档与三条单测里。
            }
        });

    Ok(())
}

#[cfg(test)]
mod window_state_tests {
    use super::*;

    /// 锁住 Windows 上那个反直觉的事实：**最小化时 `is_visible()` 仍是 true**。
    ///
    /// 这条断言故意写成「反直觉」的那一条——把 `window_is_visible` 改成
    /// `visible || !minimized`、或干脆退回只用 `is_visible()`，这里必须变红，
    /// 否则等于没测：托盘点一下会把「还原」误判成「收起」，窗口连同任务栏项
    /// 一起消失，之后再点托盘也只会把它重新藏起来，用户只能杀进程。
    #[test]
    fn minimized_window_is_not_visible() {
        assert!(!window_is_visible(true, true));
        assert!(window_is_visible(true, false));
        assert!(!window_is_visible(false, false));
        assert!(!window_is_visible(false, true));
    }

    /// mac 上 Cmd+Q 必须能退出。
    ///
    /// 这是 P0：曾经无条件 `prevent_exit()`，用户按 Cmd+Q 毫无反应，只能强退；
    /// 而强退不跑 `RunEvent::Exit`，SSH / MCP / claude 子进程清理在 mac 上从未被
    /// Cmd+Q 触发过。谁把这里改回「`code: None` 一律拦」，这条必须变红。
    #[test]
    fn cmd_q_with_window_alive_is_allowed() {
        assert!(!should_prevent_exit(None, true));
    }

    /// Windows 上关掉最后一个窗口**不能**退出：常驻托盘的 MCP 服务要活着。
    /// 这一条与上一条方向相反，正是「按平台分两套判定」的坑——两者必须同时成立。
    #[test]
    fn last_window_closed_keeps_service_alive() {
        assert!(should_prevent_exit(None, false));
    }

    /// 托盘「退出」/ 更新重启走的是 `exit(0)`，带 code，永远放行。
    #[test]
    fn explicit_exit_is_never_blocked() {
        assert!(!should_prevent_exit(Some(0), true));
        assert!(!should_prevent_exit(Some(0), false));
        assert!(!should_prevent_exit(Some(1), false));
    }
}
