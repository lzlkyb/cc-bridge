import { shouldOpenCommandPalette } from "./lib/terminalKeyRouting";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState, useCallback, useMemo, lazy, Suspense } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "./lib/tauri";
import { listen } from "@tauri-apps/api/event";
import { BrowserSiteRequestDialog } from "./components/BrowserSiteRequestDialog";
import type { StatusResponse, StaticStatus } from "./lib/types";
import { selectStaticStatus } from "./lib/statusSnapshot";
import { APP_INFO, CHANGELOG } from "./lib/about";
import {
  getLastSeenVersion,
  setLastSeenVersion,
  countUnreadVersions,
  isEditableTarget,
  shouldShowOnboarding,
} from "./lib/utils";
import type { SettingsSection } from "./lib/settingsSections";
import { SETTINGS_CATEGORIES } from "./lib/settingsCategories";
import { settingsSectionForAnchor } from "./lib/settingsNavigation";
import { transitionPage } from "./lib/pageTransition";
import { isMacRuntime, isWindows } from "./lib/platform";
import { watchMacWindowChrome } from "./lib/macWindowChrome";
import { Header } from "./components/layout/Header";
import { SideNav, visibleNav } from "./components/layout/SideNav";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useAppHiddenFlag } from "./hooks/useAppHiddenFlag";
import { useIpSedCopy } from "./hooks/useIpSedCopy";
import { useStableConnectSnapshot } from "./hooks/useStableConnectSnapshot";
import { currentConnection } from "./lib/connectionAccess";
import { CurrentConnectionProvider } from "./hooks/useCurrentConnection";
import { CurrentConnectionAlert } from "./components/layout/CurrentConnectionAlert";
import { useWindowSizePersistence } from "./hooks/useWindowSizePersistence";
import { useScrollActivity } from "./hooks/useScrollActivity";
import { usePageInertia } from "./hooks/usePageInertia";
import { useAppHidden } from "./lib/appVisibility";
import { Button } from "./components/ui/button";
import { Tabs, TabsContent } from "./components/ui/tabs";
import { ToastProvider, useToast, toast } from "./components/ui/toast";
import { ActionCard } from "./components/ui/notice";
import { ConnectTab } from "./components/tabs/ConnectTab";
import { TabFallback } from "./components/layout/TabFallback";
// 非首屏 Tab 懒加载：减小首屏 JS，切到对应 Tab 时才加载（fallback 用骨架屏）。
// 2026-11-06：import 抽成具名函数，首屏空闲 1.5s 后统一预取（见 AppContent 里的
// prefetch effect）。本地 chunk 都只有几十 KB，预取后切 Tab 基本不再出现 fallback ——
// 骨架画得再准也只是兜底，能不出就不出。
const importSecurity = () => import("./components/tabs/SecurityTab").then((m) => ({ default: m.SecurityTab }));
const importSettings = () => import("./components/tabs/SettingsTab").then((m) => ({ default: m.SettingsTab }));
const importLog = () => import("./components/tabs/LogTab").then((m) => ({ default: m.LogTab }));
const importTerminal = () => import("./components/tabs/TerminalTab").then((m) => ({ default: m.TerminalTab }));
// 实验功能（2026-10-24）：CC 对话页。懒加载，未进入本页的用户不承担这部分体积。
const importCcGui = () => import("./components/tabs/CcGuiTab").then((m) => ({ default: m.CcGuiTab }));
// 模型中转（2026-11-23）：默认关闭的功能，只在开关打开时才预取 —— 见下方 prefetch effect。
const importRelay = () => import("./components/relay/RelayTab").then((m) => ({ default: m.RelayTab }));

const SecurityTab = lazy(importSecurity);
const SettingsTab = lazy(importSettings);
const LogTab = lazy(importLog);
const TerminalTab = lazy(importTerminal);
const CcGuiTab = lazy(importCcGui);
const RelayTab = lazy(importRelay);
import { OnboardingGuide, isOnboardingDone } from "./components/modals/OnboardingGuide";
import { CommandPalette } from "./components/modals/CommandPalette";
import { ShortcutSheet } from "./components/modals/ShortcutSheet";
import { UpgradeWelcomeBar } from "./components/update/UpgradeWelcomeBar";
import { MobileBridge } from "./components/mobile-bridge/MobileBridge";
import "./terminal-workspace.css";
import "./mac-window-chrome.css";
import "./connection-access.css";
import "./mobile-bridge.css";

function AppContent() {
  useEffect(() => {
    if (!isMacRuntime(navigator.userAgent)) return;
    try {
      return watchMacWindowChrome(getCurrentWindow());
    } catch {
      return;
    }
  }, []);
  // 窗口收进托盘/最小化时给 <html> 打 data-app-hidden，暂停循环动效。
  // WebView2 不会自己为隐藏窗口节流动画，实测不做这事会白烧约 0.6 个 CPU 核。
  useAppHiddenFlag();
  // 窗口尺寸持久化：启动恢复上次尺寸 + resize 防抖落盘（纯前端方案）
  useWindowSizePersistence();
  useEffect(() => {
    if (!isMacRuntime(navigator.userAgent)) return;
    const unlisten = listen("app:mac-window-transition-delayed", () => {
      toast("全屏切换耗时较长，可再次点击重试。", "info");
    });
    void unlisten.catch(() => {});
    return () => { void unlisten.then((stop) => stop()).catch(() => {}); };
  }, []);
  usePageInertia();
  // 窗口不可见时停掉全部定时轮询（本层 5s / 日志 10s / 防火墙 30s / 后台命令 3s）。
  // 最重的是本层：`get_status` 里带一次可达性探针（真开 TCP 连接，200ms 超时）。
  const appHidden = useAppHidden();

  // 分层订阅：本层只要「剔掉高频字段」的部分，使其引用在 uptime/stats 变化时保持稳定，
  // 下游 `memo(Header)` / `memo(ConnectTab)` 才真正生效（否则顶层引用每 5s 必换，memo 形同虚设）。
  // 实时数字由唯一需要它们的 ConnectHero 自己订阅同一个 queryKey（共享缓存，不多发请求）。
  const { data: status, refetch: refetchStatus, isError: statusError } = useQuery<
    StatusResponse,
    Error,
    StaticStatus
  >({
    queryKey: ["status"],
    queryFn: () => invoke<StatusResponse>("get_status"),
    refetchInterval: appHidden ? false : 5000,
    select: selectStaticStatus,
  });

  // 从隐藏恢复到可见时立即补一次，而不是干等下一个 5s 周期（否则刚打开窗口
  // 看到的是旧数据）。用 ref 做跃迁检测：只在 hidden → visible 那一刻刷，
  // 首次挂载（appHidden 本就是 false）不重复发请求。
  const wasHiddenRef = useRef(false);
  const stableSnapshot = useStableConnectSnapshot(status);
  const access = currentConnection(status, stableSnapshot.data);
  const stableActive = access?.method === "stable";
  useEffect(() => {
    if (wasHiddenRef.current && !appHidden) void refetchStatus();
    wasHiddenRef.current = appHidden;
  }, [appHidden, refetchStatus]);

  // IP 选择状态提升到 App 层，避免切 Tab 时 ConnectTab 卸载导致选中丢失
  const [selectedIp, setSelectedIp] = useState<string>("");

  // 保留用户点选后的更新入口；复制只收起本次提示，远端是否更新由接入摘要独立表达。
  const [ipResolvedByUser, setIpResolvedByUser] = useState(false);

  // 方案 R: 用户点关闭后「本次会话忽略此 IP 变化提示」的中间态（App 层提升）。
  const [ipChangeDismissed, setIpChangeDismissed] = useState(false);

  // 应用重启后用上次确认过的 IP 回填，避免每次都从空开始
  useEffect(() => {
    if (!selectedIp && status?.lastSelectedIp) {
      setSelectedIp(status.lastSelectedIp);
    }
  }, [status?.lastSelectedIp, selectedIp]);

  const queryClient = useQueryClient();

  // 保存直连候选；自动预选不确认旧地址已经更新，隧道模式不推进直连基线。
  // useCallback 稳定化：供链路状态跃迁 effect 安全引用，避免每次渲染重建导致 effect 误触发
  // byUser: 用户主动点选(默认 true)时置 ipResolvedByUser，保持 banner+sed 可见；
  //         S4 自动恢复(false)不置位，避免网络恢复后误弹 sed banner。
  // 🔴 弹横幅的判据（审查 B9 修订，2026-10-18）：原 B9 闸门 `byUser && ipChanged`
  // 误伤了「在两个都存活的 IP 之间切换」——后端 ip_changed 只判「旧 IP 已从网卡消失」，
  // 活 IP 互切永远不触发，导致用户点新地址后不再出现「复制命令」横幅（v2.9.1 有）。
  // 正确语义：**存在上次确认过的地址基线、且这次点的不是它**，远端就可能还指着旧地址，
  // sed 命令就有价值 → 弹；首装第一次选（无基线，含引导页）→ 静默，B9 的原始目的保留；
  // 重复点同一 IP → 不弹。自动预选 / S4 恢复走 byUser=false，不经过此闸门。
  // 用 ref 读最新值：status 每 5s 轮询换对象，写进 deps 会让本回调不停重建。
  const ipChangedRef = useRef(false);
  useEffect(() => {
    ipChangedRef.current = !!status?.ipChanged || access?.state === "ip-changed";
  }, [status?.ipChanged, access?.state]);
  const lastSelectedIpRef = useRef<string | null>(null);
  useEffect(() => {
    lastSelectedIpRef.current = status?.lastSelectedIp ?? null;
  }, [status?.lastSelectedIp]);
  const ipSelectionRef = useRef({ tunnel: stableActive, ips: status?.lanIps ?? [], host: status?.host });
  ipSelectionRef.current = { tunnel: stableActive, ips: status?.lanIps ?? [], host: status?.host };
  const handleSelectIp = useCallback((ip: string, byUser = true) => {
    const current = ipSelectionRef.current;
    if (current.tunnel || !ip || (!current.ips.includes(ip) && ip !== current.host)) return;
    setSelectedIp(ip);
    // An automatic candidate must not acknowledge a lost address used by an existing direct setup.
    if (!byUser && lastSelectedIpRef.current && lastSelectedIpRef.current !== ip) return;
    // 用户换候选后将挂起命令撤回横幅，方便核对新地址；这不代表远端已更新。
    if (byUser && (ipChangedRef.current || (!!lastSelectedIpRef.current && lastSelectedIpRef.current !== ip))) {
      setIpResolvedByUser(true);
      setPendingCmd(null);
    }
    invoke("set_selected_ip", { ip })
      .then(async () => {
        // 丢弃写盘前的在途快照，再读取后台摘要；不在前端把地址告警乐观清除。
        await queryClient.cancelQueries({ queryKey: ["status"] });
        await queryClient.invalidateQueries({ queryKey: ["status"] });
      })
      // O3: 原 .catch(() => {}) 会静默吞掉写入失败,导致"标记已处理"无效却无提示
      .catch((e) => toast(`保存选中 IP 失败：${e}`, "error"));
  }, [queryClient]);

  // 复制成功只结束本次挂起反馈；后台仍保留原地址与待验证状态。
  // 挂起胶囊（2026-10-17 方案 A）：胶囊复制成功也走这里收口（绿态 1.4s 淡出后卸载）。
  const handleSedResolved = useCallback(() => {
    setIpResolvedByUser(false);
    setPendingCmd(null);
  }, []);

  // 挂起命令（2026-10-17 方案 A，design/2026-10-17-倒计时归零挂起胶囊-设计稿.html）：
  // IP 横幅 60s 倒计时归零且用户还没复制 → 命令升级为顶栏挂起胶囊（Header 中段），
  // 跨页可见、点一下复制；细条收起（内容区零占用）。清除时机全部收口在下面三个
  // 回调 + ipChanged 重新变 true 的 effect：复制成功 / 重选 IP / 忽略 / IP 再变。
  const [pendingCmd, setPendingCmd] = useState<{ ip: string; cmd: string } | null>(null);
  const handleSuspendCmd = useCallback((p: { ip: string; cmd: string }) => setPendingCmd(p), []);
  useEffect(() => { setPendingCmd(null); }, [access?.targetKey, stableActive]);

  // 「复制 IP 替换命令」的全局入口（S3 横幅用，2026-10-17）：托盘同款 Rust 生成，
  // 关掉连接页 banner / 人在终端页时也能复制，不用再回连接页。
  const copyIpSed = useIpSedCopy(handleSedResolved, status);

  // 方案 R: 用户点关闭后仅本次会话隐藏 banner。当出现「新的」地址变化(false→true)时
  // 自动解除隐藏,避免关一次就永久屏蔽后续变化;停留为 true 的轮询不会重复触发重置。
  // 挂起胶囊：IP 重新变化 = 旧命令作废（新 IP 需要新命令），一并清除。
  useEffect(() => {
    if (status?.ipChanged || access?.state === "ip-changed") {
      setIpChangeDismissed(false);
      setPendingCmd(null);
    }
  }, [status?.ipChanged, access?.state, access?.targetKey]);
  const handleDismissIpChange = useCallback(() => {
    setIpChangeDismissed(true);
    setPendingCmd(null);
  }, []);


  // 首次使用引导（判定收口在 shouldShowOnboarding：不只看 localStorage 标记，见其注释）
  const [showOnboarding, setShowOnboarding] = useState(false);
  useEffect(() => {
    if (status && shouldShowOnboarding(isOnboardingDone(), status.allowedRoots)) {
      setShowOnboarding(true);
    }
  }, [status]);
  // H3：重新查看引导（设置页 / 命令面板触发）——只打开弹窗，不清 localStorage。
  const openOnboarding = useCallback(() => setShowOnboarding(true), []);

  // 命令面板 (Ctrl+K)；快捷键速查层（? 键，非输入态）
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showShortcutSheet, setShowShortcutSheet] = useState(false);
  const [activeTab, setActiveTab] = useState("connect");

  // 分类页常驻，切换目录不丢失正在编辑的表单或终端会话。
  const [settingsActiveId, setSettingsActiveId] = useState<string>(SETTINGS_CATEGORIES[0].id);
  const handleScrollActivity = useScrollActivity(`${activeTab}/${settingsActiveId}`);
  // 目录项按平台过滤（防火墙卡仅 Windows），侧栏与 SettingsTab 共用同一份。
  const settingsSections = useMemo<SettingsSection[]>(
    () => SETTINGS_CATEGORIES.filter((s) => !s.windowsOnly || isWindows(status?.platform)),
    [status?.platform],
  );

  // 可见导航项（§4.9.3）：中转默认不可见，开关打开才出现。
  // 侧栏、命令面板、Ctrl+1~N 的边界全部吃这一份，三处不再各自引用全集 ——
  // 否则关掉开关后侧栏仍显示、快捷键导航到不存在的页、命令面板还能搜到它。
  // `relayEnabled` 未读到时是 undefined，按不可见处理（晚半秒出现可以，闪一下不行）。
  const navItems = useMemo(() => visibleNav(status?.relayEnabled), [status?.relayEnabled]);
  const handleSettingsSelect = useCallback((id: string, anchor?: string) => {
    setSettingsActiveId(id);
    setPendingAnchor({ anchor: anchor ?? id, nonce: Date.now() });
  }, []);

  // 侧栏形态（2026-10-14）：宽窗展开 200px，窄窗自动收成 56px 图标栏。
  // 看板最低可读宽度为 920px；加上侧栏与页面留白后，窄于 1160px 先收起侧栏，
  // 尽量把空间留给固定排列的卡片，而不是过早出现横向滚动。
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [terminalSidebarHost, setTerminalSidebarHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1160px)");
    const apply = () => setSideCollapsed(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  // 安全徽章点击带入的定位锚点（带 nonce 以便重复点击同一徽章也能重新触发高亮）
  const [pendingAnchor, setPendingAnchor] = useState<{ anchor: string; nonce: number } | null>(null);

  // 更新历史未读红点：记录上次看到的最新版本，与 CHANGELOG 最新版比较得出未读数；进「设置」即标记已读。
  const [lastSeen, setLastSeen] = useState<string | null>(() => getLastSeenVersion());
  // 未读基准：优先用「用户上次浏览的版本」，否则回退到「当前运行版本」。
  // 回退到运行版本可消除「软件已是最新版、却每次打开都红点」的问题（localStorage 为空或
  // 未持久化时，不再把全部历史版本算作未读）。
  // 首屏保护：status 尚未加载完成时不把"未知"误判为"全部未读"，避免启动即闪红点。
  const unreadCount = useMemo(
    () => {
      if (!status) return 0;
      return countUnreadVersions(CHANGELOG.map((e) => e.version), lastSeen ?? status.version ?? null);
    },
    [lastSeen, status],
  );
  // 更新历史引导：红点可点击 → 跳设置 + 自动展开关于卡片 + 滚动到更新历史。
  // token 自增作为「打开更新历史」信号，传给 SettingsTab→AboutGroup。
  const [changelogOpenToken, setChangelogOpenToken] = useState(0);

  const markChangelogSeen = useCallback(() => {
    const latest = CHANGELOG[0]?.version;
    if (latest) {
      setLastSeenVersion(latest);
      setLastSeen(latest);
    }
    // 问题 3 根因修复：看完已读即消费「自动展开更新历史」引导信号。
    // 否则 changelogOpenToken 残留 >0，下次进设置页（AboutGroup 重新挂载）即便无红点也会自动展开。
    setChangelogOpenToken(0);
  }, [setChangelogOpenToken]);

  // 进「设置」页即标记已读（持久化 lastSeen），与"自动展开更新历史"引导信号脱钩。
  // 修复"每次进软件设置 tab 都红点"：不再依赖 AboutGroup 停留 3 秒才写 lastSeen。
  const markSeenOnEnter = useCallback(() => {
    const latest = CHANGELOG[0]?.version;
    if (latest) {
      setLastSeenVersion(latest);
      setLastSeen(latest);
    }
  }, []);

  const handleNavigate = useCallback((tab: string, anchor?: string) => {
    const update = () => {
      setActiveTab(tab);
      // 进设置页即标记已读；仅当有未读（红点）时才自动展开「关于卡片/更新历史」引导。
      // 无红点时不展开，恢复"只有小红点才打开关于卡片"的行为。
      if (tab === "settings") {
        const section = anchor ? settingsSectionForAnchor(anchor) : undefined;
        if (section && settingsSections.some(s => s.id === section)) setSettingsActiveId(section);
        else if (!anchor && unreadCount > 0) {
          setSettingsActiveId("set-about");
          setChangelogOpenToken((t) => t + 1);
        }
        markSeenOnEnter();
      }
      setPendingAnchor(anchor ? { anchor, nonce: Date.now() } : null);
    };
    transitionPage(update, activeTab !== tab, activeTab === "terminal" || tab === "terminal" ? "fade" : "slide");
  }, [activeTab, markSeenOnEnter, unreadCount, settingsSections]);

  // 「返回工作区」回到离开设置前的那个工作区 tab（而不是硬编码 connect）。
  // 必须声明在 handleNavigate 之后（引用它）。
  // 只记**可见**的页：在设置里把中转关掉后，ref 若还指着「中转」，
  // 返回工作区就会回到一个已经不存在的页。
  const lastWorkspaceTabRef = useRef("connect");
  const visibleKeys = useMemo(() => new Set(navItems.map((item) => item.key)), [navItems]);
  useEffect(() => {
    if (activeTab !== "settings" && visibleKeys.has(activeTab)) lastWorkspaceTabRef.current = activeTab;
  }, [activeTab, visibleKeys]);
  const handleBackFromSettings = useCallback(() => {
    handleNavigate(lastWorkspaceTabRef.current);
  }, [handleNavigate]);

  // 当前页不在可见导航里（典型：在设置里关掉了中转）：退回上一次的工作区页，
  // 那一页若也已不可见（它就是中转）则落到第一项。
  // 不做这件事的后果是停在 `activeTab="relay"` 上，而那一页的 TabsContent 已经卸载 —— 白屏。
  useEffect(() => {
    if (activeTab === "settings" || visibleKeys.has(activeTab)) return;
    const fallback = visibleKeys.has(lastWorkspaceTabRef.current)
      ? lastWorkspaceTabRef.current
      : (navItems[0]?.key ?? "connect");
    handleNavigate(fallback);
  }, [activeTab, visibleKeys, navItems, handleNavigate]);

  // 开关由关变开的那一刻自动进入中转页（§4.9.4「开启」）：刚打开就是为了配它。
  //
  // 为什么这件事在 App 而不是设置页里做：点开关那一刻 status 还没刷新，`relayEnabled`
  // 仍是 false，设置页跳过去会被上面那条兜底立刻弹回连接页。等的是 status 自己翻成
  // true —— 同一帧里 `navItems` 也包含了中转，两边不会打架。
  // 冷启动时 before 是 undefined（不是 false），所以启动时不会抢走当前页。
  const prevRelayEnabled = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const enabled = status?.relayEnabled;
    const before = prevRelayEnabled.current;
    prevRelayEnabled.current = enabled;
    if (enabled === true && before === false) handleNavigate("relay");
  }, [status?.relayEnabled, handleNavigate]);

  // 全局键盘快捷键
  useEffect(() => {
    const openPalette = (e: KeyboardEvent) => {
      if (!shouldOpenCommandPalette(e)) return;
      // 终端聚焦时 Ctrl+K 交给程序，应用命令仍可从标题栏打开。
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) setShowCommandPalette(value => !value);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      const isCtrlOrMeta = e.ctrlKey || e.metaKey;
      // ?（Shift+/）速查快捷键。输入态让路 —— ? 在输入框里是普通字符。
      if (e.key === "?" && !isCtrlOrMeta && !e.altKey && !e.repeat && !isEditableTarget(e.target)) {
        e.preventDefault();
        setShowShortcutSheet((v) => !v);
      }
      // Ctrl+1~N 切工作区页（N = 可见项数量，随开关与导航项增减自动跟随）、Ctrl+, 打开设置
      //（桌面应用标准键位，mac 下 ⌘,）；设置排导航末位不占数字位（导航末位惯例，见 VS Code/Discord）。
      // 输入框/可编辑元素聚焦时不拦截，避免覆盖正常输入（如密码、命令参数）
      if (
        isCtrlOrMeta &&
        e.key >= "1" &&
        e.key <= String(navItems.length) &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault();
        // 复用同一份可见项，保证「侧栏展示顺序」与「快捷键顺序」永远一致
        const target = navItems[parseInt(e.key) - 1];
        if (target) handleNavigate(target.key);
      }
      // 走 handleNavigate 而非 setActiveTab：进设置需触发标已读/开更新历史的副作用
      if (isCtrlOrMeta && e.key === "," && !isEditableTarget(e.target)) {
        e.preventDefault();
        handleNavigate("settings");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keydown", openPalette, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keydown", openPalette, true);
    };
    // navItems 变了（中转开关）要重绑：闭包里读的是它的长度与第 N 项。
  }, [handleNavigate, navItems]);

  // 方案 C: 网络变化 / 切回窗口时主动刷新状态，确保连接页 IP 立即更新（不依赖 5s 轮询）。
  useEffect(() => {
    const refresh = () => refetchStatus();
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [refetchStatus]);

  // MCP 启停事件（后端在 start/stop/restart 时 emit，此前一直没人听）：即时刷新状态，
  // 不等下一个 5s 周期。5s 轮询保留 —— uptime 等实时字段仍靠它跳动（ConnectHero）。
  useEffect(() => {
    let un: (() => void) | undefined;
    let disposed = false;
    void listen("mcp-status-changed", () => void refetchStatus()).then((f) => {
      if (disposed) f();
      else un = f;
    });
    return () => {
      disposed = true;
      un?.();
    };
  }, [refetchStatus]);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const consume = async () => {
      if (disposed) return;
      try { if (await invoke<boolean>("take_connection_navigation") && !disposed) handleNavigate("connect", "connect-guide"); }
      catch (error) { if (!disposed) toast(`无法读取托盘定位请求：${error}`, "warning"); }
    };
    void listen("connection-access-navigation", () => void consume()).then(unlisten => {
      if (disposed) unlisten();
      else { stop = unlisten; void consume(); }
    }).catch(error => { if (!disposed) toast(`无法接收托盘定位操作：${error}`, "warning"); });
    return () => { disposed = true; stop?.(); };
  }, [handleNavigate]);

  // Native reminders should keep their one-shot navigation listener across tab changes.
  const storageNavigate = useRef(handleNavigate);
  storageNavigate.current = handleNavigate;
  useEffect(() => {
    let disposed = false;
    const stops: (() => void)[] = [];
    const openStorage = () => storageNavigate.current("settings", "set-storage");
    const consume = async () => {
      try { if (!disposed && await invoke<boolean>("take_storage_navigation") && !disposed) openStorage(); }
      catch { /* The storage page remains available from the settings and tray menus. */ }
    };
    const register = async (subscription: Promise<() => void>) => {
      const stop = await subscription;
      if (disposed) stop(); else stops.push(stop);
    };
    void register(listen("storage:navigate", () => void consume())).then(consume).catch(() => {});
    void register(listen<{ body: string }>("storage:alert", event => {
      if (!disposed) toast(event.payload.body, "warning", { label: "查看存储", onClick: openStorage }, 8000);
    })).catch(() => {});
    return () => { disposed = true; stops.forEach(stop => stop()); };
  }, []);

  // 闲时预取非首屏 Tab 的 chunk（2026-11-06，与 TabFallback 分档配套）。
  // 1.5s 已经过了首屏绘制与首帧骨架的交接，此时加载不抢资源；本地盘读几百 KB
  // 通常几十毫秒。预取后切 Tab 几乎不触发 Suspense —— 那才是「不闪」的根本解，
  // 骨架只是慢盘/冷启动时的兜底。失败不处理：真加载失败时 lazy 会重新 import 并抛出。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void importSecurity();
      void importSettings();
      void importLog();
      void importTerminal();
      void importCcGui();
      // 中转只在开关打开时预取：默认关闭意味着大多数用户永远看不到这一页，
      // 没必要让每个启动都多读一个 chunk。
      if (status?.relayEnabled) void importRelay();
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [status?.relayEnabled]);

  return (
    <ToastProvider>
    <CurrentConnectionProvider access={access}>
    {/* h-screen flex-col：外壳纵向排布，.app-shell（grid）撑满余下空间；
        顶栏与侧栏固定，仅内容区滚动（横向锁死、纵向可滚）。 */}
    {/* app-boot-fade：接替 index.html 里的首帧骨架屏时做一次很短的淡入，
        磨掉「骨架灰块 → 真实文字」那下硬切换。 */}
    <div data-app-hidden={appHidden || undefined} data-active-page={activeTab} className="app-boot-fade flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <Tabs value={activeTab} onValueChange={handleNavigate} className="app-shell">
        <SideNav
          activeTab={activeTab}
          onNavigate={handleNavigate}
          navItems={navItems}
          unreadCount={unreadCount}
          status={status}
          collapsed={sideCollapsed}
          footerTool={<MobileBridge collapsed={sideCollapsed} hidden={activeTab === "settings"} />}
          onTerminalSidebarReady={setTerminalSidebarHost}
          settingsSections={settingsSections}
          settingsActiveId={settingsActiveId}
          onSelectSection={handleSettingsSelect}
          onBackFromSettings={handleBackFromSettings}
        />
        <div className="app-main flex min-h-0 min-w-0 flex-col">
          <Header
            status={status}
            stableConnection={stableActive}
            onChanged={refetchStatus}
            onNavigate={handleNavigate}
            onOpenSearch={() => setShowCommandPalette(true)}
            collapsed={sideCollapsed}
            onToggleCollapse={() => setSideCollapsed((v) => !v)}
            pendingCmd={stableActive ? null : pendingCmd}
            onPendingResolved={handleSedResolved}
            onPendingDismiss={handleDismissIpChange}
          />
      {statusError && (
        <div className="shrink-0 px-5 pt-2">
          <ActionCard
            tone="destructive"
            title="与本地服务失联"
            summary={`无法获取状态，请检查 ${APP_INFO.name} 进程是否在运行。`}
          >
            <Button variant="outline" size="sm" className="h-6 px-2.5 text-xs" onClick={() => refetchStatus()}>
              重试
            </Button>
          </ActionCard>
        </div>
      )}
      {activeTab !== "connect" && <CurrentConnectionAlert status={status} onNavigate={handleNavigate}/>}
          <main className="app-main-content min-h-0 min-w-0 flex-1 overflow-hidden px-5 pb-5" data-page={activeTab} data-terminal={activeTab === "terminal" || undefined} onScrollCapture={handleScrollActivity}>
          <TabsContent value="connect" keepMounted className="page-scroll app-content-box h-full overflow-y-auto overflow-x-hidden">
            <ConnectTab status={status} onRefresh={refetchStatus} selectedIp={selectedIp} onSelectIp={handleSelectIp} ipResolvedByUser={ipResolvedByUser} onSedResolved={handleSedResolved} dismissed={ipChangeDismissed} onDismissIpChange={handleDismissIpChange} onNavigate={handleNavigate} pendingSuspended={!!pendingCmd} onSuspendCmd={handleSuspendCmd} onCopySed={copyIpSed} highlightAnchor={pendingAnchor}/>
          </TabsContent>
          <TabsContent value="security" keepMounted className="page-scroll h-full overflow-y-auto overflow-x-hidden">
            <Suspense fallback={<TabFallback kind="cards" />}>
              {/* highlightAnchor：安全概览 / 白名单目录等锚点（Header 徽章、命令面板、
                  HealthCard 胶囊、设置页安全卡跳转按钮都走这条链路定位高亮）。 */}
              <SecurityTab status={status} onSaved={refetchStatus} highlightAnchor={pendingAnchor} />
            </Suspense>
          </TabsContent>
          <TabsContent value="settings" keepMounted className="app-content-box h-full overflow-hidden">
            <Suspense fallback={<TabFallback kind="cards" />}>
              <SettingsTab status={status} onSaved={refetchStatus} highlightAnchor={pendingAnchor} unreadCount={unreadCount} onReopenOnboarding={openOnboarding} onMarkSeen={markChangelogSeen} changelogOpenToken={changelogOpenToken} sections={settingsSections} activeSection={settingsActiveId} onActiveSectionChange={setSettingsActiveId} onNavigate={handleNavigate} />
            </Suspense>
          </TabsContent>
          <TabsContent value="log" keepMounted className="h-full overflow-hidden">
            <Suspense fallback={<TabFallback kind="table" />}>
              {/* highlightAnchor 传同一份 pendingAnchor：本页只认 "perf"（展开性能面板）。
                  active 必须传：本页 keepMounted（切走不卸载），只有它能让日志页
                  在用户不在本页时关掉审计事件流与兜底轮询。 */}
              <LogTab highlightAnchor={pendingAnchor} active={activeTab === "log"} />
            </Suspense>
          </TabsContent>
          {/* 终端常驻挂载：切 app tab 用 CSS 隐藏而非卸载，保活 SSH 会话。
              避免 TabsContent 在 active!==value 时 return null 卸载 TerminalTab、
              导致前端 sessions state 丢失需重新连接。复用 TerminalTab 内部已验证的 display:none 模式。 */}
          {/* 手机会话操作的监听也在工作区内，首次访问前就必须挂载，不能只保活访问过的页面。 */}
          {/* ⚠️ `eager` 的代价：应用启动就挂载 TerminalTab，不是切到这一页才挂。
              所以 TerminalTab 里**不能**做「挂载即恢复会话 / 挂载即连远端」——那会变成
              一开机就连服务器。恢复只能由用户点横幅触发（`useSessionRestore`），
              连接只能由用户点条目触发。要加启动逻辑先回来看这一行。 */}
          <TabsContent value="terminal" keepMounted eager className="h-full overflow-hidden">
            <Suspense fallback={<TabFallback kind="blank" />}>
              <TerminalTab status={status} sidebarHost={terminalSidebarHost} sidebarCollapsed={sideCollapsed} onSidebarCollapsedChange={setSideCollapsed} onNavigate={handleNavigate} onChanged={refetchStatus}
                openRequest={activeTab === "terminal" ? pendingAnchor : null} />
            </Suspense>
          </TabsContent>
          {/* CC 对话页（实验）：独立页面，与终端并列。不挂 data-terminal，
              走普通页的 12px 顶部留白，终端的专用布局与保活逻辑一概不受影响。
              2026-10-25（3-1b 多会话）：这里也改常驻挂载。会话列表与「当前是哪一条」
              是前端状态，卸载就没了 —— 切去终端页再回来会只剩一条新会话，而其余
              那几条仍在 Rust 内存里、谁也够不着。Rust 侧本来就是真源（`cc_snapshot`
              可重放），所以常驻**只是**为了不丢侧栏列表，不是为了保活进程。 */}
          <TabsContent value="ccgui" keepMounted className="h-full overflow-hidden">
            <Suspense fallback={<TabFallback kind="split" />}>
              <CcGuiTab onNavigate={handleNavigate} />
            </Suspense>
          </TabsContent>
          {/* 模型中转：**不** keepMounted（§4.9.4）。离开这一页就整页卸载，
              2 秒轮询随之停掉；开着它却不在这一页时也不该在后台空转。
              代价是每次进来重新开始采样——指标卡的曲线从「采样中…」重新攒。 */}
          <TabsContent value="relay" className="page-scroll app-content-box h-full overflow-y-auto overflow-x-hidden">
            <Suspense fallback={<TabFallback kind="cards" />}>
              <RelayTab onNavigate={handleNavigate} />
            </Suspense>
          </TabsContent>
          </main>
        </div>
      </Tabs>

      {/* 首次使用引导 */}
      {showOnboarding && (
        <OnboardingGuide
          status={status}
          selectedIp={selectedIp}
          onSelectIp={handleSelectIp}
          onRefresh={refetchStatus}
          onClose={() => setShowOnboarding(false)}
        />
      )}

      {/* 命令面板 */}
      {showCommandPalette && (
        <CommandPalette
          onClose={() => setShowCommandPalette(false)}
          onNavigate={handleNavigate}
          navItems={navItems}
          status={status}
          onChanged={refetchStatus}
          onReopenOnboarding={openOnboarding}
        />
      )}

      {/* 快捷键速查层（? 键）：键位数据单一真源在 lib/shortcuts.ts */}
      <ShortcutSheet
        open={showShortcutSheet}
        onClose={() => setShowShortcutSheet(false)}
        platform={status?.platform}
      />

      {/* 升级后首启欢迎条（方案 D）：只在「版本号变了」的那次启动浮出一次，
          补上升级流程缺的那个「结束」。fixed 零占位，不挤压内容区。 */}
      <UpgradeWelcomeBar
        currentVersion={status?.version}
        onOpenHistory={() => handleNavigate("settings")}
      />

      {/* S3+S4: 链路状态跃迁监听（无 UI），弹 Toast + IP 自动恢复闭环 */}
      <LinkStateWatcher status={stableActive ? undefined : status} onReselectIp={handleSelectIp} />

      {/* 浏览器工具的网站授权弹窗；勾了「以后都允许」后刷新设置里的名单 */}
      <BrowserSiteRequestDialog onAlways={refetchStatus} />
    </div>
    </CurrentConnectionProvider>
    </ToastProvider>
  );
}

/** 探针采样确认次数：间隔 5s 的轮询下，连续 2 次 ≈ 10s 才判定「断了/通了」。 */
const CONFIRM_SAMPLES = 2;

/**
 * S3+S4: 追踪链路状态跃迁（断↔通），弹 Toast 并提供 IP 自动恢复闭环。
 * 必须渲染在 ToastProvider 内部才能使用 useToast。无 UI，仅处理副作用。
 */
function LinkStateWatcher({
  status,
  onReselectIp,
}: {
  status: StaticStatus | undefined;
  onReselectIp: (ip: string, byUser?: boolean) => void;
}) {
  const { toast } = useToast();
  const prevLinkDown = useRef<boolean | null>(null);
  // 🔴 探针滞回（审查 P2）：`remoteReachable` 是一次 200ms TCP 探测，一次抖动
  // 就会误报「远程连接已中断」，恢复时又误报「已恢复」并自动重选 IP。
  // 因此探针不可达要**连续 CONFIRM_SAMPLES 次采样**（约 10s）才算断；
  // 而 `ipChanged` 是确定信号（地址列表里真的没有它了），一次即可。
  const lastRawDown = useRef(false);
  const streak = useRef(0);
  useEffect(() => {
    if (!status) {
      prevLinkDown.current = null;
      lastRawDown.current = false;
      streak.current = 0;
      return;
    }
    // 服务没在跑：既不报中断也不报恢复，状态归零（避免下次启动误报）。
    if (!status.running) {
      prevLinkDown.current = null;
      lastRawDown.current = false;
      streak.current = 0;
      return;
    }
    // linkDown = 服务在跑，但地址变了或探针不通（远程连不回本机）
    const rawDown = !!status.ipChanged || status.remoteReachable === false;
    if (rawDown === lastRawDown.current) {
      streak.current += 1;
    } else {
      lastRawDown.current = rawDown;
      streak.current = 1;
    }
    // ipChanged 属确定信号，一次就够；只有探针抖动才要求连续确认。
    const need = status.ipChanged ? 1 : CONFIRM_SAMPLES;
    if (streak.current < need) return;

    const confirmed = rawDown;
    const wasDown = prevLinkDown.current;
    prevLinkDown.current = confirmed;
    if (wasDown === null || wasDown === confirmed) return;
    if (confirmed) {
      toast("本机直连地址暂不可用，请检查网络", "warning");
    } else {
      // 仅当服务仍在运行时，linkDown→false 才是真正的「网络恢复」；若 running=false
      // 则是用户主动停服，不应误报恢复、更不应自动重启用户刚停掉的服务。
      // S4: 链路由中断恢复（且服务仍在运行）。自动重新选中已记录的 IP。
      toast("本机地址已恢复，请在服务器验证接入", "success");
      if (status.lastSelectedIp) {
        // byUser=false: 自动恢复只更新选中/落盘，不触发 IP 变化 banner
        onReselectIp(status.lastSelectedIp, false);
      }
    }
  }, [status, toast, onReselectIp]);
  return null;
}

/** 懒加载 Tab 的占位骨架已抽到 components/layout/TabFallback.tsx（按页分档，
 *  2026-11-06）。此处只负责按 Tab 传档。 */

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
    </ErrorBoundary>
  );
}
