import { useEffect, useRef, useState } from "react";
import {
  STATUSBAR_SKINS,
  formatUptime,
  shortenPath,
  type SegKind,
  type StatusbarSkin,
} from "../../lib/terminalStatusbar";
import {
  programStateLabel,
  programStateTitle,
  type ProgramState,
  type ProgramStatus,
} from "../../lib/terminalProgramStatus";
import type { IconName } from "../ui/icon";
import type { TerminalStatus, OscState } from "../../hooks/useTerminalOsc";
import { formatCmdDuration } from "../../lib/terminalCommandNav";
import type { TerminalPreset } from "../../lib/terminalTheme";
import type { Theme } from "../../lib/theme";
import type { SshConnection } from "../../lib/types";
import type { WheelOwner } from "../../lib/terminalScroll";
import { useAppHidden } from "../../lib/appVisibility";
import { useTerminalFontStack } from "../../hooks/useTerminalAppearance";
import { Seg } from "./StatusSeg";
import { WheelOwnerBadge } from "./WheelOwnerBadge";

interface Props {
  visible?: boolean;
  compact?: "pane" | "stacked";
  sessionId: string;
  conn: SshConnection;
  preset: TerminalPreset;
  mode: Theme;
  status: TerminalStatus;
  state: OscState;
  /**
   * 远端程序自报的运行状态（OSC 7501）。null = 远端没上报（非 Claude Code 或版本过旧）。
   * 只在 blocked/working/done/error 时显示，idle 与 clear 不出段。
   */
  agent?: ProgramStatus | null;
  /** 会话已断开。断开后冻结时长并显示「已断开」，不再展示远端探测提示。 */
  closed: boolean;
  /** 滚轮归属四态（hooks/useWheelGuide）。缺省 local：不出任何滚轮徽章（缺省态不占位）。 */
  owner?: WheelOwner;
  /** DEAD 态 ⚠ 徽章点击 → 打开救急面板。 */
  onDeadClick?: () => void;
  /** ⚠ 徽章 aria-expanded（面板开合状态在父级）。 */
  deadBadgeExpanded?: boolean;
  /** 翻转引导条收起后的「!」小徽章（点击重新展开）。 */
  tuiGuideHint?: boolean;
  onGuideHintClick?: () => void;
}

/**
 * 终端底部状态栏：单窗格显示完整信息，分屏时省略标题栏已有的主机名与会话时长。
 *
 * 显示哪些段由**有没有数据**决定，不由用户配置决定 —— 用户只选风格（产品决策：
 * 内置几套预设，不要求用户手写 TOML）。钩子没生效时自动降级到「连接名 + 会话时长 + 提示」，
 * 一行也不空，但绝不假装自己有远端信息。
 *
 * 断开态单独处理：closed 时冻结时长、显示「已断开」，不再把 OSC 探测的 hint 当成状态。
 *
 * WHY 段色走内联 style 而不是 CSS 类：四套风格 × 亮/暗 = 8 套 token，
 * 写成 CSS 类就得往 `index.css` 里塞 8 个选择器块，改一处要翻两个文件。
 * token 集中在 `lib/terminalStatusbar.ts`，这里只做「取 token → 贴样式」。
 */
export function TerminalStatusBar({
  visible = true,
  compact,
  sessionId,
  conn,
  preset,
  mode,
  status,
  state,
  agent,
  closed,
  owner,
  onDeadClick,
  deadBadgeExpanded,
  tuiGuideHint,
  onGuideHintClick,
}: Props) {
  const skin = STATUSBAR_SKINS[preset][mode];
  // 字体跟用户在设置里选的终端字体走。设在**容器**上而不是段样式里：
  // 段的内联 style 会盖掉继承值，只有放容器才能一处生效、Seg 与 Divider 一起跟随。
  const fontFamily = useTerminalFontStack();
  const uptime = useUptime(sessionId, closed, visible && !compact);
  const host = conn.name || conn.host;

  return (
    <div
      className="ssh-terminal-statusbar flex shrink-0 items-center overflow-hidden px-2 py-1 text-xs"
      data-compact={compact}
      // fontVariantNumeric 设在容器上与 fontFamily 同理：继承覆盖全部段，
      // cwd/branch/时长等数字变化时等宽数字位，不再左右横跳。
      style={{ ...skin.bar, fontFamily, fontVariantNumeric: "tabular-nums" }}
    >
      {/* 左：随远端信息增多而变长的段，空间不足时单独横向滚动（滚动条隐藏）。
          用 flex-1 + min-w-0 让它自适应，右侧关键段因此永不被挤出视口。 */}
      <div className="flex min-w-0 flex-1 items-center overflow-x-auto" style={{ scrollbarWidth: "none" }}>
        {!compact && <Seg skin={skin} kind="host" icon="server" title={`${conn.username}@${conn.host}:${conn.port}`} isFirst>
          {host}
        </Seg>}
        {/* 远端程序自报状态（OSC 7501）。紧跟主机名：左区空间不足时横向滚动，
            要紧的信息必须排在最前面才不会被滚出视口。断开后不再显示（会变成陈旧值）。 */}
        {!closed && <AgentSeg skin={skin} agent={agent} />}
        {/* 🔴 断开后这一整组必须收起：它们全是上个会话的**残留值**（不再更新），
            照常渲染等于告诉用户「cwd 在 /home/u、分支是 main、上一条命令失败退出码 2」，
            而他看到的其实是一个已经死掉的会话。断开的唯一真相是右侧的「已断开」。
            会话时长仍保留（本地可算、已冻结），那是「这个标签存在了多久」而非远端状态。 */}
        {!closed && (
          <>
            {status.cwd !== null && (
              <Seg skin={skin} kind="path" icon="folder" title={status.cwd}>
                {shortenPath(status.cwd)}
              </Seg>
            )}
            {status.branch !== null && (
              <Seg skin={skin} kind="git" icon="gitBranch" title="git 分支">
                {status.branch}
              </Seg>
            )}
            {/* Starship 默认行为：退出码只在失败时显示，成功不占位置。 */}
            {status.exitCode !== null && status.exitCode !== 0 && <ExitSeg skin={skin} code={status.exitCode} />}
            {/* 上一条命令耗时（OSC 133;A→D 配对）。会话时长是钟表时间，这个是「上一条跑了多久」——
                长命令挂后台时一眼看出它刚结束没有、跑了多久。 */}
            {formatCmdDuration(status.lastCmdMs) !== null && (
              <Seg skin={skin} kind="muted" icon="activity" title="上一条命令耗时（Ctrl+Shift+↑ 跳到它的输出起点）">
                {formatCmdDuration(status.lastCmdMs)}
              </Seg>
            )}
          </>
        )}
      </div>

      {/* 右：关键段（滚轮归属、会话时长、状态提示）锁定在最右，绝不被挤出视口。 */}
      <span className="ml-3 flex shrink-0 items-center gap-1">
        {!closed && (
          <WheelOwnerBadge
            skin={skin}
            owner={owner ?? "local"}
            deadBadgeExpanded={deadBadgeExpanded}
            onDeadClick={onDeadClick}
            guideHint={tuiGuideHint}
            onGuideHintClick={onGuideHintClick}
          />
        )}
        {!compact && <Seg skin={skin} kind="muted" icon="clock" title="会话时长">
          {formatUptime(uptime)}
        </Seg>}
        {closed ? (
          <Seg skin={skin} kind="exitBad" icon="alertTriangle" title="会话已断开">
            已断开
          </Seg>
        ) : (
          state !== "ready" && (
            <Seg skin={skin} kind="muted" icon="alertTriangle" title={HINT_TITLE[state]}>
              {HINT_TEXT[state]}
            </Seg>
          )
        )}
      </span>
    </div>
  );
}

/**
 * 非 ready 时右侧的提示文案。刻意区分「还没探到」「探过了但不支持」「终端没建好」，避免误导。
 *
 * pending 期间远端 ECHO 是关的（见 lib/terminalSttyDance.ts 舞步）：这段时间敲键屏上不会回显，
 * 只能靠这里告诉用户「在准备，稍等」，否则看起来就是「终端卡住了」。
 */
const HINT_TEXT: Record<OscState, string> = {
  pending: "正在准备远端环境…",
  ready: "",
  off: "远端探测已关闭",
  unsupported: "路径/git 不可用",
  skipped: "已跳过远端探测",
  termNotReady: "终端未就绪",
};

const HINT_TITLE: Record<OscState, string> = {
  pending:
    "正在判断远端 shell 类型并准备提示符钩子（约 1~2 秒）。这期间没有回显，你敲的键会先缓存、随后原样重放，不会丢也不会拼进准备命令",
  ready: "",
  off: "你在设置里关掉了远端提示符钩子，状态栏只显示本地可算的信息",
  unsupported: "远端不是 bash/zsh，或钩子未生效。终端本身不受影响",
  skipped: "你在准备阶段就开始输入了，于是本次会话跳过钩子注入以免打断你。终端与命令完全不受影响，重连后会重试",
  termNotReady: "终端组件尚未初始化，远端信息暂不可用。终端本身不受影响",
};

function ExitSeg({ skin, code }: { skin: StatusbarSkin; code: number }) {
  return (
    <Seg skin={skin} kind="exitBad" title="上一条命令失败">
      {skin.icons ? `✘ ${code}` : `exit ${code}`}
    </Seg>
  );
}

/**
 * 远端程序状态段（OSC 7501）。文案为 null（idle / clear）或还没上报时不渲染——
 * 状态栏不能为了「有个段」而常驻一行无信息量的「就绪」。
 *
 * 段色刻意复用既有语义 token：blocked → warn（需要你动手，与滚轮故障同一套「要关注」语义）、
 * error → exitBad、done → exit、working → tui（纯信息色）。这样四套皮肤都不用改，
 * 也避免新造一个撞语义的色。⚠️ 不能把 working 也用成琥珀——那是 warn 的专属语义色。
 */
const AGENT_KIND: Record<ProgramState, SegKind> = {
  idle: "muted",
  working: "tui",
  done: "exit",
  blocked: "warn",
  error: "exitBad",
  clear: "muted",
};

const AGENT_ICON: Record<ProgramState, IconName> = {
  idle: "info",
  working: "spinner",
  done: "check",
  blocked: "pause",
  error: "alertTriangle",
  clear: "info",
};

function AgentSeg({ skin, agent }: { skin: StatusbarSkin; agent?: ProgramStatus | null }) {
  if (!agent) return null;
  const label = programStateLabel(agent);
  if (label === null) return null;
  return (
    <Seg
      skin={skin}
      kind={AGENT_KIND[agent.state]}
      icon={AGENT_ICON[agent.state]}
      title={programStateTitle(agent, label)}
    >
      {label}
    </Seg>
  );
}

/**
 * 会话时长（本地可算，钩子未生效时也能显示，是状态栏的保底信息）。
 *
 * 5 秒一跳：显示精度只到分钟/秒级，没必要每秒重渲染——多标签时每个终端都有一个定时器。
 *
 * 三个要点：
 * 1. 起点存模块级 Map（按 sessionId），组件重挂（切标签若改 unmount 复用）不会归零；
 * 2. 断开后冻结：closed 时停止计时并保持最后值，重连则从 0 重新计；
 * 3. 窗口不可见（收托盘 / 最小化）时停定时器，跟全项目其他轮询一致（v2.5.0 修过「后台刷新不停」）。
 */
// 会话起点（ms）：模块级，跨组件重挂稳定。条目数 ≈ 历史会话数，量级很小，不回收。
const SESSION_START = new Map<string, number>();

function useUptime(sessionId: string, closed: boolean, displayed: boolean): number {
  if (!SESSION_START.has(sessionId)) SESSION_START.set(sessionId, Date.now());
  const frozenRef = useRef<number | null>(null);
  const appHidden = useAppHidden();
  const paused = appHidden || !displayed;
  const [ms, setMs] = useState(() => Date.now() - (SESSION_START.get(sessionId) ?? Date.now()));

  useEffect(() => {
    if (closed) {
      // 冻结：保留最后显示值，不再随真实时间增长。
      frozenRef.current ??= Date.now() - (SESSION_START.get(sessionId) ?? Date.now());
      setMs(frozenRef.current);
      return;
    }
    // 从断开恢复：时长从 0 重新计。
    if (frozenRef.current !== null) {
      SESSION_START.set(sessionId, Date.now());
      frozenRef.current = null;
    }
    if (paused) return;
    const start = () => SESSION_START.get(sessionId) ?? Date.now();
    const tick = () => setMs(Date.now() - start());
    tick();
    const id = window.setInterval(tick, 5000);
    return () => clearInterval(id);
  }, [sessionId, closed, paused]);

  return ms;
}
