//! Terminal transcript IPC. Never adopts or modifies a graphical CC session.
use std::collections::HashMap;
use std::io::SeekFrom;
use std::sync::{Arc, Mutex, OnceLock};

use tauri::State;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::ssh_cmds::{fetch_link, resolve_link_secrets};
use super::ssh_russh_cmds::{get_russh_session, RusshFileSession};
use crate::cc_history::terminal::{self, HistoryFile, HistoryList, HistoryRead, HistoryRow};
use crate::state::AppState;

type Cache = HashMap<(String, String), (u64, i64, HistoryRow)>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn cached(connection: &str, file: &HistoryFile) -> Option<HistoryRow> {
    CACHE
        .get_or_init(Default::default)
        .lock()
        .ok()?
        .get(&(connection.to_owned(), file.path.clone()))
        .filter(|(size, mtime, _)| *size == file.size && *mtime == file.mtime_ms)
        .map(|(_, _, row)| row.clone())
}

fn remember(connection: &str, file: &HistoryFile, row: &HistoryRow) {
    if let Ok(mut cache) = CACHE.get_or_init(Default::default).lock() {
        if cache.len() >= terminal::MAX_FILES * 2 {
            cache.clear();
        }
        cache.insert(
            (connection.to_owned(), file.path.clone()),
            (file.size, file.mtime_ms, row.clone()),
        );
    }
}

async fn remote_session(
    state: &State<'_, Arc<AppState>>,
    connection: &str,
) -> Result<Arc<RusshFileSession>, String> {
    if !state.config.read().await.ssh_enabled {
        return Err("SSH 终端未启用".to_owned());
    }
    let link = fetch_link(state, connection).await?;
    let creds = resolve_link_secrets(&link, &state.data_dir)?;
    get_russh_session(state, &link, creds).await
}

fn remote_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains('/') && !name.contains('\\')
}

async fn discover_remote(
    sess: &RusshFileSession,
) -> Result<(Vec<HistoryFile>, usize, bool), String> {
    let home = sess
        .sftp
        .canonicalize(".")
        .await
        .map_err(|e| format!("无法定位远端主目录：{e}"))?;
    let root = format!(
        "{}/.claude/projects",
        home.to_string().trim_end_matches('/')
    );
    if !sess
        .sftp
        .try_exists(root.as_str())
        .await
        .map_err(|e| format!("无法访问远端会话目录：{e}"))?
    {
        return Ok((Vec::new(), 0, false));
    }
    let root = sess
        .sftp
        .canonicalize(root.as_str())
        .await
        .map_err(|e| format!("无法定位远端会话目录：{e}"))?
        .to_string();
    let dirs = sess
        .sftp
        .read_dir(root.as_str())
        .await
        .map_err(|e| format!("无法读取远端会话目录：{e}"))?;
    let mut files = Vec::new();
    let mut failed = 0;
    'projects: for (index, dir) in dirs.take(terminal::MAX_FILES + 1).enumerate() {
        if index == terminal::MAX_FILES {
            failed += 1;
            break;
        }
        let name = dir.file_name().to_string();
        if !dir.file_type().is_dir() || !remote_name(&name) {
            continue;
        }
        let path = format!("{root}/{name}");
        let entries = match sess.sftp.read_dir(path.as_str()).await {
            Ok(entries) => entries,
            Err(_) => {
                failed += 1;
                continue;
            }
        };
        for (index, entry) in entries.take(terminal::MAX_FILES + 1).enumerate() {
            if files.len() == terminal::MAX_FILES {
                failed += 1;
                break 'projects;
            }
            if index == terminal::MAX_FILES {
                failed += 1;
                break;
            }
            let name = entry.file_name().to_string();
            if !entry.file_type().is_file() || !remote_name(&name) {
                continue;
            }
            let Some(session_id) = terminal::session_id(&name) else {
                continue;
            };
            let meta = entry.metadata();
            files.push(HistoryFile {
                session_id,
                path: format!("{path}/{name}"),
                size: meta.size.unwrap_or(0),
                mtime_ms: i64::from(meta.mtime.unwrap_or(0)) * 1000,
            });
        }
    }
    files.sort_by_key(|file| std::cmp::Reverse(file.mtime_ms));
    Ok((files, failed, true))
}

async fn verify_remote_path(sess: &RusshFileSession, file: &HistoryFile) -> Result<(), String> {
    // Re-resolve before opening so a symlink cannot turn a discovered file into
    // an arbitrary read. Canonical path must still be the discovered location.
    let resolved = sess
        .sftp
        .canonicalize(file.path.as_str())
        .await
        .map_err(|e| format!("无法定位会话文件：{e}"))?;
    if resolved != file.path {
        return Err("会话路径已变化，请刷新列表".to_owned());
    }
    Ok(())
}

async fn read_remote(sess: &RusshFileSession, file: &HistoryFile) -> Result<Vec<u8>, String> {
    verify_remote_path(sess, file).await?;
    let input = sess
        .sftp
        .open(file.path.as_str())
        .await
        .map_err(|e| format!("无法打开会话文件：{e}"))?;
    let mut bytes = Vec::new();
    input
        .take(terminal::MAX_READ_BYTES)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("无法读取会话文件：{e}"))?;
    Ok(bytes)
}

async fn read_remote_tail(
    sess: &RusshFileSession,
    mut file: HistoryFile,
    cached_cwd: Option<String>,
) -> Result<HistoryRead, String> {
    verify_remote_path(sess, &file).await?;
    let mut input = sess
        .sftp
        .open(file.path.as_str())
        .await
        .map_err(|e| format!("无法打开会话文件：{e}"))?;
    let meta = input
        .metadata()
        .await
        .map_err(|e| format!("无法读取会话属性：{e}"))?;
    file.size = meta.size.unwrap_or(file.size);
    let start = terminal::tail_start(file.size);
    let cwd = if cached_cwd.is_some() {
        cached_cwd
    } else {
        let mut prefix = Vec::new();
        (&mut input)
            .take(terminal::PREFIX_BYTES)
            .read_to_end(&mut prefix)
            .await
            .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || terminal::prefix_cwd(&prefix))
            .await
            .map_err(|e| e.to_string())?
    };
    input
        .seek(SeekFrom::Start(start))
        .await
        .map_err(|e| format!("无法定位最新会话记录：{e}"))?;
    let mut bytes = Vec::new();
    input
        .take(terminal::MAX_READ_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("无法读取会话记录：{e}"))?;
    tauri::async_runtime::spawn_blocking(move || terminal::parse_tail(&file, &bytes, start, cwd))
        .await
        .map_err(|e| format!("解析会话失败：{e}"))
}

#[tauri::command]
pub async fn terminal_history_list(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
) -> Result<HistoryList, String> {
    if connection_id.is_empty() {
        return tauri::async_runtime::spawn_blocking(|| {
            let (files, failed, dir_found) = terminal::discover_local(&terminal::local_root()?)?;
            let mut list = HistoryList {
                rows: Vec::new(),
                failed,
                dir_found,
            };
            let mut budget = terminal::MAX_SCAN_BYTES;
            for file in files {
                if let Some(row) = cached("", &file) {
                    list.rows.push(row);
                    continue;
                }
                let cost = file.size.min(terminal::MAX_READ_BYTES);
                if cost > budget {
                    list.failed += 1;
                    continue;
                }
                budget -= cost;
                match terminal::read_local(&file) {
                    Ok(bytes) => {
                        let row = terminal::metadata(&file, &bytes);
                        remember("", &file, &row);
                        list.rows.push(row);
                    }
                    Err(_) => list.failed += 1,
                }
            }
            Ok(list)
        })
        .await
        .map_err(|e| format!("读取会话列表失败：{e}"))?;
    }
    let sess = remote_session(&state, &connection_id).await?;
    let (files, failed, dir_found) = discover_remote(&sess).await?;
    let mut list = HistoryList {
        rows: Vec::new(),
        failed,
        dir_found,
    };
    let mut budget = terminal::MAX_SCAN_BYTES;
    for file in files {
        if let Some(row) = cached(&connection_id, &file) {
            list.rows.push(row);
            continue;
        }
        let cost = file.size.min(terminal::MAX_READ_BYTES);
        if cost > budget {
            list.failed += 1;
            continue;
        }
        budget -= cost;
        match read_remote(&sess, &file).await {
            Ok(bytes) => {
                let parsed_file = file.clone();
                let row = tauri::async_runtime::spawn_blocking(move || {
                    terminal::metadata(&parsed_file, &bytes)
                })
                .await
                .map_err(|e| e.to_string())?;
                remember(&connection_id, &file, &row);
                list.rows.push(row);
            }
            Err(_) => list.failed += 1,
        }
    }
    Ok(list)
}

#[tauri::command]
pub async fn terminal_history_read(
    state: State<'_, Arc<AppState>>,
    connection_id: String,
    history_id: String,
) -> Result<HistoryRead, String> {
    if connection_id.is_empty() {
        return tauri::async_runtime::spawn_blocking(move || {
            let (files, _, _) = terminal::discover_local(&terminal::local_root()?)?;
            let file = terminal::resolve(&files, &history_id)?;
            let cwd = cached("", file).and_then(|row| row.cwd);
            terminal::read_local_tail(file, cwd)
        })
        .await
        .map_err(|e| format!("读取会话失败：{e}"))?;
    }
    let sess = remote_session(&state, &connection_id).await?;
    let (files, _, _) = discover_remote(&sess).await?;
    let file = terminal::resolve(&files, &history_id)?.clone();
    let cwd = cached(&connection_id, &file).and_then(|row| row.cwd);
    read_remote_tail(&sess, file, cwd).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remote_entries_cannot_escape_their_parent() {
        for name in ["", ".", "..", "../x", "a/b", "a\\b"] {
            assert!(!remote_name(name));
        }
        assert!(remote_name("项目"));
    }
}
