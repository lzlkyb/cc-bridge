import { useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";

/** 浮层与视口边缘的留白，与 `useAnchoredPopover` 取同一个值。 */
const EDGE = 12;
/** 浮层与侧栏右缘的间距。 */
const GAP = 8;
/** 顶栏高度（`.app-topbar`）：浮层最高长到它的下沿。 */
const TOPBAR = 52;

/**
 * 侧栏底部工具的浮层定位：贴着侧栏右缘向右展开，底边与按钮底边对齐——
 * 从按钮旁边「长」出来，既不盖住按钮，也不盖住它上面的导航。
 *
 * 不复用 `useAnchoredPopover`：那个只在锚点上下开、左右对齐锚点，表达不了这里的左右关系。
 * 同样用 `fixed`：侧栏是 `overflow:hidden`，挂在它里面的 `absolute` 会被裁掉。
 */
export function useSidebarPopover(
  anchorRef: RefObject<HTMLElement>,
  open: boolean,
  width: number
): CSSProperties | undefined {
  const [style, setStyle] = useState<CSSProperties>();

  // 布局阶段就量好：否则第一帧会按默认位置画出来，再跳到位。
  useLayoutEffect(() => {
    if (!open) {
      setStyle(undefined);
      return;
    }
    const anchor = anchorRef.current;
    const side = anchor?.closest<HTMLElement>(".app-side") ?? null;
    const place = () => {
      if (!anchor || !side) return;
      const box = anchor.getBoundingClientRect();
      const nav = side.getBoundingClientRect();
      if (!box.width || !nav.width) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = Math.max(200, Math.min(width, vw - nav.right - GAP - EDGE));
      // 窗口窄到侧栏右边放不下时宁可压住侧栏，也不让浮层出界。
      const left = Math.min(Math.max(EDGE, nav.right + GAP), vw - EDGE - w);
      setStyle({
        position: "fixed",
        left,
        width: w,
        bottom: Math.max(EDGE, vh - box.bottom),
        maxHeight: Math.max(180, box.bottom - TOPBAR - EDGE),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    // 侧栏折叠 / 展开是一次宽度过渡：过渡中每一步都要跟着量。
    const observer = new ResizeObserver(place);
    if (anchor) observer.observe(anchor);
    if (side) observer.observe(side);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      observer.disconnect();
    };
  }, [open, anchorRef, width]);

  return style;
}

/** 侧栏右缘此刻的位置（视口坐标）。管理抽屉从这里开始向右铺，不压住侧栏。 */
export function useSidebarEdge(anchorRef: RefObject<HTMLElement>, open: boolean): number | undefined {
  const [edge, setEdge] = useState<number>();

  useLayoutEffect(() => {
    if (!open) {
      setEdge(undefined);
      return;
    }
    const measure = () => {
      const side = anchorRef.current?.closest<HTMLElement>(".app-side");
      if (side) setEdge(side.getBoundingClientRect().right);
    };
    measure();
    window.addEventListener("resize", measure);
    // 侧栏折叠 / 展开是一次宽度过渡：过渡中每一步都要跟着量。
    const side = anchorRef.current?.closest<HTMLElement>(".app-side");
    const observer = new ResizeObserver(measure);
    if (side) observer.observe(side);
    return () => {
      window.removeEventListener("resize", measure);
      observer.disconnect();
    };
  }, [open, anchorRef]);

  return edge;
}
