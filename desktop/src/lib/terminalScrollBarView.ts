import type { Terminal } from "@xterm/xterm";
import { TUI_IDLE_FADE_MS, TUI_HOVER_ZONE_PX, TUI_THUMB_MIN_PX, TUI_VIRTUAL_TOTAL, thumbMetrics } from "./terminalThumbMath";

/**
 * 终端自绘滚动条的**视图层**：建 DOM、画 thumb、管胶囊显隐与自动淡出。
 *
 * 只负责「长什么样、显示没显示」，不知道位置是怎么算出来的、更不知道滚轮要发给谁——
 * 那些在 `terminalScrollControls.ts`。这样拆的直接原因是体量：整块 506 行里约 120 行
 * 是纯渲染，和状态机混在一起改哪边都要重读全文（2026-12-08）。
 *
 * 类名与 `data-*` 标记是**对外契约**（`useSshTerminalSelect` 靠 `data-tui-scrollbar`
 * 排除选区手势，CSS 靠 `.tui-sb` 定位），改名前先搜一遍。
 */
export interface ScrollBarView {
  bar: HTMLElement;
  thumb: HTMLElement;
  latest: HTMLButtonElement;
  /** 按 `pos` 重画 thumb。尺寸没变就不写样式（`onWriteParsed` 每批输出都会调）。 */
  render(pos: number): void;
  /** 胶囊显隐：TUI 档按虚拟位置判，本地档按真实 `viewportY`。 */
  refreshPill(pos: number, remote: boolean): void;
  /** 显示并重置淡出计时。 */
  show(): void;
  /** 立刻隐藏并停表（切回本地档时用）。 */
  hide(): void;
  setDragging(dragging: boolean): void;
  /** 指针是否落在右缘热区。用缓存右缘，不读布局。 */
  nearRightEdge(clientX: number): boolean;
  /** thumb 当前像素高度（拖动要扣掉它才算可走行程）。 */
  thumbPx(): number;
  /** 轨道高度（缓存；没测过时现场测一次）。 */
  trackPx(): number;
  /** TUI 档接管/交还：显示自绘条并重画，或整个隐藏。 */
  setOwned(owned: boolean): void;
  dispose(): void;
}

export function createScrollBarView(
  doc: Document,
  term: Terminal,
  container: HTMLElement,
): ScrollBarView {
  /* ── DOM ── */
  const bar = doc.createElement("div");
  bar.className = "tui-sb";
  // `data-tui-scrollbar` 让 useSshTerminalSelect 认出「这是滚动条，别启动选区手势」。
  bar.dataset.tuiScrollbar = "";
  bar.dataset.visible = "0";
  bar.style.display = "none";
  const thumb = doc.createElement("div");
  thumb.className = "tui-sb-thumb";
  bar.append(thumb);

  const latest = doc.createElement("button");
  latest.type = "button";
  latest.className = "tui-sb-pill";
  latest.textContent = "↓ 回到最新";
  latest.title = "回到最新终端输出";
  latest.setAttribute("aria-label", "回到最新终端输出");
  // 与轨道同一个标记：滚轮压在胶囊上时 xterm 收不到，必须由接线层补发；
  // 顺带让 `isTuiScrollbarTarget` 也把「点胶囊」排除在选区手势之外。
  latest.dataset.tuiScrollbar = "";
  latest.hidden = true;

  container.append(bar, latest);

  /* ── 缓存：渲染路径永不读布局 ── */
  let lastPos = TUI_VIRTUAL_TOTAL;
  let lastTop = Number.NaN;
  let lastHeight = Number.NaN;
  // 轨道高度与容器右缘。`render` 每批输出都会跑，`nearRightEdge` 每次 mousemove 都会跑；
  // 每次都 `clientHeight` / `getBoundingClientRect()` 就是持续强制同步布局。
  let track = 0;
  let rightEdge = Number.NaN;

  const measure = (): number => {
    const height = bar.clientHeight;
    if (height > 0) track = height;
    rightEdge = container.getBoundingClientRect().right;
    return track;
  };

  const setVar = (name: string, value: string | undefined) => {
    if (!value || bar.style.getPropertyValue(name) === value) return;
    bar.style.setProperty(name, value);
  };

  const render = (pos: number) => {
    lastPos = pos;
    // 对外可观测的虚拟位置：接线测试靠它数「这一格到底有没有记进条子」。
    // 只用于诊断/测试，渲染逻辑不读它。
    const posText = String(pos);
    if (bar.dataset.pos !== posText) bar.dataset.pos = posText;
    const px = track || measure();
    if (px <= 0) return;
    const { topPx, heightPx } = thumbMetrics(pos, TUI_VIRTUAL_TOTAL, term.rows || 24, px);
    const top = Math.round(topPx);
    const height = Math.round(heightPx);
    if (top !== lastTop) {
      thumb.style.top = `${top}px`;
      lastTop = top;
    }
    if (height !== lastHeight) {
      thumb.style.height = `${height}px`;
      lastHeight = height;
    }
    // 颜色直接读主题里已有的 scrollbarSlider* 三档：8 套预设零维护。
    // 换主题后第一次重画（滚动/悬停）即生效——xterm 没有公开的主题变更事件。
    const theme = term.options.theme;
    setVar("--tui-sb-thumb", theme?.scrollbarSliderBackground);
    setVar("--tui-sb-hover", theme?.scrollbarSliderHoverBackground);
    setVar("--tui-sb-active", theme?.scrollbarSliderActiveBackground);
  };

  const refreshPill = (pos: number, remote: boolean) => {
    const active = term.buffer.active;
    // Shift 滚轮只动本地视口、不改虚拟位置：远端档下原生滑块被 CSS 藏了，
    // 若只按 `pos` 判，视口停在半空时胶囊和滑块会同时不可见——「回到底部」没有入口。
    const leftBottom = active.type === "normal" && active.viewportY < active.baseY;
    if (remote) {
      latest.hidden = !leftBottom && pos >= TUI_VIRTUAL_TOTAL - 0.5;
      return;
    }
    latest.hidden = !leftBottom;
  };

  /* ── 淡出 ── */
  let visible = false;
  let fadeTimer = 0;
  let dragging = false;

  const setVisible = (next: boolean) => {
    if (visible === next) return;
    visible = next;
    bar.dataset.visible = next ? "1" : "0";
  };
  const armFade = () => {
    window.clearTimeout(fadeTimer);
    if (dragging) return;
    fadeTimer = window.setTimeout(() => setVisible(false), TUI_IDLE_FADE_MS);
  };
  const show = () => {
    setVisible(true);
    armFade();
  };
  const hide = () => {
    window.clearTimeout(fadeTimer);
    setVisible(false);
  };

  const setOwned = (owned: boolean) => {
    if (!owned) {
      bar.style.display = "none";
      hide();
      return;
    }
    // 隐藏期间窗口可能改过尺寸：重新露出来时强制重测一次轨道高度。
    const wasHidden = bar.style.display === "none";
    bar.style.display = "";
    if (wasHidden) track = 0;
    render(lastPos);
  };

  const onEnter = () => {
    window.clearTimeout(fadeTimer);
    setVisible(true);
  };

  const resize = new ResizeObserver(() => {
    // 尺寸变化是「轨道高度 / 右缘可能变了」的唯一信号：在这里测一次，渲染路径就永不读布局。
    measure();
    render(lastPos);
  });
  resize.observe(container);
  resize.observe(bar);

  bar.addEventListener("pointerenter", onEnter);
  bar.addEventListener("pointerleave", armFade);

  return {
    bar,
    thumb,
    latest,
    render,
    refreshPill,
    show,
    hide,
    setDragging(next) {
      dragging = next;
      // 松手后重新排期淡出；按下时 `armFade` 会因 dragging 直接返回，等于停表。
      if (!next) armFade();
    },
    nearRightEdge(clientX) {
      // `NaN` = ResizeObserver 还没跑过（jsdom 里就是这样）。现场测一次，
      // 否则 `0 - clientX <= 24` 恒真，条子会一直亮着。
      if (!Number.isFinite(rightEdge)) rightEdge = container.getBoundingClientRect().right;
      return rightEdge - clientX <= TUI_HOVER_ZONE_PX;
    },
    thumbPx: () => (Number.isFinite(lastHeight) ? lastHeight : TUI_THUMB_MIN_PX),
    trackPx: () => track || measure(),
    setOwned,
    dispose() {
      window.clearTimeout(fadeTimer);
      resize.disconnect();
      bar.removeEventListener("pointerenter", onEnter);
      bar.removeEventListener("pointerleave", armFade);
      bar.remove();
      latest.remove();
    },
  };
}
