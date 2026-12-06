//! 手机「看历史」的屏幕快照缓存：桌面前端抢在 `CSI 3J` 之前存下的那几十屏。
//!
//! 与 `frame.rs` 的区别：帧缓存只留**当前一屏**（手机盯着看），这里留**最近几十屏**
//! （手机往上翻）。数据来源同一个终端，但采集时机不同：帧是定时采样，历史是
//! 「重绘要擦掉已保存行之前」抢拍（`desktop/src/lib/terminalScreenHistory.ts`）。
//!
//! 三条口径与 `frame.rs` 一致，理由也一样：
//!
//! - **不解析内容。** 行内容原样存 `serde_json::Value`，结构在 `terminalFrame.ts` 里，
//!   前端改一次不该引起 Rust 侧跟着改。
//! - **`n`（屏号）由这里递增，不信前端报的。** 手机按 `n` 分页，编号连续性由后端保证。
//! - **`n` 会不连续。** 超过 `MAX_SNAPS` 时从最旧的开始丢，所以手机不能假设 `n-1` 一定存在。
//!
//! ⚠️ 快照是终端原文，可能含密钥、内部路径。只在内存、限条数、过期即删、不落盘、不进审计。

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

/// 超过这么久没更新就当会话没了（标签关掉、桌面端重启）。与 `frame::STALE_AFTER` 同口径。
pub const STALE_AFTER: Duration = Duration::from_secs(300);
/// 最多留这么多个标签的历史。手机一次只看一个会话，留多了纯占内存。
pub const MAX_TABS: usize = 8;
/// 每个标签最多留几屏。60 屏 30 行约 0.6 MB，够回翻一段对话。
pub const MAX_SNAPS: usize = 60;

/// 前端报上来的一屏。字段与 `ScreenSnap`（TS）一一对应。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapIn {
    #[serde(default)]
    pub cols: u16,
    #[serde(default)]
    pub rows: u16,
    /// 行号 → spans。整屏，不是增量。
    #[serde(default)]
    pub lines: BTreeMap<u16, Value>,
    #[serde(default)]
    pub default_fg: String,
    #[serde(default)]
    pub default_bg: String,
}

/// 前端每 500 毫秒批量上报一次（`hooks/useMobileTerminalFrame.ts` 的 tick）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryReport {
    /// 标签 id（= 手机侧的会话 id）。
    pub id: String,
    /// 新翻过去的那几屏（按时间顺序）。
    #[serde(default)]
    pub append: Vec<SnapIn>,
    /// 最后一屏被「同一屏在长」替换后的最新内容。`None` 表示队尾没变。
    #[serde(default)]
    pub tail: Option<SnapIn>,
}

struct Snap {
    n: u64,
    cols: u16,
    rows: u16,
    lines: BTreeMap<u16, Value>,
    default_fg: String,
    default_bg: String,
}

struct Tab {
    /// 下一屏的编号。单调递增，不因淘汰而回退。
    next_n: u64,
    items: VecDeque<Snap>,
    updated: Instant,
}

/// `apply` 的返回值：给了调用方记账（日志限频）用的两件事。
#[derive(Debug, PartialEq)]
pub struct Applied {
    /// 新增了几屏。0 表示只替换了队尾或什么都没变。
    pub added: usize,
    /// 这个标签的历史是不是刚建立（第一次收到）。
    pub first: bool,
}

/// 手机来翻历史的结果。
#[derive(Debug, PartialEq)]
pub enum Page {
    /// 这个标签没有历史：没开过终端、刚清掉、或桌面端没在采集。
    NotFound,
    /// 要发给手机的一屏（或没有更旧的了，`snaps` 为空）。
    Screens { body: Value },
}

#[derive(Default)]
pub struct History {
    inner: StdMutex<HashMap<String, Tab>>,
}

impl History {
    pub fn new() -> Self {
        Self::default()
    }

    /// 收下前端的一次批量上报。
    pub fn apply(&self, report: HistoryReport) -> Applied {
        let HistoryReport { id, append, tail } = report;
        let mut guard = self.lock();
        // 顺手清掉过期的：标签都关了还留着人家屏幕原文，既没用也不该留。
        guard.retain(|_, tab| tab.updated.elapsed() < STALE_AFTER);

        let mut first = false;
        if !guard.contains_key(&id) {
            if guard.len() >= MAX_TABS {
                // 满了就丢掉最久没更新的那个，给新会话让位。
                if let Some(oldest) = guard
                    .iter()
                    .min_by_key(|(_, tab)| tab.updated)
                    .map(|(key, _)| key.clone())
                {
                    guard.remove(&oldest);
                }
            }
            guard.insert(
                id.clone(),
                Tab {
                    next_n: 0,
                    items: VecDeque::new(),
                    updated: Instant::now(),
                },
            );
            first = true;
        }
        let tab = guard.get_mut(&id).expect("刚插入过");

        let mut added = 0;
        for snap in append {
            // 尺寸为 0 的快照是无意义的一屏（终端还没 fit 好），手机拿到只会画一块空白。
            if snap.cols == 0 || snap.rows == 0 {
                continue;
            }
            tab.next_n = tab.next_n.wrapping_add(1);
            let n = tab.next_n;
            tab.items.push_back(Snap {
                n,
                cols: snap.cols,
                rows: snap.rows,
                lines: snap.lines,
                default_fg: snap.default_fg,
                default_bg: snap.default_bg,
            });
            added += 1;
            while tab.items.len() > MAX_SNAPS {
                tab.items.pop_front();
            }
        }
        if let Some(snap) = tail {
            // 替换队尾：**编号不变**。手机手里可能就是这一屏，换号会让它以为多了一屏。
            if snap.cols != 0 && snap.rows != 0 {
                if let Some(last) = tab.items.back_mut() {
                    last.cols = snap.cols;
                    last.rows = snap.rows;
                    last.lines = snap.lines;
                    last.default_fg = snap.default_fg;
                    last.default_bg = snap.default_bg;
                }
            }
        }
        tab.updated = Instant::now();
        Applied { added, first }
    }

    /// 手机往上翻：`before` 是它手里那一屏的编号（第一次不传 = 要最新一屏）。
    pub fn read(&self, id: &str, before: Option<u64>) -> Page {
        let mut guard = self.lock();
        let Some(tab) = guard.get(id) else {
            return Page::NotFound;
        };
        if tab.updated.elapsed() >= STALE_AFTER {
            guard.remove(id);
            return Page::NotFound;
        }
        let picked = match before {
            None => tab.items.back(),
            Some(before) => tab.items.iter().rev().find(|snap| snap.n < before),
        };
        let oldest = tab.items.front().map_or(0, |snap| snap.n);
        let snaps: Vec<Value> = picked
            .map(|snap| {
                vec![json!({
                    "n": snap.n,
                    "cols": snap.cols,
                    "rows": snap.rows,
                    "lines": snap.lines,
                    "defaultFg": snap.default_fg,
                    "defaultBg": snap.default_bg,
                })]
            })
            .unwrap_or_default();
        // 「还有更旧的」：这一屏之上还有比它编号小的。淘汰过之后编号不连续，
        // 所以只能跟最旧那一屏比，不能用 `n == 1` 判。
        let more = picked.is_some_and(|snap| snap.n > oldest);
        Page::Screens {
            body: json!({ "snaps": snaps, "more": more }),
        }
    }

    /// 丢掉一个标签的历史（标签关掉时叫一下，不用等它自己过期）。
    pub fn forget(&self, id: &str) {
        self.lock().remove(id);
    }

    /// 现在记着几个标签。单测与诊断用。
    pub fn count(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Tab>> {
        // 持锁期间只做内存操作，不会 panic；真被毒化了也照样能用。
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn snap(rows: u16, text: &str) -> SnapIn {
        serde_json::from_value(json!({
            "cols": 10,
            "rows": rows,
            "lines": { "0": [[0, text, -1, -1, 0]] },
            "defaultFg": "#ffffff",
            "defaultBg": "#000000",
        }))
        .expect("snap")
    }

    fn report(id: &str, texts: &[&str]) -> HistoryReport {
        HistoryReport {
            id: id.to_string(),
            append: texts.iter().map(|text| snap(3, text)).collect(),
            tail: None,
        }
    }

    fn n_of(page: Page) -> Option<u64> {
        let Page::Screens { body } = page else {
            return None;
        };
        body["snaps"].as_array()?.first()?["n"].as_u64()
    }

    #[test]
    fn first_report_is_flagged_and_gets_number_one() {
        let history = History::new();
        assert_eq!(
            history.apply(report("t1", &["a"])),
            Applied {
                added: 1,
                first: true
            }
        );
        assert_eq!(n_of(history.read("t1", None)), Some(1));
    }

    #[test]
    fn later_reports_are_not_first() {
        let history = History::new();
        history.apply(report("t1", &["a"]));
        assert!(!history.apply(report("t1", &["b"])).first);
    }

    #[test]
    fn paging_walks_backwards_and_stops_at_the_oldest() {
        let history = History::new();
        history.apply(report("t1", &["a", "b", "c"]));
        // 不传 before：最新一屏。
        let Page::Screens { body } = history.read("t1", None) else {
            panic!("应该给一屏");
        };
        assert_eq!(body["snaps"][0]["n"], 3);
        assert_eq!(body["more"], true);
        // 带 before = 3：给 2。
        assert_eq!(n_of(history.read("t1", Some(3))), Some(2));
        assert_eq!(n_of(history.read("t1", Some(2))), Some(1));
        // 到最旧：没有更旧的了，`snaps` 空、`more` false（不是 404）。
        let Page::Screens { body } = history.read("t1", Some(1)) else {
            panic!("应该回一个空页");
        };
        assert_eq!(body["snaps"].as_array().expect("snaps").len(), 0);
        assert_eq!(body["more"], false);
    }

    #[test]
    fn tail_replaces_the_last_screen_without_burning_a_number() {
        let history = History::new();
        history.apply(report("t1", &["a"]));
        let mut second = HistoryReport {
            id: "t1".to_string(),
            append: Vec::new(),
            tail: Some(snap(3, "a2")),
        };
        assert_eq!(
            history.apply(second.clone()),
            Applied {
                added: 0,
                first: false
            }
        );
        // 编号还是 1，内容换了。
        let Page::Screens { body } = history.read("t1", None) else {
            panic!("应该给一屏");
        };
        assert_eq!(body["snaps"][0]["n"], 1);
        assert_eq!(body["snaps"][0]["lines"]["0"][0][1], "a2");
        // 再报一次同样的 tail：还是 1 号。
        second.tail = Some(snap(3, "a3"));
        history.apply(second);
        assert_eq!(n_of(history.read("t1", None)), Some(1));
    }

    #[test]
    fn tail_on_an_empty_tab_is_ignored() {
        // 没有屏可以替换时不能凭空造出一屏：那样队尾会缺编号，手机翻页会跳到空。
        let history = History::new();
        history.apply(HistoryReport {
            id: "t1".to_string(),
            append: Vec::new(),
            tail: Some(snap(3, "orphan")),
        });
        // 标签建了（记了时间），但一屏都没有。
        let Page::Screens { body } = history.read("t1", None) else {
            panic!("标签在，所以不是 NotFound");
        };
        assert_eq!(body["snaps"].as_array().expect("snaps").len(), 0);
    }

    #[test]
    fn size_limited_reports_are_dropped() {
        // 终端还没 fit 好的快照（cols/rows 为 0）不该占一个编号。
        let history = History::new();
        let mut report = report("t1", &["a"]);
        report.append.push(snap(0, "zero"));
        assert_eq!(history.apply(report).added, 1);
        assert_eq!(n_of(history.read("t1", None)), Some(1));
    }

    #[test]
    fn old_screens_fall_out_but_numbering_keeps_climbing() {
        let history = History::new();
        let texts: Vec<String> = (0..MAX_SNAPS + 5).map(|i| format!("s{i}")).collect();
        let refs: Vec<&str> = texts.iter().map(String::as_str).collect();
        history.apply(report("t1", &refs));
        // 只留最后 MAX_SNAPS 屏，但编号是连续的 65 号结尾。
        assert_eq!(n_of(history.read("t1", None)), Some((MAX_SNAPS + 5) as u64));
        // 最旧的是 6 号：5 号及以前已经被挤掉。
        let Page::Screens { body } = history.read("t1", Some(7)) else {
            panic!("应该给一屏");
        };
        assert_eq!(body["snaps"][0]["n"], 6, "被挤掉的屏不能再出现");
        // 「还有更旧的」必须跟**队列里最旧那一屏**比：淘汰过之后编号不连续，
        // 用 `n > 1` 判会让最旧那一屏也说「还有更旧的」，手机就会一直点下去。
        assert_eq!(
            body["more"], false,
            "6 号已经是最旧的，不该说「还有更旧的」"
        );
        let Page::Screens { body } = history.read("t1", Some(6)) else {
            panic!("应该给一屏");
        };
        assert_eq!(body["snaps"].as_array().expect("snaps").len(), 0);
        assert_eq!(body["more"], false, "最旧那一屏不该说「还有更旧的」");
    }

    #[test]
    fn unknown_tab_is_not_found() {
        assert_eq!(History::new().read("nope", None), Page::NotFound);
    }

    #[test]
    fn forget_drops_everything() {
        let history = History::new();
        history.apply(report("t1", &["a"]));
        assert_eq!(history.count(), 1);
        history.forget("t1");
        assert_eq!(history.count(), 0);
        assert_eq!(history.read("t1", None), Page::NotFound);
    }

    #[test]
    fn tab_cap_evicts_the_least_recently_updated() {
        let history = History::new();
        for i in 0..MAX_TABS {
            history.apply(report(&format!("t{i}"), &["a"]));
        }
        // 再碰一下 t0，让它变成最新的，然后挤进来一个新标签。
        history.apply(report("t0", &["b"]));
        history.apply(report("new", &["a"]));
        assert_eq!(history.count(), MAX_TABS);
        // t1 最久没动，应该被挤掉。
        assert_eq!(history.read("t1", None), Page::NotFound);
        assert_ne!(history.read("t0", None), Page::NotFound);
    }
}
