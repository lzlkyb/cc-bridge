// @vitest-environment jsdom
import type { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";
import { attachTerminalScrollControls } from "./terminalScrollControls";
import { copyTerminalSelection, extendTerminalSelection, rememberSelectionShape } from "./terminalSelection";

vi.mock("../components/ui/toast", () => ({ toast: vi.fn() }));
afterEach(() => { Reflect.deleteProperty(navigator, "clipboard"); document.body.replaceChildren(); });

it("原样复制矩形选区保留每行所选宽度的空格", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const terminal = {
    getSelection: () => "值\nAB",
    getSelectionPosition: () => ({ start: { x: 2, y: 1 }, end: { x: 6, y: 2 } }),
    buffer: { active: { type: "normal", getLine: (row: number) => ({
      translateToString: (_trim: boolean, start: number, end: number) => {
        expect([start, end]).toEqual([2, 6]);
        return row === 1 ? "值  " : "AB  ";
      }
    }) } },
  } as unknown as Terminal;
  rememberSelectionShape(terminal, true);
  copyTerminalSelection(terminal, { raw: true });
  expect(writeText).toHaveBeenCalledExactlyOnceWith("值  \nAB  ");
});

it("键盘扩选保持起点，跳过宽字的后半格", () => {
  let range: ReturnType<Terminal["getSelectionPosition"]>;
  const select = vi.fn((x: number, y: number, length: number) => {
    range = { start: { x, y }, end: { x: x + length, y } };
  });
  const term = {
    cols: 12, rows: 4, getSelectionPosition: () => range, select,
    buffer: { active: {
      type: "normal", baseY: 0, viewportY: 0, cursorX: 1, cursorY: 0, length: 4,
      getLine: () => ({ getCell: (col: number) => ({ getWidth: () => col === 2 ? 0 : 1 }) }),
    } },
  } as unknown as Terminal;
  expect(extendTerminalSelection(term, "ArrowRight")).toBe(true);
  expect(extendTerminalSelection(term, "ArrowRight")).toBe(true);
  expect(select.mock.calls).toEqual([[1, 0, 2], [1, 0, 3]]);
});

it("TUI 档：接管时藏原生滑块、滚轮让胶囊出现、点胶囊发 Ctrl+End", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  const element = host.appendChild(document.createElement("div"));
  element.classList.add("enable-mouse-events");
  const screen = element.appendChild(document.createElement("div"));
  screen.className = "xterm-screen";
  const active = { type: "alternate", viewportY: 0, baseY: 0 };
  let refresh = () => {};
  const input = vi.fn();
  const term = { element, rows: 24, options: { scrollback: 1000, theme: undefined }, modes: { mouseTrackingMode: "vt200" },
    onWriteParsed: () => ({ dispose() {} }), onData: () => ({ dispose() {} }), input,
    scrollToBottom: vi.fn(), focus: vi.fn(), onScroll: () => ({ dispose() {} }),
    buffer: { active, onBufferChange(cb: () => void) { refresh = cb; return { dispose() {} }; } },
  } as unknown as Terminal;
  const off = attachTerminalScrollControls(term, host, { speed: () => 1 });
  // 这一档原生滑块的位置是假的（viewportY 不动），必须藏掉并让自绘条接管。
  expect(element.hasAttribute("data-tui-scrollbar-owned")).toBe(true);
  const bar = host.querySelector(".tui-sb") as HTMLElement;
  expect(bar.dataset.tuiScrollbar).toBe("");
  const pill = host.querySelector("button") as HTMLButtonElement;
  expect(pill.hidden).toBe(true); // 在底部：不打扰
  // 真实滚轮上滚一格 → 位置离开底部 → 胶囊出现
  host.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, deltaMode: 1, bubbles: true }));
  expect(pill.hidden).toBe(false);
  pill.click();
  expect(input).toHaveBeenCalledExactlyOnceWith("\x1b[1;5F", false);
  expect(pill.hidden).toBe(true);
  // 再上滚一次 → 切缓冲 ⇒ 位置归底（新内容几乎必然在底部），胶囊收起
  host.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, deltaMode: 1, bubbles: true }));
  expect(pill.hidden).toBe(false);
  refresh();
  expect(pill.hidden).toBe(true);
  off();
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector(".tui-sb")).toBeNull();
  expect(element.hasAttribute("data-tui-scrollbar-owned")).toBe(false);
});

it("本地档：不藏原生滑块，只有离开底部才提供回到最新", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  const element = host.appendChild(document.createElement("div"));
  const screen = element.appendChild(document.createElement("div"));
  screen.className = "xterm-screen";
  const active = { type: "normal", viewportY: 5, baseY: 25 };
  let refresh = () => {};
  const scrollToBottom = vi.fn(() => { active.viewportY = active.baseY; refresh(); });
  const term = { element, rows: 24, options: { scrollback: 1000, theme: undefined }, modes: { mouseTrackingMode: "none" },
    onWriteParsed: () => ({ dispose() {} }), onData: () => ({ dispose() {} }), input: vi.fn(),
    scrollToBottom, focus: vi.fn(), onScroll: () => ({ dispose() {} }),
    buffer: { active, onBufferChange(cb: () => void) { refresh = cb; return { dispose() {} }; } },
  } as unknown as Terminal;
  const off = attachTerminalScrollControls(term, host);
  // 这一档 viewportY 是真实位置，原生滑块最准，不能动它。
  expect(element.hasAttribute("data-tui-scrollbar-owned")).toBe(false);
  expect((host.querySelector(".tui-sb") as HTMLElement).style.display).toBe("none");
  const pill = host.querySelector("button") as HTMLButtonElement;
  expect(pill.hidden).toBe(false);
  pill.click();
  expect(scrollToBottom).toHaveBeenCalledOnce();
  expect(pill.hidden).toBe(true);
  off();
  expect(host.querySelector("button")).toBeNull();
});
