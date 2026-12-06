import { useEffect, type RefObject } from "react";

/**
 * Esc 关闭浮层 / 抽屉。
 *
 * 监听挂在整个文档上，而不是只挂在容器自己的 onKeyDown 上：后者只在焦点位于容器内时才触发，
 * 而焦点很容易掉出去——点了「确认停止」之后那个按钮消失了，焦点就回到了页面主体。
 *
 * 焦点明确落在**别的控件**上时不拦（终端、命令面板、别的弹窗）：那里的 Esc 归那个控件——
 * 终端里的 Esc 是要发给远端的，不能被顺手关掉的面板吃掉。
 */
export function useEscapeToClose(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void
) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target;
      const elsewhere =
        target instanceof Node && target !== document.body && !containerRef.current?.contains(target);
      if (elsewhere) return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, containerRef, onClose]);
}
