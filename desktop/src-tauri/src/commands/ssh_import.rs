use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

use super::ssh_probe::{allowed_session_files, normalize_path, AllowedFiles};

/// 一次最多读多少个文件。几百条会话常见，取 200 够用且能挡住「前端传一万个路径」
/// 造成的长时间阻塞。
pub(super) const MAX_IMPORT_FILES: usize = 200;
/// 单个会话文件上限。真实会话文件是几 KB 量级，512 KiB 只用于挡住误读了大二进制。
pub(super) const MAX_IMPORT_FILE_BYTES: usize = 512 * 1024;
/// 单次读取总量上限，防止几百个大文件一起塞满内存。
pub(super) const MAX_IMPORT_TOTAL_BYTES: usize = 8 * 1024 * 1024;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSshSource {
    content: String,
    path: String,
    home: String,
    username: String,
}

#[tauri::command]
pub async fn ssh_read_openssh_config() -> Result<OpenSshSource, String> {
    tauri::async_runtime::spawn_blocking(read_openssh_config)
        .await
        .map_err(|e| e.to_string())?
}

fn read_openssh_config() -> Result<OpenSshSource, String> {
    #[cfg(windows)]
    let (home_key, username_key) = ("USERPROFILE", "USERNAME");
    #[cfg(not(windows))]
    let (home_key, username_key) = ("HOME", "USER");
    let home = std::env::var_os(home_key)
        .map(PathBuf::from)
        .ok_or("无法定位当前用户目录")?;
    let path = home.join(".ssh").join("config");
    const LIMIT: usize = 512 * 1024;
    // Parse data only: invoking ssh -G can run Match exec from the source configuration.
    let content = match File::open(&path) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take((LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() > LIMIT {
                return Err("OpenSSH 配置超过 512 KiB".into());
            }
            String::from_utf8(bytes).map_err(|_| "OpenSSH 配置需要 UTF-8 编码")?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("无法读取 OpenSSH 配置：{e}")),
    };
    Ok(OpenSshSource {
        content,
        path: path.display().to_string(),
        home: home.display().to_string(),
        username: std::env::var(username_key).unwrap_or_default(),
    })
}

/// 一个会话文件的内容。`error` 非空表示这个文件读不了，前端按「跳过原因」展示，
/// 不影响同批其他文件。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFile {
    pub path: String,
    /// SecureCRT Sessions 下的相对路径，保留大小写与目录层级用于分组。
    pub relative_path: Option<String>,
    /// 来源客户端 id（`xshell` / `finalshell` …），前端据此选解析器。
    pub source_id: String,
    /// 已统一解码为 UTF-8 的文本（LF 换行）。
    pub content: String,
    /// 原始编码名（`UTF-8` / `GBK` / `UTF-16LE` 等），用于界面提示。
    pub encoding: String,
    pub error: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReadResult {
    pub files: Vec<ImportFile>,
    /// 不在探测结果里、被白名单拒绝的路径。
    ///
    /// 正常情况下永远为空——界面上不会有这种路径可传。非空说明前端被篡改或出了 bug，
    /// 回传给前端只为让问题可见，不做静默吞掉。
    pub rejected: Vec<String>,
}

/// 读取探测到的会话文件内容，供前端解析。
///
/// 🔴 这里的路径集合必须由 `ssh_probe`
/// **自己重新算一遍**，不在其中的一律拒绝（见 `allowed_session_files`）。
/// 绝不能改成「前端传什么就读什么」——那等于一个任意文件读取后门。
#[tauri::command]
pub async fn ssh_import_read(paths: Vec<String>) -> Result<ImportReadResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 白名单在阻塞线程里现算：它要遍历目录，不能放在 async 上下文里做。
        let allowed = allowed_session_files();
        read_import_files(paths, &allowed)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `allowed` 由调用方算好传入，而非在这里现调——这样测试能构造一份白名单，
/// 不必依赖本机真的装了哪个客户端。
fn read_import_files(
    paths: Vec<String>,
    allowed: &AllowedFiles,
) -> Result<ImportReadResult, String> {
    if paths.len() > MAX_IMPORT_FILES {
        return Err(format!("一次最多读取 {MAX_IMPORT_FILES} 个文件"));
    }
    let mut files = Vec::new();
    let mut rejected = Vec::new();
    let mut total = 0usize;
    let mut seen = std::collections::HashSet::new();

    for requested in paths {
        // 探测返回的大多是目录（Xshell 的 Sessions、FinalShell 的 conn），
        // 所以这里允许传目录：展开成「白名单中位于它下面的文件」。
        // 无论传目录还是文件，最终读写范围都不超出白名单。
        let mut targets = resolve(&requested, allowed);
        targets.sort_by(|a, b| a.0.cmp(&b.0));
        if targets.is_empty() {
            // 注册表路径（PuTTY / WinSCP 的会话不在文件系统里）不是越权，
            // 只是这一来源没有可读文件，不该混进 rejected 里制造噪音。
            if !is_registry_path(&requested) {
                rejected.push(requested);
            }
            continue;
        }
        for (path, source_id) in targets {
            if !seen.insert(normalize_path(&path.to_string_lossy())) {
                continue;
            }
            if seen.len() > MAX_IMPORT_FILES {
                return Err(format!(
                    "展开目录后超过 {MAX_IMPORT_FILES} 个文件，请分批导入"
                ));
            }
            let root = Path::new(&requested)
                .canonicalize()
                .ok()
                .filter(|root| root.is_dir());
            let relative = root.and_then(|root| {
                path.canonicalize().ok().and_then(|path| {
                    path.strip_prefix(root)
                        .ok()
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                })
            });
            read_one(&path, source_id, relative, &mut files, &mut total);
        }
    }

    Ok(ImportReadResult { files, rejected })
}

/// 把一次请求（文件或目录）解析成白名单内的实际文件。
///
/// 返回的路径一律取白名单里的**原始**路径（不是前端传的字符串、也不是归一化后的
/// 小写键）：既避免前端用别的大小写/符号链接指到白名单之外，也保住文件名原样。
fn resolve(requested: &str, allowed: &AllowedFiles) -> Vec<(PathBuf, &'static str)> {
    let normalized = normalize_path(requested);
    if let Some((id, path)) = allowed.get(&normalized) {
        return vec![(path.clone(), *id)];
    }
    // 目录：取白名单里以「该目录 + 分隔符」开头的文件。带分隔符可避免
    // `…\doc` 误配到 `…\documents\…`。
    let prefix = format!("{normalized}{}", std::path::MAIN_SEPARATOR);
    allowed
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .map(|(_, (id, path))| (path.clone(), *id))
        .collect()
}

/// `HKCU\Software\…` 这类注册表位置，没有对应文件。
fn is_registry_path(path: &str) -> bool {
    let head = path.trim_start().to_ascii_uppercase();
    head.starts_with("HKEY_") || head.starts_with("HKCU") || head.starts_with("HKLM")
}

fn read_one(
    path: &Path,
    source_id: &'static str,
    relative: Option<String>,
    files: &mut Vec<ImportFile>,
    total: &mut usize,
) {
    let relative = if source_id == "securecrt" {
        relative.or_else(|| securecrt_relative(path))
    } else {
        None
    };
    read_one_with_limit(
        path,
        source_id,
        relative,
        MAX_IMPORT_FILE_BYTES,
        files,
        total,
    );
}

fn securecrt_relative(path: &Path) -> Option<String> {
    path.ancestors()
        .find(|ancestor| {
            ancestor
                .file_name()
                .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("Sessions"))
        })
        .and_then(|root| path.strip_prefix(root).ok())
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}

pub(super) fn read_one_with_limit(
    path: &Path,
    source_id: &str,
    relative_path: Option<String>,
    limit: usize,
    files: &mut Vec<ImportFile>,
    total: &mut usize,
) {
    let shown = path.display().to_string();
    {
        let requested = &shown;
        if *total >= MAX_IMPORT_TOTAL_BYTES {
            files.push(skipped(
                requested,
                source_id,
                "本次导入总量超过 8 MiB，剩余文件已跳过".into(),
            ));
            return;
        }
        // 先按上限 +1 读：既避免把超大文件整个读进内存，又能判断是否真的超限。
        let remaining = MAX_IMPORT_TOTAL_BYTES - *total;
        let read_limit = limit.min(remaining);
        let mut bytes = Vec::new();
        let read = File::open(path)
            .and_then(|file| file.take((read_limit + 1) as u64).read_to_end(&mut bytes));
        if let Err(e) = read {
            files.push(skipped(requested, source_id, format!("无法读取：{e}")));
            return;
        }
        if bytes.len() > limit {
            files.push(skipped(
                requested,
                source_id,
                format!("文件超过 {} KiB，已跳过", limit / 1024),
            ));
            return;
        }
        if bytes.len() > remaining {
            *total = MAX_IMPORT_TOTAL_BYTES;
            files.push(skipped(
                requested,
                source_id,
                "本次导入总量超过 8 MiB，剩余文件已跳过".into(),
            ));
            return;
        }
        *total += bytes.len();

        // 编码统一在这里收口：PuTTY 的 .reg 是 UTF-16LE，中文会话名的 SecureCRT /
        // MobaXterm INI 可能是 GBK。解码有损时 read_text 会报错而不是塞 U+FFFD，
        // 于是前端看到的是「这个文件读不了」而不是一堆替换字符解析出的错主机。
        files.push(match crate::encoding::read_text(&bytes, None) {
            Ok(text) => ImportFile {
                path: requested.clone(),
                relative_path,
                source_id: source_id.to_string(),
                content: text.text,
                encoding: text.encoding.name().to_string(),
                error: None,
            },
            Err(e) => skipped(requested, source_id, e),
        });
    }
}

fn skipped(path: &str, source_id: &str, error: String) -> ImportFile {
    ImportFile {
        path: path.to_string(),
        relative_path: None,
        source_id: source_id.to_string(),
        content: String::new(),
        encoding: String::new(),
        error: Some(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn securecrt_automatic_read_keeps_relative_group_and_deduplicates_requests() {
        let tmp = tempfile::tempdir().unwrap();
        let group = tmp
            .path()
            .join("Sessions")
            .join("生产")
            .join("Sessions")
            .join("华东");
        std::fs::create_dir_all(&group).unwrap();
        let path = group.join("Web.ini");
        std::fs::write(&path, b"Hostname=10.0.0.1").unwrap();
        let shown = path.to_string_lossy().to_string();
        let allowed = [(normalize_path(&shown), ("securecrt", path))]
            .into_iter()
            .collect();
        let result = read_import_files(
            vec![
                tmp.path().join("Sessions").to_string_lossy().into_owned(),
                shown,
            ],
            &allowed,
        )
        .unwrap();
        assert_eq!(result.files.len(), 1);
        assert_eq!(
            result.files[0].relative_path.as_deref(),
            Some("生产/Sessions/华东/Web.ini")
        );
    }

    #[test]
    fn file_count_limit_applies_after_expanding_a_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let allowed = (0..=MAX_IMPORT_FILES)
            .map(|index| {
                let path = tmp.path().join(format!("{index}.ini"));
                std::fs::write(&path, b"Hostname=host").unwrap();
                (normalize_path(&path.to_string_lossy()), ("securecrt", path))
            })
            .collect();
        assert!(
            read_import_files(vec![tmp.path().to_string_lossy().into_owned()], &allowed).is_err()
        );
    }

    #[test]
    fn exhausted_batch_budget_stops_before_opening_more_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("remaining.ini");
        std::fs::write(&path, b"more than the remaining byte").unwrap();
        let mut total = MAX_IMPORT_TOTAL_BYTES - 1;
        let mut files = Vec::new();
        read_one_with_limit(
            &path,
            "securecrt",
            None,
            MAX_IMPORT_FILE_BYTES,
            &mut files,
            &mut total,
        );
        assert_eq!(total, MAX_IMPORT_TOTAL_BYTES);
        assert!(files[0].content.is_empty());
        assert!(files[0].error.as_deref().unwrap().contains("8 MiB"));
        std::fs::remove_file(&path).unwrap();
        read_one_with_limit(
            &path,
            "securecrt",
            None,
            MAX_IMPORT_FILE_BYTES,
            &mut files,
            &mut total,
        );
        assert!(
            files[1].error.as_deref().unwrap().contains("8 MiB"),
            "预算耗尽后应跳过读取，而不是报告文件不存在"
        );
    }

    /// 不用 tempfile：它只声明在 windows 的 `[dependencies]` 段，`#[cfg(test)]`
    /// 模块没有平台 cfg，别的平台会编不过（R21）。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("cc-bridge-import-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("创建临时目录");
            Self(dir)
        }

        fn write(&self, name: &str, bytes: &[u8]) -> String {
            let path = self.0.join(name);
            std::fs::write(&path, bytes).expect("写测试文件");
            path.display().to_string()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// 按生产代码的方式构造白名单，保证测的是同一条比对路径。
    fn allow(paths: &[&str]) -> AllowedFiles {
        paths
            .iter()
            .map(|p| (normalize_path(p), ("xshell", PathBuf::from(p))))
            .collect()
    }

    #[test]
    fn path_outside_the_allowlist_is_rejected() {
        let tmp = TempDir::new("reject");
        let path = tmp.write("a.xsh", b"Host=1.2.3.4");

        // 空白名单 = 探测没找到这个文件。哪怕文件真实存在也必须拒绝，
        // 否则「前端传什么就读什么」的任意文件读取就这么成立了。
        let result = read_import_files(vec![path.clone()], &HashMap::new()).expect("不应整体失败");

        assert!(result.files.is_empty(), "白名单外的文件不能进 files");
        assert_eq!(result.rejected, vec![path]);
    }

    #[test]
    fn allowlisted_file_is_read_as_text() {
        let tmp = TempDir::new("read");
        let path = tmp.write("a.xsh", b"[CONNECTION]\r\nHost=1.2.3.4\r\n");

        let result =
            read_import_files(vec![path.clone()], &allow(&[path.as_str()])).expect("读取失败");

        assert!(result.rejected.is_empty());
        assert_eq!(result.files.len(), 1);
        let file = &result.files[0];
        assert!(file.error.is_none(), "{:?}", file.error);
        assert!(file.content.contains("Host=1.2.3.4"));
        assert_eq!(file.encoding, "UTF-8");
        assert_eq!(file.source_id, "xshell", "来源 id 要带回前端选解析器");
        // 换行归一化到 LF：前端解析器只需处理一种换行
        assert!(!file.content.contains('\r'));
    }

    #[test]
    fn gbk_session_name_is_decoded_not_mangled() {
        let tmp = TempDir::new("gbk");
        // "主机" 的 GBK 字节。SecureCRT / MobaXterm 的中文会话名就是这个形态，
        // 按 UTF-8 硬解会得到替换字符，解析出的会话名直接是乱码。
        let path = tmp.write("gbk.ini", &[0xD6, 0xF7, 0xBB, 0xFA, b'=', b'1']);

        let result =
            read_import_files(vec![path.clone()], &allow(&[path.as_str()])).expect("读取失败");

        let file = &result.files[0];
        assert!(file.error.is_none(), "{:?}", file.error);
        assert_eq!(file.content, "主机=1");
        assert!(
            file.encoding.to_ascii_lowercase().contains("gb"),
            "应识别为 GBK/GB18030，实际 {}",
            file.encoding
        );
    }

    #[test]
    fn utf16le_registry_export_is_decoded() {
        let tmp = TempDir::new("utf16");
        // PuTTY 导出的 .reg 是带 BOM 的 UTF-16LE
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "Windows Registry Editor Version 5.00".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let path = tmp.write("putty.reg", &bytes);

        let result =
            read_import_files(vec![path.clone()], &allow(&[path.as_str()])).expect("读取失败");

        let file = &result.files[0];
        assert!(file.error.is_none(), "{:?}", file.error);
        assert_eq!(file.content, "Windows Registry Editor Version 5.00");
        assert_eq!(file.encoding, "UTF-16LE");
    }

    #[test]
    fn oversized_file_is_skipped_with_a_reason() {
        let tmp = TempDir::new("big");
        let path = tmp.write("big.xsh", &vec![b'a'; MAX_IMPORT_FILE_BYTES + 1]);

        let result =
            read_import_files(vec![path.clone()], &allow(&[path.as_str()])).expect("不应整体失败");

        let file = &result.files[0];
        assert!(file.content.is_empty(), "超限文件不该返回半截内容");
        assert!(
            file.error.as_deref().is_some_and(|e| e.contains("超过")),
            "应说明跳过原因，实际 {:?}",
            file.error
        );
    }

    #[test]
    fn unreadable_path_reports_an_error_instead_of_failing_the_batch() {
        let tmp = TempDir::new("missing");
        // 进了白名单但文件已被删（探测之后用户清理了会话）
        let path = tmp.0.join("gone.xsh").display().to_string();

        let result =
            read_import_files(vec![path.clone()], &allow(&[path.as_str()])).expect("不应整体失败");

        assert!(result.rejected.is_empty(), "在白名单里就不该算拒绝");
        assert!(result.files[0]
            .error
            .as_deref()
            .is_some_and(|e| e.contains("无法读取")));
    }

    #[test]
    fn allowlist_match_ignores_case_on_windows() {
        let tmp = TempDir::new("case");
        let path = tmp.write("Mixed.XSH", b"Host=1.2.3.4");
        let shouted = path.to_uppercase();

        let result = read_import_files(vec![shouted], &allow(&[path.as_str()])).expect("读取失败");

        if cfg!(windows) {
            assert!(result.rejected.is_empty(), "Windows 路径不区分大小写");
            assert_eq!(result.files.len(), 1);
        } else {
            assert_eq!(result.rejected.len(), 1, "类 Unix 路径区分大小写");
        }
    }

    #[test]
    fn expanding_a_directory_keeps_the_original_file_name_case() {
        let tmp = TempDir::new("expand");
        // 会话名由文件名兜底（SecureCRT），路径被小写化就等于改写用户起的名字
        let path = tmp.write("Prod Web.ini", b"Hostname=10.0.0.1");

        // 前端传目录（探测结果的 `paths` 就是目录），由白名单展开成具体文件
        let result = read_import_files(vec![tmp.0.display().to_string()], &allow(&[path.as_str()]))
            .expect("读取失败");

        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].path, path, "展开后的路径必须保持原始大小写");
    }

    #[test]
    fn too_many_paths_fails_fast() {
        let paths: Vec<String> = (0..=MAX_IMPORT_FILES).map(|i| format!("x{i}")).collect();
        assert!(read_import_files(paths, &HashMap::new()).is_err());
    }

    #[test]
    fn total_size_cap_stops_reading_the_rest() {
        let tmp = TempDir::new("total");
        // 每份 500 KiB，17 份 = 8.5 MiB，越过 8 MiB 总上限
        let chunk = vec![b'a'; 500 * 1024];
        let paths: Vec<String> = (0..17)
            .map(|i| tmp.write(&format!("s{i}.xsh"), &chunk))
            .collect();
        let allowlist: AllowedFiles = paths
            .iter()
            .map(|p| (normalize_path(p), ("xshell", PathBuf::from(p))))
            .collect();

        let result = read_import_files(paths, &allowlist).expect("不应整体失败");

        assert_eq!(result.files.len(), 17, "每个文件都要有一条结果");
        assert!(
            result
                .files
                .iter()
                .any(|f| f.error.as_deref().is_some_and(|e| e.contains("8 MiB"))),
            "越限后应给出总量提示"
        );
    }
}
