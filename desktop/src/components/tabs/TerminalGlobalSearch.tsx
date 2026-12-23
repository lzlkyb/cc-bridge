import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../ui/icon";
import type { SshSessionRef } from "./TerminalConnectionItem";
import { getTerminal, listTerminals } from "../../lib/terminalRegistry";
import { MAX_HITS, searchAllReport, type GlobalHit, type SearchReport } from "../../lib/terminalGlobalSearch";
import { terminalSessionName } from "../../lib/terminalWorkspace";
import { isImeComposing } from "../../lib/utils";
import { useFocusTrap } from "../../hooks/useFocusTrap";

interface Props {
  /** 全部会话（拿 sessionId → 标签名，用于结果里标「是哪个标签」）。 */
  sessions: SshSessionRef[];
  /** 与标签栏同一个激活回调（TerminalTab 的 openSession：切标签 + 清未读铃 + 关文件面板）。 */
  onActivate: (sessionId: string) => void;
  onClose: () => void;
}

/** 输入到出结果之间的静默时长。一次全扫是「行数 × 会话数」次 translateToString，边敲边扫会卡。 */
const DEBOUNCE_MS = 150;

/**
 * 跨标签搜索：一次搜所有会话的缓冲区。
 *
 * 形态是**居中模态**（不是终端右上角那条搜索框）：它是全局操作——结果横跨多个会话、
 * 点一下还会切标签，做成贴着某个终端的小浮层会让人以为「只搜这一个标签」。
 *
 * 终端实例从 `lib/terminalRegistry.ts` 取（所有会话常驻挂载，后台标签的实例是活的）。
 * 搜索实现见 `lib/terminalGlobalSearch.ts`——不走 SearchAddon，它只能搜单个实例。
 */
export function TerminalGlobalSearch({ sessions, onActivate, onClose }: Props) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [report, setReport] = useState<SearchReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const hits = report?.hits ?? [];
  useFocusTrap(dialogRef, { onEscape: onClose, initialFocus: "input" });

  useEffect(() => {
    if (!query) {
      setReport(null);
      setScanning(false);
      return;
    }
    setScanning(true);
    const t = setTimeout(() => {
      const sources = listTerminals().map(({ sessionId, term }) => ({
        sessionId,
        buffer: term.buffer.active,
      }));
      setReport(searchAllReport(sources, query, { caseSensitive, regex }));
      setScanning(false);
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query, caseSensitive, regex]);

  const nameOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sessions) m.set(s.sessionId, terminalSessionName(s));
    return m;
  }, [sessions]);

  /** 跳到命中：先切标签（数据在后台都在，但用户要看），再滚到那一行，然后**关窗**。
   * 🔴 不关窗就是个键盘陷阱：焦点已经交给终端，而 fixed 遮罩还盖着整屏——
   * Esc 原样发给远端，浮层只能用鼠标点掉。 */
  const goto = (hit: GlobalHit) => {
    onActivate(hit.sessionId);
    const term = getTerminal(hit.sessionId);
    if (term) {
      term.scrollToLine(hit.line);
      term.focus();
    }
    onClose();
  };

  // Esc 关窗挂 window 级：焦点可能已经不在输入框里（Tab 出了浮层、点过结果按钮）。
  // 两条不抢的情形：① IME 组词中的 Esc 属于输入法（收候选窗）；② 焦点在终端里——
  // 那时 Esc 是远端的刚需（vim / Claude Code），抢过来代价太大。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isImeComposing(e)) return;
      const target = e.target as Element | null;
      if (target?.closest?.(".xterm")) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // 「模式非法」必须单独一态：正则半截时一条都没扫，显示「无结果」是在撒谎。
  const invalid = report?.invalidPattern ?? false;
  const truncated = report?.truncated ?? false;
  const count = !query
    ? ""
    : invalid
      ? "模式非法"
      : hits.length === 0
        ? "无结果"
        : truncated
          ? `前 ${MAX_HITS} 条`
          : `${hits.length} 条`;

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/25" onClick={onClose} />
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="查找所有标签" className="fixed left-1/2 top-[12vh] z-50 flex max-h-[70vh] w-[620px] max-w-[calc(100vw-48px)] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg">
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <Icon name="search" size={14} className="shrink-0 text-muted-foreground" />
          <input
            value={query}
            placeholder="搜索所有标签的终端内容"
            onChange={(e) => setQuery(e.target.value)}
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
          />
          <span
            className={`min-w-0 shrink-0 text-[10.5px] ${invalid ? "text-destructive-ink" : "text-muted-foreground"}`}
            data-testid="global-search-count"
          >
            {scanning ? "扫描中…" : count}
          </span>
          <ToggleBtn title="区分大小写" active={caseSensitive} onClick={() => setCaseSensitive((v) => !v)}>
            <span className="text-[11px] font-semibold leading-none">Aa</span>
          </ToggleBtn>
          <ToggleBtn title="正则表达式" active={regex} onClick={() => setRegex((v) => !v)}>
            <span className="font-mono text-[11px] leading-none">.*</span>
          </ToggleBtn>
          <ToggleBtn title="关闭（Esc）" onClick={onClose}>
            <Icon name="close" size={12} />
          </ToggleBtn>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          {!query ? (
            <p className="px-2.5 py-3 text-[11.5px] leading-relaxed text-muted-foreground">
              输入关键词，一次搜过所有已打开的会话（含已断开标签的历史输出）。
            </p>
          ) : invalid ? (
            <p className="px-2.5 py-3 text-[11.5px] leading-relaxed text-destructive-ink">
              正则表达式不完整（比如只输了 <code>[</code>），补全后才会开始搜索。
            </p>
          ) : hits.length === 0 ? (
            <p className="px-2.5 py-3 text-[11.5px] text-muted-foreground">
              {scanning ? "正在扫描…" : "没有匹配的行。"}
            </p>
          ) : (
            <>
              {hits.map((h) => (
                <button
                  key={`${h.sessionId}:${h.line}`}
                  type="button"
                  onClick={() => goto(h)}
                  title={`跳到 ${nameOf.get(h.sessionId) ?? h.sessionId} 第 ${h.line + 1} 行`}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
                >
                  <span className="shrink-0 max-w-28 truncate rounded bg-muted px-1.5 py-px text-[10.5px] text-muted-foreground">
                    {nameOf.get(h.sessionId) ?? "(已关闭)"}
                  </span>
                  <span className="w-12 shrink-0 text-right font-mono text-[10.5px] text-muted-foreground">
                    {h.line + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground">
                    <HitText text={h.text} query={query} caseSensitive={caseSensitive} />
                  </span>
                </button>
              ))}
              {truncated && (
                <p className="px-2.5 py-2 text-[10.5px] leading-relaxed text-muted-foreground">
                  已达 {MAX_HITS} 条上限，后面还有命中没有列出。把关键词或正则写具体些再搜。
                </p>
              )}
            </>
          )}
        </div>

        <div className="shrink-0 border-t border-border px-3 py-1.5 text-[10.5px] text-muted-foreground">
          覆盖全部 {sessions.length} 个标签的滚动历史；点结果切到该标签并跳到那一行。
        </div>
      </div>
    </>
  );
}

/**
 * 命中高亮 + 上下文窗口。
 *
 * 行很长时（nginx 日志动辄几百字符）只靠 CSS truncate 会把命中挤到可视区之外，
 * 所以以命中位置为中心裁一个窗口出来；前缀/后缀用 `…` 表示被截断。
 * 正则模式下找不到字面位置（如 `\d+`），此时不做高亮，交给 truncate。
 */
function HitText({ text, query, caseSensitive }: { text: string; query: string; caseSensitive: boolean }) {
  const at = caseSensitive
    ? text.indexOf(query)
    : text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return <>{text}</>;
  const from = Math.max(0, at - 40);
  const to = Math.min(text.length, at + query.length + 90);
  return (
    <>
      {from > 0 && "…"}
      {text.slice(from, at)}
      <mark className="bg-primary/25 text-foreground">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length, to)}
      {to < text.length && "…"}
    </>
  );
}

function ToggleBtn({
  title,
  active,
  onClick,
  children,
}: {
  title: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted ${
        active ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
