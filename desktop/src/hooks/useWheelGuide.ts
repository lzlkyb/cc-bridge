import { useCallback, useEffect, useState, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { attachShiftWheel, type WheelOwner } from "../lib/terminalScroll";
import { attachTerminalScrollControls } from "../lib/terminalScrollControls";
import { loadTuiScrollSpeed } from "../lib/terminalScrollSpeed";

interface Params {
  sessionId: string;
  closed: boolean;
  termRef: RefObject<Terminal | null>;
  containerRef: RefObject<HTMLDivElement | null>;
}

/** 仅显示实际滚轮路径；模式切换不能证明程序身份或需要修复。 */
export function useWheelGuide({ termRef, containerRef }: Params) {
  const [owner, setOwner] = useState<WheelOwner>("unknown");
  const [popoverOpen, setPopoverOpen] = useState(false);
  useEffect(() => {
    const term = termRef.current, container = containerRef.current;
    if (!term || !container) return;
    attachShiftWheel(term);
    return attachTerminalScrollControls(term, container, {
      speed: loadTuiScrollSpeed, onOwnerChange: setOwner,
    });
  }, [termRef, containerRef]);
  const openPopover = useCallback(() => setPopoverOpen(true), []);
  const closePopover = useCallback(() => setPopoverOpen(false), []);
  return { owner, popoverOpen, openPopover, closePopover };
}
