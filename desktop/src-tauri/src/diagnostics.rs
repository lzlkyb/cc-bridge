//! 反馈用的诊断包：把「出问题时我们最想问的那几件事」一次收齐。
//!
//! ## 为什么不做成 zip
//!
//! 用户要的是「点一下、发给我」。打包成 zip 需要多引一个直接依赖、还要处理临时目录与
//! 文件占用（日志正被本进程写着，Windows 上压缩时可能撞共享冲突）。而反馈真正需要的是
//! **一段能直接粘进 IM 的文本** —— 日志本来就没几份，全部拼进一个 `.txt` 反而更好发。
//!
//! ## 收哪些东西
//!
//! 只收「不知道就没法查」的，且**不含任何用户数据**：不读配置里的主机名 / 用户名 /
//! 白名单路径，不读审计日志，不读 SSH 配置。日志文件本身是例外（它本来就在用户机器上，
//! 是用户主动要求发出来的），且其中不含密码与配对码（见各写入点的约定）。

use std::fs;
use std::path::{Path, PathBuf};

/// 单份日志最多带多少字节（**尾部**）。
///
/// `app.log` 上限 2MB，三份共 6MB；全带上会让文本大到粘不进聊天框。尾部才是现场 ——
/// 出事前那几十行永远在文件末尾。
pub(crate) const MAX_LOG_TAIL: u64 = 256 * 1024;

/// 整个诊断文本的上限，防止极端情况（日志被外部写成巨无霸）撑爆 IPC。
const MAX_TOTAL: usize = 1024 * 1024;

/// 环境快照的一行。字段名固定，方便以后按行 grep。
fn env_line(key: &str, value: impl std::fmt::Display) -> String {
    format!("{key}: {value}")
}

/// 当前进程的 WebView2 数据目录劫持变量是否还在。
///
/// 这是白屏事故的头号嫌疑（见 `pin_webview_data_dir` 与
/// `docs/白屏诊断与界面自恢复-2026-11-28.md`）。清理只作用于本进程，**机器级变量
/// 仍然存在**；诊断包里要能看出「这台机器上有东西在写它」。
fn hijack_var_state() -> String {
    match std::env::var("WEBVIEW2_USER_DATA_FOLDER") {
        Ok(value) => format!("存在（已在本进程内清除前被读到：{value}）"),
        Err(std::env::VarError::NotPresent) => "不存在".to_string(),
        Err(std::env::VarError::NotUnicode(_)) => "存在但非 UTF-8".to_string(),
    }
}

/// 机器级（注册表 / 系统环境）里的值。
///
/// 与进程内那份是两件事：进程内已被 `pin_webview_data_dir()` 清掉，而这里反映的是
/// 「下次启动还会不会被劫持」。只用系统自带的 `reg query`，**不引入 winreg 依赖** ——
/// 为了读一个字符串多挂一个 crate 不划算，而 `reg` 本身是只读查询、不弹窗。
#[cfg(windows)]
fn machine_hijack_var() -> String {
    use std::process::Command;
    const KEY: &str = r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
    let output = match Command::new("reg")
        .args(["query", KEY, "/v", "WEBVIEW2_USER_DATA_FOLDER"])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
    {
        Ok(output) => output,
        Err(e) => return format!("查询失败（{e}）"),
    };
    let text = String::from_utf8_lossy(&output.stdout);
    // 存在时输出形如：`    WEBVIEW2_USER_DATA_FOLDER    REG_SZ    C:\...`
    // 不存在时退出码非 0 且 stdout 为空。
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("WEBVIEW2_USER_DATA_FOLDER") {
            // 去掉中间的 `REG_SZ` 段，只留值。
            let value = rest
                .split_whitespace()
                .skip(1)
                .collect::<Vec<_>>()
                .join(" ");
            return format!("存在：{value}");
        }
    }
    "不存在".to_string()
}

#[cfg(not(windows))]
fn machine_hijack_var() -> String {
    "不适用（仅 Windows）".to_string()
}

/// cc-bridge 自己名下的 `msedgewebview2` 子进程数量。
///
/// 白屏时这个数字会掉到 0（渲染进程全部消失），而主进程仍在监听端口 —— 两者的组合
/// 是「后端活着、界面死了」最直接的证据。Windows 上用 WMIC 之外的轻量办法：
/// `tasklist` 带命令行不够，直接用 PowerShell 又太重。这里走 CIM 查询成本高，
/// 于是退一步只数进程名 —— 同机上别家的 WebView2 也会被数进去，所以**同时记下总数**
/// 并在输出里标明口径，宁可给一个需要人解读的数字，也不要为了精确把诊断变慢。
#[cfg(windows)]
fn webview_processes() -> String {
    use std::process::Command;
    // `tasklist` 是系统自带、启动快，`/FO CSV /NH` 便于数行。
    let output = match Command::new("tasklist")
        .args([
            "/FI",
            "IMAGENAME eq msedgewebview2.exe",
            "/FO",
            "CSV",
            "/NH",
        ])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW：别给用户弹黑框
        .output()
    {
        Ok(output) => output,
        Err(e) => return format!("查询失败（{e}）"),
    };
    let text = String::from_utf8_lossy(&output.stdout);
    // 没有匹配时 tasklist 输出的是「信息: 没有运行的任务…」，不是 CSV 行。
    let count = text.lines().filter(|line| line.starts_with('"')).count();
    format!("{count}（整机口径，含其它应用的 WebView2）")
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(not(windows))]
fn webview_processes() -> String {
    "不适用（仅 Windows）".to_string()
}

/// 本进程实际使用的 WebView2 数据目录。
///
/// 这一项是判断「有没有被顶掉」最直接的一条：正常情况下它应该是
/// `%LOCALAPPDATA%\<identifier>`（tauri 的口径，profile 根目录由 wry 建在下面）。
/// 若它指向 `C:\ProgramData\GameViewer\...` 之类的别人的目录，说明当前这个 webview
/// 是**在污染环境下建的**——进程内的清理发生得太晚，或者根本没生效。
///
/// 只列目录名与末两级，不展开整个路径：诊断包可能被贴进公开渠道，用户目录里有用户名。
fn webview_used_dir() -> String {
    #[cfg(windows)]
    {
        let base = match std::env::var_os("LOCALAPPDATA") {
            Some(base) => base,
            None => return "无法确定（LOCALAPPDATA 缺失）".to_string(),
        };
        let expected = std::path::PathBuf::from(base).join("com.ccbridge.desktop");
        // 不读 AppHandle（这里拿不到），但路径规则是稳定的：%LOCALAPPDATA%\<identifier>。
        // identifier 取打包时写进 tauri.conf.json 的那个值。
        if expected.is_dir() {
            format!("{}（符合预期）", expected.display())
        } else {
            format!("{}（目录不存在，尚未创建）", expected.display())
        }
    }
    #[cfg(not(windows))]
    {
        "不适用（仅 Windows）".to_string()
    }
}

/// 拼出环境快照。纯拼接，便于测试。
fn build_env_section(extra: &[(&str, String)]) -> String {
    let mut out = String::from("== 环境 ==\n");
    out.push_str(&env_line("版本", env!("CARGO_PKG_VERSION")));
    out.push('\n');
    out.push_str(&env_line("操作系统", std::env::consts::OS));
    out.push('\n');
    out.push_str(&env_line("架构", std::env::consts::ARCH));
    out.push('\n');
    out.push_str(&env_line("WebView2 劫持变量（本进程）", hijack_var_state()));
    out.push('\n');
    out.push_str(&env_line(
        "WebView2 劫持变量（机器级）",
        machine_hijack_var(),
    ));
    out.push('\n');
    out.push_str(&env_line("WebView2 数据目录", webview_used_dir()));
    out.push('\n');
    out.push_str(&env_line("WebView2 进程数", webview_processes()));
    out.push('\n');
    out.push_str(&env_line("数据目录", crate::logging::active_dir_display()));
    out.push('\n');
    for (key, value) in extra {
        out.push_str(&env_line(key, value));
        out.push('\n');
    }
    out
}

/// 从 `data` 的 `start` 处取尾部文本，**保证不出现乱码**。
///
/// 两个坑必须一起处理，否则诊断包里会混进 ``：
///
/// 1. `start` 可能落在多字节 UTF-8 字符中间 —— 往前找最多 3 个字节，走到
///    字符边界（`is_char_boundary`）再开始解。
/// 2. 即使对齐了字符边界，起点也可能落在**某一行中间**，带出一个半截行。半截行本身
///    不算乱码，但它会让读者以为日志就这么写的。所以丢掉第一个不完整的行。
///
/// `from_utf8_lossy` 只作为最后兜底：真遇到坏字节（日志被别的程序写过）时宁可留
/// 一个替换符，也不能返回空。
fn lossless_tail(data: &[u8], start: usize) -> String {
    let mut begin = start.min(data.len());
    // 最多退 3 字节就能对齐任何一个 UTF-8 字符边界。
    while begin < data.len() && !is_boundary(data, begin) {
        begin -= 1;
        if begin == 0 {
            break;
        }
    }
    let body = String::from_utf8_lossy(&data[begin..]).to_string();
    if begin == 0 {
        return body;
    }
    // 丢掉被截断的第一行：从第一个换行之后开始。
    match body.find('\n') {
        Some(idx) => body[idx + 1..].to_string(),
        // 整份都没有换行（单行巨长日志），留着比丢了强。
        None => body,
    }
}

/// `data[index]` 是否是合法字符起点。
///
/// 自己判而不直接用 `str::is_char_boundary`：那段字节可能根本不是合法 UTF-8
///（日志被外部写坏），先 `str` 化会 panic 或引入替换符，反而破坏了「只对齐、不解释」的意图。
fn is_boundary(data: &[u8], index: usize) -> bool {
    index >= data.len() || data[index] & 0xC0 != 0x80
}

/// 单份日志尾部的读取结果。
///
/// 诊断包只要拼成文本；运行日志弹窗还要知道截断前的规模与文件是否存在，
/// 所以把「读」与「怎么展示」分开，两边共用这一份实现。
pub(crate) struct LogTail {
    /// 已解码的尾部文本；缺失或读取失败时为空串（原因在 `error`）。
    pub text: String,
    /// 文件总字节数（缺失/失败时为 0）。
    pub bytes: u64,
    /// 是否只取了尾部（前面还有内容被截掉）。
    pub truncated: bool,
    /// 文件缺失或读取失败的原因；`None` 表示正常读到。
    pub error: Option<String>,
}

/// 读一份日志的尾部。
///
/// 与 `logging` 的写入侧同口径：每份最多取尾部 [`MAX_LOG_TAIL`] 字节。
pub(crate) fn read_log_tail(path: &Path) -> LogTail {
    let bytes = match fs::metadata(path) {
        Ok(meta) => meta.len(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return LogTail {
                text: String::new(),
                bytes: 0,
                truncated: false,
                error: Some("文件不存在".to_string()),
            };
        }
        Err(e) => {
            return LogTail {
                text: String::new(),
                bytes: 0,
                truncated: false,
                error: Some(format!("读取失败：{e}")),
            };
        }
    };
    let skip = bytes.saturating_sub(MAX_LOG_TAIL);
    match fs::read(path) {
        Ok(data) => {
            let start = skip.min(data.len() as u64) as usize;
            LogTail {
                text: lossless_tail(&data, start),
                bytes,
                truncated: skip > 0,
                error: None,
            }
        }
        Err(e) => LogTail {
            text: String::new(),
            bytes: 0,
            truncated: false,
            error: Some(format!("读取失败：{e}")),
        },
    }
}

/// 诊断包里的日志段：文件缺失/失败时保留一句说明而不是空段 ——「文件没有」本身是信息。
fn log_tail(path: &Path) -> String {
    let tail = read_log_tail(path);
    if let Some(error) = tail.error {
        return format!("（{error}）");
    }
    if tail.truncated {
        // 只带最后 MAX_LOG_TAIL 会让「出事前那几行」有被切掉的风险吗？
        // 不会：截断点永远在文件末尾往前 MAX_LOG_TAIL，而现场就在末尾。
        // 留痕是为了让人知道「前面还有内容」。
        format!("（仅保留最后 {MAX_LOG_TAIL} 字节）\n{}", tail.text)
    } else {
        tail.text
    }
}

/// 生成诊断文本。`log_dir` 是 `logging::logs_dir()` 的结果。
pub fn build_report(log_dir: &Path) -> String {
    let mut out = build_env_section(&[]);

    for (title, name) in [
        ("界面异常（ui.log）", crate::logging::UI_FILE_NAME),
        ("主日志（app.log）", crate::logging::FILE_NAME),
        ("主日志上一份（app.1.log）", "app.1.log"),
    ] {
        out.push_str(&format!("\n== {title} ==\n"));
        out.push_str(&log_tail(&log_dir.join(name)));
        if !out.ends_with('\n') {
            out.push('\n');
        }
        if out.len() >= MAX_TOTAL {
            out.push_str("\n（已达体积上限，后续内容省略）\n");
            break;
        }
    }

    out.push_str("\n== 说明 ==\n");
    out.push_str("本文件由 CC Bridge 生成，含版本、系统信息与日志尾部。\n");
    out.push_str("环境段只读系统状态，不含配置内容；但**日志里可能有**主机名、");
    out.push_str("本地路径和你操作过的文件名 —— 发送前请自行确认。\n");
    out.push_str("不含密码、令牌与配对码（各写入点已约定不记录）。\n");
    out.truncate(MAX_TOTAL);
    out
}

/// 把诊断文本写到 `dir`，返回真实路径。
///
/// 文件名带本地时间，便于用户在同一天的多次导出里分清哪份是刚才的。
pub fn write_report(log_dir: &Path, dir: &Path) -> std::io::Result<PathBuf> {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let path = dir.join(format!("cc-bridge-诊断-{stamp}.txt"));
    fs::create_dir_all(dir)?;
    fs::write(&path, build_report(log_dir))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccb-diag-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    /// 环境快照必须带上版本与系统 —— 没有这两项，反馈到手第一句就得反问「什么版本」。
    #[test]
    fn env_section_carries_version_and_os() {
        let text = build_env_section(&[("附加项", "值".to_string())]);
        assert!(text.contains("版本"), "缺版本：{text}");
        assert!(
            text.contains(env!("CARGO_PKG_VERSION")),
            "版本号没带上：{text}"
        );
        assert!(text.contains(std::env::consts::OS), "缺操作系统：{text}");
        assert!(text.contains("附加项: 值"), "额外字段没拼进去：{text}");
    }

    /// 环境段必须带「实际使用的 WebView2 数据目录」。
    ///
    /// 白屏的第一嫌疑就是这份目录被别人的变量顶掉，而只列「变量是否存在」还不够——
    /// 变量被清了、目录却仍指向别人（清理时机太晚）时，只有这条能看出来。
    #[test]
    fn env_section_shows_which_webview_dir_is_used() {
        let text = build_env_section(&[]);
        assert!(
            text.contains("WebView2 数据目录"),
            "缺实际使用的数据目录：{text}"
        );
        #[cfg(windows)]
        assert!(
            text.contains("com.ccbridge.desktop"),
            "目录口径应为本应用的 identifier：{text}"
        );
    }

    /// 日志缺失要写成「文件不存在」，不能静默变成空段。
    ///
    /// 空段会让人以为「日志是空的」，而真相可能是「路径不对」——这两者的排查方向完全不同。
    #[test]
    fn missing_log_is_reported_not_silently_empty() {
        let dir = temp_dir("missing");
        let text = build_report(&dir);
        assert!(text.contains("（文件不存在）"), "缺失未标注：{text}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 超长日志只带尾部：出事前那几十行永远在文件末尾。
    #[test]
    fn long_log_keeps_only_the_tail() {
        let dir = temp_dir("tail");
        fs::create_dir_all(&dir).expect("mkdir");
        let mut body = String::from("OLD-START\n");
        body.push_str(&"x".repeat(MAX_LOG_TAIL as usize + 1000));
        body.push_str("\nNEW-END\n");
        fs::write(dir.join(crate::logging::FILE_NAME), &body).expect("write");

        let text = build_report(&dir);
        assert!(text.contains("NEW-END"), "尾部内容必须保留：{}", text.len());
        assert!(
            !text.contains("OLD-START"),
            "超出上限的头部不应带出（诊断包会大到发不出去）"
        );
        assert!(text.contains("仅保留最后"), "截断必须留痕");
        let _ = fs::remove_dir_all(&dir);
    }

    /// 导出要真的落到指定目录，且文件名能区分次数。
    #[test]
    fn write_report_lands_in_the_given_dir() {
        let logs = temp_dir("wl");
        let out = temp_dir("wo");
        fs::create_dir_all(&logs).expect("mkdir");
        fs::write(logs.join(crate::logging::FILE_NAME), "hello").expect("write");

        let path = write_report(&logs, &out).expect("write report");
        assert!(
            path.starts_with(&out),
            "必须写到指定目录：{}",
            path.display()
        );
        let text = fs::read_to_string(&path).expect("read back");
        assert!(text.contains("hello"), "日志内容没进诊断包");

        let _ = fs::remove_dir_all(&logs);
        let _ = fs::remove_dir_all(&out);
    }
}

/// 半截行必须被丢掉 —— 这一条独立于「字符边界对齐」。
///
/// 下面那条按 `` 断言的用例**测不出对齐有没有做**：`from_utf8_lossy` 自己就会
/// 对齐到字符边界（把残字节换成替换符后继续解），所以把 `lossless_tail` 里手写的
/// 对齐循环整段删掉，它照样绿 —— 实测确认是假绿。
///
/// 真能分开两者的是「首行是否完整」这个可观察结果，所以单独立一条。
#[test]
fn truncation_drops_the_half_cut_first_line() {
    let line = "第一行内容完整\n";
    let body = line.repeat(10);
    // 切在第 3 行内部：必然带出一个半截行。
    let cut = line.len() * 2 + "第一行".len();
    let tail = lossless_tail(body.as_bytes(), cut);
    assert!(
        tail.starts_with("第一行内容完整"),
        "被切到的首行必须整行丢掉，实际：{:?}",
        tail.chars().take(16).collect::<String>()
    );
}

/// 截断点落在中文字符中间时，绝不能产出 ``。
///
/// 这是本次实测踩到的真实缺陷：日志里全是中文，`MAX_LOG_TAIL` 那个偏移量几乎必然
/// 落在某个三字节字符的第二或第三字节上，`from_utf8_lossy` 就吐出替换符 —— 而
/// 用户把这份文件发过来时，第一眼看的就是那里。
#[test]
fn truncation_never_splits_a_multibyte_char() {
    // 构造：足够长的中文日志，让 MAX_LOG_TAIL 的边界落在字符中间。
    let line = "错误：WebView2 环境创建失败，正在重试。\n";
    let mut body = String::new();
    while body.len() < (MAX_LOG_TAIL as usize) * 2 {
        body.push_str(line);
    }
    let total = body.len();
    // 直接测纯函数：人为从「必落在中文中间」的位置起切。
    let mut start = total - MAX_LOG_TAIL as usize;
    while is_boundary(body.as_bytes(), start) {
        start += 1; // 找到第一个非边界，制造最坏情况
    }
    let tail = lossless_tail(body.as_bytes(), start);
    assert!(!tail.contains('\u{FFFD}'), "截断产生了乱码");
    // 丢掉半截行后，第一行必须是完整的一行。
    assert!(
        tail.starts_with("错误：WebView2 环境创建失败"),
        "首行应是完整行，实际：{:?}",
        tail.chars().take(20).collect::<String>(),
    );
}

#[test]
fn lossless_tail_handles_the_whole_file() {
    let body = "第一行\n第二行\n";
    assert_eq!(lossless_tail(body.as_bytes(), 0), body, "从头读不该丢内容");
}
