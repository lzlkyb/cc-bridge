//! 主程序日志落盘。
//!
//! ## 为什么非做不可
//!
//! release 版是 `windows_subsystem = "windows"`，没有控制台；`env_logger` 默认写 stderr
//! （Windows 上落到 OutputDebugString），用户机器上没人接。于是「偶发白屏」这类反馈到手
//! 时零信息——既不知道白屏前一秒后端在干什么，也不知道白屏时后端是否还活着。
//!
//! ## 边界
//!
//! 只做三件事：**算目录**、**按大小滚动**、**把 logger 的管道接过去**。不做日志查看界面，
//! 也不引 `tauri-plugin-log`：为了写一个文件扩一整条插件依赖链不划算，而这里需要的
//! 「超限就切、只留最近几份」二十行就能写完，且行为完全可控。
//!
//! ## 目录怎么来的
//!
//! `env_logger` 必须在 `main` 最开头初始化（要接住 setup 之前就可能出现的 panic 日志），
//! 那时还没有 `AppHandle`，拿不到 `app_data_dir()`。所以按 Tauri 同一套平台规则自己拼：
//! Windows 是 `%APPDATA%\<identifier>`，macOS 是 `~/Library/Application Support/<identifier>`，
//! 其余是 `$XDG_DATA_HOME/<identifier>`（或 `~/.local/share`）。
//!
//! 拼错就等于「日志写了但用户找不到」，所以 `setup` 里拿到真实的 `app_data_dir()` 之后
//! 必须调一次 [`confirm_dir`]：不一致会翻成 `warn`，至少能在日志里留下痕迹。

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 单个日志文件的上限。一条 `env_logger` 记录约 150~250 字节，2MB 能存近万条，
/// 足够覆盖一次「白屏 → 重启」的现场；再大只会让用户目录无谓膨胀。
const MAX_BYTES: u64 = 2 * 1024 * 1024;

/// 保留的旧文件份数：`app.log` + `app.1.log` + `app.2.log`，合计最多 6MB。
const KEEP_FILES: usize = 2;

/// 日志最多留这么多天，启动时清掉更早的。
const KEEP_DAYS: i64 = 14;

/// 日志文件名。固定不随日期变——按天分会同时留一堆文件，而用户只会复制一个文件发过来。
pub const FILE_NAME: &str = "app.log";

/// 界面异常专用文件。
///
/// **为什么要与 `app.log` 分开**：主日志记的是整机行为，隧道重连、MCP 报错都会往里写；
/// 一旦某个后台路径高频 `warn`，2MB 很快被冲掉——恰好把白屏前那几十行挤没了。
/// 界面异常量很小（有限流），单独一份就能保证「白屏现场」不会先被别的东西覆盖。
pub const UI_FILE_NAME: &str = "ui.log";

/// `env_logger` 的默认过滤规则。
///
/// 依赖库只记 `error`，本软件记 `warn`（SSH 断线、对话出错都在这一级）。后台路径一旦
/// 全开 `info`，2MB 的 `app.log` 几小时就被冲掉，需要证据的模块才单独按 target 提级：
///
/// - `mcp::probe=info`：MCP 探测过程；
/// - `cc_bridge_desktop::logging=info`：启动时的日志路径提示；
/// - `cc_bridge_desktop::commands::update_safety=info`：每次点「重启」记一条活动计数。
///   「点了重启没反应」的反馈没有这条就只能靠猜，而它一条用户一次，不会吵。
///
/// ⚠️ target 是 **crate 名（连字符转下划线）+ 模块路径**，拼错不会报错、只会静默
/// 不输出 —— `filter_covers_the_update_restart_target` 那个测试就是为这件事守着的。
const DEFAULT_FILTER: &str = concat!(
    "error,cc_bridge_desktop=warn,mcp::probe=info,cc_bridge_desktop::logging=info,",
    "cc_bridge_desktop::commands::update_safety=info,",
    "cc_bridge_desktop::path_env=info,",
    // 手机连接：设备配对、读不到会话记录的原因、入口起停。日志里有会话标签名与
    // 远端错误原文，但**没有**配对码、令牌与正文，落盘是安全的。没有这一行，
    // 「手机上没同步过来」只能靠猜（12-05 实测踩到）。
    // 注意两条都要：上报命令在 `commands::mobile_cmds`，不在 `mobile` 前缀下。
    "cc_bridge_desktop::mobile=info,",
    "cc_bridge_desktop::commands::mobile_cmds=info,",
    // 滚轮/界面诊断：前端 `report_ui_diag` 就是为「桌面端到底有没有把这一滚转发出去」
    // 取证用的。默认过滤放过它才有意义，否则前端调用成功、日志却一行都没有。
    "cc_bridge_desktop::commands::ui_diag_cmds=info,",
    // 导出诊断包：用户点过一次就该留一条。没有它，「我导出了但找不到文件」时
    // 分不清是没导出、还是导到了别处 —— 路径就在这条记录里。
    "cc_bridge_desktop::commands::diagnostics_cmds=info"
);

/// 本次进程实际写入的目录，供 [`confirm_dir`] 与测试读取。
static ACTIVE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 界面异常文件句柄。写入频率低（前端侧有限流），独立锁不与主日志抢。
static UI_FILE: Mutex<Option<RollingFile>> = Mutex::new(None);

/// 应用数据目录下的日志目录。
pub fn logs_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("logs")
}

/// 按平台规则推导应用数据目录（与 Tauri `app_data_dir()` 的取值一致）。
///
/// `main` 里没有 `AppHandle`，只能自己算；`setup` 里用 [`confirm_dir`] 复核。
pub fn default_app_data_dir(identifier: &str) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(base) = std::env::var("APPDATA") {
            return PathBuf::from(base).join(identifier);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(identifier);
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Ok(base) = std::env::var("XDG_DATA_HOME") {
            return PathBuf::from(base).join(identifier);
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".local/share").join(identifier);
        }
    }
    // 环境变量都没有：退成当前目录。日志写不进去也不该拦住启动，`init` 会回落到 stderr。
    PathBuf::from(".").join(identifier)
}

/// 初始化日志：文件 + （调试构建下）stderr 双写。
///
/// 文件名带滚动，写失败时**不 panic、不拦启动**——一个诊断设施把应用拖死是最糟的交换。
pub fn init(app_data_dir: &Path) {
    let dir = logs_dir(app_data_dir);
    let file = match RollingFile::open(&dir, FILE_NAME, MAX_BYTES) {
        Ok(file) => {
            let _ = ACTIVE_DIR.set(dir.clone());
            Some(file)
        }
        Err(error) => {
            // 此刻 logger 还没就绪，只能走 stderr；release 下看不见，但至少不是静默失败。
            eprintln!("日志目录不可用（{}）：{error}", dir.display());
            None
        }
    };

    // 界面异常独立一份；打不开也不影响主日志。
    if let Ok(ui) = RollingFile::open(&dir, UI_FILE_NAME, MAX_BYTES) {
        *UI_FILE.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(ui);
    }

    let mut builder =
        env_logger::Builder::from_env(env_logger::Env::default().default_filter_or(DEFAULT_FILTER));
    if let Some(file) = file {
        // dev 下仍然要能在终端看到，所以是双写而不是「只写文件」。
        builder.target(env_logger::Target::Pipe(Box::new(Tee {
            file,
            stderr: cfg!(debug_assertions),
            repeats: Repeats::default(),
        })));
    }
    builder.init();
    if let Some(dir) = ACTIVE_DIR.get() {
        log::info!("日志文件：{}", dir.join(FILE_NAME).display());
        log::info!("界面异常日志：{}", dir.join(UI_FILE_NAME).display());
    }
}

/// 往界面异常日志里追加一行（带本地时间戳）。
///
/// 不经过 `env_logger`：那条链上挂着全局级别过滤与唯一 target，界面证据不该被
/// 后台的高频日志挤掉，也不该因为有人调高过滤级别就消失。
pub fn note_ui(level: &str, message: &str) {
    let mut guard = UI_FILE.lock().unwrap_or_else(|poison| poison.into_inner());
    let Some(file) = guard.as_mut() else {
        return;
    };
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    // 一条一 flush：白屏后进程可能被杀，缓冲里的最后一行恰好是最有价值的那行。
    let _ = writeln!(file, "[{stamp}] {level} {message}");
    let _ = file.flush();
}

/// 崩溃一条的格式化，独立成纯函数便于测试。
///
/// 只留「哪个线程、哪一行、什么消息」三件事。**刻意不抓 backtrace**：release 设了
/// `strip = "symbols"`，抓出来是一串裸地址，对定位毫无用处，反而让依赖树多一个
/// `backtrace`。而 panic 的 `file:line` 本身就活着，它是最有信息量的那一项。
fn format_panic(thread: &str, location: &str, payload: &str) -> String {
    format!("线程 {thread} 在 {location} 崩溃：{payload}")
}

/// 从 panic payload 里取出人类可读的消息。
///
/// `panic!` 的载荷几乎总是 `&str`（静态消息）或 `String`（`format!` 带参数），
/// 其余类型（`panic_any`）退化成占位串即可——在崩溃路径上再折腾格式化没有意义。
fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "（非字符串 panic 载荷）".to_string()
    }
}

/// 注册 panic 钩子：让崩溃留下一行可读的现场。
///
/// ## 为什么非加不可
///
/// `env_logger` 会自己挂一个钩子把 panic 写进日志（`log::error!("{info}")`），所以
/// `app.log` 里能看到 `panicked at ...`——但只有 `message` 和 `file:line` 的默认格式，
/// 而且**不进 `ui.log`**。用户反馈「用着用着就没了」时，我们要的是「哪个线程、在哪一行」，
/// 并且和界面异常放在同一份文件里，才不会在几百行后台日志里漏掉。
///
/// ## 为什么在 hook 里再写一次 app.log 是安全的
///
/// `note_ui` 只做 `writeln!` + `flush`，失败一律忽略；它自己的锁若被 poison 会
/// 取出内部值继续用。真正可能死锁的路径是「panic 恰好发生在写日志的代码里」再重入，
/// 而那条路径本身不 panic（所有 IO 结果都用 `let _ =` 丢弃）。保留 env_logger 的
/// 原钩子（末尾调用 `default`），stderr 在 dev 下仍能看到原始记录。
pub fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "未知位置".to_string());
        let payload = panic_message(info.payload());
        let thread = std::thread::current();
        let line = format_panic(thread.name().unwrap_or("未命名线程"), &location, &payload);

        // 两份都写：`app.log` 按时间顺序给出「崩之前发生了什么」，`ui.log` 保证这条
        // 不会被后台高频日志挤掉。顺序不重要，但 app.log 先写——它是主证据。
        log::error!("[崩溃] {line}");
        note_ui("PANIC", &line);

        default_hook(info);
    }));
}

/// 本次进程实际写入的日志目录，供诊断包显示。
///
/// 未初始化时给出 `（未初始化）` 而不是空串：诊断包里「路径是空的」会让人以为拼接
/// 出错，而真相是日志压根没初始化 —— 那本身就是要查的问题。
pub fn active_dir_display() -> String {
    match ACTIVE_DIR.get() {
        Some(dir) => dir.display().to_string(),
        None => "（未初始化）".to_string(),
    }
}

/// `days` 天前的日期，与日志行首的日期同格式。
pub(crate) fn days_ago(days: i64) -> String {
    (chrono::Local::now() - chrono::Duration::days(days))
        .format("%Y-%m-%d")
        .to_string()
}

/// 只留 `cutoff`（`2026-12-15`）当天及以后的日志。日期只比到天，`app.log` 的 UTC 与
/// `ui.log` 的本地时间不用换算。没有日期的行跟着它前面那条走。
pub(crate) fn since<'a>(text: &'a str, cutoff: &str) -> &'a str {
    let mut start = 0;
    let mut dropping = false;
    for line in text.split_inclusive('\n') {
        let date = line
            .strip_prefix('[')
            .and_then(|l| l.get(..10))
            .filter(|d| d.as_bytes()[4] == b'-' && d.as_bytes()[7] == b'-');
        match date {
            Some(d) if d >= cutoff => return &text[start..],
            Some(_) => dropping = true,
            None => {}
        }
        if dropping {
            start += line.len();
        }
    }
    &text[start..]
}

/// 一份日志从旧到新的所有文件名：`app.2.log`、`app.1.log`、`app.log`。
pub(crate) fn file_names(name: &str) -> Vec<String> {
    let stem = name.strip_suffix(".log").unwrap_or(name);
    (1..=KEEP_FILES)
        .rev()
        .map(|i| format!("{stem}.{i}.log"))
        .chain([name.to_string()])
        .collect()
}

/// 清掉 [`KEEP_DAYS`] 天前的日志。在 `setup` 里调：重复打开的第二个进程走不到那里，
/// 不会去改正在运行的那个进程的日志。
pub fn prune(dir: &Path) {
    let cutoff = days_ago(KEEP_DAYS);
    for name in [UI_FILE_NAME, FILE_NAME].into_iter().flat_map(file_names) {
        let path = dir.join(name);
        let Ok(data) = fs::read(&path) else { continue };
        let text = String::from_utf8_lossy(&data);
        let kept = since(&text, &cutoff);
        if kept.len() < text.len() {
            // 原地改写而不是换文件：当前这份正被自己以追加方式打开着。
            let _ = fs::write(&path, kept);
        }
    }
}

/// 用 `setup` 里拿到的真实 `app_data_dir()` 复核目录推导是否正确。
///
/// 不一致意味着日志正在写一个用户「不知道在哪」的位置——用户反馈问题时我们就会要错文件。
pub fn confirm_dir(app_data_dir: &Path) {
    let actual = logs_dir(app_data_dir);
    match ACTIVE_DIR.get() {
        Some(active) if *active == actual => {}
        Some(active) => log::warn!(
            "日志目录与预期不一致：实际写入 {}，Tauri 认为应在 {}；请按前者取日志",
            active.display(),
            actual.display()
        ),
        None => log::warn!("日志未落盘（初始化失败），本轮前端上报只会进 stderr"),
    }
}

/// 同一条日志在一个窗口内最多写几次，多出的只计数。
///
/// 实测（本机 12-11）：界面进程死掉后，后端每次往界面推送都报同一条 `0x8007139F`，
/// 一天 3383 条；诊断包只带 `app.log` 最后 256KB，其中九成是这一条，
/// 白屏前的卡顿和内存记录全被冲掉了。
const REPEAT_LIMIT: u32 = 3;
const REPEAT_WINDOW: Duration = Duration::from_secs(600);
/// 只跟踪这么多种不同的内容。带变量（路径、编号）的日志每条都不一样，不设上限会一直涨；
/// 超过上限的新内容照写不计数。
const REPEAT_KEYS: usize = 256;

struct Repeat {
    since: Instant,
    count: u32,
}

/// 重复日志的计数。纯逻辑，便于测试。
#[derive(Default)]
struct Repeats {
    seen: HashMap<String, Repeat>,
}

impl Repeats {
    /// 这条要不要写；同时返回已到期、要补记「省略了多少条」的内容与条数。
    ///
    /// 补记只在下一条日志写入时发生：不为它单独开定时器，日志停了也就不必补。
    fn admit(&mut self, key: &str, now: Instant) -> (bool, Vec<(String, u32)>) {
        let mut expired = Vec::new();
        self.seen.retain(|k, r| {
            let alive = now.duration_since(r.since) < REPEAT_WINDOW;
            if !alive && r.count > REPEAT_LIMIT {
                expired.push((k.clone(), r.count - REPEAT_LIMIT));
            }
            alive
        });
        if let Some(r) = self.seen.get_mut(key) {
            r.count += 1;
            return (r.count <= REPEAT_LIMIT, expired);
        }
        if self.seen.len() < REPEAT_KEYS {
            self.seen.insert(
                key.to_string(),
                Repeat {
                    since: now,
                    count: 1,
                },
            );
        }
        (true, expired)
    }
}

/// 双写：文件为主，调试构建额外写 stderr。重复限流只管文件，终端里调试时仍然全看得到。
struct Tee {
    file: RollingFile,
    stderr: bool,
    repeats: Repeats,
}

impl Write for Tee {
    /// env_logger 每条记录只调一次 `write_all`（env_logger 0.11 writer/buffer.rs:98），
    /// 所以这里一次 `write` 就是一条完整记录。
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.stderr {
            // stderr 写失败（管道已关闭等）不能影响文件那条路。
            let _ = io::stderr().write_all(buf);
        }
        let text = String::from_utf8_lossy(buf);
        // 去掉开头的时间戳再比较：`[2026-12-11T08:46:22Z ERROR …] …`。
        let key = text.split_once(' ').map_or(&*text, |(_, rest)| rest);
        let (admit, expired) = self.repeats.admit(key, Instant::now());
        for (key, omitted) in expired {
            let stamp = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ");
            let head: String = key.trim_end().chars().take(150).collect();
            let line = format!(
                "[{stamp} WARN  cc_bridge_desktop::logging] 以下日志 10 分钟内另有 {omitted} 次重复，已省略：{head}\n"
            );
            self.file.write_all(line.as_bytes())?;
        }
        if admit {
            self.file.write_all(buf)?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()?;
        if self.stderr {
            let _ = io::stderr().flush();
        }
        Ok(())
    }
}

/// 带大小滚动的追加写文件。
struct RollingFile {
    dir: PathBuf,
    name: String,
    file: File,
    written: u64,
    max_bytes: u64,
}

impl RollingFile {
    fn open(dir: &Path, name: &str, max_bytes: u64) -> io::Result<Self> {
        fs::create_dir_all(dir)?;
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(name))?;
        // 按真实长度起算：进程重启不能把「已经很大」的文件当成空文件，否则永远不滚。
        let written = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            dir: dir.to_path_buf(),
            name: name.to_string(),
            file,
            written,
            max_bytes,
        })
    }

    /// `app.log` → `app.1.log` → `app.2.log`，最旧的一份丢弃。
    ///
    /// 必须从大编号往小改：反过来的话 `app.1.log → app.2.log` 会覆盖掉还没挪走的旧 `.2`。
    fn rotate(&mut self) -> io::Result<()> {
        let path_of = |index: usize| -> PathBuf {
            if index == 0 {
                self.dir.join(&self.name)
            } else {
                // 用 strip_suffix 而不是 trim_end_matches：后者会把 `a.log.log` 也削成 `a`。
                let stem = self.name.strip_suffix(".log").unwrap_or(&self.name);
                self.dir.join(format!("{stem}.{index}.log"))
            }
        };
        // Windows 上 rename 不能覆盖已存在的目标，最旧那份先删。
        let _ = fs::remove_file(path_of(KEEP_FILES));
        for index in (2..=KEEP_FILES).rev() {
            let _ = fs::rename(path_of(index - 1), path_of(index));
        }
        let _ = fs::rename(path_of(0), path_of(1));
        // 旧句柄指向已被改名的文件，必须重新打开，否则后续内容仍写进 `app.1.log`。
        self.file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path_of(0))?;
        self.written = 0;
        Ok(())
    }
}

impl Write for RollingFile {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.written.saturating_add(buf.len() as u64) > self.max_bytes && self.rotate().is_err()
        {
            // 滚动失败（文件被占用 / 无权限）：继续往同一个文件追加，但把计数归零，
            // 否则之后每一次 write 都会再试一次重命名。宁可文件超限，也不能让日志停摆。
            self.written = 0;
        }
        let written = self.file.write(buf)?;
        self.written = self.written.saturating_add(written as u64);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试专用临时目录：进程 id + 序号，避免并行用例互相踩。
    fn temp_dir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ccb-logging-{}-{}-{tag}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap_or_default()
    }

    #[test]
    fn since_drops_older_days_and_keeps_undated_lines_with_their_owner() {
        let text = "[2026-12-01T01:00:00Z ERROR x] 旧\n旧的续行\n[2026-12-15 08:00:00.000] BLANK 新\n新的续行\n";
        assert_eq!(
            since(text, "2026-12-15"),
            "[2026-12-15 08:00:00.000] BLANK 新\n新的续行\n"
        );
        assert_eq!(since(text, "2026-12-01"), text);
        assert_eq!(since(text, "2027-01-01"), "");
        assert_eq!(since("没有日期\n", "2026-12-15"), "没有日期\n");
    }

    #[test]
    fn prune_removes_only_entries_past_the_retention() {
        let dir = temp_dir("prune");
        fs::create_dir_all(&dir).unwrap();
        let new = format!("[{} 08:00:00.000] BLANK 新\n", days_ago(KEEP_DAYS));
        let path = dir.join(UI_FILE_NAME);
        fs::write(&path, format!("[2020-01-01 08:00:00.000] BLANK 旧\n{new}")).unwrap();
        prune(&dir);
        assert_eq!(read(&path), new);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 同一条刷屏：窗口内只写前几条，到期后补一句「省略了多少」，然后重新计数。
    #[test]
    fn repeated_lines_are_capped_then_summarized() {
        let start = Instant::now();
        let mut repeats = Repeats::default();
        let flood = "ERROR tauri_runtime_wry] WebView2 error 0x8007139F\n";
        let admitted = (0..10).filter(|_| repeats.admit(flood, start).0).count();
        assert_eq!(admitted, REPEAT_LIMIT as usize);
        assert!(
            repeats.admit("INFO  other] 别的日志\n", start).0,
            "内容不同不受影响"
        );

        let later = start + REPEAT_WINDOW;
        let (admit, expired) = repeats.admit("INFO  other] 窗口过后\n", later);
        assert!(admit);
        assert_eq!(expired, vec![(flood.to_string(), 10 - REPEAT_LIMIT)]);
        assert!(repeats.admit(flood, later).0, "窗口过后重新计数");
    }

    /// 跟踪的内容种类有上限：每条都不一样的日志照写，内存不会一直涨。
    #[test]
    fn distinct_lines_beyond_the_key_cap_are_written_untracked() {
        let now = Instant::now();
        let mut repeats = Repeats::default();
        for i in 0..REPEAT_KEYS + 10 {
            assert!(repeats.admit(&format!("line {i}"), now).0);
        }
        assert_eq!(repeats.seen.len(), REPEAT_KEYS);
    }

    #[test]
    fn rolls_when_the_file_passes_the_limit() {
        let dir = temp_dir("roll");
        let mut file = RollingFile::open(&dir, FILE_NAME, 32).expect("open");

        // 每条 10 字节，第 4 条触发滚动（已写 30 + 10 > 32）。
        for _ in 0..8 {
            file.write_all(b"0123456789").expect("write");
        }
        file.flush().expect("flush");

        assert!(dir.join(FILE_NAME).exists(), "当前文件必须仍在");
        assert!(
            dir.join("app.1.log").exists(),
            "超限后必须出现 app.1.log（文件名去掉 .log 再加序号）"
        );
        // 滚动后新文件从空开始，所以最新一份只有剩下的条目。
        let current = read(&dir.join(FILE_NAME));
        assert!(
            (current.len() as u64) <= 32,
            "滚过之后当前文件不应继续超限，实际 {}",
            current.len()
        );
        // 旧内容不能丢：三份加起来必须是全部写入量。
        // 8 条会触发两次滚动，第一批已被挤到 app.2.log，所以不能只数两份。
        let total: usize = [FILE_NAME, "app.1.log", "app.2.log"]
            .iter()
            .map(|name| read(&dir.join(name)).len())
            .sum();
        assert_eq!(total, 80, "滚动不得丢内容");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn old_files_are_bounded_and_dropped_from_the_tail() {
        let dir = temp_dir("keep");
        let mut file = RollingFile::open(&dir, FILE_NAME, 16).expect("open");
        for _ in 0..40 {
            file.write_all(b"abcdefghij").expect("write");
        }
        file.flush().expect("flush");

        // 只保留 app.log / app.1.log / app.2.log，更旧的必须被删掉。
        assert!(dir.join("app.2.log").exists(), "第二份旧文件应保留");
        assert!(
            !dir.join("app.3.log").exists(),
            "超出 KEEP_FILES 的旧文件必须被丢弃，否则日志会无限增长"
        );
        let kept: u64 = [FILE_NAME, "app.1.log", "app.2.log"]
            .iter()
            .map(|name| read(&dir.join(name)).len() as u64)
            .sum();
        assert!(kept <= 16 * 3, "留存总量应受上限约束，实际 {kept}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reopen_keeps_appending_instead_of_truncating() {
        let dir = temp_dir("append");
        {
            let mut file = RollingFile::open(&dir, FILE_NAME, 1024).expect("open");
            file.write_all(b"first-run").expect("write");
            file.flush().expect("flush");
        }
        {
            let mut file = RollingFile::open(&dir, FILE_NAME, 1024).expect("reopen");
            // 重新打开时若用了 truncate，上一轮启动的现场就没了。
            assert_eq!(file.written, 9, "重启后长度必须按真实文件大小起算");
            file.write_all(b"-second").expect("write");
        }
        assert_eq!(read(&dir.join(FILE_NAME)), "first-run-second");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 崩溃那一行必须同时带上线程名、位置和消息。
    ///
    /// 三选一都不能省：只有消息时不知道哪个线程（异步任务池里一堆 worker，说不清是
    /// 谁崩的）；只有位置时不知道崩的原话。用户反馈「用着用着就没了」时，这一行往往
    /// 是唯一线索。
    #[test]
    fn panic_line_carries_thread_location_and_message() {
        let line = format_panic(
            "tokio-runtime-worker",
            "src/sync.rs:42:9",
            "assertion failed",
        );
        assert!(line.contains("tokio-runtime-worker"), "丢线程名：{line}");
        assert!(line.contains("src/sync.rs:42:9"), "丢位置：{line}");
        assert!(line.contains("assertion failed"), "丢消息：{line}");
    }

    /// 两种最常见的载荷都要能取出来，其余类型不能把格式化本身搞崩。
    #[test]
    fn panic_payload_extracts_text_from_both_common_types() {
        let static_msg: &(dyn std::any::Any + Send) = &"静态消息";
        assert_eq!(panic_message(static_msg), "静态消息");

        // `format!` 出来的消息是 String，不是 &str —— 只判 &str 会让带参数的 panic
        // 全部退化成占位串，而带参数的恰恰信息更多。
        let owned: &(dyn std::any::Any + Send) = &String::from("带参数的消息 42");
        assert_eq!(panic_message(owned), "带参数的消息 42");

        // panic_any 传整数之类：不能 panic，退化成占位串即可。
        let odd: &(dyn std::any::Any + Send) = &42u32;
        assert!(!panic_message(odd).is_empty(), "不能返回空串");
    }

    /// 钩子装上之后，真正 panic 一次，两份日志都要留下这一行。
    ///
    /// 这条是端到端的：它证明 `install_panic_hook` 确实接上了 `note_ui` 的文件句柄，
    /// 而不只是「格式化函数能返回字符串」。注意钩子写入的是**全局** `UI_FILE`，
    /// 所以必须先在临时目录上初始化一次日志，再把文件读回来。
    #[test]
    fn installed_hook_writes_crash_to_the_ui_log() {
        let dir = temp_dir("panic");
        init(&dir);
        install_panic_hook();

        // 用独立线程 panic，把 panic 与本次测试的断言分开：测试进程若因
        // panic=abort 直接死掉，就读不到下面这些断言了。
        let outcome = std::panic::catch_unwind(|| {
            std::thread::spawn(|| panic!("人为制造的崩溃 7"))
                .join()
                .ok();
        });
        assert!(outcome.is_ok(), "子线程 panic 不应影响本测试");

        let ui = read(&logs_dir(&dir).join(UI_FILE_NAME));
        assert!(ui.contains("PANIC"), "崩溃没写进 ui.log：{ui}");
        assert!(ui.contains("人为制造的崩溃 7"), "崩溃消息丢了：{ui}");
        // 只断言「确实是钩子写的」这段格式：线程段 + 位置段 + 原文。
        // 中文「线程」和 `src/logging.rs:` 两者同时出现，才排得出是 install_panic_hook
        // 出的货（env_logger 默认钩子只写 `panicked at <位置>`，没有线程段）。
        assert!(ui.contains("线程"), "崩溃行必须标出线程：{ui}");
        assert!(ui.contains("src"), "崩溃行必须标出位置：{ui}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn default_dir_follows_the_platform_rule() {
        // 只校验「拼上了 identifier」，避免绑定具体机器路径。
        let dir = default_app_data_dir("com.example.test");
        assert!(
            dir.ends_with("com.example.test"),
            "应用数据目录必须以 identifier 结尾，实际 {}",
            dir.display()
        );
    }

    /// 过滤规则拼错 target 不会报错，只会静默不输出 —— 那正是「点了重启没反应」
    /// 这类问题最难查的地方（日志写了，但没写进去）。
    #[test]
    fn filter_covers_the_update_restart_target() {
        // 用 `Builder::new` + `parse_filters` 而不是 `from_env`：本机或 CI 若设了
        // RUST_LOG，测的就不是生产那套规则了。
        let mut builder = env_logger::Builder::new();
        builder.parse_filters(DEFAULT_FILTER);
        let logger = builder.build();

        let record = |target: &'static str, level: log::Level| {
            log::Record::builder()
                .args(format_args!("probe"))
                .level(level)
                .target(target)
                .build()
        };

        assert!(
            logger.matches(&record(
                "cc_bridge_desktop::commands::update_safety",
                log::Level::Info
            )),
            "重启判定那条 info 必须真的能写进 app.log"
        );
        assert!(
            logger.matches(&record(
                "cc_bridge_desktop::commands::ssh_session_watch",
                log::Level::Warn
            )) && !logger.matches(&record("russh::client", log::Level::Warn)),
            "本软件的警告要记，依赖库的不记"
        );
        // PATH 补全只在启动时记一条（成功/无需补偿/失败），但它是 mac 上
        // 「装了 claude 却说找不到」唯一的现场证据，必须放行。
        assert!(
            logger.matches(&record("cc_bridge_desktop::path_env", log::Level::Info)),
            "PATH 补全那条 info 必须真的能写进 app.log"
        );
        // 手机连接：会话上报与转录失败原因。这两条 target 前缀不同
        //（`mobile::http` 在模块里、上报命令在 `commands::mobile_cmds`），
        // 少配一条就会「日志写了但没落盘」。
        assert!(
            logger.matches(&record("cc_bridge_desktop::mobile::http", log::Level::Info)),
            "手机入口的转录诊断必须能写进 app.log"
        );
        assert!(
            logger.matches(&record(
                "cc_bridge_desktop::commands::mobile_cmds",
                log::Level::Info
            )),
            "手机会话上报的条数必须能写进 app.log"
        );
        // 基线不放松：别的模块 info 仍然被挡，error 仍然放行。
        assert!(
            logger.matches(&record(
                "cc_bridge_desktop::commands::ui_diag_cmds",
                log::Level::Info
            )),
            "滚轮诊断上报必须能写进 app.log，否则「前端说发了、日志里没有」无从判断"
        );
        assert!(
            logger.matches(&record(
                "cc_bridge_desktop::commands::diagnostics_cmds",
                log::Level::Info
            )),
            "导出诊断包的记录必须能写进 app.log，否则「导出到哪了」无从查起"
        );
        assert!(!logger.matches(&record(
            "cc_bridge_desktop::commands::other",
            log::Level::Info
        )));
        assert!(logger.matches(&record(
            "cc_bridge_desktop::commands::other",
            log::Level::Error
        )));
    }
}
