import { useRef, type CSSProperties, type ReactNode } from "react";
import { Icon } from "../ui/icon";
import { SshDropOverlay } from "./SshDropOverlay";
import { SshTerminal } from "./SshTerminal";
import { RestoredTabPlaceholder } from "./TerminalRestore";
import type { SplitInfo } from "./useTerminalSplit";
import type { SshConnection } from "../../lib/types";
import type { SshSessionRef } from "./TerminalConnectionItem";
import type { TermTabMetaPatch } from "../../hooks/useTerminalTabMeta";
import { focusedTerminalSession } from "../../lib/terminalWorkspace";
import type { TermTabMeta } from "../../lib/terminalTabMeta";
import { terminalTabView } from "../../lib/terminalTabView";
import { TerminalPaneFrame } from "./TerminalPaneFrame";
import { getTerminal } from "../../lib/terminalRegistry";
import { useTerminalPaneLayout, usePaneDivider } from "../../hooks/useTerminalPaneLayout";
import { paneIds, type Box, type Divider } from "../../lib/terminalPaneTree";

interface TerminalPanesProps {
  sessions: SshSessionRef[];
  retainedSessions?: SshSessionRef[];
  metaBySession?: Record<string, TermTabMeta>;
  activeId: string | null;
  /** 活动标签的分屏信息；null = 单格。 */
  split: SplitInfo | null;
  fileDrop?: { sessionId: string; count: number; cwd?: string; busy: boolean } | null;
  preview?: { target: string; message: string; box?: Box } | null;
  toolbarHost: HTMLDivElement | null;
  focusedTabId: string | null;
  onFocusPane: (tabId: string) => void;
  emptyState: ReactNode;
  dragSelectEnabled: boolean;
  copyOnSelectEnabled: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClosed: (s: SshSessionRef, reason: string) => void;
  onReconnect: (s: SshSessionRef) => void;
  onSearchAll?: () => void;
  onOpenPersistent?: (conn: SshConnection) => void;
  onOpenNew?: (conn: SshConnection) => void;
  onCloseTab: (s: SshSessionRef) => void;
  onCwd: (sessionId: string, cwd: string | null) => void;
  onMeta: (sessionId: string, patch: TermTabMetaPatch) => void;
  onOpenFilePath: (conn: SshConnection, path: string) => void;
  onCloseSplit: () => void;
  onDetachPane: (tabId: string, activate: boolean) => void;
  onSplitRatio: (ratio: number, path?: string) => void;
  onZoomPane: (tabId: string) => void;
  onDisconnect: (sessionId: string) => void;
  onRename?: (tabId: string, label: string) => void;
}

export function TerminalPanes({
  sessions,
  retainedSessions = [],
  metaBySession = {},
  activeId,
  split,
  preview, fileDrop,
  toolbarHost,
  focusedTabId,
  onFocusPane,
  emptyState,
  dragSelectEnabled,
  copyOnSelectEnabled,
  fullscreen,
  onToggleFullscreen,
  onClosed,
  onReconnect,
  onSearchAll, onOpenPersistent, onOpenNew,
  onCloseTab,
  onCwd,
  onMeta,
  onOpenFilePath,
  onCloseSplit,
  onDetachPane,
  onSplitRatio,
  onZoomPane,
  onDisconnect,
  onRename,
}: TerminalPanesProps) {
  const areaRef = useRef<HTMLDivElement>(null);
  const retained = new Set(retainedSessions.map(s => s.tabId));
  const primary = split ? (sessions.find((s) => s.sessionId === activeId) ?? null) : null;
  const ids = split && primary ? paneIds(split) : [];
  const focused = focusedTerminalSession(sessions, activeId, split, focusedTabId);
  const zoomed = split?.zoomedTabId && ids.includes(split.zoomedTabId) ? split.zoomedTabId : null;
  const layout = useTerminalPaneLayout(areaRef, zoomed ?? split ?? "");
  const visible = (s: SshSessionRef) => !retained.has(s.tabId) && (zoomed ? s.tabId === zoomed : ids.includes(s.tabId) || s.sessionId === activeId);
  // 位置变化不能改变 React 父子关系，否则 xterm 会重挂并清空回滚缓冲。
  const wrapStyle = (s: SshSessionRef): CSSProperties => {
    if (!visible(s)) return { display: "none" };
    if (!split || zoomed) return { position: "absolute", inset: 0, display: split ? "flex" : "block", flexDirection: "column" };
    return { ...layout.panes.get(s.tabId), position: "absolute", display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 };
  };
  return (
    <div ref={areaRef} className="terminal-panes relative min-h-0 flex-1 overflow-hidden">
      {sessions.length === 0 && emptyState}
        <>
          {[...sessions, ...retainedSessions].map((s) => {
            const isPane = ids.includes(s.tabId);
            const view = terminalTabView(sessions, metaBySession, s);
            const label = `${view.server ? `${view.server} ` : ""}${view.main}${view.seq ? ` #${view.seq}` : ""}`;
            return (
              <TerminalPaneFrame key={s.tabId} session={s} label={label} view={view} splitPane={isPane} focused={focused?.tabId === s.tabId} zoomed={zoomed === s.tabId}
                onRename={onRename} style={wrapStyle(s)} onFocus={() => onFocusPane(s.tabId)} onZoom={() => { onFocusPane(s.tabId); onZoomPane(s.tabId); }}
                onClosePane={isPane && !ids.includes("") ? () => {
                  const remaining = s === primary ? sessions.find(item => item.tabId === ids.find(id => id !== s.tabId)) : primary;
                  onDetachPane(s.tabId, false);
                  if (!remaining) return;
                  onFocusPane(remaining.tabId);
                  if (!remaining.closedReason) requestAnimationFrame(() => getTerminal(remaining.sessionId)?.focus());
                } : undefined}>
                {localHost => <>
                {/* 会话恢复占位（closedReason: "restored" 哨兵）：不挂 SshTerminal——
                    假 sessionId 没有对应 PTY，挂上去只会拿到一堆报错。 */}
                {s.closedReason === "restored" ? (
                  <RestoredTabPlaceholder s={s} onReconnect={() => onReconnect(s)} onCloseTab={() => onCloseTab(s)} />
                ) : (
                  <SshTerminal
                    sessionId={s.sessionId}
                    toolbarHost={isPane && !fullscreen && !onSearchAll ? localHost : toolbarHost}
                    toolbarActive={!retained.has(s.tabId) && focused?.tabId === s.tabId}
                    pane={isPane ? (split?.dir === "v" ? "stacked" : "pane") : undefined}
                    onDisconnect={() => onDisconnect(s.sessionId)}
                    conn={s.conn}
                    closedReason={s.closedReason}
                    onClosed={(reason) => onClosed(s, reason)}
                    // 重连回**这个**标签：同一连接可能有多个标签，不指定就可能接到别人头上。
                    onReconnect={() => onReconnect(s)}
                    onSearchAll={onSearchAll}
                    tmuxSession={s.tmuxSession}
                    onOpenPersistent={onOpenPersistent && (() => onOpenPersistent(s.conn))}
                    onOpenNew={onOpenNew && (() => onOpenNew(s.conn))}
                    onCloseTab={() => onCloseTab(s)}
                    visible={visible(s)}
                    dragSelectEnabled={dragSelectEnabled}
                    copyOnSelectEnabled={copyOnSelectEnabled}
                    fullscreen={fullscreen}
                    onToggleFullscreen={onToggleFullscreen}
                    onCwd={(cwd) => onCwd(s.sessionId, cwd)}
                    onMeta={(p) => onMeta(s.sessionId, p)}
                    onOpenFilePath={(p) => onOpenFilePath(s.conn, p)}
                  />
                )}
                {fileDrop?.sessionId === s.sessionId && <SshDropOverlay count={fileDrop.count} dir={fileDrop.cwd} busy={fileDrop.busy} confirm/>}
                </>}
              </TerminalPaneFrame>
            );
          })}
          {split && ids.includes("") && !zoomed && (
            <div style={{ ...layout.panes.get(""), position: "absolute" }} className="overflow-auto">
              <div className="flex h-full flex-col items-center justify-center gap-3 bg-card/70 text-xs text-muted-foreground">
                <span role="status" className="flex items-center gap-2"><Icon name="spinner" size={15} className="animate-spin"/>正在连接…</span>
                <button type="button" onClick={onCloseSplit} className="hover:text-foreground">取消分屏</button>
              </div>
            </div>
          )}
          {layout.bars.map(bar => <PaneDivider key={bar.path} bar={bar} area={areaRef} owner={primary?.tabId ?? ""}
            commit={value => bar.path ? onSplitRatio(value, bar.path) : onSplitRatio(value)}/>)}
        </>
        {preview && <div className="terminal-pane-preview" data-target={preview.target} role="status"
          style={preview.box ? { inset: "auto", ...preview.box } : undefined}><span>{preview.message}</span></div>}
    </div>
  );
}

function PaneDivider({ bar, area, owner, commit }: { bar: Divider; area: React.RefObject<HTMLDivElement | null>; owner: string; commit: (ratio: number) => void }) {
  const drag = usePaneDivider(area, bar, commit, owner);
  return <div role="separator" tabIndex={0} aria-label="调整分屏比例" aria-orientation={bar.dir === "v" ? "horizontal" : "vertical"}
    aria-valuenow={Math.round(bar.ratio)} aria-valuemin={Math.round(bar.min)} aria-valuemax={Math.round(bar.max)}
    onPointerDown={drag.start} onPointerMove={drag.move} onPointerUp={drag.end} onPointerCancel={drag.end}
    onLostPointerCapture={drag.end} onKeyDown={drag.keyDown} onDoubleClick={() => commit(50)}
    className="terminal-splitter" data-direction={bar.dir} style={{ ...bar.box, position: "absolute" }}
    title="拖动调整比例，方向键微调，双击恢复均分"><div className="terminal-splitter-handle"/></div>;
}
