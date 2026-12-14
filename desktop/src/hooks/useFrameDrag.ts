import { useLayoutEffect, useRef, type PointerEvent } from "react";

/** 只在绘制前消费最新坐标。松手时可能还没绘制，必须同步落下最后一次拖动。 */
export function useFrameDrag(axis: "clientX" | "clientY", apply: (position: number, delta: number) => void, owner?: string) {
  const drag = useRef<{ id: number; start: number; last: number; position: number; frame?: number } | null>(null);
  useLayoutEffect(() => () => {
    if (drag.current?.frame != null) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
  }, [axis, owner]);
  const flush = () => {
    const d = drag.current;
    if (!d) return;
    d.frame = undefined;
    if (d.position === d.last) return;
    d.last = d.position;
    apply(d.position, d.position - d.start);
  };
  const start = (e: PointerEvent) => {
    if (drag.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, start: e[axis], last: e[axis], position: e[axis] };
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    d.position = e[axis];
    d.frame ??= requestAnimationFrame(flush);
  };
  const end = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.frame != null) cancelAnimationFrame(d.frame);
    // cancel / lostpointercapture 的坐标可能是 0，沿用最后一次 move。
    if (e.type === "pointerup") d.position = e[axis];
    flush();
    drag.current = null;
  };
  return { start, move, end };
}
