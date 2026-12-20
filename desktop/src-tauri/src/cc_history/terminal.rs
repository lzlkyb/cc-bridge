//! 只读、有界地解析 Claude Code CLI 转录，供手机入口查看会话记录。
use serde::Serialize;
use serde_json::Value;

use super::parse::Parser;
use crate::cc_session::proto::CcEvent;

pub(crate) const PREFIX_BYTES: u64 = 64 * 1024;
const MAX_LINE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct HistoryFile {
    pub session_id: String,
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryTurn {
    pub id: String,
    pub prompt: String,
    pub reply: String,
    pub at: Option<String>,
    pub images: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryRead {
    pub session_id: String,
    pub path: String,
    pub cwd: Option<String>,
    pub turns: Vec<HistoryTurn>,
    pub truncated: bool,
}

pub(crate) fn session_id(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".jsonl")?;
    uuid::Uuid::parse_str(stem).ok()?;
    // Only the canonical filename shape belongs to CLI session history.
    (stem.len() == 36).then(|| stem.to_owned())
}

#[derive(Default)]
struct Replies(Vec<(String, String, String)>);

impl Replies {
    fn append(&mut self, raw: &Value, events: Vec<CcEvent>, offset: u64) {
        let message = raw
            .pointer("/message/id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("line:{offset}"));
        let api_index = raw.get("apiBlockIndex").and_then(Value::as_u64);
        let blocks = raw.pointer("/message/content").and_then(Value::as_array);
        let snapshot = api_index.is_none() && blocks.is_some_and(|items| items.len() > 1);
        // A full content-array snapshot replaces earlier blocks of that message.
        // Single-block records without an index remain separate: real CLI files
        // split one message.id across several such rows, including repeated text.
        let insert_at = if snapshot {
            let first = self
                .0
                .iter()
                .position(|(id, _, _)| id == &message)
                .unwrap_or(self.0.len());
            self.0.retain(|(id, _, _)| id != &message);
            Some(first.min(self.0.len()))
        } else {
            None
        };
        let mut additions = Vec::new();
        for event in events {
            let CcEvent::Text { block_id, text, .. } = event else {
                continue;
            };
            let local_index = block_id
                .rsplit(':')
                .next()
                .and_then(|index| index.parse::<u64>().ok())
                .unwrap_or(0);
            let key = if let Some(index) = api_index {
                format!("index:{}", index + local_index)
            } else if snapshot {
                format!("index:{local_index}")
            } else if let Some(uuid) = raw.get("uuid").and_then(Value::as_str) {
                format!("uuid:{uuid}:{local_index}")
            } else {
                format!("line:{offset}:{local_index}")
            };
            if let Some((_, _, old)) = self
                .0
                .iter_mut()
                .find(|(id, block, _)| id == &message && block == &key)
            {
                *old = text;
            } else {
                additions.push((message.clone(), key, text));
            }
        }
        if let Some(at) = insert_at {
            self.0.splice(at..at, additions);
        } else {
            self.0.extend(additions);
        }
    }

    fn finish(&mut self, turn: Option<&mut HistoryTurn>) {
        if let Some(turn) = turn {
            turn.reply = std::mem::take(&mut self.0)
                .into_iter()
                .map(|(_, _, text)| text)
                .collect::<Vec<_>>()
                .join("\n\n");
        }
    }
}

fn parse_at(
    file: &HistoryFile,
    bytes: &[u8],
    mut offset: u64,
    mut cwd: Option<String>,
    truncated: bool,
) -> HistoryRead {
    let mut turns: Vec<HistoryTurn> = Vec::new();
    let mut replies = Replies::default();
    for raw_line in bytes.split_inclusive(|byte| *byte == b'\n') {
        let line_offset = offset;
        offset += raw_line.len() as u64;
        if raw_line.len() > MAX_LINE_BYTES {
            continue;
        }
        let line = String::from_utf8_lossy(raw_line);
        let Ok(raw) = serde_json::from_str::<Value>(line.trim().trim_start_matches('\u{feff}'))
        else {
            continue;
        };
        // Compaction summaries are injected context, not a fresh human prompt.
        if raw.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let (meta, events) = Parser::parse_text(&line, &file.session_id, true);
        if cwd.is_none() {
            cwd = meta.cwd;
        }
        let prompts: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                CcEvent::UserMessage { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        let is_human = raw.get("type").and_then(Value::as_str) == Some("user")
            && !["isMeta", "isSidechain", "isCompactSummary"]
                .iter()
                .any(|flag| raw.get(*flag).and_then(Value::as_bool) == Some(true));
        let images = if is_human {
            raw.pointer("/message/content")
                .and_then(Value::as_array)
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter(|b| b.get("type").and_then(Value::as_str) == Some("image"))
                        .count()
                })
                .unwrap_or(0)
        } else {
            0
        };
        // The shared parser intentionally drops image payloads. A real image-only
        // prompt still starts a turn, otherwise its reply joins the previous one.
        if !prompts.is_empty() || images > 0 {
            replies.finish(turns.last_mut());
            let source_id = raw
                .get("uuid")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("byte:{line_offset}"));
            turns.push(HistoryTurn {
                id: format!("{}:{source_id}", file.session_id),
                prompt: prompts.join("\n\n"),
                reply: String::new(),
                at: raw
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                images,
            });
        }
        if !turns.is_empty() {
            replies.append(&raw, events, line_offset);
        }
    }
    replies.finish(turns.last_mut());
    HistoryRead {
        session_id: file.session_id.clone(),
        path: file.path.clone(),
        cwd,
        turns,
        truncated,
    }
}

/// 尾部读取的起点：往前留 `limit` 字节再多退一字节，切点正好落在行边界时那一行也保得住。
pub(crate) fn tail_start_within(size: u64, limit: u64) -> u64 {
    size.saturating_sub(limit).saturating_sub(1)
}

pub(crate) fn prefix_cwd(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    Parser::parse_text(&text, "", false).0.cwd
}

pub(crate) fn parse_tail(
    file: &HistoryFile,
    bytes: &[u8],
    start: u64,
    cwd: Option<String>,
) -> HistoryRead {
    if start == 0 {
        return parse_at(file, bytes, 0, cwd, false);
    }
    let skip = bytes
        .iter()
        .position(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(bytes.len());
    parse_at(file, &bytes[skip..], start + skip as u64, cwd, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 整份转录从头解析（手机入口读尾部时走的也是这条路，只是起点不同）。
    fn parse(file: &HistoryFile, bytes: &[u8]) -> HistoryRead {
        parse_tail(file, bytes, 0, None)
    }

    fn fixture(lines: &[Value]) -> (HistoryFile, Vec<u8>) {
        let bytes = lines
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            .into_bytes();
        (
            HistoryFile {
                session_id: "021d92e5-3260-42dc-a40c-aeece70e6207".into(),
                path: "fixture.jsonl".into(),
                size: bytes.len() as u64,
                mtime_ms: 0,
            },
            bytes,
        )
    }

    #[test]
    fn transcript_keeps_human_timestamp_and_only_assistant_text() {
        let (file, bytes) = fixture(&[
            json!({"type":"user","cwd":"/项目","timestamp":"2026-12-04T01:02:03Z","message":{"content":[{"type":"text","text":"检查一下"},{"type":"text","text":"构建"},{"type":"image","source":{"data":"secret"}}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"secret"},{"type":"text","text":"开始检查"},{"type":"redacted_thinking","data":"secret"}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool1","content":"secret"}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"构建通过"}]}}),
        ]);
        let read = parse(&file, &bytes);
        assert_eq!(read.turns.len(), 1);
        assert_eq!(read.turns[0].prompt, "检查一下\n\n构建");
        assert_eq!(read.turns[0].reply, "开始检查\n\n构建通过");
        assert_eq!(read.turns[0].at.as_deref(), Some("2026-12-04T01:02:03Z"));
        assert_eq!(read.turns[0].images, 1);
        assert_eq!(read.cwd.as_deref(), Some("/项目"));
        assert_eq!(read.turns[0].id, parse(&file, &bytes).turns[0].id);
    }

    #[test]
    fn incomplete_tail_and_internal_users_are_ignored() {
        let (mut file, mut bytes) = fixture(&[
            json!({"type":"user","isMeta":true,"message":{"content":"internal"}}),
            json!({"type":"user","isSidechain":true,"message":{"content":"internal"}}),
            json!({"type":"user","isCompactSummary":true,"message":{"content":"compacted internal context"}}),
            json!({"type":"user","message":{"content":"hello"}}),
        ]);
        bytes.extend_from_slice(b"\n{\"type\":\"user\",\"message\":");
        file.size = bytes.len() as u64;
        assert_eq!(parse(&file, &bytes).turns.len(), 1);
    }

    #[test]
    fn image_only_question_starts_a_new_turn_instead_of_joining_the_previous_reply() {
        let (file, bytes) = fixture(&[
            json!({"type":"user","message":{"content":"Q1"}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"A1"}]}}),
            json!({"type":"user","uuid":"image-question","timestamp":"2026-12-04T01:02:03Z","message":{"content":[{"type":"image","source":{"type":"base64","data":"private-image"}}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"A2"}]}}),
        ]);
        let read = parse(&file, &bytes);
        assert_eq!(read.turns.len(), 2);
        assert_eq!(read.turns[0].prompt, "Q1");
        assert_eq!(read.turns[0].reply, "A1");
        assert!(read.turns[1].prompt.is_empty());
        assert_eq!(read.turns[1].images, 1);
        assert_eq!(read.turns[1].reply, "A2");
        assert_eq!(read.turns[1].at.as_deref(), Some("2026-12-04T01:02:03Z"));
        assert!(read.turns[1].id.ends_with(":image-question"));
    }

    #[test]
    fn first_image_only_question_keeps_its_reply() {
        let (file, bytes) = fixture(&[
            json!({"type":"user","cwd":"/image-project","message":{"content":[{"type":"image"},{"type":"image"}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"图片回复"}]}}),
        ]);
        let read = parse(&file, &bytes);
        assert_eq!(read.turns.len(), 1);
        assert!(read.turns[0].prompt.is_empty());
        assert_eq!(read.turns[0].images, 2);
        assert_eq!(read.turns[0].reply, "图片回复");
        assert_eq!(read.cwd.as_deref(), Some("/image-project"));
    }

    #[test]
    fn images_in_internal_messages_and_tool_receipts_do_not_start_turns() {
        let (file, bytes) = fixture(&[
            json!({"type":"user","message":{"content":"Q1"}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"A1"}]}}),
            json!({"type":"user","isMeta":true,"message":{"content":[{"type":"image"}]}}),
            json!({"type":"user","isSidechain":true,"message":{"content":[{"type":"image"}]}}),
            json!({"type":"user","isCompactSummary":true,"message":{"content":[{"type":"image"}]}}),
            json!({"type":"attachment","message":{"content":[{"type":"image"}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"image"}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool-1","content":[{"type":"image"}]}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"A1 continued"}]}}),
        ]);
        let read = parse(&file, &bytes);
        assert_eq!(read.turns.len(), 1);
        assert_eq!(read.turns[0].images, 0);
        assert_eq!(read.turns[0].reply, "A1\n\nA1 continued");
    }

    #[test]
    fn assistant_snapshots_replace_identified_blocks_without_losing_split_rows() {
        let (file, bytes) = fixture(&[
            json!({"type":"user","message":{"content":"hello"}}),
            json!({"type":"assistant","apiBlockIndex":0,"message":{"id":"indexed","content":[{"type":"text","text":"partial"}]}}),
            json!({"type":"assistant","apiBlockIndex":0,"message":{"id":"indexed","content":[{"type":"text","text":"complete"}]}}),
            json!({"type":"assistant","apiBlockIndex":1,"message":{"id":"indexed","content":[{"type":"text","text":"next"}]}}),
            json!({"type":"assistant","apiBlockIndex":1,"message":{"id":"indexed","content":[{"type":"text","text":"next"}]}}),
            json!({"type":"assistant","uuid":"row-a","message":{"id":"split","content":[{"type":"text","text":"same"}]}}),
            json!({"type":"assistant","uuid":"row-b","message":{"id":"split","content":[{"type":"text","text":"same"}]}}),
            json!({"type":"assistant","uuid":"row-b","message":{"id":"split","content":[{"type":"text","text":"same"}]}}),
            json!({"type":"assistant","message":{"id":"snapshot","content":[{"type":"text","text":"first"}]}}),
            json!({"type":"assistant","message":{"id":"snapshot","content":[{"type":"text","text":"first"},{"type":"text","text":"second"}]}}),
        ]);
        assert_eq!(
            parse(&file, &bytes).turns[0].reply,
            "complete\n\nnext\n\nsame\n\nsame\n\nfirst\n\nsecond"
        );
    }

    #[test]
    fn tail_window_skips_fragment_preserves_boundary_and_uses_absolute_ids() {
        let (mut file, bytes) = fixture(&[
            json!({"type":"user","message":{"content":"old"}}),
            json!({"type":"user","message":{"content":"最新"}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"最新回复"}]}}),
        ]);
        let full = parse(&file, &bytes);
        let boundary = bytes.iter().position(|byte| *byte == b'\n').unwrap();
        let tail = parse_tail(
            &file,
            &bytes[boundary..],
            boundary as u64,
            Some("/首部目录".into()),
        );
        assert_eq!(tail.turns.len(), 1);
        assert_eq!(tail.turns[0].id, full.turns[1].id);
        assert_eq!(tail.turns[0].reply, "最新回复");
        assert_eq!(tail.cwd.as_deref(), Some("/首部目录"));
        assert!(tail.truncated);
        file.size += 10;
        let partial = parse_tail(&file, &bytes[10..], 10, None);
        assert_eq!(partial.turns[0].prompt, "最新");
    }

    #[test]
    fn only_canonical_uuid_filenames_count_as_sessions() {
        assert!(session_id("history.jsonl").is_none());
        assert!(session_id("../../secrets.jsonl").is_none());
        assert_eq!(
            session_id("021d92e5-3260-42dc-a40c-aeece70e6207.jsonl").as_deref(),
            Some("021d92e5-3260-42dc-a40c-aeece70e6207")
        );
    }
}
