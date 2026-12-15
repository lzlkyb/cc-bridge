import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { invoke } from "../../lib/tauri";
import { shouldUpdateCloseReason } from "../../lib/terminalSessionPhase";
import { toast } from "../ui/toast";
import type { SshSessionRef } from "./TerminalConnectionItem";

const UNDO_MS = 8000;
interface Pending { session: SshSessionRef; index: number; timer: number }

/** 撤销期间保留同一终端节点；到期才卸载画布，在线会话同时断开。 */
export function useTabCloseUndo(
  patch: (fn: (prev: SshSessionRef[]) => SshSessionRef[]) => void,
  setActiveId: Dispatch<SetStateAction<string | null>>,
) {
  const pending = useRef(new Map<string, Pending>());
  const [retainedSessions, setRetainedSessions] = useState<SshSessionRef[]>([]);
  const publish = useCallback(() => setRetainedSessions([...pending.current.values()].map(e => e.session)), []);
  const release = useCallback((id: string) => {
    const entry = pending.current.get(id);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    pending.current.delete(id);
    publish();
    if (!entry.session.closedReason) void invoke("ssh_disconnect", { sessionId: id }).catch(() => {});
  }, [publish]);
  const undo = useCallback((id: string) => {
    const entry = pending.current.get(id);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    pending.current.delete(id);
    // 两个集合在同一次更新中移交同一 tabId，React 复用原 xterm 与完整缓冲。
    publish();
    patch(prev => {
      if (prev.some(s => s.tabId === entry.session.tabId)) return prev;
      const next = [...prev];
      next.splice(Math.min(entry.index, next.length), 0, { ...entry.session, splitOnly: undefined });
      return next;
    });
    setActiveId(entry.session.sessionId);
  }, [patch, publish, setActiveId]);
  const schedule = useCallback((session: SshSessionRef, index: number) => {
    const id = session.sessionId;
    const previous = pending.current.get(id);
    if (previous) window.clearTimeout(previous.timer);
    pending.current.set(id, { session, index, timer: window.setTimeout(() => release(id), UNDO_MS) });
    publish();
    const name = session.label || session.conn.name || session.conn.host;
    toast('已关闭 ' + name + ' · 原输出保留 8 秒', "info", { label: "撤销", onClick: () => undo(id) }, UNDO_MS);
  }, [publish, release, undo]);
  const markClosed = useCallback((id: string, reason: string) => {
    const entry = pending.current.get(id);
    if (!entry) return false;
    if (shouldUpdateCloseReason(entry.session.closedReason, reason)) {
      entry.session = { ...entry.session, closedReason: reason };
      publish();
    }
    return true;
  }, [publish]);
  const dropConnection = useCallback((connId: string) => {
    for (const [id, e] of pending.current) if (e.session.conn.id === connId) release(id);
  }, [release]);
  const liveCount = useCallback(() => [...pending.current.values()].filter(e => !e.session.closedReason).length, []);
  useEffect(() => {
    const map = pending.current;
    return () => {
      for (const [id, e] of map) {
        window.clearTimeout(e.timer);
        if (!e.session.closedReason) void invoke("ssh_disconnect", { sessionId: id }).catch(() => {});
      }
      map.clear();
    };
  }, []);
  return { schedule, undo, retainedSessions, markClosed, dropConnection, liveCount };
}
