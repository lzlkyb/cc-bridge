import { useEffect, useRef } from "react";
import { invoke } from "../lib/tauri";
import type { TermTabMeta } from "../lib/terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 手机连接的会话上报：把「电脑上开着哪些 SSH 终端、各自在干什么」告诉 Rust 侧。
 *
 * 标签列表、连接状态、cwd、Claude Code 的 OSC 7501 状态都只在前端里，Rust 没有别的办法知道。
 * 这里是唯一的信息来源，所以只报事实、不出主意：怎么翻译成手机页上的文字是那边的事。
 *
 * 不是轮询。标签状态一变（断线、CC 进入「等你确认」、换了目录）才发，而且等 300 毫秒——
 * 这类变化常常一连串一起来（断网时三个标签同时掉线），等它们落定再发一次就够。
 * 与 Rust 侧 `mobile::sessions::SessionReport` 一一对应（serde camelCase），字段名不要单边改。
 */

/** 上报去抖。 */
export const REPORT_DEBOUNCE_MS = 300;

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
    const agent = metaBySession[session.sessionId]?.agent ?? null;
    return {
      id: session.tabId,
      connectionId: session.conn.id,
      sshSessionId: session.sessionId,
      label: labelOf(session),
      server: session.conn.name || session.conn.host,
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
  cwdBySession: Readonly<Record<string, string | null>>
): void {
  /** 上一次真正发出去的内容。一个字没变就不发——`metaBySession` 每次都是新对象，不能拿引用比。 */
  const sent = useRef("");

  useEffect(() => {
    const payload = JSON.stringify(mobileSessionsOf(sessions, metaBySession, cwdBySession));
    if (payload === sent.current) return;
    const timer = window.setTimeout(() => {
      sent.current = payload;
      // 手机连接没开时 Rust 侧只是留着这份快照，什么都不做；发不出去也不打扰任何人——
      // 下一次状态变化还会再发。
      void invoke("mobile_sessions_report", { sessions: JSON.parse(payload) }).catch(() => {});
    }, REPORT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [sessions, metaBySession, cwdBySession]);
}
