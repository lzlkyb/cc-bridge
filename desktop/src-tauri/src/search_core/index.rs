//! Phase 1/2 索引原型：文件清单 + 内容 trigram 倒排。
//!
//! 目标不是直接接生产，而是用同一份夹具做「扫描 vs 索引」的 A/B：证明收益是否
//! 达到方案里的止损线，再决定是否投入磁盘索引/增量/并发。当前约束：
//!
//! - 内存索引，构建时一次性遍历；不做 base/overlay、不做增量、不做并发刷新。
//! - 名字查询只读清单；内容查询用 HIR 规划器抽取必须字面量，trigram 取候选，
//!   最后仍用生产的 `search_single_file_blocking` 精确验证（不存正文）。
//! - 任何规划失败 / 候选过宽 / 索引根不一致都回退到 `scan()`，语义与现有搜索一致。
//!
//! 因此这里测出的「after」是索引查询本身的下限收益，不是最终产品形态；磁盘
//! 索引、增量维护和 Git/SVN 脏文件 overlay 的额外开销要等 Phase 3 再测。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use globset::GlobMatcher;
use serde_json::{json, Value};

use super::ScanRequest;

/// 单个正则分支最多携带多少个必须字面量参与求交。任意子集都安全（都是必须的），
/// 取前几个最长的通常选择性最好，也限制查询成本。
const MAX_PLAN_LITERALS: usize = 8;
/// 每个字面量最多取多少个 trigram 求交：优先用 postings 最短的，减少交集成本。
const MAX_TRIGRAMS_PER_LITERAL: usize = 16;
/// 候选文件超过「可索引文件数 / 4」时回退扫描，避免候选过多时读放大。
const CANDIDATE_RATIO_DEN: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMode {
    /// 只读内存文件清单，没有碰工作区文件内容。
    NameIndex,
    /// trigram 取候选 + 精读验证。
    ContentIndex,
    /// 规划失败/候选过宽/索引不可用，回退到与生产完全相同的全量扫描。
    ScanFallback,
}

#[derive(Debug)]
pub struct SearchOutcome {
    pub matches: Vec<Value>,
    pub mode: SearchMode,
    pub candidates: usize,
    pub reason: &'static str,
}

#[derive(Debug, Clone, Default)]
pub struct IndexStats {
    pub files: usize,
    pub content_files: usize,
    pub text_bytes: u64,
    pub trigrams: usize,
    pub postings: usize,
    pub name_trigrams: usize,
    pub name_postings: usize,
    pub build_ms: f64,
    pub estimated_bytes: usize,
}

struct IndexedFile {
    path: PathBuf,
    rel: PathBuf,
    mtime_ms: u64,
    content_indexed: bool,
}

pub struct SearchIndex {
    root: PathBuf,
    files: Vec<IndexedFile>,
    /// 内容 trigram 倒排，用于内容查询取候选。
    postings: HashMap<u32, Vec<u32>>,
    /// 相对路径 trigram 倒排，用于名字 glob 取候选。没有它时名字查询只能
    /// 对 10 万条路径逐条跑 glob（实测仍要 ~47ms），达不到名字索引的收益门槛。
    name_postings: HashMap<u32, Vec<u32>>,
    content_enabled: bool,
    /// 工作区里是否存在非 UTF-8 文本文件。存在时，非 ASCII 字面量查询回退扫描：
    /// 索引按原始字节建 trigram，而生产 walker 用 Lossy/指定编码解码，两者不保证
    /// 字节一致；宁可慢，不能假阴性。
    has_non_utf8: bool,
    allowed_extensions: Vec<String>,
    stats: IndexStats,
}

impl SearchIndex {
    /// 构建完整内存索引（名字 + 内容）。遍历口径与 `search_files` 的 walker
    /// 保持一致：保留隐藏文件、吃 `.gitignore`、强制排除 VCS/构建目录。
    pub fn build(root: &Path, max_file_size: u64, allowed_extensions: &[String]) -> Self {
        Self::build_impl(root, max_file_size, allowed_extensions, true)
    }

    /// 只建名字清单/名字 trigram，不读文件内容。用于验证「名字索引常开」的
    /// 构建成本是否足够低；内容查询会明确回退到扫描。
    pub fn build_name_only(root: &Path, allowed_extensions: &[String]) -> Self {
        Self::build_impl(root, 0, allowed_extensions, false)
    }

    fn build_impl(
        root: &Path,
        max_file_size: u64,
        allowed_extensions: &[String],
        index_content: bool,
    ) -> Self {
        let started = Instant::now();
        let mut files = Vec::new();
        let mut postings: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut name_postings: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut text_bytes = 0u64;
        let mut content_files = 0usize;
        let mut postings_count = 0usize;
        let mut name_postings_count = 0usize;
        let mut has_non_utf8 = false;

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

        for entry in builder.build().flatten() {
            let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_file {
                continue;
            }
            let path = entry.path().to_path_buf();
            let rel = path.strip_prefix(root).unwrap_or(&path).to_path_buf();
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let id = files.len() as u32;

            let mut content_indexed = false;
            let extension_ok = allowed_extensions.is_empty()
                || crate::security::extension::assert_extension_allowed(&path, allowed_extensions)
                    .is_ok();
            if index_content && extension_ok && meta.len() <= max_file_size {
                if let Ok(bytes) = fs::read(&path) {
                    // 与 grep-searcher 的二进制默认一致：含 NUL 的文件不参与内容索引，
                    // 全量扫描也会跳过它。
                    if !bytes.contains(&0) {
                        if std::str::from_utf8(&bytes).is_err() {
                            has_non_utf8 = true;
                        }
                        for key in unique_trigrams(&bytes) {
                            postings.entry(key).or_default().push(id);
                            postings_count += 1;
                        }
                        text_bytes += bytes.len() as u64;
                        content_files += 1;
                        content_indexed = true;
                    }
                }
            }

            // glob 用 `/` 分隔；Windows 的 rel 是 `\`，索引前统一成正斜杠，
            // 否则 `src/module_00/*.rs` 这类带目录的 glob 会取不到候选。
            let name_lower = rel
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            for key in unique_trigrams(name_lower.as_bytes()) {
                name_postings.entry(key).or_default().push(id);
                name_postings_count += 1;
            }

            files.push(IndexedFile {
                path,
                rel,
                mtime_ms,
                content_indexed,
            });
        }

        let build_ms = started.elapsed().as_secs_f64() * 1_000.0;
        let postings_bytes = estimate_postings(&postings);
        let name_postings_bytes = estimate_postings(&name_postings);
        let file_bytes: usize = files
            .iter()
            .map(|f| {
                f.path.as_os_str().len()
                    + f.rel.as_os_str().len()
                    + std::mem::size_of::<IndexedFile>()
                    + 32
            })
            .sum();
        let stats = IndexStats {
            files: files.len(),
            content_files,
            text_bytes,
            trigrams: postings.len(),
            postings: postings_count,
            name_trigrams: name_postings.len(),
            name_postings: name_postings_count,
            build_ms,
            estimated_bytes: postings_bytes + name_postings_bytes + file_bytes,
        };

        Self {
            root: root.to_path_buf(),
            files,
            postings,
            name_postings,
            content_enabled: index_content,
            has_non_utf8,
            allowed_extensions: allowed_extensions.to_vec(),
            stats,
        }
    }

    pub fn stats(&self) -> &IndexStats {
        &self.stats
    }

    /// 索引查询入口。`content_pattern` 必须是 `req.content_regex` 的原始 pattern
    /// （`grep_regex::RegexMatcher` 不暴露 pattern，无法从 matcher 反推）。
    pub fn search(
        &self,
        req: ScanRequest<'_>,
        content_pattern: Option<&str>,
        name_pattern: Option<&str>,
    ) -> SearchOutcome {
        if req.root != self.root {
            return self.fallback(req, "root mismatch");
        }
        if req.content_regex.is_none() {
            let (matches, reason, candidates) =
                self.search_name(req.name_matcher, name_pattern, req.options.head_limit());
            return SearchOutcome {
                matches,
                mode: SearchMode::NameIndex,
                candidates,
                reason,
            };
        }
        if !self.content_enabled {
            return self.fallback(req, "content index disabled");
        }
        if req.options.encoding().is_some() {
            return self.fallback(req, "encoding transcoding");
        }
        let Some(pattern) = content_pattern else {
            return self.fallback(req, "pattern unavailable");
        };
        let Some(plan) = plan_pattern(pattern) else {
            return self.fallback(req, "no usable literal");
        };
        if self.has_non_utf8 && plan.literals.iter().any(|l| !l.is_ascii()) {
            return self.fallback(req, "non-ascii literal");
        }
        let candidates = candidate_ids_in(&self.postings, &plan);
        let cap = (self.stats.content_files / CANDIDATE_RATIO_DEN).max(1);
        if candidates.len() > cap {
            return self.fallback(req, "candidate cap");
        }
        let matches = self.verify(req, &candidates);
        SearchOutcome {
            matches,
            mode: SearchMode::ContentIndex,
            candidates: candidates.len(),
            reason: "trigram",
        }
    }

    fn fallback(&self, req: ScanRequest<'_>, reason: &'static str) -> SearchOutcome {
        SearchOutcome {
            matches: super::scan(req),
            mode: SearchMode::ScanFallback,
            candidates: 0,
            reason,
        }
    }

    fn search_name(
        &self,
        matcher: Option<&GlobMatcher>,
        pattern: Option<&str>,
        head_limit: usize,
    ) -> (Vec<Value>, &'static str, usize) {
        let mut candidate_ids: Option<Vec<u32>> = None;
        if matcher.is_some() {
            if let Some(pattern) = pattern {
                if let Some(plan) = glob_plan(pattern) {
                    let ids = candidate_ids_in(&self.name_postings, &plan);
                    // 名字查询的候选比内容查询更便宜，但过宽时逐条 glob 仍可能
                    // 比直接过滤清单慢，统一走清单回退。
                    let cap = (self.files.len() / CANDIDATE_RATIO_DEN).max(1);
                    if ids.len() <= cap {
                        candidate_ids = Some(ids);
                    }
                }
            }
        }

        let mut rows: Vec<&IndexedFile> = match &candidate_ids {
            Some(ids) => ids
                .iter()
                .filter_map(|id| self.files.get(*id as usize))
                .filter(|f| matcher.is_none_or(|m| m.is_match(&f.rel)))
                .collect(),
            None => self
                .files
                .iter()
                .filter(|f| matcher.is_none_or(|m| m.is_match(&f.rel)))
                .collect(),
        };
        // 对齐 walker 的 name 模式：最近修改优先，同时间按路径稳定排序。
        rows.sort_by(|a, b| {
            b.mtime_ms
                .cmp(&a.mtime_ms)
                .then_with(|| a.path.cmp(&b.path))
        });
        let candidate_count = rows.len();
        rows.truncate(head_limit);
        let matches = rows
            .into_iter()
            .map(|f| json!({ "path": f.path.to_string_lossy(), "type": "name" }))
            .collect();
        let reason = if candidate_ids.is_some() {
            "name trigram"
        } else {
            "manifest"
        };
        (matches, reason, candidate_count)
    }

    fn verify(&self, req: ScanRequest<'_>, candidates: &[u32]) -> Vec<Value> {
        let head_limit = req.options.head_limit();
        let mut out = Vec::new();
        'outer: for &id in candidates {
            let Some(file) = self.files.get(id as usize) else {
                continue;
            };
            if !file.content_indexed {
                continue;
            }
            if let Some(m) = req.name_matcher {
                if !m.is_match(&file.rel) {
                    continue;
                }
            }
            let (results, _) = crate::mcp::tools::search_files::search_single_file_blocking(
                &file.path,
                req.content_regex,
                req.options,
                req.max_file_size,
                &self.allowed_extensions,
            );
            for value in results {
                let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
                if kind == "skipped" || kind == "error" {
                    continue;
                }
                if out.len() >= head_limit {
                    break 'outer;
                }
                out.push(value);
            }
        }
        // 与并行 walker 的输出排序一致：path 升序，再按 lineNumber 升序。
        out.sort_by(|a, b| {
            let pa = a.get("path").and_then(Value::as_str).unwrap_or("");
            let pb = b.get("path").and_then(Value::as_str).unwrap_or("");
            pa.cmp(pb).then_with(|| {
                let la = a.get("lineNumber").and_then(Value::as_u64).unwrap_or(0);
                let lb = b.get("lineNumber").and_then(Value::as_u64).unwrap_or(0);
                la.cmp(&lb)
            })
        });
        out
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Plan {
    /// 各分支必须出现的字面量（已按 ASCII 小写化，长度 >= 3）。
    literals: Vec<Vec<u8>>,
}

fn candidate_ids_in(postings: &HashMap<u32, Vec<u32>>, plan: &Plan) -> Vec<u32> {
    let mut acc: Option<Vec<u32>> = None;
    for literal in &plan.literals {
        let trigrams = trigrams_for(literal);
        if trigrams.is_empty() {
            return Vec::new();
        }
        let mut lists: Vec<&[u32]> = Vec::with_capacity(trigrams.len());
        for key in trigrams {
            match postings.get(&key) {
                Some(list) => lists.push(list.as_slice()),
                // 必须字面量的一个 trigram 在索引里完全不存在 -> 该字面量
                // 不可能出现在任何可索引文件中，候选集为空。
                None => return Vec::new(),
            }
        }
        lists.sort_by_key(|list| list.len());
        lists.truncate(MAX_TRIGRAMS_PER_LITERAL);
        let mut literal_hits = lists[0].to_vec();
        for list in &lists[1..] {
            literal_hits = intersect(&literal_hits, list);
            if literal_hits.is_empty() {
                break;
            }
        }
        acc = Some(match acc {
            None => literal_hits,
            Some(prev) => intersect(&prev, &literal_hits),
        });
        if acc.as_ref().is_some_and(Vec::is_empty) {
            break;
        }
    }
    acc.unwrap_or_default()
}

/// 从 glob 里抽取连续字面量（忽略通配符/字符类/花括号），用于名字 trigram。
/// 抽不出 >=3 字节的字面量时返回 None，调用方回退到清单过滤。
fn glob_plan(pattern: &str) -> Option<Plan> {
    let mut runs = Vec::new();
    let mut current = Vec::new();
    let mut in_class = false;
    let mut in_brace = false;
    let mut escaped = false;
    for byte in pattern.bytes() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_class {
            if byte == b']' {
                in_class = false;
            }
            continue;
        }
        if in_brace {
            if byte == b'}' {
                in_brace = false;
            }
            continue;
        }
        match byte {
            b'\\' => {
                flush_run(&mut current, &mut runs);
                escaped = true;
            }
            b'[' => {
                flush_run(&mut current, &mut runs);
                in_class = true;
            }
            b'{' => {
                flush_run(&mut current, &mut runs);
                in_brace = true;
            }
            b'*' | b'?' | b']' | b'}' | b',' | b'!' => {
                flush_run(&mut current, &mut runs);
            }
            other => current.push(other.to_ascii_lowercase()),
        }
    }
    flush_run(&mut current, &mut runs);

    let mut literals: Vec<Vec<u8>> = runs.into_iter().filter(|r| r.len() >= 3).collect();
    literals.sort();
    literals.dedup();
    literals.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    literals.truncate(MAX_PLAN_LITERALS);
    if literals.is_empty() {
        None
    } else {
        Some(Plan { literals })
    }
}

fn plan_pattern(pattern: &str) -> Option<Plan> {
    let hir = regex_syntax::Parser::new().parse(pattern).ok()?;
    let mut runs = Vec::new();
    let mut current = Vec::new();
    collect_literals(&hir, &mut current, &mut runs);
    flush_run(&mut current, &mut runs);

    let mut literals: Vec<Vec<u8>> = runs.into_iter().filter(|r| r.len() >= 3).collect();
    literals.sort();
    literals.dedup();
    literals.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    literals.truncate(MAX_PLAN_LITERALS);
    if literals.is_empty() {
        None
    } else {
        Some(Plan { literals })
    }
}

fn collect_literals(hir: &regex_syntax::hir::Hir, current: &mut Vec<u8>, runs: &mut Vec<Vec<u8>>) {
    use regex_syntax::hir::HirKind;
    match hir.kind() {
        HirKind::Literal(lit) => {
            current.extend(lit.0.iter().map(|b| b.to_ascii_lowercase()));
        }
        HirKind::Concat(subs) => {
            for sub in subs {
                collect_literals(sub, current, runs);
            }
        }
        HirKind::Capture(capture) => {
            collect_literals(&capture.sub, current, runs);
        }
        HirKind::Repetition(repetition) => {
            if repetition.min >= 1 {
                collect_literals(&repetition.sub, current, runs);
            } else {
                // 可选部分不能作为「必须字面量」。
                flush_run(current, runs);
            }
        }
        // 选择、字符类、断言等：无法保证某条字面量必现，截断成 gap。
        // 这只会降低候选选择性，不会改变正确性。
        _ => flush_run(current, runs),
    }
}

fn flush_run(current: &mut Vec<u8>, runs: &mut Vec<Vec<u8>>) {
    if !current.is_empty() {
        runs.push(std::mem::take(current));
    }
}

fn trigram_key(w: &[u8]) -> u32 {
    // ASCII 大小写折叠：同一个索引同时服务大小写敏感/不敏感查询；验证阶段仍用
    // 原始正则精确匹配，因此候选只会多、不会错。
    let a = w[0].to_ascii_lowercase() as u32;
    let b = w[1].to_ascii_lowercase() as u32;
    let c = w[2].to_ascii_lowercase() as u32;
    (a << 16) | (b << 8) | c
}

fn unique_trigrams(bytes: &[u8]) -> Vec<u32> {
    let mut out: Vec<u32> = bytes.windows(3).map(trigram_key).collect();
    out.sort_unstable();
    out.dedup();
    out
}

fn trigrams_for(literal: &[u8]) -> Vec<u32> {
    unique_trigrams(literal)
}

fn estimate_postings(postings: &HashMap<u32, Vec<u32>>) -> usize {
    let lists: usize = postings
        .values()
        .map(|v| v.capacity() * std::mem::size_of::<u32>() + 24)
        .sum();
    let map =
        postings.capacity() * (std::mem::size_of::<u32>() + std::mem::size_of::<Vec<u32>>() + 16);
    lists + map
}

fn intersect(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

/// 供 A/B 基准报告使用：把微秒级查询也显示成有意义的毫秒/微秒。
pub fn format_duration(d: Duration) -> String {
    if d.as_millis() >= 1 {
        format!("{:.2} ms", d.as_secs_f64() * 1_000.0)
    } else {
        format!("{:.1} us", d.as_secs_f64() * 1_000_000.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_extracts_required_literal() {
        let plan = plan_pattern("alpha_007").expect("literal plan");
        assert_eq!(plan.literals, vec![b"alpha_007".to_vec()]);
    }

    #[test]
    fn plan_keeps_literal_around_character_class() {
        let plan = plan_pattern(r"fn func_000[0-9][0-9]\(").expect("literal plan");
        assert!(plan.literals.iter().any(|l| l == b"fn func_000".as_slice()));
        // 单独的 "(" 只有 1 字节，不能参与 trigram。
        assert!(plan.literals.iter().all(|l| l.len() >= 3));
    }

    #[test]
    fn plan_rejects_too_short_literals() {
        assert!(plan_pattern("a.b").is_none());
        assert!(plan_pattern("[0-9]+").is_none());
        assert!(plan_pattern("(foo|bar)").is_none());
    }

    #[test]
    fn plan_does_not_require_optional_literal() {
        assert!(plan_pattern("ab?c").is_none());
        // "colou?r" 里的 "colo" 始终必现，仍可作为必须字面量。
        assert!(plan_pattern("colou?r").is_some());
        // min=1 的重复仍是必须的。
        assert!(plan_pattern("alpha+").is_some());
    }

    #[test]
    fn glob_plan_extracts_selective_literal() {
        let plan = glob_plan("*_00042.rs").expect("glob literal");
        assert!(plan.literals.iter().any(|l| l == b"_00042.rs".as_slice()));
        assert!(glob_plan("*").is_none());
    }

    #[test]
    fn trigrams_are_ascii_case_folded() {
        assert_eq!(trigrams_for(b"AAAA"), vec![trigram_key(b"aaa")]);
    }

    #[test]
    fn intersect_keeps_sorted_unique_values() {
        assert_eq!(intersect(&[1, 3, 5, 7], &[3, 4, 5]), vec![3, 5]);
        assert!(intersect(&[1, 2], &[3, 4]).is_empty());
    }
}
