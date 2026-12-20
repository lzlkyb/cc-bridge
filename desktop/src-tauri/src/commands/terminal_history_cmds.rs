//! Terminal transcript IPC. Never adopts or modifies a graphical CC session.
use std::io::SeekFrom;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::ssh_cmds::{load_link_parts, resolve_link_secrets, SshLink};
use super::ssh_russh_cmds::{get_russh_session, RusshFileSession};
use crate::cc_history::terminal::{self, HistoryFile, HistoryRead};
use crate::state::AppState;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::StatusCode as SftpStatusCode;

/// 取某条连接的 SFTP 会话。连接配置、凭据解析、会话复用都只此一处：
/// 手机入口读会话记录（`crate::mobile::sessions`）也从这里走，不另起一套。
pub(crate) async fn remote_file_session(
    state: &Arc<AppState>,
    connection: &str,
) -> Result<Arc<RusshFileSession>, String> {
    if !state.config.read().await.ssh_enabled {
        return Err("SSH 终端未启用".to_owned());
    }
    let (conn, jump) = load_link_parts(state, connection).await?;
    let link = SshLink::new(conn, jump)?;
    let creds = resolve_link_secrets(&link, &state.data_dir)?;
    get_russh_session(state, &link, creds).await
}

fn remote_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains('/') && !name.contains('\\')
}

/// 远端 `~/.claude/projects` 的真实路径（远端还没有这个目录时为 `None`），外加「SFTP 认的主目录在哪」。
///
/// 手机端拿这个印日志：`None` 既可能是「这个账号没跑过 Claude Code」，也可能是
/// 「SFTP 的起点不是 shell 的 `$HOME`」，两者在日志里症状一模一样，只有 home 能分开。
pub(crate) async fn projects_root_probe(
    sess: &RusshFileSession,
) -> Result<(Option<String>, String), String> {
    let home = sess
        .sftp
        .canonicalize(".")
        .await
        .map_err(|e| format!("无法定位远端主目录：{e}"))?
        .to_string();
    let home = home.trim_end_matches('/').to_owned();
    let root = format!("{home}/.claude/projects");
    if !sess
        .sftp
        .try_exists(root.as_str())
        .await
        .map_err(|e| format!("无法访问远端会话目录：{e}"))?
    {
        return Ok((None, home));
    }
    sess.sftp
        .canonicalize(root.as_str())
        .await
        .map(|path| (Some(path.to_string()), home))
        .map_err(|e| format!("无法定位远端会话目录：{e}"))
}

/// Claude Code 给一个工作目录起的目录名：路径里每个非字母数字的字符都换成 `-`
/// （`/workspace/nc` → `-workspace-nc`，`D:\work` → `D--work`）。它按 UTF-16 码元逐个替换，
/// 这里照样——一个增补平面字符占两个码元，就是两个 `-`。
fn project_dir_name(cwd: &str) -> String {
    let mut name = String::with_capacity(cwd.len());
    for c in cwd.chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c);
        } else {
            name.extend(std::iter::repeat_n('-', c.len_utf16()));
        }
    }
    name
}

/// 一个工作目录对应的转录文件：只列 `projects` 下那一个目录，取最近修改的
/// `<会话编号>.jsonl`。目录不存在（这个目录下还没跑过 Claude Code）时为 `None`。
///
/// 只列这一个目录、不扫全部项目——手机入口每几秒来问一次。
/// 目录名由上面的规则生成，`/`、`.` 都进不来，所以路径不会跑出 `projects`。
pub(crate) async fn project_history_remote(
    sess: &RusshFileSession,
    projects_root: &str,
    cwd: &str,
) -> Result<Option<HistoryFile>, String> {
    let dir = format!("{projects_root}/{}", project_dir_name(cwd));
    let entries = match sess.sftp.read_dir(dir.as_str()).await {
        Ok(entries) => entries,
        Err(SftpError::Status(status)) if status.status_code == SftpStatusCode::NoSuchFile => {
            return Ok(None);
        }
        Err(e) => return Err(format!("无法读取远端会话目录：{e}")),
    };
    let mut newest: Option<HistoryFile> = None;
    for entry in entries {
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string();
        if !remote_name(&name) {
            continue;
        }
        let Some(session_id) = terminal::session_id(&name) else {
            continue;
        };
        let meta = entry.metadata();
        let file = HistoryFile {
            session_id,
            path: format!("{dir}/{name}"),
            size: meta.size.unwrap_or(0),
            mtime_ms: i64::from(meta.mtime.unwrap_or(0)) * 1000,
        };
        // 修改时间只精确到秒：同一秒里旧会话刚收尾、新会话刚开张时，小的那个才是新的。
        let newer = match &newest {
            Some(old) => {
                file.mtime_ms > old.mtime_ms
                    || (file.mtime_ms == old.mtime_ms && file.size < old.size)
            }
            None => true,
        };
        if newer {
            newest = Some(file);
        }
    }
    Ok(newest)
}

/// 「记录目录读不进去」这句话里的固定片段。
///
/// Rust 没有异常类型，跨层只能靠字符串传语义；上层用 [`is_history_denied`] 认它，
/// 从而把「没权限」与「真没有记录」分开（前者重试不会好，后者会）。
pub(crate) const DENIED_MARKER: &str = "记录目录不允许当前账号读取";

/// 这条错误是不是「读得进去的目录一个都没有」。
pub(crate) fn is_history_denied(err: &str) -> bool {
    err.contains(DENIED_MARKER)
}

/// 远端 `~/.claude/sessions` 的真实路径。老版本 Claude Code 不写这个目录，那时为 `None`。
///
/// 这里是 Claude Code 自己的**活跃会话注册表**：进程在 ⇒ `<pid>.json` 在，进程退 ⇒ 文件被删。
/// 比「按修改时间猜哪份记录是当前会话」准，手机侧在工作目录未知时靠它定位（12-05 实测 2.1.331）。
/// 局限：改过 `CLAUDE_CONFIG_DIR` 的话注册表在别处，这里只认默认位置。
pub(crate) async fn claude_sessions_dir(sess: &RusshFileSession) -> Result<Option<String>, String> {
    let home = sess
        .sftp
        .canonicalize(".")
        .await
        .map_err(|e| format!("无法定位远端主目录：{e}"))?;
    let dir = format!(
        "{}/.claude/sessions",
        home.to_string().trim_end_matches('/')
    );
    if !sess
        .sftp
        .try_exists(dir.as_str())
        .await
        .map_err(|e| format!("无法访问远端会话注册表：{e}"))?
    {
        return Ok(None);
    }
    sess.sftp
        .canonicalize(dir.as_str())
        .await
        .map(|path| Some(path.to_string()))
        .map_err(|e| format!("无法定位远端会话注册表：{e}"))
}

/// 一条活跃的 Claude Code 会话，来自 `~/.claude/sessions/<pid>.json`。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct LiveSession {
    pub pid: u32,
    pub session_id: String,
    /// 工作目录。老版本与异常文件里可能没有。
    pub cwd: Option<String>,
    /// `interactive` / `background`。没有这个字段（2.1.145 之前）按 `interactive` 算。
    pub kind: String,
}

/// 每次最多看几个注册表文件、每个读多少字节。注册表是几十字节的元数据，不是正文。
const MAX_REGISTRY_FILES: usize = 64;
const MAX_REGISTRY_BYTES: u64 = 64 * 1024;

/// 远端此刻活着的 Claude Code 会话。目录不存在（老版本）时返回空表，不是错误。
///
/// 单个文件坏掉、读不到、字段缺失都只跳过那一条（fail-open）：一条坏文件不该把
/// 「手机上看不到记录」变成「手机上报错」。
pub(crate) async fn live_sessions(sess: &RusshFileSession) -> Result<Vec<LiveSession>, String> {
    let Some(dir) = claude_sessions_dir(sess).await? else {
        return Ok(Vec::new());
    };
    let entries = sess
        .sftp
        .read_dir(dir.as_str())
        .await
        .map_err(|e| format!("无法读取远端会话注册表：{e}"))?;
    let mut lives = Vec::new();
    for entry in entries.take(MAX_REGISTRY_FILES) {
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string();
        // `<pid>.json` 是会话；`<pid>.<随机>.key` 是配对凭据，不读。
        if !name.ends_with(".json") || !remote_name(&name) {
            continue;
        }
        let path = format!("{dir}/{name}");
        let Ok(raw) = read_registry_file(sess, path.as_str()).await else {
            continue;
        };
        let Some(live) = parse_live_session(&raw) else {
            continue;
        };
        lives.push(live);
    }
    Ok(lives)
}

async fn read_registry_file(sess: &RusshFileSession, path: &str) -> Result<Vec<u8>, String> {
    let opened = sess
        .sftp
        .open(path)
        .await
        .map_err(|e| format!("无法打开会话注册表：{e}"))?;
    let mut bytes = Vec::new();
    opened
        .take(MAX_REGISTRY_BYTES)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| {
            sess.sftp.note_io_error(&e);
            format!("无法读取会话注册表：{e}")
        })?;
    Ok(bytes)
}

fn parse_live_session(raw: &[u8]) -> Option<LiveSession> {
    let value: serde_json::Value = serde_json::from_slice(raw).ok()?;
    let pid = u32::try_from(value.get("pid")?.as_u64()?).ok()?;
    let session_id = value.get("sessionId")?.as_str()?.to_owned();
    if !safe_session_id(&session_id) {
        return None;
    }
    let cwd = value
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|cwd| !cwd.is_empty())
        .map(str::to_owned);
    let kind = value
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("interactive")
        .to_owned();
    Some(LiveSession {
        pid,
        session_id,
        cwd,
        kind,
    })
}

/// 会话编号只允许字母数字与 `-`：它会被拼进远端路径，不能带 `/`、`..` 之类。
fn safe_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// 按会话编号精确取那一份转录：`projects/<目录名>/<会话编号>.jsonl`。
///
/// 目录名规则与 Claude Code 一致（[`project_dir_name`]，两边都是逐字符替换），所以拼出来
/// 就是它写的那一处。文件还没生成（刚启动、还没说话）时为 `None`，由调用方决定怎么退。
pub(crate) async fn project_history_exact(
    sess: &RusshFileSession,
    projects_root: &str,
    cwd: &str,
    session_id: &str,
) -> Result<Option<HistoryFile>, String> {
    if !safe_session_id(session_id) {
        return Ok(None);
    }
    let dir = format!("{projects_root}/{}", project_dir_name(cwd));
    let path = format!("{dir}/{session_id}.jsonl");
    let Ok(meta) = sess.sftp.metadata(path.as_str()).await else {
        return Ok(None);
    };
    Ok(Some(HistoryFile {
        session_id: session_id.to_owned(),
        path,
        size: meta.size.unwrap_or(0),
        mtime_ms: i64::from(meta.mtime.unwrap_or(0)) * 1000,
    }))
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

/// 读一个会话文件的尾部并解析。`limit` 是尾部最多读多少字节（手机入口每次轮询都可能重读，所以读得少）。`cached_cwd` 已知时省掉一次读文件头。
pub(crate) async fn read_remote_tail(
    sess: &RusshFileSession,
    mut file: HistoryFile,
    cached_cwd: Option<String>,
    limit: u64,
) -> Result<HistoryRead, String> {
    verify_remote_path(sess, &file).await?;
    let mut input = sess
        .sftp
        .open(file.path.as_str())
        .await
        .map_err(|e| format!("无法打开会话文件：{e}"))?;
    let meta = input.metadata().await.map_err(|e| {
        sess.sftp.note_sftp_error(&e);
        format!("无法读取会话属性：{e}")
    })?;
    file.size = meta.size.unwrap_or(file.size);
    let start = terminal::tail_start_within(file.size, limit);
    let cwd = if cached_cwd.is_some() {
        cached_cwd
    } else {
        let mut prefix = Vec::new();
        (&mut input)
            .take(terminal::PREFIX_BYTES)
            .read_to_end(&mut prefix)
            .await
            .map_err(|e| {
                sess.sftp.note_io_error(&e);
                e.to_string()
            })?;
        tauri::async_runtime::spawn_blocking(move || terminal::prefix_cwd(&prefix))
            .await
            .map_err(|e| e.to_string())?
    };
    input.seek(SeekFrom::Start(start)).await.map_err(|e| {
        sess.sftp.note_io_error(&e);
        format!("无法定位最新会话记录：{e}")
    })?;
    let mut bytes = Vec::new();
    input
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| {
            sess.sftp.note_io_error(&e);
            format!("无法读取会话记录：{e}")
        })?;
    tauri::async_runtime::spawn_blocking(move || terminal::parse_tail(&file, &bytes, start, cwd))
        .await
        .map_err(|e| format!("解析会话失败：{e}"))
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

    #[test]
    fn project_dir_names_match_what_claude_code_uses() {
        assert_eq!(project_dir_name("/workspace/nc"), "-workspace-nc");
        assert_eq!(project_dir_name("D:\\work\\nc"), "D--work-nc");
        assert_eq!(project_dir_name("/home/u/my.project"), "-home-u-my-project");
        // 目录名里只剩字母数字与 `-`：`/`、`.` 都进不来，路径跑不出 projects。
        assert_eq!(project_dir_name("../../etc"), "------etc");
        assert_eq!(project_dir_name("/a/b/../c"), "-a-b----c");
        // 增补平面的字符占两个 UTF-16 码元，Claude Code 那边按码元替换，是两个 `-`。
        assert_eq!(project_dir_name("/x😀y"), "-x--y");
        assert_eq!(project_dir_name(""), "");
    }

    /// 权限与空目录必须能分开认：前者重试不会好。
    ///
    /// 判据不能只靠 `starts_with` 之类的形状——上层拿到的是一条拼进日志的句子，
    /// 标记只是它的一个片段。
    #[test]
    fn denied_records_are_recognizable_but_plain_failures_are_not() {
        assert!(is_history_denied(&format!(
            "这台机器上的 Claude Code {DENIED_MARKER}（3 个目录读不进去）"
        )));
        assert!(is_history_denied(DENIED_MARKER));
        assert!(!is_history_denied(
            "无法读取远端会话目录：connection closed"
        ));
        assert!(!is_history_denied("无法定位远端主目录：not found"));
        assert!(!is_history_denied(""));
    }
}
