import { useLayoutEffect, useRef, useState } from "react";

const rowHeight = 40;
const buffer = 8;

function spacer(count: number) {
  if (!count) return null;
  return <tr aria-hidden="true"><td style={{ height: count * rowHeight, padding: 0 }} /></tr>;
}

/** 表头仍参与布局。保留上下缓冲，让 Tab 和 Shift+Tab 能先聚焦相邻行再滚动。 */
export function useFileRows<T>(rows: T[], target: number) {
  const ref = useRef<HTMLDivElement>(null);
  const virtual = rows.length > 300;
  const [range, setRange] = useState({ first: 0, visible: 20 });
  useLayoutEffect(() => {
    const container = ref.current;
    if (!virtual || !container) return;
    function update() {
      const first = Math.max(0, Math.floor(container!.scrollTop / rowHeight));
      const visible = Math.ceil((container!.clientHeight || 800) / rowHeight);
      setRange(old => old.first === first && old.visible === visible ? old : { first, visible });
    }
    // 只在定位目标改变时跳转。行滚出视口再挂载时不能把用户拉回原位置。
    if (target >= 0) container.scrollTop = Math.max(0, target * rowHeight - container.clientHeight / 2);
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(container);
    container.addEventListener("scroll", update, { passive: true });
    return () => {
      observer?.disconnect();
      container.removeEventListener("scroll", update);
    };
  }, [virtual, target]);

  const first = Math.min(range.first, Math.max(0, rows.length - range.visible));
  const start = virtual ? Math.max(0, first - buffer) : 0;
  const end = virtual ? Math.min(rows.length, first + range.visible + buffer) : rows.length;
  return {
    ref, virtual, items: virtual ? rows.slice(start, end) : rows,
    before: spacer(start), after: spacer(rows.length - end),
    bodyClass: virtual ? "whitespace-nowrap [overflow-anchor:none] [&>tr:not([aria-hidden])]:h-10 [&>tr:not([aria-hidden])>td]:py-0" : undefined,
  };
}
