//! Read-only, bounded CLI transcripts for the SSH terminal history drawer.
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use super::parse::{Meta, Parser};
use crate::cc_session::proto::CcEvent;

pub const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_FILES: usize = 1024;
pub const MAX_SCAN_BYTES: u64 = 64 * 1024 * 1024;
pub const PREFIX_BYTES: u64 = 64 * 1024;
const MAX_LINE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct HistoryFile {
    pub session_id: String,
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRow {
    pub session_id: String,
    pub path: String,
    pub cwd: Option<String>,
    pub title: String,
    pub file_mtime_ms: i64,
    pub message_count: usize,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryList {
    pub rows: Vec<HistoryRow>,
    pub failed: usize,
    pub dir_found: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTurn {
    pub id: String,
    pub prompt: String,
    pub reply: String,
    pub at: Option<String>,
    pub images: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRead {
    pub session_id: String,
    pub path: String,
    pub cwd: Option<String>,
    pub turns: Vec<HistoryTurn>,
    pub truncated: bool,
}

pub fn session_id(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".jsonl")?;
    uuid::Uuid::parse_str(stem).ok()?;
    // Only the canonical filename shape belongs to CLI session history.
    (stem.len() == 36).then(|| stem.to_owned())
}

pub fn row(file: &HistoryFile, meta: Meta, count: usize) -> HistoryRow {
    let title = meta.title();
    HistoryRow {
        session_id: file.session_id.clone(),
        path: file.path.clone(),
        cwd: meta.cwd,
        title,
        file_mtime_ms: file.mtime_ms,
        message_count: count,
    }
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

pub fn parse(file: &HistoryFile, bytes: &[u8]) -> HistoryRead {
    let truncated = (bytes.len() as u64) < file.size;
    let bytes = if truncated {
        bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map(|end| &bytes[..=end])
            .unwrap_or_default()
    } else {
        bytes
    };
    parse_at(file, bytes, 0, None, truncated)
}

/// Start one byte before the tail so a cut exactly at a line boundary is kept.
pub fn tail_start(size: u64) -> u64 {
    tail_start_within(size, MAX_READ_BYTES)
}

/// [`tail_start`] with a smaller tail budget (the phone entry reads less per poll).
pub fn tail_start_within(size: u64, limit: u64) -> u64 {
    size.saturating_sub(limit).saturating_sub(1)
}

pub fn prefix_cwd(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    Parser::parse_text(&text, "", false).0.cwd
}

pub fn parse_tail(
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

pub fn metadata(file: &HistoryFile, bytes: &[u8]) -> HistoryRow {
    let read = parse(file, bytes);
    let text = String::from_utf8_lossy(bytes);
    let (mut meta, _) = Parser::parse_text(&text, &file.session_id, false);
    meta.cwd = read.cwd;
    meta.first_user = read.turns.first().map(|turn| {
        if turn.prompt.is_empty() && turn.images > 0 {
            "（图片消息）".to_owned()
        } else {
            turn.prompt.chars().take(60).collect()
        }
    });
    row(file, meta, read.turns.len())
}

pub fn local_root() -> Result<PathBuf, String> {
    super::local::config_root()
        .map(|root| root.join("projects"))
        .ok_or_else(|| "无法定位本机用户目录".to_owned())
}

/// No symlinks are followed: a discovered UUID cannot read outside projects.
pub fn discover_local(root: &Path) -> Result<(Vec<HistoryFile>, usize, bool), String> {
    let dirs = match std::fs::read_dir(root) {
        Ok(dirs) => dirs,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), 0, false)),
        Err(e) => return Err(format!("无法读取会话目录 {}：{e}", root.display())),
    };
    let mut found = Vec::new();
    let mut failed = 0;
    'projects: for (index, entry) in dirs.take(MAX_FILES + 1).enumerate() {
        if index == MAX_FILES {
            failed += 1;
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                failed += 1;
                continue;
            }
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let files = match std::fs::read_dir(entry.path()) {
            Ok(files) => files,
            Err(_) => {
                failed += 1;
                continue;
            }
        };
        for (index, entry) in files.take(MAX_FILES + 1).enumerate() {
            if found.len() == MAX_FILES {
                failed += 1;
                break 'projects;
            }
            if index == MAX_FILES {
                failed += 1;
                break;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => {
                    failed += 1;
                    continue;
                }
            };
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let Some(id) = session_id(&entry.file_name().to_string_lossy()) else {
                continue;
            };
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(_) => {
                    failed += 1;
                    continue;
                }
            };
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as i64)
                .unwrap_or(0);
            found.push(HistoryFile {
                session_id: id,
                path: entry.path().to_string_lossy().into_owned(),
                size: meta.len(),
                mtime_ms,
            });
        }
    }
    found.sort_by_key(|file| std::cmp::Reverse(file.mtime_ms));
    Ok((found, failed, true))
}

pub fn resolve<'a>(files: &'a [HistoryFile], id: &str) -> Result<&'a HistoryFile, String> {
    let mut matches = files.iter().filter(|file| file.session_id == id);
    let file = matches
        .next()
        .ok_or_else(|| "会话记录已不存在，请刷新列表".to_owned())?;
    if matches.next().is_some() {
        return Err("发现重复会话编号，无法确定记录文件".to_owned());
    }
    Ok(file)
}

pub fn read_local(file: &HistoryFile) -> Result<Vec<u8>, String> {
    let path = Path::new(&file.path);
    if !std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file()) {
        return Err("会话记录不是普通文件，请刷新列表".to_owned());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|input| input.take(MAX_READ_BYTES).read_to_end(&mut bytes))
        .map_err(|e| format!("无法读取会话记录：{e}"))?;
    Ok(bytes)
}

pub fn read_local_tail(
    file: &HistoryFile,
    cached_cwd: Option<String>,
) -> Result<HistoryRead, String> {
    if !std::fs::symlink_metadata(&file.path).is_ok_and(|meta| meta.file_type().is_file()) {
        return Err("会话记录不是普通文件，请刷新列表".to_owned());
    }
    let mut input =
        std::fs::File::open(&file.path).map_err(|e| format!("无法读取会话记录：{e}"))?;
    let mut current = file.clone();
    current.size = input.metadata().map_err(|e| e.to_string())?.len();
    let start = tail_start(current.size);
    let cwd = if cached_cwd.is_some() {
        cached_cwd
    } else {
        let mut prefix = Vec::new();
        (&mut input)
            .take(PREFIX_BYTES)
            .read_to_end(&mut prefix)
            .map_err(|e| e.to_string())?;
        prefix_cwd(&prefix)
    };
    input
        .seek(SeekFrom::Start(start))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    input
        .take(MAX_READ_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    Ok(parse_tail(&current, &bytes, start, cwd))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        let row = metadata(&file, &bytes);
        assert_eq!(row.message_count, 1);
        assert_eq!(row.cwd.as_deref(), Some("/项目"));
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
        file.size += 100;
        assert!(parse(&file, &bytes).truncated);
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
        assert_eq!(metadata(&file, &bytes).message_count, 2);
    }

    #[test]
    fn first_image_only_question_keeps_its_reply_and_metadata() {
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
        let row = metadata(&file, &bytes);
        assert_eq!(row.message_count, 1);
        assert_eq!(row.title, "（图片消息）");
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
    fn local_tail_reads_latest_turn_and_recovers_cwd_from_prefix() {
        let path =
            std::env::temp_dir().join(format!("terminal-history-{}.jsonl", uuid::Uuid::new_v4()));
        let (mut file, mut bytes) =
            fixture(&[json!({"type":"user","cwd":"/prefix-project","message":{"content":"old"}})]);
        bytes.push(b'\n');
        bytes.extend(std::iter::repeat_n(b'x', MAX_READ_BYTES as usize));
        bytes.push(b'\n');
        let (_, newest) = fixture(&[
            json!({"type":"user","uuid":"latest-user","message":{"content":"latest"}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"latest reply"}]}}),
        ]);
        bytes.extend(newest);
        std::fs::write(&path, &bytes).unwrap();
        file.path = path.to_string_lossy().into_owned();
        file.size = bytes.len() as u64;
        let tail = read_local_tail(&file, None).unwrap();
        assert!(tail.truncated);
        assert_eq!(tail.cwd.as_deref(), Some("/prefix-project"));
        assert_eq!(tail.turns.len(), 1);
        assert_eq!(tail.turns[0].prompt, "latest");
        assert_eq!(tail.turns[0].reply, "latest reply");
        assert!(tail.turns[0].id.ends_with(":latest-user"));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn discovery_distinguishes_missing_and_unreadable_roots_and_rejects_arbitrary_ids() {
        let root = std::env::temp_dir().join(format!("terminal-history-{}", uuid::Uuid::new_v4()));
        assert!(!discover_local(&root).unwrap().2);
        std::fs::write(&root, b"not a directory").unwrap();
        assert!(discover_local(&root).is_err());
        std::fs::remove_file(&root).unwrap();
        assert!(resolve(&[], "../../secrets").is_err());
        assert!(session_id("history.jsonl").is_none());
    }

    #[test]
    fn local_discovery_reads_only_uuid_files_and_resolve_rejects_duplicate_ids() {
        let root = std::env::temp_dir().join(format!("terminal-history-{}", uuid::Uuid::new_v4()));
        let project = root.join("项目");
        std::fs::create_dir_all(&project).unwrap();
        let path = project.join("021d92e5-3260-42dc-a40c-aeece70e6207.jsonl");
        let noise = project.join("history.jsonl");
        std::fs::write(
            &path,
            br#"{"type":"user","cwd":"/project","message":{"content":"hello"}}"#,
        )
        .unwrap();
        std::fs::write(&noise, b"ignored").unwrap();
        let (files, failed, found) = discover_local(&root).unwrap();
        assert!(found);
        assert_eq!(failed, 0);
        assert_eq!(files.len(), 1);
        let file = resolve(&files, &files[0].session_id).unwrap();
        assert_eq!(
            parse(file, &read_local(file).unwrap()).turns[0].prompt,
            "hello"
        );
        assert!(resolve(&[file.clone(), file.clone()], &file.session_id).is_err());
        std::fs::remove_file(path).unwrap();
        std::fs::remove_file(noise).unwrap();
        std::fs::remove_dir(project).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
