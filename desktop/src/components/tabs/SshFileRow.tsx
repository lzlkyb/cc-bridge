import { useEffect, useMemo, useRef } from "react";
import { useFileRows } from "./useFileRows";
import { EmptyState } from "../ui/EmptyState";
import { useAutoAnimateRM } from "../../hooks/useAutoAnimateRM";
import type { RemoteViewer, SshFileEntry } from "../../lib/types";
import type { SortKey, SortState } from "../../lib/sshFileSort";
import { canReadEntry, unreadEntryTitle } from "../../lib/utils";
import { SortableTh } from "./SortableTh";
import { SshFileNameCell } from "./SshFileNameCell";
import { SshFileRowActions } from "./SshFileRowActions";
import { formatFileBytes } from "../../lib/fileWorkspaceActions";
import "../../file-navigation.css";

/** Unix 秒 → 本地化时间；0/无效返回「—」。 */
function formatDate(s: number): string {
  if (!s) return "—";
  try {
    return new Date(s * 1000).toLocaleString();
  } catch {
    return "—";
  }
}

interface SshFileRowProps {
  virtual?: boolean;
  highlighted?: boolean;
  /** 多选选中态（行底色 + aria-selected）。 */
  selected?: boolean;
  entry: SshFileEntry;
  busy: boolean;
  navigationBusy?: boolean;
  onOpenDir: (name: string) => void;
  onDownload: (name: string) => void;
  onDownloadAs?: (name: string) => void;
  onRemove: (entry: SshFileEntry) => void;
  /** 重命名（只改名称，后端保证不换目录）。 */
  onRename: (entry: SshFileEntry) => void;
  /** 移动到别的目录（单条；批量走 FileBatchBar）。 */
  onMove: (entry: SshFileEntry) => void;
  /** 带修饰键的点击：多选/区间选择。返回 true = 已按选择处理。 */
  onSelect?: (name: string, e: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) => boolean;
  /** 双击普通文件：打开内联编辑器（读不出来时前端给「用本机编辑器打开」的出路）。 */
  onActivateFile?: (name: string) => void;
  /** 预判可读（`utils.canReadEntry`）；`false` = 锁图标 + 「你不可读」徽标。缺省 true。 */
  canRead?: boolean;
  /** 不可读时的完整 title（属主/权限/出路，`utils.unreadEntryTitle` 生成）。 */
  unreadTitle?: string;
}

/**
 * 远程文件表格行：名称（目录/软链到目录整行可点进入）+ 大小 + 修改时间 + 下载/重命名/移动/删除。
 */
export function SshFileRow({
  virtual,
  highlighted,
  selected,
  entry,
  busy,
  navigationBusy = busy,
  onOpenDir,
  onDownload,
  onDownloadAs,
  onRemove,
  onRename,
  onMove,
  onSelect,
  onActivateFile,
  canRead = true,
  unreadTitle,
}: SshFileRowProps) {
  // 软链到目录也算「可进入」：readdir 本身跟随软链，点进去就是目标目录的内容。
  // 软链到文件则按普通文件走（单击选中、双击进编辑器）——保存时后端已解析到
  // 真实路径再 rename，编辑软链文件改的是它的目标，不会再悄悄替换掉链接本身。
  const effectiveIsDir = entry.isDir || (entry.isSymlink && !!entry.linkTargetIsDir);
  const clickable = effectiveIsDir;
  const row = useRef<HTMLTableRowElement>(null);
  useEffect(() => { if (highlighted && !virtual) row.current?.scrollIntoView({block:"nearest"}); }, [highlighted, virtual]);
  // 单键点击保持原语义（可进入的进、文件不做事），修饰键点击才进多选——
  // 否则「点一下文件想选中」和「点一下目录想进入」会互相打架。
  const onRowClick = (e: React.MouseEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      onSelect?.(entry.name, e);
      return;
    }
    if (clickable) {
      if (!navigationBusy) onOpenDir(entry.name);
      return;
    }
    onSelect?.(entry.name, e);
  };
  return (
    <tr
      ref={row} aria-selected={selected || highlighted || undefined}
      className={`border-b border-border/60 transition-colors ${
        clickable && !navigationBusy ? "cursor-pointer hover:bg-muted/30" : "hover:bg-muted/20"
      } ${selected ? "bg-primary/10" : ""} ${highlighted && !selected ? "bg-accent" : ""}`}
      onClick={onRowClick}
      onDoubleClick={() => {
        if (effectiveIsDir || busy) return;
        onActivateFile?.(entry.name);
      }}
      title={effectiveIsDir ? undefined : canRead ? "双击编辑" : unreadTitle}
    >
      <SshFileNameCell
        entry={entry}
        clickable={clickable}
        busy={navigationBusy}
        canRead={canRead}
        unreadTitle={unreadTitle}
        selected={selected}
        onToggleSelected={onSelect ? () => onSelect(entry.name, { ctrlKey: true }) : undefined}
        onOpenDir={onOpenDir}
      />
      <td className="w-28 py-1.5 text-right text-xs text-muted-foreground">
        {effectiveIsDir ? <span className="text-muted-foreground/50">—</span> : formatFileBytes(entry.size)}
      </td>
      <td className="w-40 py-1.5 pr-3 text-right text-xs text-muted-foreground">
        {formatDate(entry.mtime) === "—" ? (
          <span className="text-muted-foreground/50">—</span>
        ) : (
          formatDate(entry.mtime)
        )}
      </td>
      <td className="w-24 py-1.5 pr-2">
        <SshFileRowActions entry={entry} disabled={busy} download={() => onDownload(entry.name)}
          downloadAs={onDownloadAs && (() => onDownloadAs(entry.name))}
          rename={() => onRename(entry)} move={() => onMove(entry)} remove={() => onRemove(entry)}/>
      </td>
    </tr>
  );
}

interface FileTableProps {
  highlightName?: string;
  entries: SshFileEntry[];
  loading: boolean;
  error: string | null;
  busy: boolean;
  navigationBusy?: boolean;
  /** 已多选的文件名集合（行底色 + aria-selected）。 */
  selectedNames?: string[];
  onOpenDir: (name: string) => void;
  onDownload: (name: string) => void;
  onDownloadAs?: (name: string) => void;
  onRemove: (entry: SshFileEntry) => void;
  onRename: (entry: SshFileEntry) => void;
  onMove: (entry: SshFileEntry) => void;
  onRetry?: () => void;
  /** 带修饰键的点击 → 多选。 */
  onSelect?: (name: string, e: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) => boolean;
  /** 双击普通文件 → 打开内联编辑器。 */
  onActivateFile?: (name: string) => void;
  /** 当前排序态（表头高亮激活列 + ▲/▼）。 */
  sort: SortState;
  /** 表头点击 → 轮换排序（见 lib/sshFileSort 的 nextSortState）。 */
  onToggleSort: (key: SortKey) => void;
  /**
   * 过滤无命中（与「目录为空」区分）：同样是 0 行，给的是过滤相关提示，
   * 不是「拖文件进来」的引导——后者在只是没匹配上时会误导用户。
   */
  filterActive?: boolean;
  /**
   * 远端登录身份（`ssh_file_viewer`）。null/缺省 = 整表不预标（见
   * `useSshFileViewer` 的静默降级）——预标是增强项，身份拉不到不该影响列目录。
   */
  viewer?: RemoteViewer | null;
}

/**
 * 文件列表表格：错误条 + 空态 + 表头（可点击排序）+ 行。
 *
 * Cached rows appear immediately. Only incremental row changes animate after loading.
 */
export function FileTable({
  highlightName,
  entries,
  loading,
  error,
  busy,
  navigationBusy = busy,
  selectedNames,
  onOpenDir,
  onDownload,
  onDownloadAs,
  onRemove,
  onRename,
  onMove,
  onRetry,
  onSelect,
  onActivateFile,
  sort,
  onToggleSort,
  filterActive,
  viewer,
}: FileTableProps) {
  const selected = useMemo(() => new Set(selectedNames), [selectedNames]);
  const rows = useFileRows(entries, highlightName ? entries.findIndex(e => e.name === highlightName) : -1);
  const tbodyRef = useAutoAnimateRM<HTMLTableSectionElement>(!loading && !rows.virtual);
  return (
    <div ref={rows.ref} aria-busy={loading || undefined} className="min-h-0 flex-1 overflow-y-auto">
      {error && (
        <div role="alert" className="m-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
          {onRetry && <button type="button" onClick={onRetry} disabled={loading} className="ml-3 rounded underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring">重试</button>}
        </div>
      )}
      {!error && !loading && entries.length === 0 && (
        // EmptyState（2026-10-17）：替代「空目录」一行灰字——给得出路的空态才友好，
        // 且和「没加载完」在视觉上一眼可分。过滤无命中是第三种情况：目录不空，
        // 只是当前关键词没匹配上，提示必须指向「改关键词」而不是「上传文件」。
        <EmptyState
          className="py-10"
          icon={filterActive ? "search" : "folder"}
          description={filterActive ? "没有匹配的条目，换个关键词或清空过滤框。" : "目录为空。把文件拖进来，或点上方「上传」。"}
        />
      )}
      <table className="ssh-file-table w-full table-fixed text-sm">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <SortableTh sortKey="name" label="名称" align="left" extra="py-1.5 pl-3" sort={sort} onToggleSort={onToggleSort} />
            <SortableTh sortKey="size" label="大小" align="right" extra="w-28 py-1.5" sort={sort} onToggleSort={onToggleSort} />
            <SortableTh sortKey="mtime" label="修改时间" align="right" extra="w-40 py-1.5 pr-3" sort={sort} onToggleSort={onToggleSort} />
            <th className="w-24 py-1.5 pr-3 text-right font-medium">操作</th>
          </tr>
        </thead>
        <tbody key={String(rows.virtual)} className={rows.bodyClass} ref={rows.virtual ? undefined : tbodyRef}>
          {rows.before}
          {rows.items.map((e) => {
            // 预判「你不可读」：只在明确不可读时为 false（见 canReadEntry 的取向）。
            // 判定与 title 都在纯函数里做，行组件只管渲染。
            const canRead = canReadEntry(e, viewer ?? null);
            return (
              <SshFileRow
                key={e.name}
                entry={e}
                highlighted={e.name === highlightName}
                virtual={rows.virtual}
                selected={selected.has(e.name)}
                busy={busy || loading}
                navigationBusy={navigationBusy || loading}
                onOpenDir={onOpenDir}
                onDownload={onDownload}
                onDownloadAs={onDownloadAs}
                onRemove={onRemove}
                onRename={onRename}
                onMove={onMove}
                onSelect={onSelect}
                onActivateFile={onActivateFile}
                canRead={canRead}
                unreadTitle={canRead || !viewer ? undefined : unreadEntryTitle(e, viewer)}
              />
            );
          })}
          {rows.after}
        </tbody>
      </table>
    </div>
  );
}
