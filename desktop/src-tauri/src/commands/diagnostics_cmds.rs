//! 诊断相关的两个 IPC：导出诊断包、界面心跳。
//!
//! ## 心跳为什么必须由后端判断
//!
//! 白屏时**前端已经死了**，它没法上报自己死了。所以只能反过来：前端活着就按周期报一声，
//! 后端发现「窗口明明可见，却很久没报」就记一条。渲染进程崩溃有各平台的回调
//!（见 `webview_crash`），但前端卡死、或者崩了没有回调的情况，只有心跳的缺席能看出来。
//!
//! 心跳还顺带报「界面根节点是不是空的」：前端活着但什么都没渲染出来，也是白屏，
//! 而这种白屏心跳照常，光看有没有心跳永远发现不了。
//!
//! ## 为什么门控「窗口可见且未最小化」
//!
//! WebView2 对隐藏/最小化窗口会大幅降频定时器（后台节流），心跳间隔会被拉长到几十秒。
//! 不门控就会把「用户把应用收进托盘」误判成白屏，从而在日志里制造大量假警 ——
//! 那比没有日志更糟，因为它会淹没真现场。

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tauri::Manager;

/// 判定白屏的心跳静默阈值。
///
/// 前端每 15 秒报一次，取 60 秒（连丢 4 次）才认。太灵敏会在机器卡顿、系统待机恢复时
/// 误报；太钝又会错过用户「刚白屏就来找我」的时间窗。
const SILENT_LIMIT: Duration = Duration::from_secs(60);

/// 进程内存的记录间隔，与前端 `[ui-diag:mem]` 同频，两条曲线能对着看。
const MEMORY_EVERY: Duration = Duration::from_secs(5 * 60);

/// 检查间隔。比阈值小一个量级，保证发现延迟不超过一刻钟…换成秒是 10 秒。
const CHECK_EVERY: Duration = Duration::from_secs(10);

/// 每次运行最多取几次主线程调用栈（mac）：一份约 4KB，反复卡时不能把日志占满。
#[cfg(target_os = "macos")]
const MAX_STACKS: u32 = 10;

/// 写进主日志与界面异常日志各一份。
fn note(level: &str, line: &str) {
    log::error!("[诊断] {line}");
    crate::logging::note_ui(level, line);
}

/// 判定逻辑与运行状态分离，便于测试。
#[derive(Debug)]
struct Watch {
    last: Instant,
    /// 已经就「这一轮静默」报过警，避免每 10 秒刷一条把日志冲掉。
    reported: bool,
}

impl Watch {
    fn new(now: Instant) -> Self {
        Self {
            last: now,
            reported: false,
        }
    }

    fn beat(&mut self, now: Instant) {
        self.last = now;
        self.reported = false;
    }

    /// 返回 `true` 表示「这一刻应当记一条白屏告警」。
    ///
    /// `visible` 为 false 时**重置计时而不是单纯跳过**：用户把窗口收进托盘两小时后
    /// 再打开，若沿用旧时间戳会立刻误报一次。
    fn should_report(&mut self, now: Instant, visible: bool) -> bool {
        if !visible {
            self.last = now;
            self.reported = false;
            return false;
        }
        if self.reported {
            return false;
        }
        if now.saturating_duration_since(self.last) >= SILENT_LIMIT {
            self.reported = true;
            return true;
        }
        false
    }
}

/// 心跳计数器：前端每报一次加一，检查线程读走并清零。
///
/// 用原子数而不是共享 `Instant`：跨线程读时间戳要加锁，而这是一条每 15 秒一次、
/// 永远不该成为瓶颈的路径。读走即清零，等价于「上次检查之后有没有人报过」。
static BEATS: AtomicU64 = AtomicU64::new(0);

/// 连续报「界面是空的」的次数。
///
/// 要连续两次才算：心跳在渲染之前就开始了，启动的第一拍根节点本来就是空的。
static BLANK_STREAK: AtomicU32 = AtomicU32::new(0);

/// 前端定时调用。刻意做成同步、不返回错误 —— 平时它只是个计数器。
///
/// `blank` 是前端看到的「界面根节点是空的」。`Option` 是为了兼容不带这个参数的旧前端。
#[tauri::command]
pub fn ui_heartbeat(blank: Option<bool>) {
    BEATS.fetch_add(1, Ordering::Relaxed);
    if blank != Some(true) {
        BLANK_STREAK.store(0, Ordering::Relaxed);
    } else if BLANK_STREAK.fetch_add(1, Ordering::Relaxed) + 1 == 2 {
        let line = "前端在运行，但界面根节点是空的，白屏";
        log::error!("[心跳] {line}");
        crate::logging::note_ui("BLANK", line);
        crate::logging::note_ui("SCENE", &crate::diagnostics::scene());
    }
}

/// 导出诊断包到桌面，返回文件路径。
///
/// 放桌面而不是数据目录：用户要做的下一件事就是把它发出去，桌面上最好找。
#[tauri::command]
pub async fn export_diagnostics(app: tauri::AppHandle) -> Result<String, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法解析应用数据目录：{e}"))?;
    let logs = crate::logging::logs_dir(&data_dir);
    let desktop = app
        .path()
        .desktop_dir()
        .unwrap_or_else(|_| data_dir.clone());

    let path = crate::diagnostics::write_report(&logs, &desktop)
        .map_err(|e| format!("写入诊断包失败：{e}"))?;
    log::info!("[诊断] 已导出 {}", path.display());
    Ok(path.display().to_string())
}

fn note_recovered(hang: &mut Option<Instant>) {
    if let Some(since) = hang.take() {
        let secs = since.elapsed().as_secs();
        note("HANG", &format!("主线程恢复响应，卡了约 {secs} 秒"));
    }
}

/// 启动心跳看门狗。在 `setup` 里调用一次。
///
/// 用独立线程而不是 tokio 任务：它要在整个进程生命周期内一直跑，且只做「读计数 +
/// 读窗口状态」，没有 async 需求。窗口状态读取必须回主线程（`tauri::async_runtime`
/// 之外的窗口 API 有线程约束），这里用 `app.run_on_main_thread` 包一层。
pub fn spawn_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut watch = Watch::new(Instant::now());
        let mut last_memory = Instant::now();
        let mut memory_low = false;
        // 主线程从什么时候开始没有响应。
        let mut hang: Option<Instant> = None;
        #[cfg(target_os = "macos")]
        let mut stacks = 0;
        loop {
            std::thread::sleep(CHECK_EVERY);
            // 内存走势顺带在这条线程里记：「越用越卡」是不是泄漏，要看几小时的曲线。
            // 前端只拿得到 JS 堆（mac 连这个都没有），进程内存只能在这里量。
            let memory_due = last_memory.elapsed() >= MEMORY_EVERY;
            // mac 上查一次要起一个进程，跟着五分钟那一拍走；Windows 只是一次系统调用。
            if cfg!(windows) || memory_due {
                let low = crate::proc_stats::low_memory();
                if let Some(text) = low.as_ref().filter(|_| !memory_low) {
                    note("LOWMEM", &format!("整机内存不足：{text}"));
                }
                memory_low = low.is_some();
            }
            if memory_due {
                last_memory = Instant::now();
                crate::health::alive();
                log::info!("[诊断] 内存：{}", crate::proc_stats::memory_summary());
            }
            let beats = BEATS.swap(0, Ordering::Relaxed);
            let now = Instant::now();
            if beats > 0 {
                note_recovered(&mut hang);
                watch.beat(now);
                continue;
            }
            // 没心跳：先问窗口还该不该有心跳。
            let app_for_probe = app.clone();
            let (tx, rx) = std::sync::mpsc::channel();
            let _ = app.run_on_main_thread(move || {
                let visible = app_for_probe
                    .get_webview_window("main")
                    .map(|w| {
                        let shown = w.is_visible().unwrap_or(false);
                        let minimized = w.is_minimized().unwrap_or(false);
                        // mac 的窗口被完全挡住时仍算「可见」，但网页已转为隐藏、不再报心跳。
                        #[cfg(target_os = "macos")]
                        let shown = shown && crate::mac_window::is_on_screen(&w);
                        shown && !minimized
                    })
                    .unwrap_or(false);
                let _ = tx.send(visible);
            });
            // 主线程若卡住，这次就不判 —— 宁可漏报，也不要在主线程阻塞时乱写日志。
            let Ok(visible) = rx.recv_timeout(Duration::from_secs(5)) else {
                if hang.is_none() {
                    hang = Some(now);
                    let doing = crate::health::main_thread_text();
                    note("HANG", &format!("主线程没有响应：{doing}"));
                    crate::logging::note_ui("SCENE", &crate::diagnostics::scene());
                    #[cfg(target_os = "macos")]
                    if stacks < MAX_STACKS {
                        stacks += 1;
                        if let Some(stack) = crate::health::main_thread_stack() {
                            crate::logging::note_ui("STACK", &stack);
                        }
                    }
                }
                continue;
            };
            note_recovered(&mut hang);
            if watch.should_report(now, visible) {
                let line = format!(
                    "界面已 {} 秒没有心跳，窗口可见但前端未响应，疑似白屏",
                    SILENT_LIMIT.as_secs()
                );
                log::error!("[心跳] {line}");
                crate::logging::note_ui("BLANK", &line);
                crate::logging::note_ui("SCENE", &crate::diagnostics::scene());
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 正常心跳期间绝不能报警。
    #[test]
    fn steady_heartbeats_never_alarm() {
        let start = Instant::now();
        let mut watch = Watch::new(start);
        for step in 1..=10u64 {
            let now = start + Duration::from_secs(step * 15);
            watch.beat(now);
            assert!(!watch.should_report(now, true), "有心跳不该报警");
        }
    }

    /// 静默超过阈值必须报警，且**只报一次**。
    ///
    /// 只报一次是关键：检查每 10 秒一次，重复报会在几分钟内把 ui.log 冲满，
    /// 反而把白屏前后真正有用的那几行挤掉。
    #[test]
    fn silence_alarms_once_then_stays_quiet() {
        let start = Instant::now();
        let mut watch = Watch::new(start);
        let silent = start + SILENT_LIMIT + Duration::from_secs(1);
        assert!(watch.should_report(silent, true), "超过阈值必须报警");
        for step in 1..=5u64 {
            let later = silent + Duration::from_secs(step * 10);
            assert!(!watch.should_report(later, true), "同一轮静默不得重复报警");
        }
        // 心跳恢复后再次静默，应当能再报 —— 否则第二次白屏就永久瞎了。
        let resumed = silent + Duration::from_secs(100);
        watch.beat(resumed);
        assert!(!watch.should_report(resumed, true));
        assert!(
            watch.should_report(resumed + SILENT_LIMIT + Duration::from_secs(1), true),
            "恢复后再次静默必须能再报"
        );
    }

    /// 窗口不可见（收进托盘 / 最小化）时，静默多久都不许报警。
    ///
    /// 这是最容易造成假警的一条：WebView2 对后台窗口大幅降频定时器，心跳自然变稀。
    #[test]
    fn hidden_window_never_alarms() {
        let start = Instant::now();
        let mut watch = Watch::new(start);
        let much_later = start + Duration::from_secs(3600);
        assert!(!watch.should_report(much_later, false), "隐藏时不得报警");
    }

    /// 长时间隐藏后重新可见，必须从头计时而不是立刻误报。
    #[test]
    fn hidden_then_shown_restarts_the_clock() {
        let start = Instant::now();
        let mut watch = Watch::new(start);
        let hidden_at = start + Duration::from_secs(3600);
        assert!(!watch.should_report(hidden_at, false), "隐藏时不报");
        // 刚显示出来那一刻：上一拍是 hidden_at，尚未超阈值，不能报。
        assert!(
            !watch.should_report(hidden_at + Duration::from_secs(1), true),
            "刚显示就报警说明计时没重置"
        );
    }
}
