//! D 方案：russh 长连接上的**文件操作层**。
//!
//! 每个函数都是「先试 russh」的一跳：失败时用 [`RusshError::is_transport`] 区分
//! 「传输层故障（值得回退 / 重试）」与「业务结论（文件不存在、权限不足、冲突、
//! 未授权覆盖……直接上抛）」——回退策略由 `ssh_file_cmds.rs` / `ssh_cmds.rs`
//! 里的调用方统一决定，这样「哪些操作已经迁到 russh」「哪些还挂着兜底」在调用处
//! 一眼可见，不会散落在两层。
//!
//! 🔴 **回退只对传输层故障**（2026-12-15 修）：旧写法是 `if let Ok(...)`，任何 Err
//! 都落到 helper 重放一遍。业务错误（`ERR_FILE_CONFLICT`、目标已存在、权限不足）
//! 换条通路问同一台服务器仍是同一份结论，只会白等；最糟的是「未授权覆盖」被
//! 重放成静默覆盖。
//!
//! 🔴 **列目录已不挂任何回退**（2026-11-24）：`ssh_cmds::ssh_sftp_list` 只调
//! [`russh_list_dir`]，失败即返回——无权限目录曾静默掉进「helper `ls` → 一次性
//! ssh `ls`」链，第③级是完整 TCP+认证握手（秒级），而权限不足换协议问同一台
//! 服务器还是不足，纯属白付。完整取舍见 `ssh_sftp_list` 的 doc 注释。
//! 读/写（`russh_read_file` / `russh_write_file`）仍保留 helper 兜底，理由见
//! `ssh_file_cmds` 模块头——那条链是零握手，不慢。
//!
//! ## 失效会话（2026-12-15）
//!
//! 所有操作都经 [`run_on_session`] 执行：传输层失败（超时 / IO / 会话关闭）会
//! 立刻摘掉这条死会话，下一次自动重建；同一连接上排队的后续请求在 [`RusshSftp`]
//! 层就被「已失效」短路，不再各等满一次超时（旧实现一次保存串行等 60–90 秒）。
//!
//! ## 与旧路径的语义对齐（灰度期间必须逐条一致）
//!
//! | 关注点 | 旧路径 | 本模块 |
//! |---|---|---|
//! | 列目录 | `ls -la` + GNU/BSD 双语法解析 | SFTP `read_dir`，结构化字段 |
//! | 文件名 | 纯文件名（` -> target` 拆进 `link_target` 字段） | 同左（readlink 补齐） |
//! | 软链目标类型 | 不补（`link_target_is_dir=false`，双击进编辑器） | 跟随 stat 补齐（目标是目录则双击进入） |
//! | 读限流 | `f.read(PREVIEW_BYTES)` 恒定 256 KB | `take(MAX_EDIT_BYTES)`，`truncated` 按实际读取量判 |
//! | 换行符 | 含 `\r\n` → crlf，内容归一成 LF | 同左 |
//! | 写原子性 | 远端 python `os.replace` | SFTP `rename`（服务端原子） |
//! | 乐观锁 | mtime 比对，冲突返回 `ERR_FILE_CONFLICT` | 同左 |
//! | 二进制文件 | 返回 `ERR_FILE_BINARY` 前缀 | 同左 |
//!
//! 🔴 **P0-2 在这里被修掉**：旧 `read_script` 恒定只读 256 KB，但 `truncated`
//! 只在文件 > 2 MB 时为 true——于是一个 1 MB 的配置文件打开只见到前 256 KB、
//! 却显示「可编辑」，保存后远端文件被静默截断成 256 KB。
//! 本模块 `truncated` 由「实际读到的字节数 < 文件大小」推导，那条缝不存在。
//!
//! 🔴 **软链写破坏（2026-11-24 修）**：`rename` **不跟随目标 symlink**——直接
//! rename 到链接路径会把链接本身替换成普通文件：用户读到的是目标内容，存下去的
//! 却是个新文件，真正的目标没改、链接静默消失。写前必须解析出真实落点
//! （[`resolve_rename_target`] / [`decide_rename_target`]）；helper 与 scp 两条
//! 旧路径在 `ssh_file_cmds::finalize_script_py` 的远端 python 里做同一件事。

use futures_util::future::join_all;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::fs::DirEntry as SftpDirEntry;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use std::sync::atomic::AtomicU64;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::ssh_cmds::{SshFileEntry, SshLink, TransferHooks, ERR_TARGET_EXISTS, PART_SUFFIX};
use super::ssh_file_cmds::{ERR_FILE_BINARY, ERR_FILE_CONFLICT, MAX_EDIT_BYTES};
use super::ssh_russh_cmds::{is_transport_sftp, run_on_session, RusshError, RusshFileSession};
use crate::encoding::{decode_panel_text, encode_panel_text};
use crate::ssh_proxy::PendingCreds;
use crate::state::AppState;

/// 内联保存的临时文件序号。进程内自增，保证同一文件的并发写不落在同一个临时名上。
///
/// `pub(super)` 是因为旧路径 `ssh_file_cmds::ssh_file_upload_edited` 也要用它：
/// 那边原来用本机 pid 当 nonce（而注释写着「随机数」），两次回传同一文件会互相截断。
/// 两条路径共用同一个序号源，「唯一」这件事就只有一处实现。
static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 取下一个写序号。给旧路径的回传临时名用（见 `WRITE_SEQ` 的注释）。
pub(super) fn next_write_seq() -> u64 {
    WRITE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// SFTP 错误统一转成字符串。
///
/// 保留给「不经过 russh 文件层」的调用点（例如 `terminal_clipboard` 的
/// `canonicalize`）。需要区分传输/业务错误的路径请直接用 `RusshError`。
pub(super) fn map_sftp_err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// 把一个 SFTP 目录条目映射成前端的 `SshFileEntry`。
///
/// 纯函数，可单测——字段映射错了会直接表现为「大小全是 0」「目录不识别」，
/// 而这种 bug 在真机上要连服务器才能看见。
///
/// 软链的 `link_target` / `link_target_is_dir` 在这里给默认值，由
/// [`russh_list_dir`] 列完目录后补（readlink / 跟随 stat 是 I/O，进不了纯函数）。
fn attrs_to_entry(e: &SftpDirEntry) -> Option<SshFileEntry> {
    // `read_dir` 已过滤 `.` / `..`；再防一次空名（异常服务器可能返回）。
    // 走 `Display`（内部即 `from_utf8_lossy`）：非 UTF-8 的文件名不会 panic，
    // 只会变成替换字符——比旧路径 `ls` 的输出更宽容。
    let name = e.file_name().to_string();
    if name.is_empty() {
        return None;
    }
    let md = e.metadata();
    let ft = e.file_type();
    Some(SshFileEntry {
        // SFTP 的 readdir 是 **lstat 语义**（不跟随软链），与 `ls -la` 一致：
        // 软链到目录也报 is_dir=false / is_symlink=true。
        is_dir: ft.is_dir(),
        is_symlink: ft.is_symlink(),
        size: md.size.unwrap_or(0),
        // atime/mtime 是 Option<u32>（SFTP v3 只有 32 位）；取不到给 0，
        // 与旧路径 BSD 降级时 mtime 置 0 的行为一致。
        mtime: md.mtime.unwrap_or(0) as i64,
        name,
        // 软链目标由调用方补齐；默认「无目标、目标不是目录」。
        link_target: None,
        link_target_is_dir: false,
        // 归属与权限位：前端据此预标「你不可读」。`permissions` 带 S_IF* 类型位，
        // 剥到 0o7777 再给前端（与 setstat 的 `perm_bits` 同一语义，前端不必再掩码）。
        // 软链报的是**链接本身**的 uid/gid/mode（readdir 是 lstat 语义，mode 恒 0777
        // 左右）——预标按条目判，目标可读性交给「读失败的归属诊断」，两套语义不混。
        uid: md.uid,
        gid: md.gid,
        mode: md.permissions.map(perm_bits),
    })
}

/// mode 的高 4 位是否标着「这是软链」（S_IFLNK = 0o120000）。
fn mode_is_symlink(permissions: Option<u32>) -> bool {
    permissions.is_some_and(|m| {
        russh_sftp::protocol::FileMode::from_bits_truncate(m) == russh_sftp::protocol::FileMode::LNK
    })
}

/// 列目录。失败返回 Err，由调用方（`ssh_sftp_list`）直接报错——无回退。
pub(super) async fn russh_list_dir(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    path: &str,
) -> Result<Vec<SshFileEntry>, RusshError> {
    let path = path.to_string();
    run_on_session(state, link, creds, "list_dir", move |sess| async move {
        let rd = sess.sftp.read_dir(path.as_str()).await?;
        let mut entries: Vec<SshFileEntry> = rd.filter_map(|e| attrs_to_entry(&e)).collect();

        // 软链条目补两个字段：目标字符串（展示 `link -> target`，与 `ls -la` 一致）
        // 与目标是否为目录（决定双击时「进入」还是「编辑」）。
        //
        // 为什么要单独取：readdir 是 lstat 语义，只给链接自己的属性；目标是什么
        // 必须再问服务器。`metadata`（STAT）**跟随**软链，一次调用同时拿到目标类型。
        //
        // 并发发：N 个软链也约等于一个 RTT。旧路径（`ls -la`）的目标是免费的
        // （就在输出行里），这里不并发就会在软链密集的目录（/etc/alternatives 那种）
        // 明显比旧路径慢——russh 处处更快，唯独这一项不能退步。
        let link_paths: Vec<String> = entries
            .iter()
            .filter(|e| e.is_symlink)
            .map(|e| join_remote(&path, &e.name))
            .collect();
        if !link_paths.is_empty() {
            let readlinks = join_all(link_paths.iter().map(|p| sess.sftp.read_link(p))).await;
            let stats = join_all(link_paths.iter().map(|p| sess.sftp.metadata(p))).await;
            // 传输层故障必须往上传：连接已死，返回半份目录只会让用户反复点进空目录。
            // 业务错误（断链 / 权限）照旧降级成「不显示目标」。
            for error in readlinks
                .iter()
                .filter_map(|r| r.as_ref().err())
                .chain(stats.iter().filter_map(|r| r.as_ref().err()))
            {
                if is_transport_sftp(error) {
                    return Err(error.clone().into());
                }
            }
            let mut links = readlinks.into_iter();
            let mut stats_it = stats.into_iter();
            for e in &mut entries {
                if !e.is_symlink {
                    continue;
                }
                // readlink 失败（罕见）：退化成不显示目标，不影响其它字段。
                e.link_target = links.next().and_then(|r| r.ok()).map(|s| s.to_string());
                // 跟随 stat 失败：目标断裂/成环，视为「不是目录」（双击进编辑器，
                // 读失败时前端本就会给「用本机编辑器打开」的出路）。
                e.link_target_is_dir = stats_it
                    .next()
                    .and_then(|r| r.ok())
                    .and_then(|m| m.permissions)
                    .is_some_and(|m| {
                        russh_sftp::protocol::FileMode::from_bits_truncate(m)
                            .contains(russh_sftp::protocol::FileMode::DIR)
                    });
            }
        }
        Ok(entries)
    })
    .await
}

/// 拼远端路径。SFTP 在线上是 POSIX 风格，但**不要**在这里做 canonicalize：
/// 用户可能正停在一个软链目录里，规范化会把路径改成它不认识的样子。
fn join_remote(dir: &str, name: &str) -> String {
    if dir.is_empty() || dir == "/" {
        format!("/{name}")
    } else if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// 内联保存的写临时文件名。
///
/// 🔴 **每次写都必须不同**。旧路径的临时名带的是远端 shell 的 pid，而每次保存
/// 都新起一个 ssh 会话，pid 天然不重复。russh 长连接没这个性质：只用本机 pid
/// 的话，同一文件在两个标签页里同时打开、先后点保存，两次写会落到同一个临时
/// 文件上互相截断，最后 rename 出去的是半份内容——而且是静默的。
/// 所以 seq 由调用方传进程内自增计数器，这个函数本身保持纯粹以便单测。
fn write_tmp_path(path: &str, pid: u32, seq: u64) -> String {
    format!("{path}.ccb-write-{pid}.{seq}.tmp")
}

/// 上传的写临时文件名。同 `write_tmp_path` 的理由。
fn upload_tmp_path(remote: &str, pid: u32, seq: u64) -> String {
    format!("{remote}.ccb-up-{pid}.{seq}.tmp")
}

/// 权限位掩码：只保留权限相关的 12 位（rwx + setuid/setgid/sticky）。
///
/// 与旧路径远端 python 的 `st.st_mode & 0o7777` 逐位一致。file-type 位
/// （`S_IFREG`/`S_IFDIR` 等高 4 位）必须剥掉：把它们一起喂给 `setstat`
/// 有可能让服务器改掉文件类型，那比权限不对严重得多。
fn perm_bits(mode: u32) -> u32 {
    mode & 0o7777
}

/// 建目录。**语义对齐旧路径的 `mkdir -p`**：父目录不存在时逐级创建，
/// 已存在的层级不算错误。
///
/// 不能只调 `create_dir`：旧路径是 `mkdir -p`，用户在面板里「新建 a/b/c」
/// 时旧路径会一路建下去， russh 路径若只建一层就会报「父目录不存在」——
/// 同一個操作两条路径一个成一个败，用户完全无法理解。
pub(super) async fn russh_mkdir(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    path: &str,
) -> Result<(), RusshError> {
    let path = path.to_string();
    run_on_session(state, link, creds, "mkdir", move |sess| async move {
        let mut cur = String::new();
        for seg in path.split('/') {
            if seg.is_empty() {
                // 前导 `/` 或 `//`：累积根前缀，不当成一段。
                if cur.is_empty() {
                    cur.push('/');
                }
                continue;
            }
            cur = join_remote(&cur, seg);
            if !sess.sftp.try_exists(&cur).await? {
                match sess.sftp.create_dir(&cur).await {
                    Ok(()) => {}
                    // 预检与创建之间被别人建出来：`mkdir -p` 语义视为成功。
                    // 这里只在复查确实存在时才算成功；其余（权限不足 / 父路径是
                    // 文件）原样上抛，不让「失败但有别人建过」把真错误吞掉。
                    Err(error) if !is_transport_sftp(&error) => {
                        match sess.sftp.try_exists(&cur).await {
                            Ok(true) => {}
                            Ok(false) => return Err(error.into()),
                            Err(probe) if is_transport_sftp(&probe) => return Err(probe.into()),
                            Err(_) => return Err(error.into()),
                        }
                    }
                    Err(error) => return Err(error.into()),
                }
            }
        }
        Ok(())
    })
    .await
}

/// SFTP 的 `NoSuchFile` 业务错误（目标在两次请求之间消失）。
fn is_missing_sftp(error: &SftpError) -> bool {
    matches!(
        error,
        SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile
    )
}

/// 删除一个条目，**语义对齐旧路径的 `rm -rf`**：目录递归删。
///
/// 用**显式栈**而非递归函数：深层目录树（node_modules 那种）会把递归爆栈，
/// 而「删到一半 panic」会让远端留下一半文件，比删失败更糟。
/// 软链不会被当成目录递归（readdir 是 lstat 语义），所以没有循环风险。
///
/// `NoSuchFile` 一律视为已删除：`rm -rf` 在条目并发消失（编辑器写临时文件、
/// 别的进程清理）时继续删其余项，russh 路径也必须如此，否则递归删一半失败、
/// 下次重试仍然报同一个「不存在」。
pub(super) async fn russh_remove(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    path: &str,
) -> Result<(), RusshError> {
    let path = path.to_string();
    run_on_session(state, link, creds, "remove", move |sess| async move {
        // 后序：先删干净子项，再删目录本身。用 Vec 当栈，弹出即处理。
        let mut stack: Vec<(String, bool)> = vec![(path, false)];
        while let Some((p, visited)) = stack.pop() {
            let md = match sess.sftp.symlink_metadata(&p).await {
                Ok(md) => md,
                Err(error) if is_missing_sftp(&error) => continue,
                Err(error) => return Err(error.into()),
            };
            let is_dir = md.permissions.is_some_and(|m| {
                // SFTP v3 没有独立 file-type 字段，要从 mode 的高 4 位判。
                russh_sftp::protocol::FileMode::from_bits_truncate(m)
                    .contains(russh_sftp::protocol::FileMode::DIR)
            });
            if !is_dir {
                match sess.sftp.remove_file(&p).await {
                    Ok(()) => {}
                    Err(error) if is_missing_sftp(&error) => {}
                    Err(error) => return Err(error.into()),
                }
                continue;
            }
            if !visited {
                // 第一次遇到目录：把自己重新压栈（标记已访问），再把子项压上去。
                // 子项后入先出 ⇒ 目录本身最后才被 remove_dir，此时它已空。
                stack.push((p.clone(), true));
                let rd = match sess.sftp.read_dir(&p).await {
                    Ok(rd) => rd,
                    // 目录在展开前已被删掉：没有子项要清，直接跳过。
                    Err(error) if is_missing_sftp(&error) => continue,
                    Err(error) => return Err(error.into()),
                };
                for e in rd {
                    let child = e.path().to_string();
                    stack.push((child, false));
                }
            } else {
                match sess.sftp.remove_dir(&p).await {
                    Ok(()) => {}
                    Err(error) if is_missing_sftp(&error) => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        Ok(())
    })
    .await
}

/// rename 预检命中（目标已存在）时返回的标记串。
///
/// 三级回退的每一级都用同一个串：russh 侧直接 `Err` 它；helper 侧命令
/// `echo` 它并以退出码 1 收尾；一次性 ssh 侧退出码非零让输出进错误串。
/// 前端判据统一 `cleanErr(e).includes("TARGET_EXISTS")`（红线：禁 startsWith，
/// 错误串前面还可能挂着「远程命令失败（退出码 1）：」这类前缀）。
pub(super) const RENAME_TARGET_EXISTS: &str = "TARGET_EXISTS";

/// 重命名 / 移动一个条目（文件、目录、软链——**动链接本身**）。
///
/// **条目级语义**（与资源管理器一致）：`deploy.sh` 这种软链条目重命名后
/// 仍是软链。这与「编辑软链文件内容」时解析到目标再写
/// （[`resolve_rename_target`]）是**两套故意不同的语义**，别「顺手统一」——
/// 前者用户操作的对象是眼前这个条目，后者用户操作的是条目背后的内容。
///
/// **覆盖**：`overwrite=false` 时先预检目标，命中即返回
/// [`RENAME_TARGET_EXISTS`]，由前端弹确认、用户点「覆盖」后才带
/// `overwrite=true` 重来。没有静默覆盖路径。
///
/// **预检用 lstat 语义**（`symlink_metadata`）而非 `try_exists`（stat 跟随
/// 软链）：目标是**断链软链**时 stat 报 NoSuchFile，会把「链上还有个条目」
/// 误判成「可以安全覆盖」——而 rename 到断链路径会静默替换掉那个链接。
/// 预检本身拿不准（权限等业务错误）时不猜：放行让 rename 自己去撞；但**传输
/// 层错误必须上抛**（连接已坏，继续发请求只会再等一次超时）。
/// 服务端语义（替换文件 / 拒绝非空目录 / EISDIR）才是最终裁判。
///
/// **不做 EXDEV 回退**：跨文件系统时服务端返回失败，调用方
/// （`ssh_sftp_rename` / `ssh_sftp_move`）自然落到 helper 的 `mv`
/// （自带 copy+delete 回退）。在 russh 内复制一份「读完再写过去」没有意义——
/// 那是 GB 级文件的灾难，且中间失败会留下半份。
pub(super) async fn russh_rename(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    from: &str,
    to: &str,
    overwrite: bool,
) -> Result<(), RusshError> {
    let from = from.to_string();
    let to = to.to_string();
    run_on_session(state, link, creds, "rename", move |sess| async move {
        if !overwrite {
            match sess.sftp.symlink_metadata(to.as_str()).await {
                Ok(_) => return Err(RusshError::business(RENAME_TARGET_EXISTS)),
                // 不存在 ⇒ 正常继续；业务性失败（权限等）交给 rename 本身裁判。
                Err(error) if !is_transport_sftp(&error) => {}
                Err(error) => return Err(error.into()),
            }
        }
        match sess.sftp.rename(from.as_str(), to.as_str()).await {
            Ok(()) => Ok(()),
            // 跨文件系统时 OpenSSH sftp-server 回的是泛化的 `Failure`（不是
            // `OpUnsupported`，也没有独立的 EXDEV 码），但 helper 的 `mv` 自带
            // copy+delete 能成功。所以这一种业务结论必须放行回退；其余业务结论
            // （权限不足、目标是目录）是终态，直接上抛。
            Err(SftpError::Status(status)) if status.status_code == StatusCode::Failure => Err(
                RusshError::business(format!("rename 失败：{}", SftpError::Status(status)))
                    .retryable_via_fallback(),
            ),
            Err(error) => Err(error.into()),
        }
    })
    .await
}

/// 取远端 mtime（Unix 秒）。失败返回 Err，调用方兜底（旧路径语义：拿不到就跳过冲突检测）。
pub(super) async fn russh_mtime(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    path: &str,
) -> Result<i64, RusshError> {
    let path = path.to_string();
    run_on_session(state, link, creds, "mtime", move |sess| async move {
        let md = sess.sftp.metadata(path.as_str()).await?;
        Ok(md.mtime.unwrap_or(0) as i64)
    })
    .await
}

/// 读文件内容（限流 + UTF-8 校验 + 换行符归一）。
///
/// 返回的 `truncated` 由**实际读取量**推导，这是 P0-2 的修复点。
pub(super) async fn russh_read_file(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    path: &str,
) -> Result<RusshReadResult, RusshError> {
    let path = path.to_string();
    run_on_session(state, link, creds, "read_file", move |sess| async move {
        // 先 stat：拿总大小（判 truncated）与 mtime（写回乐观锁基线）。
        let md = sess.sftp.metadata(path.as_str()).await?;
        let size = md.size.unwrap_or(0);
        let mtime = md.mtime.unwrap_or(0) as i64;

        let file = sess.sftp.open(path.as_str()).await?;
        // 限流读：最多 MAX_EDIT_BYTES。`take` 在流上截断，不会把整个文件拉进内存。
        let mut limited = file.take(MAX_EDIT_BYTES);
        let mut buf = Vec::new();
        if let Err(error) = limited.read_to_end(&mut buf).await {
            sess.sftp.note_io_error(&error);
            return Err(RusshError::from_remote_io("读取失败", &error));
        }

        // truncated 的唯一正确判据：**实际拿到的比文件总大小少**。
        // 旧路径写的是 `st.st_size > MAX_EDIT_BYTES`，配一条恒定 read(256KB) 的脚本，
        // 于是 256KB–2MB 的文件「没截断却只读到 256KB」，保存即静默丢数据。
        let truncated = (buf.len() as u64) < size;

        // 🔴 用 `decode_panel_text`（UTF-8 优先、GBK 兜底）而不是裸
        // `String::from_utf8`：`take` 按字节数截断，切点落在一个多字节字符中间时
        // 严格 decode 会把合法 UTF-8 文件误判成二进制（>2MB 的中文文件约 1/4
        // 概率踩中）。两条路都容忍尾部残缺；中部有非法字节（真二进制）仍然拒绝。
        // 与旧路径共用同一个函数、同一套语义；GBK 路线另有过 `is_binary_content`
        // 守卫（GBK 几乎能解码任何双字节序列，不拦会把二进制当文本打开）。
        let decoded = decode_panel_text(&buf).map_err(|e| format!("{ERR_FILE_BINARY}: {e}"))?;
        let line_ending = if decoded.crlf { "crlf" } else { "lf" };

        Ok(RusshReadResult {
            content: decoded.text,
            size,
            mtime,
            truncated,
            line_ending: line_ending.to_string(),
            encoding: decoded.encoding.to_string(),
        })
    })
    .await
}

/// russh 读路径的返回。字段与旧 `RemoteFileContent` 一一对应，便于调用方互换。
pub(super) struct RusshReadResult {
    pub(super) content: String,
    pub(super) size: u64,
    pub(super) mtime: i64,
    pub(super) truncated: bool,
    pub(super) line_ending: String,
    /// 编码标签（"utf-8" | "gbk"），写回时按它编码，防止 GBK 文件被静默转码。
    pub(super) encoding: String,
}

/// lstat 看到的路径形态（[`decide_rename_target`] 的输入之一）。
pub(super) enum LstatKind {
    /// 不是软链——含 lstat 业务性失败（不存在 / 权限不到）：照旧写字面路径，
    /// 「保存到新路径」这条路不能因为多一次 lstat 就被改窄。
    NotSymlink,
    /// 是软链。
    Symlink,
}

/// 决定原子 rename 的**落点**。纯函数，三态可单测。
///
/// 🔴 为什么需要它：SFTP/POSIX 的 `rename` **不跟随目标 symlink**。用户编辑一个
/// 软链文件时，读到的是目标的内容（open/read 跟随链接），但若直接 rename 到链接
/// 路径，**链接本身会被替换成一个普通文件**——真正的目标文件没被改，链接静默
/// 消失。用户以为保存成功了，部署结构已坏，且外表完全看不出。
/// 正确语义（vim / nano / VS Code 皆如此）：编辑软链 = 编辑其目标。
///
/// 拿不准（软链但解析失败：断裂 / 成环）时**拒绝保存**，绝不回退到「替换链接」的
/// 老行为——防数据丢失一侧。读取本就不可能成功的链接到不了这一步，能到这里说明
/// 是读取之后发生的变故（TOCTOU），拒绝是对的。
pub(super) fn decide_rename_target(
    literal: &str,
    kind: LstatKind,
    canonicalize: Result<String, String>,
) -> Result<String, String> {
    match kind {
        LstatKind::NotSymlink => Ok(literal.to_string()),
        LstatKind::Symlink => match canonicalize {
            Ok(real) if !real.is_empty() && real != literal => Ok(real),
            // 解析结果与字面相同（异常服务器行为）：没有新信息，照旧。
            Ok(_) => Ok(literal.to_string()),
            Err(e) => Err(format!("无法解析软链目标，已取消保存以免替换掉链接（{e}）")),
        },
    }
}

/// [`decide_rename_target`] 的 I/O 版：lstat 判形态，是软链再 canonicalize
/// （SSH_FXP_REALPATH，服务端解析整条链，含中间目录的软链与相对目标）。
///
/// 🔴 旧实现把 lstat 的**任何**错误都当成「不是软链」继续——僵尸连接上那次
/// 超时于是被静默吞掉，后面继续发 open/write 再各等一轮超时。现在只有
/// `NoSuchFile` 按非软链处理；其余错误（含业务性的权限不足）原样上抛。
pub(super) async fn resolve_rename_target(
    sess: &RusshFileSession,
    path: &str,
) -> Result<String, RusshError> {
    let kind = match sess.sftp.symlink_metadata(path).await {
        Ok(md) if mode_is_symlink(md.permissions) => LstatKind::Symlink,
        Ok(_) => LstatKind::NotSymlink,
        Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
            LstatKind::NotSymlink
        }
        Err(error) => return Err(error.into()),
    };
    let canonicalize = if matches!(kind, LstatKind::Symlink) {
        match sess.sftp.canonicalize(path).await {
            Ok(real) => Ok(real.to_string()),
            // 传输层故障（超时 / 会话失效）必须按 transport 上抛：它要被摘会话、
            // 回退 helper，而不能伪装成「软链解析失败」这种业务拒绝。
            Err(error) if is_transport_sftp(&error) => return Err(error.into()),
            // 业务性失败（断链 / 成环）交给 `decide_rename_target` 决定拒绝保存。
            Err(error) => Err(error.to_string()),
        }
    } else {
        // 不是软链就不必多花一次往返。
        return Ok(path.to_string());
    };
    decide_rename_target(path, kind, canonicalize).map_err(RusshError::business)
}

/// 取原文件权限位，并（在需要时）核对乐观锁。
///
/// 旧实现这里对同一路径发了**两次** `metadata`：第一次 `.ok()` 吞掉超时拿权限，
/// 第二次 `?` 做冲突检查——僵尸连接上就是 30+30=60 秒，而且第一次失败被静默
/// 忽略。现在合并成一次：冲突检查需要时失败直接上抛，只有不需要冲突检查时
/// 才允许把「文件不存在」降级成无权限位。
async fn original_mode(
    sess: &RusshFileSession,
    path: &str,
    expected_mtime: i64,
    force: bool,
) -> Result<Option<u32>, RusshError> {
    let check_conflict = expected_mtime != 0 && !force;
    match sess.sftp.metadata(path).await {
        Ok(md) => {
            if check_conflict {
                let cur = md.mtime.unwrap_or(0) as i64;
                // cur == 0 表示服务器没给 mtime（罕见）：此时不拦，与旧路径一致。
                if cur != 0 && cur != expected_mtime {
                    return Err(RusshError::business(format!(
                        "{ERR_FILE_CONFLICT}: 服务器上的文件在你打开之后被改过（远端 mtime {cur}）"
                    )));
                }
            }
            Ok(md.permissions)
        }
        Err(SftpError::Status(status))
            if !check_conflict && status.status_code == StatusCode::NoSuchFile =>
        {
            Ok(None)
        }
        Err(error) => Err(error.into()),
    }
}

/// 写文件：乐观锁 + 临时文件 + 原子 rename。
///
/// **临时文件必须落在同目录**：SFTP 的 `rename` 由服务端执行，跨文件系统会失败
/// （`EXDEV` 一类），同目录才能保证是服务端的一次原子替换。
// 9 参：path/content/line_ending/encoding 是文件本体，expected_mtime/force 是乐观锁的
// 输入，state/link/creds 是拿会话的固定三件套——彼此独立，打包结构体只会让
// 调用点更长（同 connection_access.rs 的判断）。
#[allow(clippy::too_many_arguments)]
pub(super) async fn russh_write_file(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    path: &str,
    content: &str,
    line_ending: &str,
    encoding: &str,
    expected_mtime: i64,
    force: bool,
) -> Result<RusshWriteResult, RusshError> {
    // 按**原编码 + 原换行**编码：读时把 CRLF 归一成 LF，这里按原文件风格还原；
    // GBK 文件按 GBK 落盘，不会被静默转码成 UTF-8。round-trip 守卫在内
    // （往 GBK 插 emoji 这类不可表示字符时拒绝写入）。放在拿会话之前：
    // 编码失败是纯本地结论，不该为此建连。
    let bytes = encode_panel_text(content, line_ending, encoding)?;
    // 🔴 大小检查放在编码**之后**：GBK 编码后的字节数比同一文本的 UTF-8 表示短，
    // 按 UTF-8 长度判会把本来存得下的 GBK 文件误杀。
    if bytes.len() as u64 > MAX_EDIT_BYTES {
        return Err(RusshError::business(format!(
            "内容超过内联编辑上限（{} MB），请用本机编辑器打开后回传",
            MAX_EDIT_BYTES / 1024 / 1024
        )));
    }
    let path = path.to_string();
    run_on_session(state, link, creds, "write_file", move |sess| async move {
        let bytes = bytes.as_slice();
        // ---- 乐观锁 + 原文件权限位（合并成一次 metadata）----
        // 顺手拿原文件的权限位：下面 rename 前要把它写回临时文件（旧路径 python 的
        // `os.chmod(tmp, st.st_mode & 0o7777)`）。不做的后果是保存后权限变成 SFTP
        // 默认值——0755 的脚本变成 0644 跑不起来，0600 的私钥被放宽成 0644。
        let orig_mode = original_mode(&sess, &path, expected_mtime, force).await?;

        // ---- 解析软链，定 rename 落点 ----
        // 必须赶在临时文件之前：临时名要跟**落点**同目录，否则链接指向别的文件系统时
        // rename 会 EXDEV（同目录才保证是服务端的一次原子替换）。
        let target = resolve_rename_target(&sess, &path).await?;

        // ---- 写临时文件（同目录）----
        let tmp = write_tmp_path(&target, std::process::id(), next_write_seq());
        let mut f = sess
            .sftp
            .open_with_flags(
                &tmp,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await?;
        if let Err(error) = f.write_all(bytes).await {
            // 失败必须清掉半个临时文件，否则同目录会越积越多。
            // 顺序不能反：先 note_io_error 把会话标坏，remove_file 才会被 guard
            // 立刻短路；反过来清理请求会发到僵尸连接上再等满一次超时（多 10 秒）。
            sess.sftp.note_io_error(&error);
            let _ = sess.sftp.remove_file(&tmp).await;
            return Err(RusshError::from_remote_io("写入失败", &error));
        }
        // 显式 close：不等 Drop（Drop 也关，但错误信息会更模糊）。
        if let Err(error) = f.shutdown().await {
            sess.sftp.note_io_error(&error);
            let _ = sess.sftp.remove_file(&tmp).await;
            return Err(RusshError::from_remote_io("写入收尾失败", &error));
        }

        // ---- 原子替换 ----
        // 先把原文件的权限位写到临时文件上，再 rename。放在 rename 之前是因为
        // rename 是服务端的一次原子替换，权限必须跟着内容一起到位；放到 rename
        // 之后会有一个「内容已是新的、权限还是旧的」窗口，且中途失败就留个错权限文件。
        // 失败不阻断：宁可权限不对也要把内容存进去（内容丢了是数据丢失，权限错了是小事）。
        if let Some(mode) = orig_mode {
            let attrs = FileAttributes {
                permissions: Some(perm_bits(mode)),
                ..Default::default()
            };
            if let Err(e) = sess.sftp.set_metadata(&tmp, attrs).await {
                eprintln!("[SSH] russh 写回权限失败（{path}）：{e}");
            }
        }
        // 🔴 覆盖已有文件必须走 `posix-rename@openssh.com` 扩展：OpenSSH
        // sftp-server 的普通 `rename` 在目标已存在时直接回 `SSH_FX_FAILURE`
        // （不覆盖）——编辑已有文件是保存的常态，走普通 rename 每次都会
        // 「保存失败：Failure」。`Ok(false)` 是服务器未声明该扩展（本地判断，
        // 不发包），业务性拒绝也退回普通 rename 由它充当裁判（同上传路径）。
        let replaced = match sess.sftp.posix_rename(&tmp, &target).await {
            Ok(true) => true,
            Ok(false) | Err(SftpError::Status(_)) => false,
            // 传输错误不能吞：后续 rename 只会撞上 guard 的「会话已失效」，真因丢失。
            Err(error) => {
                sess.sftp.note_sftp_error(&error);
                let _ = sess.sftp.remove_file(&tmp).await;
                return Err(error.into());
            }
        };
        if !replaced {
            match sess.sftp.rename(&tmp, &target).await {
                Ok(_) => {}
                Err(error) => {
                    sess.sftp.note_sftp_error(&error);
                    let _ = sess.sftp.remove_file(&tmp).await;
                    // 没有 posix-rename 扩展的服务器上，普通 rename 对已存在目标
                    // 报 Failure（EEXIST）。旧路径的远端 python `os.replace` 能
                    // 覆盖，放行回退 helper；其余结论（权限等）不盲目重放。
                    let retry = matches!(
                        &error,
                        SftpError::Status(status) if status.status_code == StatusCode::Failure
                    );
                    let err: RusshError = error.into();
                    return Err(if retry {
                        err.retryable_via_fallback()
                    } else {
                        err
                    });
                }
            }
        }

        Ok(stat_after_rename(&sess, &target).await)
    })
    .await
}

pub(super) struct RusshWriteResult {
    pub(super) mtime: i64,
    pub(super) size: u64,
}

/// `rename` **成功之后**取新的 mtime/size，回给前端刷新乐观锁基线。
///
/// 🔴 **这一步失败绝不能让整个操作失败**。`rename` 就是成功点，此时远端内容已经是
/// 新的了；若把这里的 `Err` 往上传，调用方（`ssh_file_write` / `ssh_sftp_put` /
/// `ssh_file_upload_edited`）的「russh 失败就回退旧路径」会立刻重做一遍，于是：
/// - **写路径**：旧路径 `write_script` 的乐观锁发现 mtime 已变 ⇒ 返回
///   `ERR_FILE_CONFLICT`。用户看到「服务器上的文件在你打开之后被改过」，
///   **而保存其实已经成功**——这是谎报失败，比慢更伤（用户会以为自己改了没存上）。
/// - **上传路径**：scp 把整个文件重传一遍，白付一次完整握手（本机 OpenSSH 无连接
///   复用，实测约 11 秒），进度条还会从头再走一次。
///
/// 所以这里降级成「基线给 0 + 打一行日志」。基线退化成 0 的代价只是下次保存跳过
/// 冲突检测（少一层保护），远比谎报失败轻。
async fn stat_after_rename(sess: &RusshFileSession, path: &str) -> RusshWriteResult {
    match sess.sftp.metadata(path).await {
        Ok(md) => RusshWriteResult {
            mtime: md.mtime.unwrap_or(0) as i64,
            size: md.size.unwrap_or(0),
        },
        Err(e) => {
            eprintln!("[SSH] russh 已写入成功，但取新 mtime 失败（{path}）：{e}");
            RusshWriteResult { mtime: 0, size: 0 }
        }
    }
}

/// 下载单个文件到本机：流式 + 进度 + 可取消。
///
/// 与旧 scp 路径的三条约定保持一致：
/// 1. 先下到 `<local>.part`，成功才 rename——取消/失败绝不碰用户原有文件；
/// 2. 进度经 `ssh_transfer_progress` 事件回前端（载荷同 `SshTransferProgress`）；
/// 3. 取消靠 `hooks.cancel` 轮询，置位即中断并清掉 `.part`。
///
/// `overwrite=false` 时**发布不许替换**：预检（`ssh_sftp_get` 的存在性检查、
/// `ssh_sftp_get_many` 的整批预检）之后仍可能有同名文件出现，`std::fs::rename`
/// 在 Windows/Unix 上都会静默覆盖。与 scp 路径同一套 `publish_without_replace`。
pub(super) async fn russh_download(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    remote: &str,
    local: &std::path::Path,
    hooks: &TransferHooks,
    overwrite: bool,
) -> Result<(), RusshError> {
    let remote = remote.to_string();
    run_on_session(state, link, creds, "download", move |sess| async move {
        let size = sess.sftp.metadata(remote.as_str()).await?.size.unwrap_or(0);

        let mut rf = sess.sftp.open(remote.as_str()).await?;
        // 后缀与旧 scp 路径**同一个**（`PART_SUFFIX`）：清理逻辑、用户肉眼识别
        // 都不该因为走了 russh 就变成另一种临时文件。
        let part = std::path::PathBuf::from(format!("{}{}", local.display(), PART_SUFFIX));
        let mut lf = tokio::fs::File::create(&part)
            .await
            .map_err(|e| format!("创建本机文件失败：{e}"))?;

        let mut buf = vec![0u8; 64 * 1024];
        let mut done: u64 = 0;
        let mut last_pct: u8 = 0;
        loop {
            // 取消检查放在读之前：用户点取消后不应再拉一轮数据。
            if let Some(c) = &hooks.cancel {
                if c.load(std::sync::atomic::Ordering::Relaxed) {
                    drop(lf);
                    let _ = tokio::fs::remove_file(&part).await;
                    return Err(RusshError::business("传输已取消"));
                }
            }
            let n = match rf.read(&mut buf).await {
                Ok(n) => n,
                Err(error) => {
                    drop(lf);
                    let _ = tokio::fs::remove_file(&part).await;
                    sess.sftp.note_io_error(&error);
                    return Err(RusshError::from_remote_io("读取远端失败", &error));
                }
            };
            if n == 0 {
                break;
            }
            lf.write_all(&buf[..n])
                .await
                .map_err(|e| format!("写本机文件失败：{e}"))?;
            done += n as u64;
            // 只在百分比变化时发：64KB 一块、大文件每秒上千块，全发会把 IPC 打满。
            // checked_div：SFTP 没给 size 时给 0（此时首块 pct 恰为 last_pct 初值，
            // 不会多发），顺带守住分母为 0。
            let pct = (done * 100)
                .checked_div(size)
                .map(|v| v.min(100))
                .unwrap_or(0) as u8;
            if pct != last_pct {
                last_pct = pct;
                hooks.emit_progress(pct);
            }
        }
        lf.flush()
            .await
            .map_err(|e| format!("刷新本机文件失败：{e}"))?;
        drop(lf);
        if overwrite {
            tokio::fs::rename(&part, local)
                .await
                .map_err(|e| format!("下载完成但改名失败：{e}"))?;
        } else {
            // 不替换式发布放在阻塞线程池：`publish_without_replace` 是同步 std API。
            let (from, to) = (part.clone(), local.to_path_buf());
            let published = tokio::task::spawn_blocking(move || {
                super::ssh_batch_cmds::publish_without_replace(&from, &to)
            })
            .await
            .map_err(|e| format!("下载完成但保存失败：{e}"))?;
            if let Err(error) = published {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(RusshError::business(format!(
                    "{ERR_TARGET_EXISTS}: 目标已存在同名文件，未覆盖：{}（{error}）",
                    local.display()
                )));
            }
        }
        hooks.emit_progress(100);
        Ok(())
    })
    .await
}

/// 上传单个本机文件到远端：流式 + 进度 + 可取消。
///
/// 同样先落远端临时名再 rename：取消/失败不会把原文件写成半个。
/// 返回写入后的 `mtime`/`size`——调用方（内联保存、C 路线回传）要拿新 mtime
/// 刷新乐观锁基线，让它在这里顺手 stat 一次，比调用方再发一次请求少一个往返。
///
/// `overwrite=false` 时目标必须**不存在**才落盘（`CCB_TARGET_EXISTS` 前缀）。
/// 批量上传靠它守住「用户没确认覆盖就不许覆盖」——原来只有 scp 路径用
/// `mv --` 保这个语义，russh 这条分支会无条件替换。
pub(super) async fn russh_upload(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    local: &std::path::Path,
    remote: &str,
    hooks: &TransferHooks,
    overwrite: bool,
) -> Result<RusshWriteResult, RusshError> {
    let remote = remote.to_string();
    let local_path = local.to_path_buf();
    run_on_session(state, link, creds, "upload", move |sess| async move {
        let total = tokio::fs::metadata(&local_path)
            .await
            .map_err(|e| format!("读取本机文件信息失败：{e}"))?
            .len();

        let mut lf = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| format!("打开本机文件失败：{e}"))?;
        // 与 `russh_write_file` 同理：软链要先解析出真实落点，否则 rename 会把上传
        // 路径上的软链替换成普通文件（读早就跟随链接，写也必须跟随）。也要赶在临时
        // 名之前——临时名得跟落点同目录。
        let target = resolve_rename_target(&sess, &remote).await?;
        // 目标是否已存在要在**开临时名之前**判：判晚了，覆盖确认虽仍然成立，
        // 但会先白写一份几百 MB 的临时文件再报错。
        let existing = match sess.sftp.symlink_metadata(&target).await {
            Ok(info) => Some(info),
            Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => None,
            Err(error) => return Err(error.into()),
        };
        if let Some(info) = &existing {
            // 与 scp 路径 `rename_remote_cmd` 的两条拒绝理由逐条对齐：
            // 未授权覆盖 → TARGET_EXISTS；目标是目录 → 目录不能被文件覆盖。
            if !overwrite {
                return Err(RusshError::business(format!(
                    "{ERR_TARGET_EXISTS}: 目标已存在同名文件"
                )));
            }
            if info.is_dir() {
                return Err(RusshError::business("目标已存在且是一个目录，无法覆盖"));
            }
        }
        // 与 `russh_write_file` 同理：临时名要每次唯一，否则并发上传同一目标会互相截断。
        let tmp = upload_tmp_path(&target, std::process::id(), next_write_seq());
        let mut rf = sess
            .sftp
            .open_with_flags(
                &tmp,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await?;

        let mut buf = vec![0u8; 64 * 1024];
        let mut done: u64 = 0;
        let mut last_pct: u8 = 0;
        loop {
            if let Some(c) = &hooks.cancel {
                if c.load(std::sync::atomic::Ordering::Relaxed) {
                    drop(rf);
                    let _ = sess.sftp.remove_file(&tmp).await;
                    return Err(RusshError::business("传输已取消"));
                }
            }
            let n = lf
                .read(&mut buf)
                .await
                .map_err(|e| format!("读本机文件失败：{e}"))?;
            if n == 0 {
                break;
            }
            if let Err(error) = rf.write_all(&buf[..n]).await {
                sess.sftp.note_io_error(&error);
                let _ = sess.sftp.remove_file(&tmp).await;
                return Err(RusshError::from_remote_io("写远端失败", &error));
            }
            done += n as u64;
            // 同下载：只在百分比变化时发，分母为 0（拿不到大小）时退成不发。
            let pct = (done * 100)
                .checked_div(total)
                .map(|v| v.min(100))
                .unwrap_or(0) as u8;
            if pct != last_pct {
                last_pct = pct;
                hooks.emit_progress(pct);
            }
        }
        if let Err(error) = rf.shutdown().await {
            sess.sftp.note_io_error(&error);
            let _ = sess.sftp.remove_file(&tmp).await;
            return Err(RusshError::from_remote_io("写入收尾失败", &error));
        }
        drop(rf);
        // 覆盖已确认时才用 posix_rename（服务端替换）；否则用普通 rename——
        // 与 `ssh_resume_transfer` 同一套取舍：目标若在此刻被别人创建，
        // 必须失败而不是覆盖（用户确认的是「替换原有那个」，不是「替换任何人的」）。
        let replaced = if overwrite && existing.is_some() {
            match sess.sftp.posix_rename(&tmp, &target).await {
                Ok(true) => true,
                // 服务器不支持扩展时 `posix_rename` 自己返回 Ok(false)；业务性
                // 拒绝（扩展声明了却不可用之类）也退回普通 rename，由它当裁判。
                Ok(false) | Err(SftpError::Status(_)) => false,
                // 传输错误不能 `unwrap_or(false)` 吞掉：后续 rename 只会撞上
                // guard 的「会话已失效」，真正原因（超时）就丢了。
                Err(error) => {
                    let _ = sess.sftp.remove_file(&tmp).await;
                    return Err(error.into());
                }
            }
        } else {
            false
        };
        if !replaced {
            if let Err(e) = sess.sftp.rename(&tmp, &target).await {
                let _ = sess.sftp.remove_file(&tmp).await;
                return Err(e.into());
            }
        }
        hooks.emit_progress(100);
        Ok(stat_after_rename(&sess, &target).await)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 🔴 接线守卫：`russh_download` 在 `overwrite=false` 时**发布不许替换**。
    ///
    /// `std::fs::rename` 在 Windows 与 Unix 上都会静默覆盖目标，而「已存在同名文件」
    /// 的预检发生在传输**之前**：预检与落盘之间用户往同一目录粘进一个同名文件
    /// （或并行会话写了一份），无条件 rename 就把它吃掉了——这是数据丢失级别，
    /// 不是体验问题。scp 路径用 `publish_without_replace` 守这一点，russh 分支必须同样守。
    ///
    /// 只读源码：这条分支要真跑起来得有台 SFTP 服务器，而「删掉守卫」这种回归
    /// 恰恰是单测该锁的。
    #[test]
    fn download_without_consent_never_replaces_the_target() {
        let body = include_str!("ssh_russh_file.rs");
        let start = body
            .find("pub(super) async fn russh_download(")
            .expect("找不到 russh_download");
        // 顶格 `}` 才是函数收尾（函数内部的花括号都带缩进）。
        let end = body[start..]
            .find("\n}\n")
            .map_or(body.len(), |offset| start + offset);
        let function = &body[start..end];
        assert!(
            function.contains("publish_without_replace"),
            "未授权覆盖时发布必须走 publish_without_replace，否则预检之后冒出来的同名文件会被静默覆盖"
        );
        assert!(
            function.contains("ERR_TARGET_EXISTS"),
            "拒绝覆盖要带 CCB_TARGET_EXISTS 前缀，前端靠它区分「目标已存在」与真失败"
        );
        assert_eq!(
            function.matches("tokio::fs::rename(&part, local)").count(),
            1,
            "直接 rename「只许在 overwrite 分支里出现一次」——多一处就等于有一条无条件覆盖的路径"
        );
    }

    /// 路径拼接要覆盖根目录 / 空目录 / 末尾斜杠三种形态。
    ///
    /// 拼出 `//x` 不是「反正能打开」的小事：部分服务器的 sftp-server 不做规范化，
    /// `//home/x` 会被当成一个不同的路径，表现为「列得出来但打不开」。
    #[test]
    fn join_remote_handles_root_empty_and_trailing_slash() {
        assert_eq!(join_remote("/", "x"), "/x");
        assert_eq!(join_remote("", "x"), "/x");
        assert_eq!(join_remote("/a", "x"), "/a/x");
        assert_eq!(join_remote("/a/", "x"), "/a/x");
        assert_eq!(join_remote("/a/b", "x"), "/a/b/x");
        for dir in ["/", "", "/a", "/a/", "/a/b"] {
            let p = join_remote(dir, "x");
            assert!(!p.contains("//"), "{dir} -> {p}");
            assert!(p.ends_with("/x"), "{dir} -> {p}");
        }
    }

    /// 换行符判据必须与旧路径 `parse_read_output` 逐字一致：
    /// 含 `\r\n` → crlf，否则 lf。两边不一致时，同一个文件走 russh 存回来是 LF、
    /// 走 scp 存回来是 CRLF，用户看到的是「换行莫名变了」。
    #[test]
    fn line_ending_rule_matches_legacy_parser() {
        let decide = |t: &str| if t.contains("\r\n") { "crlf" } else { "lf" };
        assert_eq!(decide("a\r\nb"), "crlf");
        assert_eq!(decide("a\nb"), "lf");
        assert_eq!(decide("plain"), "lf");
        // 纯 \r（老 Mac）不含 \r\n ⇒ 归 lf，与旧路径同结果
        assert_eq!(decide("a\rb"), "lf");
    }

    /// 限流值与旧路径同源：russh 路径能编辑的文件大小必须和 scp 路径一致，
    /// 否则会出现「这条连接能存 2MB、那条只能存 256KB」的分裂。
    #[test]
    fn edit_limit_is_shared_with_legacy_path() {
        assert_eq!(MAX_EDIT_BYTES, 2 * 1024 * 1024);
    }

    /// 🔴 回归（数据丢失级）：**同一文件的并发写不能落在同一个临时名上**。
    ///
    /// 曾经的 bug：临时名只含本机 pid（`{path}.ccb-write-{pid}.tmp`）。旧路径的
    /// 临时名带的是**远端 shell 的 pid**，而每次保存都新起一个 ssh 会话，pid 天然
    /// 不重复——所以旧路径没有这个问题，迁到 russh 长连接后才暴露：同一文件在
    /// 两个标签页里同时打开、先后点保存，两次写互相截断，最后 rename 出去的是
    /// 半份内容，而且没有任何报错。
    #[test]
    fn write_tmp_path_is_unique_per_seq() {
        let a = write_tmp_path("/etc/nginx/nginx.conf", 4242, 0);
        let b = write_tmp_path("/etc/nginx/nginx.conf", 4242, 1);
        assert_ne!(a, b, "同进程、同文件、并发写必须落到不同临时名");
        assert_ne!(a, "/etc/nginx/nginx.conf", "临时名不能就是原路径");
        // 前缀可读：用户在远端 `ls -a` 看到时能认出这是本工具留下的半成品
        assert!(a.starts_with("/etc/nginx/nginx.conf.ccb-write-"));
        assert!(a.ends_with(".tmp"));

        // 不同进程之间也不能撞（两台机器？不，是同机多开——但保持区分更稳）
        assert_ne!(write_tmp_path("/x/f", 1, 7), write_tmp_path("/x/f", 2, 7));
    }

    /// 上传的临时名同理。上传的「并发」更现实：拖拽同一个文件两次、
    /// 或批处理里同一目标出现两回。
    #[test]
    fn upload_tmp_path_is_unique_per_seq() {
        assert_ne!(
            upload_tmp_path("/data/a.bin", 99, 0),
            upload_tmp_path("/data/a.bin", 99, 1)
        );
        assert_ne!(upload_tmp_path("/data/a.bin", 99, 0), "/data/a.bin");
    }

    /// 🔴 回归（谎报失败级）：**`rename` 成功之后的收尾步骤不得把 `Err` 往上传**。
    ///
    /// 曾经的 bug：`russh_write_file` / `russh_upload` 在 rename 成功后用
    /// `metadata(path).map_err(map_sftp_err)?` 取新 mtime。那一步一旦失败，
    /// 调用方「russh 失败就回退旧路径」会立刻重做一遍——写路径于是撞上旧路径
    /// `write_script` 的乐观锁，报 `ERR_FILE_CONFLICT`，用户看到「服务器上的文件
    /// 在你打开之后被改过」，**而保存其实已经成功**。
    ///
    /// 为什么用源级断言而不是普通单测：这个 bug 需要「rename 成功、紧接着的
    /// metadata 失败」这一瞬态，真机上得掐断连接才构造得出来，CI 里做不到。
    /// 所以守**形状**：两个成功点之后都必须走降级 helper，且不允许再出现
    /// 会把 Err 传播出去的 metadata 调用。
    #[test]
    fn no_fallible_stat_after_rename() {
        let src = include_str!("ssh_russh_file.rs");
        // 🔴 needle 必须**运行时拼**，不能在源码里写成完整字面量：
        // `include_str!` 连本测试的代码一起读进来了，字面量会自己匹配自己，
        // `matches` / `contains` 都中招（第一版就是这么翻车的）。
        let ok_call = |p: &str| format!("Ok(stat_after_rename(&sess, {p}).await)");
        let fallible =
            |p: &str| format!("let md = sess.sftp.metadata({p}).await.map_err(map_sftp_err)?;");
        assert_eq!(
            src.matches(&ok_call("&target")).count(),
            2,
            "写路径与上传路径的 rename 之后都必须走 stat_after_rename 降级"
        );
        // 只查「原子替换」注释**之后**的代码。不能全文件 `contains`：
        // `russh_read_file` 读前的 stat、乐观锁的 stat 本来就该「失败即 Err」——
        // 那时文件还没动，回退是正确行为。要禁的只有「rename 成功之后还把 Err
        // 往上传」这一种形态。`last()` 之后也覆盖到了上传路径的结尾。
        let tail = src.split("// ---- 原子替换 ----").last().unwrap_or("");
        assert!(
            !tail.contains(&fallible("path")),
            "rename 之后又出现了会把 Err 往上传的 metadata 调用"
        );
        assert!(
            !tail.contains(&fallible("remote")),
            "上传路径的 rename 之后又出现了会把 Err 往上传的 metadata 调用"
        );
    }

    /// 🔴 回归（属性丢失级）：**保存必须保留原文件的权限位**。
    ///
    /// 曾经的 bug：russh 写路径只写内容不写权限，保存后权限变成 SFTP 默认值。
    /// 旧路径远端 python 有 `os.chmod(tmp, st.st_mode & 0o7777)`，所以只有
    /// russh 路径会丢：0755 的脚本保存后变 0644（跑不起来），
    /// 0600 的私钥被放宽成 0644（安全事故）。
    /// 这里守两条：掩码值正确，且 file-type 位必须被剥掉。
    #[test]
    fn perm_bits_strips_file_type_and_keeps_permissions() {
        // 普通可执行文件：S_IFREG(0o100000) | 0755
        assert_eq!(perm_bits(0o100755), 0o755);
        // 私钥：S_IFREG | 0600
        assert_eq!(perm_bits(0o100600), 0o600);
        // 目录：S_IFDIR(0o040000) | 0755 —— 目录位必须剥掉，喂给 setstat 有风险
        assert_eq!(perm_bits(0o040755), 0o755);
        // setuid + sticky 要保留（12 位权限位的一部分）
        assert_eq!(perm_bits(0o104755), 0o4755);
        assert_eq!(perm_bits(0o100644), 0o644);
        // 全 1 也不能溢出成别的
        assert_eq!(perm_bits(u32::MAX), 0o7777);
    }

    /// 🔴 回归（数据丢失级）：软链的替换落点必须是**解析出的真实路径**。
    ///
    /// `rename` 不跟随目标 symlink：直接 rename 到链接路径会把链接本身换成
    /// 普通文件（目标没改、链接静默消失）。纯函数三态各钉一例。
    #[test]
    fn decide_rename_target_resolves_symlinks_and_refuses_when_unsure() {
        // ① 不是软链（含 lstat 失败）：照旧写字面路径。「保存到新路径」
        // 这条路不能因为多一次 lstat 就被改窄。
        assert_eq!(
            decide_rename_target("/a/b.conf", LstatKind::NotSymlink, Ok("/x".into()))
                .expect("非软链不该报错"),
            "/a/b.conf"
        );
        // ② 是软链且解析成功：落到真实路径
        assert_eq!(
            decide_rename_target(
                "/etc/nginx/conf.d/default",
                LstatKind::Symlink,
                Ok("/etc/nginx/sites-available/default".into())
            )
            .expect("解析成功不该报错"),
            "/etc/nginx/sites-available/default"
        );
        // ②b 解析结果与字面相同（异常服务器）：没有新信息，照旧
        assert_eq!(
            decide_rename_target("/a", LstatKind::Symlink, Ok("/a".into())).expect("相同照旧"),
            "/a"
        );
        // ②c 解析结果为空：当没解析到，照旧（不能 rename 到空路径）
        assert_eq!(
            decide_rename_target("/a", LstatKind::Symlink, Ok(String::new())).expect("空照旧"),
            "/a"
        );
        // ③ 是软链但解析失败（断裂/成环）：**拒绝保存**，绝不回退到替换链接
        let err = decide_rename_target(
            "/etc/nginx/conf.d/default",
            LstatKind::Symlink,
            Err("no such file".into()),
        )
        .expect_err("解析失败必须拒绝");
        assert!(
            err.contains("已取消保存以免替换掉链接"),
            "错误信息要说明为什么拒绝：{err}"
        );
    }

    /// mode 高 4 位判软链：链接自己的 mode 是 0o120000 | 权限位。
    #[test]
    fn mode_is_symlink_reads_type_bits_only() {
        assert!(mode_is_symlink(Some(0o120777)), "lrwxrwxrwx 是软链");
        assert!(mode_is_symlink(Some(0o120755)));
        assert!(!mode_is_symlink(Some(0o100644)), "普通文件不是");
        assert!(!mode_is_symlink(Some(0o040755)), "目录不是");
        assert!(
            !mode_is_symlink(None),
            "拿不到 mode 不当软链（照旧写字面路径）"
        );
    }

    /// 🔴 回归（「保存要等一分钟」）：写路径对同一文件的元数据只能读一次，且
    /// **不能吞掉超时**。
    ///
    /// 旧实现先 `.metadata(path).await.ok()` 取权限位（超时被静默忽略），再发一次
    /// `.metadata(path).await` 做冲突检查——僵尸连接上串行各等 30 秒就是 60 秒。
    /// 现在合并进 `original_mode`，由它区分「冲突检查需要」与「文件不存在」。
    #[test]
    fn write_path_reads_metadata_once_and_never_swallows_timeout() {
        let src = include_str!("ssh_russh_file.rs");
        let start = src
            .find("pub(super) async fn russh_write_file(")
            .expect("找不到 russh_write_file");
        let end = src[start..]
            .find("\n}\n")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        assert!(
            body.contains("original_mode(&sess, &path, expected_mtime, force)"),
            "写路径的权限位与乐观锁必须合并成一次 original_mode 调用"
        );
        assert!(
            !body.contains("metadata(path)"),
            "写路径内不得再出现第二次裸 metadata(path)（旧 60 秒的来源）"
        );
        assert!(
            !body.contains(".ok()\n                .and_then(|m| m.permissions)"),
            "权限位读取不得用 .ok() 静默吞错误"
        );
    }

    /// 🔴 回归（「保存要等一分钟」）：软链解析的 lstat 失败不能被一律当成
    /// 「不是软链」——只有 `NoSuchFile` 才按非软链处理，超时/IO 必须上抛
    /// （传输层故障 → 摘会话、回退），权限等业务错误也如实返回。
    #[test]
    fn resolve_rename_target_only_treats_missing_file_as_not_symlink() {
        let src = include_str!("ssh_russh_file.rs");
        let start = src
            .find("pub(super) async fn resolve_rename_target(")
            .expect("找不到 resolve_rename_target");
        let end = src[start..]
            .find("\n/// 取原文件权限位")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        assert!(
            body.contains("StatusCode::NoSuchFile"),
            "只有 NoSuchFile 才能降级成非软链：{body}"
        );
        assert!(
            !body.contains("_ => LstatKind::NotSymlink"),
            "lstat 的任何错误都当非软链会让超时被静默吞掉：{body}"
        );
        assert!(
            body.contains("is_transport_sftp(&error)"),
            "canonicalize 的传输层失败必须按 transport 上抛，不能伪装成软链解析失败"
        );
    }

    /// 🔴 回归（「失败还要再多等一个 10 秒」）：写/上传失败后的清理顺序。
    ///
    /// `remove_file(&tmp)` 会经 `RusshSftp::guard()`：会话还没标坏时它照常把
    /// 清理请求发到僵尸连接上、再等满 `RUSSH_OP_TIMEOUT_SECS`。必须先
    /// `note_io_error` / `note_sftp_error` 把会话标坏，清理才会被立刻短路。
    #[test]
    fn failure_cleanup_marks_session_broken_before_removing_tmp() {
        let src = include_str!("ssh_russh_file.rs");
        // 只查代码部分（测试自己的字面量也会出现在文件里，用运行时拼接避免自匹配）。
        let cleanup = ["remove_file", "(&tmp).await;"].concat();
        let check = |name: &str, body: &str, note: &str, expected: usize| {
            let mut cursor = 0;
            let mut pairs = 0;
            while let Some(pos) = body[cursor..].find(note) {
                let abs = cursor + pos;
                let rest = &body[abs..];
                let cleanup_pos = rest.find(&cleanup);
                let next_note = rest[note.len()..].find(note).map(|i| i + note.len());
                assert!(
                    matches!((cleanup_pos, next_note), (Some(c), _) if Some(c) < next_note || next_note.is_none()),
                    "{name} 的失败清理把 remove_file 排在了 {note} 之前，僵死连接上会多等一个 10 秒超时"
                );
                pairs += 1;
                cursor = abs + note.len();
            }
            assert_eq!(pairs, expected, "{name} 的失败清理处数不对（{note}）");
        };
        let io_note = ["note_io_error", "(&error);"].concat();
        let sftp_note = ["note_sftp_error", "(&error);"].concat();
        let start = src
            .find("pub(super) async fn russh_write_file(")
            .expect("找不到 russh_write_file");
        let end = src[start..]
            .find("\npub(super) struct RusshWriteResult")
            .map_or(src.len(), |offset| start + offset);
        check("写路径", &src[start..end], &io_note, 2);
        check("写路径 SFTP 失败", &src[start..end], &sftp_note, 2);

        let start = src
            .find("pub(super) async fn russh_upload(")
            .expect("找不到 russh_upload");
        let end = src[start..]
            .find("\n#[cfg(test)]")
            .map_or(src.len(), |offset| start + offset);
        check("上传路径", &src[start..end], &io_note, 2);
        check("上传路径 SFTP 失败", &src[start..end], &sftp_note, 0);
    }

    /// 🔴 回归（跨文件系统移动）：`rename` 的服务端 `Failure` 必须标 `retryable_via_fallback`
    /// （helper 的 `mv` 自带 copy+delete），而 `TARGET_EXISTS` 等终态结论不得放行回退。
    #[test]
    fn russh_rename_lets_generic_failure_fall_back_to_mv_only() {
        let src = include_str!("ssh_russh_file.rs");
        let start = src
            .find("pub(super) async fn russh_rename")
            .expect("找不到 russh_rename");
        let end = src[start..]
            .find("\n/// 取远端 mtime")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        assert!(
            body.contains("StatusCode::Failure") && body.contains("retryable_via_fallback()"),
            "服务端 Failure（跨设备）必须放行回退到 helper mv：{body}"
        );
        // 预检命中那行必须是纯 business（不回退），不能被顺手改成可回退。
        // 用位置关系钉死：TARGET_EXISTS 必须出现在 retryable_via_fallback 之前。
        let precheck = body
            .find("RusshError::business(RENAME_TARGET_EXISTS)")
            .expect("TARGET_EXISTS 必须是终态结论");
        let fallback = body
            .find("retryable_via_fallback()")
            .expect("Failure 分支必须放行回退");
        assert!(
            precheck < fallback,
            "TARGET_EXISTS 预检分支不能挂 retryable_via_fallback：{body}"
        );
    }

    /// 🔴 回归（`mkdir -p` 语义收窄）：并发建出同名目录时，`create_dir` 的业务失败
    /// 必须复查一次存在性，确认真存在才当成功；不存在（真失败）要原样上抛。
    #[test]
    fn russh_mkdir_tolerates_concurrent_creation_only() {
        let src = include_str!("ssh_russh_file.rs");
        let start = src
            .find("pub(super) async fn russh_mkdir(")
            .expect("找不到 russh_mkdir");
        let end = src[start..]
            .find("/// SFTP 的 `NoSuchFile` 业务错误")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        assert!(
            body.contains("create_dir(&cur)") && body.contains("try_exists(&cur)"),
            "create_dir 失败后必须复查存在性：{body}"
        );
        assert!(
            body.contains("Ok(false) => return Err(error.into())"),
            "复查确认不存在时必须把原始错误上抛，不能吞成成功：{body}"
        );
    }

    /// 🔴 回归（`rm -rf` 语义收窄）：递归删除时条目在 readdir 与 remove 之间消失，
    /// `NoSuchFile` 必须视为已删除跳过，而不是让整个删除失败。
    #[test]
    fn russh_remove_skips_entries_that_disappeared() {
        let src = include_str!("ssh_russh_file.rs");
        let start = src
            .find("pub(super) async fn russh_remove(")
            .expect("找不到 russh_remove");
        let end = src[start..]
            .find("\n/// rename 预检命中")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        assert!(
            body.contains("is_missing_sftp(&error)"),
            "递归删除必须忽略 NoSuchFile：{body}"
        );
        // 三处（lstat / remove_file / remove_dir）都要有跳过分支，加 read_dir。
        assert!(
            body.matches("is_missing_sftp(&error)").count() >= 4,
            "lstat / read_dir / remove_file / remove_dir 四处都得处理 NoSuchFile：{body}"
        );
    }

    /// 🔴 回归（吞掉真实超时）：`posix_rename` 不得用 `unwrap_or(false)` 吞错。
    #[test]
    fn upload_never_swallows_posix_rename_error() {
        let src = include_str!("ssh_russh_file.rs");
        // needle 运行时拼接，防止 include_str! 匹配到本测试自己的字面量。
        let swallowed = ["posix_rename(&tmp, &target).await", ".unwrap_or(false)"].concat();
        assert!(
            !src.contains(&swallowed),
            "posix_rename 的 Err 被吞掉后只会撞上 guard 的「会话已失效」，真正原因丢失"
        );
        let start = src
            .find("pub(super) async fn russh_upload(")
            .expect("找不到 russh_upload");
        let end = src[start..]
            .find("pub(super) struct RusshWriteResult")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        assert!(
            body.contains("match sess.sftp.posix_rename(&tmp, &target).await"),
            "posix_rename 必须显式 match 分类：{body}"
        );
    }

    /// 🔴 回归（保存已有文件必失败）：写路径覆盖已有文件必须走
    /// `posix-rename@openssh.com` 扩展，不能直接普通 `rename`。
    ///
    /// OpenSSH sftp-server 的普通 `SSH_FXP_RENAME` 在目标已存在时回
    /// `SSH_FX_FAILURE`（不覆盖），而编辑器保存的对象几乎总是已存在的文件——
    /// 表现就是「保存失败：Failure」，54ms 就返回。新建文件不会触发，所以
    /// 手工只测新建文件时看不出来。
    ///
    /// 守三点：① 写路径先 match `posix_rename`（不支持扩展时 `Ok(false)`
    /// 再退回普通 `rename` 新建）；② 普通 `rename` 的 `Failure` 必须放行
    /// 回退 helper（`os.replace` 能覆盖；无 posix-rename 的服务器还有一条路）；
    /// ③ `ssh_file_write` 必须认 `allows_fallback()`，否则标了也走不到 helper。
    #[test]
    fn write_replace_uses_posix_rename_so_existing_files_save() {
        let src = include_str!("ssh_russh_file.rs");
        let start = src
            .find("pub(super) async fn russh_write_file(")
            .expect("找不到 russh_write_file");
        let end = src[start..]
            .find("\npub(super) struct RusshWriteResult")
            .map_or(src.len(), |offset| start + offset);
        let body = &src[start..end];
        let posix_call = ["match sess.sftp.", "posix_rename(&tmp, &target).await"].concat();
        assert!(
            body.contains(&posix_call),
            "写路径必须先用 posix_rename 覆盖已有文件（普通 rename 会被 OpenSSH 拒绝）：{body}"
        );
        let plain = ["sess.sftp.rename", "(&tmp, &target).await"].concat();
        let posix_pos = body.find(&posix_call).expect("缺少 posix_rename 分支");
        let plain_pos = body
            .find(&plain)
            .expect("缺少普通 rename 回退（新文件/无扩展服务器）");
        assert!(
            posix_pos < plain_pos,
            "posix_rename 必须先于普通 rename 尝试：{body}"
        );
        assert!(
            body.contains("retryable_via_fallback()"),
            "普通 rename 的 Failure（无扩展服务器上目标已存在）要回退 helper os.replace：{body}"
        );
        let cmds = include_str!("ssh_file_cmds.rs");
        let gate = ["!error.", "allows_fallback()"].concat();
        assert!(
            cmds.contains(&gate),
            "ssh_file_write 的回退闸门必须认 allows_fallback()，否则 fallback_ok 到不了 helper"
        );
    }
}
