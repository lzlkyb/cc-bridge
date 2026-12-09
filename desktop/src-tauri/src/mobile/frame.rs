//! 手机端「屏幕镜像」的帧缓存：桌面前端每 500ms 把变了的那几行推上来，手机按需拉。
//!
//! 方案见 `docs/手机端共享服务账号环境最优形态-2026-12-06.md` §三（乙 屏幕镜像）。
//!
//! 三条要点：
//!
//! - **这里不解析帧的内容。** 行内容（spans）原样存 `serde_json::Value`：结构在
//!   `desktop/src/lib/terminalFrame.ts` 里，前端改一次不该引起 Rust 两侧改三处。
//!   这个模块只认四样东西：`cols/rows`、`changed`、`lines` 的行号、`seq`。
//! - **`seq` 由这里递增，不信前端报上来的。** 前端重启、热更新、写错都不会让手机端
//!   的 `since` 对不上号；退一步讲，对不上只会多给一次整屏，不会给出错行。
//! - **同步的是「当前屏」而不是补历史帧**（mosh 的 SSP 同一思路）：手机落后超过一帧
//!   就给它整屏，不去追中间那些帧。手机只需要最新一屏，补帧只是把带宽花在没人看的内容上。
//!
//! ⚠️ 帧里可能有密钥、内部路径这类敏感内容。所以：只在内存、只留最新一份、会话断开
//! 或超时即删、不落盘、不进审计日志。

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use super::mouse::MouseTarget;

/// 超过这么久没更新就当会话没了（标签关掉、桌面端重启）。手机再拉会得到「会话已不在」。
pub const STALE_AFTER: Duration = Duration::from_secs(300);
/// 最多留这么多个会话的帧。正常用不到这么多标签，只是给意外情况一个上限。
const MAX_FRAMES: usize = 32;

/// 前端报上来的一帧：`{ id, update: FrameUpdate }`（`hooks/useMobileTerminalFrame.ts`）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameReport {
    /// 标签 id（= 手机侧的会话 id），不是 SSH 的 sessionId。
    pub id: String,
    #[serde(default)]
    pub ssh_session_id: Option<String>,
    pub update: FrameUpdateIn,
}

/// 前端 `FrameUpdate` 里这里用得上的部分。`seq` 故意不收——见模块头。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameUpdateIn {
    #[serde(default)]
    pub full: bool,
    #[serde(default)]
    pub cols: u16,
    #[serde(default)]
    pub rows: u16,
    /// 这一帧变了的行号。`full` 时是全部行。
    #[serde(default)]
    pub changed: Vec<u16>,
    /// 行号 → spans。只含 `changed` 里的行。
    #[serde(default)]
    pub lines: BTreeMap<u16, Value>,
    #[serde(default)]
    pub default_fg: String,
    #[serde(default)]
    pub default_bg: String,
    #[serde(default)]
    pub cursor: Value,
    /// 每次实际报帧都携带当前能力；缺失或 null 必须关闭点按，不能沿用旧能力。
    #[serde(default)]
    pub mouse: Value,
    #[serde(default)]
    pub grid: BTreeMap<u16, Value>,
    #[serde(default)]
    pub row_tokens: BTreeMap<u16, Value>,
}

struct Screen {
    epoch: String,
    /// 已经积累到第几帧。每次上报 +1。
    seq: u64,
    cols: u16,
    rows: u16,
    /// 整屏内容：行号 → spans。空行是空数组（`[]`），必须与「没有这一行」区分开。
    lines: BTreeMap<u16, Value>,
    /// 最新这一帧变了的行。
    changed: Vec<u16>,
    /// 最新这一帧本身就是整屏（首帧、尺寸变化）。此时不能拿它当增量发。
    whole: bool,
    default_fg: String,
    default_bg: String,
    cursor: Value,
    mouse: Value,
    grid: BTreeMap<u16, Value>,
    row_tokens: BTreeMap<u16, Value>,
    updated: Instant,
}

/// 手机来拉的结果。
#[derive(Debug, PartialEq)]
pub enum ReadResult {
    /// 这个标签没有帧：没开终端、已经关掉、或桌面端没在上报。
    NotFound,
    /// 和手机手里那份一样，一个字节都不用发。
    Unchanged { seq: u64 },
    /// 要发的东西：已经按「整屏 / 增量」算好的响应体。
    Frame { seq: u64, body: Value },
}

#[derive(Default)]
pub struct Frames {
    inner: StdMutex<HashMap<String, Screen>>,
}

impl Frames {
    pub fn new() -> Self {
        Self::default()
    }

    /// 收下前端的一帧。`full` 或尺寸变化时整屏替换，否则按行合并。
    ///
    /// 返回 `true` 表示这是**这个标签的第一帧**（之前没有它的缓存）。调用方据此打一条日志：
    /// 每个标签只在第一次出现时记一笔，不会每 500 毫秒刷屏。
    pub fn apply(&self, report: FrameReport) -> bool {
        self.apply_checked(report).unwrap_or(false)
    }

    /// 没有整屏基线时拒绝局部增量，让生产者重新采整屏，不能把缺行的屏冒充完整屏。
    pub fn apply_checked(&self, report: FrameReport) -> Option<bool> {
        let FrameReport { id, update, .. } = report;
        let mouse = if update.mouse.is_null() {
            json!({"supported": false})
        } else {
            update.mouse
        };
        let mut guard = self.lock();
        // 顺手清掉过期的：标签都关了还留着人家屏幕内容，既没用也不该留。
        guard.retain(|_, screen| screen.updated.elapsed() < STALE_AFTER);
        let replaces = guard.get(&id).is_none_or(|screen| {
            update.full
                || (update.cols != 0
                    && update.rows != 0
                    && (screen.cols != update.cols || screen.rows != update.rows))
        });
        if replaces
            && (update.cols == 0
                || update.rows == 0
                || (0..update.rows).any(|y| !update.lines.contains_key(&y)))
        {
            return None;
        }
        if guard.len() >= MAX_FRAMES && !guard.contains_key(&id) {
            // 满了就丢掉最久没更新的那个，给新会话让位。
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, screen)| screen.updated)
                .map(|(key, _)| key.clone())
            {
                guard.remove(&oldest);
            }
        }

        match guard.get_mut(&id) {
            Some(screen) => {
                let resized = update.cols != 0
                    && update.rows != 0
                    && (screen.cols != update.cols || screen.rows != update.rows);
                let whole = update.full || resized;
                if whole {
                    // 整屏替换：不能只合并 `changed` 里的行——尺寸变小后旧行会留在屏上。
                    screen.lines.clear();
                    screen.grid.clear();
                    screen.row_tokens.clear();
                }
                for (y, spans) in update.lines {
                    screen.lines.insert(y, spans);
                }
                screen.grid.extend(update.grid);
                screen.row_tokens.extend(update.row_tokens);
                screen.mouse = mouse;
                screen.seq = screen.seq.wrapping_add(1);
                screen.cols = if update.cols == 0 {
                    screen.cols
                } else {
                    update.cols
                };
                screen.rows = if update.rows == 0 {
                    screen.rows
                } else {
                    update.rows
                };
                screen.changed = if whole {
                    (0..screen.rows).collect()
                } else {
                    update.changed
                };
                screen.whole = whole;
                if !update.default_fg.is_empty() {
                    screen.default_fg = update.default_fg;
                }
                if !update.default_bg.is_empty() {
                    screen.default_bg = update.default_bg;
                }
                if !update.cursor.is_null() {
                    screen.cursor = update.cursor;
                }
                screen.updated = Instant::now();
                Some(false)
            }
            None => {
                let rows = update.rows;
                guard.insert(
                    id,
                    Screen {
                        epoch: uuid::Uuid::new_v4().to_string(),
                        seq: 1,
                        cols: update.cols,
                        rows,
                        lines: update.lines,
                        changed: (0..rows).collect(),
                        // 第一帧一定是整屏：手机手里什么都没有。
                        whole: true,
                        default_fg: update.default_fg,
                        default_bg: update.default_bg,
                        cursor: update.cursor,
                        mouse,
                        grid: update.grid,
                        row_tokens: update.row_tokens,
                        updated: Instant::now(),
                    },
                );
                Some(true)
            }
        }
    }

    /// 手机来拉：`since` 是它手里那一帧的 `seq`（第一次拉传 `None`）。
    ///
    /// - 相等 → 没变化，零字节；
    /// - 只落后一帧且那一帧是增量 → 发增量；
    /// - 其余（落后更多、尺寸变过、第一次）→ 发整屏。
    pub fn read(&self, id: &str, since: Option<u64>) -> ReadResult {
        self.read_with_epoch(id, since, None)
    }

    pub fn read_with_epoch(&self, id: &str, since: Option<u64>, epoch: Option<&str>) -> ReadResult {
        let mut guard = self.lock();
        let Some(screen) = guard.get(id) else {
            return ReadResult::NotFound;
        };
        if screen.updated.elapsed() >= STALE_AFTER {
            guard.remove(id);
            return ReadResult::NotFound;
        }
        let same_epoch = epoch.is_none_or(|epoch| epoch == screen.epoch);
        if same_epoch && since == Some(screen.seq) {
            return ReadResult::Unchanged { seq: screen.seq };
        }
        let delta =
            same_epoch && since.is_some_and(|s| s.wrapping_add(1) == screen.seq) && !screen.whole;
        // 行数最多几十，线性查找比排序再二分简单，也不用依赖前端给的顺序。
        let lines: BTreeMap<u16, Value> = screen
            .lines
            .iter()
            .filter(|(y, _)| !delta || screen.changed.contains(y))
            .map(|(y, spans)| (*y, spans.clone()))
            .collect();
        let selected_rows = |map: &BTreeMap<u16, Value>| -> BTreeMap<u16, Value> {
            map.iter()
                .filter(|(y, _)| !delta || screen.changed.contains(y))
                .map(|(y, value)| (*y, value.clone()))
                .collect()
        };
        ReadResult::Frame {
            seq: screen.seq,
            body: json!({
                "seq": screen.seq,
                "epoch": screen.epoch,
                "full": !delta,
                "cols": screen.cols,
                "rows": screen.rows,
                "changed": if delta { Value::from(screen.changed.clone()) } else { (0..screen.rows).collect() },
                "lines": lines,
                "defaultFg": screen.default_fg,
                "defaultBg": screen.default_bg,
                "cursor": screen.cursor,
                "mouse": screen.mouse,
                "grid": selected_rows(&screen.grid),
                "rowTokens": selected_rows(&screen.row_tokens),
            }),
        }
    }

    /// 写入前以最新可信帧核对单元格身份；帧序号不作为操作重放的判据。
    pub fn validate_mouse(&self, id: &str, target: &MouseTarget) -> bool {
        if !target.is_valid() {
            return false;
        }
        let guard = self.lock();
        let Some(screen) = guard.get(id) else {
            return false;
        };
        let mouse = &screen.mouse;
        screen.updated.elapsed() < STALE_AFTER
            && screen.cols == target.cols
            && screen.rows == target.rows
            && mouse["supported"] == true
            && mouse["encoding"] == "sgr"
            && mouse["tracking"]
                .as_str()
                .is_some_and(|mode| matches!(mode, "vt200" | "drag" | "any"))
            && mouse["revision"].as_u64() == Some(u64::from(target.revision))
            && mouse["viewport"].as_u64() == Some(u64::from(target.viewport))
            && mouse["buffer"].as_str() == Some(target.buffer.as_str())
            && screen.row_tokens.get(&target.row).and_then(Value::as_str)
                == Some(target.row_token.as_str())
    }

    /// 丢掉一个标签的帧（标签关掉时叫一下，不用等它自己过期）。
    pub fn forget(&self, id: &str) {
        self.lock().remove(id);
    }

    /// 心跳只延长尚未过期的基线；已过期的必须由整屏重新建立。
    pub fn touch(&self, id: &str) -> bool {
        let mut guard = self.lock();
        if let Some(screen) = guard.get_mut(id) {
            if screen.updated.elapsed() < STALE_AFTER {
                screen.updated = Instant::now();
                return true;
            }
        }
        guard.remove(id);
        false
    }

    pub fn clear(&self) {
        self.lock().clear();
    }

    /// 现在缓存了几个会话。单测与诊断用。
    pub fn count(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Screen>> {
        // 持锁期间只做内存操作，不会 panic；真被毒化了也照样能用。
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 造一份前端上报。`lines` 是 `{ "行号": spans }`。
    fn report(id: &str, changed: &[u16], rows: u16, lines: Value, full: bool) -> FrameReport {
        let mut parsed: FrameUpdateIn = serde_json::from_value(json!({
            "full": full,
            "cols": 10,
            "rows": rows,
            "changed": changed,
            "lines": lines,
            "defaultFg": "#ffffff",
            "defaultBg": "#000000",
            "cursor": { "x": 0, "y": 0, "visible": true },
        }))
        .expect("update");
        if full {
            for y in 0..rows {
                parsed.lines.entry(y).or_insert_with(|| json!([]));
            }
        }
        FrameReport {
            id: id.to_string(),
            ssh_session_id: None,
            update: parsed,
        }
    }

    fn mouse_report(full: bool) -> FrameReport {
        let mut report = report("t1", &[0, 1], 2, json!({"0": [], "1": []}), full);
        report.update.mouse = json!({
            "supported": true, "encoding": "sgr", "tracking": "vt200",
            "revision": 0, "viewport": 7, "buffer": "normal"
        });
        report.update.grid = serde_json::from_value(json!({"0": [1, 1], "1": [2]})).unwrap();
        report.update.row_tokens = serde_json::from_value(json!({
            "0": "0123456789abcdef", "1": "fedcba9876543210"
        }))
        .unwrap();
        report
    }

    fn mouse_target() -> MouseTarget {
        MouseTarget {
            row: 0,
            column: 1,
            cols: 10,
            rows: 2,
            viewport: 7,
            buffer: "normal".into(),
            revision: 0,
            row_token: "0123456789abcdef".into(),
        }
    }

    #[test]
    fn mouse_frame_merges_grid_and_tokens_and_clears_them_on_full_frames() {
        let frames = Frames::new();
        frames.apply(mouse_report(true));
        let mut delta = mouse_report(false);
        delta.update.changed = vec![1];
        delta.update.lines.remove(&0);
        delta.update.grid = serde_json::from_value(json!({"1": [1, 2]})).unwrap();
        delta.update.row_tokens = serde_json::from_value(json!({"1": "aaaaaaaaaaaaaaaa"})).unwrap();
        frames.apply(delta);
        let ReadResult::Frame { body, .. } = frames.read("t1", Some(1)) else {
            panic!()
        };
        assert_eq!(body["grid"], json!({"1": [1, 2]}));
        assert_eq!(body["rowTokens"], json!({"1": "aaaaaaaaaaaaaaaa"}));
        let ReadResult::Frame { body, .. } = frames.read("t1", None) else {
            panic!()
        };
        assert_eq!(body["grid"], json!({"0": [1, 1], "1": [1, 2]}));
        assert_eq!(body["rowTokens"]["0"], "0123456789abcdef");
        assert!(frames.validate_mouse("t1", &mouse_target()));

        let mut full = report("t1", &[0], 1, json!({"0": []}), true);
        full.update.mouse = json!({"supported": false});
        frames.apply(full);
        let ReadResult::Frame { body, .. } = frames.read("t1", None) else {
            panic!()
        };
        assert_eq!(body["grid"], json!({}));
        assert_eq!(body["rowTokens"], json!({}));
        assert!(!frames.validate_mouse("t1", &mouse_target()));
    }

    #[test]
    fn mouse_capability_only_frames_keep_rows_and_replace_capability() {
        let frames = Frames::new();
        frames.apply(mouse_report(true));
        let mut delta = report("t1", &[], 2, json!({}), false);
        delta.update.mouse = json!({"supported": false});
        frames.apply(delta);
        let ReadResult::Frame { seq, body } = frames.read("t1", Some(1)) else {
            panic!()
        };
        assert_eq!(seq, 2);
        assert_eq!(body["changed"], json!([]));
        assert_eq!(body["mouse"], json!({"supported": false}));
        assert!(!frames.validate_mouse("t1", &mouse_target()));
        let ReadResult::Frame { body, .. } = frames.read("t1", None) else {
            panic!()
        };
        assert_eq!(body["grid"]["0"], json!([1, 1]));
        assert_eq!(body["rowTokens"]["0"], "0123456789abcdef");
        assert_eq!(body["lines"].as_object().unwrap().len(), 2);

        let mut enabled = report("t1", &[], 2, json!({}), false);
        enabled.update.mouse = mouse_report(false).update.mouse;
        frames.apply(enabled);
        assert!(frames.validate_mouse("t1", &mouse_target()));
        // 旧桌面报送不含 mouse，与显式 null 一样禁用，不残留上一帧的能力。
        frames.apply(report("t1", &[], 2, json!({}), false));
        assert!(!frames.validate_mouse("t1", &mouse_target()));
        let ReadResult::Frame { body, .. } = frames.read("t1", None) else {
            panic!()
        };
        assert_eq!(body["mouse"], json!({"supported": false}));
    }

    #[test]
    fn mouse_validation_rejects_old_identity_and_unsupported_protocols() {
        let frames = Frames::new();
        let target = mouse_target();
        assert!(!frames.validate_mouse("t1", &target));
        frames.apply(mouse_report(true));
        assert!(frames.validate_mouse("t1", &target));
        for (field, value) in [
            ("viewport", json!(8)),
            ("revision", json!(1)),
            ("buffer", json!("alternate")),
            ("cols", json!(11)),
            ("rows", json!(3)),
            ("rowToken", json!("aaaaaaaaaaaaaaaa")),
            ("row", json!(1)),
            ("column", json!(10)),
        ] {
            let mut stale = serde_json::to_value(&target).unwrap();
            stale[field] = value;
            let stale = serde_json::from_value(stale).unwrap();
            assert!(!frames.validate_mouse("t1", &stale), "{field}");
        }
        for (field, value) in [
            ("supported", json!(false)),
            ("supported", json!("true")),
            ("encoding", json!("utf8")),
            ("encoding", json!("sgr-pixels")),
            ("tracking", json!("none")),
            ("tracking", json!("x10")),
            ("tracking", json!("unknown")),
            ("tracking", json!(null)),
            ("tracking", json!("")),
            ("viewport", json!(null)),
            ("revision", json!(4294967296u64)),
        ] {
            let mut changed = mouse_report(false);
            changed.update.mouse[field] = value;
            frames.apply(changed);
            assert!(!frames.validate_mouse("t1", &target), "{field}");
        }
        frames.apply(mouse_report(false));
        frames.lock().get_mut("t1").unwrap().updated = Instant::now() - STALE_AFTER;
        assert!(!frames.validate_mouse("t1", &target));
    }

    #[test]
    fn first_frame_is_always_full() {
        let frames = Frames::new();
        frames.apply(report(
            "t1",
            &[0, 1],
            2,
            json!({ "0": [["a"]], "1": [] }),
            false,
        ));
        let ReadResult::Frame { seq, body } = frames.read("t1", None) else {
            panic!("应该给整屏");
        };
        assert_eq!(seq, 1);
        assert_eq!(body["full"], true);
        assert_eq!(body["rows"], 2);
        // 第一帧即使前端说 `full: false`，对手机也必须是整屏：它手里什么都没有。
        assert_eq!(body["changed"], json!([0, 1]));
    }

    #[test]
    fn expired_baseline_rejects_partial_delta_and_recovers_with_new_epoch() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 2, json!({ "0": [["a"]] }), true));
        let ReadResult::Frame { body: old, .. } = frames.read("t1", None) else {
            panic!()
        };
        frames.lock().get_mut("t1").unwrap().updated = Instant::now() - STALE_AFTER;
        assert_eq!(
            frames.apply_checked(report("t1", &[1], 2, json!({"1": []}), false)),
            None
        );
        assert_eq!(frames.read("t1", None), ReadResult::NotFound);
        frames.apply(report("t1", &[0], 2, json!({"0": [["b"]]}), true));
        let ReadResult::Frame { body, .. } =
            frames.read_with_epoch("t1", Some(1), old["epoch"].as_str())
        else {
            panic!("旧代次不能返回 unchanged")
        };
        assert_ne!(body["epoch"], old["epoch"]);
        assert_eq!(body["full"], true);
        assert_eq!(body["lines"].as_object().unwrap().len(), 2);
    }

    #[test]
    fn foreign_epoch_never_receives_delta_and_live_heartbeat_keeps_baseline() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 1, json!({"0": []}), true));
        frames.apply(report("t1", &[0], 1, json!({"0": [["new"]]}), false));
        let ReadResult::Frame { body, .. } = frames.read_with_epoch("t1", Some(1), Some("old"))
        else {
            panic!()
        };
        assert_eq!(body["full"], true);
        frames.lock().get_mut("t1").unwrap().updated =
            Instant::now() - STALE_AFTER + Duration::from_secs(1);
        assert!(frames.touch("t1"));
        assert_eq!(
            frames.read_with_epoch("t1", Some(2), body["epoch"].as_str()),
            ReadResult::Unchanged { seq: 2 }
        );
    }

    #[test]
    fn one_frame_behind_gets_the_delta() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 2, json!({ "0": [["a"]] }), true));
        frames.apply(report("t1", &[1], 2, json!({ "1": [["b"]] }), false));
        let ReadResult::Frame { seq, body } = frames.read("t1", Some(1)) else {
            panic!("应该给增量");
        };
        assert_eq!(seq, 2);
        assert_eq!(body["full"], false);
        assert_eq!(body["changed"], json!([1]));
        // 只带第 1 行：整屏内容里有第 0 行，但增量不该重复发。
        let lines = body["lines"].as_object().expect("lines");
        assert_eq!(lines.len(), 1);
        assert!(lines.contains_key("1"));
    }

    #[test]
    fn same_seq_is_unchanged() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 1, json!({ "0": [["a"]] }), true));
        assert_eq!(frames.read("t1", Some(1)), ReadResult::Unchanged { seq: 1 });
    }

    #[test]
    fn falling_behind_more_than_one_frame_gives_full() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 2, json!({ "0": [["a"]] }), true));
        frames.apply(report("t1", &[1], 2, json!({ "1": [["b"]] }), false));
        frames.apply(report("t1", &[0], 2, json!({ "0": [["c"]] }), false));
        // 手机停在 1，现在是 3：中间那一帧已经没了，只能给整屏。
        let ReadResult::Frame { seq, body } = frames.read("t1", Some(1)) else {
            panic!("应该给整屏");
        };
        assert_eq!(seq, 3);
        assert_eq!(body["full"], true);
        assert_eq!(body["lines"].as_object().expect("lines").len(), 2);
    }

    #[test]
    fn a_full_frame_is_never_sent_as_delta() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 1, json!({ "0": [["a"]] }), true));
        // 第二帧是尺寸变化引起的整屏：手机只落后一帧，但拿到增量就会画错。
        let resized = report("t1", &[0], 1, json!({ "0": [["a"]] }), true);
        frames.apply(resized);
        let ReadResult::Frame { body, .. } = frames.read("t1", Some(1)) else {
            panic!("应该有东西");
        };
        assert_eq!(body["full"], true);
    }

    #[test]
    fn resizing_drops_old_lines() {
        let frames = Frames::new();
        frames.apply(report(
            "t1",
            &[0, 1, 2],
            3,
            json!({ "0": [["a"]], "1": [["b"]], "2": [["c"]] }),
            true,
        ));
        // 行数从 3 缩到 2：旧的第 2 行不能留在屏上。
        let mut shrunk = report("t1", &[0], 2, json!({ "0": [["a"]], "1": [["b"]] }), false);
        shrunk.update.cols = 8;
        frames.apply(shrunk);
        let ReadResult::Frame { body, .. } = frames.read("t1", None) else {
            panic!("应该给整屏");
        };
        assert_eq!(body["cols"], 8);
        assert_eq!(body["rows"], 2);
        let lines = body["lines"].as_object().expect("lines");
        assert_eq!(lines.len(), 2);
        assert!(!lines.contains_key("2"));
    }

    #[test]
    fn unknown_session_is_not_found() {
        let frames = Frames::new();
        assert_eq!(frames.read("nope", None), ReadResult::NotFound);
    }

    #[test]
    fn forget_drops_the_screen() {
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 1, json!({ "0": [["a"]] }), true));
        assert_eq!(frames.count(), 1);
        frames.forget("t1");
        assert_eq!(frames.count(), 0);
        assert_eq!(frames.read("t1", None), ReadResult::NotFound);
    }

    #[test]
    fn empty_line_is_kept_as_empty_array() {
        // 「这一行变空了」与「这一行没变」在手机端是两件事：前者要清掉旧内容。
        let frames = Frames::new();
        frames.apply(report(
            "t1",
            &[0, 1],
            2,
            json!({ "0": [["a"]], "1": [["b"]] }),
            true,
        ));
        frames.apply(report("t1", &[1], 2, json!({ "1": [] }), false));
        let ReadResult::Frame { body, .. } = frames.read("t1", Some(1)) else {
            panic!("应该给增量");
        };
        assert_eq!(body["lines"]["1"], json!([]));
    }

    #[test]
    fn seq_climbs_even_when_nothing_changed_on_screen() {
        // 光标移动那种帧：没有行变化，但 seq 还是要涨，否则手机会一直以为「没变化」。
        let frames = Frames::new();
        frames.apply(report("t1", &[0], 1, json!({ "0": [["a"]] }), true));
        frames.apply(report("t1", &[], 1, json!({}), false));
        let ReadResult::Frame { seq, body } = frames.read("t1", Some(1)) else {
            panic!("应该有东西");
        };
        assert_eq!(seq, 2);
        assert_eq!(body["changed"], json!([]));
    }
}
