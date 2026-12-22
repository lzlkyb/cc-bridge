//! 诊断包里要能直接回答的两件事：主线程卡住时在做什么、软件上次是不是正常退出的。

use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use tauri::ipc::Invoke;
use tauri::Wry;

/// 现场里带最近几个界面命令。
const RECENT: usize = 8;
/// 定时上报类命令，进「最近」只会把有用的挤掉。
const NOISE: [&str; 2] = ["ui_heartbeat", "report_ui_diag"];

#[derive(Default)]
struct Commands {
    /// 正在主线程上执行的命令。异步命令交给后台后立即返回，不会停在这里。
    current: Option<(String, Instant)>,
    recent: VecDeque<(String, Instant)>,
}

static COMMANDS: Mutex<Commands> = Mutex::new(Commands {
    current: None,
    recent: VecDeque::new(),
});

fn commands() -> std::sync::MutexGuard<'static, Commands> {
    COMMANDS.lock().unwrap_or_else(|p| p.into_inner())
}

/// 包住界面命令的总入口，记下正在执行哪一个。只记命令名，不记参数。
pub fn traced(
    handler: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let name = invoke.message.command().to_string();
        commands().current = Some((name.clone(), Instant::now()));
        let handled = handler(invoke);
        let mut c = commands();
        c.current = None;
        if !NOISE.contains(&name.as_str()) {
            c.recent.push_front((name, Instant::now()));
            c.recent.truncate(RECENT);
        }
        handled
    }
}

/// 主线程此刻在做什么。
pub fn main_thread_text() -> String {
    describe(&commands())
}

fn describe(c: &Commands) -> String {
    let now = match &c.current {
        Some((name, at)) => format!("正在执行 {name}（已 {} 秒）", at.elapsed().as_secs()),
        None => "没有在执行界面命令（卡在窗口、托盘、通知等系统部分）".to_string(),
    };
    let recent: Vec<String> = c
        .recent
        .iter()
        .map(|(name, at)| format!("{name}（{} 秒前）", at.elapsed().as_secs()))
        .collect();
    format!("{now}；最近的命令：{}", recent.join("、"))
}

/// 用系统自带的 `sample` 取主线程调用栈。Windows 没有对应的自带工具。
#[cfg(target_os = "macos")]
pub fn main_thread_stack() -> Option<String> {
    let file = std::env::temp_dir().join(format!("cc-bridge-sample-{}.txt", std::process::id()));
    let ran = std::process::Command::new("/usr/bin/sample")
        .args([&std::process::id().to_string(), "1", "-file"])
        .arg(&file)
        .output();
    let text = fs::read_to_string(&file);
    let _ = fs::remove_file(&file);
    match (ran, text) {
        (Ok(_), Ok(text)) => main_thread_section(&text),
        (Ok(out), Err(_)) => Some(format!(
            "取样失败：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        )),
        (Err(e), _) => Some(format!("取样失败：{e}")),
    }
}

/// 从 `sample` 的输出里截出主线程那一段，合成一行。
#[cfg(any(target_os = "macos", test))]
fn main_thread_section(text: &str) -> Option<String> {
    let mut lines = text
        .lines()
        .skip_while(|l| !l.contains("com.apple.main-thread"));
    let first = lines.next()?;
    let rest = lines
        .take_while(|l| !l.contains(" Thread_") && !l.trim().is_empty())
        .take(60);
    let cut = |l: &str| l.trim_end().chars().take(160).collect::<String>();
    Some(
        std::iter::once(first)
            .chain(rest)
            .map(cut)
            .collect::<Vec<_>>()
            .join("\\n"),
    )
}

static MARKER: OnceLock<PathBuf> = OnceLock::new();

/// 启动时调用：上次的运行标记还在，就是没有正常退出。
///
/// 要放在 `setup` 里：重复打开时，第二个进程在 `setup` 之前就退了，不会误判正在跑的那个。
pub fn start(logs_dir: &Path) {
    let path = logs_dir.join("running");
    if let Some(line) = unclean_exit(&path) {
        log::error!("[退出] {line}");
        crate::logging::note_ui("ABEND", &line);
    }
    let _ = MARKER.set(path);
    alive();
}

fn unclean_exit(marker: &Path) -> Option<String> {
    let previous = fs::read_to_string(marker).ok()?;
    Some(format!(
        "上次没有正常退出（崩溃、被强制结束、断电或关机）；{previous}"
    ))
}

/// 刷新运行标记，写明最后还活着的时刻。
pub fn alive() {
    if let Some(path) = MARKER.get() {
        let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        let _ = fs::write(
            path,
            format!(
                "版本 {}，最后一次记录 {now}，当时已运行 {}",
                env!("CARGO_PKG_VERSION"),
                crate::proc_stats::uptime_text()
            ),
        );
    }
}

/// 正常退出时调用。
pub fn exited() {
    if let Some(path) = MARKER.get() {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hang_text_names_the_running_command_or_the_system_part() {
        let mut c = Commands::default();
        c.recent.push_front(("get_status".into(), Instant::now()));
        let idle = describe(&c);
        assert!(
            idle.contains("没有在执行界面命令") && idle.contains("get_status"),
            "{idle}"
        );
        c.current = Some(("install_dir".into(), Instant::now()));
        assert!(describe(&c).starts_with("正在执行 install_dir"));
    }

    #[test]
    fn sample_output_is_cut_to_the_main_thread() {
        let text = "Call graph:\n    800 Thread_1   DispatchQueue_1: com.apple.main-thread  (serial)\n    + 800 -[NSUserNotificationCenter deliveredNotifications]\n    800 Thread_2: tokio\n    + 800 kevent\n";
        let section = main_thread_section(text).unwrap();
        assert!(section.contains("deliveredNotifications"), "{section}");
        assert!(!section.contains("kevent"), "{section}");
        assert_eq!(main_thread_section("no graph"), None);
    }

    #[test]
    fn only_a_leftover_marker_counts_as_unclean() {
        let path = std::env::temp_dir().join(format!("ccb-running-{}", std::process::id()));
        let _ = fs::remove_file(&path);
        assert_eq!(unclean_exit(&path), None);
        fs::write(&path, "版本 1").unwrap();
        assert!(unclean_exit(&path).unwrap().contains("版本 1"));
        let _ = fs::remove_file(&path);
    }
}
