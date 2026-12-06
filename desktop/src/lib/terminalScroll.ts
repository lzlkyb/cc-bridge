import type { Terminal } from "@xterm/xterm";
import { isSelectHold, setSelectHold } from "./terminalInputHold";
import { releaseFit } from "./terminalFitGate";
export type WheelOwner = "local" | "forward" | "forwardMain" | "arrows" | "unknown";

/**
 * 滚轮归属判定：纯函数便于单测；接线层负责喂这两个信号（零轮询）。
 */
export function wheelOwner(bufferType: string, mouseWheel: boolean | undefined, scrollback = 1000): WheelOwner {
  if (!["normal", "alternate"].includes(bufferType) || mouseWheel === undefined) return "unknown";
  if (mouseWheel) return bufferType === "alternate" ? "forward" : "forwardMain";
  // xterm 在没有 scrollback 的缓冲中把滚轮转换成方向键；这不意味着能翻完整历史。
  return bufferType === "alternate" || scrollback === 0 ? "arrows" : "local";
}

/**
 * TUI 滚动条激活判定（= wheelOwner 为 forward）。保留为独立导出：
 * 滚动条本体只关心「画不画」，归属徽章才关心四态。
 */
export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * 合成 wheel 的触发坐标。
 *
 * 🔴 为什么不能一律用屏幕中心：Claude Code 的滚轮处理是**按坐标做命中测试**的——
 * `dispatchWheelEvent` 拿 (col,row) 反查命中的节点，再往上找带 onWheel 的祖先，
 * 找不到才退回聚焦元素。屏幕正中恰好是权限对话框 / 多选项列表的常规位置，于是
 * 「拖滚动条」变成「移动对话框选项」，甚至一路滚到 "No"（对应 TUI 内滚动视图的
 * wheelup/wheeldown 绑定只在滚动视图获得焦点时才生效）。
 *
 * 优先取真实指针位置（拖 thumb / 点轨道时的鼠标坐标）并夹进屏幕矩形：夹紧是必需的，
 * 落在屏幕外的坐标不会命中任何节点，等于把滚轮丢给未知的 fallback。
 * 没有指针可用时（程序化滚动）才回退屏幕中心。
 */
export function wheelPoint(
  rect: RectLike | null,
  pointer: { x: number; y: number } | null,
): { x: number; y: number } {
  if (!rect) return { x: pointer?.x ?? 0, y: pointer?.y ?? 0 };
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  if (!pointer) return { x: cx, y: cy };
  if (rect.width <= 2 || rect.height <= 2) return { x: cx, y: cy };
  return {
    x: Math.min(Math.max(pointer.x, rect.left + 1), rect.left + rect.width - 1),
    y: Math.min(Math.max(pointer.y, rect.top + 1), rect.top + rect.height - 1),
  };
}

const SYNTH_WHEEL_FLAG = "__ccbSynthWheel";

/** 给本模块合成的滚动条 wheel 打标记：选择态守卫据此放行，否则会把自己的事件吞掉。 */
export function markSynthWheel(e: WheelEvent): void {
  (e as WheelEvent & Record<string, unknown>)[SYNTH_WHEEL_FLAG] = true;
}

/** 是否为本模块合成的滚动条 wheel。 */
export function isSynthWheel(e: WheelEvent): boolean {
  return Boolean((e as WheelEvent & Record<string, unknown>)[SYNTH_WHEEL_FLAG]);
}


const SCROLLBAR_ATTR = "data-tui-scrollbar";
export function isTuiScrollbarTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(`[${SCROLLBAR_ATTR}]`);
}

/**
 * 每个终端最后一次真实指针位置（屏幕坐标）。
 *
 * 桌面按钮和手机滚轮都要用它：Claude Code 按坐标做命中测试，取不到真实指针就只能
 * 退回屏幕中心，而屏幕中心常常正对着对话框——那样「滚动」就变成了「移动选项」。
 * 放在模块级是为了让手机那条路径（没有指针事件的上下文）也能读到同一份位置。
 */
const LAST_POINTER = new WeakMap<Terminal, { x: number; y: number }>();

/** 这个终端此刻该由谁接滚轮。与 `attachTerminalScrollControls` 的徽章判定同一口径。 */
function ownerOf(term: Terminal): WheelOwner {
  const mode = term.modes?.mouseTrackingMode;
  return wheelOwner(
    term.buffer.active.type,
    mode === undefined ? undefined : mode !== "none" && mode !== "x10",
    term.options.scrollback
  );
}

/**
 * 这一档归属能不能把滚轮送到远端程序。
 *
 * `forward`（备用屏 + 鼠标追踪）与 `forwardMain`（普通屏 + 鼠标追踪）都能；
 * 其余两档不行：
 * - `local` 只翻本地 scrollback，对远端没有任何作用；
 * - `arrows` 是 xterm 把滚轮改写成方向键的那一档，发出去等于按方向键（会动光标/选项）。
 */
export function acceptsRemoteWheel(owner: WheelOwner): boolean {
  return owner === "forward" || owner === "forwardMain";
}

/**
 * 往远端应用发滚轮：合成 `WheelEvent` 打到 xterm 的屏幕元素上，由 xterm 编码成 SGR 交给 PTY。
 *
 * 返回是否真的发出去了。放行 `forward` 与 `forwardMain`（判据见 [`acceptsRemoteWheel`]）。
 *
 * 🔴 `forwardMain` 是 2026-12-06 才放开的，它正是 **Claude Code 所在的那一档**：
 * inline 渲染是普通屏，但它开着鼠标追踪，所以桌面滚轮一直能滚（xterm 原生转发）。
 * 以前排除它的理由是「按坐标命中可能落到对话框选项上」——屏幕中心恰好是权限框常驻的
 * 位置，滚一格就把选中项挪走了。现在这条风险交给**审批态闸门**处理：手机那条路
 * （`useMobileWheel`）在该会话 `agent.state === "blocked"` 时根本不发。桌面右下角那组
 * 按钮不在这一档显示（`up.hidden = owner !== "forward"`），所以它们的口径没变。
 *
 * 残余风险照实写在这里：没有指针可用时 [`wheelPoint`] 回退屏幕中心，若程序正在等回答
 * 却没上报 blocked，坐标仍可能落在选项上。权衡是「宁可在极少数情况下挪一下选中项，
 * 也不要手机上滑了半天什么都没发生」。
 *
 * 这条函数同时服务桌面按钮和手机端，所以不能依赖某个组件的作用域状态——owner 与指针
 * 都在这里现取。
 */
export function scrollRemoteLines(term: Terminal, direction: -1 | 1, steps = 1): boolean {
  const element = term.element;
  if (!element) return false;
  if (!acceptsRemoteWheel(ownerOf(term))) return false;
  if (isSelectHold(term)) return false;
  const screen = element.querySelector(".xterm-screen");
  if (!screen) return false;
  const target = wheelPoint(screen.getBoundingClientRect(), LAST_POINTER.get(term) ?? null);
  const count = Math.min(Math.max(Math.round(steps) || 1, 1), 8);
  for (let i = 0; i < count; i++) {
    const event = new WheelEvent("wheel", {
      deltaMode: 1, deltaY: direction, clientX: target.x, clientY: target.y,
      bubbles: true, cancelable: true,
    });
    markSynthWheel(event);
    element.dispatchEvent(event);
  }
  term.focus();
  return true;
}

interface ScrollControlsOptions {
  onOwnerChange?: (owner: WheelOwner) => void;
  speed?: () => number;
}

/** Remote history only supports relative navigation. The local buffer exposes its real position. */
export function attachTerminalScrollControls(term: Terminal, container: HTMLElement, opts: ScrollControlsOptions = {}): () => void {
  const element = term.element;
  if (!element) return () => {};
  const doc = container.ownerDocument;
  const controls = doc.createElement("div");
  controls.setAttribute(SCROLLBAR_ATTR, "");
  controls.className = "absolute right-3 bottom-3 z-[15] items-center gap-1";
  const button = (label: string, name: string, run: () => void) => {
    const el = doc.createElement("button");
    el.type = "button";
    el.textContent = label;
    el.title = name;
    el.setAttribute("aria-label", name);
    el.className = "min-h-6 rounded-md border border-border bg-card px-2 text-xs text-foreground shadow-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
    el.addEventListener("click", run);
    controls.append(el);
    return el;
  };
  let owner: WheelOwner | undefined;
  const rememberTarget = (event: MouseEvent) => {
    if (!event.buttons && event.target instanceof Element && event.target.closest(".xterm-screen")) {
      LAST_POINTER.set(term, { x: event.clientX, y: event.clientY });
    }
  };
  const scrollRemote = (direction: -1 | 1) => {
    scrollRemoteLines(term, direction, opts.speed?.() ?? 1);
  };
  const up = button("上翻", "向上滚动远端应用", () => scrollRemote(-1));
  const down = button("下翻", "向下滚动远端应用", () => scrollRemote(1));
  const latest = button("回到最新", "回到最新终端输出", () => { term.scrollToBottom(); term.focus(); });
  container.append(controls);

  const refresh = () => {
    const active = term.buffer.active;
    // X10 只报告按下，不报告滚轮；不能仅凭 CSS 类判为程序接收滚轮。
    // 判定口径与 `scrollRemoteLines` 共用 `ownerOf`：两处各写一遍迟早会漂移。
    const next = ownerOf(term);
    if (next !== owner) {
      LAST_POINTER.delete(term);
      owner = next;
      opts.onOwnerChange?.(next);
    }
    up.hidden = down.hidden = owner !== "forward";
    latest.hidden = active.type !== "normal" || active.viewportY >= active.baseY;
    controls.style.display = up.hidden && latest.hidden ? "none" : "flex";
  };
  const buffer = term.buffer.onBufferChange(refresh);
  const scroll = term.onScroll(refresh);
  const parsed = term.onWriteParsed(refresh);
  const observer = new MutationObserver(refresh);
  observer.observe(element, { attributes: true, attributeFilter: ["class"] });
  element.addEventListener("mousemove", rememberTarget);
  refresh();
  return () => {
    buffer.dispose();
    scroll.dispose();
    parsed.dispose();
    observer.disconnect();
    element.removeEventListener("mousemove", rememberTarget);
    controls.remove();
  };
}
export function shiftWheelLines(deltaY: number, deltaMode: number): number {
  if (deltaY === 0) return 0;
  if (deltaMode === 1) return Math.trunc(deltaY);
  // 像素模式：每 34px 记 1 行（WheelEvent 一格通常 100~120px ≈ 3 行），不足 1 行按 1 行算。
  const lines = Math.trunc(deltaY / 34);
  if (lines === 0) return deltaY > 0 ? 1 : -1;
  return lines;
}

/** 给终端挂上 Shift+滚轮本地滚动。返回卸载函数（xterm 只有一个 custom wheel 槽位，重复挂会顶掉前一个）。 */
export function attachShiftWheel(term: Terminal): void {
  term.attachCustomWheelEventHandler((e) => {
    if (!e.shiftKey) return true;
    const lines = shiftWheelLines(e.deltaY, e.deltaMode);
    if (lines !== 0 && term.buffer.active.type === "normal") term.scrollLines(lines);
    return false;
  });
}

export function attachSelectWheelGuard(
  container: HTMLElement,
  getTerm: () => Terminal | null,
  selecting: () => boolean = () => false,
): () => void {
  const swallow = (e: WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const onWheel = (e: WheelEvent) => {
    if (selecting()) { swallow(e); e.stopImmediatePropagation(); return; }
    if (isSynthWheel(e)) return;
    const term = getTerm();
    // Shift 滚轮只翻普通屏历史。在备用屏也要拦住，免得滚动终端外层。
    if (e.shiftKey) {
      swallow(e);
      const lines = shiftWheelLines(e.deltaY, e.deltaMode);
      if (lines !== 0 && term?.buffer?.active.type !== "alternate") term?.scrollLines(lines);
      return;
    }
    if (!term) return;
    // 兜底自检：选择手势收尾若被异常路径漏掉，输入闸会一直闭着（键盘鼠标全哑）。
    // 用户滚了一格就是「已经不在选择」的最强信号——顺手松开，下一次点击/输入即恢复。
    // 尺寸闸同源（同一批释放点），漏了就再也 fit 不动，一起松。
    if (isSelectHold(term)) setSelectHold(term, false);
    releaseFit(term);
  };
  container.addEventListener("wheel", onWheel, { capture: true, passive: false });
  return () => container.removeEventListener("wheel", onWheel, { capture: true });
}
