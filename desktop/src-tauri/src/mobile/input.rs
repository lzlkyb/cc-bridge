//! 手机往终端里发一句话：正文的清理、上限，以及「按什么字节写进去」。
//!
//! 和审批一样绕桌面端一圈（见 `approval.rs` 文件头）：「现在能不能打字」只有前端手里的
//! OSC 7501 实时状态能回答，Rust 手里的快照是前端 300 毫秒去抖才上报的。
//!
//! # 为什么正文必须清洗
//!
//! PTY 里每个字节都是按键。手机上能发 `\x1b` 就等于能按 Esc、能发方向键；能发 `\x03`
//! 就等于能按 Ctrl-C 杀掉正在跑的进程；能发 `\n` 就等于能一次提交多行。这三样都會绕过
//! 「`idle` 才放行」那道闸门再往外做一层——闸门只看状态，管不了正文里藏着什么。
//!
//! 所以规则是 **拒绝而不是悄悄剥掉**：用户粘贴了带 ANSI 的文本时，悄悄剥掉会发出去一句
//! 残缺的话，比明确报错糟得多。手机端本来就是单行输入框（HTML 规范会丢掉换行），
//! 正常路径根本碰不到这些字符。
//!
//! ⚠️ 审计日志只记长度，不记正文（那里可能是密钥、内部路径）。

use super::approval::Waits;

/// 一条消息最多这么长（UTF-8 字节）。约一千三百个汉字，够贴一段代码。
pub const MAX_BYTES: usize = 4096;

/// 提交用的回车。`\r` 而不是 `\r\n`：PTY 的输入侧只认 CR，实测 Claude Code 的 TUI 也是。
pub const SUBMIT: &str = "\r";

/// 正文被拒的原因。每个都带一个给手机看的错误码与一句话（`http.rs` 直接透传）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextError {
    /// 全空白。
    Empty,
    /// 含控制字符（换行、Tab、Esc、方向键序列……）。
    Control,
    /// 超过 [`MAX_BYTES`]。
    TooLong,
}

impl TextError {
    /// 手机端识别用的错误码。
    pub fn code(self) -> &'static str {
        match self {
            Self::Empty => "empty-input",
            Self::Control => "control-chars",
            Self::TooLong => "input-too-long",
        }
    }

    /// 给手机看的一句话。
    pub fn message(self) -> &'static str {
        match self {
            Self::Empty => "没有内容可以发送",
            Self::Control => "只能发送纯文本：换行、Tab、方向键不能通过手机发送",
            Self::TooLong => "这句话太长了，请分成几条发送",
        }
    }
}

/// 把手机提交的原始正文变成可以写进 PTY 的那句话。
///
/// 首尾空白去掉（不然会打进输入框多几个空格），空的一律拒。
pub fn clean(raw: &str) -> Result<String, TextError> {
    let text = raw.trim();
    if text.is_empty() {
        return Err(TextError::Empty);
    }
    if text.chars().any(char::is_control) {
        return Err(TextError::Control);
    }
    if text.len() > MAX_BYTES {
        return Err(TextError::TooLong);
    }
    Ok(text.to_string())
}

/// 真正写给终端 writer 的字节：正文 + 回车。
pub fn keystrokes(text: &str) -> String {
    format!("{text}{SUBMIT}")
}

/// 手机输入用的那张「登记 → 等桌面端回话」表。与审批各持一张（见 `approval::Waits`）。
pub type Inputs = Waits;

/// 手机能按的键：符号名 → 固定字节。
///
/// # 为什么键不能混进正文通道
///
/// [`clean`] 拒绝一切控制字符，这是「手机上发不出一句话之外的东西」的证明。放开它去收
/// `\x1b` 就等于把 Esc / 方向键 / Ctrl-C 全放进正文里，那条不变量立刻失效。
///
/// 所以键走**另一条通道**：手机只能传**符号名**，字节由这张表在 Rust 里决定。前端无论
/// 怎么改都构造不出表外的字节——键通道能写进 PTY 的字节集合，就是这个函数的返回值集合。
///
/// # 为什么是这些协议序列
///
/// 方向键与 Shift+Tab 一律用 **CSI**（`\x1b[A` 等）。SS3（`\x1bOA`）只在 application
/// cursor mode 下被部分老程序接受；ink（Claude Code 的 TUI）、readline/bracketed paste
/// 全都认 CSI。`\x1b[Z` 是 Shift+Tab 的固定序列（CSI Z，往后的 `A`/`B` 是方向，`Z` 没有被
/// 占用作方向，就是反向 Tab）。
///
/// 回车用 `\r` 而不是 `\r\n`，理由同 [`SUBMIT`]。
pub fn key_bytes(key: &str) -> Option<&'static str> {
    let bytes = match key {
        "esc" => "\x1b",
        "tab" => "\t",
        "shift-tab" => "\x1b[Z",
        "enter" => SUBMIT,
        "ctrl-c" => "\x03",
        "up" => "\x1b[A",
        "down" => "\x1b[B",
        "right" => "\x1b[C",
        "left" => "\x1b[D",
        // 多选提问里的选项编号。单个数字在 TUI 里就是普通字符，不带任何修饰——
        // 它在纯 shell 里也只是「打了个 1」，不会做错事。
        "1" => "1",
        "2" => "2",
        "3" => "3",
        "4" => "4",
        _ => return None,
    };
    Some(bytes)
}

/// 键通道的字节集合（给单测与文档用，顺序即白名单）。
pub const KEY_NAMES: [&str; 13] = [
    "esc",
    "tab",
    "shift-tab",
    "enter",
    "ctrl-c",
    "up",
    "down",
    "left",
    "right",
    "1",
    "2",
    "3",
    "4",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_sentence_passes_through() {
        assert_eq!(
            clean("继续修一下编译错误").as_deref(),
            Ok("继续修一下编译错误")
        );
        assert_eq!(clean("/export notes").as_deref(), Ok("/export notes"));
    }

    #[test]
    fn surrounding_whitespace_is_trimmed() {
        // 不 trim 的话会打进输入框：手机软键盘常常带一个尾随空格。
        assert_eq!(clean("  hi  ").as_deref(), Ok("hi"));
        assert_eq!(clean("\thi\t").as_deref(), Ok("hi"));
    }

    #[test]
    fn blank_is_refused() {
        assert_eq!(clean(""), Err(TextError::Empty));
        assert_eq!(clean("   "), Err(TextError::Empty));
    }

    /// 每个控制字符都是按键：Esc 取消、Ctrl-C 杀进程、换行提交。一条都不能过。
    #[test]
    fn control_characters_are_refused() {
        for raw in ["a\nb", "a\rb", "a\tb", "run\x1b[A", "\x03", "\x1b"] {
            assert_eq!(clean(raw), Err(TextError::Control), "{raw:?}");
        }
    }

    /// 上限按**字节**算：一个汉字 3 个字节，别拿字符数去比。
    #[test]
    fn length_limit_counts_bytes() {
        assert_eq!(
            clean(&"a".repeat(MAX_BYTES)).as_deref(),
            Ok(&*"a".repeat(MAX_BYTES))
        );
        assert_eq!(clean(&"a".repeat(MAX_BYTES + 1)), Err(TextError::TooLong));
        // 1366 个汉字 = 4098 字节，超过上限；1365 个 = 4095，正好过。
        assert_eq!(clean(&"汉".repeat(1365)).as_deref().map(str::len), Ok(4095));
        assert_eq!(clean(&"汉".repeat(1366)), Err(TextError::TooLong));
    }

    #[test]
    fn keystrokes_submit_with_carriage_return() {
        assert_eq!(keystrokes("hi"), "hi\r");
        // 不能是 `\r\n`：PTY 输入侧只认 CR，多一个 LF 会多提交一次空行。
        assert!(!keystrokes("hi").ends_with("\r\n"));
    }

    #[test]
    fn error_codes_are_stable() {
        // 手机页 `core.js` 的 errorText 按这几个码写文案，改名字会让手机上只剩一句兜底。
        assert_eq!(TextError::Empty.code(), "empty-input");
        assert_eq!(TextError::Control.code(), "control-chars");
        assert_eq!(TextError::TooLong.code(), "input-too-long");
    }

    /// 键通道的字节快照。改任何一个都会让手机上的某个键变成另一个动作，
    /// 而那种错误在界面上完全看不出来（按了 Esc 却打出 `[A`），所以逐字节钉死。
    #[test]
    fn key_bytes_are_the_verified_ones() {
        assert_eq!(key_bytes("esc"), Some("\x1b"));
        assert_eq!(key_bytes("tab"), Some("\t"));
        assert_eq!(key_bytes("shift-tab"), Some("\x1b[Z"));
        assert_eq!(key_bytes("enter"), Some("\r"));
        assert_eq!(key_bytes("ctrl-c"), Some("\x03"));
        assert_eq!(key_bytes("up"), Some("\x1b[A"));
        assert_eq!(key_bytes("down"), Some("\x1b[B"));
        assert_eq!(key_bytes("right"), Some("\x1b[C"));
        assert_eq!(key_bytes("left"), Some("\x1b[D"));
        for n in ["1", "2", "3", "4"] {
            assert_eq!(key_bytes(n), Some(n), "数字键就是它自己");
        }
    }

    /// 表外的名字一律拒绝。手机端传什么都行，能变成字节的只有 [`KEY_NAMES`]。
    #[test]
    fn unknown_keys_are_refused() {
        for raw in [
            "",
            "ESC",
            "Esc",
            "shift_tab",
            "ctrl+z",
            "f1",
            "home",
            "\x1b",
            "aa",
        ] {
            assert_eq!(key_bytes(raw), None, "{raw:?}");
        }
    }

    /// 白名单常量与实际映射一一对应：漏写一个名字会让它悄悄从文档里消失。
    #[test]
    fn key_names_cover_exactly_the_whitelist() {
        for name in KEY_NAMES {
            assert!(
                key_bytes(name).is_some(),
                "{name} 在 KEY_NAMES 里却映射不出来"
            );
        }
        assert_eq!(KEY_NAMES.len(), 13);
    }

    /// 🔴 红线守卫：键通道写的那几个字节，正文通道一个都不许收。
    /// 这条断言红了，说明「手机上发不出一句话之外的东西」这个证明已经不成立。
    ///
    /// 断言写成 `is_err` 而不是 `Err(Control)`：`\t` 与 `\r` 先被 `trim` 成空串，
    /// 报的是 `Empty`。两种拒法都对——这里要守的是「收不下」，不是「报哪个错」。
    #[test]
    fn text_channel_still_refuses_every_key_byte() {
        for name in KEY_NAMES {
            let bytes = key_bytes(name).expect("白名单里的名字都有字节");
            if bytes.chars().any(char::is_control) {
                assert!(
                    clean(bytes).is_err(),
                    "{name} 的字节能通过正文通道，两条通道混在一起了"
                );
            }
        }
    }
}
