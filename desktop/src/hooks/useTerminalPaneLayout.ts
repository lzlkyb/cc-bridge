import { useLayoutEffect, useState, type RefObject } from "react";
import { SPLIT_GUTTER } from "../lib/terminalSplitLayout";
import { paneLayout, type Divider, type PaneTree } from "../lib/terminalPaneTree";
import { useFrameDrag } from "./useFrameDrag";

type Area = RefObject<HTMLDivElement | null>;
export function useTerminalPaneLayout(areaRef: Area, tree: PaneTree) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const enabled = typeof tree !== "string";
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area || !enabled) return;
    const measure = () => {
      const width = area.clientWidth, height = area.clientHeight;
      setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [areaRef, enabled]);
  return paneLayout(tree, size.width, size.height);
}

export function usePaneDivider(area: Area, bar: Divider, commit: (value: number) => void, owner: string) {
  const { min, max, ratio, parent, dir } = bar;
  const vertical = dir === "v";
  const set = (value: number) => commit(Math.max(min, Math.min(max, value)));
  const drag = useFrameDrag(vertical ? "clientY" : "clientX", position => {
    const rect = area.current?.getBoundingClientRect();
    if (!rect) return;
    const length = (vertical ? parent.height || rect.height : parent.width || rect.width) - SPLIT_GUTTER;
    const start = vertical ? rect.top + parent.top : rect.left + parent.left;
    if (length > 0) set((position - start - SPLIT_GUTTER / 2) / length * 100);
  }, owner);
  const keyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const decrease = vertical ? "ArrowUp" : "ArrowLeft", increase = vertical ? "ArrowDown" : "ArrowRight";
    if (![decrease, increase, "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    set(e.key === "Home" ? min : e.key === "End" ? max : ratio + (e.key === decrease ? -5 : 5));
  };
  return { ...drag, keyDown };
}
