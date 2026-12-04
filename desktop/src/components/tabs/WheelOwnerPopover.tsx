import { useEffect, useRef } from "react";

/** 通用说明只描述已知事件路径，不向未知程序发送应用专属命令。 */
export function WheelOwnerPopover({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault(); event.stopPropagation(); onClose();
    };
    const down = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", down, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", down, true);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [onClose]);
  return <div ref={ref} role="dialog" aria-label="滚轮操作说明" className="absolute right-3 bottom-3 z-30 w-[350px] max-w-[calc(100%-24px)] max-h-[calc(100%-24px)] overflow-y-auto rounded-xl border bg-card p-3.5 text-xs leading-relaxed shadow-pop">
    <h4 className="font-semibold">滚轮操作说明</h4>
    <p className="mt-2">滚轮交给当前程序处理，可能滚动内容或移动选项；程序自身的历史由程序提供。</p>
    <p className="mt-2 text-muted-foreground">按住 Shift 拖动可临时选字；Shift+滚轮可浏览普通终端已保留的历史。</p>
    <div className="mt-3 flex justify-end"><button type="button" className="rounded-md border px-3 py-1.5 hover:bg-muted" onClick={onClose}>知道了</button></div>
  </div>;
}
