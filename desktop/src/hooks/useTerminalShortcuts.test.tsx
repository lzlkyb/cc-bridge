// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTerminalShortcuts } from "./useTerminalShortcuts";
import { toast } from "../components/ui/toast";
import { isCmdPanelOpen, setCmdPanelOpen } from "../lib/terminalPanelStore";
import { navCmdStart } from "../lib/terminalCommandNav";

const sendInput = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../lib/terminalUserInput", () => ({ sendTerminalUserInput: sendInput }));

vi.mock("../components/ui/toast", () => ({ toast: vi.fn() }));

let root: Root;
let host: HTMLDivElement;
let clipboardDescriptor: PropertyDescriptor | undefined;
const terminalKeydown = vi.fn();
const writeText = vi.fn<(text: string) => Promise<void>>();
const getSelection = vi.fn<() => string>();
const hasSelection = vi.fn<() => boolean>();
const clearSelection = vi.fn();
const args = {
  sessionId: "shortcuts",
  termRef: { current: { getSelection, hasSelection, clearSelection } as unknown as Terminal },
  focusedRef: { current: true },
  closedRef: { current: false },
  fontZoomRef: { current: () => undefined },
};

function Harness() {
  useTerminalShortcuts(args);
  return null;
}

function keydown(init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, ...init });
  host.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  setCmdPanelOpen(false);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  args.termRef.current = { getSelection, hasSelection, clearSelection, options: {}, buffer: { active: { type: "normal", viewportY: 20 } }, scrollToLine: vi.fn() } as unknown as Terminal;
  hasSelection.mockReturnValue(true);
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  host = document.createElement("div");
  host.addEventListener("keydown", terminalKeydown);
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<Harness/>));
});

it("Ctrl Shift H 打开记录，按住不重复切换且不向远端泄漏", () => {
  const event = keydown({ key: "H", shiftKey: true });
  expect(event.defaultPrevented).toBe(true);
  expect(isCmdPanelOpen()).toBe(true);
  keydown({ key: "H", shiftKey: true, repeat: true });
  expect(isCmdPanelOpen()).toBe(true);
  expect(terminalKeydown).not.toHaveBeenCalled();
  keydown({ key: "H", shiftKey: true });
  expect(isCmdPanelOpen()).toBe(false);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
});

it("空白选区的 Ctrl+C 保留选区和剪贴板，也不会送到终端", () => {
  getSelection.mockReturnValue("   \n   ");
  expect(keydown({ key: "c" }).defaultPrevented).toBe(true);
  expect(terminalKeydown).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
  expect(clearSelection).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith("选区中没有可复制的文字", "info");
  hasSelection.mockReturnValue(false);
  expect(keydown({ key: "c" }).defaultPrevented).toBe(false);
  expect(terminalKeydown).toHaveBeenCalledOnce();
});

it("剪贴板拒绝写入时保留选区并提示失败", async () => {
  getSelection.mockReturnValue("selected");
  writeText.mockRejectedValueOnce(new Error("Clipboard access denied"));
  await act(async () => { keydown({ key: "c" }); });
  expect(writeText).toHaveBeenCalledWith("selected");
  expect(terminalKeydown).not.toHaveBeenCalled();
  expect(clearSelection).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith("复制失败", "error");
});

it("Windows 输入法的 Ctrl+C 保持系统默认动作，其他组合键继续传递", () => {
  expect(keydown({ key: "Process", code: "KeyC", isComposing: true }).defaultPrevented).toBe(false);
  expect(terminalKeydown).not.toHaveBeenCalled();
  const other = keydown({ key: "Process", code: "KeyV", isComposing: true });
  expect(terminalKeydown).toHaveBeenCalledExactlyOnceWith(other);
});

it("沿用 Shift/Alt+Enter 换行，无需勾选且重挂后仍可用", () => {
  expect(keydown({ key: "Enter", ctrlKey: false, shiftKey: true }).defaultPrevented).toBe(true);
  expect(sendInput).toHaveBeenLastCalledWith("shortcuts", "\n");
  keydown({ key: "Enter", ctrlKey: false, altKey: true });
  expect(sendInput).toHaveBeenLastCalledWith("shortcuts", "\x1b\r");
  act(() => root.unmount());
  root = createRoot(host);
  act(() => root.render(<Harness/>));
  sendInput.mockClear();
  keydown({ key: "Enter", ctrlKey: false, shiftKey: true });
  expect(sendInput).toHaveBeenLastCalledWith("shortcuts", "\n");
  sendInput.mockClear();
  args.termRef.current.options.disableStdin = true;
  keydown({ key: "Enter", ctrlKey: false, shiftKey: true });
  expect(sendInput).not.toHaveBeenCalled();
});

it("Shift 按住期间打过字符后，Enter 走普通回车，不再被改成换行", () => {
  keydown({ key: "Shift", shiftKey: true, ctrlKey: false });
  keydown({ key: "A", shiftKey: true, ctrlKey: false });
  const enter = keydown({ key: "Enter", shiftKey: true, ctrlKey: false });
  // 不拦：既不 preventDefault（输入法要它确认候选），也不改发 \n。
  expect(enter.defaultPrevented).toBe(false);
  expect(sendInput).not.toHaveBeenCalled();
});

it("IME 组合中的 Shift 字母同样算「打过字」", () => {
  keydown({ key: "Shift", shiftKey: true, ctrlKey: false });
  // 组合期间字母的 key 是 Process，不带字符——漏判就会重新落回换行分支。
  keydown({ key: "Process", shiftKey: true, ctrlKey: false, isComposing: true });
  const enter = keydown({ key: "Enter", shiftKey: true, ctrlKey: false });
  expect(enter.defaultPrevented).toBe(false);
  expect(sendInput).not.toHaveBeenCalled();
});

it("单独按 Shift 再 Enter 仍是换行", () => {
  keydown({ key: "Shift", shiftKey: true, ctrlKey: false });
  const enter = keydown({ key: "Enter", shiftKey: true, ctrlKey: false });
  expect(enter.defaultPrevented).toBe(true);
  expect(sendInput).toHaveBeenLastCalledWith("shortcuts", "\n");
});

it.each(["normal", "alternate"])("%s 下旧清空快捷键不泄漏为 Ctrl+U，也不发送批量删除", type => {
  Object.assign(args.termRef.current.buffer.active, { type });
  expect(keydown({ key: "U", shiftKey: true }).defaultPrevented).toBe(true);
  expect(terminalKeydown).not.toHaveBeenCalled(); expect(sendInput).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("清空能力"), "info");
});

it("命令导航只在普通屏且存在有效命令标记时拦截", () => {
  expect(keydown({ key: "ArrowUp", shiftKey: true }).defaultPrevented).toBe(false);
  Object.assign(args.termRef.current, { registerMarker: () => ({ line: 4, onDispose: () => ({ dispose() {} }) }) });
  navCmdStart(args.termRef.current);
  expect(keydown({ key: "ArrowUp", shiftKey: true }).defaultPrevented).toBe(true);
  expect(args.termRef.current.scrollToLine).toHaveBeenCalledWith(4);
  Object.assign(args.termRef.current.buffer.active, { type: "alternate" });
  expect(keydown({ key: "ArrowUp", shiftKey: true }).defaultPrevented).toBe(false);
});
