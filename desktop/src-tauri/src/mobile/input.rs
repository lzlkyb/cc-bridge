//! 手机终端输入：正文与特殊按键分开校验，写入仍经设备鉴权和单次执行登记。
//! submit 整句提交，insert 只插入文字。换行/Tab 必须先在桌面确认 bracketed paste。
//! 禁止正文携带 Esc、Ctrl-C 等控制字符；特殊按键只能使用固定白名单。
//! 正文可能含凭据，不写入审计日志。

use super::approval::Waits;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InputAction {
    #[default]
    Submit,
    Insert,
}

/// 一条消息最多这么长（UTF-8 字节）。约一千三百个汉字，够贴一段代码。
pub const MAX_BYTES: usize = 4096;

/// 提交用的回车。`\r` 而不是 `\r\n`：PTY 的输入侧只认 CR，实测 Claude Code 的 TUI 也是。
pub const SUBMIT: &str = "\r";

/// 正文被拒的原因。每个都带一个给手机看的错误码与一句话（`http.rs` 直接透传）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextError {
    /// 全空白。
    Empty,
    /// 含不支持的控制字符（Esc、方向键序列等）；正文允许换行和 Tab。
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
            Self::Control => "内容含有不支持的控制字符，请使用按键板发送特殊按键",
            Self::TooLong => "这句话太长了，请分成几条发送",
        }
    }
}

/// 把手机提交的原始正文变成可以写进 PTY 的那句话。
///
/// 提交时拒绝全空白，其他内容保留；代码的缩进与尾部换行也是正文。
pub fn clean(raw: &str) -> Result<String, TextError> {
    if raw.trim().is_empty() {
        return Err(TextError::Empty);
    }
    clean_text(raw)
}

/// 编辑文字保留缩进和尾随空格；只规范化换行，不能把代码悄悄 trim。
pub fn clean_text(raw: &str) -> Result<String, TextError> {
    let text = raw.replace("\r\n", "\n").replace('\r', "\n");
    if text.is_empty() {
        return Err(TextError::Empty);
    }
    if text
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(TextError::Control);
    }
    if text.len() > MAX_BYTES {
        return Err(TextError::TooLong);
    }
    Ok(text)
}

/// 换行和 Tab 只能在桌面实时确认 bracketed paste 后写入，避免变成执行或补全。
pub fn needs_bracketed_paste(text: &str) -> bool {
    text.contains(['\n', '\t'])
}

pub fn text_keystrokes(text: &str, action: InputAction) -> String {
    let mut data = if needs_bracketed_paste(text) {
        format!("\x1b[200~{}\x1b[201~", text.replace('\n', "\r"))
    } else {
        text.to_string()
    };
    if action == InputAction::Submit {
        data.push_str(SUBMIT);
    }
    data
}

/// 手机输入用的那张「登记 → 等桌面端回话」表。与审批各持一张（见 `approval::Waits`）。
pub type Inputs = Waits;

/// 手机能按的键：符号名 → 固定字节。
///
/// 正文拒绝 Esc 等控制字符；按键只能通过符号名查固定字节，不接受任意字节。
/// 方向键默认 CSI，桌面读取实时 applicationCursorKeys 后可在执行点改为 SS3。
pub fn key_bytes(key: &str) -> Option<&'static str> {
    let bytes = match key {
        "esc" => "\x1b",
        "tab" => "\t",
        "shift-tab" => "\x1b[Z",
        "enter" => SUBMIT,
        "ctrl-c" => "\x03",
        "backspace" => "\x7f",
        "delete" => "\x1b[3~",
        "home" => "\x1b[H",
        "end" => "\x1b[F",
        "page-up" => "\x1b[5~",
        "page-down" => "\x1b[6~",
        "ctrl-a" => "\x01",
        "ctrl-e" => "\x05",
        "ctrl-u" => "\x15",
        "ctrl-k" => "\x0b",
        "ctrl-w" => "\x17",
        "ctrl-d" => "\x04",
        "ctrl-l" => "\x0c",
        "ctrl-r" => "\x12",
        "ctrl-z" => "\x1a",
        "ctrl-b" => "\x02",
        "ctrl-f" => "\x06",
        "shift-enter" => "\n",
        "alt-enter" => "\x1b\r",
        "f1" => "\x1bOP",
        "f2" => "\x1bOQ",
        "f3" => "\x1bOR",
        "f4" => "\x1bOS",
        "f5" => "\x1b[15~",
        "f6" => "\x1b[17~",
        "f7" => "\x1b[18~",
        "f8" => "\x1b[19~",
        "f9" => "\x1b[20~",
        "f10" => "\x1b[21~",
        "f11" => "\x1b[23~",
        "f12" => "\x1b[24~",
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
pub const KEY_NAMES: [&str; 44] = [
    "esc",
    "tab",
    "shift-tab",
    "enter",
    "ctrl-c",
    "backspace",
    "delete",
    "home",
    "end",
    "page-up",
    "page-down",
    "ctrl-a",
    "ctrl-e",
    "ctrl-u",
    "ctrl-k",
    "ctrl-w",
    "ctrl-d",
    "ctrl-l",
    "ctrl-r",
    "ctrl-z",
    "ctrl-b",
    "ctrl-f",
    "shift-enter",
    "alt-enter",
    "f1",
    "f2",
    "f3",
    "f4",
    "f5",
    "f6",
    "f7",
    "f8",
    "f9",
    "f10",
    "f11",
    "f12",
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
    fn surrounding_whitespace_is_preserved() {
        // 缩进和尾部空格是代码的一部分。
        assert_eq!(clean("  hi  ").as_deref(), Ok("  hi  "));
        assert_eq!(clean("\thi\t").as_deref(), Ok("\thi\t"));
    }

    #[test]
    fn blank_is_refused() {
        assert_eq!(clean(""), Err(TextError::Empty));
        assert_eq!(clean("   "), Err(TextError::Empty));
    }

    /// Esc、Ctrl-C 和 C1 控制字符仍不可混在正文中。
    #[test]
    fn control_characters_are_refused() {
        for raw in ["run\x1b[A", "\x03", "\x1b", "a\u{85}b"] {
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
        assert_eq!(text_keystrokes("hi", InputAction::Submit), "hi\r");
        // 不能是 `\r\n`：PTY 输入侧只认 CR，多一个 LF 会多提交一次空行。
        assert!(!text_keystrokes("hi", InputAction::Submit).ends_with("\r\n"));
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
            "f13",
            "ctrl+home",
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
        assert_eq!(KEY_NAMES.len(), 44);
    }

    #[test]
    fn insert_keeps_spaces_and_never_submits() {
        assert_eq!(clean_text(" "), Ok(" ".into()));
        assert_eq!(clean_text(""), Err(TextError::Empty));
        assert_eq!(text_keystrokes("hello", InputAction::Insert), "hello");
    }

    #[test]
    fn multiline_is_normalized_preserved_and_bracketed() {
        let text = clean("  a\r\n\tb\r").unwrap();
        assert_eq!(text, "  a\n\tb\n");
        assert!(needs_bracketed_paste(&text));
        assert_eq!(
            text_keystrokes(&text, InputAction::Insert),
            "\x1b[200~  a\r\tb\r\x1b[201~"
        );
        assert_eq!(
            text_keystrokes(&text, InputAction::Submit),
            "\x1b[200~  a\r\tb\r\x1b[201~\r"
        );
    }
}
