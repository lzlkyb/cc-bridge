//! 手机文件的三个写操作：新建目录、同目录改名、删除（文件、符号链接或空目录）。
//!
//! 都不覆盖、不递归：改名撞名直接拒，删目录只删空的——手机上误触比电脑容易得多，
//! 整棵目录的删除留给电脑端。校验、权限与「令牌 / SSH 实例仍是那一个」的复核都复用
//! `http_files`；父目录按真实路径解析，最后一段不解析（删符号链接删的是链接本身）。
//! 每次操作写一条审计，记设备、会话与路径。
use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::StatusCode as SftpStatus;
use serde::Deserialize;

use super::http::{audit, json_error, DeviceAuth, ReqCtx};
use super::http_files::{
    acquire, invalid_path, path_or_home, recheck, remote_error, session, upload_target, valid_name,
};
use super::store;
use crate::commands::terminal_history_cmds::remote_file_session;
use crate::commands::RusshFileSession;
use crate::state::AppState;

#[derive(Default, Deserialize)]
pub(super) struct OpQuery {
    path: Option<String>,
    /// 改名时的新名字（只是名字，不含目录：不支持顺手挪到别处）。
    name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    MakeDir,
    Rename,
    Delete,
}

impl Op {
    fn audit(self) -> &'static str {
        match self {
            Self::MakeDir => "mobile_file_mkdir",
            Self::Rename => "mobile_file_rename",
            Self::Delete => "mobile_file_delete",
        }
    }

    fn done(self) -> &'static str {
        match self {
            Self::MakeDir => "created",
            Self::Rename => "renamed",
            Self::Delete => "deleted",
        }
    }
}

pub(super) async fn make_dir(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<ReqCtx>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<OpQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    run(state, ctx, device, id, Op::MakeDir, query).await
}

pub(super) async fn rename(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<ReqCtx>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<OpQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    run(state, ctx, device, id, Op::Rename, query).await
}

pub(super) async fn delete(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<ReqCtx>,
    device: DeviceAuth,
    Path(id): Path<String>,
    query: Result<Query<OpQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    run(state, ctx, device, id, Op::Delete, query).await
}

fn read_only() -> Response {
    json_error(
        StatusCode::FORBIDDEN,
        "read-only",
        "此设备只能查看，不能修改文件",
    )
}

fn taken() -> Response {
    json_error(
        StatusCode::CONFLICT,
        "file-exists",
        "已有同名的文件或目录，请换一个名字",
    )
}

fn gone() -> Response {
    json_error(
        StatusCode::NOT_FOUND,
        "file-missing",
        "文件已不存在，请刷新目录",
    )
}

fn join(parent: &str, name: &str) -> String {
    format!("{}/{name}", parent.trim_end_matches('/'))
}

/// 这个路径上有没有东西（不跟随符号链接）。不是「没有」也不是「有」就报远端错误。
async fn present(remote: &RusshFileSession, path: &str) -> Result<Option<bool>, Box<Response>> {
    match remote.sftp.symlink_metadata(path).await {
        Ok(attrs) => Ok(Some(attrs.file_type().is_dir())),
        Err(SftpError::Status(status)) if status.status_code == SftpStatus::NoSuchFile => Ok(None),
        Err(_) => Err(Box::new(remote_error())),
    }
}

async fn run(
    state: Arc<AppState>,
    ctx: ReqCtx,
    device: DeviceAuth,
    id: String,
    op: Op,
    query: Result<Query<OpQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    // 先拒只读设备：不碰 SFTP，也不占文件操作的并发名额。
    if device.authed.permission != store::PERMISSION_APPROVE {
        return read_only();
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
    let new_name = match (op, query.name.as_deref()) {
        (Op::Rename, Some(new)) if valid_name(new) => Some(new.to_owned()),
        (Op::Rename, _) => return invalid_path(),
        _ => None,
    };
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
    let remote = match remote_file_session(&state, &session.connection_id).await {
        Ok(r) => r,
        Err(_) => return remote_error(),
    };
    let parent = match path_or_home(&remote, Some(parent.to_owned())).await {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let target = join(&parent, name);
    // 「动远端 + 写审计」放进独立任务：客户端中途断开会取消这个处理器，但 SFTP 请求可能已发出并生效。
    // 若审计写在处理器里，断开连接就能让删除、改名生效却不留记录。
    let task = tauri::async_runtime::spawn(async move {
        let outcome = apply(&remote, op, &target, &parent, new_name.as_deref(), || {
            recheck(&state, &device, &session, true)
        })
        .await;
        // 只审计真正动手过或被远端拒绝的操作；前面的参数与权限校验失败不记。
        let (success, error) = match &outcome {
            Ok(_) => (true, None),
            Err(_) => (false, Some("远端文件操作未完成".to_owned())),
        };
        let params = serde_json::json!({
            "device": device.authed.name,
            "session": session.label,
            "path": target,
            "name": new_name,
        });
        audit(&state, op.audit(), params, success, error, Some(ctx.ip)).await;
        outcome.map_err(|r| *r)
    });
    match task.await {
        Ok(Ok(path)) => {
            Json(serde_json::json!({"status": op.done(), "path": path})).into_response()
        }
        Ok(Err(r)) => r,
        Err(_) => remote_error(),
    }
}

/// 真正动远端的一步。动手前再复核一次身份（`recheck`）：前面的 SFTP 往返期间设备可能已被撤销。
async fn apply<F, Fut>(
    remote: &RusshFileSession,
    op: Op,
    target: &str,
    parent: &str,
    new_name: Option<&str>,
    recheck: F,
) -> Result<String, Box<Response>>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Result<(), Box<Response>>>,
{
    match op {
        Op::MakeDir => {
            if present(remote, target).await?.is_some() {
                return Err(Box::new(taken()));
            }
            recheck().await?;
            remote.sftp.create_dir(target).await.map_err(|_| {
                Box::new(json_error(
                    StatusCode::BAD_GATEWAY,
                    "files-unavailable",
                    "新建目录失败，请检查目录权限",
                ))
            })?;
            Ok(target.to_owned())
        }
        Op::Rename => {
            let dest = join(parent, new_name.unwrap_or_default());
            if dest == target {
                return Ok(dest);
            }
            if present(remote, target).await?.is_none() {
                return Err(Box::new(gone()));
            }
            // 只改大小写（foo → Foo）时跳过这步：在大小写不敏感的远端（Windows OpenSSH、macOS）
            // lstat("Foo") 会命中原文件本身。不覆盖仍由 SFTP v3 RENAME 保证：目标已存在就失败。
            let case_only = target.rsplit('/').next().map(str::to_lowercase)
                == dest.rsplit('/').next().map(str::to_lowercase);
            if !case_only && present(remote, &dest).await?.is_some() {
                return Err(Box::new(taken()));
            }
            recheck().await?;
            // SFTP v3 RENAME 在目标已存在时失败；不要换成会覆盖的 POSIX rename 扩展。
            if remote.sftp.rename(target, dest.as_str()).await.is_err() {
                return Err(Box::new(match present(remote, &dest).await {
                    Ok(Some(_)) => taken(),
                    _ => json_error(
                        StatusCode::BAD_GATEWAY,
                        "files-unavailable",
                        "改名失败，请检查目录权限",
                    ),
                }));
            }
            Ok(dest)
        }
        Op::Delete => {
            let Some(is_dir) = present(remote, target).await? else {
                return Err(Box::new(gone()));
            };
            recheck().await?;
            let removed = if is_dir {
                remote.sftp.remove_dir(target).await
            } else {
                remote.sftp.remove_file(target).await
            };
            removed.map_err(|_| {
                Box::new(if is_dir {
                    json_error(
                        StatusCode::CONFLICT,
                        "dir-not-empty",
                        "只能删除空目录；目录里还有内容或没有权限，请在电脑端处理",
                    )
                } else {
                    json_error(
                        StatusCode::BAD_GATEWAY,
                        "files-unavailable",
                        "删除失败，请检查目录权限",
                    )
                })
            })?;
            Ok(target.to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};

    use super::*;
    use crate::mobile::guard::Entry;
    use crate::mobile::sessions::SessionReport;

    fn report() -> SessionReport {
        serde_json::from_value(serde_json::json!({"id":"tab","connectionId":"conn","sshSessionId":"ssh-current","label":"server","server":"server","cwd":"/workspace","connected":true,"agent":null})).unwrap()
    }

    /// 每次登记一台新设备：`DeviceAuth` 不能克隆，而 `run` 会拿走它。
    async fn device(state: &AppState, permission: &str, name: &str) -> DeviceAuth {
        let now = store::now_ms();
        let hash = super::super::token::hash(&format!("file-ops-{name}"));
        let db = state.db.lock().await;
        store::create_device(&db, name, name, permission, now).unwrap();
        store::create_token(&db, &hash, name, store::ENTRY_TUNNEL, now).unwrap();
        DeviceAuth {
            authed: store::authenticate(&db, &hash, now).unwrap().unwrap(),
            token_hash: hash,
            ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            demand_epoch: state.mobile.demand().epoch(),
        }
    }

    fn ctx() -> ReqCtx {
        ReqCtx {
            ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            entry: Entry::Loopback,
        }
    }

    fn query(
        path: &str,
        name: Option<&str>,
    ) -> Result<Query<OpQuery>, axum::extract::rejection::QueryRejection> {
        Ok(Query(OpQuery {
            path: Some(path.into()),
            name: name.map(str::to_owned),
        }))
    }

    /// 只读设备、越界路径、不合规的新名字，都在碰 SFTP 之前就被拒。
    #[tokio::test]
    async fn bad_requests_are_refused_before_any_remote_access() {
        let state = super::super::testing::state("file-ops");
        state.config.write().await.ssh_enabled = true;
        state.mobile.sessions().replace(vec![report()]);
        let viewer = device(&state, store::PERMISSION_READ, "viewer").await;
        let res = run(
            Arc::clone(&state),
            ctx(),
            viewer,
            "tab".into(),
            Op::Delete,
            query("/workspace/a", None),
        )
        .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        let state = super::super::testing::state("file-ops-paths");
        state.config.write().await.ssh_enabled = true;
        state.mobile.sessions().replace(vec![report()]);
        for (i, op, path, name) in [
            (Op::Delete, "/", None),
            (Op::Delete, "/workspace/..", None),
            (Op::MakeDir, "relative/dir", None),
            (Op::Rename, "/workspace/a", None),
            (Op::Rename, "/workspace/a", Some("../b")),
            (Op::Rename, "/workspace/a", Some("x/y")),
            (Op::Rename, "/workspace/a", Some("..")),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (op, path, name))| (i, op, path, name))
        .collect::<Vec<_>>()
        {
            let phone = device(&state, store::PERMISSION_APPROVE, &format!("phone-{i}")).await;
            let res = run(
                Arc::clone(&state),
                ctx(),
                phone,
                "tab".into(),
                op,
                query(path, name),
            )
            .await;
            assert_eq!(
                res.status(),
                StatusCode::BAD_REQUEST,
                "{op:?} {path} {name:?}"
            );
        }
    }
}
