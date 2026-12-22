export interface StatusResponse {
  version: string;
  uptimeSeconds: number;
  allowedRoots: string[];
  /** 白名单排除规则（当前生效集合，.mcpignore 式 glob）。命中 = 拒绝，与后端 path.rs 同语义。 */
  excludePatterns: string[];
  allowedExtensions: string[];
  maxFileSizeBytes: number;
  rateLimit: { maxRequests: number; windowMs: number };
  backupDir: string;
  /** 备份目录绝对路径（data_dir / backup_dir），设置页直接展示，无需前端拼凑。 */
  backupDirAbs: string;
  /** 备份目录内 .bak 文件总数（get_status 扫描得到）。 */
  backupCount: number;
  /** 备份目录总占用字节数。 */
  backupTotalBytes: number;
  backupRetention: number;
  auditRetentionDays: number;
  /** 变更日志开关（开放能力，见 docs/开放能力-变更日志.md）。 */
  journalEnabled: boolean;
  /** 变更日志保留天数，最小 1。 */
  journalRetentionDays: number;
  /** 变更日志目录绝对路径。 */
  journalDir: string;
  /** 后台命令结束后保留时长（秒），默认 120。 */
  commandCleanupSecs: number;
  host: string;
  port: number;
  stats: {
    totalRequests: number;
    totalErrors: number;
    /** 实时成功率（%），累计 = (total-errors)/total*100 */
    successRate: number;
    /** 请求速率：近 60s 窗口内请求数 */
    requestsPerMin: number;
    /** 平均耗时（ms） */
    avgLatencyMs: number;
    /** P95 耗时（ms） */
    p95LatencyMs: number;
    /** 限流命中次数（429） */
    rateLimitHits: number;
    /** 鉴权拒绝次数（401） */
    authDenies: number;
    /** 审计落盘条数 */
    auditCount: number;
    /** 当前活跃后台命令数 */
    activeCommands: number;
    /** 热门工具 Top3 */
    topTools: { name: string; count: number }[];
  };
  connectCommand: string;
  /** Shared current target; historical request totals are not evidence for this target. */
  currentAccess?: import("./connectionAccess").ConnectionAccess;
  serviceControl?: { pending: "start" | "stop" | "restart" | null; error: string | null };
  /**
   * 模型中转总开关。
   *
   * 导航项由它算（§4.9.3）：关着时侧栏与命令面板都不该出现「中转」。
   * 跟主 status 一起下发而不是另开一次查询——两次异步读会让这一项
   * 「先出现再消失」，正是冷启动那个坑。
   */
  relayEnabled: boolean;
  remoteTlsEnabled?: boolean;
  /** 连接页选定的接入工具（决定托盘/横幅的命令形态）。后端已把旧配置的 null 折算为 "claude-code"。 */
  connectClient: string;
  token: string;
  whitelistEnabled: boolean;
  readonlyMode: boolean;
  backupEnabled: boolean;
  auditEnabled: boolean;
  rateLimitEnabled: boolean;
  encodingDetectEnabled: boolean;
  shellEnabled: boolean;
  /** 命令会话持久化（run_command 的 session_id 跨调用保留 cwd + env）。默认关闭 */
  sessionCwdEnabled: boolean;
  /** 命令执行壳层：cmd（默认）或 bash（Git Bash） */
  shellType: string;
  /** MCP 传输协议：http（默认，JSON-RPC）或 sse（流式输出） */
  transport: string;
  /** 本机是否检测到 Git for Windows 的 bash.exe。false 时前端「命令执行壳层」的 bash 选项置灰且点击提示，不保存。 */
  bashAvailable: boolean;
  running: boolean;
  lanIps: string[];
  lastSelectedIp: string | null;
  ipChanged: boolean;
  /** S1：远程链路可达性探针。对远程客户端应连接的展示地址:port 做 TCP 探测。
   *  false 表示「服务在跑但远程连不回」（地址失效/网络断开），驱动「远程连接中断」状态。 */
  remoteReachable: boolean;
  scope: string | null;
  /** 用户接入时确认的项目路径（project 作用域时生效）。由连接页保存，前端据此回填避免每次进入被重置为 null。 */
  projectPath: string | null;
  /**
   * 是否已完成首次接入（首次复制连接命令成功时后端落盘，**只增不减**，无 UI 开关）。
   * false = 真新用户：连接页「接入步骤」默认展开。
   * 老用户升级后配置里缺这个键，后端按「已接入」下发 true，行为与升级前一致。
   */
  hasOnboarded: boolean;
  /** A3 修复：启动期错误（如端口被占用）。null = 正常 */
  startupError: string | null;
  /** 防火墙状态（仅 Windows 真实查询，其它平台为 null）。
   *  firewallEnabled：防火墙是否开启；firewallPortOpen：入站 TCP 是否**确实**放行
   *  （结构化诊断结论，已计入 program 绑定 / 配置文件覆盖 / 阻止规则）。
   *  null 表示无法判断（非 Windows / 诊断不可用）。 */
  firewallEnabled: boolean | null;
  firewallPortOpen: boolean | null;
  /** 距上次防火墙检查的秒数。null = **尚未检查完**（冷启动头一两秒）。
   *  与 firewallPortOpen === null 组合使用：null+null 是「检测中」，null+已检查是「无法检测」。 */
  firewallCheckedSecondsAgo?: number | null;
  /** 防火墙探测是否可用。false = 后端启动探测发现 netsh 异常，此后停用查询以避免反复弹系统错误框。
   *  由后端启动时写入（state.firewall_available，默认 true）。undefined/null = 未确定，按可用处理。 */
  firewallAvailable?: boolean | null;
  /**
   * 白名单配置组（存档）与当前组名，用于「按项目切换白名单」。
   * **不参与安全判定**——当前生效的集合永远是上面的 `allowedRoots`，
   * 组只是存档（后端同一取舍，见 config.rs 的 RootProfile）。
   */
  rootProfiles: RootProfile[];
  activeProfile: string;
  /** Layer 2 命令白名单开关（opt-in，④P0-1）。默认关闭。开启后 run_command 子命令首 token 须在白名单内。 */
  commandAllowlistEnabled: boolean;
  /** Layer 2 命令白名单程序列表（大小写不敏感 basename 匹配）。 */
  commandAllowlist: string[];
  /** 后台命令完成通知开关。默认开启——后台命令结束后自动推系统桌面通知
   *  （Windows toast / macOS 通知中心；文案见 lib/platform.ts 的 notifyCommandCompleteSub）。 */
  notifyCommandComplete: boolean;
  /** 任务完成通知开关（push_notification MCP 工具总开关）。默认开启。 */
  notifyTaskComplete: boolean;
  /** 浏览器工具总开关。默认关闭。 */
  browserEnabled: boolean;
  /** 浏览器工具用哪个浏览器：edge / chrome。 */
  browserKind: string;
  /** 免弹窗确认的网站（含子域名）。 */
  browserAllowedSites: string[];
  /** 允许所有网站、不再弹窗确认。默认关闭。 */
  browserAllowAllSites: boolean;
  /** 不允许操作的网站（含子域名），两种模式下都生效。 */
  browserBlockedSites: string[];
  /** 「允许 AI 查看电脑上的应用」（电脑操作工具）。默认关闭。 */
  desktopEnabled: boolean;
  desktopControl: boolean;
  /** 不允许查看的应用（程序名）。cc-bridge 自己始终在名单内，不在这里列出。 */
  desktopBlockedApps: string[];
  /**
   * CC 对话一轮结束后弹系统通知。默认**关闭**。
   *
   * 与 `notifyTaskComplete` 是双层门：那一项是全局预算（AI 主动 push），
   * 这一项只决定「对话页自己跑完的一轮」要不要弹。任一门关着都不弹。
   */
  ccNotifyTurnEnd: boolean;
  /**
   * CC 审批自动放行规则，一行一条 `工具名(主参数glob)`。
   *
   * 命中即自动 allow、不再弹卡，但照常写审计；`AskUserQuestion` 永不自动放行；
   * 空列表 = 全部人工审批（fail-closed）。匹配语义在 Rust `cc_session::autoapprove`，
   * 前端不复制那份逻辑（照抄必然 diverging，见 CcAutoApproveCard 注释）。
   */
  ccAutoApproveRules: string[];
  /**
   * 终端拖拽即选：在 xterm 内拖拽即自动进选择态。默认开启。
   */
  sshDragSelectEnabled: boolean;
  /**
   * 终端选中即复制：选择手势结束时自动把选中文字写入剪贴板。默认开启。
   *
   * 与 `sshDragSelectEnabled` 正交：那一项决定「能不能裸拖选」，这一项决定「松手要不要
   * 自动写剪贴板」。关掉后复制改走右键菜单 / 工具栏 / 快捷键。
   */
  sshCopyOnSelectEnabled: boolean;
  /**
   * 运行平台：`"windows"` / `"macos"` / `"linux"`（后端 `std::env::consts::OS`）。
   * 用于隐藏 Windows 专属 UI 与切换快捷键标签，见 `lib/platform.ts`。
   */
  platform: string;
  /** 本机设备身份尾号（4 位 hex，首启后端生成持久化）。多设备模式的主键；关闭模式不得呈现。 */
  deviceId: string;
  /** 本机机器名（后端 COMPUTERNAME/HOSTNAME 兜底）。多设备模式身份卡展示用。 */
  deviceName: string;
  /** 多设备接入模式开关（opt-in，默认关）。关闭时无任何多设备 UI、命令形态不变（兼容性契约）。 */
  multiDeviceMode: boolean;
  /**
   * 近期鉴权失败来源数（批3-1）：封禁窗口内仍有 401 失败记录的来源 IP 数。
   * 多设备模式「令牌失效」的证据信号（区别于 TCP 探测的 remoteReachable——
   * 令牌失效时服务可达，探针是绿的）。多设备模式关闭时不得消费（兼容性契约）。
   */
  authFailureSources: number;
}

/* ─── 状态分层：高频字段 vs 稳定字段 ─── */

/**
 * 每次轮询必变的字段。实查全工程，**只有 ConnectHero 读这两个**。
 */
export type LiveStatus = Pick<StatusResponse, "uptimeSeconds" | "stats">;

/**
 * 剔掉高频字段后的状态，供不关心实时数字的组件使用。
 *
 * 为何要分这一层：`uptimeSeconds` / `stats` 每 5s 轮询都变 → `StatusResponse` 顶层引用
 * 必然是新的 → 包了 `memo` 的 Header / ConnectTab 也弹不住，当前 Tab 整棵每 5s 重渲染。
 * 把这两个字段剔掉后，react-query 的 structural sharing 会在其余字段未变时**保持旧引用**，
 * memo 才真正生效（参见「功能优化清单.md」M14）。
 */
export type StaticStatus = Omit<StatusResponse, "uptimeSeconds" | "stats">;

/** 一个白名单配置组（按项目切换用）。与后端 `config.rs` 的 `RootProfile` 一一对应。 */
export interface RootProfile {
  name: string;
  roots: string[];
  /** 本组排除规则存档（字段名与 Rust 侧保持 snake_case，RootProfile 无 rename_all）。 */
  exclude_patterns: string[];
}

/* ─── 防火墙结构化诊断（get_firewall_diagnosis）─── */

/** 诊断问题项。code 与后端 firewall_diag.rs 的问题码表一致。 */
export interface FirewallIssue {
  code:
    | "firewallOff"
    | "noRule"
    | "profileGap"
    | "blockRule"
    /** 阻断规则存在，但**不属于** cc-bridge（第三方/组策略），一键修复不会动它。 */
    | "blockRuleForeign"
    | "staleRule"
    | "duplicateRule"
    | "localPolicyBlocked"
    | "probeUnavailable"
    | string;
  /** 面向用户的具体描述（已含涉事配置文件名 / 规则名）。 */
  detail: string;
  /** 能否被「一键修复」解决。false 的项需用户或 IT 介入。 */
  fixable: boolean;
}

export interface FirewallRuleInfo {
  name: string;
  /** `Allow` | `Block`。 */
  action: string;
  /** 规则覆盖的配置文件，如 `Any` / `Public` / `Domain, Private`。 */
  profiles: string;
  /** 规则绑定的程序路径；null = 不限程序。 */
  program: string | null;
  localPort: string;
  enabled: boolean;
}

export interface FirewallProfileInfo {
  /** `Domain` | `Private` | `Public`。 */
  name: string;
  enabled: boolean;
  defaultInboundBlock: boolean;
  /** false = 域策略禁止本地规则生效，本机加规则无效。 */
  allowLocalRules: boolean;
  /** 当前网络是否落在此配置文件——规则只在活动配置文件下生效。 */
  active: boolean;
  /** 该配置文件下本端口入站是否真的通。 */
  covered: boolean;
}

export interface FirewallDiagnosis {
  port: number;
  /** 当前可执行文件路径（规则 program= 的比对基准）。 */
  exe: string;
  enabled: boolean | null;
  portOpen: boolean | null;
  profiles: FirewallProfileInfo[];
  activeProfiles: string[];
  allowRules: FirewallRuleInfo[];
  blockRules: FirewallRuleInfo[];
  staleRules: FirewallRuleInfo[];
  issues: FirewallIssue[];
  /** netsh 回退路径拿不到配置文件覆盖/阻止规则信息，前端据此提示诊断能力受限。 */
  source: "powershell" | "netsh" | "unavailable" | string;
}

export interface FirewallDiagnosisResponse {
  /** null = 尚未完成首次检查。 */
  diagnosis: FirewallDiagnosis | null;
  available: boolean;
  manualCommand: string;
  ruleName: string;
  checkedSecondsAgo: number | null;
}

export interface ConfigPatch {
  allowedRoots?: string[];
  /** 白名单排除规则（.mcpignore 式 glob）。后端入库前 normalize。 */
  excludePatterns?: string[];
  allowedExtensions?: string[];
  maxFileSizeBytes?: number;
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
  backupDir?: string;
  backupRetention?: number;
  auditRetentionDays?: number;
  journalEnabled?: boolean;
  journalRetentionDays?: number;
  commandCleanupSecs?: number;
  host?: string;
  port?: number;
  whitelistEnabled?: boolean;
  readonlyMode?: boolean;
  backupEnabled?: boolean;
  auditEnabled?: boolean;
  rateLimitEnabled?: boolean;
  encodingDetectEnabled?: boolean;
  shellEnabled?: boolean;
  /** 命令执行壳层：cmd 或 bash。前端「命令执行壳层」分段控件写入。 */
  shellType?: string;
  /** MCP 传输协议：http 或 sse。前端「MCP 传输协议」分段控件写入。 */
  transport?: string;
  scope?: string;
  /** 用户接入时确认的项目路径（项目级 scope 时用于 cd 前缀）。跟随连接页选择，供托盘生成精确 sed 命令。 */
  projectPath?: string;
  /** 接入工具（"claude-code" / "workbuddy" / "codex" / "generic"）。决定托盘与横幅的命令形态。 */
  connectClient?: string;
  /** 首次接入完成标记（只增不减）。后端仅接受 true，false 请求被忽略——升级老用户永不回退为新用户。 */
  hasOnboarded?: boolean;
  /** Layer 2 命令白名单开关（④P0-1）。前端「安全」页写入。 */
  commandAllowlistEnabled?: boolean;
  /** Layer 2 命令白名单程序列表（④P0-1）。前端「安全」页写入。 */
  commandAllowlist?: string[];
  /** 后台命令完成通知开关。前端「功能开关」卡写入。 */
  notifyCommandComplete?: boolean;
  /** 任务完成通知开关。前端「功能开关」卡写入。 */
  notifyTaskComplete?: boolean;
  browserEnabled?: boolean;
  browserKind?: string;
  browserAllowedSites?: string[];
  browserAllowAllSites?: boolean;
  browserBlockedSites?: string[];
  desktopEnabled?: boolean;
  desktopControl?: boolean;
  desktopBlockedApps?: string[];
  /** CC 对话一轮结束通知开关。前端「完成提醒」卡写入。 */
  ccNotifyTurnEnd?: boolean;
  /** CC 审批自动放行规则（一行一条）。前端安全页「CC 审批自动放行」卡写入。 */
  ccAutoApproveRules?: string[];
  /** 终端拖拽即选开关。前端「高级」分组写入。 */
  sshDragSelectEnabled?: boolean;
  /** 终端选中即复制开关。前端「高级」分组写入。 */
  sshCopyOnSelectEnabled?: boolean;
}

export interface ConfigSaveResult {
  ok: boolean;
  changed: string[];
  warnings: string[];
  restartRequired: boolean;
}

export interface AuditEntry {
  timestamp: string;
  tool: string;
  params: string;
  success: boolean;
  error?: string;
  sourceIp?: string;
  durationMs?: number;
  // ── O1 结构化耗时拆解（落地后由后端写入，前端向前兼容读取）──
  serverMs?: number; // 服务端总墙钟（请求收到→响应发出）
  ioMs?: number; // 实际文件读写 / 备份耗时
  auditMs?: number; // 审计写盘耗时
  netMs?: number; // 网络往返估算（O1-b 探针，可选）
  overheadMs?: number; // 请求解析 + 响应序列化 + 线缆传输
  /** 关联备份：本操作前生成的 .bak 绝对路径（写/删类操作且备份开启时存在），供一键回滚 / Diff。 */
  backupPath?: string;
  /** 关联备份：被备份/覆盖的目标文件绝对路径，供回滚写回定位。 */
  targetPath?: string;
  /** Token 用量估算埋点：工具返回结果的序列化字节数（旧日志无此字段）。 */
  resultBytes?: number;
}

/* ─── P1 HTTPS 远程访问（get_tls_status 返回）─── */

/** 自签证书 + 远程访问开关状态。设置页「安全」卡「HTTPS 远程访问」区消费。 */
export interface TlsStatus {
  /** HTTPS 是否开启（= config.remote_tls_enabled）。 */
  enabled: boolean;
  /** 桥是否绑定 0.0.0.0（封禁仅此情形实际生效）。 */
  boundToAll: boolean;
  /** 证书 SHA-256 指纹（64 位十六进制，hover 展示全量）。 */
  fingerprintSha256: string;
  /** 指纹短格式（卡片直显）。 */
  fingerprintShort: string;
  /** 证书到期 Unix 秒。 */
  notAfterEpoch: number;
  /** 证书 SAN 列表（IP + 127.0.0.1）。 */
  sans: string[];
  /** 本次调用是否触发了重新生成（IP 变化 / 临近过期自动重生成）。 */
  regenerated: boolean;
  regenerateReason: string | null;
  /** 401 封禁配置（与 config 三字段同源）。 */
  banEnabled: boolean;
  banThreshold: number;
  banWindowMin: number;
}

// ── Token 用量估算（get_token_usage；口径：英文约 4 字节、中文约 1 字 ≈ 1 token，非账单值）──

/** 按天的用量汇总（本地日期，旧→新）。 */
export interface TokenUsageDay {
  /** "YYYY-MM-DD" */
  date: string;
  calls: number;
  estInput: number;
  estOutput: number;
}

/** 按工具的用量汇总（窗口期内，合计降序 Top 10）。 */
export interface TokenUsageTool {
  tool: string;
  calls: number;
  estInput: number;
  estOutput: number;
}

/** get_token_usage 返回的用量报告。 */
export interface TokenUsageReport {
  days: TokenUsageDay[];
  tools: TokenUsageTool[];
  /** 按天×工具细分的稀疏矩阵（只含非零格，按工具+日期排序）。旧日志向前兼容：缺省为空。 */
  byDayTool: TokenUsageCell[];
  /**
   * 按 **CC 对话会话**归属的用量（估算口径，与 days/tools 同窗口）。
   *
   * 只含带 `ccSessionId` 的条目 ⇒ 它是 `days` 的**子集**，不是第三本账：
   * 别的客户端在用的调用不属于任何对话。旧日志没有这个字段 ⇒ 空数组。
   */
  sessions: TokenUsageSession[];
}

/** 按 CC 对话会话归属的工具用量（估算）。 */
export interface TokenUsageSession {
  sessionId: string;
  calls: number;
  estInput: number;
  estOutput: number;
}

/**
 * `cc_session_usage` 返回的一行：**对话账**（CC CLI 上报的真实 token / 成本）。
 *
 * 🔴 与 `TokenUsageSession` 不是同一个口径，也**不能相加**：
 * 这边是模型侧真实消耗，那边是「经桥交互增量」的字节估算（大体是前者的子集）。
 * 两者并排展示，关系写在前端 tooltip 里。
 */
export interface CcSessionUsageRow {
  sessionId: string;
  /** 空串 = 本机。 */
  connectionId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** 轮次数。 */
  turns: number;
  /** 秒级时间戳。 */
  updatedAt: number;
  /** 历史索引里的标题；扫不到（远端 / 索引未建）时缺省。 */
  title?: string;
}

/** 「按天×工具」矩阵单格：某天某工具的调用数与 token 估算（输入+输出合计）。 */
export interface TokenUsageCell {
  date: string;
  tool: string;
  calls: number;
  estTokens: number;
}

/** get_file_diff 返回的单行 diff（行级红绿高亮）。 */
export interface DiffLine {
  kind: "context" | "added" | "removed";
  text: string;
}

/** get_file_diff 返回的变更 Diff 结果。guard 非空表示触发护栏（仅可还原、不预览全量 diff）。 */
export interface FileDiffResult {
  lines: DiffLine[];
  guard: string | null;
  beforeLines: number;
  afterLines: number;
}

/** list_backups 返回的单个备份条目。 */
export interface BackupFileInfo {
  backupPath: string;
  sizeBytes: number;
  /** 已格式化为 "YYYY-MM-DD HH:MM:SS" */
  createdAt: string;
  /** 创建备份时记录的原始绝对路径（仍落在白名单内才返回）；白名单关闭或无索引记录（历史备份）时为空。 */
  targets: string[];
}

/** list_backups 返回的按原文件名分组结果。 */
export interface BackupGroupInfo {
  originalFile: string;
  count: number;
  totalBytes: number;
  entries: BackupFileInfo[];
}

/** list_backups 返回的完整结果。 */
export interface BackupListResult {
  dir: string;
  exists: boolean;
  count: number;
  totalBytes: number;
  groups: BackupGroupInfo[];
}

/** preview_backup_cleanup 返回：给条件算出的清理计划统计（无副作用）。 */
export interface BackupCleanupPreview {
  /** 待删份数 */
  count: number;
  freedBytes: number;
  totalBytesBefore: number;
  totalCountBefore: number;
  /** 执行后将不再有任何备份的原文件（预览里那行红字要列出来） */
  filesLosingAll: string[];
  /**
   * 待删备份的完整路径清单，确认时**原样回传**给 `cleanup_backups`。
   * 这是「预览 == 执行」的实现方式：后端只删这份清单，不重新按条件算。
   */
  victims: string[];
}

/** cleanup_backups / delete_backups_of_file 返回：实际执行结果。 */
export interface BackupCleanupResult {
  removed: number;
  freedBytes: number;
  /** 顺手清掉的孤儿索引行数（历史上绕过面板手删备份遗留的） */
  healedIndexRows: number;
  /** 删失败的份数（被占用 / 只读属性等），大于 0 时必须告知用户 */
  failed: number;
}

export interface RunningCommandInfo {
  handle: string;
  pid: number;
  command: string;
  cwd: string;
  running: boolean;
  /** 是否被主动终止过；终止后条目会保留到清理宽容期，仍可展开查看被杀前的输出 */
  stopped: boolean;
  exitCode: number | null;
  elapsedSeconds: number;
}

/** get_audit_log 返回的审计日志分页结果（策略 A：页码分页）。 */
export interface AuditPage {
  toolNames?: string[];
  entries: AuditEntry[];
  /** 审计日志总条数（用于前端算总页数，不受当前页大小影响） */
  total: number;
  /** 当前页（≥1） */
  page: number;
  /** 每页条数 */
  pageSize: number;
}

/** get_command_output 返回的后台命令实时输出（stdout/stderr 为本次增量片段）。 */
export interface CommandOutput {
  stdout: string;
  stderr: string;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  running: boolean;
  exitCode: number | null;
  pid: number;
}

export interface BrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number | null;
  mtime?: number | null;
  isSymlink?: boolean;
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  entries: BrowseEntry[];
}

/* ─── AddressPicker 本机连通探测（probe_lan_ips，评审修复 ④）─── */

/** 单个本机网卡地址对 port 的 TCP 探测结论（三态，诚实兜底）。 */
export type LanProbeState = "ok" | "fail" | "unknown";

export interface LanProbeItem {
  ip: string;
  /** ok=端口可达；fail=明确拒绝（RST）；unknown=超时或未知错误（不谎报通/不通）。 */
  state: LanProbeState;
  /** 探测耗时（毫秒），IP 卡 hover title 展示。 */
  ms: number;
}

/* ─── SSH 终端（面板内交互终端，首版密码登录）─── */

/** 一条 SSH 连接配置（与后端 `config.rs::SshConnection` 对应，camelCase）。 */
export interface SshConnection {
  id: string;
  name: string;
  group?: string;
  host: string;
  port: number;
  username: string;
  /** 认证方式：password（密码）/ key（私钥 + 可选密码短语）。 */
  authType: string;
  rememberPassword: boolean;
  /** aes-gcm 密文（base64），仅 rememberPassword 时非空；前端拿不到明文。 */
  encryptedPassword: string;
  /** 私钥路径（authType==="key" 时有效）。 */
  keyPath: string;
  /** 是否记住密钥密码短语（仅 key 认证有意义）。 */
  rememberPassphrase: boolean;
  /** aes-gcm 密文（base64），仅 rememberPassphrase 时非空；前端拿不到明文。 */
  encryptedPassphrase: string;
  /**
   * 跳板机：另一条连接的 id；空 = 直连。
   * 只支持一跳（被引用的连接自身必须是直连）。
   */
  proxyJumpId: string;
  /** 端口转发规则（后端总会返回；可选只是为了新建表单不必带它）。 */
  forwards?: ForwardRule[];
  /** 什么时候自动开启这条连接的端口转发。 */
  forwardAuto?: ForwardAuto;
}

/** local = ssh -L，remote = ssh -R，dynamic = ssh -D（SOCKS5）。 */
export type ForwardKind = "local" | "remote" | "dynamic";

/** 自动开启转发的时机：不自动 / 连接终端时询问 / 连接终端时开启 / 随 cc-bridge 启动。 */
export type ForwardAuto = "off" | "ask" | "connect" | "launch";

export interface ForwardRule {
  id: string;
  enabled: boolean;
  kind: ForwardKind;
  listenHost: string;
  /** remote 允许 0：由服务器分配端口。 */
  listenPort: number;
  targetHost: string;
  targetPort: number;
  note: string;
}

/** 与后端 `ssh_tunnel.rs::TunnelStatus` 对应（`ssh_tunnel_status` 事件 / `ssh_tunnel_list`）。 */
export interface TunnelStatus {
  connectionId: string;
  state: "connecting" | "up" | "reconnecting" | "error" | "stopped";
  message: string | null;
  /** 缺密码/口令而停住：界面该弹输入框。 */
  needsSecret: boolean;
  needsJumpSecret?: boolean;
  attempt?: number;
  phase?: "ssh" | "auth" | "forward" | "confirm" | "waiting" | "offline" | "ready";
  retryAt?: number | null;
  disconnectedAt?: number | null;
  lastFailure?: string | null;
  rules: {
    /** 启动时的规则快照，和草稿比出「待应用」。 */
    rule: ForwardRule;
    state: "pending" | "listening" | "failed";
    boundPort: number | null;
    message: string | null;
  }[];
}

/** `ssh_check` 返回：系统 ssh 是否可用 + 路径 + 不可用时的安装指引。 */
export interface SshCheckResult {
  available: boolean;
  path: string | null;
  installHint: string | null;
}

/** `ssh_list_connections` 返回：开关 + 连接列表。 */
export interface SshConnectionList {
  enabled: boolean;
  connections: SshConnection[];
  groups?: string[];
}

/** `ssh_output` 事件载荷：一段终端输出增量。 */
export interface SshOutput {
  sessionId: string;
  data: string;
}

/** `ssh_closed` 事件载荷：ssh 进程退出。 */
export interface SshClosed {
  sessionId: string;
}

/** `ssh_connect_failed` 事件载荷：连接早期失败（进程在宽限期内自行退出）。 */
export interface SshConnectFailed {
  sessionId: string;
  /** 可读失败原因（中文）。 */
  reason: string;
}

/** `ssh_sftp_list` 返回：单个远程文件/目录条目。 */
export interface SshFileEntry {
  /** 文件名（软链的 ` -> target` 后缀已在服务端拆到 `linkTarget`，不含在此）。 */
  name: string;
  /** 是否为目录。 */
  isDir: boolean;
  /** 字节大小（目录为 0）。 */
  size: number;
  /** 修改时间（Unix 秒）。 */
  mtime: number;
  /** 是否为软链接。 */
  isSymlink: boolean;
  /**
   * 软链目标原文（readlink 结果，可能是相对路径）。仅 `isSymlink` 时可能有值；
   * 解析失败/旧路径（`ls` 解析）缺省时为 undefined。
   */
  linkTarget?: string | null;
  /**
   * 软链目标是否为目录。russh 路径用跟随软链的 STAT 探测；旧 `ls` 路径不补
   * （恒 false）——软链到目录时点击不会进入，需点目标名或其父目录。
   */
  linkTargetIsDir?: boolean;
  /**
   * 属主 uid / 属组 gid / 权限位（`0o7777`，服务端已剥掉 `S_IF*` 类型位）。
   *
   * `null`/缺省 = 服务器没给（异常 SFTP 实现）：前端据此**放弃预判**而不是猜，
   * 猜会把能读的文件标成「你不可读」。软链报的是**链接本身**的归属（lstat 语义）。
   */
  uid?: number | null;
  gid?: number | null;
  mode?: number | null;
}

/**
 * `ssh_file_viewer` 返回：远端当前登录身份。
 *
 * 文件面板用它把 `SshFileEntry` 的 `uid/gid/mode` 一比，预标出「你不可读」的条目。
 * 判定函数见 `lib/utils.ts` 的 `canReadEntry`（纯函数，可单测）。
 */
export interface RemoteViewer {
  uid: number;
  gid: number;
  /** 附加组（`id -G`，通常含主组）。 */
  groups: number[];
}

/* ─── 模型中转（P1）────────────────────────────────────────────────────
 *
 * 字段名与 Rust 侧一一对应，都是 camelCase（`RelaySnapshot` / `ProviderView` /
 * `RelayLogEntry` / `RelayStats` 全部带 `rename_all = "camelCase"`）。
 * 唯一例外是**没有**对应的原始配置：快照不回传 `RelaySettings`，
 * 表单要的值都在 provider / tiers 里（避免 snake_case 与 camelCase 两套字段名并存）。
 */

export interface RelayTierView {
  tier: "default" | "haiku" | "opus";
  /** 远端要填的映射名。只由档位决定，与上游真名无关。 */
  alias: string;
  /** 客户端要注入的环境变量名。 */
  envVar: string;
  /** 上游真名。未配置时为空串。 */
  upstreamModel: string;
  configured: boolean;
}

export interface RelayProfile {
  id: string;
  label: string;
  /** 上游协议方言。`openai` 需要中转做协议转换。 */
  dialect: "anthropic" | "openai";
  /** 只填域名时后端补的路径段（`/anthropic` 这类）。 */
  endpointHint: string;
  /** 选中该厂商时预填的主机名（不含 scheme）。空 = 不预填。 */
  defaultHost: string;
  /** 预设鉴权头形态。 */
  auth: "x-api-key" | "bearer";
  /** 探测失败时的模型候选，不是白名单。 */
  models: string[];
  note: string;
}

export interface RelayProviderView {
  id?: string;
  name: string;
  baseUrl: string;
  /** 掩码形态。完整密钥不下发前端——界面不需要它就能完成全部操作。 */
  apiKeyMasked: string;
  hasApiKey: boolean;
  kind: string;
  /** 用户显式选的厂商；空串 = 跟随地址自动识别。 */
  profileId: string;
  /** 实际生效的厂商（显式选择或推断结果）。 */
  resolvedProfileId: string;
  profileLabel: string;
  dialect: "anthropic" | "openai";
  /** 鉴权头形态。字符串与 Rust `AuthStyle::as_str()` 一致：`x-api-key` / `bearer`。 */
  authStyle: "x-api-key" | "bearer";
  maxTokensLimit: number | null;
  foldToolBlocks: boolean;
  /** `\0` 归一化：`null` = 跟随厂商画像。 */
  normalizeToolPatterns: boolean | null;
  /** 三格是否齐。 */
  configured: boolean;
  /** 缺哪一格。 */
  missing: "baseUrl" | "apiKey" | "model" | null;
}

export type RelayFailureStage = "clientSource" | "clientToken" | "clientBlocked" | "request";

/** 与 Rust `relay::model_rewrite::ModelRewrite` 一一对应。 */
export type RelayModelRewrite = "rewritten" | "not_message_start" | "no_model" | "too_large" | "unparsable";

export interface RelayClientResult {
  status: number;
  requestId?: string | null;
  failureStage?: RelayFailureStage | null;
  failed: boolean;
}

export interface RelayLogEntry {
  id: number;
  requestId?: string | null;
  /** UTC 毫秒，界面按本地时区显示。 */
  tsMs: number;
  source: string;
  clientModel: string;
  tier: string;
  upstreamModel: string;
  upstreamProvider?: string | null;
  upstreamKey?: string | null;
  upstreamConfigId?: string | null;
  upstreamConfigName?: string | null;
  failureStage?: RelayFailureStage | null;
  reportedModel?: string | null;
  /** 响应里回填给客户端的模型名（正常等于 clientModel）。 */
  responseModel?: string | null;
  /**
   * 模型名回填的结果。`null` = 这条路径不需要回填。
   *
   * 非 `rewritten` 的都是降级：客户端看到了上游真名。以前这种降级是静默的，
   * 于是「为什么这次又是真实名」永远查不出来。
   */
  modelRewrite?: RelayModelRewrite | null;
  /** 上游自报的名字与请求名/上游名都对不上——上游换了模型。 */
  modelMismatch?: boolean;
  usage?: RelayTokenUsage | null;
  usageCollectionIssue?: "responseTooLarge" | "unsupportedEncoding" | null;
  /** 该档未配置、请求落到了 default。 */
  fellBack: boolean;
  via: string;
  /** `fold` / `strip_suffix` / `clamp` / `pattern` 或组合。 */
  rewrite: string | null;
  /** 折叠摘要，含 `messages[i].content[j]` 路径。 */
  foldSummary: string | null;
  /** 工具 schema 正则归一化摘要（`\0` → `\x00`），含 `tools[i]` 路径。 */
  schemaSummary: string | null;
  sanitized: boolean;
  status: number | null;
  firstByteMs: number | null;
  totalMs: number | null;
  bytesIn: number | null;
  bytesOut: number | null;
  error: string | null;
  /** 上游 4xx/5xx 的响应体原文（截断到 4KB）。定位 400 的唯一线索。 */
  upstreamError?: string | null;
  path: string;
}

export interface RelayTokenUsage {
  input: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number | null;
  partial: boolean;
}

export interface RelayTierHit {
  tier: string;
  count: number;
  fellBack: number;
}

export interface RelayStats {
  todayRequests: number;
  todayFolded: number;
  todayErrors: number;
  todayErrorRate: number;
  firstByteP50Ms: number | null;
  firstByteP95Ms: number | null;
  avgTotalMs: number | null;
  tierHits: RelayTierHit[];
  lastError: string | null;
  lastErrorAtMs: number | null;
  inFlight: number;
}

export interface RelaySnapshot {
  running: boolean;
  /** 实际监听地址，如 `127.0.0.1:4100`。 */
  addr: string | null;
  uptimeSecs: number | null;
  clientVerified?: boolean;
  latestClientStatus?: number | null;
  latestClientResult?: RelayClientResult | null;
  listenHost: string;
  port: number;
  tokenMasked: string;
  /** 完整令牌。界面自己 mask，但要能复制（与 MCP token 一致）。 */
  token: string;
  stats: RelayStats;
  /** 最近若干条，新的在前。 */
  recent: RelayLogEntry[];
  provider: RelayProviderView | null;
  providers?: RelayProviderConfig[];
  tiers: RelayTierView[];
  /** 可选厂商画像（后端静态表，随快照下发）。 */
  profiles: RelayProfile[];
}

export interface RelayProviderConfig {
  provider: RelayProviderView;
  tiers: RelayTierView[];
}

export type RelayProviderChange =
  | { action: "save"; id?: string; name: string; patch: Record<string, unknown> }
  | { action: "activate" | "remove"; id: string };

export interface RelayProviderResult {
  id: string;
  snapshot: RelaySnapshot;
}

export interface RelaySaveResult {
  ok: boolean;
  configured: boolean;
  missing: string | null;
  restartRequired: boolean;
  warnings: string[];
}

/** `relay_deploy_config` 返回：部署到远端用户家目录的结果（camelCase）。 */
export interface RelayDeployResult {
  baseUrl: string;
  /** 远端写入的配置文件绝对路径。 */
  file: string;
  /** 远端连接用户的家目录。 */
  home: string;
  /** 探测/指定的 claude 服务账号（空 = 未探测到）。 */
  serviceAccount: string;
  /** 对齐后的 claude-own alias 行。 */
  alias: string;
  /** 实际写入的 own-model.json 内容。 */
  configJson: string;
}

/** `relay_last_deploy` 返回：上次成功部署的地址与连接（漂移检测用）。 */
export interface RelayLastDeploy {
  url: string;
  connectionId: string;
  serviceAccount?: string | null;
  model?: string | null;
  file?: string | null;
}

export interface RelayEnabledResult {
  enabled: boolean;
  addr: string | null;
  /** 启用失败的原因（端口被占等）。此时 enabled 仍为 true。 */
  error: string | null;
}

export interface RelayProbeOutcome {
  status: number;
  ok: boolean;
  firstByteMs: number | null;
  totalMs: number;
  errorHead: string | null;
  /** 用 x-api-key 失败、换 Bearer 成功了。 */
  switchedAuth: string | null;
}
