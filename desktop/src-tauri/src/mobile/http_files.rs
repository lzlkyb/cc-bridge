//! 手机轻量文件入口：只访问所选 SSH 会话的远端 SFTP，不接受本机文件路径。
//! 上传用同目录暂存和 SFTP v3 不覆盖 rename；失败或取消时清理暂存，避免半份配置覆盖原件。
use std::sync::{Arc, OnceLock};

use axum::{
    body::{to_bytes, Body},
    extract::{Path, Query, Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Semaphore, SemaphorePermit};

use super::http::{json_error, DeviceAuth};
use super::sessions::SessionReport;
use super::store;
use crate::commands::terminal_history_cmds::remote_file_session;
use crate::commands::RusshFileSession;
use crate::state::AppState;

pub(super) const MAX_FILE_BYTES: usize = 8 * 1024 * 1024;
const PREVIEW_BYTES: usize = 128 * 1024;
const MAX_ENTRIES: usize = 500;
static FILE_SLOTS: OnceLock<Semaphore> = OnceLock::new();

#[derive(Default, Deserialize)]
pub(super) struct FileQuery {
    path: Option<String>,
    preview: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    name: String,
    is_dir: bool,
    is_symlink: bool,
    size: u64,
}

fn slots() -> &'static Semaphore {
    FILE_SLOTS.get_or_init(|| Semaphore::new(4))
}
pub(super) fn acquire() -> Result<SemaphorePermit<'static>, Box<Response>> {
    slots().try_acquire().map_err(|_| {
        Box::new(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "files-busy",
            "文件操作正在进行，请稍后再试",
        ))
    })
}

pub(super) fn invalid_path() -> Response {
    json_error(
        StatusCode::BAD_REQUEST,
        "invalid-path",
        "请选择有效的远端绝对路径",
    )
}

/// 路径只按远端 POSIX 语义检查，绝不交给本机 Path/文件系统或 shell。
fn valid_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 4096
        && !path.chars().any(char::is_control)
        && !path.contains(char::from(92))
        && !path.split('/').any(|part| part == "." || part == "..")
}
pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name.len() <= 255
        && !name.contains('/')
        && !name.contains(char::from(92))
        && !name.chars().any(char::is_control)
}
fn requested_path(
    query: &FileQuery,
    session: &SessionReport,
) -> Result<Option<String>, Box<Response>> {
    let path = query
        .path
        .as_deref()
        .filter(|path| !path.is_empty())
        .or(session.cwd.as_deref().filter(|path| !path.is_empty()));
    match path {
        Some(path) if valid_path(path) => Ok(Some(path.to_owned())),
        Some(_) => Err(Box::new(invalid_path())),
        None => Ok(None),
    }
}
pub(super) fn session(state: &AppState, id: &str) -> Result<SessionReport, Box<Response>> {
    state
        .mobile
        .sessions()
        .get(id)
        .filter(|s| s.connected && !s.ssh_session_id.is_empty())
        .ok_or_else(|| {
            Box::new(json_error(
                StatusCode::NOT_FOUND,
                "session-not-found",
                "会话已关闭或断开，请返回列表重新选择",
            ))
        })
}

/// SFTP 建连/传输存在 await；使用前和返回内容前重新核对令牌与 SSH 实例。
pub(super) async fn recheck(
    state: &AppState,
    device: &DeviceAuth,
    session: &SessionReport,
    write: bool,
) -> Result<(), Box<Response>> {
    let db = state.db.lock().await;
    let current = store::authenticate(&db, &device.token_hash, store::now_ms())
        .ok()
        .flatten()
        .filter(|auth| {
            auth.device_id == device.authed.device_id && auth.entry == device.authed.entry
        })
        .ok_or_else(|| {
            Box::new(json_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "连接已失效，请重新扫码配对",
            ))
        })?;
    drop(db);
    if write && current.permission != store::PERMISSION_APPROVE {
        return Err(Box::new(json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "此设备只能查看，不能上传文件",
        )));
    }
    if !state.config.read().await.ssh_enabled {
        return Err(Box::new(json_error(
            StatusCode::CONFLICT,
            "files-unavailable",
            "电脑端 SSH 已关闭",
        )));
    }
    if state
        .mobile
        .sessions()
        .with_connected(&session.id, Some(&session.ssh_session_id), || ())
        .is_none()
    {
        return Err(Box::new(json_error(
            StatusCode::CONFLICT,
            "session-changed",
            "终端连接已变化，请重新打开文件列表",
        )));
    }
    Ok(())
}
pub(super) fn remote_error() -> Response {
    json_error(
        StatusCode::BAD_GATEWAY,
        "files-unavailable",
        "无法访问远端文件，请检查连接、路径和读取权限",
    )
}
pub(super) async fn path_or_home(
    remote: &RusshFileSession,
    path: Option<String>,
) -> Result<String, Box<Response>> {
    let path = remote
        .sftp
        .canonicalize(path.as_deref().unwrap_or("."))
        .await
        .map_err(|_| Box::new(remote_error()))?
        .to_string();
    if valid_path(&path) {
        Ok(path)
    } else {
        Err(Box::new(invalid_path()))
    }
}
fn entry(name: String, attrs: FileAttributes) -> Option<Entry> {
    valid_name(&name).then(|| Entry {
        name,
        is_dir: attrs.file_type().is_dir(),
        is_symlink: attrs.file_type().is_symlink(),
        size: attrs.size.unwrap_or(0),
    })
}

pub(super) async fn list_files(
    State(state): State<Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<FileQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_path();
    };
    let _permit = match acquire() {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let session = match session(&state, &id) {
        Ok(s) => s,
        Err(r) => return *r,
    };
    let path = match requested_path(&query, &session) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    if let Err(r) = recheck(&state, &device, &session, false).await {
        return *r;
    }
    let remote = match remote_file_session(&state, &session.connection_id).await {
        Ok(r) => r,
        Err(_) => return remote_error(),
    };
    let path = match path_or_home(&remote, path).await {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let (items, truncated) = match remote.mobile_list_dir_bounded(&path, MAX_ENTRIES).await {
        Ok(items) => items,
        Err(_) => return remote_error(),
    };
    if let Err(r) = recheck(&state, &device, &session, false).await {
        return *r;
    }
    let mut entries: Vec<_> = items
        .into_iter()
        .filter_map(|(name, attrs)| entry(name, attrs))
        .collect();
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Json(serde_json::json!({"path": path, "entries": entries, "truncated": truncated}))
        .into_response()
}

async fn read_capped(reader: impl AsyncRead + Unpin, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await?;
    Ok(bytes)
}
fn too_large() -> Response {
    json_error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "file-too-large",
        "每个文件最多 8 MiB",
    )
}
fn preview(path: &str, mut bytes: Vec<u8>) -> Response {
    let truncated = bytes.len() > PREVIEW_BYTES;
    bytes.truncate(PREVIEW_BYTES);
    // 解码器允许合法 UTF-8 中的 NUL；预览仍要先拦这类二进制，避免展示控制垃圾。
    let decoded = if crate::encoding::is_binary_content(&bytes) {
        Err(String::new())
    } else {
        crate::encoding::decode_panel_text(&bytes)
    };
    match decoded {
        Ok(text) => {
            Json(serde_json::json!({"path": path, "text": text.text, "truncated": truncated}))
                .into_response()
        }
        Err(_) => json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "file-binary",
            "此文件不适合文本预览，可下载后打开",
        ),
    }
}
fn attachment(path: &str, bytes: Vec<u8>) -> Response {
    let name = path.rsplit('/').next().unwrap_or("download");
    let encoded: String = name
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect();
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, bytes.len())
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"download\"; filename*=UTF-8''{encoded}"),
        )
        .body(Body::from(bytes))
        .expect("固定响应头与编码后文件名合法")
}

pub(super) async fn read_file(
    State(state): State<Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<FileQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let Ok(Query(query)) = query else {
        return invalid_path();
    };
    if !matches!(query.preview.as_deref(), None | Some("1")) {
        return invalid_path();
    }
    let _permit = match acquire() {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let session = match session(&state, &id) {
        Ok(s) => s,
        Err(r) => return *r,
    };
    let Some(path) = query.path.as_deref().filter(|p| valid_path(p)) else {
        return invalid_path();
    };
    if let Err(r) = recheck(&state, &device, &session, false).await {
        return *r;
    }
    let remote = match remote_file_session(&state, &session.connection_id).await {
        Ok(r) => r,
        Err(_) => return remote_error(),
    };
    let mut file = match remote.sftp.open(path).await {
        Ok(f) => f,
        Err(_) => return remote_error(),
    };
    let attrs = match file.metadata().await {
        Ok(a) if a.file_type().is_file() => a,
        Ok(_) => return remote_error(),
        Err(error) => {
            remote.sftp.note_sftp_error(&error);
            return remote_error();
        }
    };
    let limit = if query.preview.is_some() {
        PREVIEW_BYTES
    } else {
        MAX_FILE_BYTES
    };
    if query.preview.is_none() && attrs.size.is_some_and(|size| size > MAX_FILE_BYTES as u64) {
        return too_large();
    }
    let bytes = match read_capped(&mut file, limit).await {
        Ok(b) => b,
        Err(error) => {
            remote.sftp.note_io_error(&error);
            return remote_error();
        }
    };
    let _ = file.close().await;
    if let Err(r) = recheck(&state, &device, &session, false).await {
        return *r;
    }
    if query.preview.is_some() {
        preview(path, bytes)
    } else if bytes.len() > MAX_FILE_BYTES {
        too_large()
    } else {
        attachment(path, bytes)
    }
}

fn upload_flags() -> OpenFlags {
    OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE
}
struct Staging {
    remote: Arc<RusshFileSession>,
    path: String,
}
impl Drop for Staging {
    fn drop(&mut self) {
        // HTTP 超时会取消 future，Drop 仍能收走暂存；最终名称只在完整写入后发布。
        let remote = Arc::clone(&self.remote);
        let path = self.path.clone();
        tauri::async_runtime::spawn(async move {
            let _ = remote.sftp.remove_file(path.as_str()).await;
        });
    }
}
pub(super) fn upload_target(path: &str) -> Result<(&str, &str), Box<Response>> {
    if !valid_path(path) {
        return Err(Box::new(invalid_path()));
    }
    let (parent, name) = path
        .rsplit_once('/')
        .ok_or_else(|| Box::new(invalid_path()))?;
    if !valid_name(name) {
        return Err(Box::new(invalid_path()));
    }
    Ok((if parent.is_empty() { "/" } else { parent }, name))
}
fn exists() -> Response {
    json_error(
        StatusCode::CONFLICT,
        "file-exists",
        "同名文件已存在，请修改文件名后上传",
    )
}

pub(super) async fn upload_file(
    State(state): State<Arc<AppState>>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<FileQuery>, axum::extract::rejection::QueryRejection>,
    request: Request,
) -> Response {
    if device.authed.permission != store::PERMISSION_APPROVE {
        return json_error(
            StatusCode::FORBIDDEN,
            "read-only",
            "此设备只能查看，不能上传文件",
        );
    }
    let Ok(Query(query)) = query else {
        return invalid_path();
    };
    let Some(path) = query.path.as_deref() else {
        return invalid_path();
    };
    let (parent, name) = match upload_target(path) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    // 在读取 body 前占许可，拒绝的第5个上传不能先占8MiB。
    let _permit = match acquire() {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let session = match session(&state, &id) {
        Ok(s) => s,
        Err(r) => return *r,
    };
    if let Err(r) = recheck(&state, &device, &session, true).await {
        return *r;
    }
    let bytes = match to_bytes(request.into_body(), MAX_FILE_BYTES).await {
        Ok(b) => b,
        Err(_) => return too_large(),
    };
    let remote = match remote_file_session(&state, &session.connection_id).await {
        Ok(r) => r,
        Err(_) => return remote_error(),
    };
    let parent = match path_or_home(&remote, Some(parent.to_owned())).await {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let target = format!("{}/{name}", parent.trim_end_matches('/'));
    match remote.sftp.symlink_metadata(target.as_str()).await {
        Ok(_) => return exists(),
        Err(russh_sftp::client::error::Error::Status(status))
            if status.status_code == russh_sftp::protocol::StatusCode::NoSuchFile => {}
        Err(_) => return remote_error(),
    }
    if let Err(r) = recheck(&state, &device, &session, true).await {
        return *r;
    }
    let staged = format!(
        "{}/.ccb-mobile-{}.part",
        parent.trim_end_matches('/'),
        super::token::new_token()
    );
    let mut file = match remote
        .sftp
        .open_with_flags(staged.as_str(), upload_flags())
        .await
    {
        Ok(f) => f,
        Err(_) => return remote_error(),
    };
    let _cleanup = Staging {
        remote: Arc::clone(&remote),
        path: staged.clone(),
    };
    if let Err(error) = file.write_all(&bytes).await {
        remote.sftp.note_io_error(&error);
        return remote_error();
    }
    if let Err(error) = file.close().await {
        remote.sftp.note_io_error(&error);
        return remote_error();
    }
    if let Err(r) = recheck(&state, &device, &session, true).await {
        return *r;
    }
    // SFTP v3 RENAME 必须在 newpath 已存在时失败；不要换成会覆盖的 POSIX rename。
    if remote
        .sftp
        .rename(staged.as_str(), target.as_str())
        .await
        .is_err()
    {
        return match remote.sftp.symlink_metadata(target.as_str()).await {
            Ok(_) => exists(),
            Err(_) => remote_error(),
        };
    }
    // 与新建 / 改名 / 删除一致：往远端写文件也要留审计（只记路径与大小，不记内容）。
    super::http::audit(
        &state,
        "mobile_file_upload",
        serde_json::json!({"device": device.authed.name, "session": session.label, "path": target, "size": bytes.len()}),
        true,
        None,
        Some(device.ip),
    )
    .await;
    Json(serde_json::json!({"status": "uploaded", "path": target, "size": bytes.len()}))
        .into_response()
}

#[cfg(test)]
#[path = "http_files_tests.rs"]
mod tests;
