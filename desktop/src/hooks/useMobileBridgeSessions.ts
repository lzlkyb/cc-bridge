import { useEffect, useRef } from "react";
import { invoke } from "../lib/tauri";
import { reportUiError } from "../lib/uiErrorReport";
import { currentMobileStatus, subscribeMobileStatus } from "../lib/mobileExecutionState";
import type { TermTabMeta } from "../lib/terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 手机连接的会话上报：把「电脑上开着哪些 SSH 终端、各自在干什么」告诉 Rust 侧。
 *
 * 标签列表、连接状态、cwd、Claude Code 的 OSC 7501 状态都只在前端里，Rust 没有别的办法知道。
 * 这里是唯一的信息来源，所以只报事实、不出主意：怎么翻译成手机页上的文字是那边的事。
 * OSC 状态从同步状态表订阅，避免必须等 React 元数据 effect 才开始上报；无手机查看需求时不订阅。
 *
 * 不是轮询。内容变了才发，最多延迟 [`REPORT_THROTTLE_MS`] 就发一次。
 * 与 Rust 侧 `mobile::sessions::SessionReport` 一一对应（serde camelCase），字段名不要单边改。
 *
 * ## 🔴 为什么是节流而不是去抖（2026-12-06 实测）
 *
 * 去抖（每次变化都 `clearTimeout` 重排）在这里会**活锁**：
 * Claude Code 的 OSC 0/2 标题带转圈字符（`✳`/`✻`/`✽` 交替），约 100 ms 换一次，
 * 而当时 `sanitizeTitle` 不去掉转圈字符（2026-12-23 起已去掉）。于是 `metaBySession` 变成一个
 * **永不停止的脉冲源**，100 ms 的脉冲让 300 ms 的去抖窗口永远等不到——上报被饿死。
 *
 * 症状不是「少发几次」，而是**一份都发不出去**：手机上停在「终端刚挂载、CC 还没输出」
 * 的那份快照上（`title` / `agent` / `cwd` 全是 null），显示成「程序状态未知」；
 * 电脑上标签徽标却一直是好的（它读的是同一份 `metaBySession`，不需要经过上报）。
 *
 * 实测（真 setTimeout，5 秒窗口）：100 ms 脉冲 ≡ 去抖 5 秒发 0 次；同样条件换成节流发 3 次。
 */

/** 上报节流窗口：内容变化后最多延迟这么久就发一次，发的是当时最新的那份。 */
export const REPORT_THROTTLE_MS = 300;
export const REPORT_RETRY_MAX_MS = 10_000;

export interface MobileSessionAgent {
  state: string;
  kind: string | null;
  app: string | null;
  title: string | null;
  msg: string | null;
  progress: number | null;
  approvalId?: string;
}

export interface MobileSessionReport {
  /** 标签的稳定身份（重连不变）。手机页靠它指认一个会话。 */
  id: string;
  /** 连接的 ID：Rust 侧凭它找转录文件。不发给手机。 */
  connectionId: string;
  sshSessionId: string;
  label: string;
  server: string;
  /**
   * 远端程序经 OSC 0/2 上报的窗口标题（已净化、≤200 字），`null` = 这个终端没有标题。
   *
   * WHY 要报这个：电脑端标签页写的是「标签名 ▸ 标题」，标题才是「这个终端在干什么」
   * （Claude Code 会把对话名放进去）。只报标签名时，同一台机器开四个终端，手机列表里
   * 四条记录长得一模一样，只有「公司」两个字。
   */
  title: string | null;
  cwd: string | null;
  connected: boolean;
  /** Claude Code 自报的状态；`null` = 这个终端里没有程序在上报。 */
  agent: MobileSessionAgent | null;
}

/** 把标签列表折成要上报的那几项。纯函数：单测直接测它，钩子只管什么时候发。 */
export function mobileSessionsOf(
  sessions: readonly SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>,
  cwdBySession: Readonly<Record<string, string | null>>
): MobileSessionReport[] {
  /** 同一台机器开两个终端时两个标签同名，手机列表里分不清谁是谁——后面的带个序号。 */
  const seen = new Map<string, number>();
  const labelOf = (session: SshSessionRef) => {
    const base = session.label || session.conn.name || session.conn.host;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} ${n}`;
  };
  return sessions.map((session) => {
    const meta = metaBySession[session.sessionId];
    // OSC parsing updates this map synchronously; React metadata follows on the next render/effect.
    // 订阅通知会立即安排快照，这里再读一次实时值，避免序列化 effect 更新前的旧状态。
    const agent = currentMobileStatus(session.sessionId, meta?.agent ?? null);
    return {
      id: session.tabId,
      connectionId: session.conn.id,
      sshSessionId: session.sessionId,
      label: labelOf(session),
      server: session.conn.name || session.conn.host,
      title: meta?.title ?? null,
      cwd: cwdBySession[session.sessionId] ?? null,
      connected: !session.closedReason,
      // 只取要用的字段：bellAt、agentUnread 这些是标签栏自己的事。
      agent: agent && {
        state: agent.state,
        kind: agent.kind,
        app: agent.app,
        title: agent.title,
        msg: agent.msg,
        progress: agent.progress,
        ...(agent.approvalId ? { approvalId: agent.approvalId } : {})
      }
    };
  });
}

export function useMobileBridgeSessions(
  sessions: SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>,
  cwdBySession: Readonly<Record<string, string | null>>,
  active = true
): void {
  /** 上一次得到成功确认的内容。一个字没变就不发——`metaBySession` 每次都是新对象，不能拿引用比。 */
  const sent = useRef("");
  /**
   * 最新想发的内容。计时器到点时发的是**它**，而不是「设计时器那一刻」的那份——
   * 这也是取代去抖后仍然能「变化落定后发的就是最后一份」的原因。
   */
  const latest = useRef("");
  /**
   * 已排队的计时器。**非 null 期间一律不重置**——这一条就是不被高频变化饿死的关键。
   * 旧实现在每次依赖变化时都 `clearTimeout` 重排，等于把计时器交给了变化频率。
   */
  const timer = useRef<number | null>(null);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const retryDelay = useRef(REPORT_THROTTLE_MS);
  const source = useRef({ sessions, metaBySession, cwdBySession, active });
  source.current = { sessions, metaBySession, cwdBySession, active };
  /** 指向最近一次渲染的函数，计时器回调靠它读到最新的 `latest`（同 `onMetaRef` 的套路）。 */
  const flush = useRef<() => void>(() => undefined);
  const refreshLatest = useRef<() => void>(() => undefined);

  flush.current = () => {
    timer.current = null;
    const payload = latest.current;
    if (!payload || payload === sent.current || inFlight.current) return;
    const epoch = generation.current;
    inFlight.current = true;
    // 串行确认，防止旧快照覆盖新版；失败时即使内容不变也补发最新值。
    void invoke("mobile_sessions_report", { sessions: JSON.parse(payload) }).then(() => {
      if (generation.current !== epoch) return;
      sent.current = payload;
      retryDelay.current = REPORT_THROTTLE_MS;
    }, (err: unknown) => {
      if (generation.current !== epoch) return;
      sent.current = "";
      reportUiError("mobile-sessions-report", err);
      retryDelay.current = Math.min(retryDelay.current * 2, REPORT_RETRY_MAX_MS);
    }).then(() => {
      if (generation.current !== epoch) return;
      inFlight.current = false;
      if (latest.current !== sent.current) {
        timer.current = window.setTimeout(() => flush.current(), retryDelay.current);
      }
    });
  };

  refreshLatest.current = () => {
    const current = source.current;
    if (!current.active) return;
    latest.current = JSON.stringify(mobileSessionsOf(
      current.sessions, current.metaBySession, current.cwdBySession
    ));
    if (latest.current === sent.current || timer.current !== null || inFlight.current) return;
    timer.current = window.setTimeout(() => flush.current(), REPORT_THROTTLE_MS);
  };

  useEffect(() => {
    if (!active) {
      generation.current++;
      inFlight.current = false;
      retryDelay.current = REPORT_THROTTLE_MS;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      sent.current = "";
      latest.current = "";
      return;
    }
    refreshLatest.current();
    // ⚠️ 这里**刻意不返回 clearTimeout**：一清就等于退回旧实现，高频变化下永远轮不到它触发。
    // 组件卸载时的清理在下面单独一个 effect 里（语义和以前一致：还没发的就作废）。
  }, [sessions, metaBySession, cwdBySession, active]);

  useEffect(() => {
    if (!active) return;
    // 解析器先更新状态表，React 后续才传播标签元数据。手机查看时订阅并复用有界合并窗口。
    return subscribeMobileStatus(() => refreshLatest.current());
  }, [active]);

  // 这里**刻意没有**「定时把同一份再发一遍」的心跳。曾经的 10 秒重发治的是
  // 「invoke 回成功、Rust 却没落库」，但 `mobile_sessions_report` 里 `replace` 就是最后一步，
  // 任何失败都会让 invoke reject（走下面那条补发路径）——那个窗口不存在。
  // 手机侧又是 pull：每轮 `/api/state` 都取全量快照，本来就自带对账。
  // 定时重发的唯一效果是每 10 秒白花一次 IPC、白打一条日志，并把 `sessionRevision`
  // 刷成假变化（谁拿它判断「要不要重画」都永远失效不了）。要重推请先证明丢了哪一份。

  useEffect(
    () => () => {
      generation.current++;
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    },
    []
  );
}
