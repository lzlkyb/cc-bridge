//! 流式碎片合批：把「一个 token 一次跨进程 emit」压成「一段文本一次 emit」。
//!
//! ## 为什么需要
//!
//! `channel.rs` 开了 `--include-partial-messages`，CLI 的每个
//! `content_block_delta` 都会变成一条 `CcEvent::Text/Thinking { streaming: true }`。
//! 改之前 `TauriSink::emit` 对每条都做 `ring.push` + `app.emit` —— macOS 上
//! `app.emit` 落到 `WKWebView.evaluateJavaScript`（WebContent 进程），一段长回答
//! 就是几百次跨进程调用；ring 里同时堆几百条，切页回来的 `cc_snapshot` 序列化成
//! MB 级 IPC（主线程 `WKURLSchemeHandler` 整块 copy），还容易把 4096 的容量顶满。
//!
//! ## 为什么合并是安全的
//!
//! 前端 `upsertText/upsertThinking` 对 `streaming: true` 的处理就是
//! `cur.text + text`（纯字符串累加）。所以**同一个 blockId 的连续流式碎片**
//! 拼成一条、仍标 `streaming: true`，逐条重放与合并后重放得到的正文逐字节相同。
//! `streaming: false` 的完整覆盖事件不能合并（它要替换掉前面累加的内容），
//! 因此任何非流式事件都当成边界：先冲刷攒着的碎片，再发自己。
//!
//! 边界事件一定存在：`proto.rs` 收到完整的 `assistant` 消息时会发一条
//! `streaming: false` 的 Text/Thinking；`TurnEnd` / `Exit` / 工具事件也都是边界。
//! 所以攒着的碎片不会永久停在缓冲区里（另有 `flush_pending` 在快照/落盘前兜底）。
//!
//! ## 为什么不用定时器
//!
//! 按「条数 / 字节数」同步冲刷，不按时间：没有后台线程、没有 delayed flush，
//! `push + emit` 的临界区时序与改造前完全一致，seq 仍逐条连续分配。
//! 打字机粒度从 1 个 token 变成最多 [`MAX_FRAGMENTS`] 个 / [`MAX_BYTES`] 字节，
//! 而前端 `useCcEventStream` 本来就有 60ms 合批，观感不变。

use std::sync::Mutex;

use super::proto::CcEvent;

/// 攒够这么多条碎片就发。8 条 ≈ 屏幕上一次跳出一小段，仍能看出在流式输出。
const MAX_FRAGMENTS: usize = 8;
/// 攒够这么多字节也发：中文短碎片很多时不让一段文本拖太长才出现。
const MAX_BYTES: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Text,
    Thinking,
}

/// 正在攒的一段流式碎片。
#[derive(Debug)]
struct Pending {
    kind: Kind,
    block_id: String,
    text: String,
    fragments: usize,
}

impl Pending {
    /// `None` = 边界事件（不能合并，必须立刻发）。
    fn from_event(event: &CcEvent) -> Option<Self> {
        match event {
            CcEvent::Text {
                block_id,
                text,
                streaming: true,
            } => Some(Self {
                kind: Kind::Text,
                block_id: block_id.clone(),
                text: text.clone(),
                fragments: 1,
            }),
            CcEvent::Thinking {
                block_id,
                text,
                streaming: true,
            } => Some(Self {
                kind: Kind::Thinking,
                block_id: block_id.clone(),
                text: text.clone(),
                fragments: 1,
            }),
            _ => None,
        }
    }

    /// 只有同类、同一个 block 才能拼。跨 block / 跨 Text↔Thinking 必须先冲刷。
    fn can_merge(&self, other: &Self) -> bool {
        self.kind == other.kind && self.block_id == other.block_id
    }

    fn merge(&mut self, other: Self) {
        self.text.push_str(&other.text);
        self.fragments += other.fragments;
    }

    fn ready(&self) -> bool {
        self.fragments >= MAX_FRAGMENTS || self.text.len() >= MAX_BYTES
    }

    fn into_event(self) -> CcEvent {
        match self.kind {
            Kind::Text => CcEvent::Text {
                block_id: self.block_id,
                text: self.text,
                streaming: true,
            },
            Kind::Thinking => CcEvent::Thinking {
                block_id: self.block_id,
                text: self.text,
                streaming: true,
            },
        }
    }
}

/// 线程安全的流式碎片合批器。每个 `Shared` 一份，多会话各自独立。
#[derive(Default)]
pub struct Coalescer {
    pending: Mutex<Option<Pending>>,
}

impl Coalescer {
    /// 收一条事件，返回**现在就该发布**的事件（可能 0、1 或 2 条）。
    ///
    /// 返回空表示「先攒着」：此时这条事件既不进 ring、也不 emit，直到窗口满或
    /// 遇到边界。调用方必须保证 `take_event()` 在快照 / 落盘 / 会话切换前被调用，
    /// 否则这几个字会既不在 ring 里也没发给前端 —— 见 `Shared::flush_pending`。
    pub fn accept(&self, event: CcEvent) -> Vec<CcEvent> {
        let Some(incoming) = Pending::from_event(&event) else {
            // 边界事件：先冲刷，再原样发自己（顺序不能反）。
            let mut out = Vec::with_capacity(2);
            if let Some(flushed) = self.take_event() {
                out.push(flushed);
            }
            out.push(event);
            return out;
        };

        // 锁中毒时也继续用：攒着的碎片丢掉比吞掉一段用户正文更糟。
        let mut guard = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.take() {
            Some(mut cur) if cur.can_merge(&incoming) => {
                cur.merge(incoming);
                if cur.ready() {
                    vec![cur.into_event()]
                } else {
                    *guard = Some(cur);
                    Vec::new()
                }
            }
            // 换了一个 block / 换了一种类型：旧的先发，新的重新攒。
            // 新的这条本身超上限时也得当场发，不能留到「下一条事件」才出现。
            Some(cur) => {
                let mut out = vec![cur.into_event()];
                if incoming.ready() {
                    out.push(incoming.into_event());
                } else {
                    *guard = Some(incoming);
                }
                out
            }
            None => {
                // 第一条本身就可能超字节上限（CLI 偶尔一次给一整段），
                // 这时不该再攒，直接发。
                if incoming.ready() {
                    vec![incoming.into_event()]
                } else {
                    *guard = Some(incoming);
                    Vec::new()
                }
            }
        }
    }

    /// 冲刷攒着的碎片。返回 `None` 表示当前没有待发内容。
    pub fn take_event(&self) -> Option<CcEvent> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
            .map(Pending::into_event)
    }

    /// 直接丢弃（换会话时用：旧会话的碎片不能串进新会话）。
    pub fn clear(&self) {
        *self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn text(block: &str, s: &str) -> CcEvent {
        CcEvent::Text {
            block_id: block.to_string(),
            text: s.to_string(),
            streaming: true,
        }
    }

    fn thinking(block: &str, s: &str) -> CcEvent {
        CcEvent::Thinking {
            block_id: block.to_string(),
            text: s.to_string(),
            streaming: true,
        }
    }

    fn full(block: &str, s: &str) -> CcEvent {
        CcEvent::Text {
            block_id: block.to_string(),
            text: s.to_string(),
            streaming: false,
        }
    }

    /// 把一串事件还原成前端最终会显示的正文（照抄 `upsertText` 的累加 / 覆盖语义）。
    /// 合并前后必须得到同一份结果，这是整个改动的不变量。
    fn replay_text(events: &[CcEvent]) -> HashMap<String, String> {
        let mut out: HashMap<String, String> = HashMap::new();
        for e in events {
            if let CcEvent::Text {
                block_id,
                text,
                streaming,
            } = e
            {
                let entry = out.entry(block_id.clone()).or_default();
                if *streaming {
                    entry.push_str(text);
                } else {
                    *entry = text.clone();
                }
            }
        }
        out
    }

    fn merged_text(e: &CcEvent) -> String {
        match e {
            CcEvent::Text { text, .. } => text.clone(),
            other => panic!("不是 Text：{other:?}"),
        }
    }

    #[test]
    fn same_block_fragments_merge_into_one_event() {
        let c = Coalescer::default();
        let mut out = Vec::new();
        for chunk in ["你", "好", "世", "界"] {
            out.extend(c.accept(text("m:0", chunk)));
        }
        assert!(out.is_empty(), "还没到阈值不该发：{out:?}");
        let flushed = c.take_event().expect("冲刷应产出一条");
        assert_eq!(merged_text(&flushed), "你好世界");
        assert!(
            matches!(
                flushed,
                CcEvent::Text {
                    streaming: true,
                    ..
                }
            ),
            "合并后仍是累加语义"
        );
        assert!(c.take_event().is_none(), "冲刷一次后应清空");
    }

    #[test]
    fn fragment_limit_flushes_even_without_boundary() {
        let c = Coalescer::default();
        let mut out = Vec::new();
        for i in 0..MAX_FRAGMENTS {
            out.extend(c.accept(text("m:0", "x")));
            if i + 1 < MAX_FRAGMENTS {
                assert!(out.is_empty(), "第 {} 条还不该发", i + 1);
            }
        }
        assert_eq!(out.len(), 1, "攒够阈值应发一条");
        assert_eq!(merged_text(&out[0]), "x".repeat(MAX_FRAGMENTS));
        assert!(c.take_event().is_none());
    }

    #[test]
    fn byte_limit_flushes_early() {
        let c = Coalescer::default();
        let out = c.accept(text("m:0", &"x".repeat(MAX_BYTES + 1)));
        assert_eq!(out.len(), 1, "单条就超字节上限应立刻发");
        assert_eq!(merged_text(&out[0]).len(), MAX_BYTES + 1);
        assert!(c.take_event().is_none(), "不能把超长碎片留在 pending 里");
    }

    /// 换 block 时新来的那条本身就超上限：旧的和新的都要当场发，顺序不能反。
    #[test]
    fn oversized_event_after_block_switch_flushes_both_in_order() {
        let c = Coalescer::default();
        assert!(c.accept(text("m:0", "旧的半句")).is_empty());
        let out = c.accept(text("m:1", &"y".repeat(MAX_BYTES + 1)));
        assert_eq!(out.len(), 2, "{out:?}");
        match &out[0] {
            CcEvent::Text { block_id, text, .. } => {
                assert_eq!(block_id, "m:0");
                assert_eq!(text, "旧的半句");
            }
            other => panic!("不是 Text：{other:?}"),
        }
        match &out[1] {
            CcEvent::Text { block_id, text, .. } => {
                assert_eq!(block_id, "m:1");
                assert_eq!(text.len(), MAX_BYTES + 1);
            }
            other => panic!("不是 Text：{other:?}"),
        }
        assert!(c.take_event().is_none());
    }

    #[test]
    fn different_block_flushes_previous_and_keeps_new() {
        let c = Coalescer::default();
        assert!(c.accept(text("m:0", "A")).is_empty());
        let out = c.accept(text("m:1", "B"));
        assert_eq!(out.len(), 1);
        assert_eq!(merged_text(&out[0]), "A");
        match &out[0] {
            CcEvent::Text { block_id, .. } => assert_eq!(block_id, "m:0"),
            other => panic!("不是 Text：{other:?}"),
        }
        let rest = c.take_event().expect("新 block 应还在攒");
        match &rest {
            CcEvent::Text { block_id, text, .. } => {
                assert_eq!(block_id, "m:1");
                assert_eq!(text, "B");
            }
            other => panic!("不是 Text：{other:?}"),
        }
    }

    #[test]
    fn text_and_thinking_never_merge() {
        let c = Coalescer::default();
        assert!(c.accept(text("m:0", "正文")).is_empty());
        let out = c.accept(thinking("m:0", "思考"));
        assert_eq!(out.len(), 1, "Text 应先冲刷");
        assert!(matches!(out[0], CcEvent::Text { .. }));
        let rest = c.take_event().expect("Thinking 应单独攒着");
        assert!(matches!(rest, CcEvent::Thinking { .. }), "{rest:?}");
    }

    #[test]
    fn non_streaming_full_text_is_a_boundary_and_stays_non_streaming() {
        let c = Coalescer::default();
        assert!(c.accept(text("m:0", "你")).is_empty());
        assert!(c.accept(text("m:0", "好")).is_empty());
        let out = c.accept(full("m:0", "你好世界"));
        assert_eq!(out.len(), 2, "先冲刷碎片，再发覆盖事件");
        assert_eq!(merged_text(&out[0]), "你好");
        assert!(matches!(
            out[1],
            CcEvent::Text {
                streaming: false,
                ..
            }
        ));
        assert_eq!(merged_text(&out[1]), "你好世界");
        assert!(c.take_event().is_none());
    }

    #[test]
    fn non_text_events_are_boundaries() {
        let c = Coalescer::default();
        assert!(c.accept(text("m:0", "半句")).is_empty());
        let out = c.accept(CcEvent::Exit { code: None });
        assert_eq!(out.len(), 2);
        assert_eq!(merged_text(&out[0]), "半句");
        assert!(matches!(out[1], CcEvent::Exit { .. }));
    }

    #[test]
    fn clear_drops_fragment_from_previous_session() {
        let c = Coalescer::default();
        assert!(c.accept(text("m:0", "上一会话的半句")).is_empty());
        c.clear();
        assert!(c.take_event().is_none(), "换会话后不能把旧碎片串进来");
    }

    /// 🔴 核心不变量：任意一串事件，合并后重放出的正文与逐条重放完全一致。
    /// 构造里故意掺进换 block、Thinking、完整覆盖、工具/轮末等边界事件。
    #[test]
    fn coalesced_replay_is_byte_identical_to_verbatim_replay() {
        let mut original: Vec<CcEvent> = Vec::new();
        for i in 0..37 {
            original.push(text("m:0", &format!("a{i}")));
        }
        original.push(thinking("m:1", "想一想"));
        for i in 0..19 {
            original.push(thinking("m:1", &format!("b{i}")));
        }
        original.push(full("m:0", "完整正文"));
        for i in 0..23 {
            original.push(text("m:2", &format!("c{i}")));
        }
        original.push(CcEvent::Exit { code: None });
        original.push(text("m:3", "尾巴"));
        original.push(full("m:2", "第二段完整正文"));

        let c = Coalescer::default();
        let mut coalesced: Vec<CcEvent> = Vec::new();
        for e in &original {
            coalesced.extend(c.accept(e.clone()));
        }
        if let Some(rest) = c.take_event() {
            coalesced.push(rest);
        }

        assert_eq!(
            replay_text(&coalesced),
            replay_text(&original),
            "合并后正文必须与逐条重放相同"
        );
        assert!(
            coalesced.len() < original.len() / 2,
            "压缩率应显著：{} → {}",
            original.len(),
            coalesced.len()
        );
        // 顺序不变量：非流式覆盖事件必须排在它前面那些碎片之后。
        let pos = coalesced
            .iter()
            .position(|e| {
                matches!(
                    e,
                    CcEvent::Text {
                        streaming: false,
                        ..
                    }
                )
            })
            .expect("覆盖事件不能丢");
        assert!(pos > 0, "覆盖事件前面必须有被冲刷的碎片");
    }

    /// 🔴 组合管线：合批器后面就是 `EventRing`。验证 seq 仍逐条连续、
    /// `take_event`（等价于 `Shared::flush_pending` 的冲刷）之后快照正文完整。
    /// 漏掉冲刷时这个用例会直接看到缺尾巴的正文。
    #[test]
    fn ring_pipeline_stays_contiguous_and_complete() {
        use super::super::ring::EventRing;

        let mut original: Vec<CcEvent> = Vec::new();
        for i in 0..23 {
            original.push(text("m:0", &format!("字{i}")));
        }
        original.push(full("m:0", "第一段全文"));
        for i in 0..11 {
            original.push(text("m:1", &format!("尾{i}")));
        }

        let c = Coalescer::default();
        let ring = EventRing::new(4096);
        let mut seqs = Vec::new();
        for e in &original {
            for out in c.accept(e.clone()) {
                seqs.push(ring.push(out).expect("ring.push 应返回 seq"));
            }
        }
        // 模拟快照/落盘前的冲刷：没有这一步，最后 3 个字既不在 ring 也没 emit。
        if let Some(rest) = c.take_event() {
            seqs.push(ring.push(rest).expect("ring.push 应返回 seq"));
        }

        assert_eq!(
            seqs,
            (0..seqs.len() as u64).collect::<Vec<_>>(),
            "seq 必须逐条连续，前端靠跳号发现丢事件"
        );
        let snap = ring.snapshot();
        assert_eq!(snap.next_seq, seqs.len() as u64);
        assert_eq!(snap.dropped, 0);
        assert_eq!(replay_text(&snap.events), replay_text(&original));
        assert!(
            snap.events.len() < original.len(),
            "快照条数应被压下来：{} → {}",
            original.len(),
            snap.events.len()
        );
    }

    /// 🔴 顺序不变量：合并不能把后面的事件搬到边界事件之前。
    #[test]
    fn boundary_order_is_preserved() {
        let c = Coalescer::default();
        let mut out: Vec<CcEvent> = Vec::new();
        out.extend(c.accept(text("m:0", "1")));
        out.extend(c.accept(text("m:0", "2")));
        out.extend(c.accept(full("m:0", "全文")));
        out.extend(c.accept(text("m:1", "3")));
        if let Some(rest) = c.take_event() {
            out.push(rest);
        }
        let kinds: Vec<&str> = out
            .iter()
            .map(|e| match e {
                CcEvent::Text {
                    streaming: true, ..
                } => "delta",
                CcEvent::Text {
                    streaming: false, ..
                } => "full",
                _ => "other",
            })
            .collect();
        assert_eq!(kinds, vec!["delta", "full", "delta"], "{out:?}");
    }

    /// 去掉 `//` / `///` 行：注释里提到调用不算「真的接上了」。
    fn code_only(src: &str) -> String {
        src.lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// 🔴 接线守卫：攒着的碎片**暂时不在 ring 里**，所以两处发布出口、
    /// 三处冲刷/清理点一个都不能漏。漏掉的后果是「切页回来缺半句话」
    /// 或「聊到一半关 app 存下一份缺尾会话」，本机不报错，只有用户能发现。
    #[test]
    fn manager_wires_every_exit_to_the_coalescer() {
        let src = code_only(include_str!("manager.rs"));
        let checks: &[(&str, &str)] = &[
            ("Shared::publish 过合批器", "self.coalescer.accept(event)"),
            ("攒着时不走 ring/emit", "if events.is_empty()"),
            ("共享出口 push 进 ring", "self.ring.push(event.clone())"),
            (
                "读线程出口",
                "self.shared.publish(&self.app, event.clone())",
            ),
            ("命令线程出口", "shared.publish(app, event)"),
            ("换会话丢弃旧碎片", "self.shared.clear_coalesced()"),
            ("冲刷也要 emit", "self.publish_one(app, event)"),
        ];
        for (label, needle) in checks {
            assert!(src.contains(needle), "接线缺失：{label}（找不到 {needle}）");
        }
        // 🔴 两处冲刷必须按**调用点计数**：`shared.flush_pending();` 是
        // `self.shared.flush_pending();` 的子串，只用 contains 的话删掉落盘那处
        // 仍会被快照那处顶成「包含」⇒ 假绿（11-24 按行 grep 同类坑）。
        assert_eq!(
            src.matches("shared.flush_pending();").count(),
            2,
            "落盘与快照各要冲刷一次（少一处会让切页 / 关 app 缺半句话）"
        );
        assert!(
            !src.contains("fn publish(app: &AppHandle, shared: &Arc<Shared>"),
            "旧的「一条一发」自由函数不能复活"
        );
    }
}
