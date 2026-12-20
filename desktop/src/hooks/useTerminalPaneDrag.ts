import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import type { useTerminalSplit } from "../components/tabs/useTerminalSplit";
import type { useSshSessions } from "../components/tabs/useSshSessions";
import type { SshConnection } from "../lib/types";
import { getTerminal } from "../lib/terminalRegistry";
import { panePlacement, type PaneEdge } from "../lib/terminalSplitLayout";

type Source = "tab" | "pane" | "server";
import { fits, insertPane, movePane, paneLayout, type Box } from "../lib/terminalPaneTree";

type Drop = { target: "tabs" | "cancel" | "invalid" | "swap" | PaneEdge; message: string; box?: Box; id?: string };
const labels = { left: "左侧", right: "右侧", top: "上方", bottom: "下方" };
type Gesture = { pointer: number; x: number; y: number; source: Source; id: string; moved: boolean };

export function useTerminalPaneDrag(ssh: ReturnType<typeof useSshSessions>, ctl: ReturnType<typeof useTerminalSplit>,
  connections: SshConnection[], focus: (id: string) => void, blocked: boolean) {
  const drag = useRef<Gesture | null>(null);
  const suppress = useRef(false);
  const [preview, setTarget] = useState<Drop | null>(null);
  const cancel = () => { drag.current = null; setTarget(null); };
  useEffect(() => {
    cancel();
    const escape = (e: KeyboardEvent) => {
      if (drag.current && e.key === "Escape") {
        e.preventDefault(); e.stopImmediatePropagation(); cancel();
      }
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => { window.removeEventListener("keydown", escape, true); window.removeEventListener("blur", cancel); };
  }, [ssh.activeId, ctl.split, blocked]);

  // 在工作区捕获 React 事件，覆盖 portal 中的侧栏，避开终端选区、分隔条和原生文件拖放。
  function start(e: PointerEvent<HTMLElement>) {
    if (e.button !== 0 || drag.current) return;
    suppress.current = false;
    if (blocked || !ssh.activeId || !(e.target instanceof Element)) return;
    const el = e.target.closest<HTMLElement>("[data-pane-source]");
    if (!el || el.matches(":disabled")) return;
    const source = el.dataset.paneSource as Source, id = el.dataset.paneId;
    if (!id || (source === "pane" && !ctl.split)) return;
    // 捕获到原始节点，保持标签名的双击重命名事件目标。
    e.target.setPointerCapture(e.pointerId);
    drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, source, id, moved: false };
  }
  function destination(e: PointerEvent<HTMLElement>, d: Gesture): Drop | null {
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6) return null;
    d.moved = suppress.current = true;
    const { clientX, clientY, currentTarget } = e;
    const tabs = currentTarget.querySelector(".terminal-tabs-scroll")?.getBoundingClientRect();
    if (d.source === "pane" && tabs && clientX >= tabs.left && clientX <= tabs.right && clientY >= tabs.top && clientY <= tabs.bottom)
      return { target: "tabs", message: "拆回独立标签" };
    const rect = currentTarget.querySelector(".terminal-panes")?.getBoundingClientRect();
    const host = ssh.sessions.find(s => s.sessionId === ssh.activeId)?.tabId;
    if (!rect?.width || !rect.height || !host) return null;
    const { width, height } = rect;
    const tree = ctl.split ?? host;
    const px = clientX - rect.left, py = clientY - rect.top;
    if (px < 0 || px > width || py < 0 || py > height) return null;
    if (ctl.busy()) return { target: "invalid", message: "正在连接，请稍候" };
    if (ctl.split?.zoomedTabId) return { target: "invalid", message: "请先还原分屏" };
    if (d.source === "tab" && !ctl.canAttach(d.id)) return { target: "invalid", message: "请拖动独立会话" };
    for (const [id, box] of paneLayout(tree, width, height).panes) {
      const x = (px - box.left) / box.width, y = (py - box.top) / box.height;
      const min = Math.min(x, y, 1 - x, 1 - y);
      if (min < 0) continue;
      if (min > .3 && d.source === "pane" && d.id !== id) return { target: "swap", message: "交换窗格", id, box };
      if (min > .3 || (d.source === "pane" && d.id === id)) return { target: "cancel", message: "松开取消", box };
      const target = min === x ? "left" : min === 1 - x ? "right" : min === y ? "top" : "bottom";
      const key = d.source === "server" ? "" : d.id;
      const next = d.source === "pane" && ctl.split ? movePane(ctl.split, key, id, target) : insertPane(tree, id, key, target);
      if (!fits(next, width, height)) return { target: "invalid", message: "空间不足，请换个方向或放大窗口", box };
      const message = (d.source === "server" ? "新建会话 · " : "移至") + labels[target];
      return { target, message, id, box: paneLayout(next, width, height).panes.get(key) };
    }
    return null;
  }
  function move(e: PointerEvent<HTMLElement>) {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    // 落点没变就沿用原对象：每个 pointermove 都换新对象会让整个终端页跟着重渲染。
    const next = destination(e, d);
    setTarget(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }
  function finish(e: PointerEvent<HTMLElement>) {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    const drop = destination(e, d);
    cancel();
    if (!drop || drop.target === "invalid" || drop.target === "cancel") return;
    if (drop.target === "tabs") ctl.detachPane(d.id);
    else if (!drop.id) return;
    else if (d.source === "pane") ctl.placePane(d.id, drop.id, drop.target === "swap" ? undefined : drop.target);
    else if (drop.target === "swap") return;
    else if (d.source === "server") {
      const conn = connections.find(c => c.id === d.id);
      const { dir, secondaryFirst } = panePlacement(drop.target);
      if (conn) void ctl.openSplit(conn, dir, undefined, 50, secondaryFirst, drop.id);
      return;
    } else ctl.attachTab(d.id, drop.target, drop.id);
    focus(d.id);
    const session = ssh.currentSessions().find(s => s.tabId === d.id);
    if (session && !session.closedReason) requestAnimationFrame(() => getTerminal(session.sessionId)?.focus());
  }
  function suppressClick(e: MouseEvent) {
    if (suppress.current && e.detail) { e.preventDefault(); e.stopPropagation(); }
  }
  function interrupted(e: PointerEvent) { if (drag.current?.pointer === e.pointerId) cancel(); }
  return {
    handlers: { onPointerDownCapture: start, onPointerMoveCapture: move, onPointerUpCapture: finish,
      onPointerCancelCapture: interrupted, onLostPointerCapture: interrupted, onClickCapture: suppressClick, onDoubleClickCapture: suppressClick,
      "data-pane-detach": preview?.target === "tabs" || undefined },
    preview,
  };
}
