//! 统一搜索核心（Phase 0 门面）。
//!
//! 这里先提供与 `search_files` **完全同义**的扫描入口，供契约测试和 A/B 基准使用；
//! 索引、规划器、验证器按 `docs/统一搜索索引整体方案-2026-12-02.md` 分阶段接入。
//!
//! Phase 0 的约束：只做无行为变化的门面，不改 `walk_search_blocking` 的语义。
//! 后续把 walker 真正搬进来时，这个 `scan()` 签名保持不变，测试和基准不用改。

use std::path::Path;

use serde_json::Value;

pub mod index;

pub use crate::mcp::tools::search_files::{walk_search_blocking, GrepOptions, OutputMode};

/// 一次扫描请求。字段与 `walk_search_blocking` 一一对应，避免调用点出现
/// 连续多个 `None` / `&[]` 靠位置辨认。
pub struct ScanRequest<'a> {
    pub root: &'a Path,
    pub name_matcher: Option<&'a globset::GlobMatcher>,
    pub content_regex: Option<&'a grep_regex::RegexMatcher>,
    pub options: &'a GrepOptions,
    pub max_file_size: u64,
}

/// Phase 0 的扫描入口：与现有 `search_files` 同义，仅按文件名/内容返回命中。
///
/// 不在这里做路径展示、行截断、字符预算等 MCP 输出层处理；那些仍在
/// `search_files::handle` 里，保证 A/B 对比的是同一份“命中集合”。
pub fn scan(req: ScanRequest<'_>) -> Vec<Value> {
    walk_search_blocking(
        req.root,
        req.name_matcher,
        req.content_regex,
        req.options,
        req.max_file_size,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::tools::testutil::unique_subdir;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    const TEST_MAX_FILE_SIZE: u64 = 1_000_000;

    fn touch(path: &Path, body: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, body).expect("write fixture");
    }

    fn write_bytes(path: &Path, body: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, body).expect("write bytes fixture");
    }

    fn options(head_limit: usize) -> GrepOptions {
        // 对齐生产默认：context=0、行号开、content 模式、不做编码转码。
        GrepOptions::new(0, 0, true, head_limit, OutputMode::Content, None)
    }

    fn compile_glob(pattern: &str) -> globset::GlobMatcher {
        globset::GlobBuilder::new(pattern)
            .case_insensitive(true)
            .build()
            .expect("test glob should compile")
            .compile_matcher()
    }

    fn compile_content(pattern: &str) -> grep_regex::RegexMatcher {
        grep_regex::RegexMatcherBuilder::new()
            .build(pattern)
            .expect("test regex should compile")
    }

    fn run_scan(
        root: &Path,
        glob: Option<&globset::GlobMatcher>,
        content: Option<&grep_regex::RegexMatcher>,
        max_file_size: u64,
    ) -> Vec<Value> {
        let opts = options(1_000);
        scan(ScanRequest {
            root,
            name_matcher: glob,
            content_regex: content,
            options: &opts,
            max_file_size,
        })
    }

    fn path_of(m: &Value) -> String {
        m.as_str()
            .map(ToOwned::to_owned)
            .or_else(|| m.get("path").and_then(Value::as_str).map(ToOwned::to_owned))
            .unwrap_or_default()
    }

    fn normalize_content(matches: &[Value]) -> Vec<(String, u64, String)> {
        let mut rows: Vec<(String, u64, String)> = matches
            .iter()
            .filter_map(|m| {
                let line = m.get("line")?.as_str()?;
                Some((
                    path_of(m),
                    m.get("lineNumber").and_then(Value::as_u64).unwrap_or(0),
                    line.trim_end_matches(['\n', '\r']).to_string(),
                ))
            })
            .collect();
        rows.sort();
        rows
    }

    fn normalize_names(matches: &[Value]) -> Vec<String> {
        let mut rows: Vec<String> = matches.iter().map(path_of).collect();
        rows.sort();
        rows
    }

    /// 独立 oracle：不用 grep-searcher，逐文件逐行用 `regex` 实现。
    /// 只覆盖 Phase 0 需要钉死的语义（文件名/内容/二进制/大小上限），
    /// 上下文与编码转码由 `search_files` 现有测试覆盖。
    fn oracle_content(
        root: &Path,
        glob: Option<&globset::GlobMatcher>,
        re: &regex::Regex,
        max_file_size: u64,
    ) -> Vec<(String, u64, String)> {
        let mut rows = Vec::new();
        for entry in ignore::WalkBuilder::new(root)
            .hidden(false)
            .build()
            .flatten()
        {
            let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_file {
                continue;
            }
            let path = entry.path();
            if let Some(g) = glob {
                let rel = path.strip_prefix(root).unwrap_or(path);
                if !g.is_match(rel) {
                    continue;
                }
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() > max_file_size {
                continue;
            }
            let bytes = match fs::read(path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            if bytes.contains(&0) {
                continue;
            }
            let text = String::from_utf8_lossy(&bytes);
            for (idx, line) in text.lines().enumerate() {
                if re.is_match(line) {
                    rows.push((
                        path.to_string_lossy().into_owned(),
                        (idx + 1) as u64,
                        line.to_string(),
                    ));
                }
            }
        }
        rows.sort();
        rows
    }

    fn oracle_names(root: &Path, glob: &globset::GlobMatcher) -> Vec<String> {
        let mut rows = Vec::new();
        for entry in ignore::WalkBuilder::new(root)
            .hidden(false)
            .build()
            .flatten()
        {
            let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_file {
                continue;
            }
            let path = entry.path();
            let rel = path.strip_prefix(root).unwrap_or(path);
            if glob.is_match(rel) {
                rows.push(path.to_string_lossy().into_owned());
            }
        }
        rows.sort();
        rows
    }

    /// 60 个源码文件 + 1 个文档 + 1 个二进制文件。
    fn fixture() -> PathBuf {
        let root = unique_subdir("search_core");
        for i in 0..60u32 {
            let body = format!(
                "pub fn func_{i:03}(x: u32) -> u32 {{ x + {i} }}\n\
                 let alpha_{i:03} = \"alpha\";\n\
                 // beta token {i}\n\
                 fn main() {{ call_alpha_{i:03}(); }}\n"
            );
            touch(
                &root.join(format!("src/module_{:02}/file_{i:03}.rs", i % 10)),
                &body,
            );
        }
        touch(&root.join("docs/readme.md"), "alpha docs\nbeta\n");
        touch(&root.join("assets/blob.bin"), "\0binary alpha_007\n");
        // 非 UTF-8 文件：ASCII token 仍应可搜索（grep-searcher Lossy 解码语义）。
        touch(&root.join("legacy/old.java"), "private MATCH_TOKEN\n");
        root
    }

    #[test]
    fn name_scan_matches_oracle() {
        let root = fixture();
        let glob = compile_glob("*_007.rs");
        let got = normalize_names(&run_scan(&root, Some(&glob), None, TEST_MAX_FILE_SIZE));
        let want = oracle_names(&root, &glob);
        assert_eq!(got, want);
        assert!(got.iter().any(|p| p.ends_with("file_007.rs")));
    }

    #[test]
    fn content_literal_matches_oracle() {
        let root = fixture();
        let re = compile_content("alpha_007");
        let got = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
        let want = oracle_content(
            &root,
            None,
            &regex::Regex::new("alpha_007").unwrap(),
            TEST_MAX_FILE_SIZE,
        );
        assert_eq!(got, want);
        assert!(!got.is_empty());
    }

    #[test]
    fn content_regex_with_name_filter_matches_oracle() {
        let root = fixture();
        let glob = compile_glob("*.rs");
        let re = compile_content(r"fn func_00[0-9]\(");
        let got = normalize_content(&run_scan(&root, Some(&glob), Some(&re), TEST_MAX_FILE_SIZE));
        let want = oracle_content(
            &root,
            Some(&glob),
            &regex::Regex::new(r"fn func_00[0-9]\(").unwrap(),
            TEST_MAX_FILE_SIZE,
        );
        assert_eq!(got, want);
        assert!(!got.is_empty());
    }

    #[test]
    fn binary_file_is_skipped_like_oracle() {
        let root = fixture();
        let re = compile_content("alpha_007");
        let got = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
        assert!(
            !got.iter().any(|(p, _, _)| p.ends_with("blob.bin")),
            "含 NUL 的二进制文件应被跳过：{got:?}"
        );
        let want = oracle_content(
            &root,
            None,
            &regex::Regex::new("alpha_007").unwrap(),
            TEST_MAX_FILE_SIZE,
        );
        assert_eq!(got, want);
    }

    #[test]
    fn max_file_size_is_honored_like_oracle() {
        let root = fixture();
        let re = compile_content("alpha");
        let max = 32;
        let got = normalize_content(&run_scan(&root, None, Some(&re), max));
        let want = oracle_content(&root, None, &regex::Regex::new("alpha").unwrap(), max);
        assert_eq!(got, want);
    }

    #[test]
    fn no_match_returns_empty() {
        let root = fixture();
        let re = compile_content("definitely_missing_symbol_999");
        let got = run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE);
        assert!(got.is_empty(), "{got:?}");
    }

    #[test]
    fn randomized_content_queries_match_oracle() {
        let root = fixture();
        let patterns = [
            "alpha",
            "alpha_0",
            "alpha_00[0-9]",
            "beta token",
            "beta token 5",
            r"fn func_\d{3}\(",
            r"call_alpha_0[0-9][0-9]",
            "MATCH_TOKEN",
            "func_01",
            "docs",
            "missing_never_there",
            r"alpha_(00[0-9]|01[0-9])",
        ];
        for pattern in patterns {
            let re = compile_content(pattern);
            let oracle = regex::Regex::new(pattern).expect("oracle regex");
            let got = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
            let want = oracle_content(&root, None, &oracle, TEST_MAX_FILE_SIZE);
            assert_eq!(got, want, "pattern={pattern}");
        }
    }

    fn build_index(root: &Path) -> index::SearchIndex {
        index::SearchIndex::build(root, TEST_MAX_FILE_SIZE, &[])
    }

    fn index_scan<'a>(
        idx: &index::SearchIndex,
        root: &'a Path,
        glob: Option<&'a globset::GlobMatcher>,
        content: Option<&'a grep_regex::RegexMatcher>,
        content_pattern: Option<&str>,
        name_pattern: Option<&str>,
        opts: &'a GrepOptions,
    ) -> index::SearchOutcome {
        idx.search(
            ScanRequest {
                root,
                name_matcher: glob,
                content_regex: content,
                options: opts,
                max_file_size: TEST_MAX_FILE_SIZE,
            },
            content_pattern,
            name_pattern,
        )
    }

    #[test]
    fn index_name_matches_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let glob = compile_glob("*_007.rs");
        let opts = options(1_000);
        let got = normalize_names(
            &index_scan(
                &idx,
                &root,
                Some(&glob),
                None,
                None,
                Some("*_007.rs"),
                &opts,
            )
            .matches,
        );
        let want = normalize_names(&run_scan(&root, Some(&glob), None, TEST_MAX_FILE_SIZE));
        assert_eq!(got, want);
        assert!(got.iter().any(|p| p.ends_with("file_007.rs")));
    }

    #[test]
    fn index_name_uses_name_trigram() {
        let root = fixture();
        let idx = build_index(&root);
        let glob = compile_glob("*_007.rs");
        let opts = options(1_000);
        let out = index_scan(
            &idx,
            &root,
            Some(&glob),
            None,
            None,
            Some("*_007.rs"),
            &opts,
        );
        assert_eq!(out.mode, index::SearchMode::NameIndex);
        assert_eq!(out.reason, "name trigram");
        assert_eq!(out.candidates, 1);
    }

    #[test]
    fn index_name_glob_matrix_matches_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let opts = options(1_000);
        for pattern in ["*_00[0-9].rs", "src/module_00/*.rs", "*.java", "**/*.rs"] {
            let glob = compile_glob(pattern);
            let got = normalize_names(
                &index_scan(&idx, &root, Some(&glob), None, None, Some(pattern), &opts).matches,
            );
            let want = normalize_names(&run_scan(&root, Some(&glob), None, TEST_MAX_FILE_SIZE));
            assert_eq!(got, want, "glob={pattern}");
        }
    }

    #[test]
    fn name_only_index_falls_back_for_content() {
        let root = fixture();
        let idx = index::SearchIndex::build_name_only(&root, &[]);
        let pattern = "alpha_007";
        let re = compile_content(pattern);
        let opts = options(1_000);
        let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
        assert_eq!(out.mode, index::SearchMode::ScanFallback, "{out:?}");
        let got = normalize_content(&out.matches);
        let want = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
        assert_eq!(got, want);
    }

    #[test]
    fn index_encoding_option_falls_back() {
        let root = fixture();
        let idx = build_index(&root);
        let pattern = "alpha_007";
        let re = compile_content(pattern);
        let opts = GrepOptions::new(
            0,
            0,
            true,
            1_000,
            OutputMode::Content,
            Some(encoding_rs::GBK),
        );
        let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
        assert_eq!(out.mode, index::SearchMode::ScanFallback, "{out:?}");
        assert_eq!(out.reason, "encoding transcoding");
        let got = normalize_content(&out.matches);
        let want = normalize_content(&scan(ScanRequest {
            root: &root,
            name_matcher: None,
            content_regex: Some(&re),
            options: &opts,
            max_file_size: TEST_MAX_FILE_SIZE,
        }));
        assert_eq!(got, want);
    }

    #[test]
    fn index_non_ascii_literal_falls_back_when_non_utf8_present() {
        let root = fixture();
        // 非法 UTF-8 字节：索引按原始字节建 trigram，非 ASCII 字面量不能保证
        // 与生产 Lossy/转码后的文本字节一致，必须回退扫描。
        write_bytes(&root.join("legacy/gbk.txt"), b"legacy \xff alpha_007\n");
        let idx = build_index(&root);
        let pattern = "中文";
        let re = compile_content(pattern);
        let opts = options(1_000);
        let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
        assert_eq!(out.mode, index::SearchMode::ScanFallback, "{out:?}");
        assert_eq!(out.reason, "non-ascii literal");
        let got = normalize_content(&out.matches);
        let want = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
        assert_eq!(got, want);
    }

    #[test]
    fn index_pattern_matrix_matches_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let opts = options(1_000);
        for pattern in [
            r"alpha_00[0-9]",
            r"alpha_(00[0-9]|01[0-9])",
            r"MATCH_TOKEN|alpha_007",
            r"beta token 1[0-9]",
            r"func_0[0-5][0-9]",
            r"(?i)ALPHA_007",
        ] {
            let re = compile_content(pattern);
            let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
            let got = normalize_content(&out.matches);
            let want = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
            assert_eq!(got, want, "pattern={pattern}, mode={:?}", out.mode);
        }
    }

    #[test]
    fn index_content_literal_matches_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let pattern = "alpha_007";
        let re = compile_content(pattern);
        let opts = options(1_000);
        let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
        assert_eq!(out.mode, index::SearchMode::ContentIndex, "{out:?}");
        assert!(!out.matches.is_empty());
        let got = normalize_content(&out.matches);
        let want = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
        assert_eq!(got, want);
    }

    #[test]
    fn index_regex_with_name_filter_matches_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let pattern = r"fn func_00[0-9]\(";
        let glob = compile_glob("*.rs");
        let re = compile_content(pattern);
        let opts = options(1_000);
        let out = index_scan(
            &idx,
            &root,
            Some(&glob),
            Some(&re),
            Some(pattern),
            None,
            &opts,
        );
        assert!(!out.matches.is_empty());
        let got = normalize_content(&out.matches);
        let want = normalize_content(&run_scan(&root, Some(&glob), Some(&re), TEST_MAX_FILE_SIZE));
        assert_eq!(got, want);
    }

    #[test]
    fn index_broad_falls_back_and_matches_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let pattern = "alpha";
        let re = compile_content(pattern);
        let opts = options(1_000);
        let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
        assert_eq!(out.mode, index::SearchMode::ScanFallback, "{out:?}");
        let got = normalize_content(&out.matches);
        let want = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
        assert_eq!(got, want);
    }

    #[test]
    fn index_no_match_skips_scan() {
        let root = fixture();
        let idx = build_index(&root);
        let pattern = "definitely_missing_symbol_999";
        let re = compile_content(pattern);
        let opts = options(1_000);
        let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
        assert_eq!(out.mode, index::SearchMode::ContentIndex, "{out:?}");
        assert_eq!(out.candidates, 0);
        assert!(out.matches.is_empty());
    }

    #[test]
    fn index_respects_binary_size_and_walk_exclusions() {
        let root = fixture();
        touch(&root.join(".git/secret.rs"), "alpha_007\n");
        touch(&root.join("target/generated.rs"), "alpha_007\n");
        touch(&root.join("legacy/old.java"), "private MATCH_TOKEN\n");
        let idx = build_index(&root);
        let opts = options(1_000);

        let glob = compile_glob("*.rs");
        let got_names = normalize_names(
            &index_scan(&idx, &root, Some(&glob), None, None, Some("*.rs"), &opts).matches,
        );
        let want_names = normalize_names(&run_scan(&root, Some(&glob), None, TEST_MAX_FILE_SIZE));
        assert_eq!(got_names, want_names);
        assert!(!got_names
            .iter()
            .any(|p| p.contains(".git") || p.contains("target")));

        let patterns = ["alpha_007", "MATCH_TOKEN"];
        for pattern in patterns {
            let re = compile_content(pattern);
            let out = index_scan(&idx, &root, None, Some(&re), Some(pattern), None, &opts);
            let got = normalize_content(&out.matches);
            let want = normalize_content(&run_scan(&root, None, Some(&re), TEST_MAX_FILE_SIZE));
            assert_eq!(got, want, "pattern={pattern}");
            assert!(!got.iter().any(|(p, _, _)| p.ends_with("blob.bin")));
        }

        let re = compile_content("alpha");
        let max = 32;
        let idx32 = index::SearchIndex::build(&root, max, &[]);
        let out = idx32.search(
            ScanRequest {
                root: &root,
                name_matcher: None,
                content_regex: Some(&re),
                options: &opts,
                max_file_size: max,
            },
            Some("alpha"),
            None,
        );
        let got = normalize_content(&out.matches);
        let want = normalize_content(&run_scan(&root, None, Some(&re), max));
        assert_eq!(got, want);
    }

    fn percentile(sorted: &[Duration], p: f64) -> Duration {
        assert!(!sorted.is_empty());
        let idx = ((sorted.len() as f64 * p).ceil() as usize).saturating_sub(1);
        sorted[idx.min(sorted.len() - 1)]
    }

    fn ms(d: Duration) -> f64 {
        d.as_secs_f64() * 1_000.0
    }

    /// 生成与生产文件形状接近的合成工作区：每文件 4 行源码，含唯一 token。
    fn bench_fixture(files: u32, dirs: u32) -> (PathBuf, u64) {
        let root = unique_subdir("bench_scan");
        for d in 0..dirs {
            fs::create_dir_all(root.join(format!("src/module_{d:03}"))).expect("bench dir");
        }
        let mut bytes = 0u64;
        for i in 0..files {
            let dir = root.join(format!("src/module_{:03}", i % dirs));
            let body = format!(
                "pub fn func_{i:05}(x: u32) -> u32 {{ x + {i} }}\n\
                 let alpha_{i:05} = \"alpha\";\n\
                 // beta token {i}\n\
                 fn main() {{ call_alpha_{i:05}(); }}\n"
            );
            bytes += body.len() as u64;
            fs::write(dir.join(format!("file_{i:05}.rs")), body).expect("bench file");
        }
        (root, bytes)
    }

    /// Phase 0 基线：只测现有扫描，不建索引。默认 10k 文件，可用
    /// `CCB_BENCH_FILES=100000` 放大。手动运行：
    /// `cargo test --manifest-path src-tauri/Cargo.toml --no-default-features --lib \
    ///  bench_scan_baseline -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_scan_baseline() {
        let files: u32 = std::env::var("CCB_BENCH_FILES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(10_000);
        let dirs = 100u32;
        let (root, bytes) = bench_fixture(files, dirs);

        let name_glob = compile_glob("*_00042.rs");
        let literal = compile_content("alpha_00042");
        let regex_literal = compile_content(r"fn func_000[0-9][0-9]\(");
        let broad = compile_content("alpha");
        let missing = compile_content("definitely_missing_symbol_999");

        struct Case<'a> {
            kind: &'a str,
            pattern: &'a str,
            glob: Option<&'a globset::GlobMatcher>,
            re: Option<&'a grep_regex::RegexMatcher>,
        }
        let cases = [
            Case {
                kind: "name",
                pattern: "*_00042.rs",
                glob: Some(&name_glob),
                re: None,
            },
            Case {
                kind: "literal",
                pattern: "alpha_00042",
                glob: None,
                re: Some(&literal),
            },
            Case {
                kind: "regex_with_literal",
                pattern: r"fn func_000[0-9][0-9]\(",
                glob: None,
                re: Some(&regex_literal),
            },
            Case {
                kind: "broad_regex",
                pattern: "alpha",
                glob: None,
                re: Some(&broad),
            },
            Case {
                kind: "no_match",
                pattern: "definitely_missing_symbol_999",
                glob: None,
                re: Some(&missing),
            },
        ];

        let mut report = Vec::new();
        for case in &cases {
            let opts = options(1_000);
            let run = || {
                scan(ScanRequest {
                    root: &root,
                    name_matcher: case.glob,
                    content_regex: case.re,
                    options: &opts,
                    max_file_size: TEST_MAX_FILE_SIZE,
                })
            };
            let _ = run(); // warm-up
            let mut runs = Vec::with_capacity(5);
            let mut last_len = 0usize;
            let mut last_bytes = 0usize;
            for _ in 0..5 {
                let t0 = Instant::now();
                let out = run();
                let elapsed = t0.elapsed();
                last_len = out.len();
                last_bytes = serde_json::to_string(&out).map(|s| s.len()).unwrap_or(0);
                runs.push(elapsed);
            }
            runs.sort();
            let p50 = percentile(&runs, 0.50);
            let p95 = percentile(&runs, 0.95);
            println!(
                "{:<18} {:>8.2} ms p50  {:>8.2} ms p95  matches={}  bytes={}",
                case.kind,
                ms(p50),
                ms(p95),
                last_len,
                last_bytes
            );
            report.push(serde_json::json!({
                "kind": case.kind,
                "pattern": case.pattern,
                "runs_ms": runs.iter().map(|d| ms(*d)).collect::<Vec<_>>(),
                "p50_ms": ms(p50),
                "p95_ms": ms(p95),
                "matches": last_len,
                "output_bytes": last_bytes,
            }));
        }

        if cfg!(debug_assertions) {
            println!("WARNING: debug build; use --release for a comparable baseline");
        }
        let report = serde_json::json!({
            "generated_at": format!("{:?}", std::time::SystemTime::now()),
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "files": files,
            "text_bytes": bytes,
            "max_file_size": TEST_MAX_FILE_SIZE,
            "head_limit": 1_000,
            "queries": report,
        });
        let out_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/bench");
        fs::create_dir_all(&out_dir).expect("bench out dir");
        let out_path = out_dir.join(format!("search_core_baseline_{files}.json"));
        fs::write(&out_path, serde_json::to_string_pretty(&report).unwrap()).expect("write bench");
        println!("baseline report: {}", out_path.display());
    }

    /// Phase 1/2 A/B：同一进程内交错跑「全量扫描」和「索引查询」，避免两次
    /// 独立进程/不同缓存状态造成的假差异。默认 100k 文件；小工作区可用
    /// `CCB_BENCH_FILES=10000` 复核「收益绝对量不足时不应默认启用」。
    ///
    /// `cargo test --manifest-path src-tauri/Cargo.toml --release --no-default-features \
    ///  --lib bench_index_vs_scan -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_index_vs_scan() {
        let files: u32 = std::env::var("CCB_BENCH_FILES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(100_000);
        let (root, text_bytes) = bench_fixture(files, 100);
        let name_build_started = Instant::now();
        let name_idx = index::SearchIndex::build_name_only(&root, &[]);
        let name_build = name_build_started.elapsed();
        let name_stats = name_idx.stats().clone();
        println!(
            "name-only build: {}  files={} name_trigrams={} name_postings={} est={} MiB",
            index::format_duration(name_build),
            name_stats.files,
            name_stats.name_trigrams,
            name_stats.name_postings,
            name_stats.estimated_bytes / (1024 * 1024)
        );
        let build_started = Instant::now();
        let idx = build_index(&root);
        let build = build_started.elapsed();
        let stats = idx.stats().clone();
        println!(
            "full build: {}  files={} content_files={} text={} trigrams={} postings={} est={} MiB",
            index::format_duration(build),
            stats.files,
            stats.content_files,
            stats.text_bytes.max(text_bytes),
            stats.trigrams,
            stats.postings,
            stats.estimated_bytes / (1024 * 1024)
        );

        let name_glob = compile_glob("*_00042.rs");
        let literal = compile_content("alpha_00042");
        let regex_literal = compile_content(r"fn func_000[0-9][0-9]\(");
        let broad = compile_content("alpha");
        let missing = compile_content("definitely_missing_symbol_999");

        struct Case<'a> {
            kind: &'a str,
            label: &'a str,
            content_pattern: Option<&'a str>,
            name_pattern: Option<&'a str>,
            glob: Option<&'a globset::GlobMatcher>,
            re: Option<&'a grep_regex::RegexMatcher>,
        }
        let cases = [
            Case {
                kind: "name",
                label: "*_00042.rs",
                content_pattern: None,
                name_pattern: Some("*_00042.rs"),
                glob: Some(&name_glob),
                re: None,
            },
            Case {
                kind: "literal",
                label: "alpha_00042",
                content_pattern: Some("alpha_00042"),
                name_pattern: None,
                glob: None,
                re: Some(&literal),
            },
            Case {
                kind: "regex_with_literal",
                label: r"fn func_000[0-9][0-9]\(",
                content_pattern: Some(r"fn func_000[0-9][0-9]\("),
                name_pattern: None,
                glob: None,
                re: Some(&regex_literal),
            },
            Case {
                kind: "broad_regex",
                label: "alpha",
                content_pattern: Some("alpha"),
                name_pattern: None,
                glob: None,
                re: Some(&broad),
            },
            Case {
                kind: "no_match",
                label: "definitely_missing_symbol_999",
                content_pattern: Some("definitely_missing_symbol_999"),
                name_pattern: None,
                glob: None,
                re: Some(&missing),
            },
        ];

        let mut report = Vec::new();
        for case in &cases {
            let opts = options(1_000);
            let scan_once = || {
                scan(ScanRequest {
                    root: &root,
                    name_matcher: case.glob,
                    content_regex: case.re,
                    options: &opts,
                    max_file_size: TEST_MAX_FILE_SIZE,
                })
            };
            let query_idx = if case.re.is_none() { &name_idx } else { &idx };
            let index_once = || {
                query_idx.search(
                    ScanRequest {
                        root: &root,
                        name_matcher: case.glob,
                        content_regex: case.re,
                        options: &opts,
                        max_file_size: TEST_MAX_FILE_SIZE,
                    },
                    case.content_pattern,
                    case.name_pattern,
                )
            };

            let mut scan_out = scan_once();
            let mut index_out = index_once();
            if case.kind == "broad_regex" {
                // 宽查询两侧都走全量扫描，且 head_limit 早停由并行线程竞态决定，
                // 结果子集本来就不保证逐条相同；只校验非空和回退模式。
                assert_eq!(index_out.mode, index::SearchMode::ScanFallback);
                assert!(!scan_out.is_empty() && !index_out.matches.is_empty());
            } else {
                let same = if case.re.is_none() {
                    normalize_names(&scan_out) == normalize_names(&index_out.matches)
                } else {
                    normalize_content(&scan_out) == normalize_content(&index_out.matches)
                };
                assert!(same, "scan/index mismatch for {}", case.kind);
            }

            let mut scan_runs = Vec::with_capacity(5);
            let mut index_runs = Vec::with_capacity(5);
            for round in 0..5 {
                // 奇偶轮交换顺序，降低「后跑者吃到页缓存」的系统性偏差。
                if round % 2 == 0 {
                    let t = Instant::now();
                    scan_out = scan_once();
                    scan_runs.push(t.elapsed());
                    let t = Instant::now();
                    index_out = index_once();
                    index_runs.push(t.elapsed());
                } else {
                    let t = Instant::now();
                    index_out = index_once();
                    index_runs.push(t.elapsed());
                    let t = Instant::now();
                    scan_out = scan_once();
                    scan_runs.push(t.elapsed());
                }
            }
            scan_runs.sort();
            index_runs.sort();
            let scan_p50 = percentile(&scan_runs, 0.50);
            let scan_p95 = percentile(&scan_runs, 0.95);
            let index_p50 = percentile(&index_runs, 0.50);
            let index_p95 = percentile(&index_runs, 0.95);
            let speedup = scan_p50.as_secs_f64() / index_p50.as_secs_f64();
            let drop = scan_p50.saturating_sub(index_p50);
            let delta_ms = (scan_p50.as_secs_f64() - index_p50.as_secs_f64()) * 1_000.0;
            let break_even = if delta_ms > 0.0 {
                stats.build_ms / delta_ms
            } else {
                f64::INFINITY
            };
            println!(
                "{:<18} scan {:>10}  index {:>10}  x{:>7.1}  drop {:>10}  mode={:?} cand={} {}",
                case.kind,
                index::format_duration(scan_p50),
                index::format_duration(index_p50),
                speedup,
                index::format_duration(drop),
                index_out.mode,
                index_out.candidates,
                index_out.reason
            );

            report.push(serde_json::json!({
                "kind": case.kind,
                "pattern": case.label,
                "scan_runs_ms": scan_runs.iter().map(|d| ms(*d)).collect::<Vec<_>>(),
                "index_runs_ms": index_runs.iter().map(|d| ms(*d)).collect::<Vec<_>>(),
                "scan_p50_ms": ms(scan_p50),
                "scan_p95_ms": ms(scan_p95),
                "index_p50_ms": ms(index_p50),
                "index_p95_ms": ms(index_p95),
                "speedup_p50": speedup,
                "absolute_drop_ms": ms(drop),
                "mode": format!("{:?}", index_out.mode),
                "candidates": index_out.candidates,
                "reason": index_out.reason,
                "scan_matches": scan_out.len(),
                "index_matches": index_out.matches.len(),
                "build_break_even_queries": break_even,
            }));
        }

        if cfg!(debug_assertions) {
            println!("WARNING: debug build; use --release for comparable A/B numbers");
        }
        let report = serde_json::json!({
            "generated_at": format!("{:?}", std::time::SystemTime::now()),
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "files": files,
            "fixture_bytes": text_bytes,
            "max_file_size": TEST_MAX_FILE_SIZE,
            "head_limit": 1_000,
            "name_index_build_ms": name_stats.build_ms,
            "name_index_stats": {
                "files": name_stats.files,
                "name_trigrams": name_stats.name_trigrams,
                "name_postings": name_stats.name_postings,
                "estimated_bytes": name_stats.estimated_bytes,
            },
            "index_build_ms": stats.build_ms,
            "index_stats": {
                "files": stats.files,
                "content_files": stats.content_files,
                "text_bytes": stats.text_bytes,
                "trigrams": stats.trigrams,
                "postings": stats.postings,
                "estimated_bytes": stats.estimated_bytes,
            },
            "queries": report,
        });
        let out_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/bench");
        fs::create_dir_all(&out_dir).expect("bench out dir");
        let out_path = out_dir.join(format!("search_core_index_vs_scan_{files}.json"));
        fs::write(&out_path, serde_json::to_string_pretty(&report).unwrap()).expect("write bench");
        println!("A/B report: {}", out_path.display());
    }
}
