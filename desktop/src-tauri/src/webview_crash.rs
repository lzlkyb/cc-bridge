//! WebView2 进程崩溃后自动恢复主窗口（仅 Windows）。
//!
//! tauri 2.12 / wry 0.57 都没有订阅 `ProcessFailed`：浏览器或渲染进程一死，窗口只剩背景色，
//! 托盘「重新加载」也救不回来（reload 投给的是已经死掉的控件），只能退出重开。
//! 本机 12-15 实测过一次：界面死了约 12 小时，每次 emit 都报 `0x8007139F`。
//! 同类 Tauri 应用的报告与做法相同：shm11C3/HardwareVisualizer#3157、btsouth/ceiling#410。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::Manager;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
};
use webview2_com::ProcessFailedEventHandler;

/// 一段时间内最多自动重建几次。环境本身坏了（例如数据目录被第三方劫持）时，
/// 重建出来的窗口会立刻再死，不设上限就是一个闪烁的死循环。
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

/// 只有浏览器进程或主框架渲染进程退出才会白屏。GPU / 工具进程退出 WebView2 会自己拉起来，
/// 「渲染进程无响应」可能只是一时卡顿，重建会白白丢掉界面状态——这些只记日志。
fn is_fatal(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> bool {
    kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
        || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
}

fn on_failed(app: &tauri::AppHandle, kind: COREWEBVIEW2_PROCESS_FAILED_KIND) {
    let fatal = is_fatal(kind);
    let line = format!("WebView2 进程异常（ProcessFailedKind={}）", kind.0);
    log::error!("[WebView2] {line}");
    crate::logging::note_ui("CRASH", &line);
    if !fatal {
        return;
    }
    if !allow_rebuild(&mut RECENT_REBUILDS.lock().unwrap(), Instant::now()) {
        let line = "10 分钟内已自动重建 3 次仍在崩溃，不再重建，请导出诊断包";
        log::error!("[WebView2] {line}");
        crate::logging::note_ui("CRASH", line);
        return;
    }
    // 留到下一轮事件循环再动窗口：这里还在这个 webview 自己的事件回调里。
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::recover_crashed_main_window(&handle));
}

/// 给主窗口挂上崩溃监听。启动与重建都经过 `show_new_main_window`，在那里调用一次。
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
