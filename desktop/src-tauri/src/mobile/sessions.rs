//! 手机看到的「电脑上开着哪些终端、各自在干什么」，以及每个终端里的会话记录。
//!
//! 标签列表、连接状态、工作目录、Claude Code 自报的状态都只活在桌面前端里，Rust 没有
//! 别的渠道知道——所以由前端去抖后整份上报（`mobile_sessions_report`），这里原样留一份
//! **内存**快照，不落盘：进程一重启，这些标签本来也不在了。
//!
//! 会话记录在远端的 `~/.claude/projects/<目录名>/<会话编号>.jsonl`。手机每几秒问一次，
//! 所以这条路按「先看有没有变」来走：只列那一个目录（一次 SFTP 往返）拿到文件的大小与
//! 修改时间，手机手里那份就是这个版本时回「未修改」；变了才读有界的尾部，并把解析结果
//! 按（路径、大小、修改时间）缓存——另一台手机接着问同一个会话时不用再读。
//! 读取与解析都是转录抽屉那一套（`commands::terminal_history_cmds`），这里不复制 SFTP 逻辑。
//!
//! 按「连接 + 工作目录」只能定位到**那个目录下最近的一份**记录：同一台机器、同一个目录里
//! 同时开两个 Claude Code 时，两个标签看到的是同一份（最近写的那个）。

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::engine::BoxFuture;
use crate::cc_history::terminal::{HistoryFile, HistoryRead};
use crate::commands::terminal_history_cmds::{
    is_history_denied, live_sessions, newest_remote_any, project_history_exact,
    project_history_remote, projects_root_probe, read_remote_tail, remote_file_session,
    LiveSession,
};
use crate::commands::RusshFileSession;
use crate::state::AppState;

/// 上报的条数上限，超出的丢掉。来源是自己的前端，设上限只为「万一」时不见无界。
const MAX_SESSIONS: usize = 64;
/// 各段文字的长度上限（字符数），超出截断——用户把标签名起得很长时不该让整份上报作废。
pub(super) const MAX_ID_CHARS: usize = 128;
pub(super) const MAX_NAME_CHARS: usize = 200;
pub(super) const MAX_SHORT_CHARS: usize = 64;
pub(super) const MAX_CWD_CHARS: usize = 4096;
pub(super) const MAX_MSG_CHARS: usize = 2000;
/// 每次读文件末尾多少字节。抽屉读 8 MB 是用户点一次读一次；这里手机每几秒就可能重读一遍。
const TAIL_BYTES: u64 = 512 * 1024;
/// 发给手机的最多轮数与每段文字的最大长度。
const MAX_TURNS: usize = 10;
const MAX_TURN_CHARS: usize = 1500;
/// 解析好的会话记录最多留几份、留多久。
const MAX_CACHED: usize = 16;
const CACHE_TTL: Duration = Duration::from_secs(600);
/// 「远端有没有 `.claude/projects`」的结论能留多久，**负结果也留**。
///
/// 手机每 5 秒调一次 `session_transcript`，一次探测是两次 SFTP 往返（`canonicalize(".")` +
/// `try_exists`）。这台机器（Claude Code 以另一个账号跑）home 下永远没有这个目录，
/// 不缓存就是每轮白跑两趟远端、刷两行日志——2 MB 的滚动日志不到一天就被它刷穿。
/// 只能短留：用户在远端刚跑起 Claude Code 时，手机最多晚这么久才看到记录。
const ROOT_PROBE_TTL: Duration = Duration::from_secs(45);

pub use super::session_report::{AgentReport, SessionReport, SessionView};

/// 发给手机的一段会话记录：最近几轮，长文截断。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    /// 这份记录对应的文件版本（会话编号、大小、修改时间）。手机下次带着它来问，没变就不重发。
    pub rev: String,
    pub turns: Vec<Turn>,
    /// 更早的记录没有带来（只读了文件末尾一段，或者轮数超过上限）。
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub prompt: String,
    pub reply: String,
    pub at: Option<String>,
    pub images: usize,
    /// 这一段被截短过（原文更长，完整内容在电脑上看）。
    pub clipped: bool,
}

/// 手机问一次会话记录得到的回答。
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum TranscriptReply {
    /// 这个终端现在给不出会话记录。
    Unavailable {
        reason: Unavailable,
    },
    /// 手机手里那份就是最新的。
    Unchanged,
    Ready(Transcript),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Unavailable {
    /// 还不知道这个终端的工作目录（没收到过 OSC 7）。
    ///
    /// 现在不再产生：`transcript()` 在 cwd 未知时先读远端的活跃会话注册表（D1），读不到
    /// 才退成「整机最近修改的那份」。留着是为了手机页那份文案与旧接口的向后兼容。
    NoCwd,
    /// 这个目录下（或这台机器上）还没有 Claude Code 的会话记录。
    NotFound,
    /// 记录目录看得见、里面读不进去：Claude Code 以另一个账号运行，`projects/` 是 700。
    ///
    /// 与 `NotFound` 分开是为了**不把人往错的方向打发**：「还没有记录」会让人一直等自动重试，
    /// 而这条路重试一万次也不会通——除非换运行方式（见方案 §六 P2 的 hook 复制）。
    Denied,
}

pub(super) fn clip(text: &str, max: usize) -> (String, bool) {
    let mut chars = text.chars();
    let out: String = chars.by_ref().take(max).collect();
    let clipped = chars.next().is_some();
    (out, clipped)
}

/// 前端上报的会话快照 + 解析好的会话记录缓存。两样都只在内存里。
#[derive(Default)]
pub struct Sessions {
    snapshot: StdMutex<Vec<SessionReport>>,
    activity: StdMutex<super::activity::Activity>,
    cache: StdMutex<TranscriptCache>,
    frames: Arc<super::frame::Frames>,
    history: Arc<super::history::History>,
}

#[derive(Default)]
struct TranscriptCache {
    /// （连接，工作目录）→ 最近一次解析好的记录。
    entries: HashMap<(String, String), Cached>,
    /// 每条连接的 `~/.claude/projects` 真实路径。主目录在一次运行里不会变，不必每次都问远端。
    /// **连「确实没有」也记**（`root: None`），否则每次轮询都会重新探一遍。
    roots: HashMap<String, RootProbe>,
    /// 每个会话上一次「读不出记录」的原因。手机每 5 秒问一次，结论没变就不再记日志。
    ///
    /// 读不到记录时手机手里永远没有 `rev` ⇒ 它每次请求都不带 `known`，
    /// 所以「有没有带 `known`」判断不出「是不是首次」，只能比结论。
    reasons: HashMap<String, Unavailable>,
}

/// 一次「远端有没有 `.claude/projects`」的探测结论。
struct RootProbe {
    /// `None` = 探过了、远端确实没有这个目录（与「还没探过」区分）。
    root: Option<String>,
    at: Instant,
}

#[derive(Clone)]
struct Cached {
    path: String,
    size: u64,
    mtime_ms: i64,
    transcript: Arc<Transcript>,
    at: Instant,
}

/// 列完目录后的判断。不碰网络——单测测的就是它。
#[derive(Debug, PartialEq)]
enum Plan {
    /// 这个目录下没有会话记录文件。
    Missing,
    /// 手机手里那份就是最新的。
    Unchanged,
    /// 文件与上次解析时一样：直接给缓存。
    Cached(Arc<Transcript>),
    /// 文件变了，或者换成了另一份：读尾部。
    Read(HistoryFile),
}

fn rev_of(file: &HistoryFile) -> String {
    format!("{}:{}:{}", file.session_id, file.size, file.mtime_ms)
}

fn plan(cached: Option<&Cached>, newest: Option<&HistoryFile>, known: Option<&str>) -> Plan {
    let Some(newest) = newest else {
        return Plan::Missing;
    };
    if known == Some(rev_of(newest).as_str()) {
        return Plan::Unchanged;
    }
    match cached {
        Some(cached)
            if cached.path == newest.path
                && cached.size == newest.size
                && cached.mtime_ms == newest.mtime_ms =>
        {
            Plan::Cached(Arc::clone(&cached.transcript))
        }
        _ => Plan::Read(newest.clone()),
    }
}

/// 解析出来的整段 → 发给手机的那几轮。
fn transcript_from(read: HistoryRead, rev: String) -> Transcript {
    let total = read.turns.len();
    let turns = read
        .turns
        .iter()
        .skip(total.saturating_sub(MAX_TURNS))
        .map(|turn| {
            let (prompt, prompt_clipped) = clip(&turn.prompt, MAX_TURN_CHARS);
            let (reply, reply_clipped) = clip(&turn.reply, MAX_TURN_CHARS);
            Turn {
                prompt,
                reply,
                at: turn.at.clone(),
                images: turn.images,
                clipped: prompt_clipped || reply_clipped,
            }
        })
        .collect();
    Transcript {
        rev,
        turns,
        truncated: read.truncated || total > MAX_TURNS,
    }
}

/// 读远端会话记录的三步。生产走 SFTP；单测换成不出网的假实现，把「先看有没有变」这条路走全。
trait HistorySource: Send + Sync {
    /// 远端 `~/.claude/projects`（没有时为 `None`）与 SFTP 认的主目录。
    /// 主目录一起带出来是为了印日志：`None` 到底是「这个账号没跑过 Claude Code」
    /// 还是「SFTP 起点不是 shell 的 `$HOME`」，只有 home 能分开。
    fn root(&self) -> BoxFuture<'_, Result<(Option<String>, String), String>>;
    fn newest<'a>(
        &'a self,
        root: &'a str,
        cwd: &'a str,
    ) -> BoxFuture<'a, Result<Option<HistoryFile>, String>>;
    /// 工作目录未知时的退路：这台机器上最近在写的那份（不按目录定位）。
    fn newest_any(&self) -> BoxFuture<'_, Result<Option<HistoryFile>, String>>;
    /// 远端活跃会话注册表（`~/.claude/sessions/*.json`）。老版本 Claude Code 返回空表。
    fn live(&self) -> BoxFuture<'_, Result<Vec<LiveSession>, String>>;
    /// 按会话编号精确取那一个转录文件（注册表给了 cwd 与编号时用）。
    fn exact<'a>(
        &'a self,
        root: &'a str,
        cwd: &'a str,
        session_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<HistoryFile>, String>>;
    /// `cwd` 为 `None` = 走的是 `newest_any`，让解析器自己从文件头取 cwd。
    fn tail<'a>(
        &'a self,
        file: &'a HistoryFile,
        cwd: Option<&'a str>,
    ) -> BoxFuture<'a, Result<HistoryRead, String>>;
}

struct SftpHistory<'a>(&'a RusshFileSession);

impl HistorySource for SftpHistory<'_> {
    fn root(&self) -> BoxFuture<'_, Result<(Option<String>, String), String>> {
        Box::pin(projects_root_probe(self.0))
    }

    fn newest<'a>(
        &'a self,
        root: &'a str,
        cwd: &'a str,
    ) -> BoxFuture<'a, Result<Option<HistoryFile>, String>> {
        Box::pin(project_history_remote(self.0, root, cwd))
    }

    fn newest_any(&self) -> BoxFuture<'_, Result<Option<HistoryFile>, String>> {
        Box::pin(newest_remote_any(self.0))
    }

    fn live(&self) -> BoxFuture<'_, Result<Vec<LiveSession>, String>> {
        Box::pin(live_sessions(self.0))
    }

    fn exact<'a>(
        &'a self,
        root: &'a str,
        cwd: &'a str,
        session_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<HistoryFile>, String>> {
        Box::pin(project_history_exact(self.0, root, cwd, session_id))
    }

    fn tail<'a>(
        &'a self,
        file: &'a HistoryFile,
        cwd: Option<&'a str>,
    ) -> BoxFuture<'a, Result<HistoryRead, String>> {
        Box::pin(read_remote_tail(
            self.0,
            file.clone(),
            cwd.map(str::to_owned),
            TAIL_BYTES,
        ))
    }
}

/// 注册表读不到不该让整条路失败：还有「整机最近修改」兜底，记一行日志就够。
async fn live_or_empty(source: &impl HistorySource) -> Vec<LiveSession> {
    match source.live().await {
        Ok(live) => live,
        Err(err) => {
            log::info!("[mobile] 读不到活跃会话注册表，退回最近修改的那份：{err}");
            Vec::new()
        }
    }
}

impl Sessions {
    pub fn with_screens(
        frames: Arc<super::frame::Frames>,
        history: Arc<super::history::History>,
    ) -> Self {
        Self {
            frames,
            history,
            ..Default::default()
        }
    }

    /// 验证与缓存访问同持快照锁，关闭/重连不能被晚到的旧帧重新填回。
    pub fn with_connected<T>(
        &self,
        id: &str,
        ssh_session_id: Option<&str>,
        read: impl FnOnce() -> T,
    ) -> Option<T> {
        let snapshot = self.lock_snapshot();
        snapshot.iter().find(|report| {
            report.id == id
                && report.connected
                && ssh_session_id.is_none_or(|ssh_id| report.ssh_session_id == ssh_id)
        })?;
        Some(read())
    }

    pub fn with_identity<T>(
        &self,
        id: &str,
        ssh_session_id: &str,
        write: impl FnOnce() -> T,
    ) -> Option<T> {
        let snapshot = self.lock_snapshot();
        snapshot.iter().find(|report| {
            report.id == id && report.connected && report.ssh_session_id == ssh_session_id
        })?;
        Some(write())
    }

    /// 整份替换前端上报的会话。重复的身份只留第一条。
    pub fn replace(&self, reports: Vec<SessionReport>) {
        let mut seen = HashSet::new();
        let sessions: Vec<SessionReport> = reports
            .into_iter()
            .filter_map(SessionReport::sanitized)
            .filter(|report| seen.insert(report.id.clone()))
            .take(MAX_SESSIONS)
            .collect();
        let live: HashSet<String> = sessions.iter().map(|report| report.id.clone()).collect();
        let mut snapshot = self.lock_snapshot();
        self.activity
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .observe(&snapshot, &sessions, super::store::now_ms());
        for old in snapshot.iter() {
            if !sessions.iter().any(|new| {
                new.id == old.id && new.connected && new.ssh_session_id == old.ssh_session_id
            }) {
                self.frames.forget(&old.id);
                self.history.forget(&old.id);
            }
        }
        *snapshot = sessions;
        // 已经不存在的会话不该留着上次的结论（`reasons` 否则会随标签来来去去无界增长）。
        self.lock_cache().reasons.retain(|id, _| live.contains(id));
    }

    /// 桌面前端没了（窗口销毁）：它报的会话跟着作废，免得手机看到一列已经不存在的终端。
    pub fn clear(&self) {
        let mut snapshot = self.lock_snapshot();
        snapshot.clear();
        *self.activity.lock().unwrap_or_else(|p| p.into_inner()) = Default::default();
        self.frames.clear();
        self.history.clear();
        let mut cache = self.lock_cache();
        cache.entries.clear();
        // 主目录的结论也是「这一轮运行」的：桌面没了可能换了机器或账号，
        // 负结果留着会让新机器在前 45 秒里一律显示「没有记录」。
        cache.roots.clear();
        cache.reasons.clear();
    }

    /// 这个会话「读不出记录」的原因变了没有。**变了才值得记一条日志。**
    ///
    /// 手机每 5 秒轮询一次，而读不到记录时它拿不到 `rev`、也就永远不带 `known`——
    /// 不能用「首次询问」当判据，只能比结论。12-06 实测 199 秒里 28 条重复日志。
    pub fn note_unavailable(&self, session_id: &str, reason: Unavailable) -> bool {
        let mut cache = self.lock_cache();
        match cache.reasons.get(session_id) {
            Some(last) if *last == reason => false,
            _ => {
                cache.reasons.insert(session_id.to_owned(), reason);
                true
            }
        }
    }

    /// 这个会话读到记录了：下次再进入「读不出」要重新记一条。
    pub fn note_available(&self, session_id: &str) {
        self.lock_cache().reasons.remove(session_id);
    }

    pub fn views(&self) -> Vec<SessionView> {
        self.lock_snapshot()
            .iter()
            .map(SessionReport::view)
            .collect()
    }

    pub(super) fn state_view(
        &self,
        after: Option<u64>,
        epoch: Option<&str>,
    ) -> (Vec<SessionView>, super::activity::Page) {
        // Keep the snapshot and its journal cursor from the same report, using replace's lock order.
        let snapshot = self.lock_snapshot();
        let activity = self.activity.lock().unwrap_or_else(|p| p.into_inner());
        (
            snapshot.iter().map(SessionReport::view).collect(),
            activity.page(after, epoch),
        )
    }

    pub fn get(&self, id: &str) -> Option<SessionReport> {
        self.lock_snapshot()
            .iter()
            .find(|report| report.id == id)
            .cloned()
    }

    /// 手机问一个终端的会话记录。`known` 是手机手里那份的 `rev`。
    /// `Err` 是连接层面读不到（SSH 没开、服务器连不上、没有保存凭据），原因是一句给人看的话。
    pub(crate) async fn transcript(
        &self,
        state: &Arc<AppState>,
        session: &SessionReport,
        known: Option<&str>,
    ) -> Result<TranscriptReply, String> {
        // 远端 shell 不发 OSC 7 时（bash / zsh 默认都不发）前端上报的 `cwd` 是 `None`：
        // 退成「这台机器上最近写的那份」，用空串当哨兵往下传（`read` 据此换定位方式）。
        // 早退成 `NoCwd` 会让这类机器**永远**读不到记录——12-05 实测公司那台就是这样。
        let cwd = session.cwd.as_deref().unwrap_or("");
        let sess = remote_file_session(state, &session.connection_id).await?;
        self.read(&SftpHistory(&sess), &session.connection_id, cwd, known)
            .await
    }

    async fn read(
        &self,
        source: &impl HistorySource,
        connection: &str,
        cwd: &str,
        known: Option<&str>,
    ) -> Result<TranscriptReply, String> {
        // 锁里只做一次取出；下面的网络等待不能压着锁。
        // 结论（含「确实没有」）在 [`ROOT_PROBE_TTL`] 内直接复用，过期才重新问远端。
        let cached_root: Option<Option<String>> = {
            let cache = self.lock_cache();
            cache
                .roots
                .get(connection)
                .filter(|probe| probe.at.elapsed() < ROOT_PROBE_TTL)
                .map(|probe| probe.root.clone())
        };
        let root = match cached_root {
            Some(Some(root)) => root,
            Some(None) => {
                // 探过了、确实没有：这一轮不问远端，也不再记日志（否则 5 秒一行）。
                return Ok(TranscriptReply::Unavailable {
                    reason: Unavailable::NotFound,
                });
            }
            None => {
                let (found, home) = source.root().await?;
                // 只缓存真探出来的结论；`Err`（连接断开）走 `?` 冒泡，不写，下一轮还得重问。
                {
                    let mut cache = self.lock_cache();
                    cache
                        .roots
                        .retain(|_, probe| probe.at.elapsed() < ROOT_PROBE_TTL);
                    cache.roots.insert(
                        connection.to_owned(),
                        RootProbe {
                            root: found.clone(),
                            at: Instant::now(),
                        },
                    );
                }
                let Some(root) = found else {
                    // 原先这条完全静默，而它是手机「读不到记录」最常见的原因：
                    // 没有 `~/.claude/projects` 就直接判「没有记录」，连注册表都不查。
                    // 印出 home 才能区分「这个账号没跑过 Claude Code」与「SFTP 起点不对」。
                    // 现在只在真探测时记（TTL 内命中负缓存不再进这里），不会每轮刷一行。
                    log::info!(
                        "[mobile] 远端主目录 {home} 下没有 .claude/projects——这个账号没跑过 Claude Code，或配置目录不在默认位置"
                    );
                    return Ok(TranscriptReply::Unavailable {
                        reason: Unavailable::NotFound,
                    });
                };
                root
            }
        };
        // 空 cwd = 前端没拿到工作目录（远端 shell 不发 OSC 7，bash/zsh 默认都不发）。
        // 先问远端的活跃会话注册表：只有**一个**交互式会话时它就是答案，精确到会话编号；
        // 多于一个则分不清哪个属于这个标签，退回「整机最近修改」——同一台机器的几个标签
        // 会看到同一份，但总比读不到强。注册表读不到也走这条路，不报错。
        let (key_suffix, newest, cwd_hint): (String, Option<HistoryFile>, Option<String>) = if cwd
            .is_empty()
        {
            let live = live_or_empty(source).await;
            let mut candidates: Vec<&LiveSession> = live
                .iter()
                .filter(|one| one.kind == "interactive" && one.cwd.is_some())
                .collect();
            // 只在手机第一次问这个会话时记一条：后续轮询会带 `known`，不然每几秒刷一行。
            let first = known.is_none();
            if candidates.len() == 1 {
                let one = candidates.remove(0);
                let live_cwd = one.cwd.clone().unwrap_or_default();
                // 文件没生成（刚启动、还没说话）时就是「没有记录」，不能拿别的会话顶上。
                let file = source
                    .exact(&root, live_cwd.as_str(), &one.session_id)
                    .await?;
                if first {
                    log::info!(
                        "[mobile] 工作目录未知，按远端注册表定位到会话 {}（{}）",
                        one.session_id,
                        live_cwd
                    );
                }
                (format!("live:{}", one.session_id), file, Some(live_cwd))
            } else {
                if first {
                    if candidates.is_empty() {
                        log::info!(
                            "[mobile] 工作目录未知，远端注册表里没有可用的交互式会话（共 {} 条），退回最近修改",
                            live.len()
                        );
                    } else {
                        log::info!(
                            "[mobile] 工作目录未知，远端有 {} 个活跃的 Claude Code 会话，分不清属于哪个终端，退回最近修改",
                            candidates.len()
                        );
                    }
                }
                // 「整机最近修改」失败时唯一可区分的情形是「目录一个都读不进去」（权限）。
                // 那种情况不该塌成 `NotFound`：它重试一万次也不会好，手机页要给能行动的说法。
                let newest = match source.newest_any().await {
                    Ok(found) => found,
                    Err(err) if is_history_denied(&err) => {
                        log::info!("[mobile] 记录目录读不进去：{err}");
                        return Ok(TranscriptReply::Unavailable {
                            reason: Unavailable::Denied,
                        });
                    }
                    Err(err) => return Err(err),
                };
                ("any".to_owned(), newest, None)
            }
        } else {
            (
                cwd.to_owned(),
                source.newest(&root, cwd).await?,
                Some(cwd.to_owned()),
            )
        };
        let key = (connection.to_owned(), key_suffix);
        let cached = self.lock_cache().entries.get(&key).cloned();
        match plan(cached.as_ref(), newest.as_ref(), known) {
            Plan::Missing => {
                self.lock_cache().entries.remove(&key);
                Ok(TranscriptReply::Unavailable {
                    reason: Unavailable::NotFound,
                })
            }
            Plan::Unchanged => Ok(TranscriptReply::Unchanged),
            Plan::Cached(transcript) => Ok(TranscriptReply::Ready((*transcript).clone())),
            Plan::Read(file) => {
                let rev = rev_of(&file);
                let read = source.tail(&file, cwd_hint.as_deref()).await?;
                let transcript = Arc::new(transcript_from(read, rev));
                self.put(
                    key,
                    Cached {
                        path: file.path,
                        size: file.size,
                        mtime_ms: file.mtime_ms,
                        transcript: Arc::clone(&transcript),
                        at: Instant::now(),
                    },
                );
                Ok(TranscriptReply::Ready((*transcript).clone()))
            }
        }
    }

    fn put(&self, key: (String, String), cached: Cached) {
        let mut cache = self.lock_cache();
        cache
            .entries
            .retain(|_, entry| entry.at.elapsed() < CACHE_TTL);
        while cache.entries.len() >= MAX_CACHED {
            let oldest = cache
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.at)
                .map(|(key, _)| key.clone());
            match oldest {
                Some(oldest) => {
                    cache.entries.remove(&oldest);
                }
                None => break,
            }
        }
        cache.entries.insert(key, cached);
    }

    fn lock_snapshot(&self) -> MutexGuard<'_, Vec<SessionReport>> {
        // 锁里只有一次换指针 / 一次克隆，毒化也只能是别处 panic 的余波；数据本身仍然完整。
        self.snapshot.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn lock_cache(&self) -> MutexGuard<'_, TranscriptCache> {
        self.cache.lock().unwrap_or_else(|err| err.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use super::*;
    use crate::cc_history::terminal::HistoryTurn;

    const SESSION: &str = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
    const ROOT: &str = "/home/dev/.claude/projects";

    fn agent(state: &str) -> AgentReport {
        AgentReport {
            state: state.into(),
            kind: None,
            app: Some("claude-code".into()),
            title: None,
            msg: None,
            progress: None,
            approval_id: None,
        }
    }

    fn report(id: &str, connection: &str) -> SessionReport {
        SessionReport {
            id: id.into(),
            connection_id: connection.into(),
            ssh_session_id: format!("ssh-{id}"),
            label: format!("标签 {id}"),
            server: "公司开发服务器".into(),
            title: None,
            cwd: Some("/workspace/nc".into()),
            connected: true,
            agent: Some(agent("working")),
        }
    }

    fn remote_file(session: &str, size: u64, mtime_ms: i64) -> HistoryFile {
        HistoryFile {
            session_id: session.into(),
            path: format!("{ROOT}/-workspace-nc/{session}.jsonl"),
            size,
            mtime_ms,
        }
    }

    fn read_with(turns: usize, truncated: bool) -> HistoryRead {
        HistoryRead {
            session_id: SESSION.into(),
            path: String::new(),
            cwd: None,
            turns: (0..turns)
                .map(|i| HistoryTurn {
                    id: i.to_string(),
                    prompt: format!("问题 {i}"),
                    reply: format!("回答 {i}"),
                    at: Some("2026-12-05T10:00:00.000Z".into()),
                    images: 0,
                })
                .collect(),
            truncated,
        }
    }

    #[test]
    fn disconnected_or_replaced_session_revokes_screen_caches_and_rejects_late_reports() {
        let frames = Arc::new(super::super::frame::Frames::new());
        let history = Arc::new(super::super::history::History::new());
        let sessions = Sessions::with_screens(Arc::clone(&frames), Arc::clone(&history));
        sessions.replace(vec![report("t1", "conn-1")]);
        frames.apply(
            serde_json::from_value(serde_json::json!({
                "id": "t1",
                "sshSessionId": "ssh-t1",
                "update": {"full":true,"cols":1,"rows":1,"changed":[0],"lines":{"0":[]}}
            }))
            .unwrap(),
        );
        history.apply(super::super::history::HistoryReport {
            id: "t1".into(),
            ssh_session_id: Some("ssh-t1".into()),
            replace: false,
            append: vec![super::super::history::SnapIn {
                cols: 1,
                rows: 1,
                lines: Default::default(),
                default_fg: String::new(),
                default_bg: String::new(),
            }],
            tail: None,
        });
        assert_eq!(sessions.with_identity("t1", "ssh-t1", || true), Some(true));

        let mut disconnected = report("t1", "conn-1");
        disconnected.connected = false;
        sessions.replace(vec![disconnected]);
        assert_eq!(
            frames.read("t1", None),
            super::super::frame::ReadResult::NotFound
        );
        assert_eq!(
            history.read("t1", None),
            super::super::history::Page::NotFound
        );
        assert_eq!(sessions.with_identity("t1", "ssh-t1", || true), None);

        let mut reconnected = report("t1", "conn-1");
        reconnected.ssh_session_id = "ssh-new".into();
        sessions.replace(vec![reconnected]);
        assert_eq!(sessions.with_identity("t1", "ssh-t1", || true), None);
        assert_eq!(sessions.with_identity("t1", "ssh-new", || true), Some(true));
    }

    struct Fake {
        /// `root()` 的回答：外层 `None` = 远端没有会话目录。
        root: Mutex<Option<String>>,
        /// `newest()` 与 `newest_any()` 的回答。
        files: Mutex<Option<HistoryFile>>,
        /// `live()` 的回答：远端活跃会话注册表。
        live: Mutex<Vec<LiveSession>>,
        /// `exact()` 的回答：按会话编号找到的转录文件。
        exact: Mutex<Option<HistoryFile>>,
        live_broken: bool,
        /// `newest_any()` 报「记录目录读不进去」（权限）。真实实现里这是 Err。
        any_denied: bool,
        turns: usize,
        broken: bool,
        root_calls: AtomicUsize,
        any_calls: AtomicUsize,
        live_calls: AtomicUsize,
        exact_calls: AtomicUsize,
        tails: AtomicUsize,
    }

    impl Fake {
        fn new() -> Self {
            Self {
                root: Mutex::new(Some(ROOT.into())),
                files: Mutex::new(None),
                live: Mutex::new(Vec::new()),
                exact: Mutex::new(None),
                live_broken: false,
                any_denied: false,
                turns: 2,
                broken: false,
                root_calls: AtomicUsize::new(0),
                any_calls: AtomicUsize::new(0),
                live_calls: AtomicUsize::new(0),
                exact_calls: AtomicUsize::new(0),
                tails: AtomicUsize::new(0),
            }
        }

        fn set(&self, file: Option<HistoryFile>) {
            *self.files.lock().unwrap_or_else(|err| err.into_inner()) = file;
        }

        fn set_root(&self, root: Option<String>) {
            *self.root.lock().unwrap_or_else(|err| err.into_inner()) = root;
        }

        fn set_live(&self, rows: Vec<LiveSession>) {
            *self.live.lock().unwrap_or_else(|err| err.into_inner()) = rows;
        }

        fn set_exact(&self, file: Option<HistoryFile>) {
            *self.exact.lock().unwrap_or_else(|err| err.into_inner()) = file;
        }

        fn tails(&self) -> usize {
            self.tails.load(Ordering::SeqCst)
        }

        fn root_probes(&self) -> usize {
            self.root_calls.load(Ordering::SeqCst)
        }

        fn any_calls(&self) -> usize {
            self.any_calls.load(Ordering::SeqCst)
        }

        fn live_calls(&self) -> usize {
            self.live_calls.load(Ordering::SeqCst)
        }

        fn exact_calls(&self) -> usize {
            self.exact_calls.load(Ordering::SeqCst)
        }
    }

    impl HistorySource for Fake {
        fn root(&self) -> BoxFuture<'_, Result<(Option<String>, String), String>> {
            self.root_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if self.broken {
                    return Err("无法定位远端主目录：连接已断开".to_owned());
                }
                Ok((
                    self.root
                        .lock()
                        .unwrap_or_else(|err| err.into_inner())
                        .clone(),
                    "/home/u".to_owned(),
                ))
            })
        }

        fn newest<'a>(
            &'a self,
            _root: &'a str,
            _cwd: &'a str,
        ) -> BoxFuture<'a, Result<Option<HistoryFile>, String>> {
            let answer = self
                .files
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone();
            Box::pin(async move { Ok(answer) })
        }

        fn newest_any(&self) -> BoxFuture<'_, Result<Option<HistoryFile>, String>> {
            self.any_calls.fetch_add(1, Ordering::SeqCst);
            if self.any_denied {
                return Box::pin(async move {
                    Err(format!(
                        "这台机器上的 Claude Code {}（3 个目录读不进去）",
                        crate::commands::terminal_history_cmds::DENIED_MARKER
                    ))
                });
            }
            let answer = self
                .files
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone();
            Box::pin(async move { Ok(answer) })
        }

        fn live(&self) -> BoxFuture<'_, Result<Vec<LiveSession>, String>> {
            self.live_calls.fetch_add(1, Ordering::SeqCst);
            let broken = self.live_broken;
            let rows = self
                .live
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone();
            Box::pin(async move {
                if broken {
                    return Err("无法读取远端会话注册表：连接已断开".to_owned());
                }
                Ok(rows)
            })
        }

        fn exact<'a>(
            &'a self,
            _root: &'a str,
            _cwd: &'a str,
            _session_id: &'a str,
        ) -> BoxFuture<'a, Result<Option<HistoryFile>, String>> {
            self.exact_calls.fetch_add(1, Ordering::SeqCst);
            let answer = self
                .exact
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone();
            Box::pin(async move { Ok(answer) })
        }

        fn tail<'a>(
            &'a self,
            _file: &'a HistoryFile,
            _cwd: Option<&'a str>,
        ) -> BoxFuture<'a, Result<HistoryRead, String>> {
            self.tails.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { Ok(read_with(self.turns, false)) })
        }
    }

    #[test]
    fn reports_arrive_in_camel_case_and_are_bounded_instead_of_rejected() {
        let parsed: Vec<SessionReport> = serde_json::from_value(serde_json::json!([
            {
                "id": "t1", "connectionId": "c1", "label": "编译 NC 补丁", "server": "公司开发服务器",
                "title": "✳ 重构导出模块",
                "cwd": "/workspace/nc", "connected": false,
                "agent": { "state": "working", "kind": null, "app": "claude-code", "title": null, "msg": null, "progress": 40 }
            },
            { "id": "t2", "connectionId": "c1", "label": "x", "server": "y", "connected": true }
        ]))
        .unwrap();
        assert_eq!(parsed[0].cwd.as_deref(), Some("/workspace/nc"));
        assert_eq!(parsed[0].title.as_deref(), Some("✳ 重构导出模块"));
        assert!(!parsed[0].connected);
        assert_eq!(parsed[0].agent.as_ref().unwrap().progress, Some(40.0));
        assert_eq!(
            (
                parsed[1].cwd.clone(),
                parsed[1].agent.clone(),
                parsed[1].title.clone()
            ),
            (None, None, None),
            "没带的字段当没有，不是解析失败（旧版桌面上报没有 title）"
        );

        let sessions = Sessions::default();
        let many: Vec<SessionReport> = (0..MAX_SESSIONS + 5)
            .map(|i| report(&format!("t{i}"), "c1"))
            .collect();
        sessions.replace(many);
        assert_eq!(sessions.views().len(), MAX_SESSIONS);
    }

    #[test]
    fn duplicate_or_unusable_entries_are_dropped_and_long_text_is_clipped() {
        let sessions = Sessions::default();
        let mut again = report("t0", "c1");
        again.label = "重复的身份".into();
        let orphan = SessionReport {
            connection_id: String::new(),
            ..report("orphan", "c1")
        };
        let mut long = report("long", "c1");
        long.label = "长".repeat(MAX_NAME_CHARS + 50);
        long.title = Some("标".repeat(MAX_NAME_CHARS + 30));
        long.agent = Some(AgentReport {
            state: "blocked".into(),
            kind: Some("permission".into()),
            app: None,
            title: None,
            msg: Some("问".repeat(MAX_MSG_CHARS + 10)),
            progress: Some(f64::NAN),
            approval_id: None,
        });
        let cleared = SessionReport {
            agent: Some(agent("clear")),
            ..report("cleared", "c1")
        };
        sessions.replace(vec![
            report("t0", "c1"),
            again,
            orphan,
            long,
            cleared,
            report("no-agent", "c1"),
        ]);

        let views = sessions.views();
        let names: Vec<&str> = views.iter().map(|view| view.label.as_str()).collect();
        assert_eq!(names[0], "标签 t0", "重复的身份只留第一条");
        assert_eq!(views.len(), 4, "没有连接的条目丢掉：{names:?}");
        let long = &views[1];
        assert_eq!(long.label.chars().count(), MAX_NAME_CHARS);
        assert_eq!(
            long.title.as_ref().unwrap().chars().count(),
            MAX_NAME_CHARS,
            "标题和标签名走同一道裁剪"
        );
        let agent = long.agent.as_ref().unwrap();
        assert_eq!(agent.msg.as_ref().unwrap().chars().count(), MAX_MSG_CHARS);
        assert_eq!(agent.progress, None, "不是有限数的进度当没有");
        assert!(views[2].agent.is_none(), "`clear` 是删除这条记录");
        assert!(views[3].cwd.is_some());
    }

    #[test]
    fn the_phone_never_sees_the_connection_behind_a_session() {
        let sessions = Sessions::default();
        let mut titled = report("t1", "secret-connection-id");
        titled.title = Some("✳ 重构导出模块".into());
        sessions.replace(vec![titled]);
        let json = serde_json::to_value(sessions.views()).unwrap();
        assert_eq!(
            json,
            serde_json::json!([{
                "id": "t1",
                "label": "标签 t1",
                "server": "公司开发服务器",
                "title": "✳ 重构导出模块",
                "cwd": "/workspace/nc",
                "connected": true,
                "agent": { "state": "working", "kind": null, "app": "claude-code", "title": null, "msg": null, "progress": null }
            }])
        );
        assert!(sessions.get("t1").is_some());
        assert!(sessions.get("nope").is_none());

        sessions.clear();
        assert!(sessions.views().is_empty());
        assert!(sessions.get("t1").is_none(), "窗口销毁后不再有会话");
    }

    #[test]
    fn only_the_last_few_turns_go_to_the_phone_and_long_text_is_marked_clipped() {
        let mut read = read_with(MAX_TURNS + 3, true);
        read.turns[0].prompt = "很早的一问".into();
        let last = read.turns.last_mut().unwrap();
        last.prompt = "问".repeat(MAX_TURN_CHARS + 1);
        last.images = 2;

        let transcript = transcript_from(read, "rev".into());
        assert_eq!(transcript.rev, "rev");
        assert_eq!(transcript.turns.len(), MAX_TURNS);
        assert!(transcript.truncated, "只读了尾部、又丢了前三轮：更早的还有");
        assert!(
            !transcript
                .turns
                .iter()
                .any(|turn| turn.prompt == "很早的一问"),
            "留的是最近的那几轮"
        );
        let last = transcript.turns.last().unwrap();
        assert_eq!(last.prompt.chars().count(), MAX_TURN_CHARS);
        assert!(last.clipped, "截短过要标出来，手机才知道原文更长");
        assert_eq!(last.images, 2);
        assert!(!transcript.turns[0].clipped);

        let whole = transcript_from(read_with(2, false), "rev".into());
        assert_eq!(whole.turns.len(), 2);
        assert!(!whole.truncated);
    }

    #[test]
    fn nothing_is_read_unless_the_file_really_changed() {
        let file = remote_file(SESSION, 300, 1000);
        assert_eq!(plan(None, None, None), Plan::Missing);
        assert_eq!(plan(None, Some(&file), None), Plan::Read(file.clone()));

        let cached = Cached {
            path: file.path.clone(),
            size: file.size,
            mtime_ms: file.mtime_ms,
            transcript: Arc::new(transcript_from(read_with(2, false), "old".into())),
            at: Instant::now(),
        };
        assert_eq!(
            plan(Some(&cached), Some(&file), None),
            Plan::Cached(Arc::clone(&cached.transcript)),
            "文件没变：把缓存给它，不读"
        );
        // 手机手里就是这一版：连缓存都不用看。
        let current = rev_of(&file);
        assert_eq!(plan(None, Some(&file), Some(&current)), Plan::Unchanged);
        assert_eq!(
            plan(Some(&cached), Some(&file), Some(&current)),
            Plan::Unchanged
        );
        // 手机手里的版本号对不上、文件其实没变：还是把缓存给它。
        assert_eq!(
            plan(Some(&cached), Some(&file), Some("stale")),
            Plan::Cached(Arc::clone(&cached.transcript))
        );
        // 长了一截、或者换了一份：都要重读，哪怕手机手里的版本号是旧的。
        let grown = remote_file(SESSION, 900, 1000);
        assert_eq!(
            plan(Some(&cached), Some(&grown), Some(&current)),
            Plan::Read(grown.clone())
        );
        let other = remote_file("11111111-2222-3333-4444-555555555555", 300, 1000);
        assert_eq!(plan(Some(&cached), Some(&other), None), Plan::Read(other));
        assert_eq!(plan(None, None, Some(&current)), Plan::Missing);
    }

    #[test]
    fn replies_are_tagged_on_the_wire() {
        let wire = |reply: &TranscriptReply| serde_json::to_value(reply).unwrap();
        assert_eq!(
            wire(&TranscriptReply::Unavailable {
                reason: Unavailable::NoCwd
            }),
            serde_json::json!({ "status": "unavailable", "reason": "no-cwd" })
        );
        assert_eq!(
            wire(&TranscriptReply::Unavailable {
                reason: Unavailable::NotFound
            }),
            serde_json::json!({ "status": "unavailable", "reason": "not-found" })
        );
        assert_eq!(
            wire(&TranscriptReply::Unchanged),
            serde_json::json!({ "status": "unchanged" })
        );
        assert_eq!(
            wire(&TranscriptReply::Ready(transcript_from(
                read_with(1, false),
                "rev".into()
            ))),
            serde_json::json!({
                "status": "ready",
                "rev": "rev",
                "truncated": false,
                "turns": [{
                    "prompt": "问题 0",
                    "reply": "回答 0",
                    "at": "2026-12-05T10:00:00.000Z",
                    "images": 0,
                    "clipped": false
                }]
            })
        );
    }

    #[tokio::test]
    async fn the_transcript_path_checks_before_it_reads() {
        let sessions = Sessions::default();
        let fake = Fake::new();
        let cwd = "/workspace/nc";

        // 这个目录下还没有记录：如实说，不读任何文件。
        sessions
            .read(&fake, "c1", cwd, None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);
        assert_eq!(fake.tails(), 0);

        // 有了：读一次，带上版本号。
        let first = remote_file(SESSION, 300, 1000);
        fake.set(Some(first.clone()));
        let rev = format!("{SESSION}:300:1000");
        sessions
            .read(&fake, "c1", cwd, None)
            .await
            .unwrap()
            .assert_ready(&rev, 2);
        assert_eq!(fake.tails(), 1);

        // 手机手里就是这一版：只回「未修改」，不读。
        sessions
            .read(&fake, "c1", cwd, Some(&rev))
            .await
            .unwrap()
            .assert_unchanged();
        assert_eq!(fake.tails(), 1);

        // 另一台手机（或者刷新过页面）手里没有版本号：给缓存，不读。
        sessions
            .read(&fake, "c1", cwd, None)
            .await
            .unwrap()
            .assert_ready(&rev, 2);
        sessions
            .read(&fake, "c1", cwd, Some("上一份的版本号"))
            .await
            .unwrap()
            .assert_ready(&rev, 2);
        assert_eq!(fake.tails(), 1, "文件没变就不该再读");

        // 文件长了：重读，版本号跟着变。
        let grown = remote_file(SESSION, 900, 4000);
        fake.set(Some(grown));
        sessions
            .read(&fake, "c1", cwd, Some(&rev))
            .await
            .unwrap()
            .assert_ready(&format!("{SESSION}:900:4000"), 2);
        assert_eq!(fake.tails(), 2);

        // 换了一份新会话：重读。
        let next = remote_file("11111111-2222-3333-4444-555555555555", 120, 9000);
        fake.set(Some(next));
        sessions
            .read(&fake, "c1", cwd, None)
            .await
            .unwrap()
            .assert_ready("11111111-2222-3333-4444-555555555555:120:9000", 2);
        assert_eq!(fake.tails(), 3);

        // 记录被删了：缓存跟着撤，不能把旧的接着给。
        fake.set(None);
        sessions
            .read(&fake, "c1", cwd, None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);

        // 主目录只问一次：每一轮都只列那一个目录。
        assert_eq!(fake.root_calls.load(Ordering::SeqCst), 1);
    }

    /// 远端 home 下没有 `.claude/projects` 时（12-06 实测的公司那台：Claude Code 以
    /// `claude-svc` 跑，`lizuliang` 的 home 里自然没有），手机每 5 秒问一次**不能**变成
    /// 每轮两次 SFTP 往返 + 两行日志。结论要留住，日志只在真探测时记。
    #[tokio::test]
    async fn a_missing_projects_directory_is_probed_once_instead_of_every_poll() {
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_root(None);

        for _ in 0..6 {
            sessions
                .read(&fake, "c1", "/workspace/nc", None)
                .await
                .unwrap()
                .assert_reason(Unavailable::NotFound);
        }
        assert_eq!(fake.root_probes(), 1, "六轮轮询只该探一次远端");
        assert_eq!(fake.tails(), 0);
    }

    /// 负缓存只能短留：用户在远端刚跑起 Claude Code，过期后必须重新探到并在下一轮读到记录。
    #[tokio::test]
    async fn a_stale_negative_root_probe_is_repeated() {
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_root(None);

        sessions
            .read(&fake, "c1", "/workspace/nc", None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);
        assert_eq!(fake.root_probes(), 1);

        // 把这条结论改成「很久以前探的」：下一次必须重探。
        {
            let mut cache = sessions.lock_cache();
            cache.roots.insert(
                "c1".into(),
                RootProbe {
                    root: None,
                    at: Instant::now()
                        .checked_sub(ROOT_PROBE_TTL)
                        .expect("测试里系统运行时间足够长"),
                },
            );
        }
        // 远端现在已经有目录和一份记录了。
        fake.set_root(Some(ROOT.into()));
        fake.set(Some(remote_file(SESSION, 300, 1000)));
        sessions
            .read(&fake, "c1", "/workspace/nc", None)
            .await
            .unwrap()
            .assert_ready(&format!("{SESSION}:300:1000"), 2);
        assert_eq!(fake.root_probes(), 2, "过期后必须重新探测");
    }

    /// 桌面窗口销毁时不能把上一台机器的负结论留给下一台。
    #[tokio::test]
    async fn clear_drops_the_root_probe_cache() {
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_root(None);

        sessions
            .read(&fake, "c1", "/workspace/nc", None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);
        sessions.clear();
        sessions
            .read(&fake, "c1", "/workspace/nc", None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);
        assert_eq!(fake.root_probes(), 2, "clear 之后必须重新探测");
    }

    /// 手机每 5 秒问一次，读不到记录的原因没变就不该重复记日志。
    #[test]
    fn a_repeated_unavailable_reason_is_only_reported_when_it_changes() {
        let sessions = Sessions::default();
        assert!(
            sessions.note_unavailable("t1", Unavailable::NotFound),
            "第一次要记"
        );
        assert!(
            !sessions.note_unavailable("t1", Unavailable::NotFound),
            "结论没变不该再记"
        );
        assert!(!sessions.note_unavailable("t1", Unavailable::NotFound));
        assert!(
            sessions.note_unavailable("t1", Unavailable::Denied),
            "原因变了要记（读不进去 ≠ 还没记录）"
        );
        assert!(!sessions.note_unavailable("t1", Unavailable::Denied));

        // 读到记录之后再掉回「读不出」，要重新记。
        sessions.note_available("t1");
        assert!(sessions.note_unavailable("t1", Unavailable::Denied));
        // 会话之间互不影响。
        assert!(sessions.note_unavailable("t2", Unavailable::NotFound));
    }

    /// 会话列表整份替换时，消失的会话不该留着上次的结论（`reasons` 否则无界增长）。
    #[test]
    fn replaced_away_sessions_lose_their_last_reason() {
        let sessions = Sessions::default();
        assert!(sessions.note_unavailable("gone", Unavailable::NotFound));
        sessions.replace(vec![report("kept", "c1")]);
        assert!(
            sessions.note_unavailable("gone", Unavailable::NotFound),
            "会话已经不在了，再出现时要重新记一条"
        );
    }

    /// 远端 shell 不发 OSC 7 时，前端上报的 cwd 是 `None`，`transcript()` 把它转成空串。
    /// 空串这条路必须**换定位方式**：不按目录找，取整机最近修改的那份。
    /// 否则那类机器会永远停在「还不知道工作目录」上（12-05 公司那台实测）。
    #[tokio::test]
    async fn unknown_cwd_falls_back_to_the_newest_record_on_the_machine() {
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set(Some(remote_file(SESSION, 300, 1000)));
        let rev = format!("{SESSION}:300:1000");

        sessions
            .read(&fake, "c1", "", None)
            .await
            .unwrap()
            .assert_ready(&rev, 2);
        assert_eq!(fake.live_calls(), 1, "空 cwd 先问活跃会话注册表");
        assert_eq!(
            fake.any_calls(),
            1,
            "注册表里没有活跃会话，退回整机最近修改"
        );
        assert_eq!(fake.tails(), 1);

        // 知道目录时不能退化：仍按目录定位，不走整机扫描、也不读注册表。
        sessions
            .read(&fake, "c1", "/workspace/nc", None)
            .await
            .unwrap()
            .assert_ready(&rev, 2);
        assert_eq!(fake.any_calls(), 1, "有 cwd 就不该整机扫描");
        assert_eq!(fake.live_calls(), 1, "有 cwd 就不该读注册表");
    }

    /// 「记录目录读不进去」不能报成「没有记录」。
    ///
    /// 这台机器的真实形态：Claude Code 以 `claude-svc` 运行，`~/.claude/projects` 是 700，
    /// `group` 只有穿过权限。以前这种情形被 `discover_remote` 的 `failed` 计数吞掉，
    /// 上层只看到「最近修改的那份」为空 ⇒ 报 `NotFound` ⇒ 手机显示「还没有会话记录」，
    /// 用户会一直等一个永远不会来的结果。现在必须是 `Denied`。
    #[tokio::test]
    async fn unreadable_record_directory_is_not_reported_as_no_records() {
        let sessions = Sessions::default();
        let mut fake = Fake::new();
        fake.any_denied = true;

        let reply = sessions.read(&fake, "c1", "", None).await.unwrap();
        assert!(
            matches!(
                reply,
                TranscriptReply::Unavailable {
                    reason: Unavailable::Denied
                }
            ),
            "权限不足必须是 Denied，实际 {reply:?}"
        );
        assert_eq!(fake.tails(), 0, "读不进去就别再去读文件末尾");
    }

    fn live_row(pid: u32, session_id: &str, cwd: &str, kind: &str) -> LiveSession {
        LiveSession {
            pid,
            session_id: session_id.into(),
            cwd: Some(cwd.into()),
            kind: kind.into(),
        }
    }

    #[tokio::test]
    async fn one_live_session_is_located_exactly_without_a_cwd() {
        // 远端 shell 不发 OSC 7 ⇒ 前端 cwd 为空。注册表里只有一个交互式会话时，
        // 不去猜「最近修改」，直接用它的 cwd + 编号定位。
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_live(vec![live_row(
            4242,
            SESSION,
            "/workspace/nc",
            "interactive",
        )]);
        fake.set_exact(Some(remote_file(SESSION, 320, 2000)));
        fake.set(Some(remote_file("someone-else", 900, 5000)));

        sessions
            .read(&fake, "c1", "", None)
            .await
            .unwrap()
            .assert_ready(&format!("{SESSION}:320:2000"), 2);
        assert_eq!(fake.exact_calls(), 1, "唯一的活跃会话必须精确命中");
        assert_eq!(fake.any_calls(), 0, "能精确命中就不该退回整机扫描");
        assert_eq!(fake.tails(), 1);
    }

    #[tokio::test]
    async fn several_live_sessions_fall_back_to_the_newest_record() {
        // 分不清哪个会话属于这个标签：退回整机最近修改，不猜。
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_live(vec![
            live_row(1, "aaaa", "/workspace/a", "interactive"),
            live_row(2, "bbbb", "/workspace/b", "interactive"),
        ]);
        fake.set(Some(remote_file("bbbb", 300, 1000)));

        sessions
            .read(&fake, "c1", "", None)
            .await
            .unwrap()
            .assert_ready("bbbb:300:1000", 2);
        assert_eq!(fake.any_calls(), 1);
        assert_eq!(fake.exact_calls(), 0, "多会话时不猜是哪一个");
    }

    #[tokio::test]
    async fn background_sessions_do_not_count_and_a_broken_registry_falls_back() {
        // 后台会话不占终端，不算候选；注册表读不到也不能让整条路失败。
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_live(vec![
            live_row(1, SESSION, "/workspace/nc", "interactive"),
            live_row(2, "bg-1", "/workspace/x", "background"),
            live_row(3, "bg-2", "/workspace/y", "background"),
        ]);
        fake.set_exact(Some(remote_file(SESSION, 100, 900)));
        sessions
            .read(&fake, "c1", "", None)
            .await
            .unwrap()
            .assert_ready(&format!("{SESSION}:100:900"), 2);
        assert_eq!(fake.exact_calls(), 1, "后台会话不该让候选变成多个");

        let broken = Fake {
            live_broken: true,
            ..Fake::new()
        };
        broken.set(Some(remote_file(SESSION, 300, 1000)));
        sessions
            .read(&broken, "c2", "", None)
            .await
            .unwrap()
            .assert_ready(&format!("{SESSION}:300:1000"), 2);
        assert_eq!(broken.any_calls(), 1, "注册表坏了要退回整机扫描");
    }

    #[tokio::test]
    async fn a_live_session_without_a_transcript_is_not_replaced_by_another() {
        // 注册表说有这个会话，但转录还没生成（刚启动、还没说话）。拿别人的顶上会误导。
        let sessions = Sessions::default();
        let fake = Fake::new();
        fake.set_live(vec![live_row(7, SESSION, "/workspace/nc", "interactive")]);
        fake.set_exact(None);
        fake.set(Some(remote_file("older", 800, 4000)));

        sessions
            .read(&fake, "c1", "", None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);
        assert_eq!(fake.any_calls(), 0, "不能用别人的记录冒充这个会话");
        assert_eq!(fake.tails(), 0);
    }

    /// 远端还没有会话目录时，**TTL 内不再重复探**（原先每轮都探，为的是「用户随时可能
    /// 第一次用 Claude Code」；12-06 实测代价是 199 秒 28 次 SFTP 往返 + 56 行日志，
    /// 2 MB 滚动日志不到一天就被刷穿）。过期后必须重探——由
    /// `a_stale_negative_root_probe_is_repeated` 验「重探之后真能读到记录」。
    #[tokio::test]
    async fn a_missing_history_directory_is_not_probed_on_every_poll() {
        let sessions = Sessions::default();
        let no_root = Fake {
            root: Mutex::new(None),
            ..Fake::new()
        };
        for _ in 0..2 {
            sessions
                .read(&no_root, "c1", "/workspace/nc", None)
                .await
                .unwrap()
                .assert_reason(Unavailable::NotFound);
        }
        assert_eq!(
            no_root.root_probes(),
            1,
            "负结果在 TTL 内必须复用，否则手机每 5 秒白跑两趟远端"
        );

        // 工作目录未知也停在同一处：连 `~/.claude/projects` 都没有，
        // 注册表里就算有会话也拼不出路径，不必再跑一趟 SFTP。
        sessions
            .read(&no_root, "c1", "", None)
            .await
            .unwrap()
            .assert_reason(Unavailable::NotFound);
        assert_eq!(no_root.live_calls(), 0, "没有会话目录就不该去列注册表");

        // 断开是 Err，不是「没有记录」——而且不能进缓存（下一轮还得重问）。
        // 用另一条连接：负缓存的键是连接，`c1` 已经记着「没有目录」，不该借它短路。
        let broken = Fake {
            broken: true,
            ..Fake::new()
        };
        let err = sessions
            .read(&broken, "c2", "/workspace/nc", None)
            .await
            .unwrap_err();
        assert!(err.contains("连接已断开"), "{err}");
    }

    #[tokio::test]
    async fn only_a_handful_of_transcripts_stay_cached() {
        let sessions = Sessions::default();
        let fake = Fake::new();
        let cwd = |i: usize| format!("/work/{i}");
        fake.set(Some(remote_file(SESSION, 100, 1)));
        for i in 0..MAX_CACHED {
            sessions.read(&fake, "c1", &cwd(i), None).await.unwrap();
        }
        assert_eq!(fake.tails(), MAX_CACHED);

        // 第 17 份进来，最早的那份让位。
        sessions
            .read(&fake, "c1", &cwd(MAX_CACHED), None)
            .await
            .unwrap();
        assert_eq!(fake.tails(), MAX_CACHED + 1);
        sessions
            .read(&fake, "c1", &cwd(MAX_CACHED), None)
            .await
            .unwrap();
        assert_eq!(fake.tails(), MAX_CACHED + 1, "最新的那份还在缓存里");
        sessions.read(&fake, "c1", &cwd(0), None).await.unwrap();
        assert_eq!(fake.tails(), MAX_CACHED + 2, "被挤掉的那份要重读");
    }

    impl TranscriptReply {
        fn assert_reason(&self, reason: Unavailable) {
            assert_eq!(self, &TranscriptReply::Unavailable { reason });
        }

        fn assert_unchanged(&self) {
            assert_eq!(self, &TranscriptReply::Unchanged);
        }

        fn assert_ready(&self, rev: &str, turns: usize) {
            let TranscriptReply::Ready(transcript) = self else {
                panic!("应该给一份记录，实际是 {self:?}");
            };
            assert_eq!(transcript.rev, rev);
            assert_eq!(transcript.turns.len(), turns);
        }
    }
}
