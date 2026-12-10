// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { useSshTerminalSelect } from "./useSshTerminalSelect";
import { isSelectHold, setInputHoldBase } from "../../lib/terminalInputHold";
import { holdsAutoCopy, noteAppCopy, noteProgram } from "../../lib/terminalAppSelection";

// 程序选区的复制走 Tauri 剪贴板插件（与 OSC 52 同一条路），本地选区走 navigator.clipboard。
const tauriWrite = vi.hoisted(() => vi.fn(async (_value: string) => {}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: tauriWrite }));

let api: ReturnType<typeof useSshTerminalSelect>;
let root: Root, host: HTMLDivElement, container: HTMLDivElement, screen: HTMLDivElement;
let term: Terminal, dispose: () => void;
let text: string, dragSelectEnabled: boolean, copyOnSelectEnabled: boolean;
let bufferChanged: () => void;
let keyed: () => void;
let titled: (title: string) => void;
const clear = vi.fn(() => { text = ""; });
const write = vi.fn(async (_value: string) => {});
const focusedRef = { current: true };
const termRef: { current: Terminal | null } = { current: null };

function Harness() {
  api = useSshTerminalSelect({ termRef, focusedRef, dragSelectEnabled, copyOnSelectEnabled, visible: true });
  return null;
}

function pointer(target: EventTarget, type: string, props: PointerEventInit = {}) {
  target.dispatchEvent(new PointerEvent(type, { pointerId: 1, bubbles: true, button: 0, ...props }));
}
function press(props: MouseEventInit & PointerEventInit = {}) {
  pointer(screen, "pointerdown", props);
  screen.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...props }));
}
const settle = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 8)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: write } });
  dragSelectEnabled = false;
  copyOnSelectEnabled = true;
  text = "";
  host = document.body.appendChild(document.createElement("div"));
  host.className = "ssh-terminal";
  container = host.appendChild(document.createElement("div"));
  const element = container.appendChild(document.createElement("div"));
  screen = element.appendChild(document.createElement("div"));
  screen.className = "xterm-screen";
  term = {
    element, options: {}, modes: { mouseTrackingMode: "none" },
    getSelection: () => text, hasSelection: () => !!text, clearSelection: clear,
    scrollLines: () => undefined, getSelectionPosition: () => undefined,
    onKey(cb: () => void) { keyed = cb; return { dispose() {} }; },
    onTitleChange(cb: (title: string) => void) { titled = cb; return { dispose() {} }; },
    buffer: { active: { type: "normal" }, onBufferChange(cb: () => void) {
      bufferChanged = cb; return { dispose() {} };
    } },
  } as unknown as Terminal;
  termRef.current = term;
  root = createRoot(host.appendChild(document.createElement("div")));
  act(() => root.render(<Harness/>));
  dispose = api.attach(term, container);
});
afterEach(() => {
  dispose();
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function tracked() {
  Object.assign(term.modes, { mouseTrackingMode: "any" });
}

it("普通终端松手复制当前范围，随后拖一片空白不复制上一段", async () => {
  act(() => { press(); text = "first"; pointer(window, "pointerup"); });
  await settle();
  expect(write).toHaveBeenCalledExactlyOnceWith("first");
  act(() => { press(); text = "  \n   "; pointer(window, "pointerup"); });
  await settle();
  expect(write).toHaveBeenCalledTimes(1);
  expect(api.getCopyAction()).toBeUndefined();
});

it("停用 TUI 拖拽即选时保留远端点击，Shift 起手才拦，并保留三击次数", async () => {
  tracked();
  const down = vi.fn();
  screen.addEventListener("mousedown", down);
  act(() => press({ detail: 1 }));
  expect(isSelectHold(term)).toBe(false);
  act(() => pointer(window, "pointerup"));
  expect(down).toHaveBeenCalledTimes(1);
  act(() => press({ shiftKey: true, detail: 3 }));
  expect(isSelectHold(term)).toBe(true);
  expect(down).toHaveBeenCalledTimes(2);
  expect(down.mock.calls[1][0].detail).toBe(3);
  act(() => { text = "line"; pointer(window, "pointerup"); });
  await settle();
  expect(write).toHaveBeenCalledExactlyOnceWith("line");
  expect(isSelectHold(term)).toBe(false);
});

it("TUI 普通拖选在关闭自动复制时保留本次文本，重绘后也能手动复制", async () => {
  tracked();
  dragSelectEnabled = true;
  copyOnSelectEnabled = false;
  act(() => root.render(<Harness/>));
  act(() => press({ clientX: 10, clientY: 10 }));
  expect(isSelectHold(term)).toBe(true);
  act(() => {
    pointer(screen, "pointermove", { clientX: 50, clientY: 10, buttons: 1 });
    text = "刚选中的中文";
    pointer(screen, "pointerup");
    text = ""; // 远端重绘或 fit 清空 xterm 的 live selection
  });
  await settle();
  expect(write).not.toHaveBeenCalled();
  act(() => api.copySelection());
  expect(write).toHaveBeenCalledExactlyOnceWith("刚选中的中文");
  act(() => { press(); pointer(screen, "pointerup"); });
  await settle();
  act(() => api.copySelection());
  expect(write).toHaveBeenCalledTimes(1);
});

it("启用 TUI 拖拽即选时仍把单击完整转发给远端", async () => {
  tracked();
  dragSelectEnabled = true;
  act(() => root.render(<Harness/>));
  const replay = vi.fn();
  screen.addEventListener("mouseup", replay);
  act(() => press());
  expect(isSelectHold(term)).toBe(true);
  act(() => pointer(window, "pointerup"));
  await settle();
  expect(replay).toHaveBeenCalledOnce();
  expect(isSelectHold(term)).toBe(false);
});

it("忽略其他指针的松手，跨分屏松手取消拖选并保持基础输入锁", async () => {
  tracked();
  setInputHoldBase(term, true);
  act(() => { press({ shiftKey: true }); text = "draft"; });
  act(() => pointer(window, "pointerup", { pointerId: 2 }));
  expect(isSelectHold(term)).toBe(true);
  const other = document.body.appendChild(document.createElement("div"));
  other.className = "ssh-terminal";
  act(() => pointer(other, "pointerup"));
  other.remove();
  expect(clear).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
  expect(isSelectHold(term)).toBe(false);
  expect(term.options.disableStdin).toBe(true);
});

it("拖选期间滚轮不会打开输入锁，切换缓冲时停止当前手势", () => {
  tracked();
  act(() => press({ shiftKey: true }));
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1 });
  act(() => screen.dispatchEvent(wheel));
  expect(wheel.defaultPrevented).toBe(true);
  expect(isSelectHold(term)).toBe(true);
  act(() => bufferChanged());
  act(() => pointer(window, "pointerup"));
  expect(clear).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
  expect(isSelectHold(term)).toBe(false);
});

it("🔴 拖选进行中滚轮真的滚视口（不是静默吞掉），输入闸仍保持闭合", () => {
  tracked();
  const scrollLines = vi.fn();
  (term as unknown as { scrollLines: typeof scrollLines }).scrollLines = scrollLines;
  act(() => press({ shiftKey: true }));
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -3, deltaMode: 1 });
  act(() => screen.dispatchEvent(wheel));
  expect(wheel.defaultPrevented).toBe(true);
  expect(scrollLines).toHaveBeenCalledWith(-3);
  expect(isSelectHold(term)).toBe(true);
  act(() => pointer(window, "pointerup"));
});

it("🔴 有选区时滚轮由守卫重放高亮（接线到真实 term.select）", async () => {
  tracked();
  const select = vi.fn();
  const target = term as unknown as Record<string, unknown>;
  target.select = select;
  target.cols = 80;
  target.getSelectionPosition = () => ({ start: { x: 0, y: 2 }, end: { x: 4, y: 3 } });
  (term.options as unknown as Record<string, unknown>).scrollOnUserInput = true;
  text = "已选中的一段";
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1, deltaMode: 1 });
  act(() => screen.dispatchEvent(wheel));
  // xterm 把滚轮当用户输入 ⇒ onUserInput ⇒ clearSelection
  act(() => { text = ""; });
  await settle();
  // anchor=2*80+0、caret=3*80+4 ⇒ 长度 84，起点 (0,2)
  expect(select).toHaveBeenCalledExactlyOnceWith(0, 2, 84);
  expect(term.options.scrollOnUserInput).toBe(true);
});

it("相对滚动按钮不启动选区手势", () => {
  tracked();
  const rail = container.appendChild(document.createElement("button"));
  rail.setAttribute("data-tui-scrollbar", "");
  act(() => { pointer(rail, "pointerdown", { shiftKey: true }); pointer(window, "pointerup"); });
  expect(isSelectHold(term)).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it("🔴 视口停在历史里：无按键划过不再把视口弹回底部（xterm 的 hover 报告会滚底）", () => {
  tracked();
  Object.assign(term.buffer.active as object, { viewportY: 10, baseY: 100 });
  const move = vi.fn();
  screen.addEventListener("mousemove", move);
  act(() => screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0 })));
  expect(move).not.toHaveBeenCalled();
});

it("视口在底部且无选区：划过照常放行，不误伤鼠标追踪", () => {
  tracked();
  Object.assign(term.buffer.active as object, { viewportY: 100, baseY: 100 });
  const move = vi.fn();
  screen.addEventListener("mousemove", move);
  screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0 }));
  expect(move).toHaveBeenCalledOnce();
});

it("🔴 有选区时即使在底部也挡住空白划过：不能让 hover 报告把选中清掉", () => {
  tracked();
  Object.assign(term.buffer.active as object, { viewportY: 100, baseY: 100 });
  text = "选中的一段";
  const move = vi.fn();
  screen.addEventListener("mousemove", move);
  act(() => screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0 })));
  expect(move).not.toHaveBeenCalled();
});

it("🔴 Shift+滚轮不会连带缩放字号：同一 container 上的后续监听被 stopImmediate 挡掉", () => {
  tracked();
  const later = vi.fn();
  container.addEventListener("wheel", later, { capture: true });
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1, shiftKey: true });
  act(() => screen.dispatchEvent(wheel));
  expect(wheel.defaultPrevented).toBe(true);
  expect(later).not.toHaveBeenCalled();
});

it("停用拖拽即选时完整放行原生拖动，Shift 仍可临时选字", async () => {
  tracked();
  const down = vi.fn(), move = vi.fn(), up = vi.fn();
  screen.addEventListener("mousedown", down);
  screen.addEventListener("mousemove", move);
  screen.addEventListener("mouseup", up);
  act(() => {
    press({ clientX: 10, clientY: 10 });
    pointer(screen, "pointermove", { clientX: 40, buttons: 1 });
    screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
    pointer(screen, "pointerup");
    screen.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await settle();
  expect(down).toHaveBeenCalledOnce(); expect(move).toHaveBeenCalledOnce(); expect(up).toHaveBeenCalledOnce();
  expect(isSelectHold(term)).toBe(false); expect(write).not.toHaveBeenCalled();
  act(() => { press({ shiftKey: true }); text = "临时文字"; pointer(window, "pointerup"); });
  await settle();
  expect(write).toHaveBeenCalledWith("临时文字");
  expect(api.selectMode).toBe(false);
});

it("认出 Claude Code：即使开着拖拽即选，普通拖动也完整交给它；Shift 仍可强制本地选区", async () => {
  tracked();
  noteProgram(term, "claude-code");
  dragSelectEnabled = true;
  act(() => root.render(<Harness/>));
  const down = vi.fn(), move = vi.fn(), up = vi.fn();
  screen.addEventListener("mousedown", down);
  screen.addEventListener("mousemove", move);
  screen.addEventListener("mouseup", up);
  act(() => {
    press({ clientX: 10, clientY: 10 });
    pointer(screen, "pointermove", { clientX: 40, buttons: 1 });
    screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
    pointer(screen, "pointerup");
    screen.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await settle();
  expect(down).toHaveBeenCalledOnce(); expect(move).toHaveBeenCalledOnce(); expect(up).toHaveBeenCalledOnce();
  expect(isSelectHold(term)).toBe(false); expect(write).not.toHaveBeenCalled();
  act(() => { press({ shiftKey: true }); text = "本地文字"; pointer(window, "pointerup"); });
  await settle();
  expect(write).toHaveBeenCalledWith("本地文字");
  noteProgram(term, null);
});

it("标题以 ✳ 开头也认得出 Claude Code；关掉选中即复制时，它松手后的自动复制要暂缓写入", async () => {
  tracked();
  titled("✳ cc bridge桥工具测试");
  dragSelectEnabled = true;
  copyOnSelectEnabled = false;
  act(() => root.render(<Harness/>));
  const drag = () => act(() => {
    press({ clientX: 10, clientY: 10 });
    pointer(screen, "pointermove", { clientX: 40, buttons: 1 });
    pointer(screen, "pointerup");
  });
  drag();
  await settle();
  expect(isSelectHold(term)).toBe(false);
  expect(holdsAutoCopy(term)).toBe(true);
  // 打开选中即复制再拖：不暂缓。
  copyOnSelectEnabled = true;
  act(() => root.render(<Harness/>));
  drag();
  await settle();
  expect(holdsAutoCopy(term)).toBe(false);
});

it("没有本地选区时，右键复制与复制快捷键用程序刚复制的文字；新的点按或打字后作废", async () => {
  expect(api.getCopyAction()).toBeUndefined();
  noteAppCopy(term, "程序复制的字");
  const action = api.getCopyAction();
  expect(action?.fromApp).toBe(true);
  action?.();
  expect(tauriWrite).toHaveBeenCalledWith("程序复制的字");
  tauriWrite.mockClear();
  api.copySelection();
  expect(tauriWrite).toHaveBeenCalledWith("程序复制的字");
  // 本地有选区时以本地为准。
  text = "本地选中";
  expect(api.getCopyAction()?.fromApp).toBeUndefined();
  text = "";
  // 打字：作废。
  keyed();
  expect(api.getCopyAction()).toBeUndefined();
  // 新的点按：也作废。
  noteAppCopy(term, "又复制了");
  act(() => { press(); pointer(window, "pointerup"); });
  await settle();
  expect(api.getCopyAction()).toBeUndefined();
});

it("程序拖动取消补齐抬起，原有菜单选择模式仍可用", () => {
  tracked();
  const up = vi.fn(); screen.addEventListener("mouseup", up);
  act(() => { press(); pointer(window, "pointercancel"); });
  expect(up).toHaveBeenCalledOnce(); expect(isSelectHold(term)).toBe(false);
  act(() => api.toggleSelectMode());
  expect(api.selectMode).toBe(true);
  act(() => { press(); text = "本地"; pointer(window, "pointerup"); });
  expect(write).toHaveBeenCalledWith("本地");
});

it("拖拽偏好下取消手势时，先在输入锁关闭期间清理原生松手监听", () => {
  tracked();
  dragSelectEnabled = true;
  act(() => root.render(<Harness/>));
  const held = vi.fn(() => isSelectHold(term));
  screen.addEventListener("mouseup", held);
  act(() => { press(); window.dispatchEvent(new Event("blur")); });
  expect(held).toHaveReturnedWith(true);
  expect(isSelectHold(term)).toBe(false);
  expect(write).not.toHaveBeenCalled();
});

it("启用既有拖拽即选与选中即复制时，无需切换模式即可复制", async () => {
  tracked();
  dragSelectEnabled = true;
  act(() => root.render(<Harness/>));
  act(() => {
    press({ clientX: 10, clientY: 10 });
    pointer(screen, "pointermove", { clientX: 50, clientY: 10, buttons: 1 });
    text = "沿用拖选复制";
    pointer(screen, "pointerup");
  });
  await settle();
  expect(write).toHaveBeenCalledExactlyOnceWith("沿用拖选复制");
  expect(api.selectMode).toBe(false);
  expect(isSelectHold(term)).toBe(false);
});
