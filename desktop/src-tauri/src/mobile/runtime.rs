//! 手机连接的运行时：监听、外网入口、配对码、状态快照。放在 `AppState` 里，活过页面卸载。
//!
//! 关浮层、切页面都不碰这里——只有「开启 / 停止手机连接」和退出才起停监听与隧道
//!（方案 §十一：关闭面板 ≠ 停止）。改「允许同一网络直连」只重起监听，隧道照跑，
//! 外网地址不会因为拨一下开关就变。
//!
//! 二维码指向外网地址（隧道可用时），否则退回局域网地址；隧道盯着的那一格状态
//!（`TunnelCell`）同时供守卫核对 Host、设备列表判断「需重新扫码」。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::Mutex;

use super::approval::Approvals;
use super::demand::Demand;
use super::engine::{Engine, QuickTunnelEngine};
use super::failover;
use super::frame::Frames;
use super::guard::Entry;
use super::handoff::Handoffs;
use super::history::History;
use super::http::{self, Listener};
use super::input::Inputs;
use super::pair::{Pairing, QrInfo, QrKind};
use super::ratelimit::RateLimiter;
use super::reach::Reachability;
use super::relay_link::{official_hub, RelayEngine};
use super::sessions::Sessions;
use super::store::{self, DeviceView, PublicAddress};
use super::tunnel::{self, TunnelCell, TunnelState, TunnelStatus};
use crate::security::ban::BanRegistry;
use crate::state::AppState;

/// 连续失败多少次封禁来源、封多久（配对与鉴权共用；计数在 `http.rs` 里记）。
const BAN_THRESHOLD: u32 = 5;
const BAN_WINDOW_MIN: u64 = 15;
/// 手里的码剩不到这么久时，再要码就直接换新的，而不是把一张马上过期的给出去。
const QR_REFRESH_MARGIN_MS: u64 = 15_000;
/// 一台设备多久没带着令牌来就算不在线。手机页可见时 5 秒一轮，半分钟够容忍几次网络抖动；
/// 锁屏、切到后台都会停轮询，那之后它本来也不该再算「已连接」。
const PRESENCE_WINDOW: Duration = Duration::from_secs(30);

/// 局域网端口在防火墙上的状态。只有 Windows 查得到。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FirewallState {
    /// 入站已放行。
    Allowed,
    /// 防火墙开着且没放行：手机连不上，要在电脑上放行。
    Blocked,
    /// 防火墙开着，但查不到这个端口的规则明细。
    #[default]
    Unknown,
    /// 防火墙本身是关的，不需要规则。
    Off,
    /// 这个平台不查（macOS 的防火墙按应用放行，没有按端口的规则可查）。
    Unsupported,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanStatus {
    pub port: u16,
    /// 手机可以用的直连地址，最可能连得上的排第一。
    pub urls: Vec<String>,
    pub firewall: FirewallState,
}

/// 桌面端一次拿齐的快照：开关、入口、二维码、设备。界面轮询与事件刷新都读它。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileStatus {
    /// 用户开关（已落盘，下次启动恢复）。
    pub enabled: bool,
    /// 现在有没有监听在跑。开了开关但端口被占时会是 `enabled && !running`。
    pub running: bool,
    pub lan: Option<LanStatus>,
    /// 外网入口的状态；`None` = 手机连接没开。
    pub tunnel: Option<TunnelStatus>,
    /// 中转那条自己的状态。`tunnel` 是此刻给手机用的那条，可能是备用地址。
    pub relay: Option<TunnelStatus>,
    pub qr: Option<QrInfo>,
    pub devices: Vec<DeviceView>,
    pub default_permission: String,
    pub lan_enabled: bool,
    pub last_error: Option<String>,
}

#[derive(Default)]
struct Inner {
    listeners: Vec<Listener>,
    lan_port: Option<u16>,
    /// 回环入口的端口：隧道指向它。
    loopback_port: Option<u16>,
    lan_firewall: FirewallState,
    last_error: Option<String>,
    tunnel: Option<tunnel::TunnelTask>,
    /// 当前隧道转发到的回环端口。重起监听后端口变了（原端口被占、顺延到下一个）就要重建隧道。
    tunnel_port: Option<u16>,
}

pub struct MobileRuntime {
    inner: Mutex<Inner>,
    demand: Demand,
    /// 监督任务写、这里读的那一格外网入口状态。
    tunnel: Arc<TunnelCell>,
    /// 中转服务器。`None` = 只用 `engine`，只有单测这样用。
    hub: Option<reqwest::Url>,
    /// 中转与备用两条入口各自的状态；`tunnel` 是其中正显示的那条。
    failover: StdMutex<Option<failover::Cells>>,
    /// 起隧道的方式。生产是库引擎；单测换成不出网的假引擎。
    engine: Arc<dyn Engine>,
    /// 拿到外网域名后确认它真的能访问到手机入口。生产走网络；单测换成假校验。
    reach: Arc<dyn Reachability>,
    pairing: Pairing,
    handoffs: Handoffs,
    limiter: RateLimiter,
    ban: BanRegistry,
    /// 每台设备最近一次通过鉴权的时刻。只在内存里：进程一重启，「谁在线」本来就该从零算。
    seen: StdMutex<HashMap<String, Instant>>,
    /// 桌面前端上报的会话快照，以及读出来的会话记录。同样只在内存里。
    sessions: Sessions,
    /// 手机提交的、等桌面端回话的审批。
    approvals: Approvals,
    /// 手机发过来的那句话，同样等桌面端核对完状态再写进终端。
    inputs: Inputs,
    /// 逐字符编辑独立于整句提交，完成回执可淘汰而未决执行不可挤掉。
    inserts: Inputs,
    session_actions: super::session_actions::Actions,
    /// 手机按下的键。**单独一张表**，不与正文共用 `inputs`：
    /// 键限流是 [`http::KEY_PER_MIN`]（600/min），共用时持续按键会把
    /// 256 条的表占满，之后正文一律 `Full`——而正文根本没有「上一条」在等。
    keys: Inputs,
    /// 结构化点按独立登记，不占按键、正文或插字的回执额度。
    mice: Inputs,
    /// 桌面前端推上来的终端屏幕帧，手机来拉。只在内存里，会话断开即失效。
    frames: Arc<Frames>,
    /// 桌面前端在 `CSI 3J` 之前抢下来的历史屏，手机往上翻。同样只在内存里。
    history: Arc<History>,
}

impl Default for MobileRuntime {
    fn default() -> Self {
        Self::new()
    }
}

/// 封禁策略（阈值，窗口分钟）。单测据此钉住取值。
pub(crate) fn ban_policy() -> (u32, u64) {
    (BAN_THRESHOLD, BAN_WINDOW_MIN)
}

impl MobileRuntime {
    pub fn new() -> Self {
        Self {
            hub: Some(official_hub()),
            ..Self::with_engine(Arc::new(QuickTunnelEngine))
        }
    }

    /// 换一个起隧道的方式。只有单测会传别的东西。
    ///
    /// 单测里的假隧道不会被真的解析到，所以可达性校验也默认换成「立刻通过」——
    /// 只想验证校验过程的用例改用 [`Self::with_engine_and_reach`] 自己写剧本。
    pub(crate) fn with_engine(engine: Arc<dyn Engine>) -> Self {
        #[cfg(test)]
        {
            Self::with_parts(
                engine,
                Arc::new(super::reach::test_support::AssumeReachable),
            )
        }
        #[cfg(not(test))]
        {
            Self::with_parts(engine, Arc::new(super::reach::HttpReachability))
        }
    }

    /// 换一套引擎与可达性校验：单测用假剧本，二者都可以不出网。
    #[cfg(test)]
    pub(crate) fn with_engine_and_reach(
        engine: Arc<dyn Engine>,
        reach: Arc<dyn Reachability>,
    ) -> Self {
        Self::with_parts(engine, reach)
    }

    #[cfg(test)]
    pub(crate) fn with_hub(self, hub: reqwest::Url) -> Self {
        Self {
            hub: Some(hub),
            ..self
        }
    }

    fn with_parts(engine: Arc<dyn Engine>, reach: Arc<dyn Reachability>) -> Self {
        let (threshold, window_min) = ban_policy();
        let frames = Arc::new(Frames::new());
        let history = Arc::new(History::new());
        Self {
            inner: Mutex::new(Inner {
                lan_firewall: FirewallState::Unsupported,
                ..Default::default()
            }),
            demand: Demand::with_screens(Arc::clone(&frames), Arc::clone(&history)),
            tunnel: Arc::new(TunnelCell::default()),
            hub: None,
            failover: StdMutex::new(None),
            engine,
            reach,
            pairing: Pairing::new(),
            handoffs: Handoffs::new(),
            limiter: RateLimiter::new(),
            // 始终启用：这个入口只要开着就经得起陌生人直接敲（方案 §16.2 第 4 条），
            // 不像 MCP 那份只在绑 0.0.0.0 时才有意义。
            ban: BanRegistry::new(true, threshold, window_min),
            seen: StdMutex::new(HashMap::new()),
            sessions: Sessions::with_screens(Arc::clone(&frames), Arc::clone(&history)),
            approvals: Approvals::new(),
            inputs: Inputs::new(),
            inserts: Inputs::new(),
            session_actions: super::session_actions::Actions::default(),
            keys: Inputs::new(),
            mice: Inputs::new(),
            frames,
            history,
        }
    }

    pub fn pairing(&self) -> &Pairing {
        &self.pairing
    }

    pub fn demand(&self) -> &Demand {
        &self.demand
    }

    /// 前端上报的会话：`/api/state` 列给手机，`/api/sessions/:id/transcript` 据此读会话记录。
    pub fn sessions(&self) -> &Sessions {
        &self.sessions
    }

    pub fn handoffs(&self) -> &Handoffs {
        &self.handoffs
    }

    /// 手机提交的审批：`http.rs` 登记并等桌面端回话，`mobile_cmds` 的 IPC 回话。
    pub fn approvals(&self) -> &Approvals {
        &self.approvals
    }

    /// 手机发的那句话：同一套登记-回话，但走 `EVENT_INPUT` 与 `mobile_input_result`。
    pub fn inputs(&self) -> &Inputs {
        &self.inputs
    }

    pub fn inserts(&self) -> &Inputs {
        &self.inserts
    }

    pub fn session_actions(&self) -> &super::session_actions::Actions {
        &self.session_actions
    }

    /// 手机按的键：同一套登记-回话，但走 `EVENT_KEY` 与 `mobile_key_result`，**单独一张表**。
    /// 与 `inputs()` 分开的理由见字段上的注释；两条路都由同一个 `mobile_execute` 写 PTY。
    pub fn keys(&self) -> &Inputs {
        &self.keys
    }

    pub fn mice(&self) -> &Inputs {
        &self.mice
    }

    /// 终端屏幕帧：`mobile_cmds::mobile_terminal_frames_report` 写，`http` 读给手机。
    pub fn frames(&self) -> &Frames {
        &self.frames
    }

    /// 终端历史屏：`mobile_cmds::mobile_terminal_history_report` 写，`http` 读给手机。
    pub fn history(&self) -> &History {
        &self.history
    }

    pub fn limiter(&self) -> &RateLimiter {
        &self.limiter
    }

    pub fn ban(&self) -> &BanRegistry {
        &self.ban
    }

    fn lock_seen(&self) -> std::sync::MutexGuard<'_, HashMap<String, Instant>> {
        // 锁里只有一次哈希表操作，毒化也只能是别处 panic 的余波；数据本身仍然完整。
        self.seen.lock().unwrap_or_else(|err| err.into_inner())
    }

    /// 一次带有效令牌的请求到了（`http.rs` 鉴权通过后调用）。顺手把过期的记录清掉，
    /// 表的大小因此不会超过「半分钟内来过的设备数」。
    pub fn note_seen(&self, device_id: &str, now: Instant) {
        let mut seen = self.lock_seen();
        seen.retain(|_, at| now.saturating_duration_since(*at) < PRESENCE_WINDOW);
        seen.insert(device_id.to_string(), now);
    }

    /// 此刻在线的设备。
    fn live_ids(&self, now: Instant) -> HashSet<String> {
        self.lock_seen()
            .iter()
            .filter(|(_, at)| now.saturating_duration_since(**at) < PRESENCE_WINDOW)
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// 现在有没有监听在跑。
    pub async fn is_running(&self) -> bool {
        !self.inner.lock().await.listeners.is_empty()
    }

    /// 局域网入口实际监听的端口；没开或没起来时为 `None`。
    pub async fn lan_port(&self) -> Option<u16> {
        self.inner.lock().await.lan_port
    }

    /// 回环入口实际监听的端口；没开或没起来时为 `None`。隧道指向它。
    pub async fn loopback_port(&self) -> Option<u16> {
        self.inner.lock().await.loopback_port
    }

    /// 当前隧道域名；隧道没建立时为 `None`。守卫每次请求都来问一遍，所以不能上异步锁。
    ///
    /// `Verifying` 也算：出码前校验会经外网域名打回本机入口，`Host` 就是这个域名；
    /// 校验期间若不认它，校验请求会被守卫当成 DNS rebinding 挡掉。能不能出二维码是另一回事，
    /// 见 [`Self::ready_host`]。
    pub fn tunnel_host(&self) -> Option<String> {
        self.tunnel.active_host()
    }

    /// 守卫核对 `Host` 用：`name` 是中转或备用任一条在用的域名时返回它，否则同 [`Self::tunnel_host`]。
    pub fn tunnel_host_for(&self, name: &str) -> Option<String> {
        self.failover_cells()
            .into_iter()
            .flat_map(|cells| [cells.relay, cells.backup])
            .filter_map(|cell| cell.active_host())
            .find(|host| host.eq_ignore_ascii_case(name))
            .or_else(|| self.tunnel_host())
    }

    fn failover_cells(&self) -> Option<failover::Cells> {
        self.failover
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }

    /// 已经确认可访问（`Ready`）的隧道域名；校验中、重试中都不算。
    fn ready_host(&self) -> Option<String> {
        self.tunnel
            .get()
            .filter(|status| status.state == TunnelState::Ready)
            .and_then(|status| status.host)
    }

    /// `name` 是不是中转分给这台电脑的固定域名。
    pub fn is_fixed_host(&self, name: &str) -> bool {
        self.failover_cells()
            .and_then(|cells| cells.relay.active_host())
            .is_some_and(|host| host.eq_ignore_ascii_case(name))
    }

    /// 手机此刻该用哪种外网地址。设备列表据此判断谁要重扫。
    fn public_address(&self) -> PublicAddress {
        let Some(status) = self.tunnel.get() else {
            return PublicAddress::None;
        };
        match (status.host, status.ready_at_ms) {
            (Some(host), Some(_)) if self.is_fixed_host(&host) => PublicAddress::Fixed,
            (_, Some(since)) => PublicAddress::Temporary(since),
            _ => PublicAddress::None,
        }
    }

    /// 起入口。**幂等**：监听已在跑就先停掉再按新设置起，所以改局域网开关也走这里；
    /// 隧道没在跑才起——改局域网开关不该把外网地址换掉。
    /// 回环入口起不来算失败（隧道只能指向它）；局域网入口起不来只记错，不拖累另一个。
    pub async fn start(&self, state: &Arc<AppState>, lan_enabled: bool) -> Result<(), String> {
        self.start_on(state, lan_enabled, http::LOOPBACK_PORT, http::LAN_PORT)
            .await
    }

    /// 同 [`Self::start`]，但首选端口由调用方给。测试传 `0`（系统随便挑），
    /// 免得几个用例同时抢 7824 / 7825 那一小段顺延窗口。
    pub(crate) async fn start_on(
        &self,
        state: &Arc<AppState>,
        lan_enabled: bool,
        loopback_port: u16,
        lan_port: u16,
    ) -> Result<(), String> {
        let mut inner = self.inner.lock().await;
        let stopped = self.stop_listeners_locked(&mut inner);
        // abort 不是同步的：立刻重绑可能还撑着旧端口，会顺延到下一个端口。
        // 先等旧监听真正退出（它们已被 abort，很快返回），端口才稳定，外网隧道也不会无谓重建。
        for task in stopped {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), task).await;
        }
        inner.last_error = None;

        let loopback = match http::listen(state.clone(), Entry::Loopback, loopback_port).await {
            Ok(listener) => listener,
            Err(e) => {
                // 回环入口起不来，隧道就没有可指的地方：连同它一起停掉，别留一个只会转发失败的地址。
                self.stop_tunnel_locked(&mut inner);
                super::keepawake::release();
                inner.last_error = Some(format!("手机入口没有启动：{e}"));
                return Err(e);
            }
        };
        let loopback_port = loopback.port;
        inner.loopback_port = Some(loopback_port);
        inner.listeners.push(loopback);

        // 隧道在跑但指向旧端口：外网会显示「就绪」却一个请求都转不进来。只有这种情况才换外网地址，
        // 端口没变（如只改局域网开关）仍保留原隧道。
        if inner.tunnel.is_some() && inner.tunnel_port != Some(loopback_port) {
            log::info!("[mobile] 回环端口变为 {loopback_port}，重建外网隧道");
            self.stop_tunnel_locked(&mut inner);
        }
        if inner.tunnel.is_none() {
            inner.tunnel_port = Some(loopback_port);
            inner.tunnel = Some(self.spawn_tunnel(state, loopback_port));
        }

        if lan_enabled {
            // 局域网入口是**加速路径**，不是必需品：它起不来只记错，外网入口照常可用。
            // 反过来，它一旦起来就是走 TLS 的那条（明文监听会被守卫整条挡掉）。
            match http::listen_tls(state.clone(), Entry::Lan, lan_port).await {
                Ok(listener) => {
                    inner.lan_port = Some(listener.port);
                    inner.listeners.push(listener);
                }
                Err(e) => inner.last_error = Some(format!("局域网直连没有启动：{e}")),
            }
        }
        self.demand.set_enabled(!inner.listeners.is_empty());
        // 手机连接开着期间别让系统把进程挂起/降频（mac 的 App Nap 会让隧道保活断掉、
        // 重建后换域名）。幂等：改局域网开关重起监听不会重复申请。
        super::keepawake::acquire();
        Ok(())
    }

    fn spawn_tunnel(&self, state: &Arc<AppState>, local_port: u16) -> tunnel::TunnelTask {
        let backup = Arc::clone(&self.engine);
        let reach = Arc::clone(&self.reach);
        let public = Arc::clone(&self.tunnel);
        let Some(hub) = self.hub.clone() else {
            return tunnel::spawn(state.clone(), backup, reach, local_port, public);
        };
        let cells = failover::Cells::default();
        *self.failover.lock().unwrap_or_else(|err| err.into_inner()) = Some(cells.clone());
        let engines = failover::Engines {
            relay: Arc::new(RelayEngine::new(hub, state.data_dir.clone())),
            backup,
        };
        failover::spawn(state.clone(), engines, reach, local_port, public, cells)
    }

    /// 全停：监听、隧道、手里的码与票、谁在线的记录。
    pub async fn stop(&self) {
        let mut inner = self.inner.lock().await;
        self.stop_locked(&mut inner);
    }

    /// 只停监听。隧道留着：改局域网开关不该把外网地址换掉。
    fn stop_listeners_locked(
        &self,
        inner: &mut Inner,
    ) -> Vec<tauri::async_runtime::JoinHandle<()>> {
        self.demand.set_enabled(false);
        let mut stopped = Vec::new();
        for listener in inner.listeners.drain(..) {
            listener.task.abort();
            stopped.push(listener.task);
        }
        inner.lan_port = None;
        inner.loopback_port = None;
        // 监听一重起，端口可能变了：编码着旧地址的二维码不能再扫。
        self.pairing.clear();
        stopped
    }

    /// 停隧道并立刻撤下它的地址。监督任务收到信号后自己退出，这里不等它。
    /// 保活不随隧道停：改局域网开关只重起监听、隧道仍跑着，保活要一直持到入口全停。
    fn stop_tunnel_locked(&self, inner: &mut Inner) {
        inner.tunnel_port = None;
        if let Some(task) = inner.tunnel.take() {
            task.stop();
        }
        *self.failover.lock().unwrap_or_else(|err| err.into_inner()) = None;
        self.tunnel.reset();
    }

    fn stop_locked(&self, inner: &mut Inner) {
        super::keepawake::release();
        drop(self.stop_listeners_locked(inner));
        self.stop_tunnel_locked(inner);
        self.handoffs.clear();
        self.approvals.cancel_pending();
        self.inputs.cancel_pending();
        self.inserts.cancel_pending();
        self.session_actions.cancel_pending();
        self.keys.cancel_pending();
        self.mice.cancel_pending();
        self.lock_seen().clear();
        self.sessions.clear();
        self.frames.clear();
        self.history.clear();
    }

    /// 退出路径用：拿不到锁（正好有人在起停）就跳过——进程马上结束，监听随之消失。
    pub fn stop_best_effort(&self) {
        if let Ok(mut inner) = self.inner.try_lock() {
            self.stop_locked(&mut inner);
        }
    }

    /// 监听任务异常退出时自己上报：把它从「在跑」的名单里摘掉，快照才不会谎报入口还在。
    pub async fn note_listener_stopped(&self, port: u16, message: String) {
        let mut inner = self.inner.lock().await;
        inner.listeners.retain(|listener| listener.port != port);
        if inner.lan_port == Some(port) {
            inner.lan_port = None;
        }
        if inner.loopback_port == Some(port) {
            // 隧道指向的就是它。入口没了，外网地址只会转发失败——当场撤下，不等下一轮巡检。
            inner.loopback_port = None;
            self.stop_tunnel_locked(&mut inner);
        }
        if inner.listeners.is_empty() {
            super::keepawake::release();
        }
        inner.last_error = Some(message);
        self.demand.set_enabled(!inner.listeners.is_empty());
        super::notify_changed();
    }

    /// 查一遍局域网端口的防火墙状态。PowerShell 冷启动约 1 秒，放阻塞线程。
    pub async fn refresh_firewall(&self, state: &Arc<AppState>) {
        let port = self.inner.lock().await.lan_port;
        let Some(port) = port else { return };
        let next = firewall_state(state, port).await;
        self.inner.lock().await.lan_firewall = next;
        super::notify_changed();
    }

    pub async fn snapshot(&self, state: &Arc<AppState>) -> MobileStatus {
        let (enabled, lan_enabled, default_permission) = {
            let config = state.config.read().await;
            (
                config.mobile_enabled,
                config.mobile_lan_enabled,
                config.mobile_default_permission.clone(),
            )
        };
        let lan_ips = state.cached_lan_ips();
        let (lan, running, last_error) = {
            let inner = self.inner.lock().await;
            (
                inner.lan_port.map(|port| LanStatus {
                    port,
                    urls: lan_urls(&lan_ips, port),
                    firewall: inner.lan_firewall,
                }),
                !inner.listeners.is_empty(),
                inner.last_error.clone(),
            )
        };
        let live = self.live_ids(Instant::now());
        let mut devices = {
            let conn = state.db.lock().await;
            store::list_devices(&conn, store::now_ms(), self.public_address()).unwrap_or_default()
        };
        for device in &mut devices {
            device.connected = live.contains(&device.id);
        }
        MobileStatus {
            enabled,
            running,
            lan,
            tunnel: self.tunnel.get(),
            relay: self.failover_cells().and_then(|cells| cells.relay.get()),
            qr: self.pairing.current(unix_ms()),
            devices,
            default_permission,
            lan_enabled,
            last_error,
        }
    }

    /// 给桌面端一张二维码。没开入口、或找不到一个手机够得着的地址时报错，
    /// 由界面原样显示——不编一个连不上的地址出来。
    ///
    /// 外网入口可用时二维码指向它，手机在哪个网络下都扫得开；否则退回局域网地址。
    /// `wanted`：界面选定的入口地址（多网卡时手机未必连得上排第一的那个），
    /// `None` 用排第一的。手里的码够新、且编码的就是这个地址时才复用。
    pub async fn issue_code(
        &self,
        state: &Arc<AppState>,
        force: bool,
        wanted: Option<&str>,
    ) -> Result<QrInfo, String> {
        let now = unix_ms();
        let inner = self.inner.lock().await;
        if inner.listeners.is_empty() {
            return Err("手机连接没有开启".into());
        }
        if let Some(host) = self.ready_host() {
            let base = format!("https://{host}");
            if !force {
                if let Some(current) = self.pairing.current(now) {
                    if current.kind == QrKind::Tunnel
                        && current.url.starts_with(&base)
                        && current.expires_at_ms.saturating_sub(now) > QR_REFRESH_MARGIN_MS
                    {
                        return Ok(current);
                    }
                }
            }
            return Ok(self.pairing.issue(&base, QrKind::Tunnel, now));
        }
        let _ = (state, wanted);
        Err(self.no_entrance_message())
    }

    /// 用户点「重试」：立刻重新申请外网地址，不等退避。
    pub fn retry_tunnel(&self) -> Result<(), String> {
        self.tunnel.retry_now()
    }

    /// 外网入口此刻为什么顶不上出二维码。
    fn no_entrance_message(&self) -> String {
        match self.tunnel.get().map(|status| status.state) {
            Some(TunnelState::Connecting) => "外网入口正在建立，请稍候再试".to_string(),
            Some(TunnelState::Verifying) => {
                "外网入口地址还在生效，正在确认能不能访问，请稍候再试".to_string()
            }
            Some(TunnelState::Retry) => {
                "HTTPS 外网入口暂时连不上；已配对的手机可以先切到局域网直连".to_string()
            }
            _ => "没有可用的 HTTPS 外网入口；已配对的手机可以先切到局域网直连".to_string(),
        }
    }
}

/// 二维码里编码哪个地址。`wanted` 只在它是本机自己列出来的地址之一时才算数：
/// 进二维码的地址必须是真的监听着这个端口的，不能是任意一个传进来的字符串。
#[cfg(test)]
fn pick_base(urls: Vec<String>, wanted: Option<&str>) -> Result<String, String> {
    match wanted {
        Some(wanted) if urls.iter().any(|url| url == wanted) => Ok(wanted.to_string()),
        _ => urls
            .into_iter()
            .next()
            .ok_or_else(|| "没有找到本机的局域网地址，请检查网络后重试".to_string()),
    }
}

pub(super) fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 手机能用的直连地址。多网卡时虚拟网卡（VirtualBox / Docker / Hyper-V）的地址
/// 手机永远连不上，只列真实网卡，并沿用连接页挑地址的同一套规则排第一。
///
/// 一律 **https**：局域网入口是 TLS 的，给 `http://` 的地址手机打开就是「连接被重置」。
pub(super) fn lan_urls(ips: &[String], port: u16) -> Vec<String> {
    let mut ordered: Vec<String> = crate::state::pick_lan_ip(ips).into_iter().collect();
    let rest: Vec<String> = ips
        .iter()
        .filter(|ip| !crate::state::is_virtual_adapter_ip(ip) && !ordered.contains(ip))
        .cloned()
        .collect();
    ordered.extend(rest);
    ordered
        .into_iter()
        .map(|ip| format!("https://{ip}:{port}"))
        .collect()
}

async fn firewall_state(state: &Arc<AppState>, port: u16) -> FirewallState {
    if !*state
        .firewall_available
        .lock()
        .unwrap_or_else(|err| err.into_inner())
    {
        // netsh / PowerShell 不可用：不 spawn 必败的进程，状态如实说「不知道」。
        return FirewallState::Unknown;
    }
    #[cfg(windows)]
    {
        let diag =
            tauri::async_runtime::spawn_blocking(move || crate::firewall::query_full(port)).await;
        match diag {
            Ok(d) => match (d.enabled, d.port_open) {
                (Some(false), _) => FirewallState::Off,
                (_, Some(true)) => FirewallState::Allowed,
                (_, Some(false)) => FirewallState::Blocked,
                (_, None) => FirewallState::Unknown,
            },
            Err(_) => FirewallState::Unknown,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (state, port);
        FirewallState::Unsupported
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mouse_pending_requests_are_cancelled_when_runtime_stops() {
        let runtime = MobileRuntime::new();
        let (id, rx) = runtime
            .mice()
            .enqueue(
                "mouse:dev:op-0123456789abcdef".into(),
                super::super::execution::Execution {
                    session_id: "t1".into(),
                    ssh_session_id: "ssh-t1".into(),
                    token_hash: "hash".into(),
                    data: "{}".into(),
                    approval_id: None,
                    serial: false,
                },
            )
            .unwrap();
        runtime.stop().await;
        assert!(matches!(
            rx.await.unwrap(),
            super::super::approval::Outcome::Refused(_)
        ));
        assert!(!runtime
            .mice()
            .execute(&id, |_| panic!("cancelled click must not write")));
    }

    #[test]
    fn lan_urls_follow_the_connection_page_pick_and_skip_virtual_ones() {
        let ips: Vec<String> = ["192.168.56.1", "192.168.31.20", "10.0.7.191", "172.17.0.1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            lan_urls(&ips, 7825),
            vec!["https://192.168.31.20:7825", "https://10.0.7.191:7825"],
            "排第一的是网卡列表里第一个真实地址（与连接页同一条规则）；\
             VirtualBox host-only 与 Docker 网段不列；局域网入口是 TLS 的，只能给 https"
        );
        assert!(lan_urls(&[], 7825).is_empty());
    }

    #[test]
    fn firewall_state_is_camel_case_on_the_wire() {
        let json = serde_json::to_string(&FirewallState::Allowed).unwrap();
        assert_eq!(json, "\"allowed\"");
        assert_eq!(
            serde_json::to_string(&FirewallState::Unsupported).unwrap(),
            "\"unsupported\""
        );
    }

    #[tokio::test]
    async fn presence_lives_in_memory_and_fades_within_half_a_minute() {
        let runtime = MobileRuntime::new();
        let start = Instant::now();
        assert!(runtime.live_ids(start).is_empty());

        runtime.note_seen("phone-a", start);
        runtime.note_seen("phone-b", start);
        assert_eq!(runtime.live_ids(start + Duration::from_secs(29)).len(), 2);

        // 只有 a 还在轮询：b 锁屏后不再来，半分钟一到就不该再算「已连接」。
        runtime.note_seen("phone-a", start + Duration::from_secs(20));
        let later = runtime.live_ids(start + Duration::from_secs(40));
        assert!(later.contains("phone-a"));
        assert!(!later.contains("phone-b"));

        runtime.stop().await;
        assert!(
            runtime.live_ids(start + Duration::from_secs(41)).is_empty(),
            "停止入口后不再显示任何设备在线"
        );
    }

    #[test]
    fn qr_address_is_picked_only_from_our_own_list() {
        let urls = || {
            vec![
                "http://192.168.31.20:7825".to_string(),
                "http://10.0.7.191:7825".to_string(),
            ]
        };
        assert_eq!(
            pick_base(urls(), None).unwrap(),
            "http://192.168.31.20:7825",
            "没指定就用排第一的"
        );
        assert_eq!(
            pick_base(urls(), Some("http://10.0.7.191:7825")).unwrap(),
            "http://10.0.7.191:7825"
        );
        // 不在列表里的地址（别的端口、别人的机器）一律当作没指定：绝不能进二维码。
        assert_eq!(
            pick_base(urls(), Some("http://10.0.7.191:9999")).unwrap(),
            "http://192.168.31.20:7825"
        );
        assert!(pick_base(Vec::new(), None)
            .unwrap_err()
            .contains("局域网地址"));
    }

    // ── 外网入口（假引擎，不出网）────────────────────────────────

    async fn wait_tunnel(runtime: &MobileRuntime, met: impl Fn(Option<&TunnelStatus>) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if met(runtime.tunnel.get().as_ref()) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "等不到预期的外网入口状态，现在是 {:?}",
                runtime.tunnel.get()
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn qr_only_ever_encodes_the_public_hostname() {
        use super::super::engine::test_support::Scripted;
        use super::super::pair::QrKind;
        use super::super::testing::state;

        let state = state("qr");
        // 固定一份局域网地址：二维码只做字符串拼装，不该依赖测试机有没有网卡。
        *state.lan_ips.lock().unwrap() = vec!["192.0.2.10".to_string()];
        let runtime = MobileRuntime::with_engine(Scripted::new(vec![
            Scripted::up("abc-123.trycloudflare.com"),
            Scripted::down("被限流"),
            Scripted::down("被限流"),
        ]));

        // 隧道可用：二维码是外网地址，局域网那边选了哪个地址与它无关。
        runtime.start_on(&state, true, 0, 0).await.unwrap();
        wait_tunnel(&runtime, |s| {
            s.is_some_and(|s| s.state == TunnelState::Ready)
        })
        .await;
        assert_eq!(
            runtime.tunnel_host().as_deref(),
            Some("abc-123.trycloudflare.com")
        );
        assert!(matches!(
            runtime.public_address(),
            PublicAddress::Temporary(_)
        ));
        let qr = runtime.issue_code(&state, false, None).await.unwrap();
        assert_eq!(qr.kind, QrKind::Tunnel);
        assert!(
            qr.url
                .starts_with("https://abc-123.trycloudflare.com/pair/#code="),
            "{}",
            qr.url
        );
        // 手里的码编码的就是这个外网地址：再要一次还是同一张。
        assert_eq!(
            runtime.issue_code(&state, false, None).await.unwrap().url,
            qr.url
        );

        // 隧道起不来，即使局域网开关还开着：二维码也不编码明文地址。新设备必须先经
        // 外网入口配一次对，拿到令牌之后才谈得上「切到直连」（现在直连自己也是 TLS）。
        runtime.stop().await;
        assert_eq!(
            runtime.tunnel_host(),
            None,
            "停了就不能再有人拿着旧地址去连"
        );
        runtime.start_on(&state, true, 0, 0).await.unwrap();
        wait_tunnel(&runtime, |s| {
            s.is_some_and(|s| s.state == TunnelState::Retry)
        })
        .await;
        assert_eq!(
            runtime.tunnel_host(),
            None,
            "等着重试的隧道不算可用：它可能永远起不来"
        );
        let snapshot = runtime.snapshot(&state).await;
        // 局域网入口现在是 TLS 的：开关为真就真的监听。但二维码仍只编码外网地址——
        // 新设备必须先经外网入口配一次对，拿到令牌之后才谈得上「切到直连」。
        assert!(snapshot.lan.is_some(), "开关为真就该起 TLS 局域网入口");
        let err = runtime.issue_code(&state, false, None).await.unwrap_err();
        assert!(err.contains("外网入口暂时连不上"), "{err}");

        let snapshot = runtime.snapshot(&state).await;
        let tunnel = snapshot.tunnel.expect("监督在跑，状态就该报出来");
        assert_eq!(tunnel.last_error.as_deref(), Some("被限流"));
        assert!(tunnel.retry_at_ms.is_some(), "界面要拿它显示「多久后重试」");

        runtime.stop().await;
        assert!(
            runtime.snapshot(&state).await.tunnel.is_none(),
            "全停之后不再报外网入口"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_host_still_being_verified_is_never_put_on_a_qr_code() {
        use super::super::engine::test_support::Scripted;
        use super::super::reach::test_support::Scripted as Reach;
        use super::super::testing::state as fresh_state;

        // 校验一轮挂着不回来：域名已分配，但还没确认它能不能访问。
        let state = fresh_state("verifying");
        *state.lan_ips.lock().unwrap() = vec!["192.0.2.10".to_string()];
        let runtime = MobileRuntime::with_engine_and_reach(
            Scripted::new(vec![Scripted::up("pending-001.trycloudflare.com")]),
            Reach::new(vec![Reach::pending()]),
        );
        runtime.start_on(&state, false, 0, 0).await.unwrap();
        wait_tunnel(&runtime, |s| {
            s.is_some_and(|s| s.state == TunnelState::Verifying)
        })
        .await;

        // 校验中的域名守卫必须认（校验请求经它打回本机入口），但绝不能拿去出二维码。
        assert_eq!(
            runtime.tunnel_host().as_deref(),
            Some("pending-001.trycloudflare.com"),
            "校验中的域名也要放行守卫，否则校验自己会被挡掉"
        );
        assert_eq!(runtime.public_address(), PublicAddress::None);
        let err = runtime.issue_code(&state, false, None).await.unwrap_err();
        assert!(err.contains("还在生效"), "{err}");
        runtime.stop().await;

        // 换成会立刻通过的校验：确认之后才出码。
        let state2 = fresh_state("verified");
        *state2.lan_ips.lock().unwrap() = vec!["192.0.2.10".to_string()];
        let runtime = MobileRuntime::with_engine_and_reach(
            Scripted::new(vec![Scripted::up("ready-001.trycloudflare.com")]),
            Reach::new(vec![Reach::ok()]),
        );
        runtime.start_on(&state2, false, 0, 0).await.unwrap();
        wait_tunnel(&runtime, |s| {
            s.is_some_and(|s| s.state == TunnelState::Ready)
        })
        .await;
        let qr = runtime.issue_code(&state2, false, None).await.unwrap();
        assert!(
            qr.url
                .starts_with("https://ready-001.trycloudflare.com/pair/#code="),
            "{}",
            qr.url
        );
        runtime.stop().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn toggling_lan_starts_a_tls_listener_and_keeps_the_tunnel() {
        use super::super::engine::test_support::Scripted;
        use super::super::testing::state;

        let state = state("toggle");
        let engine = Scripted::new(vec![Scripted::up("abc-123.trycloudflare.com")]);
        let runtime = MobileRuntime::with_engine(engine.clone());
        runtime.start_on(&state, true, 0, 0).await.unwrap();
        wait_tunnel(&runtime, |s| {
            s.is_some_and(|s| s.state == TunnelState::Ready)
        })
        .await;
        assert!(
            runtime.snapshot(&state).await.lan.is_some(),
            "开关为真 → 起局域网 TLS 入口"
        );
        let before = runtime.issue_code(&state, false, None).await.unwrap();

        // 关掉「允许同一网络直连」：走的是同一个 start。
        // 端口传 0 时系统每次挑不同的端口，那会（按设计）触发隧道重建；这里要模拟「端口没变」，就把刚才的回环端口原样传回去。
        let same_port = runtime.inner.lock().await.loopback_port.expect("回环已启");
        runtime.start_on(&state, false, same_port, 0).await.unwrap();
        assert_eq!(engine.starts(), 1, "改局域网开关不另起隧道");
        assert_eq!(
            runtime.tunnel_host().as_deref(),
            Some("abc-123.trycloudflare.com"),
            "外网地址不变——否则每拨一次开关，所有手机都得重扫"
        );
        assert!(runtime.snapshot(&state).await.lan.is_none());
        let after = runtime.issue_code(&state, false, None).await.unwrap();
        assert_eq!(
            before.url.split("#code=").next(),
            after.url.split("#code=").next(),
            "监听重起会清掉旧码，但新码编码的还是同一个外网地址"
        );
        runtime.stop().await;
    }
}
