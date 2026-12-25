import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../ui/icon";
import { Button } from "../ui/button";
import type { SshConnection } from "../../lib/types";
import { ConnectionListItem, type SshSessionRef } from "./TerminalConnectionItem";
import { useSidebarWidth } from "../../hooks/useSidebarWidth";
import { useTerminalConnectionGroups, type SshGroupChange } from "./TerminalConnectionGroups";
import { TerminalConnectionRow } from "./TerminalConnectionRow";
import type { TermTabMeta } from "../../lib/terminalTabMeta";
import { connectionSessions } from "../../lib/terminalWorkspace";

/** 连接数达到这个量才显示搜索框。 */
const SEARCH_THRESHOLD = 6;

interface Props {
  embedded?: boolean;
  connections: SshConnection[];
  sessions: SshSessionRef[];
  metaBySession?: Record<string, TermTabMeta>;
  activeId: string | null;
  isLoading: boolean;
  collapsed: boolean;
  connectingId: string | null;
  connectingIds?: Set<string>;
  connectionErrors?: Record<string, string>;
  confirmingDelete: string | null;
  onSetCollapsed: (v: boolean) => void;
  groups?: string[];
  onGroupChange?: (change: SshGroupChange) => Promise<void>;
  onNew: (group?: string) => void;
  onImport?: () => void;
  onConnect: (conn: SshConnection) => void;
  onDisconnect: (sessionId: string) => void;
  /** 对该连接另开一个终端。 */
  onNewTerminal: (conn: SshConnection) => void;
  onActivate: (sessionId: string) => void;
  onOpenFiles: (conn: SshConnection) => void;
  onEdit: (conn: SshConnection) => void;
  onDeleteRequest: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
}

/**
 * 终端页左侧连接栏：展开态为连接列表，折叠态为 48px 图标 rail。
 * 宽度过渡由外层控制，内层固定宽，过渡时不重排、被 overflow-hidden 裁切做擦除动画。
 */
export function TerminalSidebar({
  embedded = false,
  connections,
  sessions,
  metaBySession,
  activeId,
  isLoading,
  collapsed,
  connectingId,
  confirmingDelete, connectingIds, connectionErrors,
  onSetCollapsed,
  groups, onGroupChange, onNew,
  onImport,
  onConnect,
  onDisconnect,
  onNewTerminal,
  onActivate,
  onOpenFiles,
  onEdit,
  onDeleteRequest,
  onConfirmDelete,
  onCancelDelete,
}: Props) {
  // 连接多了就靠肉眼找不到了。数量少时不显示搜索框——288px 的侧栏本来就紧，
  // 三两个连接时它只是噪声。
  const [query, setQuery] = useState("");
  const grouping = useTerminalConnectionGroups(groups, onGroupChange, () => setQuery(""), !query.trim() && !collapsed);
  const lastActive = useRef(new Map<string, string>());
  useEffect(() => {
    const active = sessions.find(s => s.sessionId === activeId && !s.splitOnly);
    if (active) lastActive.current.set(active.conn.id, active.sessionId);
  }, [activeId, sessions]);
  const showSearch = embedded || connections.length >= SEARCH_THRESHOLD;
  const shown = useMemo(() => {
    const k = query.trim().toLowerCase();
    if (!k || !showSearch) return connections;
    return connections.filter(
      (c) =>
        (c.name || "").toLowerCase().includes(k) ||
        c.host.toLowerCase().includes(k) ||
        c.username.toLowerCase().includes(k),
    );
  }, [connections, query, showSearch]);

  const sizing = useSidebarWidth(undefined, !collapsed && !embedded);
  const width = embedded ? "100%" : collapsed ? 48 : sizing.width;
  return (
    <div
      className={`terminal-sidebar relative flex shrink-0 flex-col overflow-hidden border-r border-border bg-card transition-[width] duration-200 ease-[var(--ease)] ${embedded ? "terminal-sidebar-embedded" : ""}`}
      style={{ width }}
    >
      {/* 固定宽 inner：外层 transition 宽度时 inner 不重排，被 overflow-hidden 裁切做擦除动画 */}
      {!embedded && !collapsed && <button type="button" role="separator" aria-label="调整 SSH 连接列表宽度" aria-orientation="vertical" aria-valuemin={180} aria-valuemax={360} aria-valuenow={sizing.width} className="terminal-side-resizer" title="拖动调宽；方向键微调，双击恢复" onPointerDown={sizing.start} onPointerMove={sizing.move} onPointerUp={sizing.end} onPointerCancel={sizing.end} onLostPointerCapture={sizing.end} onDoubleClick={() => sizing.resize(240)} onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); sizing.resize(sizing.width + (e.key === "ArrowLeft" ? -10 : 10)); } }} />}
      <div className="flex h-full flex-col" style={{ width }}>
        {collapsed ? (
          <CollapsedRail
            connections={connections}
            sessions={sessions}
            activeId={activeId}
            onExpand={() => onSetCollapsed(false)}
            onPick={(conn) => {
              const { session } = connectionSessions(sessions, conn.id, activeId);
              if (session) onActivate(session.sessionId);
              else onConnect(conn);
              if (!embedded) onSetCollapsed(false);
            }}
          />
        ) : (
          <>
            <div className="terminal-connections-heading flex items-center justify-between border-b border-border px-3 py-2.5">
              <span className="text-sm font-medium">SSH 连接</span>
              <div className="flex items-center gap-1">
                {onImport && <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" aria-label="导入 SSH" onClick={onImport}><Icon name="upload" size={14}/>导入</Button>}
                <Button variant={embedded ? "ghost" : "default"} size="sm" className={`h-7 px-2 text-xs ${embedded ? "text-primary" : ""}`} title="新建 SSH 连接" aria-label="新建 SSH 连接" onClick={() => onNew()}>
                  <Icon name="plus" size={14} />新建
                </Button>
                <button
                  type="button"
                  onClick={() => onSetCollapsed(true)}
                  title="收起 SSH 连接列表 (Ctrl/Cmd+Shift+B)"
                  aria-label="收起 SSH 连接列表"
                  className="terminal-connections-collapse flex h-7 w-7 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <Icon name="chevronLeft" size={16} />
                </button>
              </div>
            </div>
            {showSearch && (
              <div className="terminal-connections-search shrink-0 border-b border-border px-2 py-1.5">
                <label className="terminal-connection-search-field"><Icon name="search" size={14}/>
                  <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索名称、主机或用户" aria-label="搜索 SSH 连接"/>
                  {query && <button type="button" aria-label="清空连接搜索" onClick={() => setQuery("")}><Icon name="close" size={13}/></button>}
                </label>
              </div>
            )}
            {embedded && <div className="terminal-connection-list-caption"><span>{query ? `搜索结果 · ${shown.length}` : `已保存 · ${connections.length}`}</span><span>{connections.filter(c => sessions.some(s => s.conn.id === c.id && !s.closedReason)).length} 个连接在线</span>{grouping.tools}</div>}
            <div data-ssh-sort-list className={`min-h-0 flex-1 overflow-y-auto p-2 ${embedded ? "space-y-1" : "space-y-2"}`}>
              {isLoading && <p className="p-2 text-xs text-muted-foreground">加载中…</p>}
              {!isLoading && connections.length === 0 && (
                <p className="p-3 text-center text-xs text-muted-foreground">
                  还没有保存的连接。<br/><button type="button" className="mt-2 text-primary" onClick={() => onNew()}>添加第一个连接</button>
                </p>
              )}
              {!isLoading && connections.length > 0 && shown.length === 0 && (
                <p className="p-3 text-center text-xs text-muted-foreground">
                  没有匹配「{query}」的连接<br/><button type="button" className="mt-2 text-primary" onClick={() => setQuery("")}>清空搜索</button>
                </p>
              )}
              {grouping.render(connections, shown, query.trim(), onNew, rows => rows.map((c) => {
                const result = connectionSessions(sessions, c.id, activeId);
                const remembered = sessions.find(s => s.sessionId === lastActive.current.get(c.id) && !s.closedReason && !s.splitOnly);
                const { liveCount, active } = result;
                const session = active ? result.session : remembered ?? result.session;
                const Item = embedded ? TerminalConnectionRow : ConnectionListItem;
                // 跳板机名字在这里解（侧栏手里本来就有全量连接），
                // 不让列表项为一个名字去接整个连接数组。
                const jumpName = c.proxyJumpId
                  ? (connections.find((j) => j.id === c.proxyJumpId)?.name ?? "已失效")
                  : undefined;
                return (
                  <Item
                    key={c.id}
                    conn={c}
                    jumpName={jumpName}
                    session={session}
                    liveCount={liveCount}
                    onActivate={onActivate}
                    isActive={active}
                    connecting={connectingIds ? connectingIds.has(c.id) : connectingId === c.id}
                    {...(embedded ? { sessions, metaBySession, activeId, connectionError: connectionErrors?.[c.id], onMoveToGroup: groups ? grouping.move : undefined } : {})}
                    confirmingDelete={confirmingDelete === c.id}
                    onConnect={onConnect}
                    onDisconnect={onDisconnect}
                    onNewTerminal={onNewTerminal}
                    onOpenFiles={onOpenFiles}
                    onEdit={onEdit}
                    onDeleteRequest={() => onDeleteRequest(c.id)}
                    onConfirmDelete={() => onConfirmDelete(c.id)}
                    onCancelDelete={onCancelDelete}
                  />
                );
              }))}
            </div>
            {grouping.dialog}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * 折叠 rail 视图：48px 窄条，保留每个连接的首字母圆 + 状态点，可直点切换。
 * 顶部「展开」按钮（chevronLeft 旋转 180° 视觉为右箭头），hover 显示连接名 tooltip。
 */
function CollapsedRail({
  connections,
  sessions,
  activeId,
  onExpand,
  onPick,
}: {
  connections: SshConnection[];
  sessions: SshSessionRef[];
  activeId: string | null;
  onExpand: () => void;
  onPick: (conn: SshConnection) => void;
}) {
  return (
    <div className="flex h-full flex-col items-center gap-2 overflow-y-auto py-2">
      <button
        type="button"
        onClick={onExpand}
        title="展开 SSH 连接 (Ctrl/Cmd+Shift+B)"
        className="terminal-rail-expand flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <Icon name="chevronLeft" size={16} style={{ transform: "rotate(180deg)" }} />
      </button>
      <div className="my-0.5 h-px w-6 shrink-0 bg-border" />
      {connections.map((c) => {
        const { session, active: isActive } = connectionSessions(sessions, c.id, activeId);
        // 🔴 必须连 `closedReason` 一起判。只看「有没有 session」的话，断开后保留的标签
        // 会让这里一直亮绿点——而展开态的 `ConnectionListItem` 是判了的，
        // 同一份数据两处口径不一致。
        const connected = !!session && !session.closedReason;
        const initial =
          (c.name || c.username || "?").trim().charAt(0).toUpperCase() || "?";
        return (
          <button
            key={c.id}
            type="button"
            title={`${c.username}@${c.host}:${c.port}`}
            onClick={() => onPick(c)}
            className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-sm font-medium transition-[color,background-color,border-color,transform,box-shadow,opacity] hover:bg-muted ${
              isActive ? "bg-primary/15 text-primary" : ""
            }`}
          >
            {initial}
            <span
              className={`absolute right-1 top-1 h-2 w-2 rounded-full ${
                connected ? "bg-green-500" : "bg-muted-foreground/40"
              }`}
            />
          </button>
        );
      })}
    </div>
  );
}
