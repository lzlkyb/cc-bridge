import { useMemo, useState } from "react";
import { Icon } from "../ui/icon";
import type { CcPaneEntry } from "../../hooks/useCcPaneList";
import { useSidebarWidth } from "../../hooks/useSidebarWidth";
import type { CcStoredSummary } from "../../lib/ccEventTypes";
import { orderForks } from "../../lib/ccFork";
import { filterStored } from "../../lib/ccStoredList";
import { SessionHistoryList } from "./SessionHistoryList";
import { RailItem, SessionRow, rowOf, type SessionRowData } from "./SessionSidebarRow";

type Props = {
  entries: CcPaneEntry[];
  active: string;
  collapsed: boolean;
  drawer?: boolean;
  targets: { id: string; label: string }[];
  /** 库里没打开的会话（已按「已打开 / 空行 / 搜索词」过滤好，见 `filterStored`）。 */
  stored: CcStoredSummary[];
  /** 摆的是「已归档」那一档（3-1d）。 */
  archived: boolean;
  /** 归档总数。`0` 时不摆那个开关（点了也只会看到空列表）。 */
  archivedCount: number;
  onToggleCollapsed: () => void;
  onToggleArchived: () => void;
  onPick: (key: string) => void;
  onNew: () => void;
  onClose: (key: string) => void;
  onOpenStored: (rowId: number) => void;
  /** 改名 / 归档：同一个对象传给每一行（重命名就地输入，见 `SessionRowMenu`）。
   *  `archived` 是本窗口归档过的行号，让「已打开且被归档」的行也能显示「取消归档」。 */
  actions: {
    rename: (rowId: number, title: string) => Promise<unknown>;
    archive: (rowId: number, archived: boolean) => Promise<unknown>;
    archived: Record<number, boolean>;
    remove?: (rowId: number | null, sessionId?: number) => Promise<unknown>;
  };
};

/**
 * 对话页左侧会话栏（按 `design/对话页多会话侧栏-2026-10-24.html` 实现）。
 *
 * 骨架抄终端侧栏：240px / 可拖 180–360 / 折叠成 48px rail / ≥6 条才出搜索 /
 * 分组头 + 状态点。内容换成「会话」。行与 rail 方块在 `SessionSidebarRow`。
 *
 * ## 分组为什么按「目标」而不是按「项目目录」
 *
 * 目标（本机 / 某台 SSH）是**权限与失败面**的边界：一条会话在本机跑还是远端跑，
 * 决定了它能改哪台机器上的文件。目录只是它的属性，换目录不换目标。CC Desktop
 * 的侧栏也是按环境分组。
 */
export function SessionSidebar({
  entries,
  active,
  collapsed,
  drawer = false,
  targets,
  stored,
  archived,
  archivedCount,
  onToggleCollapsed,
  onToggleArchived,
  onPick,
  onNew,
  onClose,
  onOpenStored,
  actions,
}: Props) {
  const [query, setQuery] = useState("");
  const sizing = useSidebarWidth("cc-bridge.cc-sidebar-width", !collapsed && !drawer);
  const width = drawer ? 272 : collapsed ? 48 : sizing.width;

  const rows: SessionRowData[] = useMemo(
    () =>
      // 分叉出来的会话紧跟在来源后面（3-3）：「同组两个会话」靠相邻 + 行上标记，
      // 不额外造分组头 —— 那会把「按目标分组」这个更重要的结构拆散。
      orderForks(
        entries.map((e) => {
          const label =
            targets.find((t) => t.id === (e.meta?.connectionId ?? ""))?.label ??
            e.meta?.targetLabel ??
            "本机";
          return rowOf(e, label);
        }),
      ),
    [entries, targets],
  );

  // 阈值数的是「可搜的内容」，不是只数打开的 pane —— 历史区（最多 30 条）才是
  // 搜索的大头：2 个 pane + 25 条历史却没有搜索框，是最说不通的组合。
  const showSearch = !collapsed;
  const shown = useMemo(() => {
    const k = query.trim().toLowerCase();
    return rows.filter((r) => {
      const rowId = r.meta?.rowId ?? (r.restore.kind === "row" ? r.restore.rowId : null);
      const isArchived = rowId != null && actions.archived[rowId] === true;
      return isArchived === archived && (!k || !showSearch || r.title.toLowerCase().includes(k) || r.detail.toLowerCase().includes(k));
    });
  }, [rows, query, showSearch, archived, actions.archived]);

  /** 历史区跟着同一个搜索词收窄（「已打开 / 归档」两档的筛选规则在 `filterStored`）。 */
  const storedShown = useMemo(
    () => filterStored(stored, {}, query, archived ? "archived" : "active"),
    [stored, query, archived],
  );

  /** 按目标分组，组顺序 = 首次出现顺序（本机通常在最前，因为它最先被用到）。 */
  const groups = useMemo(() => {
    const out: { label: string; rows: SessionRowData[] }[] = [];
    for (const r of shown) {
      const g = out.find((x) => x.label === r.label);
      if (g) g.rows.push(r);
      else out.push({ label: r.label, rows: [r] });
    }
    for (const group of out) group.rows.sort((a, b) => Number(!(a.state === "ask" || a.state === "wait")) - Number(!(b.state === "ask" || b.state === "wait")));
    return out;
  }, [shown]);

  const live = (r: SessionRowData) =>
    r.state === "run" || r.state === "ask" || r.state === "wait";
  const runningCount = rows.filter(live).length;
  const canClose = rows.length > 1;

  return (
    <div
      data-cc-session-side
      className="relative flex shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card transition-[width] duration-200 ease-[var(--ease)]"
      style={{ width }}
    >
      {!collapsed && !drawer && (
        <button
          type="button"
          role="separator"
          aria-label="调整会话列表宽度"
          aria-orientation="vertical"
          aria-valuemin={180}
          aria-valuemax={360}
          aria-valuenow={sizing.width}
          title="拖动调宽；方向键微调，双击恢复"
          onPointerDown={sizing.start}
          onPointerMove={sizing.move}
          onPointerUp={sizing.end}
          onPointerCancel={sizing.end}
          onLostPointerCapture={sizing.end}
          onDoubleClick={() => sizing.resize(240)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              sizing.resize(sizing.width + (e.key === "ArrowLeft" ? -10 : 10));
            }
          }}
          className="cc-session-resizer"
        />
      )}
      {/* 固定宽 inner：外层 transition 宽度时 inner 不重排，被 overflow-hidden 裁切做擦除动画。 */}
      <div className="flex h-full flex-col" style={{ width }}>
        {collapsed ? (
          <div className="flex h-full flex-col items-center gap-1.5 overflow-y-auto py-2">
            <button
              type="button"
              onClick={onToggleCollapsed}
              title="展开会话列表 (Ctrl/Cmd+Shift+B)"
              aria-label="展开会话列表"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Icon name="chevronLeft" size={16} style={{ transform: "rotate(180deg)" }} />
            </button>
<button type="button" className="cc-chat-icon" aria-label="新对话" title="新对话" onClick={onNew}><Icon name="plus" size={17} /></button>
            <div className="h-px w-6 shrink-0 bg-border" />
            {shown.map((r) => (
              <RailItem key={r.key} row={r} active={r.key === active} onPick={onPick} />
            ))}
          </div>
        ) : (
          <>
            <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border pl-3 pr-2">
              <span className="flex-1 truncate text-xs font-semibold">对话</span>
              <button
                type="button"
                onClick={onToggleCollapsed}
                title="收起会话列表 (Ctrl/Cmd+Shift+B)"
                aria-label="收起会话列表"
                className="flex h-7 w-7 items-center justify-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Icon name="chevronLeft" size={14} />
              </button>
            </div>

            <button type="button" className="cc-sidebar-new" onClick={onNew}><Icon name="plus" size={16} />新对话</button>
            {showSearch && (
              <div className="shrink-0 border-b border-border px-2 py-1.5">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索会话或项目"
                  aria-label="搜索会话"
                  className="h-9 w-full rounded-md border border-border bg-background px-2 text-xs outline-none placeholder:text-muted-foreground focus:border-primary"
                />
              </div>
            )}

            <div className="cc-sidebar-tabs" role="group" aria-label="会话范围"><button type="button" aria-pressed={!archived} onClick={() => { if (archived) onToggleArchived(); }}>最近</button><button type="button" aria-pressed={archived} onClick={() => { if (!archived) onToggleArchived(); }}>已归档 {archivedCount || ""}</button></div>
            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
              {groups.length === 0 && storedShown.length === 0 && (
                <p className="p-3 text-center text-xs text-muted-foreground">没有匹配的会话</p>
              )}
              {groups.map((g) => (
                <div key={g.label}>
                  <div className="sticky top-0 z-[1] flex h-[26px] items-center gap-1.5 bg-card/95 px-1.5 text-[11px] text-muted-foreground backdrop-blur-[2px]">
                    <span className="flex-1 truncate font-medium">{g.label}</span>
                    {/* 一个组里一条都不在跑时，「0 在跑」是纯噪音 —— 每个分组头都写一遍
                        同样的 0，读起来像状态坏了。只有真有在跑的才占位。 */}
                    {g.rows.filter(live).length > 0 && (
                      <span className="tabular-nums">{g.rows.filter(live).length} 在跑</span>
                    )}
                  </div>
                  {g.rows.map((r) => (
                    <SessionRow
                      key={r.key}
                      row={r}
                      active={r.key === active}
                      canClose={canClose}
                      archivedRows={actions.archived}
                      onPick={onPick}
                      onClose={onClose}
                      onRename={actions.rename}
                      onArchive={actions.archive}
                      onDelete={actions.remove}
                    />
                  ))}
                </div>
              ))}
              {/* 历史区跟着搜索词一起收窄：搜索框问的是「哪条会话」，
                  没道理只搜已打开的那几条而把历史排除在外。 */}
              <SessionHistoryList
                rows={storedShown}
                targets={targets}
                archived={archived}
                onOpen={onOpenStored}
                onRename={actions.rename}
                onArchive={actions.archive}
                onDelete={actions.remove}
              />
            </div>

            <div className="flex shrink-0 items-center gap-1.5 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span
                className={`h-1.5 w-1.5 rounded-full ${runningCount > 0 ? "bg-success" : "bg-muted-foreground/40"}`}
              />
              <span className="truncate">
                {runningCount > 0 ? `${runningCount} 个生成中 · ` : ""}{rows.length} 个会话 · 已保存会话保留文字草稿
              </span>

            </div>
          </>
        )}
      </div>
    </div>
  );
}
