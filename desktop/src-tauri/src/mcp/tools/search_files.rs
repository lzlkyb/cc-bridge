use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::mcp::tools::{wire_chars, MAX_INLINE_CHARS};
use crate::security;
use crate::state::AppState;
use crate::timing;

use grep_searcher::{
    sinks, BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkContextKind,
    SinkMatch,
};
use std::io;

#[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
pub struct SearchFilesArgs {
    /// 别名 `path`：客户端按 native Grep 词汇传参的实测误用（审计实锤）。
    #[serde(rename = "rootPath", alias = "path")]
    pub root_path: String,
    #[schema(desc = "Glob on the file path, e.g. **/*.rs or *.java.")]
    #[serde(rename = "namePattern")]
    pub name_pattern: Option<String>,
    /// 别名 `pattern`：同上，对齐 native Grep 的词汇。
    #[schema(desc = "Regex matched against file contents.")]
    #[serde(rename = "contentPattern", alias = "pattern")]
    pub content_pattern: Option<String>,
    #[serde(rename = "maxResults", default = "default_max_results")]
    pub max_results: usize,
    // ---- 富 Grep 选项（仅 content_pattern 生效，对标 native Claude Code 的 Grep）----
    #[serde(rename = "caseInsensitive", default)]
    pub case_insensitive: Option<bool>,
    #[serde(rename = "beforeContext", default)]
    pub before_context: Option<usize>,
    #[serde(rename = "afterContext", default)]
    pub after_context: Option<usize>,
    #[schema(desc = "Context lines before and after each match (default 0, max 5).")]
    #[serde(rename = "context", default)]
    pub context: Option<usize>,
    #[schema(desc = "Default true.")]
    #[serde(rename = "lineNumbers", default)]
    pub line_numbers: Option<bool>,
    #[schema(desc = "Max entries returned (defaults to maxResults = 50, capped at 1000).")]
    #[serde(rename = "headLimit", default)]
    pub head_limit: Option<usize>,
    #[schema(desc = "Default content.", values = "content|files_with_matches|count")]
    #[serde(rename = "outputMode", default)]
    pub output_mode: Option<String>,
    #[schema(desc = "Let the regex match across lines.")]
    #[serde(rename = "multiline", default)]
    pub multiline: Option<bool>,
    /// 可选：非 UTF-8 文件按该编码转码后再匹配（如 "gbk"）。不传时按原始字节匹配，
    /// 中文 pattern 在 GBK 文件里必然命不中。合法 UTF-8 的文件始终不转码，混合编码目录也安全。
    #[schema(
        desc = "e.g. gbk: transcode non-UTF-8 files before matching (needed for CJK patterns in GBK sources)."
    )]
    #[serde(default)]
    pub encoding: Option<String>,
    /// 软超时（毫秒）。0 = 不限时。
    ///
    /// 超时**不报错**，而是把已经找到的部分结果照常返回，并在结果最前面加一条说明
    /// （见 `handle` 里 `timed_out` 分支）——报错会把找到的东西一起丢掉，
    /// 再让模型重搜一次，更慢更贵。
    #[schema(
        desc = "Soft timeout in ms (default 20000; 0 = none). Partial results come back with a notice."
    )]
    #[serde(rename = "deadlineMs", default = "default_deadline_ms")]
    pub deadline_ms: u64,
    /// 返回形态。默认 `text`：grep 风格，路径每个文件只写一次、命中写成「行号:内容」；
    /// `json`：改造前的 JSON 数组（每条命中都带完整路径与键名）。
    #[schema(
        desc = "text (default): grep-style, path once per file, `line:content`; json: array of match objects.",
        values = "text|json"
    )]
    #[serde(default)]
    pub format: Option<String>,
}

/// 单次搜索的默认软超时。
///
/// 取 20s 而不是 2–5s：审计里 `search_files` 的 p95 就是 19s（全盘正则），门槛压在
/// 常态量级上会把正常搜索也切成残次结果。20s 只切真正的长尾（实测最长 57s，且那一次
/// 49s 只换回 2.6KB），把「不可控的空等」变成「有界 + 已知不完整」。
fn default_deadline_ms() -> u64 {
    20_000
}

/// 软超时的硬上限：再长就等于不限时，而模型误填一个巨大值会让本次调用挂到客户端超时。
const MAX_DEADLINE_MS: u64 = 120_000;

/// 文件内容 Grep 的输出模式（对标 native Claude Code 的 Grep `output_mode`）。
///
/// Phase 0 起公开给 `search_core` 构造 `GrepOptions` 用；字段仍由构造函数校验。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputMode {
    /// 返回每个匹配行（含行号/上下文），默认。
    Content,
    /// 只返回含匹配的文件路径（去重）。
    FilesWithMatches,
    /// 返回每个文件的匹配计数。
    Count,
}

/// 富 Grep 选项，从 `SearchFilesArgs` 解析而来（仅 `content_pattern` 生效）。
#[derive(Debug, Clone, Copy)]
pub struct GrepOptions {
    before: usize,
    after: usize,
    line_numbers: bool,
    head_limit: usize,
    output_mode: OutputMode,
    /// 非 UTF-8 文件的转码编码（见 `SearchFilesArgs::encoding`）。
    encoding: Option<&'static encoding_rs::Encoding>,
}

impl Default for GrepOptions {
    fn default() -> Self {
        Self {
            before: 2,
            after: 2,
            line_numbers: true,
            head_limit: usize::MAX,
            output_mode: OutputMode::Content,
            encoding: None,
        }
    }
}

impl GrepOptions {
    /// 条数上限（`search_core::index` 需要与 walker 共用同一个截断口径）。
    pub fn head_limit(&self) -> usize {
        self.head_limit
    }

    /// 非 UTF-8 转码编码。索引按原始字节建 trigram，转码查询必须回退扫描，
    /// 否则 GBK 等文件会出现假阴性。
    pub fn encoding(&self) -> Option<&'static encoding_rs::Encoding> {
        self.encoding
    }

    /// 显式构造（Phase 0 起供 `search_core` 测试/基准使用；字段保持私有）。
    ///
    /// 生产路径仍从 `SearchFilesArgs` 解析后直接构造，避免把「上下文/条数上限」的
    /// 压值逻辑散到多个入口；这里只做字段搬运。
    pub fn new(
        before: usize,
        after: usize,
        line_numbers: bool,
        head_limit: usize,
        output_mode: OutputMode,
        encoding: Option<&'static encoding_rs::Encoding>,
    ) -> Self {
        Self {
            before,
            after,
            line_numbers,
            head_limit,
            output_mode,
            encoding,
        }
    }
}

/// 内容命中的条数上限默认值。
///
/// 100 → 50（方案 §3.6）：`context:12` 时单次返回实测可达 133KB，远超客户端约 5 万
/// 字符的整条降级线；100 条只让「一次搜到很多」这种本来就要分页的场景更贵，不带来能力。
fn default_max_results() -> usize {
    50
}

/// `context` / `beforeContext` / `afterContext` 的上限（方案 §3.6）。
///
/// 超出时**压到上限并注明**，不报错：报错会让模型多来回一轮重试，正是要省的往返。
const MAX_CONTEXT_LINES: usize = 5;

/// 把请求的上下文行数压到 [`MAX_CONTEXT_LINES`]，返回 `(生效值, 被压掉的原值)`。
///
/// 原值只在真的超出时才是 `Some`，用于在返回里写明「已从 N 压到 5」——不静默改变语义。
///
/// 未传时默认 0（原为 2）：实测多数调用只要「在哪一行」，默认带的前后 2 行常是长条目，
/// 单条命中能多出数百字符；需要上下文时显式传 `context` 即可。
fn clamp_context(requested: Option<usize>) -> (usize, Option<usize>) {
    let want = requested.unwrap_or(0);
    if want > MAX_CONTEXT_LINES {
        (MAX_CONTEXT_LINES, Some(want))
    } else {
        (want, None)
    }
}

/// 单条命中 / 上下文行的字符上限：压缩 JS、生成文件一行就几万字符，命中一次能吃光整个返回预算。
const MAX_LINE_CHARS: usize = 500;

/// 截断长命中行时，命中点之前保留的字符数（其余放在命中点之后）。
const LINE_LEAD_CHARS: usize = 200;

/// 条数硬上限：字符预算才是主控，这里只防「maxResults:20000」把遍历拖得很久。
const MAX_HEAD_LIMIT: usize = 1000;

/// 命中列表的字符预算（wire 口径）。比 [`MAX_INLINE_CHARS`] 少 2,000，给超时 / 截断等说明块留位置。
const MATCHES_BUDGET_CHARS: usize = MAX_INLINE_CHARS - 2_000;

/// 把请求的条数压到 [`MAX_HEAD_LIMIT`]，返回 `(生效值, 被压掉的原值)`，语义同 [`clamp_context`]。
fn clamp_head_limit(requested: usize) -> (usize, Option<usize>) {
    if requested > MAX_HEAD_LIMIT {
        (MAX_HEAD_LIMIT, Some(requested))
    } else {
        (requested, None)
    }
}

/// 超长行只保留一段：有 `locate` 时以首个命中点为中心（命中点常在几千字符之后，从行首截会丢掉它），
/// 否则从行首截。被截掉的一侧用 `…` 标记；未超长返回 `None`。按字符切，不会切断多字节字符。
fn clip_line(line: &str, locate: Option<&regex::Regex>) -> Option<String> {
    let total = line.chars().count();
    if total <= MAX_LINE_CHARS {
        return None;
    }
    let hit = locate
        .and_then(|re| re.find(line))
        .map(|m| line[..m.start()].chars().count())
        .unwrap_or(0);
    let start = hit
        .saturating_sub(LINE_LEAD_CHARS)
        .min(total - MAX_LINE_CHARS);
    let body: String = line.chars().skip(start).take(MAX_LINE_CHARS).collect();
    let head = if start > 0 { "…" } else { "" };
    let tail = if start + MAX_LINE_CHARS < total {
        "…"
    } else {
        ""
    };
    Some(format!("{head}{body}{tail}"))
}

/// 截断全部命中里的超长行，返回被截的命中行数。
///
/// 命中行截断后写 `lineChars`（原长度），让模型知道看到的不是整行；上下文行只截不标——
/// 它们本来就只是参考，首尾的 `…` 已足够说明。
fn clip_long_lines(matches: &mut [Value], locate: Option<&regex::Regex>) -> usize {
    let mut clipped = 0;
    for m in matches.iter_mut() {
        let Some(obj) = m.as_object_mut() else {
            continue;
        };
        if let Some(Value::String(line)) = obj.get("line") {
            if let Some(short) = clip_line(line, locate) {
                let total = line.chars().count();
                obj.insert("line".into(), Value::String(short));
                obj.insert("lineChars".into(), json!(total));
                clipped += 1;
            }
        }
        for key in ["contextBefore", "contextAfter"] {
            if let Some(Value::Array(lines)) = obj.get_mut(key) {
                for l in lines.iter_mut() {
                    if let Some(short) = l.as_str().and_then(|s| clip_line(s, None)) {
                        *l = Value::String(short);
                    }
                }
            }
        }
    }
    clipped
}

/// 按 JSON 数组的实际字符数保留完整条目，返回被省略的条数。
fn apply_json_budget(matches: &mut Vec<Value>, budget: usize) -> usize {
    let mut used = 2; // 数组的 `[` `]`
    let mut keep = 0;
    for m in matches.iter() {
        let cost = wire_chars(m).saturating_add(usize::from(keep > 0));
        if cost > budget.saturating_sub(used) {
            break;
        }
        used += cost;
        keep += 1;
    }
    let omitted = matches.len() - keep;
    matches.truncate(keep);
    omitted
}

pub async fn handle(args: SearchFilesArgs, state: &Arc<AppState>) -> Result<Value, String> {
    let as_json = match args
        .format
        .as_deref()
        .map(|f| f.trim().to_ascii_lowercase())
    {
        None => false,
        Some(f) if f == "text" => false,
        Some(f) if f == "json" => true,
        Some(other) => return Err(format!("Unknown format {other:?}; use one of: text, json")),
    };
    let config = state.config.read().await;
    let root_resolved = security::path::resolve_safe_path_cached(
        &args.root_path,
        &state.cached_roots(),
        &config.exclude_patterns,
        config.whitelist_enabled,
    )?;

    let metadata = tokio::fs::metadata(&root_resolved)
        .await
        .map_err(|e| format!("Cannot stat: {e}"))?;
    // C 类容错：rootPath 指向**文件**（客户端按文件精确搜索的常见误用，native Grep
    // 的 path 参数本就允许是文件）→ 降级为单文件搜索，不再报 "rootPath is not a directory"。
    let single_file = if metadata.is_file() {
        Some(root_resolved.clone())
    } else {
        None
    };
    if !metadata.is_file() && !metadata.is_dir() {
        return Err("rootPath is not a directory".into());
    }

    let max_file_size = config.max_file_size_bytes;
    // H6：把扩展名白名单也带进遍历，令内容搜索与 read_files 一样受其约束。
    let allowed_extensions = config.allowed_extensions.clone();
    drop(config);

    let name_matcher = args.name_pattern.as_deref().map(compile_glob).transpose()?;
    let content_regex = args
        .content_pattern
        .as_deref()
        .map(|p| -> Result<grep_regex::RegexMatcher, String> {
            let build_matcher = |pat: &str| {
                grep_regex::RegexMatcherBuilder::new()
                    .case_insensitive(args.case_insensitive.unwrap_or(false))
                    .multi_line(args.multiline.unwrap_or(false))
                    .build(pat)
            };
            // 先按原始 pattern 编译；非法正则（如裸特殊字符）则用 regex::escape 转义后
            // 重试，对齐旧版 RegexBuilder + escape 的回退语义。两次都失败（如超长 pattern 超
            // 过正则大小上限）时返回 Err 而非 panic——旧实现的 .expect 可被客户端输入触发崩溃。
            match build_matcher(p) {
                Ok(m) => Ok(m),
                Err(_) => build_matcher(&regex::escape(p))
                    .map_err(|e| format!("invalid content_pattern: {e}")),
            }
        })
        .transpose()?;
    // 只用来在超长行里定位命中点（见 clip_line）；编不出来就从行首截，不影响搜索本身。
    let locate_regex = args.content_pattern.as_deref().and_then(|p| {
        let build = |pat: &str| {
            regex::RegexBuilder::new(pat)
                .case_insensitive(args.case_insensitive.unwrap_or(false))
                .build()
        };
        build(p).or_else(|_| build(&regex::escape(p))).ok()
    });
    let encoding = args
        .encoding
        .as_deref()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            crate::encoding::label_to_encoding(l)
                .ok_or_else(|| format!("Unknown encoding label: {l}"))
        })
        .transpose()?;

    // 富 Grep 选项：从 SearchFilesArgs 解析。`context` 同时覆盖 before/after；
    // `head_limit` 缺省时回退到 `max_results`（保持原有 maxResults 语义）。
    // 上下文行数有硬上限（见 MAX_CONTEXT_LINES），超出压值并在返回里注明。
    let (before, before_clamped) = clamp_context(args.before_context.or(args.context));
    let (after, after_clamped) = clamp_context(args.after_context.or(args.context));
    let context_clamped = before_clamped.or(after_clamped);
    let (head_limit, head_limit_clamped) =
        clamp_head_limit(args.head_limit.unwrap_or(args.max_results));
    let grep = GrepOptions {
        before,
        after,
        line_numbers: args.line_numbers.unwrap_or(true),
        head_limit,
        output_mode: match args.output_mode.as_deref() {
            Some("files_with_matches") => OutputMode::FilesWithMatches,
            Some("count") => OutputMode::Count,
            _ => OutputMode::Content,
        },
        encoding,
    };
    let pattern_non_ascii = args
        .content_pattern
        .as_deref()
        .is_some_and(|p| !p.is_ascii());

    // ignore::Walk 是同步/阻塞迭代器（内部基于 walkdir），丢进 spawn_blocking 避免
    // 占用 tokio 工作线程；文件内容读取也相应改用 std::fs（同一个 blocking 任务里）。
    // O1：跨 rayon 线程的 I/O 耗时无法用 task_local 累加，改用 Arc<AtomicU64> 在
    // 闭包内累加，回到 tokio 任务后再 record_io（仍在 with_io_timer 作用域内）。
    let io_nanos = Arc::new(AtomicU64::new(0));
    let io_tracker = Arc::clone(&io_nanos);
    // 0 = 不限时（显式关闭）；其余压在 [1s, MAX_DEADLINE_MS] 内，避免误填一个巨大值
    // 变成「客户端那边先超时」。
    let deadline = match args.deadline_ms {
        0 => None,
        ms => Some(Duration::from_millis(ms.clamp(1_000, MAX_DEADLINE_MS))),
    };
    // 在 batch 里软超时不超过整次 batch 剩余的时间（见 batch::remaining_budget），至少留 1s。
    let deadline = match super::batch::remaining_budget() {
        Some(r) => {
            let r = r.max(Duration::from_secs(1));
            Some(deadline.map_or(r, |d| d.min(r)))
        }
        None => deadline,
    };
    let deadline_ms_eff = deadline.map(|d| d.as_millis() as u64).unwrap_or(0);
    let (matches, truncated, timed_out) = tokio::task::spawn_blocking(move || {
        if let Some(file) = single_file {
            // 单文件模式：一次搜索最多一个文件，耗时有界，不需要截止时间。
            let (v, t) = search_single_file_blocking(
                &file,
                content_regex.as_ref(),
                &grep,
                max_file_size,
                &allowed_extensions,
            );
            return (v, t, false);
        }
        walk_search_blocking_tracked(WalkSpec {
            root: &root_resolved,
            name_matcher: name_matcher.as_ref(),
            content_regex: content_regex.as_ref(),
            grep: &grep,
            max_file_size,
            allowed_extensions: &allowed_extensions,
            io_tracker: Some(&io_tracker),
            deadline,
        })
    })
    .await
    .map_err(|e| format!("search task panicked: {e}"))?;

    timing::record_io(Duration::from_nanos(io_nanos.load(Ordering::Relaxed)));

    // 对外路径剥掉 canonicalize 带出的 `\\?\` 前缀（仅展示，不影响安全校验）。
    let mut matches = matches;
    for m in matches.iter_mut() {
        if let Some(p) = m.get("path").and_then(|p| p.as_str()) {
            let shown = security::path::display_path(Path::new(p));
            m["path"] = json!(shown);
        }
    }
    let mut matches = compact_matches(matches, cfg!(windows));
    let clipped_lines = clip_long_lines(&mut matches, locate_regex.as_ref());
    let match_count = matches.len();
    let (body, budget_omitted) = if as_json {
        let omitted = apply_json_budget(&mut matches, MATCHES_BUDGET_CHARS);
        (serde_json::to_string(&matches).unwrap(), omitted)
    } else {
        render_matches_text(&matches, MATCHES_BUDGET_CHARS)
    };
    let returned = match_count - budget_omitted;

    // ④ 截断回显：walker 触及 head_limit（= head_limit.unwrap_or(max_results)）提前终止时
    // `truncated=true`，结果不完整。追加一个文本块告知远程 CC「结果被截断、可缩小范围或分页」，
    // 不动 matches 数组结构，模型读自然语言即可理解（不做精确 totalMatched 二次扫描，避免性能回退）。
    let mut content_blocks =
        search_result_blocks(body, timed_out.then_some(deadline_ms_eff), as_json);
    if let Some(note) = truncation_note(
        returned,
        grep.head_limit,
        truncated,
        budget_omitted,
        head_limit_clamped,
    ) {
        content_blocks.push(json!({ "type": "text", "text": note }));
    }
    if clipped_lines > 0 {
        content_blocks.push(json!({
            "type": "text",
            "text": if as_json {
                format!(
                    "{clipped_lines} 条命中行超过 {MAX_LINE_CHARS} 字符，只保留命中点附近一段（首尾 … 表示有截断，lineChars 是整行原长度）；需要整行时用 read_files 按 lineNumber 读。"
                )
            } else {
                format!(
                    "{clipped_lines} 条命中行超过 {MAX_LINE_CHARS} 字符，只保留命中点附近一段（首尾 … 表示有截断，行尾 [整行 N 字符] 是原长度）；需要整行时用 read_files 按行号读。"
                )
            }
        }));
    }
    // context 超上限被压：必须注明，否则模型以为自己拿到的是 12 行上下文而误判命中情况。
    if let Some(want) = context_clamped {
        content_blocks.push(json!({
            "type": "text",
            "text": format!(
                "context 已从 {want} 压到 {MAX_CONTEXT_LINES} 行：单次返回过大时客户端会整条降级、只给前 2KB 预览。需要更多上下文请缩小 contentPattern 范围，或对命中的文件用 read_files 按行范围读。"
            )
        }));
    }
    // 中文等非 ASCII pattern 零命中且没指定编码：很可能是 GBK 文件按字节对不上，给出可操作提示，
    // 免得模型把空结果当成「代码里没有」。
    if match_count == 0 && pattern_non_ascii && grep.encoding.is_none() {
        content_blocks.push(json!({
            "type": "text",
            "text": "未命中。pattern 含非 ASCII 字符且未指定 encoding：若目标文件是 GBK 等非 UTF-8 编码，按字节匹配必然命不中，请加 encoding:\"gbk\" 重试（UTF-8 文件不受影响）。"
        }));
    }

    Ok(json!({ "content": content_blocks }))
}

fn search_result_blocks(body: String, timed_out_ms: Option<u64>, as_json: bool) -> Vec<Value> {
    let result = json!({ "type": "text", "text": body });
    let Some(ms) = timed_out_ms else {
        return vec![result];
    };
    let warning = json!({
        "type": "text",
        "text": format!(
            "⚠️ 搜索在 {ms} ms 软超时处中止，结果不完整，剩余目录尚未扫描。\
             \n- 需要完整结果时：缩小 rootPath、加 namePattern、收紧 contentPattern，或增大 deadlineMs（上限 {MAX_DEADLINE_MS} ms，0 表示不限时）。"
        )
    });
    // batch 把首块解析成 data，后续块放 notes。JSON 的部分结果也要保留数组形态。
    if as_json {
        vec![result, warning]
    } else {
        vec![warning, result]
    }
}

/// 把命中列表渲染成 grep 风格纯文本（默认返回形态）。
///
/// - 内容命中：每个文件先写一行路径，其下是 `行号:内容`；上下文行用 `行号-内容`，号码由命中行号推出。
/// - 只有路径的条目（文件名搜索、files_with_matches）：一行一个路径。
/// - count 模式：`路径:次数`。
/// - `skipped` / `error`：`⚠ 路径 [类型] 原因`，与命中可区分。
///
/// 相比 JSON：不再每条重复完整路径与键名，也没有 `\n` / `\"` 转义。
/// 用实际写出的片段扣预算，每条命中连同上下文整体保留或省略。
fn render_matches_text(matches: &[Value], budget: usize) -> (String, usize) {
    fn strings<'a>(o: &'a serde_json::Map<String, Value>, key: &str) -> Vec<&'a str> {
        o.get(key)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    }
    fn push_line(out: &mut String, num: Option<u64>, sep: char, text: &str) {
        if let Some(n) = num {
            out.push_str(&n.to_string());
        }
        out.push(sep);
        out.push_str(text.trim_end_matches(['\n', '\r']));
        out.push('\n');
    }
    let mut out = String::new();
    let mut cur_path: Option<&str> = None;
    let string_overhead = wire_chars("");
    let mut used = string_overhead; // 序列化字符串的外层引号，只计一次。
    let mut kept = 0;
    for m in matches {
        let start = out.len();
        if kept > 0 {
            out.push('\n');
        }
        match m {
            Value::String(p) => {
                cur_path = None;
                out.push_str(p);
                out.push('\n');
            }
            Value::Object(o) => {
                let path = o.get("path").and_then(Value::as_str).unwrap_or("");
                if let Some(line) = o.get("line").and_then(Value::as_str) {
                    if cur_path != Some(path) {
                        out.push_str(path);
                        out.push('\n');
                        cur_path = Some(path);
                    }
                    let ln = o.get("lineNumber").and_then(Value::as_u64);
                    let before = strings(o, "contextBefore");
                    for (i, t) in before.iter().enumerate() {
                        let n = ln.map(|n| n.saturating_sub((before.len() - i) as u64));
                        push_line(&mut out, n, '-', t);
                    }
                    push_line(&mut out, ln, ':', line);
                    if let Some(total) = o.get("lineChars").and_then(Value::as_u64) {
                        // 去掉刚写入的换行，把原长度标在行尾。
                        out.pop();
                        out.push_str(&format!(" [整行 {total} 字符]\n"));
                    }
                    for (i, t) in strings(o, "contextAfter").iter().enumerate() {
                        let n = ln.map(|n| n + 1 + i as u64);
                        push_line(&mut out, n, '-', t);
                    }
                } else if let Some(count) = o.get("count").and_then(Value::as_u64) {
                    cur_path = None;
                    out.push_str(&format!("{path}:{count}\n"));
                } else if let Some(kind) = o.get("type").and_then(Value::as_str) {
                    cur_path = None;
                    let reason = o.get("reason").and_then(Value::as_str).unwrap_or("");
                    out.push_str(&format!("⚠ {path} [{kind}] {reason}\n"));
                } else {
                    cur_path = None;
                    out.push_str(&m.to_string());
                    out.push('\n');
                }
            }
            other => {
                cur_path = None;
                out.push_str(&other.to_string());
                out.push('\n');
            }
        }
        out.pop(); // 去掉当前条目的末尾换行，条目之间的换行已在开头加入。
        let cost = wire_chars(&out[start..]).saturating_sub(string_overhead);
        if cost > budget.saturating_sub(used) {
            out.truncate(start);
            break;
        }
        used += cost;
        kept += 1;
    }
    if kept == 0 {
        out.push_str(if matches.is_empty() {
            "无命中"
        } else {
            "有命中，结果超出返回预算"
        });
    }
    (out, matches.len() - kept)
}

/// 结果不完整时的**一条**说明；完整时返回 `None`。
///
/// 两种截断可能同时发生：遍历到条数上限就停（`walker_truncated`）、列表超出字符预算被省略
/// 后半（`budget_omitted`）。以前各出一条，再加一条「条数上限已压低」，三条里的数字互相对不上、
/// 读着绕。条数上限被压低（`clamped_from`）只在真的截到时才提——没截到就不影响结果。
fn truncation_note(
    shown: usize,
    head_limit: usize,
    walker_truncated: bool,
    budget_omitted: usize,
    clamped_from: Option<usize>,
) -> Option<String> {
    let mut why: Vec<String> = Vec::new();
    if budget_omitted > 0 {
        why.push(format!(
            "因单次字符预算（约 {MATCHES_BUDGET_CHARS} 字符）省略了后面 {budget_omitted} 条"
        ));
    }
    if walker_truncated {
        let clamp = clamped_from
            .map(|want| format!("（请求的 {want} 已压到 {MAX_HEAD_LIMIT}）"))
            .unwrap_or_default();
        why.push(format!(
            "命中数已达条数上限 {head_limit}{clamp}，之后的没有再扫"
        ));
    }
    if why.is_empty() {
        return None;
    }
    Some(format!(
        "结果不完整：列出 {shown} 条，{}。未列出的不代表不存在——要看全部用 outputMode:\"files_with_matches\" 或 \"count\"（每条很小），或缩小 rootPath / namePattern / contentPattern 范围。",
        why.join("；")
    ))
}

/// 压缩对外返回的命中列表（只改展示形态，不改含义）。
///
/// - Windows 路径把 `\` 换成 `/`：反斜杠在 JSON 里要转义成 2 个字符（嵌进 batch 再翻倍），
///   而全部工具都接受 `D:/a/b` 写法。仍保留**绝对路径**：相对路径会被原样传给 read_files
///   读错文件。Unix 上反斜杠是合法文件名字符，不动。
/// - `type` 为 `content` / `name` 的条目去掉 `type`：搜索模式已经说明了类型，每条重复一遍
///   是纯开销；`skipped` / `error` 保留——它们和命中混在一起，必须可区分。
/// - 去掉后只剩 `path` 的条目（files_with_matches、按文件名搜索）压成路径字符串。
fn compact_matches(matches: Vec<Value>, windows_slashes: bool) -> Vec<Value> {
    matches
        .into_iter()
        .map(|mut m| {
            let Some(obj) = m.as_object_mut() else {
                return m;
            };
            if windows_slashes {
                if let Some(Value::String(p)) = obj.get_mut("path") {
                    *p = p.replace('\\', "/");
                }
            }
            if matches!(
                obj.get("type").and_then(Value::as_str),
                Some("content" | "name")
            ) {
                obj.remove("type");
            }
            if obj.len() == 1 {
                if let Some(p) = obj.remove("path") {
                    return p;
                }
            }
            m
        })
        .collect()
}

fn compile_glob(pattern: &str) -> Result<globset::GlobMatcher, String> {
    globset::GlobBuilder::new(pattern)
        .case_insensitive(true)
        .build()
        .map_err(|e| format!("Invalid namePattern: {e}"))
        .map(|g| g.compile_matcher())
}

/// 一次遍历搜索的全部输入。
///
/// 打成结构体而不是继续加形参：形参到 8 个后调用点会变成
/// `(&root, None, Some(&re), &opts, 1_000_000, &[], None, None)`——四个 `None` / `&[]`
/// 摆在一起全靠位置辨认，加一个参数就静默错位（本轮就踩过：三处旧测试少传 deadline）。
/// 具名字段让「填错」变成编译错误。
struct WalkSpec<'a> {
    root: &'a Path,
    name_matcher: Option<&'a globset::GlobMatcher>,
    content_regex: Option<&'a grep_regex::RegexMatcher>,
    grep: &'a GrepOptions,
    max_file_size: u64,
    allowed_extensions: &'a [String],
    io_tracker: Option<&'a Arc<AtomicU64>>,
    /// `None` = 不限时。
    deadline: Option<Duration>,
}

/// 测试友好包装：保持原函数签名（无 io 追踪），便于现有单元测试零改动。
/// 生产路径请调用 [`walk_search_blocking_tracked`] 以收集 O1 I/O 耗时。
pub fn walk_search_blocking(
    root: &Path,
    name_matcher: Option<&globset::GlobMatcher>,
    content_regex: Option<&grep_regex::RegexMatcher>,
    grep: &GrepOptions,
    max_file_size: u64,
) -> Vec<Value> {
    // 测试包装：不限扩展名（传空白名单，assert_extension_allowed 对空白名单放行），保现有测试零改动。
    walk_search_blocking_tracked(WalkSpec {
        root,
        name_matcher,
        content_regex,
        grep,
        max_file_size,
        allowed_extensions: &[],
        io_tracker: None,
        deadline: None, // 测试不限时：时长断言/结果数断言不该被墙钟抖动影响
    })
    .0
}

/// 带 O1 I/O 追踪的遍历实现。`spec.io_tracker` 为 `Some` 时，文件读取耗时累加到其中
/// （跨 rayon 线程安全），供 [`handle`] 在 spawn_blocking 返回后 [`timing::record_io`]。
///
/// 返回 `(matches, truncated, timed_out)`：
/// - `truncated`：遍历因触及 `head_limit` 而提前终止（结果不完整）。并行 walker 的
///   `head_limit` 是软上限（线程竞态下结果数可能略多于/少于 limit），故用「是否触发过
///   limit 早停」而非「结果数 >= limit」来判定截断，避免误判。
/// - `timed_out`：因 `deadline` 到期而提前终止（结果同样不完整，但**原因不同**——分页
///   救不了，只能缩小范围或放宽时限，所以两者必须分开报）。
fn walk_search_blocking_tracked(spec: WalkSpec<'_>) -> (Vec<Value>, bool, bool) {
    let WalkSpec {
        root,
        name_matcher,
        content_regex,
        grep,
        max_file_size,
        allowed_extensions,
        io_tracker,
        deadline,
    } = spec;
    let matches: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let counter: Arc<AtomicUsize> = Arc::new(AtomicUsize::new(0));
    let truncated: Arc<AtomicBool> = Arc::new(AtomicBool::new(false));
    let timed_out: Arc<AtomicBool> = Arc::new(AtomicBool::new(false));
    let started = std::time::Instant::now();
    let head_limit = grep.head_limit;

    // ignore::WalkBuilder 默认开启 git_ignore（吃 .gitignore）。hidden(false) 保留
    // "不隐藏点文件" 的现有行为。ripgrep 已知行为：hidden(false) 会让 .git 被遍历
    // （BurntSushi/ripgrep#3099，官方 wontfix），故用 OverrideBuilder 强制排除。
    // P6-1 关键变更：除 .git 外，再强制排除 target/ 与 node_modules/，不依赖搜索
    // 根目录是否恰好有 .gitignore 挡住构建目录——这正是审计日志里 search_files 最坏
    // 长尾（~20s）的来源（会把构建产物整盘扫进去）。
    // P6-2 补齐：再排除 .svn/.hg/.bzr 三类 VCS 元数据目录，对齐 native Claude Code
    // 底层 ripgrep 的默认 VCS 排除名单（.git/.svn/.hg/.bzr/.jj/.sl）。老 SVN/Hg
    // 工程（如含数千 .svn-base 的目录）不再被整盘扫进去。
    let mut builder = ignore::WalkBuilder::new(root);
    builder.hidden(false);
    let mut override_builder = ignore::overrides::OverrideBuilder::new(root);
    let mut ov_ok = true;
    for pat in [
        "!.git",
        "!.svn",
        "!.hg",
        "!.bzr",
        "!target",
        "!node_modules",
    ] {
        if override_builder.add(pat).is_err() {
            ov_ok = false;
        }
    }
    if ov_ok {
        if let Ok(built) = override_builder.build() {
            builder.overrides(built);
        }
    }

    // P6-1 关键变更：build_parallel() 多核并行遍历（ripgrep 快的根因）。结果收集到
    // Mutex<Vec> 并在达到 head_limit 时 WalkState::Quit 早停。文件内容读取（std::fs）
    // 天然落在 rayon 线程池里并行执行。
    let matches_arc = Arc::clone(&matches);
    let counter_arc = Arc::clone(&counter);
    let truncated_arc = Arc::clone(&truncated);
    let tracker_clone = io_tracker.map(Arc::clone);
    let timed_out_arc = Arc::clone(&timed_out);
    builder.build_parallel().run(|| {
        let matches = Arc::clone(&matches_arc);
        let counter = Arc::clone(&counter_arc);
        let truncated = Arc::clone(&truncated_arc);
        let timed_out = Arc::clone(&timed_out_arc);
        let tracker = tracker_clone.clone();
        Box::new(move |entry| {
            // 软超时：每个 entry 检查一次（`Instant::now()` 约 20–30ns，相对一次文件读取可忽略）。
            // 到期用 Quit 截断，而不是继续扫完再丢——目标正是「有界等待」，不是「更慢的有界等待」。
            if let Some(limit) = deadline {
                if started.elapsed() >= limit {
                    timed_out.store(true, Ordering::Relaxed);
                    return ignore::WalkState::Quit;
                }
            }
            if counter.load(Ordering::Relaxed) >= head_limit {
                truncated.store(true, Ordering::Relaxed);
                return ignore::WalkState::Quit;
            }
            let entry = match entry {
                Ok(e) => e,
                Err(_) => return ignore::WalkState::Continue,
            };
            let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_file {
                return ignore::WalkState::Continue;
            }
            let path = entry.path();
            if let Some(m) = name_matcher {
                // M19 修复：对「相对 root 的路径」做 glob 匹配，而非只用文件名(基名)。
                // 旧实现只匹配基名，含目录分量的 glob（src/*.rs、docs/**）永远不成立、静默返回空；
                // 用相对路径后对齐 native Glob（* 默认跨 /，故 *.rs 仍匹配所有层级）。
                let rel = path.strip_prefix(root).unwrap_or(path);
                if !m.is_match(rel) {
                    return ignore::WalkState::Continue;
                }
            }

            // 仅按文件名匹配：直接入队。附带 _mtime（内部字段，排序后剥离）用于
            // P6-2 的「最近修改优先」排序，对齐 native Glob 行为。
            if content_regex.is_none() {
                // 毫秒精度：同一秒内创建/修改的多个文件也能正确按修改时间排序。
                let mtime = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let mut g = matches.lock().unwrap();
                g.push(json!({ "path": path.to_string_lossy(), "type": "name", "_mtime": mtime }));
                let n = g.len();
                drop(g);
                counter.fetch_add(1, Ordering::Relaxed);
                return if n >= head_limit {
                    truncated.store(true, Ordering::Relaxed);
                    ignore::WalkState::Quit
                } else {
                    ignore::WalkState::Continue
                };
            }

            // H6 修复：内容搜索必须受扩展名白名单约束（与 read_files 一致），否则可用
            // outputMode=content 逐行读出 .env/.pem/id_rsa 等白名单外敏感文件内容。
            if security::extension::assert_extension_allowed(path, allowed_extensions).is_err() {
                return ignore::WalkState::Continue;
            }
            let file_meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => return ignore::WalkState::Continue,
            };
            if file_meta.len() > max_file_size {
                return ignore::WalkState::Continue;
            }

            // P6-3：内容搜索统一交给 grep-searcher（ripgrep 同款引擎），替换旧版
            // 逐行 BufReader.lines() + regex。获得 mmap+SIMD+字面量预筛（大文件 2–5x
            // 提速）、自动二进制检测（NUL 文件跳过，对齐 native Grep --text 默认关）、
            // 非 UTF-8 鲁棒（Lossy 解码，GBK 等老工程不再漏搜）。
            let results = grep_file(
                path,
                content_regex.unwrap(),
                grep,
                head_limit,
                &counter,
                tracker.as_ref(),
            );
            if results.is_empty() {
                return ignore::WalkState::Continue;
            }
            let mut g = matches.lock().unwrap();
            // H5 修复：counter 只累加本文件真正 push 进去的条数(added)，而非 g 的总长度。
            // 旧实现 fetch_add(g.len()) 把「全局累计总长」当增量重复累加，counter 被前缀和式放大，
            // 导致远未达 head_limit 就误判触顶、提前 Quit，内容搜索静默丢失大量命中。
            let mut added = 0usize;
            for r in results {
                if g.len() >= head_limit {
                    break;
                }
                g.push(r);
                added += 1;
            }
            let n = g.len();
            drop(g);
            counter.fetch_add(added, Ordering::Relaxed);
            if n >= head_limit {
                truncated.store(true, Ordering::Relaxed);
                ignore::WalkState::Quit
            } else {
                ignore::WalkState::Continue
            }
        })
    });

    // 并行遍历结果顺序不确定 -> 统一排序保证确定性输出。
    // P6-2：name 模式带 _mtime -> 主键按修改时间「倒序」（最近修改优先，对齐 native
    // Glob）；content 模式无 _mtime（均视为 0）-> 自然退化为 path + lineNumber 的
    // 确定性排序（对齐 native Grep 的路径序，行号有意义）。
    // 注：head_limit 早停保留（P6-1 性能特性），故命中数超过 head_limit 时得到的是
    // 「早停收集到的那批」内按上述规则排序；精确搜索（结果数 < head_limit）完全正确。
    let mut out = std::mem::take(&mut *matches.lock().unwrap());
    out.sort_by(|a, b| {
        let ma = a.get("_mtime").and_then(|v| v.as_u64()).unwrap_or(0);
        let mb = b.get("_mtime").and_then(|v| v.as_u64()).unwrap_or(0);
        match mb.cmp(&ma) {
            std::cmp::Ordering::Equal => {
                let pa = a.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let pb = b.get("path").and_then(|v| v.as_str()).unwrap_or("");
                match pa.cmp(pb) {
                    std::cmp::Ordering::Equal => {
                        let la = a.get("lineNumber").and_then(|v| v.as_u64()).unwrap_or(0);
                        let lb = b.get("lineNumber").and_then(|v| v.as_u64()).unwrap_or(0);
                        la.cmp(&lb)
                    }
                    other => other,
                }
            }
            other => other,
        }
    });
    // 剥离内部排序字段 _mtime，不污染对外 JSON 结果。
    for v in out.iter_mut() {
        if let Some(obj) = v.as_object_mut() {
            obj.remove("_mtime");
        }
    }
    (
        out,
        truncated.load(Ordering::Relaxed),
        timed_out.load(Ordering::Relaxed),
    )
}

/// 单文件模式：rootPath 指向**文件**时直接搜该文件（C 类容错）。
///
/// 安全约束与 walk 路径完全一致（H6）：扩展名白名单 + 大小上限照常生效——
/// 否则 `outputMode=content` 单文件模式可绕过白名单逐行读 .env/.pem 等敏感文件。
/// 区别在于违规时**不静默跳过**而是返回带 reason 的说明块：这是客户端点名的文件，
/// 静默空结果会让模型误判「无匹配」。无 content_pattern 时文件本身即 name 命中。
pub(crate) fn search_single_file_blocking(
    file: &Path,
    content_regex: Option<&grep_regex::RegexMatcher>,
    grep: &GrepOptions,
    max_file_size: u64,
    allowed_extensions: &[String],
) -> (Vec<Value>, bool) {
    let path_str = file.to_string_lossy().to_string();
    if let Err(e) = security::extension::assert_extension_allowed(file, allowed_extensions) {
        return (
            vec![json!({ "path": path_str, "type": "skipped", "reason": e })],
            false,
        );
    }
    match std::fs::metadata(file) {
        Ok(m) if m.len() > max_file_size => {
            return (
                vec![json!({
                    "path": path_str, "type": "skipped",
                    "reason": format!("文件大小 {} 超过上限 {max_file_size}", m.len()),
                })],
                false,
            );
        }
        Ok(_) => {}
        Err(e) => {
            return (
                vec![
                    json!({ "path": path_str, "type": "error", "reason": format!("Cannot stat: {e}") }),
                ],
                false,
            );
        }
    }
    let Some(matcher) = content_regex else {
        // 无 content_pattern：文件本身即命中（对齐 name 模式的输出形状）。
        return (vec![json!({ "path": path_str, "type": "name" })], false);
    };
    let counter = AtomicUsize::new(0);
    // 单文件无并行遍历，I/O 追踪交给 grep_file 内部（tracker 传 None，
    // O1 计时本就只在并行 walker 路径做跨线程累加，这里丢失的耗时归入 server 整体）。
    let results = grep_file(file, matcher, grep, grep.head_limit, &counter, None);
    let truncated = results.len() >= grep.head_limit;
    (results, truncated)
}

/// P1-12：在 grep-searcher 的**同一次扫描**内直接收集命中行及其前/后上下文，
/// 避免命中后再 `std::fs::read` 整文件进堆内存切片上下文（旧版 Content 模式的
/// O(file_size) 内存峰值来源）。grep-searcher 内部 mmap/读缓冲后即提供上下文行，
/// 本 Sink 仅做收集与 JSON 拼装。
///
/// 上下文行由 grep-searcher 在 `matched` 之前/之后分别以 `SinkContextKind::Before`
/// /`After` 推送给 `context`；相邻匹配会自动合并（第二个匹配的重叠行不再重复，
/// 对齐 native ripgrep 行为）。`after` 行保证在下一个 `matched` 或 `finish` 前 flush，
/// 不会丢失。
struct ContentSink<'a> {
    counter: &'a AtomicUsize,
    head_limit: usize,
    path: &'a Path,
    line_numbers: bool,
    /// 当前匹配之前的上下文行（grep-searcher 保证在 `matched` 前按从远到近顺序推送）。
    pending_before: Vec<(u64, String)>,
    /// 已完成的匹配结果（含 `contextAfter`，由后续 `context(After)` 回填）。
    results: Vec<Value>,
}

impl<'a> ContentSink<'a> {
    fn new(
        before: usize,
        _after: usize,
        counter: &'a AtomicUsize,
        head_limit: usize,
        path: &'a Path,
        line_numbers: bool,
    ) -> Self {
        Self {
            counter,
            head_limit,
            path,
            line_numbers,
            pending_before: Vec::with_capacity(before),
            results: Vec::new(),
        }
    }
}

impl<'a> Sink for ContentSink<'a> {
    type Error = io::Error;

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch) -> Result<bool, io::Error> {
        // 受全局 head_limit 约束早停（counter 跨文件共享）。
        if self.counter.load(Ordering::Relaxed) + self.results.len() >= self.head_limit {
            return Ok(false);
        }
        let ln = match mat.line_number() {
            Some(n) => n,
            // 理论上 SearcherBuilder 默认开启 line_number，不会走到这里；为稳健跳过本行。
            None => return Ok(true),
        };
        // mat.bytes() 含行终止符，与旧版 `sinks::Lossy` 给的 `line` 一致（保留尾换行）。
        let line = String::from_utf8_lossy(mat.bytes()).into_owned();
        let mut obj = json!({
            "path": self.path.to_string_lossy(),
            "type": "content",
            "line": line,
        });
        // 上下文行由 grep-searcher 在 `matched` 之前按从远到近推送，与旧版
        // `lines[idx-before..idx]`（从远到近）顺序一致。空数组不输出，省掉每条命中的固定开销。
        if !self.pending_before.is_empty() {
            obj["contextBefore"] = Value::Array(
                self.pending_before
                    .iter()
                    .map(|(_, t)| Value::String(t.clone()))
                    .collect(),
            );
        }
        if self.line_numbers {
            obj["lineNumber"] = json!(ln);
        }
        self.results.push(obj);
        self.pending_before.clear();
        Ok(true)
    }

    fn context(&mut self, _searcher: &Searcher, ctx: &SinkContext) -> Result<bool, io::Error> {
        let ln = ctx.line_number().unwrap_or(0);
        // 上下文行含行终止符，剥离之以对齐旧版 `.lines()`（不含尾换行）。
        let text = strip_line_term(String::from_utf8_lossy(ctx.bytes()).into_owned());
        match ctx.kind() {
            SinkContextKind::Before => {
                self.pending_before.push((ln, text));
            }
            SinkContextKind::After => {
                // `after` 行在下一个 `matched` 或 `finish` 前 flush，此刻 results 的最后一个
                // 元素正是它所属的匹配。
                // `contextAfter` 按需创建：没有后文行的命中不带这个字段。
                if let Some(last) = self.results.last_mut() {
                    let slot = last
                        .as_object_mut()
                        .expect("匹配结果总是对象")
                        .entry("contextAfter")
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if let Value::Array(arr) = slot {
                        arr.push(Value::String(text));
                    }
                }
            }
            SinkContextKind::Other => {}
        }
        Ok(true)
    }
}

/// 去掉尾随的单个行终止符（`\n` 或 `\r\n`），对齐 `str::lines()` 的剥离语义。
fn strip_line_term(mut s: String) -> String {
    if s.ends_with('\n') {
        s.pop();
        if s.ends_with('\r') {
            s.pop();
        }
    }
    s
}

/// 按 `grep.encoding` 构造 searcher：只有非 UTF-8 文件才转码，UTF-8 文件照旧按原始字节搜。
/// 这样 `encoding="gbk"` 在 UTF-8/GBK 混合目录（如 aier 老工程）里也不会把 UTF-8 文件解成乱码。
/// 未指定编码时不做任何额外 I/O，行为与旧版一致。
fn searcher_builder(path: &Path, grep: &GrepOptions) -> SearcherBuilder {
    let mut b = SearcherBuilder::new();
    b.binary_detection(BinaryDetection::quit(0));
    if let Some(enc) = grep.encoding {
        if enc != encoding_rs::UTF_8 && !looks_utf8(path) {
            if let Ok(e) = grep_searcher::Encoding::new(enc.name()) {
                b.encoding(Some(e));
            }
        }
    }
    b
}

/// 取前 8KB 判断是否合法 UTF-8；采样截在多字节字符中间不算非法。读失败按 UTF-8 处理（不转码）。
fn looks_utf8(path: &Path) -> bool {
    use std::io::Read;
    let mut buf = [0u8; 8192];
    let n = match std::fs::File::open(path).and_then(|mut f| f.read(&mut buf)) {
        Ok(n) => n,
        Err(_) => return true,
    };
    match std::str::from_utf8(&buf[..n]) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none(),
    }
}

/// 用 grep-searcher（ripgrep 同款引擎）对单文件做内容搜索。
///
/// 相较旧版「逐行 `BufReader.lines()` + `regex`」，本实现获得：
/// - **内存映射 + SIMD 行扫描 + 字面量预筛**（`grep_regex` 默认开启），大文件 2–5x 提速；
/// - **自动二进制检测**：含 NUL 的文件视为二进制直接跳过，对齐 native Grep（`--text` 默认关）；
/// - **非 UTF-8 鲁棒**：`Lossy` 解码（无效字节替换为 U+FFFD），GBK 等老工程源码不再被漏搜
///   （旧版 `read_to_string`/`lines()` 遇非 UTF-8 直接 `Err` 中断，导致整文件漏命中）。
///
/// 三模式：
/// - `FilesWithMatches`：命中第一行即停止扫描（早停）；
/// - `Count`：统计匹配行数（需扫完全文件）；
/// - `Content`：返回每个匹配行的行号/文本 + 前 `before`/后 `after` 行上下文。
fn grep_file(
    path: &Path,
    matcher: &grep_regex::RegexMatcher,
    grep: &GrepOptions,
    head_limit: usize,
    counter: &AtomicUsize,
    io_tracker: Option<&Arc<AtomicU64>>,
) -> Vec<Value> {
    match grep.output_mode {
        OutputMode::FilesWithMatches => {
            let mut searcher = searcher_builder(path, grep).build();
            let mut found = false;
            let res = searcher.search_path(
                matcher,
                path,
                sinks::Lossy(|_ln, _line| {
                    found = true;
                    Ok(false) // 命中即停
                }),
            );
            if res.is_err() || !found {
                return Vec::new();
            }
            vec![json!({ "path": path.to_string_lossy(), "type": "content" })]
        }
        OutputMode::Count => {
            let mut searcher = searcher_builder(path, grep).build();
            let mut count = 0usize;
            let res = searcher.search_path(
                matcher,
                path,
                sinks::Lossy(|_ln, _line| {
                    count += 1;
                    Ok(true)
                }),
            );
            if res.is_err() || count == 0 {
                return Vec::new();
            }
            vec![json!({
                "path": path.to_string_lossy(),
                "type": "content",
                "count": count,
            })]
        }
        OutputMode::Content => {
            // P1-12：用 grep-searcher 原生的 before/after context，在**同一次 mmap 扫描**
            // 内直接从它已读入/映射的缓冲提取命中行的上下文，彻底消除旧版「命中后再
            // `std::fs::read` 整文件进堆内存切片上下文」的 O(file_size) 内存峰值——大文件
            // 不再为取几行上下文而把整个文件读进内存。行为对齐 native ripgrep（相邻匹配
            // 自动合并上下文，第二个匹配不再重复前一个匹配的重叠行）。
            let mut searcher = searcher_builder(path, grep)
                .before_context(grep.before)
                .after_context(grep.after)
                .build();
            let mut sink = ContentSink::new(
                grep.before,
                grep.after,
                counter,
                head_limit,
                path,
                grep.line_numbers,
            );
            let t0 = std::time::Instant::now();
            let res = searcher.search_path(matcher, path, &mut sink);
            if let Some(tracker) = io_tracker {
                tracker.fetch_add(t0.elapsed().as_nanos() as u64, Ordering::Relaxed);
            }
            if res.is_err() || sink.results.is_empty() {
                return Vec::new();
            }
            sink.results
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_timeout_keeps_match_array_first() {
        let matches = json!([{ "path": "a.rs", "lineNumber": 12, "line": "example" }]);
        let blocks = search_result_blocks(matches.to_string(), Some(1000), true);
        assert_eq!(
            serde_json::from_str::<Value>(blocks[0]["text"].as_str().unwrap()).unwrap(),
            matches
        );
        assert!(blocks[1]["text"].as_str().unwrap().contains("结果不完整"));
    }

    #[test]
    fn text_budget_distinguishes_omitted_matches_from_no_matches() {
        let matches = [json!({
            "path": "a.rs", "lineNumber": 2, "line": "match",
            "contextBefore": ["x".repeat(MATCHES_BUDGET_CHARS)]
        })];
        let (body, omitted) = render_matches_text(&matches, MATCHES_BUDGET_CHARS);
        assert_eq!(omitted, 1);
        assert!(body.contains("超出返回预算"), "{body}");
        assert_eq!(render_matches_text(&[], MATCHES_BUDGET_CHARS).0, "无命中");
    }

    /// 默认纯文本形态：路径每个文件只写一次，命中 `行号:内容`，上下文 `行号-内容`，不带 JSON 键名与转义。
    #[test]
    fn text_render_groups_by_file_with_context_numbers() {
        let matches = vec![
            json!({ "path": "a/x.rs", "line": "fn one() {}\n", "lineNumber": 5,
                    "contextBefore": ["// a", "// b"], "contextAfter": ["// c"] }),
            json!({ "path": "a/x.rs", "line": "fn two() {}\n", "lineNumber": 20 }),
            json!({ "path": "a/y.rs", "line": "fn three() {}\r\n", "lineNumber": 1 }),
            json!("a/z.rs"),
            json!({ "path": "a/w.rs", "count": 3 }),
            json!({ "path": "a/bad.bin", "type": "skipped", "reason": "binary" }),
        ];
        let (out, omitted) = render_matches_text(&matches, MATCHES_BUDGET_CHARS);
        let want = "a/x.rs\n3-// a\n4-// b\n5:fn one() {}\n6-// c\n20:fn two() {}\na/y.rs\n1:fn three() {}\na/z.rs\na/w.rs:3\n⚠ a/bad.bin [skipped] binary";
        assert_eq!(out, want);
        assert!(!out.contains("\"path\""), "纯文本不应出现 JSON 键名");
        assert_eq!(omitted, 0);
        assert_eq!(render_matches_text(&[], MATCHES_BUDGET_CHARS).0, "无命中");
    }

    #[test]
    fn text_render_marks_clipped_line_with_original_length() {
        let m =
            vec![json!({ "path": "a.rs", "line": "abc…\n", "lineNumber": 2, "lineChars": 900 })];
        assert_eq!(
            render_matches_text(&m, MATCHES_BUDGET_CHARS).0,
            "a.rs\n2:abc… [整行 900 字符]"
        );
    }

    #[test]
    fn text_budget_counts_escaped_characters_and_keeps_context_whole() {
        let matches = [
            json!({ "path": "a.rs", "lineNumber": 1, "line": "第一行\n" }),
            json!({ "path": "a.rs", "lineNumber": 2, "line": "有\"引号\"和反斜杠\\\n",
                    "contextAfter": ["第三行"] }),
        ];
        let want = "a.rs\n1:第一行\n2:有\"引号\"和反斜杠\\\n3-第三行";
        let budget = wire_chars(want);
        assert_eq!(render_matches_text(&matches, budget), (want.into(), 0));
        assert_eq!(
            render_matches_text(&matches, budget - 1),
            ("a.rs\n1:第一行".into(), 1)
        );
    }

    #[tokio::test]
    async fn search_budget_uses_the_selected_output_format() {
        let (state, dir) = crate::mcp::tools::testutil::make_state(|_| {});
        let file = dir.join("some-long-directory/".repeat(8)).join("source.ts");
        let line = format!("needle{}\n", "x".repeat(300));
        touch(&file, &line.repeat(100));
        let args = json!({ "rootPath": file, "pattern": "needle", "maxResults": 101 });

        let text_result = handle(serde_json::from_value(args.clone()).unwrap(), &state)
            .await
            .unwrap();
        let text = text_result["content"][0]["text"].as_str().unwrap();
        assert_eq!(text.lines().count(), 101);
        assert!(text.ends_with(&format!("100:{}", line.trim_end())));
        assert!(wire_chars(&json!(text)) <= MATCHES_BUDGET_CHARS);
        assert_eq!(text_result["content"].as_array().unwrap().len(), 1);

        let mut json_args = args;
        json_args["format"] = json!("json");
        let json_result = handle(serde_json::from_value(json_args).unwrap(), &state)
            .await
            .unwrap();
        let body = json_result["content"][0]["text"].as_str().unwrap();
        let rows: Vec<Value> = serde_json::from_str(body).unwrap();
        assert!(!rows.is_empty() && rows.len() < 100);
        assert!(wire_chars(&Value::Array(rows)) <= MATCHES_BUDGET_CHARS);
        let note = json_result["content"][1]["text"].as_str().unwrap();
        assert!(
            note.contains("字符预算") && note.contains("结果不完整"),
            "{note}"
        );
    }
    use crate::mcp::tools::testutil::unique_subdir;
    use std::fs;

    /// 写文件（含父目录），方便造 fixture。
    fn touch(p: &Path, body: &str) {
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).expect("create_parent");
        }
        fs::write(p, body).expect("write fixture");
    }

    /// fixture：模拟一个 cc-bridge 用户项目根，包含：
    /// - 顶层 Cargo.toml / src/lib.rs（应被搜到）
    /// - .git/ 目录（应被 ignore 跳过）
    /// - build/.gitignore 含 target/ + build/target/x.txt（应被 ignore 跳过）
    /// - node_modules/foo.js（无 .gitignore 提及，仍被列出——这是用户源文件外的目录）
    fn build_fixture() -> std::path::PathBuf {
        let root = unique_subdir("fixture");
        touch(&root.join("Cargo.toml"), "[package]\nname=\"x\"\n");
        touch(&root.join("src/lib.rs"), "fn main(){}\n");
        touch(&root.join(".git/HEAD"), "ref: refs/heads/main\n");
        touch(&root.join("build/target/x.txt"), "should be ignored\n");
        touch(&root.join("build/.gitignore"), "target/\n");
        touch(&root.join("node_modules/foo.js"), "var x=1\n");
        touch(&root.join("docs/README.md"), "hello\n");
        root
    }

    fn collected_paths(matches: &[Value]) -> Vec<String> {
        matches
            .iter()
            .map(|m| {
                m.get("path")
                    .and_then(|p| p.as_str())
                    .unwrap_or("")
                    .to_string()
            })
            .collect()
    }

    /// P6-3 测试辅助：用 grep-searcher 的 RegexMatcher 替换旧版 regex::Regex，
    /// 对齐生产代码（search_files 内容搜索已切到 grep_regex::RegexMatcher）。
    fn matcher(p: &str) -> grep_regex::RegexMatcher {
        grep_regex::RegexMatcherBuilder::new()
            .build(p)
            .expect("test pattern should compile")
    }
    fn matcher_ci(p: &str, ci: bool) -> grep_regex::RegexMatcher {
        grep_regex::RegexMatcherBuilder::new()
            .case_insensitive(ci)
            .build(p)
            .expect("test pattern should compile")
    }

    #[test]
    fn skips_dot_git_even_with_hidden_false() {
        // D 组 P4-2 行为变更：默认隐藏 .git 是用 OverrideBuilder add("!.git") 强排除。
        // 旧版（手写 walker + 不主动过滤 .git）会返回 .git/HEAD 作为结果。
        let root = build_fixture();
        let matches = walk_search_blocking(&root, None, None, &GrepOptions::default(), 1_000_000);
        let paths = collected_paths(&matches);

        // 检查含 "/.git/" 或以 "/.git" 结尾的路径不应出现（不能简单 contains(".git")，
        // 因为 build/.gitignore 含 ".git" 字面但本身应在结果里——它不是被排除的对象）。
        let dot_git_paths: Vec<&String> = paths
            .iter()
            .filter(|p| {
                let normalized = p.replace('\\', "/");
                normalized.contains("/.git/") || normalized.ends_with("/.git")
            })
            .collect();
        assert!(
            dot_git_paths.is_empty(),
            ".git/ 内容不应被遍历到，结果含：{dot_git_paths:?}"
        );
        // 顶上还能找到 Cargo.toml
        assert!(
            paths.iter().any(|p| p.ends_with("Cargo.toml")),
            "应找到 Cargo.toml，结果：{paths:?}"
        );
        // build/target/x.txt 被 .gitignore 排除
        assert!(
            !paths.iter().any(|p| p.contains("build/target")),
            "build/.gitignore 应排除 target/，结果：{paths:?}"
        );
    }

    #[test]
    fn glob_recursive_matches_nested_paths() {
        // 旧版 glob_to_regex 不支持 '**' → `**/*.toml` 实际只匹配当前目录的 *.toml，
        // 嵌套的会被漏掉。这是 D 组 P4-2 的关键修复点之一。
        let root = build_fixture();
        // Cargo.toml 在根；fixture 里 Cargo.toml 一份即可，足以证明单级。
        // 加一个深层 toml 来验证 ** 跨目录匹配。
        touch(
            &root.join("deep/nested/dir/Cargo.toml"),
            "[package]\nname=\"y\"\n",
        );

        let matcher = compile_glob("**/*.toml").expect("**/*.toml is valid");
        let matches = walk_search_blocking(
            &root,
            Some(&matcher),
            None,
            &GrepOptions::default(),
            1_000_000,
        );
        let paths = collected_paths(&matches);

        // 两层 toml 都该匹配到
        assert!(
            paths.iter().any(|p| p.ends_with("Cargo.toml")),
            "顶层 Cargo.toml 应匹配，结果：{paths:?}"
        );
        assert!(
            paths
                .iter()
                .any(|p| p.contains("deep") && p.ends_with("Cargo.toml")),
            "嵌套 Cargo.toml 应匹配（** 跨目录生效），结果：{paths:?}"
        );
    }

    #[test]
    fn content_pattern_finds_substring_in_line() {
        // 旧手写版就走 regex.is_match(line)；新 walk 走 ignore crate 但内容匹配逻辑未变。
        // 这条测试专盯 walker 接入后内容匹配仍正常。
        let root = build_fixture();
        // fixture 里 src/lib.rs 含 "fn main"
        let re = matcher("fn main");
        let matches =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        assert!(!matches.is_empty(), "应至少命中 1 行 fn main");
        let m = &matches[0];
        assert_eq!(m.get("type").and_then(|t| t.as_str()), Some("content"));
        assert_eq!(m.get("lineNumber").and_then(|n| n.as_u64()), Some(1));
    }

    #[test]
    fn case_insensitive_content_match() {
        let root = build_fixture();
        // docs/README.md 含 "hello"（小写）。大小写敏感正则 "HELLO" 不应命中；
        // 大小写不敏感正则应命中（case_insensitive 通过 RegexBuilder 应用到正则本身）。
        let sensitive = matcher_ci("HELLO", false);
        let sensitive_matches = walk_search_blocking(
            &root,
            None,
            Some(&sensitive),
            &GrepOptions::default(),
            1_000_000,
        );
        assert!(
            sensitive_matches.is_empty(),
            "大小写敏感，HELLO 不应匹配 hello，结果：{sensitive_matches:?}"
        );

        let ci = matcher_ci("HELLO", true);
        let ci_matches =
            walk_search_blocking(&root, None, Some(&ci), &GrepOptions::default(), 1_000_000);
        assert!(
            !ci_matches.is_empty(),
            "大小写不敏感应匹配 hello，结果：{ci_matches:?}"
        );
    }

    /// 回归：中文 pattern 在 GBK 文件里曾静默返回空。传 encoding=gbk 后应命中 GBK 文件，
    /// 且同目录的 UTF-8 文件不被转码、照样命中（混合编码目录）。
    #[test]
    fn encoding_gbk_matches_cjk_in_mixed_dir() {
        let root = unique_subdir("enc_gbk");
        let (gbk, _, _) = encoding_rs::GBK.encode("// 注释\nString s = \"爱尔医院\";\n");
        fs::write(root.join("a_gbk.java"), &gbk).unwrap();
        touch(&root.join("b_utf8.java"), "String t = \"爱尔医院\";\n");
        let re = matcher("医院");

        let plain =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        assert_eq!(plain.len(), 1, "不传编码只能命中 UTF-8 文件：{plain:?}");

        let opts = GrepOptions {
            encoding: Some(encoding_rs::GBK),
            ..Default::default()
        };
        let hits = walk_search_blocking(&root, None, Some(&re), &opts, 1_000_000);
        let paths = collected_paths(&hits);
        assert_eq!(hits.len(), 2, "两个文件都应命中：{hits:?}");
        assert!(paths.iter().any(|p| p.ends_with("a_gbk.java")), "{paths:?}");
        assert!(
            paths.iter().any(|p| p.ends_with("b_utf8.java")),
            "{paths:?}"
        );
        let gbk_line = hits
            .iter()
            .find(|m| m["path"].as_str().unwrap_or("").ends_with("a_gbk.java"))
            .and_then(|m| m["line"].as_str())
            .unwrap_or("");
        assert!(
            gbk_line.contains("爱尔医院"),
            "GBK 行应转码为正常中文：{gbk_line:?}"
        );
    }

    #[test]
    fn output_mode_files_with_matches_omits_line_detail() {
        let root = build_fixture();
        let re = matcher("hello");
        let opts = GrepOptions {
            output_mode: OutputMode::FilesWithMatches,
            ..Default::default()
        };
        let matches = walk_search_blocking(&root, None, Some(&re), &opts, 1_000_000);
        assert!(!matches.is_empty(), "应至少命中一个文件");
        for m in &matches {
            assert!(
                m.get("lineNumber").is_none(),
                "files_with_matches 不应含 lineNumber，实际：{m}"
            );
            assert!(
                m.get("line").is_none(),
                "files_with_matches 不应含 line，实际：{m}"
            );
            assert_eq!(m.get("type").and_then(|t| t.as_str()), Some("content"));
        }
    }

    #[test]
    fn output_mode_count_returns_count() {
        let root = build_fixture();
        // docs/README.md 重写含 3 行 hello，验证 count。
        touch(&root.join("docs/README.md"), "hello\nhello\nhello\n");
        let re = matcher("hello");
        let opts = GrepOptions {
            output_mode: OutputMode::Count,
            ..Default::default()
        };
        let matches = walk_search_blocking(&root, None, Some(&re), &opts, 1_000_000);
        assert!(!matches.is_empty(), "应至少命中一个文件");
        for m in &matches {
            let c = m.get("count").and_then(|c| c.as_u64()).expect("count 字段");
            assert!(c > 0, "count 应 > 0，实际：{c}");
        }
    }

    #[test]
    fn content_search_truncates_at_head_limit() {
        // ④ 前置验证：content 模式在达到 head_limit 时 walker 精确标记 truncated=true。
        // 并行 walker 的 head_limit 是软上限（结果数可能略多/略少于 limit），故断言
        // 精确的 truncated 标志，而非结果数 == limit。
        let root = unique_subdir("trunc_content");
        for i in 0..20u32 {
            touch(&root.join(format!("f{i}.rs")), "fn marker() {}\n");
        }
        let re = matcher("marker");
        let opts = GrepOptions {
            head_limit: 5,
            ..Default::default()
        };
        let (matches, truncated, _) = walk_search_blocking_tracked(WalkSpec {
            root: &root,
            name_matcher: None,
            content_regex: Some(&re),
            grep: &opts,
            max_file_size: 1_000_000,
            allowed_extensions: &[],
            io_tracker: None,
            deadline: None, // 这条测的是 head_limit 截断，墙钟不该干扰断言
        });
        assert!(
            truncated,
            "content 模式应在 head_limit=5 触发截断标记，结果数：{}",
            matches.len()
        );
        assert!(
            !matches.is_empty(),
            "截断时也应至少返回部分结果，实际：{matches:?}"
        );
    }

    #[test]
    fn name_search_truncates_at_head_limit() {
        // name 模式同样受 head_limit 约束，触发 walker 的 truncated 标记（handle 据此判断截断）。
        let root = unique_subdir("trunc_name");
        for i in 0..20u32 {
            touch(&root.join(format!("f{i}.txt")), "MATCH\n");
        }
        let glob = globset::Glob::new("*.txt").unwrap().compile_matcher();
        let opts = GrepOptions {
            head_limit: 5,
            ..Default::default()
        };
        let (matches, truncated, _) = walk_search_blocking_tracked(WalkSpec {
            root: &root,
            name_matcher: Some(&glob),
            content_regex: None,
            grep: &opts,
            max_file_size: 1_000_000,
            allowed_extensions: &[],
            io_tracker: None,
            deadline: None, // 同上
        });
        assert!(
            truncated,
            "name 模式应在 head_limit=5 触发截断标记，结果数：{}",
            matches.len()
        );
    }

    #[test]
    fn search_within_limit_is_not_truncated() {
        // 反向验证：命中数明显小于 head_limit 时 truncated 应为 false（结果完整）。
        let root = unique_subdir("no_trunc");
        for i in 0..3u32 {
            touch(&root.join(format!("f{i}.rs")), "fn marker() {}\n");
        }
        let re = matcher("marker");
        let opts = GrepOptions {
            head_limit: 100,
            ..Default::default()
        };
        let (matches, truncated, _) = walk_search_blocking_tracked(WalkSpec {
            root: &root,
            name_matcher: None,
            content_regex: Some(&re),
            grep: &opts,
            max_file_size: 1_000_000,
            allowed_extensions: &[],
            io_tracker: None,
            deadline: None, // 这条测的是 head_limit 截断，墙钟不该干扰断言
        });
        assert!(!truncated, "命中数(3) < head_limit(100) 不应标记截断");
        assert_eq!(matches.len(), 3, "应返回全部 3 条，结果：{matches:?}");
    }

    #[test]
    fn context_before_after_is_configurable() {
        let root = unique_subdir("ctx");
        touch(&root.join("f.txt"), "L1\nL2\nL3\nMATCH\nL5\nL6\nL7\n");
        let re = matcher("MATCH");
        let opts = GrepOptions {
            before: 1,
            after: 1,
            line_numbers: false,
            ..Default::default()
        };
        let matches = walk_search_blocking(&root, None, Some(&re), &opts, 1_000_000);
        assert_eq!(matches.len(), 1, "应恰好 1 个匹配，实际：{matches:?}");
        let m = &matches[0];
        assert_eq!(
            m.get("lineNumber"),
            None,
            "line_numbers=false 不应含 lineNumber"
        );
        let before: Vec<String> = m
            .get("contextBefore")
            .and_then(|v| v.as_array())
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect();
        let after: Vec<String> = m
            .get("contextAfter")
            .and_then(|v| v.as_array())
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap().to_string())
            .collect();
        assert_eq!(before, vec!["L3".to_string()], "before=1 应仅含 L3");
        assert_eq!(after, vec!["L5".to_string()], "after=1 应仅含 L5");
    }

    #[test]
    fn no_context_omits_empty_context_fields() {
        let root = unique_subdir("ctx0");
        touch(&root.join("f.txt"), "L1\nMATCH\nL3\n");
        let re = matcher("MATCH");
        let opts = GrepOptions {
            before: 0,
            after: 0,
            ..Default::default()
        };
        let matches = walk_search_blocking(&root, None, Some(&re), &opts, 1_000_000);
        assert_eq!(matches.len(), 1, "应恰好 1 个匹配，实际：{matches:?}");
        assert!(
            matches[0].get("contextBefore").is_none(),
            "无上下文时不应输出 contextBefore"
        );
        assert!(
            matches[0].get("contextAfter").is_none(),
            "无上下文时不应输出 contextAfter"
        );
    }

    /// `#[schema(...)]` 标注进入 inputSchema；没标的字段形状不变。
    #[test]
    fn schema_carries_param_descriptions_and_enums() {
        let s = SearchFilesArgs::schema();
        let p = &s["properties"];
        assert_eq!(
            p["outputMode"]["enum"],
            json!(["content", "files_with_matches", "count"])
        );
        assert!(p["outputMode"]["description"].is_string());
        assert!(p["deadlineMs"]["description"]
            .as_str()
            .unwrap()
            .contains("20000"));
        assert_eq!(
            p["rootPath"],
            json!({ "type": "string" }),
            "未标注字段不应多出任何东西"
        );
    }

    #[test]
    fn compact_matches_shrinks_only_presentation() {
        let out = compact_matches(
            vec![
                json!({ "path": "D:\\a\\b.rs", "type": "content" }),
                json!({ "path": "D:\\a\\c.rs", "type": "content", "line": "x\n", "lineNumber": 3 }),
                json!({ "path": "D:\\a\\d.rs", "type": "name" }),
                json!({ "path": "D:\\a\\e.bin", "type": "skipped", "reason": "binary" }),
                json!({ "path": "D:\\a\\f.rs", "type": "content", "count": 2 }),
            ],
            true,
        );
        assert_eq!(out[0], json!("D:/a/b.rs"), "只剩路径的压成字符串");
        assert_eq!(
            out[1],
            json!({ "path": "D:/a/c.rs", "line": "x\n", "lineNumber": 3 })
        );
        assert_eq!(out[2], json!("D:/a/d.rs"));
        assert_eq!(
            out[3],
            json!({ "path": "D:/a/e.bin", "type": "skipped", "reason": "binary" }),
            "skipped 必须保留 type"
        );
        assert_eq!(out[4], json!({ "path": "D:/a/f.rs", "count": 2 }));

        // 非 Windows：反斜杠是合法文件名字符，不替换。
        let out = compact_matches(vec![json!({ "path": "/x/a\\b", "type": "name" })], false);
        assert_eq!(out[0], json!("/x/a\\b"));
    }

    #[test]
    fn context_defaults_to_zero() {
        assert_eq!(clamp_context(None), (0, None));
    }

    #[test]
    fn truncation_note_is_one_consistent_message() {
        // 完整：不出说明；条数上限被压低但没截到，也不提。
        assert_eq!(truncation_note(10, 50, false, 0, None), None);
        assert_eq!(truncation_note(10, 1000, false, 0, Some(20_000)), None);
        // 两种截断同时发生：合成一条，数字自洽。
        let n = truncation_note(246, 1000, true, 754, Some(20_000)).unwrap();
        assert!(n.starts_with("结果不完整：列出 246 条"), "{n}");
        assert!(
            n.contains("省略了后面 754 条") && n.contains("条数上限 1000"),
            "{n}"
        );
        assert!(n.contains("20000 已压到 1000"), "{n}");
        // 只是到了条数上限
        let n = truncation_note(50, 50, true, 0, None).unwrap();
        assert!(n.contains("条数上限 50") && !n.contains("预算"), "{n}");
        // 只是超出字符预算
        let n = truncation_note(30, 50, false, 20, None).unwrap();
        assert!(
            n.contains("省略了后面 20 条") && !n.contains("条数上限"),
            "{n}"
        );
    }

    #[test]
    fn head_limit_is_capped_with_original_reported() {
        assert_eq!(clamp_head_limit(50), (50, None));
        assert_eq!(clamp_head_limit(20_000), (MAX_HEAD_LIMIT, Some(20_000)));
    }

    #[test]
    fn clip_line_keeps_window_around_match() {
        let re = regex::Regex::new("NEEDLE").unwrap();
        // 短行不动
        assert_eq!(clip_line("short NEEDLE", Some(&re)), None);
        // 命中点在中间：两侧都有 …，且保留命中文本
        let line = format!("{}NEEDLE{}", "中".repeat(3000), "b".repeat(3000));
        let out = clip_line(&line, Some(&re)).unwrap();
        assert!(out.contains("NEEDLE"));
        assert!(out.starts_with('…') && out.ends_with('…'));
        assert_eq!(out.chars().count(), MAX_LINE_CHARS + 2);
        // 命中点靠行尾：窗口贴到行尾，尾部不加 …
        let line = format!("{}NEEDLE", "a".repeat(3000));
        let out = clip_line(&line, Some(&re)).unwrap();
        assert!(out.ends_with("NEEDLE") && out.starts_with('…'));
        // 没有定位正则：从行首截
        let out = clip_line(&"x".repeat(1000), None).unwrap();
        assert!(!out.starts_with('…') && out.ends_with('…'));
    }

    #[test]
    fn clip_long_lines_marks_match_and_clips_context() {
        let long = "y".repeat(2000);
        let mut matches = vec![
            json!({ "path": "a", "line": long, "contextBefore": [long], "lineNumber": 1 }),
            json!({ "path": "b", "line": "ok\n", "lineNumber": 2 }),
            json!("c"),
        ];
        assert_eq!(clip_long_lines(&mut matches, None), 1);
        assert_eq!(matches[0]["lineChars"], json!(2000));
        assert!(matches[0]["line"].as_str().unwrap().chars().count() <= MAX_LINE_CHARS + 2);
        assert!(matches[0]["contextBefore"][0]
            .as_str()
            .unwrap()
            .ends_with('…'));
        assert!(matches[1].get("lineChars").is_none());
    }

    #[test]
    fn budget_keeps_whole_entries_and_reports_omitted() {
        let mut matches: Vec<Value> = (0..1000)
            .map(|i| json!({ "path": format!("D:/p/{i}.rs"), "line": "z".repeat(80) }))
            .collect();
        let omitted = apply_json_budget(&mut matches, 5_000);
        assert!(omitted > 0 && !matches.is_empty());
        assert_eq!(matches.len() + omitted, 1000);
        assert!(wire_chars(&Value::Array(matches.clone())) <= 5_000);
        // 预算充足时一条不丢
        let mut small = vec![json!("a"), json!("b")];
        assert_eq!(apply_json_budget(&mut small, MATCHES_BUDGET_CHARS), 0);
        assert_eq!(small.len(), 2);
    }
    /// 受控基准（默认 ignore，避免拖慢常规 `cargo test`）：复现 P6-1 真实最坏场景——
    /// 一个「没有 .gitignore 挡住构建目录」的项目根，含大量 target/ 构建产物。
    /// 旧串行版会整盘扫进 target/；新并行版强制排除 target/ 只扫源码。手动运行：
    /// `cargo test --lib bench_walk_real_project_timing -- --ignored --nocapture`
    #[test]
    fn binary_file_is_skipped_like_native_grep() {
        // P6-3：grep-searcher 默认二进制检测（quit(0)）让含 NUL 的文件被跳过，
        // 对齐 native Grep（--text 默认关）。旧版 BufReader.lines() 会把含 NUL 的
        // 文件当普通文本扫，可能被误匹配；新行为应整文件跳过。
        let root = build_fixture();
        let bin = root.join("assets/blob.bin");
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        // 以 NUL 开头 + 后面跟一个可匹配串：NUL 在前，整个文件应被跳过。
        fs::write(bin, [0x00, b'w', b'o', b'r', b'l', b'd']).unwrap();
        let re = matcher("world");
        let matches =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        assert!(
            !collected_paths(&matches)
                .iter()
                .any(|p| p.ends_with("blob.bin")),
            "含 NUL 的二进制文件应被跳过，结果：{:?}",
            collected_paths(&matches)
        );
    }

    #[test]
    fn gbk_file_searchable_not_skipped() {
        // P6-3 修复的隐藏 bug：旧版 read_to_string 遇非 UTF-8 字节直接 Err 中断，
        // GBK 等老工程源码被整文件漏搜。grep-searcher 的 Lossy 解码 + Content 模式
        // 的 from_utf8_lossy 取上下文，使 ASCII pattern 在 GBK 文件里也能命中。
        let root = build_fixture();
        let gbk = root.join("legacy/old.java");
        fs::create_dir_all(gbk.parent().unwrap()).unwrap();
        // 含非 UTF-8 字节（0x81 0x40）串接 ASCII 串 "MATCH"，模拟 GBK 老文件。
        fs::write(
            gbk,
            [
                0x81, 0x40, b' ', b'p', b'r', b'i', b'v', b'a', b't', b'e', b' ', b'M', b'A', b'T',
                b'C', b'H', b' ', 0x82, 0x40,
            ],
        )
        .unwrap();
        let re = matcher("MATCH");
        let matches =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        assert!(
            collected_paths(&matches)
                .iter()
                .any(|p| p.ends_with("old.java")),
            "GBK 文件应被搜到（修复漏搜），结果：{:?}",
            collected_paths(&matches)
        );
    }

    #[test]
    #[ignore]
    fn bench_walk_real_project_timing() {
        let root = unique_subdir("bench_big");
        // 100 个源码文件
        for i in 0..100u32 {
            touch(&root.join(format!("src/file_{i}.rs")), "fn main() {}\n");
        }
        // 2900 个构建产物（target/），**不写 .gitignore**，模拟搜索根没恰好挡住 target
        for i in 0..2900u32 {
            touch(&root.join(format!("target/obj_{i}.o")), "binary junk\n");
        }

        // 对照 A（新，P6-1）：并行遍历 + 强制排除 target/node_modules/.git
        let t0 = std::time::Instant::now();
        let all = walk_search_blocking(&root, None, None, &GrepOptions::default(), 1_000_000);
        let d_all = t0.elapsed();

        // 对照 B（旧，P6-1 前）：串行 build()、不排除构建目录
        let t1 = std::time::Instant::now();
        let mut legacy_count = 0usize;
        for e in ignore::WalkBuilder::new(&root).build().flatten() {
            if e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                legacy_count += 1;
            }
        }
        let d_legacy = t1.elapsed();

        // 内容搜索（新 P6-1）：在源码里搜 "fn "
        let re = matcher("fn ");
        let t2 = std::time::Instant::now();
        let content =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        let d_content = t2.elapsed();

        println!("BENCH synthetic project (100 src + 2900 target, no .gitignore)");
        println!(
            "  [新 P6-1]  遍历(并行+强制排除): {} files in {:.1?}",
            all.len(),
            d_all
        );
        println!(
            "  [旧 前]    串行遍历(不排除构建目录): {} files in {:.1?}",
            legacy_count, d_legacy
        );
        println!(
            "  [新 P6-1]  内容搜索 'fn ': {} matches in {:.1?}",
            content.len(),
            d_content
        );
        let speedup = d_legacy.as_secs_f64() / d_all.as_secs_f64().max(1e-6);
        println!("  => 遍历速度约提升 {:.1}x", speedup);

        // 真实对照：若本机 desktop/target 存在（真实 Rust 构建目录，几千大文件），
        // 演示「旧版不强制排除」会扫进多少、多久——新版因强制排除根本不扫。
        let real_target = std::path::Path::new(
            "C:/Users/19145/Downloads/10.0.19.194/202607071638/cc-bridge/desktop/target",
        );
        if real_target.exists() {
            let t3 = std::time::Instant::now();
            let mut real_n = 0usize;
            for e in ignore::WalkBuilder::new(real_target).build().flatten() {
                if e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    real_n += 1;
                }
            }
            let d_real = t3.elapsed();
            println!(
                "  [真实 desktop/target] 旧串行扫(新版已强制排除,不扫): {} files in {:.1?}",
                real_n, d_real
            );
        }
    }

    #[test]
    fn force_excludes_build_dirs_without_gitignore() {
        // P6-1：即使根目录没有 .gitignore 挡住，target/ 与 node_modules/ 也应被强制
        // 排除，避免把构建产物整盘扫进去（审计日志里 search_files 最坏长尾的来源）。
        let root = unique_subdir("force_exclude");
        touch(
            &root.join("src/main.rs"),
            "fn search_target(){}
",
        );
        touch(
            &root.join("target/big.o"),
            "search_target should not match
",
        );
        touch(
            &root.join("node_modules/dep.js"),
            "search_target should not match
",
        );
        let re = matcher("search_target");
        let matches =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        let paths = collected_paths(&matches);
        // Windows 路径用反斜杠，断言用正斜杠比较需先归一化（与 skips_dot_git 测试一致）。
        let norm: Vec<String> = paths.iter().map(|p| p.replace('\\', "/")).collect();
        assert!(
            norm.iter().any(|p| p.ends_with("src/main.rs")),
            "应找到 src/main.rs，结果：{paths:?}"
        );
        assert!(
            !norm.iter().any(|p| p.contains("target/")),
            "target/ 应被强制排除，结果：{paths:?}"
        );
        assert!(
            !norm.iter().any(|p| p.contains("node_modules/")),
            "node_modules/ 应被强制排除，结果：{paths:?}"
        );
    }

    #[test]
    fn force_excludes_vcs_dirs_without_gitignore() {
        // P6-2：.svn/.hg/.bzr 三类 VCS 元数据目录应被强制排除（对齐 native Claude
        // Code 底层 ripgrep 的默认 VCS 名单），即使根目录没有 .gitignore 挡住。
        // 老 SVN/Hg 工程里成千上万的 .svn-base 等元数据文件不应进搜索结果。
        let root = unique_subdir("force_exclude_vcs");
        touch(&root.join("src/main.rs"), "fn vcs_marker(){}\n");
        touch(
            &root.join(".svn/text-base/main.rs.svn-base"),
            "vcs_marker should not match\n",
        );
        touch(
            &root.join(".hg/store/data.i"),
            "vcs_marker should not match\n",
        );
        touch(
            &root.join(".bzr/checkout/dirstate"),
            "vcs_marker should not match\n",
        );
        let re = matcher("vcs_marker");
        let matches =
            walk_search_blocking(&root, None, Some(&re), &GrepOptions::default(), 1_000_000);
        let paths = collected_paths(&matches);
        let norm: Vec<String> = paths.iter().map(|p| p.replace('\\', "/")).collect();
        assert!(
            norm.iter().any(|p| p.ends_with("src/main.rs")),
            "应找到 src/main.rs，结果：{paths:?}"
        );
        assert!(
            !norm.iter().any(|p| p.contains("/.svn/")),
            ".svn/ 应被强制排除，结果：{paths:?}"
        );
        assert!(
            !norm.iter().any(|p| p.contains("/.hg/")),
            ".hg/ 应被强制排除，结果：{paths:?}"
        );
        assert!(
            !norm.iter().any(|p| p.contains("/.bzr/")),
            ".bzr/ 应被强制排除，结果：{paths:?}"
        );
    }

    #[test]
    fn name_matches_sorted_by_mtime_desc_and_strip_internal_field() {
        // P6-2：name 模式结果按修改时间「倒序」（最近修改优先，对齐 native Glob），
        // 且内部排序字段 _mtime 不应泄漏到对外 JSON 结果。
        use std::thread::sleep;
        use std::time::Duration;
        let root = unique_subdir("mtime_sort");
        touch(&root.join("a.txt"), "1\n");
        sleep(Duration::from_millis(20));
        touch(&root.join("b.txt"), "2\n");
        sleep(Duration::from_millis(20));
        touch(&root.join("c.txt"), "3\n"); // 最新修改
        let glob = globset::Glob::new("*.txt").unwrap().compile_matcher();
        let matches =
            walk_search_blocking(&root, Some(&glob), None, &GrepOptions::default(), 1_000_000);
        assert_eq!(matches.len(), 3, "应找到 3 个 txt，结果：{matches:?}");
        let first = matches[0]
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap()
            .replace('\\', "/");
        assert!(
            first.ends_with("c.txt"),
            "最近修改的 c.txt 应排最前，实际：{matches:?}"
        );
        assert!(
            matches.iter().all(|m| m.get("_mtime").is_none()),
            "内部 _mtime 字段不应出现在对外结果里：{matches:?}"
        );
    }

    /// D 类容错：客户端按 native Grep 词汇发 `path`/`pattern` 也能解析（审计实锤 2 例）。
    /// 注意 serde 语义：主名与别名**同时出现会报 duplicate field**——这只影响
    /// 两种词汇混发的病态客户端，各发其一都正常。
    #[test]
    fn aliases_accept_native_grep_vocab() {
        let a: SearchFilesArgs = serde_json::from_value(json!({
            "path": "C:\\work\\aier\\newar\\src",
            "pattern": "class EyeComBGWorkPlugin",
            "outputMode": "files_with_matches"
        }))
        .expect("path/pattern 别名应被接受");
        assert_eq!(a.root_path, "C:\\work\\aier\\newar\\src");
        assert_eq!(
            a.content_pattern.as_deref(),
            Some("class EyeComBGWorkPlugin")
        );
        // 正规字段名不受影响。
        let b: SearchFilesArgs = serde_json::from_value(json!({
            "rootPath": "C:\\x",
            "contentPattern": "a"
        }))
        .expect("正规字段名应继续工作");
        assert_eq!(b.root_path, "C:\\x");
        assert_eq!(b.content_pattern.as_deref(), Some("a"));
    }

    /// C 类容错：rootPath 指向文件 → 单文件搜索命中。
    #[test]
    fn single_file_mode_searches_that_file() {
        let dir = unique_subdir("single-file");
        let f = dir.join("needle.txt");
        touch(&f, "hello world\nfindme 42\nother line\n");
        let grep = GrepOptions::default();
        let (matches, truncated) = search_single_file_blocking(
            &f,
            Some(&matcher("findme")),
            &grep,
            1_000_000,
            &[], // 空白名单放行（与 walk 测试同语义）
        );
        assert!(!truncated);
        assert_eq!(matches.len(), 1, "应命中 1 行：{matches:?}");
        assert!(collected_paths(&matches)[0].ends_with("needle.txt"));
    }

    /// 单文件 + 无 content_pattern：文件本身即 name 命中。
    #[test]
    fn single_file_mode_without_content_pattern_lists_file_itself() {
        let dir = unique_subdir("single-file-name");
        let f = dir.join("justme.txt");
        touch(&f, "anything\n");
        let (matches, truncated) =
            search_single_file_blocking(&f, None, &GrepOptions::default(), 1_000_000, &[]);
        assert!(!truncated);
        assert_eq!(matches.len(), 1);
        assert_eq!(
            matches[0].get("type").and_then(|v| v.as_str()),
            Some("name")
        );
    }

    /// 单文件模式的扩展名白名单必须生效（H6：否则单文件模式可绕过白名单读敏感文件）。
    #[test]
    fn single_file_mode_enforces_extension_whitelist() {
        let dir = unique_subdir("single-file-ext");
        let f = dir.join("secret.env");
        touch(&f, "TOKEN=xyz\n");
        let (matches, _) = search_single_file_blocking(
            &f,
            Some(&matcher("TOKEN")),
            &GrepOptions::default(),
            1_000_000,
            &["rs".to_string(), "toml".to_string()],
        );
        assert_eq!(matches.len(), 1);
        assert_eq!(
            matches[0].get("type").and_then(|v| v.as_str()),
            Some("skipped"),
            "白名单外扩展名不得返回内容，应返回 skipped 说明块"
        );
        assert!(matches[0].get("reason").is_some());
    }

    /// 单文件模式的大小上限必须生效。
    #[test]
    fn single_file_mode_enforces_max_file_size() {
        let dir = unique_subdir("single-file-size");
        let f = dir.join("big.txt");
        touch(&f, "findme\n"); // 7 字节
        let (matches, _) = search_single_file_blocking(
            &f,
            Some(&matcher("findme")),
            &GrepOptions::default(),
            1, // 上限 1 字节：非空文件必超限
            &[],
        );
        assert_eq!(
            matches[0].get("type").and_then(|v| v.as_str()),
            Some("skipped"),
            "超限文件不得返回内容：{matches:?}"
        );
        assert!(matches[0].get("reason").is_some());
    }

    /// 软超时必须**早停并置位 timed_out**，而不是扫完再丢。
    ///
    /// 用 `Duration::ZERO` 让第一个 entry 就判定到期：这条断言「到期即 Quit」这个语义，
    /// 而不是「多少秒搜完」——后者是墙钟，在 CI 上不可靠。
    ///
    /// 🔴 顺带钉住 `truncated` 与 `timed_out` 是**两个不同的位**：超时不是「命中太多被截断」，
    /// 两者的补救方式完全不同（前者缩小范围/放宽时限，后者调大 maxResults），
    /// 混成一个位就会给出错误的下一步建议。
    #[test]
    fn deadline_quits_early_and_sets_timed_out() {
        let root = build_fixture();
        let re = matcher("fn main");
        let (matches, truncated, timed_out) = walk_search_blocking_tracked(WalkSpec {
            root: &root,
            name_matcher: None,
            content_regex: Some(&re),
            grep: &GrepOptions::default(),
            max_file_size: 1_000_000,
            allowed_extensions: &[],
            io_tracker: None,
            deadline: Some(Duration::ZERO),
        });
        assert!(timed_out, "到期必须置位 timed_out");
        assert!(matches.is_empty(), "到期即停，不应再收结果");
        assert!(!truncated, "超时不应冒充 head_limit 截断");
    }

    /// 不传 deadline（None）时行为与改动前完全一致：扫完、不置位。
    #[test]
    fn no_deadline_scans_to_completion() {
        let root = build_fixture();
        let re = matcher("fn main");
        let (matches, truncated, timed_out) = walk_search_blocking_tracked(WalkSpec {
            root: &root,
            name_matcher: None,
            content_regex: Some(&re),
            grep: &GrepOptions::default(),
            max_file_size: 1_000_000,
            allowed_extensions: &[],
            io_tracker: None,
            deadline: None,
        });
        assert!(!timed_out, "不限时不得置位 timed_out");
        assert!(!truncated);
        assert!(!matches.is_empty(), "fixture 里应有 fn main");
    }
}
