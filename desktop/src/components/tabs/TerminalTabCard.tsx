import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { tabAgentBadge, tabAgentMissingHint } from "../../lib/terminalTabAgent";
import type { TermTabMeta } from "../../lib/terminalTabMeta";
import { programTitle, type TerminalTabView } from "../../lib/terminalTabView";
import type { SshSessionRef } from "./TerminalConnectionItem";

const CARD_ID = "terminal-tab-card";
const CARD_W = 340;
/** 鼠标停住这么久才弹：扫过标签栏时不闪。 */
const HOVER_MS = 450;

type Anchor = { tabId: string; left: number; top: number };

/** 标签悬停卡片的开合。按下鼠标（切换 / 拖动 / 右键）、按键、滚动都会收起。 */
export function useTabCard() {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const hide = () => {
    clearTimeout(timer.current);
    setAnchor(null);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!anchor) return;
    window.addEventListener("keydown", hide, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
    };
  }, [anchor]);

  const show = (tabId: string, el: Element) => {
    const box = el.getBoundingClientRect();
    setAnchor({ tabId, left: Math.max(8, Math.min(box.left, window.innerWidth - CARD_W - 8)), top: box.bottom + 8 });
  };
  return {
    anchor,
    trigger: (tabId: string) => ({
      "aria-describedby": anchor?.tabId === tabId ? CARD_ID : undefined,
      onPointerEnter: (e: PointerEvent<HTMLElement>) => {
        // 按着键经过 = 正在拖别的东西；触屏没有悬停。
        if (e.buttons || e.pointerType === "touch") return;
        const el = e.currentTarget;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => show(tabId, el), HOVER_MS);
      },
      onPointerLeave: hide,
      onPointerDown: hide,
      onFocus: (e: FocusEvent<HTMLElement>) => { if (e.currentTarget.matches(":focus-visible")) show(tabId, e.currentTarget); },
      onBlur: hide,
    }),
  };
}

/** 悬停卡片：标签上放不下的完整标题、登录地址、目录、分支和状态。只看不点，不挡鼠标。 */
export function TerminalTabCard({ anchor, session, view, meta, footer }: {
  anchor: Anchor; session: SshSessionRef; view: TerminalTabView; meta: TermTabMeta | undefined; footer: string;
}) {
  const { conn, closedReason } = session;
  const agent = closedReason ? null : (meta?.agent ?? null);
  const title = programTitle(meta);
  const status = closedReason === "restored" ? "上次会话，未连接" : closedReason ? `已断开：${closedReason}` : tabAgentBadge(agent)?.tooltip;
  const rows: [string, string | null | undefined][] = [
    ["任务", session.label ? title : null],
    ["服务器", `${conn.name || conn.host} · ${conn.username}@${conn.host}:${conn.port}`],
    ["目录", meta?.cwd],
    ["分支", meta?.branch],
    ["状态", status],
  ];
  const hint = closedReason ? "" : tabAgentMissingHint(!!title, agent).trim();
  return createPortal(
    <div
      id={CARD_ID}
      role="tooltip"
      style={{ left: anchor.left, top: anchor.top, width: CARD_W }}
      className="pointer-events-none fixed z-50 rounded-lg border border-border bg-card p-3 text-xs text-foreground shadow-lg"
    >
      <div className="line-clamp-3 break-words text-[13px] font-medium">{view.main}</div>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {rows.map(([name, value]) => value && (
          <div key={name} className="contents">
            <dt className="text-muted-foreground">{name}</dt>
            <dd className="line-clamp-4 min-w-0 whitespace-pre-line break-all">{value}</dd>
          </div>
        ))}
      </dl>
      {hint && <p className="mt-2 text-muted-foreground">{hint}</p>}
      {footer && <p className="mt-2 border-t border-border pt-2 text-muted-foreground">{footer}</p>}
    </div>,
    document.body,
  );
}
