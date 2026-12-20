import type { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

type BlinkHolder = { _renderer?: { _cursorBlinkStateManager?: { clear(): void } } };

/**
 * 卸掉 WebGL 渲染器。
 *
 * 🔴 不能直接 `addon.dispose()`：addon-webgl 0.19.0 的光标闪烁管理器没登记进销毁列表
 * （`WebglRenderer.ts:32`，上游 0.20 beta 才修，见 Eugeny/tabby#11718），它的定时器会
 * 一直跑下去，闭包拽住整个终端和滚动历史——每关一个还在闪光标的终端就漏一整个。
 * 先手动清掉它再销毁。升级到修好的正式版后删掉这一行。
 */
export function releaseWebgl(addon: WebglAddon): void {
  (addon as unknown as BlinkHolder)._renderer?._cursorBlinkStateManager?.clear();
  addon.dispose();
}

/**
 * 终端的 WebGL 渲染器：`attach` 挂上，`detach` 摘下（xterm 自动退回 DOM 渲染）。
 *
 * 上下文丢失（虚拟机 / 远程桌面 / 驱动回收）或 WebGL 不可用后，这个终端就一直用 DOM
 * 渲染，不再重试：坏驱动上反复重建只会反复丢。
 */
export function createTerminalWebgl(term: Terminal) {
  let addon: WebglAddon | null = null;
  let unavailable = false;
  const detach = () => {
    if (!addon) return;
    releaseWebgl(addon);
    addon = null;
  };
  const attach = () => {
    if (addon || unavailable) return;
    try {
      const next = new WebglAddon();
      next.onContextLoss(() => {
        unavailable = true;
        detach();
      });
      term.loadAddon(next);
      addon = next;
    } catch {
      unavailable = true;
    }
  };
  return { attach, detach };
}

export type TerminalWebgl = ReturnType<typeof createTerminalWebgl>;
