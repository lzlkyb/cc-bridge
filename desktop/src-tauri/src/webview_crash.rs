//! 界面进程崩溃后留痕并自动恢复主窗口（Windows 与 macOS）。
//!
//! - Windows：tauri 2.12 / wry 0.57 都没有订阅 WebView2 的 `ProcessFailed`：浏览器或渲染进程
//!   一死，窗口只剩背景色，托盘「重新加载」也救不回来（reload 投给的是已经死掉的控件），
//!   只能退出重开。本机 12-15 实测过一次：界面死了约 12 小时，每次 emit 都报 `0x8007139F`。
//!   同类 Tauri 应用的报告与做法相同：shm11C3/HardwareVisualizer#3157、btsouth/ceiling#410。
//! - macOS：内存紧张时系统会杀掉网页内容进程。tauri 默认会自己 reload，但只记一条 debug
//!   日志（tauri-runtime-wry 2.12.3 lib.rs:5053-5070），用户看到「白了一下」或「状态丢了」，
//!   我们却查不到任何痕迹。挂上自己的回调就替掉了默认那个，reload 要由这里来做。

use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use tauri::Manager;
#[cfg(target_os = "windows")]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
};
#[cfg(target_os = "windows")]
use webview2_com::ProcessFailedEventHandler;

/// 一段时间内最多自动恢复几次。环境本身坏了（例如数据目录被第三方劫持）时，
/// 恢复出来的界面会立刻再死，不设上限就是一个闪烁的死循环。
const MAX_REBUILDS: usize = 3;
const REBUILD_WINDOW: Duration = Duration::from_secs(600);

static RECENT_REBUILDS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

fn allow_rebuild(recent: &mut Vec<Instant>, now: Instant) -> bool {
    recent.retain(|t| now.duration_since(*t) < REBUILD_WINDOW);
    if recent.len() >= MAX_REBUILDS {
        return false;
    }
    recent.push(now);
    true
}

/// 记下崩溃与现场，返回这次还要不要自动恢复。
fn record_crash(tag: &str, line: &str) -> bool {
    log::error!("[{tag}] {line}");
    crate::logging::note_ui("CRASH", line);
    crate::logging::note_ui("SCENE", &crate::diagnostics::scene());
    if allow_rebuild(
        &mut RECENT_REBUILDS.lock().unwrap_or_else(|p| p.into_inner()),
        Instant::now(),
    ) {
        return true;
    }
    let line = "10 分钟内已自动恢复 3 次仍在崩溃，不再恢复，请导出诊断包";
    log::error!("[{tag}] {line}");
    crate::logging::note_ui("CRASH", line);
    false
}

/// macOS 网页内容进程被终止时的回调，在 `tauri::Builder` 上挂一次，对之后建的每个 webview 都生效。
#[cfg(target_os = "macos")]
pub fn on_web_content_terminated(webview: &tauri::Webview) {
    if !record_crash(
        "WebView",
        "网页内容进程被系统终止（常见于内存紧张），重新加载界面",
    ) {
        return;
    }
    if let Err(e) = webview.reload() {
        log::error!("[WebView] 重新加载失败：{e}");
    }
}

/// 只有浏览器进程或主框架渲染进程退出才会白屏。GPU / 工具进程退出 WebView2 会自己拉起来，
/// 「渲染进程无响应」可能只是一时卡顿，重建会白白丢掉界面状态——这些只记日志。
#[cfg(target_os = "windows")]
fn is_fatal(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> bool {
    kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
        || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
}

#[cfg(target_os = "windows")]
fn on_failed(app: &tauri::AppHandle, kind: COREWEBVIEW2_PROCESS_FAILED_KIND) {
    let line = format!("WebView2 进程异常（ProcessFailedKind={}）", kind.0);
    if !is_fatal(kind) {
        log::error!("[WebView2] {line}");
        crate::logging::note_ui("CRASH", &line);
        return;
    }
    if !record_crash("WebView2", &line) {
        return;
    }
    // 留到下一轮事件循环再动窗口：这里还在这个 webview 自己的事件回调里。
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::recover_crashed_main_window(&handle));
}

/// 给主窗口挂上崩溃监听。启动与重建都经过 `show_new_main_window`，在那里调用一次。
#[cfg(target_os = "windows")]
pub fn watch(window: &tauri::WebviewWindow) {
    let app = window.app_handle().clone();
    let result = window.with_webview(move |webview| {
        let registered = unsafe {
            webview.controller().CoreWebView2().and_then(|core| {
                let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    if let Some(args) = args {
                        args.ProcessFailedKind(&mut kind)?;
                    }
                    on_failed(&app, kind);
                    Ok(())
                }));
                let mut token = 0i64;
                core.add_ProcessFailed(&handler, &mut token)
            })
        };
        if let Err(e) = registered {
            log::warn!("[WebView2] 注册崩溃监听失败：{e}");
        }
    });
    if let Err(e) = result {
        log::warn!("[WebView2] 拿不到 webview 控件，崩溃监听没挂上：{e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rebuilds_are_capped_within_the_window_then_allowed_again() {
        let start = Instant::now();
        let mut recent = Vec::new();
        for i in 0..MAX_REBUILDS as u64 {
            assert!(allow_rebuild(&mut recent, start + Duration::from_secs(i)));
        }
        assert!(
            !allow_rebuild(&mut recent, start + Duration::from_secs(10)),
            "窗口内超限必须拒绝"
        );
        assert!(
            allow_rebuild(&mut recent, start + REBUILD_WINDOW + Duration::from_secs(1)),
            "过了窗口要恢复"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn only_browser_or_render_exit_triggers_rebuild() {
        assert!(is_fatal(
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
        ));
        assert!(is_fatal(
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
        ));
        // 2 = RENDER_PROCESS_UNRESPONSIVE，6 = GPU_PROCESS_EXITED
        assert!(!is_fatal(COREWEBVIEW2_PROCESS_FAILED_KIND(2)));
        assert!(!is_fatal(COREWEBVIEW2_PROCESS_FAILED_KIND(6)));
    }
}
