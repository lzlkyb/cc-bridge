// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { attachTerminalScrollControls } from "./terminalScrollControls";
import { TUI_EDGE_SEQ, TUI_VIRTUAL_TOTAL } from "./terminalThumbMath";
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
  /** 模拟远端在等回答（权限框 / 提问框）。 */
  setBlocked: (next: boolean) => void;
  /** 模拟键盘输入（`term.onData`）。 */
  type: (chunk: string) => void;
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

  // 默认停在底部：自绘条处于「接管」档（TUI 正在滚远端内容）。
  const active = { type: "normal", viewportY: 200, baseY: 200 };
  const term = {
    element,
    cols: 80,
    rows: 24,
    options: { theme: {}, scrollback: 1000, disableStdin: false },
    // 普通屏 + 鼠标追踪 = forwardMain，正是 Claude Code 那一档。
    modes: { mouseTrackingMode: "any" },
    buffer: {
      active,
      onBufferChange: () => ({ dispose() {} }),
    },
    onScroll: (cb: () => void) => { scrollCb = cb; return { dispose() {} }; },
    onWriteParsed: () => ({ dispose() {} }),
    onData: (cb: (chunk: string) => void) => { dataCb = cb; return { dispose() {} }; },
    input: vi.fn(),
    focus: vi.fn(),
    scrollToBottom: vi.fn(() => { active.viewportY = active.baseY; }),
    hasSelection: () => false,
    getSelectionPosition: () => undefined,
    select: vi.fn(),
  } as unknown as FakeTerm;

  let synth = 0;
  let scrollCb: (() => void) | null = null;
  let dataCb: ((chunk: string) => void) | null = null;
  let blocked = false;
  element.addEventListener("wheel", (event) => {
    if (isSynthWheel(event as WheelEvent)) synth += 1;
  });

  return {
    term,
    container,
    element,
    synthWheels: () => synth,
    refresh: () => scrollCb?.(),
    setBlocked: (next) => { blocked = next; },
    type: (chunk) => dataCb?.(chunk),
    detach: attachTerminalScrollControls(term, container, { blocked: () => blocked }),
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
    // 把视口挪进历史（Shift 滚轮的效果）；虚拟位置仍是最新（200）。
    (h.term.buffer.active as { viewportY: number }).viewportY = 120;
    h.refresh();
    const pill = h.container.querySelector(".tui-sb-pill") as HTMLElement;
    expect(pill.hidden).toBe(false);
  });

  it("🔴 视口在本地历史里：自绘条让位给 xterm 原生滑块（条子不许再说谎）", () => {
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    expect(h.element.hasAttribute("data-tui-scrollbar-owned")).toBe(true);
    (h.term.buffer.active as { viewportY: number }).viewportY = 120;
    h.refresh();
    expect(h.element.hasAttribute("data-tui-scrollbar-owned")).toBe(false);
    expect(bar.style.display).toBe("none");
    // 回到底部：自绘条收回接管权。
    (h.term.buffer.active as { viewportY: number }).viewportY = 200;
    h.refresh();
    expect(h.element.hasAttribute("data-tui-scrollbar-owned")).toBe(true);
    expect(bar.style.display).toBe("");
  });

  it("🔴 本地历史里滚正文：虚拟位置不动（自绘条已经让位）", () => {
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    (h.term.buffer.active as { viewportY: number }).viewportY = 120;
    h.refresh();
    const before = bar.dataset.pos;
    wheelOn(h.element.querySelector(".xterm-screen") as Element, -1);
    expect(bar.dataset.pos).toBe(before);
  });

  it("🔴 Ctrl / Meta + 滚轮是字号缩放：不许动条子（S1）", () => {
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    const screen = h.element.querySelector(".xterm-screen") as Element;
    const before = bar.dataset.pos;
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      screen.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true, ...mod }));
      expect(bar.dataset.pos).toBe(before);
    }
  });

  it("🔴 Shift + 滚轮只翻本地历史：不许动条子", () => {
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    const before = bar.dataset.pos;
    (h.element.querySelector(".xterm-screen") as Element).dispatchEvent(
      new WheelEvent("wheel", { deltaY: -1, shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(bar.dataset.pos).toBe(before);
  });

  it("🔴 等回答（权限框）：滚轮既不动条子，也不许把这一格送给远端（S2）", () => {
    h.setBlocked(true);
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    const before = bar.dataset.pos;
    const e = new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true });
    (h.element.querySelector(".xterm-screen") as Element).dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(bar.dataset.pos).toBe(before);
    expect(h.synthWheels()).toBe(0);
  });

  it("🔴 等回答时 arrows 档也必须拦：那一格会被编成方向键，照样挪对话框选项", () => {
    // 备用屏 + 未开鼠标追踪 = arrows 档：滚轮被 xterm 改写成 ↑/↓ 发给远端。
    (h.term.buffer.active as { type: string }).type = "alternate";
    (h.term.modes as { mouseTrackingMode: string }).mouseTrackingMode = "none";
    h.refresh();
    h.setBlocked(true);
    const e = new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true });
    (h.element.querySelector(".xterm-screen") as Element).dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(h.synthWheels()).toBe(0);
  });

  it("等回答时 local 档仍可本地翻历史：不再发给远端，拦它没有意义", () => {
    (h.term.buffer.active as { type: string }).type = "normal";
    (h.term.modes as { mouseTrackingMode: string }).mouseTrackingMode = "none";
    h.refresh();
    h.setBlocked(true);
    const e = new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true });
    (h.element.querySelector(".xterm-screen") as Element).dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it("🔴 等回答时点胶囊：只回本地底部，不发 Ctrl+End（那在对话框里等于跳选项）", () => {
    const pill = h.container.querySelector(".tui-sb-pill") as HTMLElement;
    (h.term.buffer.active as { viewportY: number }).viewportY = 120;
    h.refresh();
    h.setBlocked(true);
    pill.click();
    expect(h.term.scrollToBottom).toHaveBeenCalled();
    expect(h.term.input).not.toHaveBeenCalled();
  });

  it("🔴 只有单独回车才算提交：粘贴里的换行不许把条子打回底部（S6）", () => {
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    wheelOn(h.element.querySelector(".xterm-screen") as Element, -1);
    const afterWheel = bar.dataset.pos;
    expect(afterWheel).not.toBe(String(TUI_VIRTUAL_TOTAL));
    h.type("ls\r");
    expect(bar.dataset.pos).toBe(afterWheel);
    h.type("\r");
    expect(bar.dataset.pos).toBe(String(TUI_VIRTUAL_TOTAL));
  });

  it("🔴 等回答时按回车是选项确认，不是提交：条子不许归底", () => {
    const bar = h.container.querySelector(".tui-sb") as HTMLElement;
    wheelOn(h.element.querySelector(".xterm-screen") as Element, -1);
    const afterWheel = bar.dataset.pos;
    h.setBlocked(true);
    h.type("\r");
    expect(bar.dataset.pos).toBe(afterWheel);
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
