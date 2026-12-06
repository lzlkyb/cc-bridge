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
}
