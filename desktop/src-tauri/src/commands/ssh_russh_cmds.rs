//! D 方案：文件面板的**内置 SSH/SFTP 长连接**（russh）。
//!
//! ## 为什么需要它
//!
//! Windows 自带的 OpenSSH 没有 ControlMaster，无法复用连接。于是「新起一个
//! `ssh.exe`/`scp.exe` 进程」就等于「付一次完整握手」——本机到 10.0.19.194 实测
//! 约 11 秒（慢在服务器端 PAM，不是网络，见 `docs/隧道启动认证耗时-11秒排查与修复`）。
//! 文件面板原先的三条路径（helper 常驻 shell / 一次性 ssh / scp 进程）都建立在这个
//! 前提上，所以每次都逃不掉那 11 秒。
//!
//! 同类软件（Tabby / Yazi / Shelly SSH / fileterm）做法一致：**内置 SSH 协议栈，
//! 一条长连接上多路复用所有操作**。本模块就是这个：一条 russh 连接 + 一个 SFTP
//! subsystem channel，列目录/读写/传输全部零握手。
//!
//! ## 与既有路径的关系（灰度策略）
//!
//! **不删旧路径**。调用方一律「先试 russh，任何**传输层**失败自动回退」到现有
//! helper / scp；业务性结论（文件不存在、权限不足、冲突、未授权覆盖……）直接
//! 上抛，不再换条通路重放一遍。
//! 理由：服务器可能禁 PTY、禁 sftp 子系统、或 russh 与某台老服务器的算法协商失败；
//! 那时文件面板必须仍然可用（慢，但不丢能力）。
//!
//! ## 失效会话（「保存要等一分钟」的根因）
//!
//! NAT 空闲超时 / 切 VPN / 休眠唤醒后，TCP 连接常常是**静默死亡**：本端 socket
//! 还能写，对端永不回包，russh 要等 `keepalive 30s × 3` 才判死。在此之前，每个
//! SFTP 请求都要各等满一次 `RUSSH_OP_TIMEOUT_SECS`，而一次保存要串行发 2–4 个
//! 请求（旧代码累计 60–90 秒），失败后还不摘会话，下一次保存重来一遍。
//!
//! 现在四道闸一起守：
//! 1. [`RusshSftp`] 观察到**任何**传输层错误就立刻把会话标坏；同一连接上的后续
//!    请求不再发包、立即失败（不再一个接一个地等超时）。
//! 2. 顶层操作经 [`run_on_session`] 统一执行：传输失败立刻 [`invalidate_russh_session`]
//!    摘掉并打日志，下一次自动重建；业务错误只上抛。
//! 3. 空闲超过一个保活周期的会话，在复用时先花一次 `realpath(".")` 轻量探针
//!    （上限 [`RUSSH_PROBE_TIMEOUT`]）确认真活着。
//! 4. 单请求超时从 30s 降到 10s（它本来就是**单个请求**的回复上限，大文件/大目录
//!    由多个小请求并发完成，不靠这个值）。
//!
//! ## 安全纪律（与 `ssh_helper.rs` 同源，不得放宽）
//!
//! - 明文凭据**只在 `open_russh_session` 的认证那一瞬**存在于局部变量，
//!   不进 `RusshFileSession`、不进任何长生命周期结构。
//! - 不需要 askpass、不需要临时脚本、**不落盘**（这一点比当年 B1 方案干净：
//!   B1 要把密码交给外部 `ssh.exe`，而这里密码直接进 russh 的认证调用）。
//! - 使用系统 OpenSSH 的有效主机配置和已信任指纹。新主机先通过终端建立信任。
//!
//! ## 已知边界
//!
//! - **暂不支持跳板机（ProxyJump）**：russh 无内置 proxy，需要「先连跳板认证、
//!   再 `channel_open_direct_tcpip` 拿到 stream、用 `connect_stream` 连目标」。
//!   用户当前连接是直连（`proxyJumpId` 为空），故第一版检测到跳板直接返回 Err，
//!   由调用方回退到旧路径，不静默失败。

use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use russh::client::{self, Handle};
use russh::keys::PrivateKeyWithHashAlg;
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::fs::{File as SftpFile, Metadata, ReadDir};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{OpenFlags, SftpString, StatusCode};

use super::ssh_cmds::SshLink;

#[path = "ssh_host_trust.rs"]
mod host_trust;
use crate::ssh_proxy::PendingCreds;
use crate::state::AppState;

type SftpResult<T> = Result<T, SftpError>;

/// 连接空闲多久后回收。与 helper 的 `HELPER_IDLE_TTL`（1800 秒）对齐：
/// 服务器端 `MaxSessions` 默认只有 10，不能白占。
///
/// 注意这是**兜底**而非主要释放时机：断开终端、删除/改动连接、关 SSH 总开关
/// 都会显式 `drop_russh_session`。
const RUSSH_IDLE_TTL: Duration = Duration::from_secs(1800);

/// 建连 + 认证的总超时。内网登录约 11 秒，给到 40 秒留足余量；
/// 超时后调用方回退旧路径，不会把用户卡死。
const RUSSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(40);

/// russh 路径**建连失败**后的冷却期。
///
/// 🔴 这个负缓存是灰度策略能成立的前提：服务器禁 sftp 子系统、算法协商失败、
/// 或没有保存密码时，`get_russh_session` 每次都失败。若不加冷却，调用方
/// 「先试 russh 再回退」就会**每一次都先白付一次失败成本**（最坏 40 秒超时）
/// 才走旧路径——比不接 russh 还慢得多，正是这个模块要避免的事。
/// 与 helper 的 `HELPER_BLOCK_TTL`（60 秒）对齐。
const RUSSH_BLOCK_TTL: Duration = Duration::from_secs(60);

/// SFTP 单条请求的回复超时（不是整个传输的超时）。
///
/// 内网 RTT 是毫秒级；大文件由 64KB/256KB 的多个小请求并发完成，大目录是一次
/// readdir 往返。给 10 秒足以吸收偶发抖动，又不会在僵尸连接上白等半分钟。
const RUSSH_OP_TIMEOUT_SECS: u64 = 10;

/// 空闲会话复用前的确定性探针超时。一次 `realpath(".")` 正常是毫秒级；
/// 3 秒还没回包就说明连接已经死了，直接重建而不是继续在上面等业务超时。
const RUSSH_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// 保活间隔 / 最大无响应次数。与 `ssh_base_args` 的
/// `ServerAliveInterval=30` + `ServerAliveCountMax=3` 对齐。
const KEEPALIVE_INTERVAL_SECS: u64 = 30;
const KEEPALIVE_MAX: usize = 3;

/// Server authentication completes before russh receives any credentials.
#[derive(Clone)]
struct RusshHandler {
    keys: host_trust::TrustedKeys,
    rejected: Arc<AtomicBool>,
}

impl client::Handler for RusshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let accepted = self.keys.accepts(server_public_key);
        if !accepted {
            self.rejected.store(true, Ordering::Relaxed);
        }
        Ok(accepted)
    }
}

/// SFTP 错误的二分法——决定「摘会话 / 回退」还是「直接上抛给用户」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SftpClass {
    /// 连接/传输坏了（超时、IO、会话关闭、连接丢失）：摘会话、回退旧路径或重试。
    Transport,
    /// 服务器明确答复了操作结果（权限不足、不存在、协议拒绝、包超限等），
    /// 连接本身没问题：不摘会话；是否回退由调用方按语义决定（`russh_file` 层
    /// 一律当业务结论直接上抛，避免把「未授权覆盖」重放成静默覆盖）。
    Rejected,
}

/// 把 SFTP 错误分类。
///
/// `russh-sftp 4` 的 `client::error::Error` 是公开类型，可以按变体精确分类
/// （旧注释说它私有是更早版本的情况）。
///
/// - `Status(ConnectionLost | NoConnection)` 虽披着 `Status` 的壳，语义却是
///   「连接没了」，归 [`SftpClass::Transport`]；
/// - `Status(PermissionDenied | NoSuchFile | Failure | OpUnsupported …)` 是服务器
///   的明确答复，连接本身没问题；
/// - `Limited` 是客户端本地校验（包超过服务器限制），连接也正常。
pub(super) fn classify_sftp(error: &SftpError) -> SftpClass {
    match error {
        SftpError::Timeout | SftpError::IO(_) | SftpError::UnexpectedPacket => SftpClass::Transport,
        SftpError::UnexpectedBehavior(_) => SftpClass::Transport,
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoConnection | StatusCode::ConnectionLost => SftpClass::Transport,
            _ => SftpClass::Rejected,
        },
        SftpError::Limited(_) => SftpClass::Rejected,
    }
}

/// SFTP 错误是否属于「连接/传输坏了」。
pub(super) fn is_transport_sftp(error: &SftpError) -> bool {
    classify_sftp(error) == SftpClass::Transport
}

/// russh 远端 `File` 上的 `io::Error` 是否属于传输层故障。
///
/// `russh-sftp` 把 `SftpError` 包进 `io::Error`（`TimedOut` 保留、其余变 `Other`）；
/// 这里优先解出内部错误做精确分类，解不出来（例如库内部的 "operation pending"）
/// 也按连接/会话问题处理，让调用方摘会话重试。
fn io_error_is_transport(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::TimedOut {
        return true;
    }
    match error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<SftpError>())
    {
        Some(inner) => is_transport_sftp(inner),
        None => true,
    }
}

/// russh 文件层的错误：显式标出「传输层故障 / 业务结论」，不再靠调用方 `is_ok()` 猜。
///
/// 调用方只关心一件事：`is_transport()` 为真 ⇒ 摘会话、回退旧路径或重试一次；
/// 为假 ⇒ 这是业务结论（文件冲突、未授权覆盖、文件不存在、编码不支持……），
/// 直接返回给用户，不重放。
#[derive(Debug, Clone)]
pub struct RusshError {
    message: String,
    transport: bool,
    /// 失败是否发生在**已有会话上的操作**里（该会话已因此被摘除，重建后重试有意义）。
    /// `get_russh_session` 阶段的失败（认证被拒、建连超时）虽然同样回退 helper，
    /// 但重建不会改变结论，调用方不能把它当「失效会话」再重试一次。
    session_lost: bool,
    /// 业务结论是否为权限不足：读/写路径据此放行回退 helper，拿归属诊断文案。
    permission_denied: bool,
    /// 业务结论是否值得交回旧路径再试一次（目前只有 rename 的服务端 `Failure`：
    /// 跨设备时会返回它，helper 的 `mv` 自带 copy+delete 能成）。
    fallback_ok: bool,
}

impl RusshError {
    pub(super) fn business(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            transport: false,
            session_lost: false,
            permission_denied: false,
            fallback_ok: false,
        }
    }

    pub(super) fn transport(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            transport: true,
            session_lost: false,
            permission_denied: false,
            fallback_ok: false,
        }
    }

    /// 把远端 `File` 上的 io 错误转成带分类的字符串（保持原有中文上下文前缀）。
    pub(super) fn from_remote_io(context: &str, error: &std::io::Error) -> Self {
        Self {
            message: format!("{context}：{error}"),
            transport: io_error_is_transport(error),
            session_lost: false,
            permission_denied: false,
            fallback_ok: false,
        }
    }

    /// 传输层故障 ⇒ 调用方应摘会话并回退/重试；业务结论 ⇒ 直接上抛。
    pub(super) fn is_transport(&self) -> bool {
        self.transport
    }

    /// 这条业务结论是否值得交回旧路径再试一次（见字段注释）。
    pub(super) fn allows_fallback(&self) -> bool {
        self.transport || self.fallback_ok
    }

    /// 标记「业务结论，但旧路径可能有不同能力」（如 rename 的跨设备 Failure）。
    pub(super) fn retryable_via_fallback(mut self) -> Self {
        self.fallback_ok = true;
        self
    }

    /// 失效会话上的操作失败（会话已摘）——只有这种 transport 才值得「重建后重试一次」。
    pub(super) fn was_session_lost(&self) -> bool {
        self.session_lost
    }

    /// 业务结论是否为 SFTP 的「权限不足」。
    pub(super) fn is_permission_denied(&self) -> bool {
        self.permission_denied
    }

    pub(super) fn message(&self) -> &str {
        &self.message
    }

    pub(super) fn into_message(self) -> String {
        self.message
    }
}

impl From<String> for RusshError {
    fn from(message: String) -> Self {
        Self::business(message)
    }
}

impl From<&str> for RusshError {
    fn from(message: &str) -> Self {
        Self::business(message)
    }
}

impl From<SftpError> for RusshError {
    fn from(error: SftpError) -> Self {
        let transport = is_transport_sftp(&error);
        let permission_denied = matches!(
            &error,
            SftpError::Status(status) if status.status_code == StatusCode::PermissionDenied
        );
        Self {
            message: error.to_string(),
            transport,
            session_lost: false,
            permission_denied,
            fallback_ok: false,
        }
    }
}

/// SFTP 会话的统一入口：转发所有操作，同时观察错误并维护会话健康度。
///
/// - 任何传输层错误 ⇒ 立刻 `mark_broken()`，同一连接上的后续请求**立即失败**，
///   不再每个都等满 [`RUSSH_OP_TIMEOUT_SECS`]（这是旧实现 60–90 秒的来源：
///   一次保存里 metadata / symlink_metadata / open 串行各等 30 秒）。
/// - 任一成功回包（含业务性 Status 回复）刷新 `last_ok`：它证明连接活着，
///   空闲复用前的探针据此判断是否需要多花一次往返确认。
pub struct RusshSftp {
    inner: Arc<SftpSession>,
    healthy: AtomicBool,
    last_ok: AtomicU64,
}

impl RusshSftp {
    fn new(inner: SftpSession) -> Self {
        Self {
            inner: Arc::new(inner),
            healthy: AtomicBool::new(true),
            last_ok: AtomicU64::new(now_secs()),
        }
    }

    pub fn is_broken(&self) -> bool {
        !self.healthy.load(Ordering::Relaxed)
    }

    pub fn mark_broken(&self) {
        self.healthy.store(false, Ordering::Relaxed);
    }

    fn observe<T>(&self, result: SftpResult<T>) -> SftpResult<T> {
        match &result {
            Err(error) if is_transport_sftp(error) => self.mark_broken(),
            _ => self.last_ok.store(now_secs(), Ordering::Relaxed),
        }
        result
    }

    fn guard(&self) -> SftpResult<()> {
        if self.is_broken() {
            Err(SftpError::UnexpectedBehavior(
                "SSH 会话连接已失效".to_string(),
            ))
        } else {
            Ok(())
        }
    }

    /// 远端 `File` 的读写/seek/metadata 走 `io::Error`，库不会替我们标记会话；
    /// 调用方拿到错误后调这个，把传输层故障记到连接上。
    pub fn note_io_error(&self, error: &std::io::Error) {
        if io_error_is_transport(error) {
            self.mark_broken();
        }
    }

    /// 记录一次 `SftpError`（供不经过本包装的 `File::metadata` 等调用点用）。
    pub fn note_sftp_error(&self, error: &SftpError) {
        if is_transport_sftp(error) {
            self.mark_broken();
        }
    }

    /// 距上次成功 SFTP 往返过了多久。
    pub fn idle_since_ok(&self) -> Duration {
        idle_duration(self.last_ok.load(Ordering::Relaxed), now_secs())
    }

    /// 空闲是否超过一个保活周期——超过就先探针再复用。
    pub fn needs_liveness_probe(&self) -> bool {
        liveness_probe_needed(self.idle_since_ok())
    }

    pub async fn close(&self) -> SftpResult<()> {
        if self.is_broken() {
            return Ok(());
        }
        self.inner.close().await
    }

    pub async fn open<P: Into<SftpString>>(&self, filename: P) -> SftpResult<SftpFile> {
        self.guard()?;
        let result = self.inner.open(filename).await;
        self.observe(result)
    }

    pub async fn open_with_flags<P: Into<SftpString>>(
        &self,
        filename: P,
        flags: OpenFlags,
    ) -> SftpResult<SftpFile> {
        self.guard()?;
        let result = self.inner.open_with_flags(filename, flags).await;
        self.observe(result)
    }

    pub async fn canonicalize<P: Into<SftpString>>(&self, path: P) -> SftpResult<SftpString> {
        self.guard()?;
        let result = self.inner.canonicalize(path).await;
        self.observe(result)
    }

    pub async fn create_dir<P: Into<SftpString>>(&self, path: P) -> SftpResult<()> {
        self.guard()?;
        let result = self.inner.create_dir(path).await;
        self.observe(result)
    }

    pub async fn try_exists<P: Into<SftpString>>(&self, path: P) -> SftpResult<bool> {
        self.guard()?;
        let result = self.inner.try_exists(path).await;
        self.observe(result)
    }

    pub async fn read_dir<P: Into<SftpString>>(&self, path: P) -> SftpResult<ReadDir> {
        self.guard()?;
        let result = self.inner.read_dir(path).await;
        self.observe(result)
    }

    pub async fn read_link<P: Into<SftpString>>(&self, path: P) -> SftpResult<SftpString> {
        self.guard()?;
        let result = self.inner.read_link(path).await;
        self.observe(result)
    }

    pub async fn remove_dir<P: Into<SftpString>>(&self, path: P) -> SftpResult<()> {
        self.guard()?;
        let result = self.inner.remove_dir(path).await;
        self.observe(result)
    }

    pub async fn remove_file<P: Into<SftpString>>(&self, filename: P) -> SftpResult<()> {
        self.guard()?;
        let result = self.inner.remove_file(filename).await;
        self.observe(result)
    }

    pub async fn rename<O: Into<SftpString>, N: Into<SftpString>>(
        &self,
        oldpath: O,
        newpath: N,
    ) -> SftpResult<()> {
        self.guard()?;
        let result = self.inner.rename(oldpath, newpath).await;
        self.observe(result)
    }

    pub async fn metadata<P: Into<SftpString>>(&self, path: P) -> SftpResult<Metadata> {
        self.guard()?;
        let result = self.inner.metadata(path).await;
        self.observe(result)
    }

    pub async fn set_metadata<P: Into<SftpString>>(
        &self,
        path: P,
        metadata: Metadata,
    ) -> SftpResult<()> {
        self.guard()?;
        let result = self.inner.set_metadata(path, metadata).await;
        self.observe(result)
    }

    pub async fn symlink_metadata<P: Into<SftpString>>(&self, path: P) -> SftpResult<Metadata> {
        self.guard()?;
        let result = self.inner.symlink_metadata(path).await;
        self.observe(result)
    }

    pub async fn posix_rename<O: Into<SftpString>, N: Into<SftpString>>(
        &self,
        oldpath: O,
        newpath: N,
    ) -> SftpResult<bool> {
        self.guard()?;
        let result = self.inner.posix_rename(oldpath, newpath).await;
        self.observe(result)
    }
}

/// 一条连接的 russh 长会话：一个 SSH 连接 + 其上的 SFTP subsystem channel。
///
/// `handle` 必须被持有：drop 它等于断开整条连接（连带 SFTP channel）。
pub struct RusshFileSession {
    /// 建连后只在认证时用；之后长期持有着「保活」。
    /// 用 `tokio::sync::Mutex` 是因为 `Handle` 的方法要 `&mut self`，
    /// 而 `channel_open_session()` 只取 `&self`——真正需要写它的场景只有认证，
    /// 认证完就不再有人锁它，所以不会成为热点。
    handle: Arc<tokio::sync::Mutex<Handle<RusshHandler>>>,
    /// SFTP 会话（带健康度标记的包装）。多个并发操作走同一个 channel，
    /// 由 russh-sftp 内部的请求 ID 多路复用保证不串包。
    pub sftp: RusshSftp,
    /// 最后活跃时间（Unix 秒）。GC 判空闲用。
    last_used: AtomicU64,
    /// 建连完成时刻（Unix 秒）。仅用于诊断日志。
    #[allow(dead_code)]
    opened_at: u64,
}

impl RusshFileSession {
    fn touch(&self) {
        self.last_used.store(now_secs(), Ordering::Relaxed);
    }

    /// 空闲了多少秒。
    pub fn idle_for(&self) -> Duration {
        idle_duration(self.last_used.load(Ordering::Relaxed), now_secs())
    }

    /// 连接是否已断。`Handle::is_closed` 反映底层 session 是否还活着。
    pub async fn is_closed(&self) -> bool {
        self.handle.lock().await.is_closed()
    }

    /// 主动关闭（drop 前的收尾）。失败无所谓：Drop 会兜底。
    pub async fn close(&self) {
        let _ = self.sftp.close().await;
    }

    /// 手机目录只取有界条目；高层 read_dir 会先攒完整目录，不能在它返回后再截断。
    /// 复用已有 SSH 连接开短命 SFTP 子通道，不重新握手，也不挤掉桌面共享通道。
    pub(crate) async fn mobile_list_dir_bounded(
        &self,
        path: &str,
        limit: usize,
    ) -> Result<(Vec<(String, russh_sftp::protocol::FileAttributes)>, bool), String> {
        use russh_sftp::client::RawSftpSession;
        use russh_sftp::protocol::StatusCode;
        // 开子通道的请求同样会卡在僵尸连接上（russh 的 channel 确认没有超时）：
        // 给它一个显式上限，超时即标坏会话，后续请求重建而不是继续挂起。
        let opened = tokio::time::timeout(RUSSH_PROBE_TIMEOUT, async {
            let handle = self.handle.lock().await;
            let channel = handle.channel_open_session().await?;
            channel.request_subsystem(true, "sftp").await?;
            Ok::<_, russh::Error>(channel)
        })
        .await;
        let channel = match opened {
            Ok(Ok(channel)) => channel,
            Ok(Err(error)) => {
                // 只有连接类错误才说明**共享会话**坏了。`MaxSessions` 打满 /
                // 服务器拒开子系统这类「请求被拒」是业务结论：把桌面共享会话标坏
                // 只会触发一次 11 秒重建，重建完照样打不开。
                if matches!(
                    error,
                    russh::Error::HUP
                        | russh::Error::ConnectionTimeout
                        | russh::Error::KeepaliveTimeout
                        | russh::Error::InactivityTimeout
                        | russh::Error::SendError
                        | russh::Error::IO(_)
                        | russh::Error::RecvError
                        | russh::Error::Pending
                ) {
                    self.sftp.mark_broken();
                }
                return Err(error.to_string());
            }
            Err(_) => {
                self.sftp.mark_broken();
                return Err("打开 SFTP 子通道超时".to_string());
            }
        };
        let raw = RawSftpSession::new(channel.into_stream());
        raw.set_timeout(RUSSH_OP_TIMEOUT_SECS);
        raw.init().await.map_err(|e| {
            if is_transport_sftp(&e) {
                self.sftp.mark_broken();
            }
            e.to_string()
        })?;
        // opendir 的错误同样要观察：超时后主通道若不标坏，后续请求会接着各等 10 秒。
        let handle = raw
            .opendir(path)
            .await
            .map_err(|e| {
                if is_transport_sftp(&e) {
                    self.sftp.mark_broken();
                }
                e.to_string()
            })?
            .handle;
        let mut entries = Vec::with_capacity(limit);
        let mut truncated = false;
        // 每轮等一批远端条目；501 项即停，异常服务器持续发空批也有硬上限。
        let result = async {
            for _ in 0..128 {
                let batch = match raw.readdir(handle.clone()).await {
                    Ok(batch) => batch,
                    Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                        return Ok(())
                    }
                    Err(error) => {
                        if is_transport_sftp(&error) {
                            self.sftp.mark_broken();
                        }
                        return Err(error.to_string());
                    }
                };
                for file in batch.files {
                    let name = file.filename.to_string();
                    if name == "." || name == ".." {
                        continue;
                    }
                    if entries.len() == limit {
                        truncated = true;
                        return Ok(());
                    }
                    entries.push((name, file.attrs));
                }
            }
            truncated = true;
            Ok(())
        }
        .await;
        let _ = raw.close(handle).await;
        let _ = raw.close_session();
        result?;
        Ok((entries, truncated))
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 空闲时长。抽成纯函数是为了能单测——`RusshFileSession` 依赖真服务器，
/// 在 CI 里构造不出来，而「时钟回拨时不能 panic / 不能变负数」这条必须守住。
fn idle_duration(last_used: u64, now: u64) -> Duration {
    Duration::from_secs(now.saturating_sub(last_used))
}

/// 空闲超过一个保活周期才需要探针确认。
fn liveness_probe_needed(idle: Duration) -> bool {
    idle > Duration::from_secs(KEEPALIVE_INTERVAL_SECS)
}

fn is_usable(session: &Arc<RusshFileSession>) -> impl Future<Output = bool> + '_ {
    let session = session.clone();
    async move {
        if session.is_closed().await || session.sftp.is_broken() {
            return false;
        }
        if !session.sftp.needs_liveness_probe() {
            return true;
        }
        // 空闲超过一个保活周期：先花一次 RTT 确认连接真活着，失败即摘会话重建，
        // 而不是让后面的业务请求各等满 RUSSH_OP_TIMEOUT_SECS。
        match tokio::time::timeout(RUSSH_PROBE_TIMEOUT, session.sftp.canonicalize(".")).await {
            Ok(Ok(_)) => true,
            Ok(Err(error)) if !is_transport_sftp(&error) => true,
            _ => {
                session.sftp.mark_broken();
                false
            }
        }
    }
}

/// 摘除某条连接的失效 russh 会话（只有 map 里仍是同一个会话时才移除，避免误删刚重建的新连接）。
pub(super) fn invalidate_russh_session(
    state: &AppState,
    connection_id: &str,
    session: &Arc<RusshFileSession>,
) {
    let removed = state
        .ssh_russh_sessions
        .remove_if(connection_id, |_, current| Arc::ptr_eq(current, session));
    if removed.is_some() {
        session.sftp.mark_broken();
        eprintln!("[SSH] 已摘除失效的 russh 会话（{connection_id}）");
    }
}

/// 在 russh 长连接上执行一次文件操作：传输层失败立刻摘除会话并打耗时日志。
///
/// `op` 只用于日志（下次用户反馈可以直接从日志看到卡在哪一步、耗时多少）。
pub(super) async fn run_on_session<T, F, Fut>(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
    op: &'static str,
    operation: F,
) -> Result<T, RusshError>
where
    F: FnOnce(Arc<RusshFileSession>) -> Fut,
    Fut: Future<Output = Result<T, RusshError>>,
{
    // 取会话失败（认证被拒、建连超时、负缓存）同样属于「该走旧路径」的传输层失败，
    // 但**不是失效会话**：没有会话可摘，重建也改不了认证结论。调用方据此决定是否
    // 「重建后重试一次」（列目录）——只有真的摘掉了会话才值得重试。
    let session = get_russh_session(state, link, creds)
        .await
        .map_err(RusshError::transport)?;
    let started = Instant::now();
    let result = operation(session.clone()).await;
    let elapsed = started.elapsed().as_millis();
    match result {
        Ok(value) => {
            if elapsed >= 300 {
                eprintln!("[SSH] russh {op} 完成（{elapsed} ms）");
            }
            Ok(value)
        }
        Err(mut error) if error.is_transport() => {
            invalidate_russh_session(state, &link.conn.id, &session);
            error.session_lost = true;
            eprintln!(
                "[SSH] russh {op} 连接异常（{elapsed} ms），已摘除会话：{}",
                error.message()
            );
            Err(error)
        }
        Err(error) => {
            eprintln!(
                "[SSH] russh {op} 未完成（{elapsed} ms）：{}",
                error.message()
            );
            Err(error)
        }
    }
}

/// 取该连接的 russh 会话，没有就建一条。
///
/// **建连是串行的**：每条连接一把「建连锁」（`state.ssh_russh_open_locks`）。
/// 没有它的话，面板刷新与拖拽上传的同名检查会同时发现 map 里没有 key，
/// 各自建一条连接——白付一次 11 秒登录，还多占一个服务器 session 名额，
/// 并发多了可能撞上 sshd 的 `MaxStartups`（默认 `10:30:60`）被随机丢包。
/// 这正是旧 helper 路径上已知的 P1-1，这里从第一版就避开。
pub(super) async fn get_russh_session(
    state: &AppState,
    link: &SshLink,
    creds: PendingCreds,
) -> Result<Arc<RusshFileSession>, String> {
    let key = link.conn.id.clone();

    // 跳板机第一版不支持。**必须提前到这里判**，不能留给 `open_russh_session` 失败：
    // 这条连接永远走不通 russh，若走下面的失败分支，就会每 60 秒（负缓存过期后）
    // 记一次负缓存并打一行失败日志——用户看到的是一个周期性复发的假故障。
    // 直接返回 Err 是零成本的：调用方立刻走旧路径，什么都不记、什么都不缓存。
    if link.proxy.is_some() {
        return Err("russh 路径暂不支持跳板连接，已回退".into());
    }

    // 负缓存：近期建连失败 ⇒ 直接失败，让调用方立刻走旧路径。
    // 见 `RUSSH_BLOCK_TTL` 的注释：没有它，「先试 russh 再回退」会比不接还慢。
    if let Some(t) = state.ssh_russh_blocked.get(&key) {
        if t.elapsed() < RUSSH_BLOCK_TTL {
            return Err("russh 路径近期建立失败，暂不重试".into());
        }
    }

    // 快路径：已有且经得起检查。先把 Arc 克隆出来再 await：
    // 绝不能手持 DashMap 的 shard 锁去等网络（探针期间有写入会死锁）。
    if let Some(existing) = state
        .ssh_russh_sessions
        .get(&key)
        .map(|entry| entry.value().clone())
    {
        if is_usable(&existing).await {
            existing.touch();
            return Ok(existing);
        }
    }

    // 慢路径：先拿这条连接的建连锁，再双检一次（锁内可能已被别人建好）。
    let lock = state
        .ssh_russh_open_locks
        .entry(key.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .value()
        .clone();
    let _guard = lock.lock().await;

    if let Some(existing) = state
        .ssh_russh_sessions
        .get(&key)
        .map(|entry| entry.value().clone())
    {
        if is_usable(&existing).await {
            existing.touch();
            return Ok(existing);
        }
        // 死了：摘掉，下面重建。
        invalidate_russh_session(state, &key, &existing);
    }

    let sess = match open_russh_session(link, creds).await {
        Ok(s) => s,
        Err(e) => {
            // 记负缓存：冷却期内后续操作直接走旧路径，不再白付失败成本。
            if !e.starts_with(host_trust::ERROR_PREFIX) {
                state.ssh_russh_blocked.insert(key.clone(), Instant::now());
            }
            // 可观测性：回退对调用方是静默的（只看到一个 Err）。不打这行的话，
            // 「这次快」和「russh 从来没成过、一直在走旧路」从外表完全分不出来——
            // 而后者正是用户最初抱怨「一直都慢」的形态。
            eprintln!(
                "[SSH] russh 建连失败（{}@{}:{}），回退 helper 路径：{e}",
                link.conn.username, link.conn.host, link.conn.port
            );
            return Err(e);
        }
    };
    let arc = Arc::new(sess);
    state.ssh_russh_sessions.insert(key.clone(), arc.clone());
    // 建成了就清掉负缓存：下一次操作又能立刻命中 russh。
    state.ssh_russh_blocked.remove(&key);
    eprintln!(
        "[SSH] russh 长连接已就绪（{}@{}:{}），后续文件操作零握手",
        link.conn.username, link.conn.host, link.conn.port
    );
    Ok(arc)
}

/// 建一条新连接并登录。
///
/// 密钥读取走 `spawn_blocking`（阻塞 IO + 可能要密码短语解密）。
async fn open_russh_session(
    link: &SshLink,
    mut creds: PendingCreds,
) -> Result<RusshFileSession, String> {
    let conn = &link.conn;

    // 跳板机第一版不支持：明确失败，让调用方回退旧路径。
    // 不能「静默按直连连」——那会连到跳板机而不是目标机，报错还看不出原因。
    // （`get_russh_session` 开头已判过一次，这里是双保险：本函数日后若被别处
    //  直接调用，不该静默变成直连。）
    if link.proxy.is_some() {
        return Err("russh 路径暂不支持跳板机连接，已回退".into());
    }

    let mut config = client::Config {
        keepalive_interval: Some(Duration::from_secs(KEEPALIVE_INTERVAL_SECS)),
        keepalive_max: KEEPALIVE_MAX,
        inactivity_timeout: Some(RUSSH_IDLE_TTL),
        // 小请求多（列目录/频繁 stat），Nagle 会各添一笔延迟；OpenSSH 默认也开 nodelay。
        nodelay: true,
        ..Default::default()
    };

    let trust = host_trust::HostTrust::resolve(link).await?;
    let rejected = Arc::new(AtomicBool::new(false));
    let mut handle = tokio::time::timeout(RUSSH_CONNECT_TIMEOUT, async {
        let stream = tokio::net::TcpStream::connect((trust.host.as_str(), trust.port))
            .await
            .map_err(|e| format!("russh 连接失败：{e}"))?;
        let peer = stream
            .peer_addr()
            .map_err(|e| format!("russh 无法读取服务器地址：{e}"))?;
        let keys = trust.for_peer(peer.ip()).await?;
        let algorithms = trust.trusted_algorithms(&config.preferred.key, &keys);
        if algorithms.is_empty() {
            return Err(format!(
                "{}失败：没有可用的已信任主机密钥算法。请先通过终端核对主机身份。",
                host_trust::ERROR_PREFIX
            ));
        }
        config.preferred.key = algorithms.into();
        client::connect_stream(
            Arc::new(config),
            stream,
            RusshHandler {
                keys,
                rejected: rejected.clone(),
            },
        )
        .await
        .map_err(|e| {
            if rejected.load(Ordering::Relaxed) {
                format!(
                    "{}失败：服务器指纹已变化或不受信任。请核对主机身份后再连接。",
                    host_trust::ERROR_PREFIX
                )
            } else {
                format!("russh 连接失败：{e}")
            }
        })
    })
    .await
    .map_err(|_| "russh 连接超时".to_string())??;

    // ---- 认证。明文只在这一小段存在，之后 creds 即被丢弃 ----
    let authed = if conn.auth_type == "key" && !conn.key_path.is_empty() {
        // 密钥读取是阻塞 IO，且可能要输密码短语解密：挪出 tokio worker。
        let key_path = conn.key_path.clone();
        // 提示语不含任何主机名 ⇒ `take_passphrase` 走「先跳板后目标」的顺序兜底，
        // 直连时（两端 id 都空）直接取目标槽。与 ssh_helper 的填充判据同源。
        let passphrase = creds.take_passphrase("Enter passphrase for key:");
        let key = tokio::task::spawn_blocking(move || {
            russh::keys::load_secret_key(&key_path, passphrase.as_deref())
        })
        .await
        .map_err(|e| format!("读取私钥任务异常：{e}"))?
        .map_err(|e| format!("读取私钥失败：{e}"))?;
        let key: PrivateKeyWithHashAlg = PrivateKeyWithHashAlg::new(Arc::new(key), None);
        handle
            .authenticate_publickey(&conn.username, key)
            .await
            .map_err(|e| format!("russh 密钥认证失败：{e}"))?
            .success()
    } else {
        // 配置成密钥认证却没填密钥路径时，会掉到这个分支。若直接报「没有可用的
        // 登录密码」，用户会去翻密码框——而问题在密钥路径那一栏。所以先判一句。
        if conn.auth_type == "key" {
            return Err("该连接配置为密钥认证，但未填写密钥路径".into());
        }
        let password = creds
            .take_password("password:")
            .ok_or_else(|| "没有可用的登录密码（未保存密码）".to_string())?;
        handle
            .authenticate_password(&conn.username, password)
            .await
            .map_err(|e| format!("russh 密码认证失败：{e}"))?
            .success()
    };
    if !authed {
        return Err("russh 认证被服务器拒绝".into());
    }
    drop(creds); // 明确表达「到此为止不再有明文」

    // ---- 开 SFTP subsystem channel ----
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("russh 打开 channel 失败：{e}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("russh 请求 sftp 子系统失败（服务器可能未启用）：{e}"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| format!("russh SFTP 会话初始化失败：{e}"))?;
    sftp.set_timeout(RUSSH_OP_TIMEOUT_SECS);

    Ok(RusshFileSession {
        handle: Arc::new(tokio::sync::Mutex::new(handle)),
        sftp: RusshSftp::new(sftp),
        last_used: AtomicU64::new(now_secs()),
        opened_at: now_secs(),
    })
}

/// 关掉某条连接的 russh 会话（连接被删 / 改 / 会话坏了时调）。
///
/// 连带清掉负缓存：用户改完登录信息立刻重试时，不该还被上一次的失败挡着。
///
/// 🔴 **不删 `ssh_russh_open_locks`**。删了会破坏建连串行化：另一个任务可能正持着
/// 那把锁在建连（本机到内网约 11 秒，窗口很长），此时删掉 map 里的 entry，
/// 后续操作会 `or_insert_with` 出一把**新锁**，与仍在建连的任务各建一条——
/// 白付一次登录、多占一个服务器 `MaxSessions` 名额，被删连接的那条还会一直挂到 GC。
/// 锁本身极轻（一个 `Arc<Mutex<()>>`），数量等于连接数，留着无害（GC 也不删）。
pub fn drop_russh_session(state: &AppState, connection_id: &str) {
    if let Some((_, session)) = state.ssh_russh_sessions.remove(connection_id) {
        // 还在使用旧 Arc 的并发操作应当立刻失败而不是继续在死连接上等超时。
        session.sftp.mark_broken();
    }
    state.ssh_russh_blocked.remove(connection_id);
}

/// 回收空闲或已死的 russh 会话。
///
/// 与 `gc_ssh_helpers` 同一理由：省的是**服务器端的 `MaxSessions`**，不是本机内存。
/// 锁语义同样：先把候选挑出来，避免持 DashMap shard 锁时去 await 会话内部锁。
pub async fn gc_russh_sessions(state: &AppState) {
    let candidates: Vec<String> = state
        .ssh_russh_sessions
        .iter()
        .filter(|e| e.value().idle_for() > RUSSH_IDLE_TTL || e.value().sftp.is_broken())
        .map(|e| e.key().clone())
        .collect();
    for id in candidates {
        if let Some((_, sess)) = state.ssh_russh_sessions.remove(&id) {
            sess.sftp.mark_broken();
            sess.close().await;
        }
        // 不删 `ssh_russh_open_locks`：删除会破坏建连串行化（见
        // `drop_russh_session` 的不变量注释）。锁只是一个 `Arc<Mutex<()>>`，
        // 每连接一条、数量等于连接数，留着无害。
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(code: StatusCode) -> SftpError {
        SftpError::Status(russh_sftp::protocol::Status {
            id: 1,
            status_code: code,
            error_message: String::new(),
            language_tag: String::new(),
        })
    }

    /// 超时常量是灰度行为的契约：TTL 不能比 helper 的 1800 秒短（否则白占
    /// 服务器 session 的时间反而变长）；单请求超时压在 10 秒，探针显著更短。
    #[test]
    fn timeout_constants_are_sane() {
        assert!(RUSSH_IDLE_TTL >= Duration::from_secs(1800));
        assert!(
            RUSSH_CONNECT_TIMEOUT > Duration::from_secs(11),
            "要盖住 11 秒的登录"
        );
        assert_eq!(RUSSH_OP_TIMEOUT_SECS, 10);
        assert!(
            RUSSH_PROBE_TIMEOUT < Duration::from_secs(RUSSH_OP_TIMEOUT_SECS),
            "探针必须比业务请求更快失败"
        );
        assert_eq!(
            KEEPALIVE_INTERVAL_SECS, 30,
            "与 ssh_base_args 的 ServerAliveInterval 对齐"
        );
        assert_eq!(KEEPALIVE_MAX, 3, "与 ServerAliveCountMax 对齐");
    }

    /// 🔴 时钟回拨（last_used 落在未来）时必须是 0，不能让 `Duration` 构造 panic。
    /// 上一版这里想直接构造 `RusshFileSession` 来测，但 `Handle` / `SftpSession`
    /// 在 crate 外无法构造——所以判据必须抽成纯函数才能被覆盖。
    #[test]
    fn idle_duration_saturates_on_clock_rollback() {
        assert_eq!(idle_duration(100, 40), Duration::ZERO);
        assert_eq!(idle_duration(100, 100), Duration::ZERO);
        assert_eq!(idle_duration(100, 130), Duration::from_secs(30));
        assert_eq!(idle_duration(0, u64::MAX), Duration::from_secs(u64::MAX));
    }

    /// 只有空闲超过一个保活周期才需要探针；边界上不该白花一次往返。
    #[test]
    fn liveness_probe_only_after_one_keepalive_interval() {
        assert!(!liveness_probe_needed(Duration::ZERO));
        assert!(!liveness_probe_needed(Duration::from_secs(30)));
        assert!(liveness_probe_needed(Duration::from_secs(31)));
    }

    /// 🔴 错误分类是「摘会话 / 回退 / 直接上抛」的分水岭，必须逐个变体钉住：
    /// 传输失败要回退，业务结论不能回退（否则把「目标已存在」重放成静默覆盖、
    /// 把权限不足换条路再白问一遍）。
    #[test]
    fn sftp_transport_errors_are_distinguished_from_business_ones() {
        for transport in [
            SftpError::Timeout,
            SftpError::IO("connection reset".into()),
            SftpError::UnexpectedPacket,
            SftpError::UnexpectedBehavior("session closed".into()),
            status(StatusCode::NoConnection),
            status(StatusCode::ConnectionLost),
        ] {
            assert!(
                is_transport_sftp(&transport),
                "应归为传输层故障：{transport:?}"
            );
        }
        for business in [
            status(StatusCode::NoSuchFile),
            status(StatusCode::PermissionDenied),
            status(StatusCode::Failure),
            status(StatusCode::OpUnsupported),
            SftpError::Limited("packet exceeds server limit".into()),
        ] {
            assert!(
                !is_transport_sftp(&business),
                "应归为业务结论：{business:?}"
            );
        }
    }

    /// `RusshError` 的转换要保留分类：SMTP Status 业务错误转出来是 business，
    /// Timeout 转出来是 transport；从字符串来的一律按业务结论（不经传输层）。
    #[test]
    fn russh_error_preserves_transport_classification() {
        let business: RusshError = status(StatusCode::PermissionDenied).into();
        assert!(!business.is_transport());
        assert!(business.message().contains("Permission denied"));

        let transport: RusshError = SftpError::Timeout.into();
        assert!(transport.is_transport());

        let from_string: RusshError = "CCB_FILE_CONFLICT: 远端已改".to_string().into();
        assert!(!from_string.is_transport());
        assert_eq!(from_string.into_message(), "CCB_FILE_CONFLICT: 远端已改");

        let from_literal: RusshError = "传输已取消".into();
        assert!(!from_literal.is_transport());
    }

    /// 三个正交标记必须各归其位：
    /// - `transport`：取会话失败与操作失败都是 transport，但只有**操作失败**
    ///   （会话已被摘）才 `was_session_lost()`——列目录只重试后者，否则会把
    ///   「认证被拒」盖成「近期建立失败，暂不重试」（P2-4）；
    /// - `permission_denied`：只有 SFTP `PermissionDenied` 置位，读/写路径据此
    ///   放行回退 helper 拿归属诊断（P2-3）；
    /// - `allows_fallback`：默认等于 `is_transport()`；只有 rename 的服务端
    ///   `Failure` 通过 `retryable_via_fallback` 额外放行（P1-1）。
    #[test]
    fn russh_error_marks_permission_and_fallback_separately() {
        let denied: RusshError = status(StatusCode::PermissionDenied).into();
        assert!(denied.is_permission_denied(), "PermissionDenied 必须标出来");
        assert!(
            !denied.allows_fallback(),
            "权限不足默认不放行回退（列目录、批量路径仍应直接上抛）"
        );
        assert!(!denied.was_session_lost());

        let other_business: RusshError = status(StatusCode::Failure).into();
        assert!(
            !other_business.is_permission_denied(),
            "只有 PermissionDenied 才算权限不足"
        );
        assert!(!other_business.allows_fallback());

        let cross_device = RusshError::business("rename 失败").retryable_via_fallback();
        assert!(!cross_device.is_transport());
        assert!(
            cross_device.allows_fallback(),
            "跨设备 Failure 必须放行回退到 mv"
        );
        assert!(!cross_device.was_session_lost());

        let timeout: RusshError = SftpError::Timeout.into();
        assert!(timeout.is_transport());
        assert!(timeout.allows_fallback());
        assert!(
            !timeout.was_session_lost(),
            "仅 From<SftpError> 构造时还未经过 run_on_session，不算已摘会话"
        );

        let from_string: RusshError = "读取失败：permission denied".to_string().into();
        assert!(
            !from_string.is_permission_denied(),
            "从字符串转来的一律按普通业务结论，不能凭文案猜权限不足"
        );
        assert!(!from_string.allows_fallback());
    }
}
