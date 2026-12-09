// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { attachTerminalScrollControls } from "./terminalScrollControls";
import { TUI_EDGE_SEQ } from "./terminalThumbMath";
import { isSynthWheel, isTuiScrollUiTarget } from "./terminalScroll";

/**
 * 自绘滚动条的**接线**测试（纯函数那套在 `terminalScrollControls.test.ts`）。
 *
 * 这里只守一类事：滚轮压在滚动 UI 的不同部位时，到底有没有把「这一格」送到远端。
 * 2026-12-08 审查的 P1-2 就出在这——胶囊是轨道的兄弟节点，纯函数完全测不到，
 * 只能靠「三种目标各派发一次、数合成事件」才发现压在胶囊上时一个都没发。
 */

/** jsdom 没有 ResizeObserver。接线层只在尺寸变化时读布局，空壳足够。 */
class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

type FakeTerm = Terminal & { input: ReturnType<typeof vi.fn> };

interface Harness {
  term: FakeTerm;
  container: HTMLElement;
  element: HTMLElement;
  /** 只数「本模块合成」的 wheel，屏幕自身的冒泡不算。 */
  synthWheels: () => number;
  /** 触发一次 `onScroll`（xterm 滚动/内容变化时才回调接线层重判归属）。 */
  refresh: () => void;
  detach: () => void;
}

function makeHarness(): Harness {
  const container = document.createElement("div");
  const element = document.createElement("div");
  element.className = "xterm";
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  element.append(screen);
  container.append(element);

  const term = {
    element,
    cols: 80,
    rows: 24,
    options: { theme: {}, scrollback: 1000, disableStdin: false },
    // 普通屏 + 鼠标追踪 = forwardMain，正是 Claude Code 那一档。
    modes: { mouseTrackingMode: "any" },
    buffer: {
      active: { type: "normal", viewportY: 0, baseY: 200 },
      onBufferChange: () => ({ dispose() {} }),
    },
    onScroll: (cb: () => void) => { scrollCb = cb; return { dispose() {} }; },
    onWriteParsed: () => ({ dispose() {} }),
    onData: () => ({ dispose() {} }),
    input: vi.fn(),
    focus: vi.fn(),
    scrollToBottom: vi.fn(),
    hasSelection: () => false,
    getSelectionPosition: () => undefined,
    select: vi.fn(),
  } as unknown as FakeTerm;

  let synth = 0;
  let scrollCb: (() => void) | null = null;
  element.addEventListener("wheel", (event) => {
    if (isSynthWheel(event as WheelEvent)) synth += 1;
  });

  return {
    term,
    container,
    element,
    synthWheels: () => synth,
    refresh: () => scrollCb?.(),
    detach: attachTerminalScrollControls(term, container),
  };
}

describe("isTuiScrollUiTarget（滚动 UI 的命中范围）", () => {
  it("轨道、thumb、胶囊都算——胶囊是兄弟节点，漏了它滚轮就只动条子不动内容", () => {
    const bar = document.createElement("div");
    bar.className = "tui-sb";
    const thumb = document.createElement("div");
    thumb.className = "tui-sb-thumb";
    bar.append(thumb);
    const pill = document.createElement("button");
    pill.className = "tui-sb-pill";

    expect(isTuiScrollUiTarget(bar)).toBe(true);
    expect(isTuiScrollUiTarget(thumb)).toBe(true);
    expect(isTuiScrollUiTarget(pill)).toBe(true);
  });

  it("终端屏幕内部不算（那一格由 xterm 自己转发，补发就会滚两倍）", () => {
    const screen = document.createElement("div");
    screen.className = "xterm-screen";
    const row = document.createElement("div");
    screen.append(row);
    expect(isTuiScrollUiTarget(row)).toBe(false);
    expect(isTuiScrollUiTarget(screen)).toBe(false);
    expect(isTuiScrollUiTarget(null)).toBe(false);
  });
});

describe("attachTerminalScrollControls（滚轮 → 远端的接线）", () => {
  let h: Harness;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    h = makeHarness();
  });

  afterEach(() => {
    h.detach();
    vi.unstubAllGlobals();
  });

  const wheelOn = (target: Element, deltaY = 1) =>
    target.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));

  it("🔴 滚轮压在「回到最新」胶囊上：必须补发一格（否则 thumb 动了、屏幕没动）", () => {
    wheelOn(h.container.querySelector(".tui-sb-pill") as Element);
    expect(h.synthWheels()).toBe(1);
  });

  it("滚轮压在轨道上：同样补发一格", () => {
    wheelOn(h.container.querySelector(".tui-sb") as Element);
    expect(h.synthWheels()).toBe(1);
  });

  it("滚轮压在终端屏幕上：不补发（xterm 自己会转发，补发等于滚两倍）", () => {
    wheelOn(h.element.querySelector(".xterm-screen") as Element);
    expect(h.synthWheels()).toBe(0);
  });

  it("🔴 输入闸闭着时点胶囊：序列发不出去，也不能谎报「已回底」", () => {
    const pill = h.container.querySelector(".tui-sb-pill") as HTMLElement;
    h.term.options.disableStdin = true;
    pill.click();
    expect(h.term.input).not.toHaveBeenCalled();
    // 闸开了才真的发 Ctrl+End
    h.term.options.disableStdin = false;
    pill.click();
    expect(h.term.input).toHaveBeenCalledWith(TUI_EDGE_SEQ.end, false);
  });

  it("🔴 正文滚轮（xterm 会 stopPropagation）：位置照样要跟着走", () => {
    const pill = h.container.querySelector(".tui-sb-pill") as HTMLElement;
    const screen = h.element.querySelector(".xterm-screen") as HTMLElement;
    // 先把本地视口放回底部：胶囊的显隐只跟「离底」有关。
    (h.term.buffer.active as { viewportY: number }).viewportY = 200;
    h.refresh();
    // 模拟 xterm 的 wheel handler：强制断流，容器冒泡阶段永远收不到。
    screen.addEventListener("wheel", (event) => event.stopPropagation());
    expect(pill.hidden).toBe(true);
    wheelOn(screen, -1);
    // 位置离开底部 ⇒ 出现「回到最新」；冒泡监听时这一格完全收不到，胶囊永远不出现。
    expect(pill.hidden).toBe(false);
  });

  it("🔴 Shift 把本地视口留在半空：远端档也要给出「回到最新」出口", () => {
    // harness 默认 viewportY=0 / baseY=200（已离开底部），虚拟位置仍是最新。
    const pill = h.container.querySelector(".tui-sb-pill") as HTMLElement;
    expect(pill.hidden).toBe(false);
  });

  it("🔴 拖拽中途归属切回本地：不再把 Ctrl+Home 发到本地 shell", () => {
    const thumb = h.container.querySelector(".tui-sb-thumb") as HTMLElement;
    thumb.setPointerCapture = () => {};
    thumb.releasePointerCapture = () => {};
    thumb.hasPointerCapture = () => true;
    const pointer = (type: string, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { button: 0, clientY, pointerId: 1 });
      return event;
    };
    thumb.dispatchEvent(pointer("pointerdown", 400));
    // TUI 退出：鼠标追踪关掉 ⇒ 归属变 local，刷新后拖拽必须整体作废。
    (h.term.modes as { mouseTrackingMode: string }).mouseTrackingMode = "none";
    h.refresh();
    thumb.dispatchEvent(pointer("pointermove", 0));
    expect(h.term.input).not.toHaveBeenCalledWith(TUI_EDGE_SEQ.home, false);
  });
});
