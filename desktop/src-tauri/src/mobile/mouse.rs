//! 结构化单元格点按。控制字节只在可信执行点由这里生成，HTTP 不接受原始鼠标字节。
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MouseTarget {
    pub row: u16,
    pub column: u16,
    pub cols: u16,
    pub rows: u16,
    pub viewport: u32,
    pub buffer: String,
    pub revision: u32,
    pub row_token: String,
}

impl MouseTarget {
    pub fn is_valid(&self) -> bool {
        (1..=1000).contains(&self.cols)
            && (1..=1000).contains(&self.rows)
            && self.row < self.rows
            && self.column < self.cols
            && matches!(self.buffer.as_str(), "normal" | "alternate")
            && self.row_token.len() == 16
            && self.row_token.bytes().all(|byte| byte.is_ascii_hexdigit())
    }

    /// SGR1006 左键单击：按下和松开组成一个字符串，由唯一 writer 一次 write_all + flush。
    pub fn encode_click(&self) -> Option<String> {
        if !self.is_valid() {
            return None;
        }
        let col = self.column + 1;
        let row = self.row + 1;
        Some(format!("\x1b[<0;{col};{row}M\x1b[<0;{col};{row}m"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn target() -> MouseTarget {
        serde_json::from_value(json!({
            "row": 0, "column": 1, "cols": 80, "rows": 24,
            "viewport": 0, "buffer": "normal", "revision": 0,
            "rowToken": "0123456789aBcDeF"
        }))
        .unwrap()
    }

    #[test]
    fn mouse_click_encodes_press_and_release_with_one_based_cells() {
        let mut target = target();
        assert_eq!(
            target.encode_click().as_deref(),
            Some("\x1b[<0;2;1M\x1b[<0;2;1m")
        );
        target.row = 999;
        target.column = 999;
        target.cols = 1000;
        target.rows = 1000;
        target.viewport = u32::MAX;
        target.revision = u32::MAX;
        target.buffer = "alternate".into();
        assert_eq!(
            target.encode_click().as_deref(),
            Some("\x1b[<0;1000;1000M\x1b[<0;1000;1000m")
        );
    }

    #[test]
    fn mouse_target_rejects_bounds_and_control_injection() {
        let baseline = serde_json::to_value(target()).unwrap();
        for (field, value) in [
            ("rows", json!(0)),
            ("cols", json!(0)),
            ("rows", json!(1001)),
            ("cols", json!(1001)),
            ("row", json!(24)),
            ("column", json!(80)),
            ("row", json!(65535)),
            ("buffer", json!("normal\u{1b}[A")),
            ("buffer", json!("history")),
            ("rowToken", json!("0123456789abcdef0")),
            ("rowToken", json!("0123456789abcde")),
            ("rowToken", json!("0123456789abcdeg")),
            ("rowToken", json!("0123456789abcde\n")),
            ("rowToken", json!("１２３４５６７８")),
        ] {
            let mut value_target = baseline.clone();
            value_target[field] = value;
            let parsed: MouseTarget = serde_json::from_value(value_target).unwrap();
            assert_eq!(parsed.encode_click(), None, "{field}: {parsed:?}");
        }
    }

    #[test]
    fn mouse_target_wire_shape_is_strict_and_camel_case() {
        let baseline = serde_json::to_value(target()).unwrap();
        assert_eq!(baseline["rowToken"], "0123456789aBcDeF");
        assert!(baseline.get("row_token").is_none());
        for (field, value) in [
            ("data", json!("\u{1b}[<0;1;1M")),
            ("button", json!(0)),
            ("row", json!(-1)),
            ("column", json!(65536)),
            ("revision", json!(4294967296u64)),
            ("revision", json!(-1)),
            ("viewport", json!(1.5)),
            ("rowToken", json!(null)),
        ] {
            let mut value_target = baseline.clone();
            value_target[field] = value;
            assert!(serde_json::from_value::<MouseTarget>(value_target).is_err());
        }
        for field in baseline.as_object().unwrap().keys() {
            let mut missing = baseline.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<MouseTarget>(missing).is_err(),
                "{field}"
            );
        }
    }
}
