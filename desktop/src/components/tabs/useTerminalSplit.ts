import { toast } from "../ui/toast";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { SshConnection } from "../../lib/types";
import type { SshSessionRef } from "./TerminalConnectionItem";
import type { TerminalStartup, useSshSessions } from "./useSshSessions";
import { defaultSplitDirection, type PaneEdge, type SplitDirection } from "../../lib/terminalSplitLayout";
import { equalize, exchange, fits, insertPane, mapPanes, movePane, paneIds, removePane, resizeBranch, type Branch, type PaneTree } from "../../lib/terminalPaneTree";
import { useViewActive } from "../../lib/viewActivity";
import { isTypingInUi } from "../../lib/typingFocus";

export interface SplitInfo extends Branch { zoomedTabId?: string | null }
type Ssh = ReturnType<typeof useSshSessions>;

export function useTerminalSplit({ ssh, activeSession, areaRef }: { ssh: Ssh; activeSession: SshSessionRef | null; areaRef?: RefObject<HTMLElement | null> }) {
  const [splits, setSplits] = useState<Record<string, SplitInfo>>({});
  const viewActive = useViewActive();
  const current = useRef(splits);
  const pending = useRef(new Map<string, symbol>());
  const preferredDir = useRef<SplitDirection | null>(null);
  const host = activeSession?.tabId ?? "";
  const split = splits[host] ?? null;
  const put = useCallback((key: string, tree: PaneTree) => {
    const next = { ...current.current };
    if (typeof tree === "string") delete next[key];
    else next[key] = tree;
    current.current = next;
    setSplits(next);
  }, []);
  const closeSplit = (key: string) => {
    pending.current.delete(key);
    for (const id of paneIds(current.current[key] ?? key)) if (id && id !== key) ssh.releaseSplit(id);
    put(key, key);
  };
  const canAttach = (id: string) => !!host && id !== host && !current.current[id]
    && ssh.currentSessions().some(s => s.tabId === id && !s.splitOnly && !s.closedReason);
  const room = (tree: PaneTree) => {
    const area = areaRef?.current?.querySelector<HTMLElement>(".terminal-panes");
    return !area || !area.clientWidth || !area.clientHeight || fits(tree, area.clientWidth, area.clientHeight);
  };
  const attachTab = (id: string, edge: PaneEdge, target = host) => {
    const tree = current.current[host] ?? host;
    if (!canAttach(id) || !paneIds(tree).includes(target) || pending.current.has(host)) return;
    const next = insertPane(tree, target, id, edge);
    if (!room(next)) return;
    ssh.attachSplit(id);
    put(host, { ...next, zoomedTabId: null } as SplitInfo);
  };
  const placePane = (id: string, target: string, edge?: PaneEdge) => {
    if (!split || id === target || ![id, target].every(t => paneIds(split).includes(t))) return;
    const next = edge ? movePane(split, id, target, edge) : exchange(split, id, target);
    if (!edge || room(next)) put(host, { ...next, zoomedTabId: null } as SplitInfo);
  };
  const swapPanes = () => {
    if (split) put(host, { ...split, first: split.second, second: split.first });
  };

  // 拆出宿主时提升一个幸存窗格，其他会话仍归同一组，避免孤立的隐藏标签。
  const { releaseSplit } = ssh;
  const regroup = useCallback((key: string, tree: PaneTree) => {
    pending.current.delete(key);
    const ids = paneIds(tree).filter(Boolean);
    const owner = ids.includes(key) ? key : ids[0];
    put(key, key);
    if (owner && owner !== key) releaseSplit(owner);
    if (owner && ids.length > 1 && typeof tree !== "string") {
      const next: SplitInfo = { ...tree };
      if (next.zoomedTabId && !ids.includes(next.zoomedTabId)) next.zoomedTabId = null;
      put(owner, next);
    }
    return owner;
  }, [put, releaseSplit]);
  const detachPane = (id: string, activateDetached = true) => {
    if (!split || !paneIds(split).includes(id)) return;
    const tree = removePane(split, id);
    const owner = regroup(host, typeof tree === "string" ? tree : { ...tree, zoomedTabId: null } as SplitInfo);
    if (id !== host) ssh.releaseSplit(id);
    const next = ssh.currentSessions().find(s => s.tabId === (activateDetached ? id : owner));
    if (next) ssh.setActiveId(next.sessionId);
  };

  // 同组串行连接。用户在等待期间拆组时，迟到的连接要作为独立标签保留。
  const openSplit = async (conn: SshConnection, dir: SplitDirection, startup?: TerminalStartup, ratio = 50, before = false, target = host) => {
    const tree = current.current[host] ?? host;
    if (!host || pending.current.has(host) || !paneIds(tree).includes(target)) return;
    const edge = dir === "h" ? before ? "left" : "right" : before ? "top" : "bottom";
    if (!room(insertPane(tree, target, "", edge))) { toast("空间不足，请放大终端或换个分屏方向", "info"); return; }
    const token = Symbol();
    pending.current.set(host, token);
    if (typeof tree === "string") put(host, insertPane(tree, host, "", edge, ratio));
    const id = await ssh.connect(conn, { forSplit: true, startup });
    const latest = current.current[host];
    const valid = pending.current.get(host) === token;
    if (valid) pending.current.delete(host);
    if (!valid || !latest || !paneIds(latest).includes(target) || !ssh.currentSessions().some(s => s.tabId === host)) {
      if (id) ssh.releaseSplit(id);
      return;
    }
    if (!id) {
      if (typeof tree === "string") put(host, host);
      return;
    }
    const next = typeof tree === "string" ? mapPanes(latest, key => key || id) : insertPane(latest, target, id, edge, ratio);
    put(host, next);
    return id;
  };
  const toggleSplit = () => {
    if (!activeSession) return;
    if (current.current[host]) closeSplit(host);
    else void openSplit(activeSession.conn, preferredDir.current ?? defaultSplitDirection(areaRef?.current?.clientWidth ?? 0));
  };
  const setDirection = (dir: SplitDirection) => {
    if (!split) return;
    if (!room({ ...split, dir })) { toast("空间不足，无法切换分屏方向", "info"); return; }
    preferredDir.current = dir;
    put(host, { ...split, dir });
  };
  const setRatio = (ratio: number, path = "") => {
    const tree = current.current[host];
    if (tree) put(host, resizeBranch(tree, path, ratio));
  };
  const equalizeAll = () => { if (split) put(host, equalize(split)); };
  const toggleZoom = (id: string) => {
    if (split) put(host, { ...split, zoomedTabId: split.zoomedTabId === id ? null : id } as SplitInfo);
  };
  useEffect(() => {
    const live = new Set(ssh.sessions.map(s => s.tabId));
    for (const [key, tree] of Object.entries(current.current)) {
      const gone = paneIds(tree).filter(id => id && !live.has(id));
      if (gone.length) regroup(key, gone.reduce<PaneTree>(removePane, tree));
    }
  }, [ssh.sessions, regroup]);

  const toggleRef = useRef(toggleSplit);
  toggleRef.current = toggleSplit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Fixed fullscreen elements have no offsetParent, but still have a rendered rectangle.
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d" && viewActive && (!areaRef?.current || areaRef.current.getClientRects().length > 0)) {
        if (isTypingInUi()) return; // 正在输入控件里打字：不抢键（关分屏会释放副格会话）
        e.preventDefault(); e.stopPropagation(); toggleRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [areaRef, viewActive]);
  const findHost = (id: string) => Object.keys(current.current).find(key => key !== id && paneIds(current.current[key]).includes(id));
  const revealPane = (key: string, tab: string) => {
    const info = current.current[key];
    if (info?.zoomedTabId && info.zoomedTabId !== tab) put(key, { ...info, zoomedTabId: null } as SplitInfo);
  };
  return { split, openSplit, closeSplit, toggleSplit, setDirection, setRatio, toggleZoom, findHost, revealPane,
    canAttach, attachTab, placePane, detachPane, swapPanes, equalizeAll, busy: () => pending.current.has(host) };
}
