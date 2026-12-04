// @vitest-environment jsdom
import type { Terminal } from "@xterm/xterm";
import { afterEach, expect, it, vi } from "vitest";
import { attachTerminalScrollControls } from "./terminalScroll";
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

it("备用屏只发送相对滚动，普通屏只有离开底部才提供回到最新", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const element = host.appendChild(document.createElement("div"));
  element.classList.add("enable-mouse-events");
  const screen = element.appendChild(document.createElement("div"));
  screen.className = "xterm-screen";
  const sent: number[] = [];
  element.addEventListener("wheel", e => sent.push(e.deltaY));
  const active = { type: "alternate", viewportY: 0, baseY: 0 };
  let refresh = () => {};
  const scrollToBottom = vi.fn(() => { active.viewportY = active.baseY; refresh(); });
  const input = vi.fn();
  const term = { element, options: { scrollback: 1000 }, modes: { mouseTrackingMode: "vt200" }, onWriteParsed: () => ({ dispose() {} }), input, scrollToBottom, focus: vi.fn(), onScroll: () => ({ dispose() {} }),
    buffer: { active, onBufferChange(cb: () => void) { refresh = cb; return { dispose() {} }; } },
  } as unknown as Terminal;
  const off = attachTerminalScrollControls(term, host, { speed: () => 3 });
  const buttons = host.querySelectorAll("button");
  expect(buttons[2].hidden).toBe(true);
  buttons[0].click();
  expect(sent).toEqual([-1, -1, -1]);
  expect(input).not.toHaveBeenCalled();
  Object.assign(active, { type: "normal", viewportY: 5, baseY: 25 });
  refresh();
  expect(buttons[0].hidden).toBe(true);
  expect(buttons[2].hidden).toBe(false);
  buttons[2].click();
  expect(scrollToBottom).toHaveBeenCalledOnce();
  expect(buttons[2].hidden).toBe(true);
  off();
  expect(host.querySelector("button")).toBeNull();
});
