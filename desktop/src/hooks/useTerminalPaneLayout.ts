import { useEffect, useState, type RefObject } from "react";
import { clampSplitRatio, SPLIT_GUTTER } from "../lib/terminalSplitLayout";
import type { SplitInfo } from "../components/tabs/useTerminalSplit";
import { useFrameDrag } from "./useFrameDrag";

export function useTerminalPaneLayout(areaRef: RefObject<HTMLDivElement | null>, split: SplitInfo | null, setRatio: (ratio: number) => void, owner?: string) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const enabled = !!split && !split.zoomedTabId;
  useEffect(() => {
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
  const vertical = split?.dir === "v";
  const extent = vertical ? size.height : size.width;
  const ratio = split ? clampSplitRatio(split.ratio, extent, split.dir) : 50;
  const drag = useFrameDrag(vertical ? "clientY" : "clientX", position => {
    if (!split || !areaRef.current) return;
    const rect = areaRef.current.getBoundingClientRect();
    const length = vertical ? rect.height : rect.width;
    if (length <= SPLIT_GUTTER) return;
    const distance = position - (vertical ? rect.top : rect.left);
    setRatio(clampSplitRatio((distance - SPLIT_GUTTER / 2) / (length - SPLIT_GUTTER) * 100, length, split.dir));
  }, enabled ? owner : undefined);
  const keyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!split) return;
    const decrease = vertical ? "ArrowUp" : "ArrowLeft", increase = vertical ? "ArrowDown" : "ArrowRight";
    if (![decrease, increase, "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === "Home" ? 0 : e.key === "End" ? 100 : ratio + (e.key === decrease ? -5 : 5);
    setRatio(clampSplitRatio(next, extent, split.dir));
  };
  return { ratio, ...drag, keyDown, min: split ? clampSplitRatio(0, extent, split.dir) : 0, max: split ? clampSplitRatio(100, extent, split.dir) : 100 };
}
