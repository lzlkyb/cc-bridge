//! User-selected SecureCRT sources. Selection and reading stay in one backend
//! operation, so this command never accepts an arbitrary path from JavaScript.
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use tauri_plugin_dialog::DialogExt;

use super::ssh_import::{
    read_one_with_limit, ImportFile, ImportReadResult, MAX_IMPORT_FILES, MAX_IMPORT_FILE_BYTES,
    MAX_IMPORT_TOTAL_BYTES,
};
use super::ssh_probe::securecrt_session_file;

const MAX_DEPTH: usize = 16;
const MAX_ENTRIES: usize = 10_000;

#[tauri::command]
pub async fn ssh_import_pick_securecrt(
    app: tauri::AppHandle,
    kind: String,
) -> Result<Option<ImportReadResult>, String> {
    if kind != "folder" && kind != "files" {
        return Err("不支持的选择方式".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file().set_title("选择 SecureCRT 配置");
        let selected = if kind == "folder" {
            dialog.blocking_pick_folder().map(|path| vec![path])
        } else {
            dialog
                .add_filter("SecureCRT 会话 / XML 备份", &["ini", "xml"])
                .blocking_pick_files()
        };
        let Some(selected) = selected else {
            return Ok(None);
        };
        if selected.is_empty() {
            return Ok(None);
        }
        let paths = selected
            .into_iter()
            .map(|path| path.into_path().map_err(|e| e.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        read_selected(paths, kind == "folder").map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Browser file inputs already require user selection; decoding their bytes
/// needs no filesystem capability and shares the same encoding policy.
#[tauri::command]
pub async fn ssh_import_decode_file(name: String, bytes: Vec<u8>) -> Result<ImportFile, String> {
    tauri::async_runtime::spawn_blocking(move || decode_file(name, bytes))
        .await
        .map_err(|e| e.to_string())?
}

fn decode_file(name: String, bytes: Vec<u8>) -> Result<ImportFile, String> {
    let limit = file_limit(Path::new(&name));
    if bytes.len() > limit {
        return Err(format!("文件超过 {} KiB", limit / 1024));
    }
    let text = crate::encoding::read_text(&bytes, None)?;
    Ok(ImportFile {
        path: name,
        relative_path: None,
        source_id: "manual".into(),
        content: text.text,
        encoding: text.encoding.name().into(),
        error: None,
    })
}

fn read_selected(paths: Vec<PathBuf>, directory: bool) -> Result<ImportReadResult, String> {
    if paths.len() > MAX_IMPORT_FILES {
        return Err(format!("一次最多选择 {MAX_IMPORT_FILES} 个文件"));
    }
    let mut targets = Vec::new();
    if directory {
        let chosen = paths.first().ok_or("未选择配置目录")?;
        let sessions = chosen.join("Sessions");
        let root = match std::fs::symlink_metadata(&sessions) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("Sessions 目录是链接，请直接选择真实目录".into())
            }
            Ok(meta) if meta.is_dir() => sessions,
            _ => chosen.clone(),
        };
        let root = root
            .canonicalize()
            .map_err(|e| format!("无法访问所选目录：{e}"))?;
        let mut entries = 0;
        collect_sessions(&root, &root, 0, &mut entries, &mut targets)?;
    } else {
        for path in paths {
            if !securecrt_session_file(&path) && !is_xml(&path) {
                return Err(format!(
                    "不是 SecureCRT 会话或 XML 备份：{}",
                    path.display()
                ));
            }
            let root = path
                .parent()
                .ok_or("文件缺少父目录")?
                .canonicalize()
                .map_err(|e| e.to_string())?;
            let resolved = checked_file(&root, &path)?;
            let relative = relative_session_path(&resolved);
            targets.push((root, resolved, relative));
        }
    }
    targets.sort_by(|a, b| a.1.cmp(&b.1));
    let mut result = ImportReadResult {
        files: Vec::new(),
        rejected: Vec::new(),
    };
    let mut total = 0;
    let mut seen = HashSet::new();
    for (root, path, relative) in targets {
        if !seen.insert(path.clone()) {
            continue;
        }
        // Recheck immediately before reading so directory changes discovered
        // since enumeration cannot silently expand the selected capability.
        checked_file(&root, &path)?;
        read_one_with_limit(
            &path,
            "securecrt",
            Some(relative),
            file_limit(&path),
            &mut result.files,
            &mut total,
        );
    }
    Ok(result)
}

fn collect_sessions(
    root: &Path,
    dir: &Path,
    depth: usize,
    visited: &mut usize,
    out: &mut Vec<(PathBuf, PathBuf, String)>,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(format!(
            "会话目录层级超过 {MAX_DEPTH} 层，请选择更深一级目录"
        ));
    }
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("无法读取目录 {}：{e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("无法枚举会话：{e}"))?;
        *visited += 1;
        if *visited > MAX_ENTRIES {
            return Err("所选目录内容过多，请直接选择 Sessions 目录或其子目录".into());
        }
        let path = entry.path();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        // file_type does not follow links; linked folders are not scanned.
        if kind.is_dir() {
            let resolved = path.canonicalize().map_err(|e| e.to_string())?;
            if !resolved.starts_with(root) {
                return Err("会话目录超出所选范围".into());
            }
            collect_sessions(root, &resolved, depth + 1, visited, out)?;
        } else if kind.is_file() && securecrt_session_file(&path) {
            if out.len() == MAX_IMPORT_FILES {
                return Err(format!(
                    "展开目录后超过 {MAX_IMPORT_FILES} 个文件，请选择子目录分批导入"
                ));
            }
            let path = checked_file(root, &path)?;
            let relative = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((root.to_owned(), path, relative));
        }
    }
    Ok(())
}

fn checked_file(root: &Path, path: &Path) -> Result<PathBuf, String> {
    if !std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file()) {
        return Err("所选会话不是普通文件".into());
    }
    let resolved = path
        .canonicalize()
        .map_err(|e| format!("无法定位会话文件：{e}"))?;
    if !resolved.starts_with(root) {
        return Err("会话文件超出所选目录".into());
    }
    Ok(resolved)
}

fn relative_session_path(path: &Path) -> String {
    let root = path.ancestors().find(|ancestor| {
        ancestor
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("Sessions"))
    });
    root.and_then(|root| path.strip_prefix(root).ok())
        .unwrap_or_else(|| Path::new(path.file_name().unwrap_or_default()))
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_xml(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case("xml"))
}
fn file_limit(path: &Path) -> usize {
    if is_xml(path) {
        MAX_IMPORT_TOTAL_BYTES
    } else {
        MAX_IMPORT_FILE_BYTES
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_selected_documents_are_read_without_requiring_automatic_discovery() {
        let temp = tempfile::tempdir().unwrap();
        let chosen = temp.path().join("Documents/CRT");
        let sessions = chosen.join("Sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let file = sessions.join("prod.ini");
        std::fs::write(&file, b"Hostname=selected-host").unwrap();
        let directory_result = read_selected(vec![chosen], true).unwrap();
        assert_eq!(directory_result.files.len(), 1);
        assert_eq!(directory_result.files[0].content, "Hostname=selected-host");
        let file_result = read_selected(vec![file], false).unwrap();
        assert_eq!(file_result.files.len(), 1);
        assert_eq!(file_result.files[0].content, "Hostname=selected-host");
    }

    #[test]
    fn chosen_config_expands_sessions_preserving_groups_and_excluding_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let group = temp.path().join("Sessions").join("生产").join("华东");
        std::fs::create_dir_all(&group).unwrap();
        std::fs::write(group.join("Web.ini"), br#"S:"Hostname"=10.0.0.1"#).unwrap();
        std::fs::write(
            temp.path().join("Sessions").join("Default.ini"),
            b"Hostname=default",
        )
        .unwrap();
        std::fs::write(group.join("__FolderData__.ini"), b"metadata").unwrap();
        let result = read_selected(vec![temp.path().to_owned()], true).unwrap();
        assert_eq!(result.files.len(), 1);
        assert_eq!(
            result.files[0].relative_path.as_deref(),
            Some("生产/华东/Web.ini")
        );
        assert_eq!(result.files[0].source_id, "securecrt");
    }

    #[test]
    fn loose_files_use_encoding_detection_and_xml_has_its_own_bound() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("Chinese.ini");
        std::fs::write(&path, [0xD6, 0xF7, 0xBB, 0xFA, b'=', b'1']).unwrap();
        let result = read_selected(vec![path], false).unwrap();
        assert_eq!(result.files[0].content, "主机=1");
        assert_eq!(
            result.files[0].relative_path.as_deref(),
            Some("Chinese.ini")
        );
        let xml = temp.path().join("Backup.XML");
        std::fs::write(&xml, vec![b' '; MAX_IMPORT_FILE_BYTES + 1]).unwrap();
        let result = read_selected(vec![xml], false).unwrap();
        assert!(result.files[0].error.is_none());
        assert!(decode_file("big.ini".into(), vec![0; MAX_IMPORT_FILE_BYTES + 1]).is_err());
        assert!(decode_file("big.xml".into(), vec![0; MAX_IMPORT_TOTAL_BYTES + 1]).is_err());
    }

    #[test]
    fn browser_selection_decodes_utf16_without_reading_a_path() {
        let mut bytes = vec![0xFF, 0xFE];
        for unit in r#"S:"Username"=用户"#.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let result = decode_file("never-open-this-path.ini".into(), bytes).unwrap();
        assert_eq!(result.content, r#"S:"Username"=用户"#);
        assert_eq!(result.encoding, "UTF-16LE");
    }

    #[test]
    fn expanded_file_count_is_bounded_and_loose_non_config_files_are_rejected() {
        let temp = tempfile::tempdir().unwrap();
        for index in 0..=MAX_IMPORT_FILES {
            std::fs::write(temp.path().join(format!("s{index}.ini")), b"Hostname=host").unwrap();
        }
        assert!(read_selected(vec![temp.path().to_owned()], true)
            .err()
            .unwrap()
            .contains("200"));
        assert!(read_selected(vec![temp.path().join("not-a-session.exe")], false).is_err());
    }

    #[test]
    fn a_file_outside_the_selected_root_is_rejected() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let path = other.path().join("outside.ini");
        std::fs::write(&path, b"Hostname=outside").unwrap();
        assert!(checked_file(&root.path().canonicalize().unwrap(), &path).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn directory_links_cannot_pull_in_files_outside_the_selected_root() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        std::fs::write(other.path().join("secret.ini"), b"Hostname=outside").unwrap();
        std::os::unix::fs::symlink(other.path(), root.path().join("linked")).unwrap();
        std::os::unix::fs::symlink(
            other.path().join("secret.ini"),
            root.path().join("linked.ini"),
        )
        .unwrap();
        assert!(read_selected(vec![root.path().to_owned()], true)
            .unwrap()
            .files
            .is_empty());
        std::os::unix::fs::symlink(other.path(), root.path().join("Sessions")).unwrap();
        assert!(read_selected(vec![root.path().to_owned()], true).is_err());
    }
}
