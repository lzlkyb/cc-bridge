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
 * 滚动 UI 的选择器：轨道（含 thumb）与「回到最新」胶囊。
 *
 * 🔴 胶囊是轨道的**兄弟节点**（`container.append(bar, latest)`），不在 `.tui-sb` 里面。
 * 只匹配 `.tui-sb` 的话，滚轮压在胶囊上时：xterm 收不到（胶囊不在它的子树里），我们也不补发
 * ⇒ 虚拟位置动了、屏幕没动——正是这次要消灭的「滚动条说谎」。而胶囊就压在右下角，
 * 恰好是鼠标常驻区（2026-12-08 审查 P1-2）。
 */
export const TUI_SCROLL_UI_SELECTOR = ".tui-sb, .tui-sb-pill";

/** 这个事件目标是滚动 UI 吗？是的话 xterm 根本收不到这一格滚轮，必须由调用方补发。 */
export function isTuiScrollUiTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(TUI_SCROLL_UI_SELECTOR);
}

/**
 * 每个终端最后一次真实指针位置（屏幕坐标）。
 *
 * 桌面按钮和手机滚轮都要用它：Claude Code 按坐标做命中测试，取不到真实指针就只能
 * 退回屏幕中心，而屏幕中心常常正对着对话框——那样「滚动」就变成了「移动选项」。
 * 放在模块级是为了让手机那条路径（没有指针事件的上下文）也能读到同一份位置。
 */
const LAST_POINTER = new WeakMap<Terminal, { x: number; y: number }>();

/** 这个终端此刻该由谁接滚轮。滚动控件与滚动条都靠它，避免两处各写一遍判定。 */
export function ownerOf(term: Terminal): WheelOwner {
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

/**
 * 记下这个终端最后一次真实指针位置（屏幕坐标），供 [`scrollRemoteLines`] 做命中测试。
 *
 * 由滚动控件在 `mousemove` / 拖 thumb 时喂进来；手机那条路径没有指针上下文，读到的就是
 * 桌面端最后一次的位置。没有任何记录时 `scrollRemoteLines` 才回退屏幕中心。
 */
export function notePointer(term: Terminal, x: number, y: number): void {
  LAST_POINTER.set(term, { x, y });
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

/** 滚轮期间要保住的选区快照（行号是**缓冲区绝对行**，与 `getSelectionPosition` 同口径）。 */
interface WheelSelection {
  anchor: { x: number; y: number };
  caret: { x: number; y: number };
  cols: number;
  buffer: string;
  scrollOnUserInput: boolean;
}

/**
 * 容器捕获阶段的滚轮守卫。三类滚轮各走一条路，**都不许「吞掉但什么都不做」**：
 *
 * 1. Shift+滚轮 → 本地翻历史（`arrows` 档还会改写成方向键发给远端，必须拦）。
 * 2. 拖选进行中 → 本地翻历史。输入闸闭着，远端收不到报告，但视口必须能滚，
 *    否则拖到屏幕边缘就够不到上面的内容；只改 `viewportY`，选区会自然延伸。
 * 3. 有选区 + `forward` / `forwardMain` → 放行给 xterm，事后重放选区。
 *    自绘滚动条合成的滚轮走同一条路，区别只在于不许 `preventDefault`。
 *
 * 第 3 类必须「快照 + 重放」：滚轮走 `triggerDataEvent(report, true)` ⇒ 用户输入 ⇒
 * `SelectionService` 清选区，并因 `scrollOnUserInput` 把视口弹回底部。所以临时关掉
 * `scrollOnUserInput`（不能用 `disableStdin`，那会让滚轮送不到远端），事后再 `select()`。
 *
 * 🔴 重放必须晚于整轮事件派发，且**不能用 `queueMicrotask`**（2026-12-09 实测）：
 * trusted 事件每个 listener 之后都有微任务检查点，微任务跑在 xterm 的 wheel 监听之前；
 * 此刻选区还在，`restoreSelection` 直接退出，随后 xterm 才清掉 ⇒ 真实滚轮永远丢选区。
 * 用 `setTimeout(0)` 排到派发结束之后，连续滚轮合并到同一个定时器。
 */
export function attachSelectWheelGuard(
  container: HTMLElement,
  getTerm: () => Terminal | null,
  selecting: () => boolean = () => false,
): () => void {
  let pending: WheelSelection | null = null;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;

  const swallow = (e: WheelEvent) => {
    e.preventDefault();
    // 用 stopImmediatePropagation 而不是 stopPropagation：字号缩放（useTerminalTypography）
    // 和自绘滚动条都在**同一个 container** 上注册捕获监听；stopPropagation 不会阻止同节点
    // 后续监听，于是 Ctrl+Shift+滚轮会同时滚本地历史 + 缩放字号（2026-12-09 实测）。
    e.stopImmediatePropagation();
  };

  /** 就地本地滚动：拦下事件（别让 xterm 再转发一格）并翻历史。备用屏没有历史，只拦不滚。 */
  const scrollLocal = (term: Terminal, e: WheelEvent) => {
    swallow(e);
    const lines = shiftWheelLines(e.deltaY, e.deltaMode);
    if (lines !== 0 && term.buffer?.active.type !== "alternate") term.scrollLines(lines);
  };

  /** 还原 `scrollOnUserInput` 并清空快照；返回仍可用的终端（已销毁/未挂载则 null）。 */
  const releaseHold = (): { snapshot: WheelSelection; term: Terminal } | null => {
    const snapshot = pending;
    pending = null;
    const term = getTerm();
    if (!snapshot || !term) return null;
    // 无论后面还重放不重放，`scrollOnUserInput` 都必须还原，否则「滚轮弹底」永久失效。
    if (term.options.scrollOnUserInput !== snapshot.scrollOnUserInput) {
      term.options.scrollOnUserInput = snapshot.scrollOnUserInput;
    }
    return { snapshot, term };
  };

  const restoreSelection = () => {
    const held = releaseHold();
    if (!held) return;
    const { snapshot, term } = held;
    // 缓冲切换 / 改列数 ⇒ 旧坐标指向别的行，重放只会选中一片错内容。
    if (term.buffer.active.type !== snapshot.buffer || term.cols !== snapshot.cols) return;
    // 这期间用户自己又选了一段：以用户为准，别覆盖。
    if (term.hasSelection()) return;
    const anchor = snapshot.anchor.y * snapshot.cols + snapshot.anchor.x;
    const caret = snapshot.caret.y * snapshot.cols + snapshot.caret.x;
    const first = Math.min(anchor, caret);
    const last = Math.max(anchor, caret);
    if (last <= first) return;
    // ⚠️ 矩形选能重放靠 xterm 内部 `_activeSelectionMode` 的粘性：`select()` 没有 mode 参数，
    // `clearSelection()` 也不重置它（6.0.0 实测）。升级 xterm 时请复查；raw 复制走 start/end
    // 范围，即使重放成流式选也仍按矩形还原。
    term.select(first % snapshot.cols, Math.floor(first / snapshot.cols), last - first);
  };

  /** 把重放排到本轮事件派发之后（见头注：trusted 事件里微任务会跑在 xterm 之前）。 */
  const scheduleRestore = () => {
    if (restoreTimer !== undefined) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
      restoreTimer = undefined;
      restoreSelection();
    }, 0);
  };

  const holdSelection = (term: Terminal) => {
    if (pending || !term.hasSelection()) return;
    // 只有这两档会把滚轮变成「用户输入」；`local` 档 xterm 自己滚视口、不清选区，
    // `arrows` 档发的是方向键（真的动了远端光标），重放旧选区反而误导。
    if (!acceptsRemoteWheel(ownerOf(term))) return;
    const range = term.getSelectionPosition();
    if (!range || !term.cols) return;
    pending = {
      anchor: { x: range.start.x, y: range.start.y },
      caret: { x: range.end.x, y: range.end.y },
      cols: term.cols,
      buffer: term.buffer.active.type,
      scrollOnUserInput: term.options.scrollOnUserInput !== false,
    };
    term.options.scrollOnUserInput = false;
    scheduleRestore();
  };

  const onWheel = (e: WheelEvent) => {
    const term = getTerm();
    if (!term) return;
    // 自己合成的滚动条滚轮：不能吞（xterm 还得靠它把这一格发给远端），但也**不能不管**——
    // 它走的是同一条 `triggerDataEvent(report, true)` ⇒ 一样会 `clearSelection()`。
    // 「拖滚动条看下面的内容」正是本次报障的高频路径，漏了这条等于只修了滚轮、没修滚动条。
    if (isSynthWheel(e)) { holdSelection(term); return; }
    // Shift 滚轮只翻普通屏历史。在备用屏也要拦住，免得滚动终端外层。
    if (e.shiftKey) { scrollLocal(term, e); return; }
    // 拖选进行中：输入闸闭着，远端收不到报告，但视口必须能滚（见头注第 2 条）。
    if (selecting()) { scrollLocal(term, e); return; }
    holdSelection(term);
    // 兜底自检：选择手势收尾若被异常路径漏掉，输入闸会一直闭着（键盘鼠标全哑）。
    // 用户滚了一格就是「已经不在选择」的最强信号——顺手松开，下一次点击/输入即恢复。
    // 尺寸闸同源（同一批释放点），漏了就再也 fit 不动，一起松。
    if (isSelectHold(term)) setSelectHold(term, false);
    releaseFit(term);
  };
  container.addEventListener("wheel", onWheel, { capture: true, passive: false });
  return () => {
    container.removeEventListener("wheel", onWheel, { capture: true });
    // 卸载时别把 `scrollOnUserInput` 永久留在 false（只还原选项，不重放选区）。
    if (restoreTimer !== undefined) clearTimeout(restoreTimer);
    restoreTimer = undefined;
    releaseHold();
  };
}
