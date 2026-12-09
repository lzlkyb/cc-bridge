import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { attachShiftWheel, type WheelOwner } from "../lib/terminalScroll";
import { attachTerminalScrollControls } from "../lib/terminalScrollControls";
import { loadTuiScrollSpeed } from "../lib/terminalScrollSpeed";

interface Params {
  sessionId: string;
  closed: boolean;
  termRef: RefObject<Terminal | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  /** 会话正在等回答：滚动 UI 整体停手（判据与手机翻页一致）。 */
  blocked?: () => boolean;
}

/** 仅显示实际滚轮路径；模式切换不能证明程序身份或需要修复。 */
export function useWheelGuide({ termRef, containerRef, blocked }: Params) {
  const [owner, setOwner] = useState<WheelOwner>("unknown");
  const [popoverOpen, setPopoverOpen] = useState(false);
  // 挂载只做一次；`blocked` 是父级每次渲染新建的函数，靠 ref 而不是依赖它重挂监听
  // （重挂会丢 thumb 拖拽中的指针捕获与淡出计时）。
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  useEffect(() => {
    const term = termRef.current, container = containerRef.current;
    if (!term || !container) return;
    attachShiftWheel(term);
    return attachTerminalScrollControls(term, container, {
      speed: loadTuiScrollSpeed,
      onOwnerChange: setOwner,
      blocked: () => blockedRef.current?.() === true,
    });
  }, [termRef, containerRef]);
  const openPopover = useCallback(() => setPopoverOpen(true), []);
  const closePopover = useCallback(() => setPopoverOpen(false), []);
  return { owner, popoverOpen, openPopover, closePopover };
}
