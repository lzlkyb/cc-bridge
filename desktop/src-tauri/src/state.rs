use std::collections::HashMap;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use rusqlite::Connection;
#[cfg(feature = "notifications")]
use tauri::Emitter;
use tokio::sync::{Mutex, RwLock};

use crate::config::BridgeConfig;
use crate::network;
use crate::ssh_helper::{HelperSession as SshHelperSession, HELPER_IDLE_TTL};

/// 会话级 cwd 持久化（默认关，见 `BridgeConfig::session_cwd_enabled`）。
///
/// 用显式 `session_id` handle 串起跨 `run_command` 调用的工作目录，消除「每次必传 cwd」
/// 的摩擦。安全约束不削弱：每次使用前仍经 `security::path::resolve_safe_path` 重校验白名单
/// —— 绝不因「已存」而跳过校验（规则 7 红线）。
pub struct CwdSession {
    pub cwd: PathBuf,
    /// 会话级持久化的环境变量（key=value），跨 run_command 调用保留——
    /// 解决「source venv / export PATH 每调用丢失」的痛点。注入子进程时仅作用于 env、
    /// 与路径白名单无关，cwd 仍每次重校验（规则 7 不削弱）。
    pub env_overrides: HashMap<String, String>,
    pub last_active: Instant,
}

/// 一条 SSH 终端会话（面板内交互终端，首版密码登录）。
///
/// 由 `ssh_connect` 创建：用 `portable_pty` 开 PTY 跑系统 `ssh`，reader 由独立线程
/// 持续推本会话专属的 `ssh_output_<hex>` 事件给前端，writer 接收前端键入，child 为 ssh 进程。
/// `master` 仅用于 `set_size`（窗口缩放）；writer 自身即 PTY stdin 通道。
pub struct SshSession {
    pub label: String,
    pub output: Arc<crate::ssh_output::OutputFlow>,
    pub startup_ready: Arc<AtomicBool>,
    /// PTY master：持有它才能 `set_size`（缩放），drop 时关闭 PTY 设备。
    /// 用 StdMutex 包一层：portable_pty 的 `MasterPty` 只 `Send` 不 `Sync`，
    /// 而 `DashMap<V>` 要求 `V: Sync`；`StdMutex<T>: Sync where T: Send`，
    /// 包上后 `SshSession` 即满足 `Sync`。`set_size` 自身是 `&self`，锁内短时持有即可。
    pub master: StdMutex<Option<Box<dyn portable_pty::MasterPty + Send>>>,
    /// ssh 子进程（Windows 上内部为 ConPTY 宿主进程）。kill 即断开。
    pub child: Box<dyn portable_pty::Child + Send + Sync>,
    /// PTY stdin 写入端（前端键入 → 这里）。用 StdMutex 包裹：reader 线程（密码自动填充）
    /// 与 `ssh_input` 命令都要写它，且不能长期持有 DashMap Ref（避免与 remove 互锁）。
    pub writer: Arc<StdMutex<Box<dyn std::io::Write + Send>>>,
    /// 当前终端尺寸 (rows, cols)，供重连/缩放校验。
    pub dimensions: (u16, u16),
    pub started: Instant,
    pub exited: Option<Instant>,
    /// 只共享已翻译的启动错误，避免输出堵塞时丢掉具体原因。
    pub startup_error: Arc<std::sync::OnceLock<&'static str>>,
}

/// In-memory authentication snapshot, retained only for the lifetime of a forwarding process.
pub(crate) struct SshTunnelRestart {
    pub connection: crate::config::SshConnection,
    pub jump: Option<crate::config::SshConnection>,
    /// 一次性凭据：停机（`halt_ssh_tunnel`）即 `take` 清零，不在内存里过夜。
    /// 包 Mutex 是因为 `Arc<SshTunnelRestart>` 被监管线程和停止路径共享，停止时要不靠 &mut 清掉。
    pub password: StdMutex<Option<String>>,
    pub passphrase: StdMutex<Option<String>>,
}

/// 一条连接的端口转发（常驻 SSH 进程 + 断线重连的监管线程）。
/// 由 `ssh_tunnel_start` 创建，进程管理见 `commands::ssh_tunnel_cmds`。
pub struct SshTunnel {
    pub stop: Arc<AtomicBool>,
    pub status: Arc<StdMutex<crate::ssh_tunnel::TunnelStatus>>,
    /// 当前这一轮 ssh 进程的 killer（重连间隔里为 None）。有它才能在应用退出时
    /// 同步杀掉进程，而不是等监管线程下一次轮询。
    pub killer: Arc<StdMutex<Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>>>,
    pub thread: StdMutex<Option<std::thread::JoinHandle<()>>>,
    /// A takeover can rebuild extra rules using their original credentials; never persisted or serialized.
    pub(crate) restart: Option<Arc<SshTunnelRestart>>,
    /// 托管隧道的远端监听身份（恢复凭据）。只有正常停止时才用它清凭据，
    /// 见 [`SshTunnel::release_receipt`]。
    pub(crate) guard: Option<Arc<crate::ssh_tunnel_guard::ManagedGuard>>,
}

impl SshTunnel {
    pub fn halt(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(k) = self
            .killer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_mut()
        {
            let _ = k.kill();
        }
    }

    /// 停机即清零内存里的一次性凭据。
    ///
    /// 断线重连要用它们，所以进程活着时必须留；但停机（用户停止 / 改登录信息 /
    /// 删除连接 / 总开关断路 / 被新启动顶替）之后没有再连的道理，趁 `halt` 移出
    /// map 的时机 `take` 掉，明文不过夜。
    pub fn clear_secrets(&self) {
        if let Some(restart) = &self.restart {
            *restart.password.lock().unwrap_or_else(|p| p.into_inner()) = None;
            *restart.passphrase.lock().unwrap_or_else(|p| p.into_inner()) = None;
        }
    }

    /// 正常停止后清掉恢复凭据（用户断开 / 应用退出 / SSH 总开关关闭）。
    ///
    /// 远端 guard 在会话 EOF 后会自行释放监听，没有残留进程可回收，凭据留着只会让
    /// 下次启动白跑一次 reclaim SSH（实测单次认证十几秒）。崩溃、断电这类异常退出
    /// 不会走到这里，凭据保留，下次启动照旧按它回收。
    ///
    /// `forget` 只在盘上凭据仍是**本实例写入的那份**时才删除：另一个实例接管过端口
    /// 之后写的是它自己的凭据，这里删不掉，也就不会破坏它的回收。
    pub fn release_receipt(&self) {
        let Some(guard) = &self.guard else {
            return;
        };
        let Some(receipt) = guard.previous() else {
            return;
        };
        if let Err(error) = guard.forget(&receipt) {
            log::warn!("清理隧道恢复凭据失败：{error}");
        }
    }
}

pub struct RunningCommand {
    pub pid: u32,
    pub command: String,
    pub cwd: String,
    /// 人类可读描述（来自 run_command 的 description 参数），仅作审计/区分记录，不参与执行。
    pub description: Option<String>,
    // 进程树句柄（process-wrap 的 wrapped child，Windows 上内部为 JobObject）。
    // 后台任务的 wait 线程与 stop_command 共享同一份：wait 线程持有它调 wait() 更新
    // exit_code；stop_command 持有它调 start_kill() 触发 TerminateJobObject 杀整树。
    // 与前版手写 win32job Job（KillOnJobClose）不同，process-wrap 的 std JobObject 默认
    // 不 kill-on-close，drop 不会杀进程，必须显式 start_kill()（见 stop_command.rs）。
    //
    // `None` = 前台命令结束后为「输出被截断」而登记的只读快照条目：进程早没了，
    // 只剩缓冲供 `get_command_output` 翻页取回（方案 §3.3 定稿 ⑤）。
    pub child: Option<Arc<StdMutex<Box<dyn process_wrap::std::ChildWrapper>>>>,
    /// 一路输出的保存缓冲：头 1/8 固定 + 尾 7/8 滚动（见 `mcp::tools::output_clip::Capture`）。
    /// 不再是裸 `Vec<u8>`：后者「攒满就丢后面」会把**结尾**丢掉，而错误恰恰在结尾；
    /// 截断与否看 `Capture::dropped_bytes()`，不必再单独维护 AtomicBool。
    pub stdout: Arc<Mutex<crate::mcp::tools::output_clip::Capture>>,
    pub stderr: Arc<Mutex<crate::mcp::tools::output_clip::Capture>>,
    pub exit_code: Arc<Mutex<Option<i32>>>,
    /// 是否已被主动终止（`stop_command` / 面板「终止」置 true）。
    ///
    /// 🔴 终止**不再摘除注册表条目**：条目保留到清理宽容期，让调用方仍能凭 handle 取回
    /// 被杀进程的最后一段输出。对齐 mcp-shell / run-command-mcp / host-shell-mcp 的做法
    /// ——kill 只改状态，清理是独立动作。原来的「杀完即 remove」把已读进缓冲区的输出
    /// 一起变成不可达，模型永远看不到「为什么被杀之前它停在哪」。
    pub stop_requested: Arc<AtomicBool>,
    /// stop 请求时刻。给清理任务兜底用：kill 可能没生效（顽固进程），这类条目
    /// `exit_code` 永远是 `None`，只按「已结束」清理会让它永久占位。
    pub stop_requested_at: Arc<Mutex<Option<Instant>>>,
    /// 两路读线程是否已读到 EOF（管道关闭）。
    ///
    /// 🔴 **`exit_code` 只说明进程退出了，不等于 stdio 已关闭**（exit ≠ close）：管道里
    /// 可能还有残余数据没被读走。要判断「输出是否完整」必须再看这两个位，否则会把
    /// 半截输出当成最终结果。
    pub stdout_done: Arc<AtomicBool>,
    pub stderr_done: Arc<AtomicBool>,
    pub started_at: Instant,
    /// 进程结束那一刻定格的“已运行秒数”（由 wait 线程与 exit_code 同时写入）。
    /// 修复：之前面板的“已运行”一直用 started_at.elapsed() 实时计算，即使进程早已结束
    /// （v1 不自动回收注册表条目，要等 stop_command 显式移除），还会随面板轮询一直增长下去。
    pub finished_elapsed_secs: Arc<Mutex<Option<u64>>>,
    /// 命令结束后的结果是否已被取走过（wait_command / get_command_output 拿到了结束状态）。
    ///
    /// 没读过的结果保留更久（见 [`UNREAD_RESULT_RETENTION`]）：调用方常常隔一会儿才来取，
    /// 按 2 分钟清掉就只剩「未知的 handle」，只能整条重跑。
    pub result_read: Arc<AtomicBool>,
}

/// 已结束但结果还没被取走的后台命令，至少保留多久。
pub const UNREAD_RESULT_RETENTION: Duration = Duration::from_secs(30 * 60);

pub struct RuntimeStats {
    pub total_requests: u64,
    pub total_errors: u64,
    pub start_time: Instant,
}

/// 防火墙状态缓存（规则级，仅 Windows 真实查询）。
/// 由后台定时任务（每 5 分钟）与按需（open_firewall_port 成功后 / 前端「重新检查」）刷新，
/// get_status 直接读缓存，避免在 5s 轮询里反复跑 netsh。
pub struct FirewallCache {
    /// 防火墙是否开启（任一配置文件启用即 true）。
    pub enabled: Option<bool>,
    /// 7823/TCP 入站是否被放行（已计入配置文件覆盖与阻止规则，不再只看「有没有规则」）。
    pub port_open: Option<bool>,
    /// 上次检查时刻；None 表示尚未检查过。
    pub checked_at: Option<Instant>,
    /// 结构化诊断结果（PowerShell 路径可用时才有）。前端「防火墙」卡片据此
    /// 说明「为什么不通」并给出对应修复动作，避免只给一个布尔值导致的「假绿」。
    pub diagnosis: Option<crate::firewall_diag::FirewallDiagnosis>,
}

impl Default for RuntimeStats {
    fn default() -> Self {
        Self {
            total_requests: 0,
            total_errors: 0,
            start_time: Instant::now(),
        }
    }
}

pub struct AppState {
    pub db: Mutex<Connection>,
    pub config: RwLock<BridgeConfig>,
    pub path_locks: DashMap<PathBuf, Arc<Mutex<()>>>,
    pub rate_limiter: DashMap<String, Vec<Instant>>,
    pub stats: RwLock<RuntimeStats>,
    pub data_dir: PathBuf,
    pub mcp_server_handle: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    // MCP 服务是否在运行（供 UI 显示启停状态）。用户可手动停止/启动。
    pub mcp_running: AtomicBool,
    /// 主窗口对用户不可见（收进托盘 / 最小化）。由 `main.rs` 的 `set_main_window_hidden`
    /// 唯一写入；高频的界面推送（隧道流量）据此在隐藏时跳过。
    pub ui_hidden: AtomicBool,
    /// 强制更新期间为 true：托盘菜单只保留「打开面板 / 退出」。
    ///
    /// 前端在 `check_update_policy` 判为 mandatory 后置位。没有它的话，用户可以从托盘
    /// 复制接入命令、启停本机服务 —— 主窗口锁住了，能力却还在外面可用。
    pub force_update_active: AtomicBool,
    pub update_minimum: tokio::sync::watch::Sender<Option<String>>,
    pub service_operation: Mutex<()>,
    pub service_control: StdMutex<crate::commands::ServiceControl>,
    pub local_access_probe: StdMutex<Option<(String, u16, bool)>>,
    pub tray_access_key: StdMutex<String>,
    /// A tray navigation survives destroying/recreating the main webview.
    pub pending_connection_navigation: AtomicBool,
    pub storage: crate::storage_maintenance::StorageRuntime,
    // 后台命令注册表（run_command background=true 时登记）。v1 没有独立的定时回收任务，
    // 已结束的 handle 会一直占位直到 stop_command 显式移除或达到并发上限被拒绝新建。
    pub running_commands: DashMap<String, RunningCommand>,
    // 会话级 cwd 持久化存储（默认关）。key=opaque session_id，value=已校验的 cwd + 最后活跃时间。
    // 与 path_locks 同源使用 DashMap；空闲回收见 `gc_cwd_sessions`。
    pub cwd_sessions: DashMap<String, CwdSession>,
    /// SSH 终端会话连接池。key=session_id（uuid），value=PTY master/child/writer。
    /// 仅在有终端时唤醒统一的进程检查任务。
    pub ssh_sessions: DashMap<String, SshSession>,
    pub ssh_session_added: tokio::sync::Notify,
    /// 端口转发。key=connection_id（一条连接一个转发进程），与终端会话互不影响。
    pub ssh_tunnels: DashMap<String, SshTunnel>,
    // An explicit stop must survive the gap between a takeover and its rollback.
    pub(crate) ssh_tunnel_stops: DashMap<String, u64>,
    /// Claims and process replacement must be atomic across manual and managed starts.
    pub ssh_tunnel_start_lock: Mutex<()>,
    /// Relay start/stop must not wait for unrelated Connect setup on a remote host.
    pub relay_tunnel_lock: Mutex<()>,
    pub stable_operations: DashMap<String, Arc<crate::stable_connect::StableOperation>>,
    /// SFTP 传输的**取消标志**。key=transfer_id（前端生成的 uuid），置位即请求取消。
    ///
    /// 🔴 这里只放一个 `AtomicBool` 而不是 `Child`：`spawn_capture` 的 monitor 线程
    /// 本就独占 Child，让它轮询这个标志自己 kill 即可。把 Child 共享出去则要处理
    /// `Child::kill(&mut self)` 的可变借用，要多套一层锁，得不偿失。
    pub ssh_transfers: DashMap<String, Arc<AtomicBool>>,
    /// SFTP 操作复用的「helper 会话」。key=connection_id（不是 session_id）。
    ///
    /// 一个连接一条，因为列目录/建目录/删除面向的是「哪台主机」而不是「哪个终端标签」。
    /// 外层 `StdMutex` 把同一条会话上的命令串行化（一条 shell 同时只能跑一条命令）。
    /// 空闲回收见 `gc_ssh_helpers`。
    pub ssh_helpers: DashMap<String, Arc<StdMutex<SshHelperSession>>>,
    /// helper **起不来**的连接：记下失败时刻，短期内不再尝试。
    ///
    /// 为何需要这个负缓存：服务器禁 shell / 没有 /bin/sh 时 helper 永远建不起来，
    /// 而失败不记的话**每一次列目录都要先白费一次完整的 TCP+认证握手**，
    /// 然后才退回一次性路径——恰好把这个模块想省的握手反而翻了一倍。
    pub ssh_helper_blocked: DashMap<String, Instant>,
    /// D 方案：文件面板的 russh 长连接。key=connection_id，一条连接一个 SFTP 会话。
    ///
    /// 与 `ssh_helpers` **并存**：调用方先试 russh，任何失败自动回退 helper / scp。
    /// 所以这里是「快路径」，不是唯一路径——服务器禁 sftp 子系统或算法协商失败时，
    /// 文件面板仍然可用（慢，但不丢能力）。
    /// 空闲回收见 `gc_russh_sessions`。
    pub ssh_russh_sessions: DashMap<String, Arc<crate::commands::RusshFileSession>>,
    /// 每条连接一把「建连锁」：避免面板刷新与拖拽上传同时发现没有会话、
    /// 各自建一条连接（白付一次登录 + 多占一个服务器 session 名额 + 可能撞
    /// sshd 的 `MaxStartups`）。这正是旧 helper 路径上已知的 P1-1。
    pub ssh_russh_open_locks: DashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// russh 路径**建连失败**的连接：记下失败时刻，短期内不再尝试。
    ///
    /// 与 `ssh_helper_blocked` 同一个理由，但这里更要紧：调用方是
    /// 「先试 russh、失败回退旧路径」，没有负缓存的话**每一次操作都要先白付一次
    /// russh 失败成本**（最坏 40 秒）才回退——比完全不接 russh 还慢。
    pub ssh_russh_blocked: DashMap<String, Instant>,
    /// A3 修复：启动期错误（如端口被占用）。bind 失败时写入，成功时清除。
    /// 供前端 Header 展示「启动失败」红态，避免用户盲目尝试。
    pub startup_error: StdMutex<Option<String>>,

    /// 模型中转运行时（配置快照 + 监听句柄 + 日志 + 统计）。
    ///
    /// 放在 AppState 而不是页面里：监听要活过页面卸载，日志要活过切 tab。
    pub relay: Arc<crate::relay::RelayRuntime>,

    /// 外挂 MCP server 的连接池（通用桥）。懒启动，列工具不碰它。
    pub mcp_bridge: crate::mcp::bridge::McpBridge,

    /// CC 对话会话组（一轮一进程）。**唯一**持有进行中轮次与事件流水的地方。
    ///
    /// 放在 AppState 而不是前端：切 tab 会卸载组件，只有这里活得过卸载；
    /// 事件流水让「切页回来 / 断线重连」靠重放重建，不需要为两者各写一套逻辑。
    ///
    /// 2026-10-25 多实例化（3-1a）：从「唯一一条」换成「一组」，命令全部显式
    /// 带内部 session id 寻址。3-1a 期前端只持有其中一条，行为与单例期逐字节一致。
    pub cc: crate::cc_session::CcSessions,

    /// 防火墙状态缓存（规则级，仅 Windows 真实查询）。见 `FirewallCache`。
    pub firewall_cache: StdMutex<FirewallCache>,
    /// 系统 netsh 是否可用（启动探测一次）。false 时停止后台/手动防火墙查询，
    /// 状态恒为 unknown，避免 netsh 损坏时反复 spawn 失败进程并触发「应用程序错误」弹窗。
    pub firewall_available: StdMutex<bool>,

    /// 本机可达 IPv4 地址列表缓存（IP 检测优化）。
    /// 由 new() 启动时初始化一次 + ip_watch 事件（IP 变化时）刷新；get_status 每 5s
    /// 热路径直接读此缓存，避免每次轮询都重扫网卡（UdpSocket bind + GetAdaptersAddresses）。
    /// 与 firewall_cache 同款的短临界区 StdMutex，不跨 await。
    pub lan_ips: StdMutex<Vec<String>>,

    /// P1 远程访问：401 连续失败封禁注册表（内存态，重启清零）。
    /// 仅 0.0.0.0 绑定时生效；阈值/窗口经 update_policy 随配置热更新。
    pub ban: crate::security::ban::BanRegistry,

    /// 手机连接的运行时（入口监听、配对码、状态快照）。与 MCP / 中转的监听互不相干：
    /// 这个入口只挂手机要的东西，隧道也只指向它。
    pub mobile: Arc<crate::mobile::MobileRuntime>,

    /// 白名单根目录 canonicalize 缓存（白名单校验性能优化）。
    /// 由 new() 启动时初始化一次 + 配置变更（save_config/import_config）时刷新；
    /// 工具层白名单校验直接读此缓存，避免每个工具调用都对所有 root 各做一次 stat 级 canonicalize。
    /// 与 lan_ips 同款的短临界区 StdMutex，不跨 await。
    pub canonicalized_roots: StdMutex<Vec<PathBuf>>,

    /// SSE transport session 注册表。key = session UUID，value = broadcast sender。
    /// GET /mcp/sse 握手时注册，POST /mcp/messages 结果投递时查找，连接断开后自动过期。
    pub sse_registry: crate::mcp::sse::SseRegistry,

    /// 文件直传的一次性票据表（`prepare_upload` / `prepare_download` 签发，
    /// `PUT|GET /transfer/{ticket}` 消费）。纯内存，进程重启全部失效——票据本身
    /// 会随工具返回值进对话与审计日志，不落盘 + 短时效 + 一次性是它的全部防线。
    pub transfer_tickets: crate::mcp::transfer::TicketStore,

    /// 浏览器工具的浏览器连接与网站授权状态。第一次调用浏览器工具时才启动浏览器。
    pub browser: crate::mcp::browser::BrowserManager,

    /// Tauri AppHandle，供 MCP 工具调用 Tauri 插件（notification 等）。
    /// new() 时为 None，main.rs 在 setup 中注入。StdMutex 短临界区，不跨 await。
    /// 用 feature 门控：AppHandle 会引入 tao/webview2-com 的 GUI DLL 链，
    /// 导致 test 二进制启动时 0xc0000139（入口点未找到）。
    /// #[cfg(not(test))] 对集成测试无效（lib 作为依赖编译时不带 test cfg），
    /// 改用 feature gate + CI --no-default-features。
    #[cfg(feature = "notifications")]
    pub app_handle: StdMutex<Option<tauri::AppHandle>>,

    // ── 方案 A 运行卡实时指标（全做真·后端实时统计）──
    /// 最近请求到达时间戳，用于 rpm（60s 滑动窗口）。StdMutex 短临界区，不跨 await。
    pub recent_requests: StdMutex<VecDeque<Instant>>,
    /// 耗时累计（ms）与计数，用于平均耗时（无锁原子）。
    pub latency_sum_ms: AtomicU64,
    pub latency_count: AtomicU64,
    /// 最近耗时样本（ms）环形缓冲，固定容量用于 P95 计算。
    pub latency_samples: StdMutex<VecDeque<u64>>,
    /// 限流命中次数（429 因超出单窗口上限）。
    pub rate_limit_hits: AtomicU64,
    /// 鉴权拒绝次数（401 因 token 校验失败 = 拒绝未授权访问）。
    pub auth_denies: AtomicU64,
    /// 审计落盘条数（仅 audit_enabled 且写成功时累计）。
    pub audit_count: AtomicU64,
    /// 各工具累计调用次数（热门工具 Top3 用）。DashMap 并发安全。
    pub tool_counts: DashMap<String, u64>,
    /// 最近一次通过鉴权的 MCP 请求（接入验证的唯一硬证据）。
    /// 只记一条，不按来源聚合：判定只需要「配置生效之后有没有客户端真的连上来」。
    pub last_client_hit: StdMutex<Option<ClientHit>>,
}

/// 最近一次通过鉴权的 MCP 请求。
#[derive(Debug, Clone, Copy)]
pub struct ClientHit {
    /// 到达时刻（Unix 毫秒），与配置写入的 `verified_at` 是同一时间基准，可直接比较先后。
    pub at_ms: u64,
    /// 是否来自回环地址。隧道走 SSH 远程转发，本机看到的对端必然是回环；
    /// 服务器网卡直连则是局域网 IP——这一条是「隧道真的承载了流量」与
    /// 「客户端还在用旧地址」的区分依据。
    pub loopback: bool,
}

/// 决定中转实际监听的地址。
///
/// - 隧道模式：只听回环。远端经 SSH 隧道访问，不需要暴露网卡。
/// - 直连模式：绑用户指定或自动选出的网卡 IP。**绝不绑 `0.0.0.0`**——那会把
///   VirtualBox / Hyper-V 的虚拟网卡一并暴露，实际暴露面比用户以为的大（§4.8）。
///
/// 直连模式下拿不到任何网卡地址时退回回环：**宁可连不上，也不要意外对内网开放**。
pub fn relay_listen_host(config: &BridgeConfig) -> String {
    relay_host_for(&config.relay_listen_mode, config.relay_lan_ip.as_deref())
}

/// 同 [`relay_listen_host`]，但入参是「还没落盘」的表单值——保存前要先拿它做
/// 自转发检测，而那时配置还没写进 `BridgeConfig`。
pub fn relay_host_for(mode: &str, lan_ip: Option<&str>) -> String {
    if mode != "direct" {
        return "127.0.0.1".into();
    }
    if let Some(ip) = lan_ip.map(str::trim).filter(|s| !s.is_empty()) {
        return ip.to_string();
    }
    pick_lan_ip(&network::get_lan_ips()).unwrap_or_else(|| "127.0.0.1".into())
}

/// 从网卡列表里挑一个「远端真的连得上」的地址。
///
/// 排除虚拟网卡段（VirtualBox host-only `192.168.56.*`、Docker `172.17.*`、
/// link-local `169.254.*`）——这些地址本机看着正常，远端永远连不上，
/// 而报错只会是「连接超时」，没人会想到是选错了网卡（已知坑：多网卡 IP 选错）。
pub(crate) fn pick_lan_ip(ips: &[String]) -> Option<String> {
    let usable: Vec<&String> = ips.iter().filter(|ip| !is_virtual_adapter_ip(ip)).collect();
    usable
        .iter()
        .find(|ip| ip.starts_with("192.168.") || ip.starts_with("10."))
        .or_else(|| usable.first())
        .map(|ip| (*ip).clone())
}

/// 这个地址是不是「手机连不上」的虚拟网卡 / 回环 / 链路本地地址。
///
/// `pick_lan_ip` 与手机连接的直连地址列表共用：两处给出去的地址必须是同一批，
/// 否则连接页能连上、手机页给的是另一个。
pub(crate) fn is_virtual_adapter_ip(ip: &str) -> bool {
    ip.starts_with("192.168.56.")
        || ip.starts_with("172.17.")
        || ip.starts_with("169.254.")
        || ip.starts_with("127.")
}

impl AppState {
    pub fn new(db: Connection, config: BridgeConfig, data_dir: PathBuf) -> Self {
        Self::with_mobile_runtime(
            db,
            config,
            data_dir,
            Arc::new(crate::mobile::MobileRuntime::new()),
        )
    }

    /// 换一份手机连接的运行时来建状态。只有单测用得上：塞一个不出网的假隧道引擎，
    /// 好把入口起停、守卫、交接整条路按生产的走法跑一遍。
    pub(crate) fn with_mobile_runtime(
        db: Connection,
        config: BridgeConfig,
        data_dir: PathBuf,
        mobile: Arc<crate::mobile::MobileRuntime>,
    ) -> Self {
        // 白名单根目录缓存初始化：在 config 被移入 RwLock 前取一次 canonicalize。
        let canonicalized_roots = crate::security::path::canonicalize_roots(&config.allowed_roots);
        let ban = crate::security::ban::BanRegistry::new(
            config.remote_ban_enabled,
            config.remote_ban_threshold,
            config.remote_ban_window_min as u64,
        );
        // 中转：日志目录在 data_dir 下独立一格，与 audit / journal 分开——
        // 「清日志」时不该顺手把审计记录也清了。
        let relay_log_dir = data_dir.join("relay");
        let _ = std::fs::create_dir_all(&relay_log_dir);
        let relay_listen = relay_listen_host(&config);
        let relay = Arc::new(crate::relay::RelayRuntime::new(
            config.relay.clone(),
            config.relay_token.clone(),
            Arc::new(crate::relay::RelayLog::new(
                crate::relay::config::DEFAULT_LOG_KEEP,
                Some(relay_log_dir),
            )),
            relay_listen,
            crate::relay::config::DEFAULT_PORT,
        ));
        Self {
            db: Mutex::new(db),
            config: RwLock::new(config),
            path_locks: DashMap::new(),
            rate_limiter: DashMap::new(),
            stats: RwLock::new(RuntimeStats::default()),
            data_dir,
            mcp_server_handle: Mutex::new(None),
            mcp_running: AtomicBool::new(false),
            ui_hidden: AtomicBool::new(false),
            force_update_active: AtomicBool::new(false),
            update_minimum: tokio::sync::watch::channel(None).0,
            service_operation: Mutex::new(()),
            local_access_probe: StdMutex::new(None),
            tray_access_key: StdMutex::new(String::new()),
            pending_connection_navigation: AtomicBool::new(false),
            storage: crate::storage_maintenance::StorageRuntime::default(),
            service_control: StdMutex::new(crate::commands::ServiceControl::default()),
            running_commands: DashMap::new(),
            cwd_sessions: DashMap::new(),
            ssh_sessions: DashMap::new(),
            ssh_session_added: tokio::sync::Notify::new(),
            ssh_tunnels: DashMap::new(),
            ssh_tunnel_stops: DashMap::new(),
            ssh_tunnel_start_lock: Mutex::new(()),
            relay_tunnel_lock: Mutex::new(()),
            stable_operations: DashMap::new(),
            ssh_transfers: DashMap::new(),
            ssh_helpers: DashMap::new(),
            ssh_helper_blocked: DashMap::new(),
            ssh_russh_sessions: DashMap::new(),
            ssh_russh_open_locks: DashMap::new(),
            ssh_russh_blocked: DashMap::new(),
            startup_error: StdMutex::new(None),
            relay,
            mcp_bridge: crate::mcp::bridge::McpBridge::new(),
            cc: crate::cc_session::CcSessions::new(),
            ban,
            mobile,
            firewall_cache: StdMutex::new(FirewallCache {
                enabled: None,
                port_open: None,
                checked_at: None,
                diagnosis: None,
            }),
            firewall_available: StdMutex::new(true),
            lan_ips: StdMutex::new(network::get_lan_ips()),
            canonicalized_roots: StdMutex::new(canonicalized_roots),
            sse_registry: crate::mcp::sse::new_registry(),
            transfer_tickets: crate::mcp::transfer::TicketStore::new(),
            browser: crate::mcp::browser::BrowserManager::default(),
            recent_requests: StdMutex::new(VecDeque::new()),
            latency_sum_ms: AtomicU64::new(0),
            latency_count: AtomicU64::new(0),
            latency_samples: StdMutex::new(VecDeque::new()),
            rate_limit_hits: AtomicU64::new(0),
            auth_denies: AtomicU64::new(0),
            audit_count: AtomicU64::new(0),
            tool_counts: DashMap::new(),
            last_client_hit: StdMutex::new(None),
            #[cfg(feature = "notifications")]
            app_handle: StdMutex::new(None),
        }
    }

    pub async fn increment_requests(&self) {
        let mut stats = self.stats.write().await;
        stats.total_requests += 1;
    }

    pub async fn increment_errors(&self) {
        let mut stats = self.stats.write().await;
        stats.total_errors += 1;
    }

    pub async fn uptime_seconds(&self) -> u64 {
        let stats = self.stats.read().await;
        stats.start_time.elapsed().as_secs()
    }

    /// D2 修复：回收空闲路径锁。
    ///
    /// `path_locks` 为「路径 → Arc<Mutex>」表，每个被操作的路径都会留下一个永久 entry，
    /// 长期运行会无界增长。此处仅移除「强引用计数 == 1」的 entry——即只有 DashMap 自身
    /// 持有、当前没有任何工具正在持有该锁的条目；正在使用（strong_count >= 2）的锁会被保留，
    /// 因此不会误删并发操作所需的锁。由 main 中每 60s 触发的后台任务调用。
    pub fn gc_path_locks(&self) {
        self.path_locks
            .retain(|_, lock| Arc::strong_count(lock) > 1);
    }

    /// 回收空闲超过 30 分钟的 cwd 会话。
    ///
    /// 与 `gc_path_locks` 同节奏（每 60s，由 main 后台任务调用）。超时即丢弃，不续期——
    /// 客户端若仍持有旧 session_id，下次调用会收到「session 不存在」错误，按工具描述重新创建即可。
    pub fn gc_cwd_sessions(&self) {
        let Some(cutoff) = Instant::now().checked_sub(Duration::from_secs(30 * 60)) else {
            return; // 进程启动不足 30 分钟，不可能有超时 session
        };
        self.cwd_sessions.retain(|_, s| s.last_active > cutoff);
    }

    /// 已退出的会话仅保留输出回执，不能再恢复分屏或预热连接。
    pub fn ssh_startup_ready(&self, id: &str) -> Option<bool> {
        self.ssh_sessions
            .get(id)
            .filter(|entry| entry.exited.is_none())
            .map(|entry| entry.startup_ready.load(Ordering::Acquire))
    }

    /// ConPTY 可能要先关 master 才有 EOF，因此不能以输出泵结束为进程检查的前提。
    pub fn exited_ssh_sessions(&self) -> Vec<String> {
        self.ssh_sessions
            .iter_mut()
            .filter_map(|mut entry| {
                (entry.exited.is_none() && matches!(entry.child.try_wait(), Ok(Some(_))))
                    .then(|| entry.key().clone())
            })
            .collect()
    }

    /// 回收空闲或已死的 SFTP helper 会话。
    ///
    /// 必须回收的理由不是本机内存，而是**服务器端的 `MaxSessions`（默认只有 10）**：
    /// 白占着会让用户自己后续的 ssh 连不进去。
    ///
    /// 锁语义：先把候选挑出来再逐个处理，避免在持有 DashMap shard 锁时去拿会话的
    /// `StdMutex`（那样一旦有人正在跑命令就会阻塞整个 shard）。
    pub fn gc_ssh_helpers(&self) {
        let candidates: Vec<String> = self
            .ssh_helpers
            .iter()
            .filter(|e| {
                e.value()
                    .try_lock()
                    .map(|h| h.idle_for() > HELPER_IDLE_TTL)
                    .unwrap_or(false) // 拿不到锁 = 正在用，当然不是空闲
            })
            .map(|e| e.key().clone())
            .collect();
        for id in candidates {
            if let Some((_, sess)) = self.ssh_helpers.remove(&id) {
                if let Ok(mut h) = sess.try_lock() {
                    h.close();
                }
            }
        }
    }

    /// 关掉某个连接的 helper（连接被删 / helper 坏了时调）。
    pub fn drop_ssh_helper(&self, connection_id: &str) {
        if let Some((_, sess)) = self.ssh_helpers.remove(connection_id) {
            // 拿得到锁就立即关（快路径）；拿不到说明正在跑命令，
            // 交给 `HelperSession` 的 Drop 收尾（摆脱最后一个 Arc 时必然触发）。
            if let Ok(mut h) = sess.try_lock() {
                h.close();
            }
        }
        self.ssh_helper_blocked.remove(connection_id);
    }

    /// 关掉全部 SFTP helper 会话。与 `kill_all_ssh_sessions` 同时调——
    /// 总开关是**断路器**，关了就不能还有任何存活的 SSH 连接，包括这些不推屏的。
    pub fn kill_all_ssh_helpers(&self) {
        let ids: Vec<String> = self.ssh_helpers.iter().map(|e| e.key().clone()).collect();
        for id in ids {
            self.drop_ssh_helper(&id);
        }
    }

    /// 关掉全部 russh 长连接（D 方案）。与 `kill_all_ssh_helpers` 同一断路器语义。
    pub fn kill_all_ssh_russh(&self) {
        let ids: Vec<String> = self
            .ssh_russh_sessions
            .iter()
            .map(|e| e.key().clone())
            .collect();
        for id in ids {
            crate::commands::drop_russh_session(self, &id);
        }
    }

    /// 停掉某条连接的端口转发（不等进程退出）。返回被停掉的句柄，需要等端口释放的调用方去 join。
    ///
    /// 顺手做两件终态清理：`clear_secrets`（凭据不过夜）与调用方的 `emit_tunnels_stopped`
    /// （监管线程的 stop 标志已置位，`publish` 不会再发事件，前端 store 会留着旧状态）。
    pub fn halt_ssh_tunnel(&self, connection_id: &str) -> Option<SshTunnel> {
        let (_, t) = self.ssh_tunnels.remove(connection_id)?;
        t.halt();
        t.clear_secrets();
        Some(t)
    }

    /// halt 之后补发 `stopped` 事件。
    ///
    /// 🔴 只用于**不会紧跟一次重启**的 halt 路径（改登录信息、删除连接、总开关断路）。
    /// 重启路径（`start_plan` 的 `stop_and_wait`、被顶替的 displaced 隧道）不能调：
    /// 新进程马上会发自己的状态，先发一个 stopped 会让面板闪一下「未开启」。
    ///
    /// feature 门控与 `app_handle` 字段一致：`--no-default-features`（CI 测试构建）
    /// 下没有 AppHandle 可推，退化为空操作；生产构建（默认 features）正常推事件。
    #[cfg(feature = "notifications")]
    pub fn emit_tunnels_stopped(&self, ids: &[String]) {
        let Some(app) = self
            .app_handle
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        else {
            return;
        };
        for id in ids {
            let _ = app.emit(
                "ssh_tunnel_status",
                crate::ssh_tunnel::TunnelStatus::stopped(id.clone()),
            );
        }
    }

    #[cfg(not(feature = "notifications"))]
    pub fn emit_tunnels_stopped(&self, _ids: &[String]) {}

    /// 总开关关闭 / 应用退出时调用，与 `kill_all_ssh_sessions` 同一个断路器语义。
    pub fn kill_all_ssh_tunnels(&self) {
        for operation in self.stable_operations.iter() {
            operation.cancel.store(true, Ordering::SeqCst);
        }
        let ids: Vec<String> = self.ssh_tunnels.iter().map(|e| e.key().clone()).collect();
        for id in &ids {
            if let Some(tunnel) = self.halt_ssh_tunnel(id) {
                // 总开关关闭 / 应用退出都是终态，不会有「马上用新参数重启」跟在后面。
                tunnel.release_receipt();
            }
        }
        // 断路器：前端必须看到「已停止」，否则侧栏/面板留着「运行中」的假状态。
        self.emit_tunnels_stopped(&ids);
    }

    /// 杀掉**全部** SSH 会话（总开关被关闭时调用）。
    ///
    /// 🔴 安全开关必须是**断路器**，不能只是「能不能新建」。否则用户在设置页关掉
    /// 「SSH 终端」后，已经开着的会话照样能输入、能操作远程主机——关了等于没关。
    ///
    /// 先移除再 kill，reader 与退出监听都不会重复通知。
    pub fn kill_all_ssh_sessions(&self) {
        let ids: Vec<String> = self.ssh_sessions.iter().map(|e| e.key().clone()).collect();
        for id in ids {
            self.disconnect_ssh_session(&id);
        }
    }

    pub fn disconnect_ssh_session(&self, id: &str) {
        if let Some((_, mut session)) = self.ssh_sessions.remove(id) {
            session.output.detach(None);
            let _ = session.child.kill();
        }
    }

    /// G5 修复：从 commands.rs 收拢到这里。之前它们定义在 Tauri 命令层（commands.rs），却被
    /// 协议层的 mcp/tools/run_command.rs 反向 `use crate::commands` 调用，依赖方向反了；且与
    /// gc_path_locks/gc_cwd_sessions 是几乎同构的“快照→判断→remove”模式，收拢到同一处。
    ///
    /// 并发上限时的即时腾位：不管 5 分钟宽容期，把所有已结束（exit_code 为 Some）的
    /// 命令立即移除，为新命令腾出空位。修复：之前一旦命中并发上限，即使前面的早已跑完，
    /// 新命令也会被硬拒绝，用户必须手动 stop_command 才能重试。由 `run_command.rs` 在打包 5
    /// 上限报错前先调用。
    ///
    /// `include_unread = false` 时只腾「结果已被取走」的；调用方腾完仍满，再用 `true`
    /// 连没读过的也清掉——新命令能启动比保留旧结果更要紧。
    pub async fn evict_finished_commands(&self, include_unread: bool) {
        let snapshot: Vec<_> = self
            .running_commands
            .iter()
            .map(|entry| {
                (
                    entry.key().clone(),
                    entry.value().exit_code.clone(),
                    entry.value().result_read.clone(),
                )
            })
            .collect();

        for (handle, exit_code_arc, read) in snapshot {
            if exit_code_arc.lock().await.is_some()
                && (include_unread || read.load(Ordering::Relaxed))
            {
                self.running_commands.remove(&handle);
            }
        }
    }

    /// 后台定时清理：从配置读宽容期（默认 2 分钟），命令结束后超过该时间自动从注册表移除。
    /// 0 表示立即清理（不保留宽容期）。
    /// 仅清理已结束（exit_code 为 Some）且超过宽限期的条目，运行中的不动。
    /// 由 main.rs 里的周期任务调用（每 60s 一次）。
    ///
    /// 兜底一类特殊条目：**已请求终止但 kill 没生效**（`exit_code` 永远为 None）的顽固进程。
    /// 只按「已结束」判断会让它永久占位、一直吃掉后台并发名额，所以 stop 请求超过宽限期
    /// 也一并清掉（此时条目已不是有效进程，留着只会挡住新命令）。
    pub async fn cleanup_finished_commands(&self) {
        let cleanup_secs = self.config.read().await.command_cleanup_secs;
        let grace_period = Duration::from_secs(cleanup_secs);

        let snapshot: Vec<_> = self
            .running_commands
            .iter()
            .map(|entry| {
                let cmd = entry.value();
                (
                    entry.key().clone(),
                    cmd.exit_code.clone(),
                    cmd.finished_elapsed_secs.clone(),
                    cmd.started_at,
                    cmd.stop_requested_at.clone(),
                    cmd.result_read.clone(),
                )
            })
            .collect();

        let mut to_remove = Vec::new();
        for (handle, exit_code_arc, finished_elapsed_arc, started_at, stop_at_arc, read) in snapshot
        {
            if exit_code_arc.lock().await.is_none() {
                // 还在跑，不清 —— 除非已被请求终止却迟迟不退出（kill 未生效）。
                if let Some(at) = *stop_at_arc.lock().await {
                    if at.elapsed() >= grace_period {
                        log::warn!(
                            "清理 kill 未生效的已终止命令：{handle}（宽容期 {cleanup_secs}s 已过）"
                        );
                        to_remove.push(handle);
                    }
                }
                continue;
            }
            let Some(finished_secs) = *finished_elapsed_arc.lock().await else {
                continue; // exit_code 已写但 finished_elapsed 还没来得及写入（极短窗口），下一轮再看
            };
            let finished_at = started_at + Duration::from_secs(finished_secs);
            // 结果还没被取走：至少保留 UNREAD_RESULT_RETENTION（配置的宽容期更长则按配置）。
            let keep = if read.load(Ordering::Relaxed) {
                grace_period
            } else {
                grace_period.max(UNREAD_RESULT_RETENTION)
            };
            if finished_at.elapsed() >= keep {
                to_remove.push(handle);
            }
        }

        for handle in to_remove {
            self.running_commands.remove(&handle);
        }
    }

    // ── 方案 A 运行卡实时指标采集（全做真，禁止伪造）──

    /// 记录一次请求到达时间（rpm 统计）。环形上限 10_000 防无界增长。
    pub fn record_request_time(&self) {
        const CAP: usize = 10_000;
        let mut q = self.recent_requests.lock().unwrap();
        q.push_back(Instant::now());
        while q.len() > CAP {
            q.pop_front();
        }
    }

    /// 记录一次通过鉴权的请求来源（接入验证证据）。只保留最近一次。
    pub fn record_client_hit(&self, loopback: bool) {
        let hit = ClientHit {
            at_ms: crate::connection_access::now_ms(),
            loopback,
        };
        *self
            .last_client_hit
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(hit);
    }

    /// 读最近一次客户端请求。判定方自己决定「要多新」才算证据。
    pub fn client_hit(&self) -> Option<ClientHit> {
        *self
            .last_client_hit
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    }

    /// 记录一次工具调用耗时（ms）：更新累计和/计数（avg）+ 环形样本（P95）。样本上限 500。
    pub fn record_latency(&self, ms: u64) {
        const CAP: usize = 500;
        self.latency_sum_ms.fetch_add(ms, Ordering::Relaxed);
        self.latency_count.fetch_add(1, Ordering::Relaxed);
        let mut q = self.latency_samples.lock().unwrap();
        q.push_back(ms);
        while q.len() > CAP {
            q.pop_front();
        }
    }

    /// 记录一次工具调用（按工具名累计，热门工具 Top3 用）。
    pub fn record_tool(&self, name: &str) {
        *self.tool_counts.entry(name.to_string()).or_insert(0) += 1;
    }

    /// 限流命中（429）计数 +1。
    pub fn inc_rate_limit_hits(&self) {
        self.rate_limit_hits.fetch_add(1, Ordering::Relaxed);
    }

    /// 鉴权拒绝（401）计数 +1。
    pub fn inc_auth_denies(&self) {
        self.auth_denies.fetch_add(1, Ordering::Relaxed);
    }

    /// 审计落盘条数 +1。
    pub fn inc_audit_count(&self) {
        self.audit_count.fetch_add(1, Ordering::Relaxed);
    }

    // ── 本机 IP 地址缓存（IP 检测优化）──

    /// 重扫网卡并把最新列表写回缓存，返回最新列表。
    /// 仅由 ip_watch 事件（OS 通知 IP 变化时）调用，刷新与「changed 判断」合一。
    pub fn refresh_lan_ips(&self) -> Vec<String> {
        let ips = network::get_lan_ips();
        *self.lan_ips.lock().unwrap() = ips.clone();
        ips
    }

    /// 读缓存（get_status 每 5s 热路径用，零系统调用）。
    pub fn cached_lan_ips(&self) -> Vec<String> {
        self.lan_ips.lock().unwrap().clone()
    }

    // ── 白名单根目录缓存（白名单校验性能优化）──

    /// 用最新的 allowed_roots 重算缓存（canonicalize 一次）。仅由配置变更路径调用，
    /// 不碰 config 锁，避免与调用方已有的 config 读写锁产生顺序依赖。
    pub fn refresh_canonicalized_roots(&self, allowed_roots: &[String]) {
        *self.canonicalized_roots.lock().unwrap() =
            crate::security::path::canonicalize_roots(allowed_roots);
    }

    /// 读缓存（工具层白名单校验用，零重复 canonicalize）。
    pub fn cached_roots(&self) -> Vec<PathBuf> {
        self.canonicalized_roots.lock().unwrap().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::tools::output_clip::Capture;
    use crate::mcp::tools::testutil::make_state;

    #[test]
    fn ssh_exit_with_stalled_output_does_not_stay_online() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        let (state, _dir) = make_state(|_| {});
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        #[cfg(windows)]
        let mut cmd = CommandBuilder::new("cmd.exe");
        #[cfg(windows)]
        cmd.args(["/d", "/c", "exit", "0"]);
        #[cfg(unix)]
        let mut cmd = CommandBuilder::new("/bin/sh");
        #[cfg(unix)]
        cmd.args(["-c", "exit 0"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        child.wait().unwrap();
        let writer = pair.master.take_writer().unwrap();
        state.ssh_sessions.insert(
            "dead".into(),
            SshSession {
                label: "dead".into(),
                output: Arc::default(),
                startup_ready: Arc::new(AtomicBool::new(true)),
                master: StdMutex::new(Some(pair.master)),
                child,
                writer: Arc::new(StdMutex::new(writer)),
                dimensions: (24, 80),
                started: Instant::now(),
                exited: None,
                startup_error: Arc::default(),
            },
        );
        assert_eq!(state.exited_ssh_sessions(), ["dead"]);
        // 退出通知先于输出排空，保留 ACK 路由时不能继续恢复分屏。
        state.ssh_sessions.get_mut("dead").unwrap().exited = Some(Instant::now());
        assert_eq!(state.ssh_startup_ready("dead"), None);
    }

    fn entry(
        exit_code: Option<i32>,
        stop_requested: bool,
        stop_at: Option<Instant>,
    ) -> RunningCommand {
        RunningCommand {
            pid: 0,
            command: "test".into(),
            cwd: String::new(),
            description: None,
            child: None,
            stdout: Arc::new(Mutex::new(Capture::with_default_cap())),
            stderr: Arc::new(Mutex::new(Capture::with_default_cap())),
            exit_code: Arc::new(Mutex::new(exit_code)),
            stop_requested: Arc::new(AtomicBool::new(stop_requested)),
            stop_requested_at: Arc::new(Mutex::new(stop_at)),
            stdout_done: Arc::new(AtomicBool::new(false)),
            stderr_done: Arc::new(AtomicBool::new(false)),
            started_at: Instant::now(),
            finished_elapsed_secs: Arc::new(Mutex::new(None)),
            result_read: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 没读过的结果过了宽容期也要留着；读过的照常清。名额腾位先腾读过的。
    #[tokio::test]
    async fn unread_results_outlive_grace_period() {
        let (state, _dir) = make_state(|c| c.command_cleanup_secs = 0);
        let finished = |read: bool| {
            let e = entry(Some(0), false, None);
            *e.finished_elapsed_secs.try_lock().unwrap() = Some(0);
            e.result_read.store(read, Ordering::Relaxed);
            e
        };
        state
            .running_commands
            .insert("cmd_read".into(), finished(true));
        state
            .running_commands
            .insert("cmd_unread".into(), finished(false));
        state.cleanup_finished_commands().await;
        assert!(!state.running_commands.contains_key("cmd_read"));
        assert!(
            state.running_commands.contains_key("cmd_unread"),
            "没读过的应保留"
        );

        state
            .running_commands
            .insert("cmd_read".into(), finished(true));
        state.evict_finished_commands(false).await;
        assert!(!state.running_commands.contains_key("cmd_read"));
        assert!(
            state.running_commands.contains_key("cmd_unread"),
            "先腾读过的"
        );
        state.evict_finished_commands(true).await;
        assert!(
            !state.running_commands.contains_key("cmd_unread"),
            "仍不够时才腾没读过的"
        );
    }

    /// 🔴 被请求终止但 kill 没生效的条目：`exit_code` 永远是 None（进程还在，或不响应）。
    /// 只按「已结束」清理会让它永久占住后台并发名额 ⇒ stop 请求超过宽容期必须清掉。
    /// 宽容期取 0 是最严格的一档：请求过就该清。
    #[tokio::test]
    async fn cleanup_removes_stuck_stopped_entry() {
        let (state, _dir) = make_state(|c| c.command_cleanup_secs = 0);
        state.running_commands.insert(
            "cmd_stuck".into(),
            entry(None, true, Some(Instant::now())), // 不拿 now() 减 Duration：Windows 上
                                                     // 原点在系统启动，开机不足时长会 panic
        );
        state.cleanup_finished_commands().await;
        assert!(
            state.running_commands.get("cmd_stuck").is_none(),
            "kill 未生效的已终止条目必须被清掉，否则永久占位"
        );
    }

    /// 反向守卫：还在跑、且没人请求终止的条目，即便宽容期为 0 也**绝不能**清。
    /// 清掉运行中的条目等于让模型再也取不到它的输出。
    #[tokio::test]
    async fn cleanup_keeps_live_entry_even_at_zero_grace() {
        let (state, _dir) = make_state(|c| c.command_cleanup_secs = 0);
        state
            .running_commands
            .insert("cmd_live".into(), entry(None, false, None));
        state.cleanup_finished_commands().await;
        assert!(
            state.running_commands.get("cmd_live").is_some(),
            "运行中的条目不能被清理"
        );
    }

    fn receipt_for(
        attempt: &crate::ssh_tunnel_guard::GuardAttempt,
        port: u16,
    ) -> crate::ssh_tunnel_guard::GuardReceipt {
        crate::ssh_tunnel_guard::GuardReceipt {
            version: 1,
            owner: attempt.owner.clone(),
            nonce: attempt.nonce.clone(),
            port,
            boot_id: uuid::Uuid::new_v4().to_string(),
            uid: 1004,
            pid: 400,
            start_ticks: 500,
            guard_pid: 401,
            guard_start_ticks: 501,
        }
    }

    fn tunnel_with_guard(guard: Arc<crate::ssh_tunnel_guard::ManagedGuard>) -> SshTunnel {
        SshTunnel {
            stop: Arc::new(AtomicBool::new(false)),
            status: Arc::new(StdMutex::new(crate::ssh_tunnel::TunnelStatus::new(
                "stable:fixture".into(),
                &[],
            ))),
            killer: Arc::new(StdMutex::new(None)),
            thread: StdMutex::new(None),
            restart: None,
            guard: Some(guard),
        }
    }

    fn guard_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("ccb-{tag}-{}", uuid::Uuid::new_v4()))
    }

    /// 正常停止后凭据必须消失：远端监听随会话关闭已释放，留着只会让下次启动
    /// 白跑一次 reclaim SSH（实测单次认证十几秒）。
    #[test]
    fn normal_stop_drops_the_tunnel_recovery_receipt() {
        let dir = guard_dir("release");
        let guard = Arc::new(crate::ssh_tunnel_guard::ManagedGuard::new(
            &dir, b"fixture", 7823,
        ));
        let attempt = guard.attempt();
        guard
            .remember(&attempt, receipt_for(&attempt, 7823))
            .unwrap();
        tunnel_with_guard(guard).release_receipt();
        assert!(
            crate::ssh_tunnel_guard::ManagedGuard::new(&dir, b"fixture", 7823)
                .previous()
                .is_none(),
            "正常停止后不应残留恢复凭据"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 另一个实例接管端口后写的是它自己的凭据。旧实例停止时删不掉它，
    /// 否则接管方的残留监听就再也没法回收了。
    #[test]
    fn stopping_an_old_instance_keeps_the_takeover_receipt() {
        let dir = guard_dir("takeover");
        let old = Arc::new(crate::ssh_tunnel_guard::ManagedGuard::new(
            &dir, b"fixture", 7823,
        ));
        let old_attempt = old.attempt();
        old.remember(&old_attempt, receipt_for(&old_attempt, 7823))
            .unwrap();
        let takeover = crate::ssh_tunnel_guard::ManagedGuard::new(&dir, b"fixture", 7823);
        let attempt = takeover.attempt();
        let expected = receipt_for(&attempt, 7823);
        takeover.remember(&attempt, expected.clone()).unwrap();

        tunnel_with_guard(old).release_receipt();

        assert_eq!(
            crate::ssh_tunnel_guard::ManagedGuard::new(&dir, b"fixture", 7823).previous(),
            Some(expected),
            "接管方写入的凭据不能被旧实例的清理解掉"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
