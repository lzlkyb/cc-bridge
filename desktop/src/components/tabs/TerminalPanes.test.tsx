// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalPanes } from "./TerminalPanes";
import type { SshSessionRef } from "./TerminalConnectionItem";
import type { SplitInfo } from "./useTerminalSplit";
import { EMPTY_TAB_META } from "../../lib/terminalTabMeta";
import type { SshConnection } from "../../lib/types";

const h = vi.hoisted(() => ({ mount: vi.fn(), unmount: vi.fn(), action: vi.fn(), ratio: vi.fn(), zoom: vi.fn(), focus: vi.fn(), closeSplit: vi.fn(), rename: vi.fn() }));
vi.mock("../../lib/terminalRegistry", () => ({ getTerminal: (id: string) => ({ focus: () => h.focus(id) }) }));
vi.mock("./SshTerminal", () => ({ SshTerminal: ({ sessionId, toolbarHost, toolbarActive, pane, visible, fullscreen }: { sessionId: string; toolbarHost: HTMLDivElement | null; toolbarActive: boolean; pane?: string; visible: boolean; fullscreen:boolean }) => {
  useEffect(() => { h.mount(sessionId); return () => { h.unmount(sessionId); }; }, [sessionId]);
  return <div tabIndex={0} data-session={sessionId} data-visible={visible}>{sessionId}{toolbarHost && ((pane && !fullscreen) || toolbarActive) && createPortal(<button onClick={() => h.action(sessionId)}>操作 {sessionId}</button>, toolbarHost)}</div>;
} }));
vi.mock("./TerminalRestore", () => ({ RestoredTabPlaceholder: () => <div>恢复占位</div> }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const conn = { id: "host", name: "服务器", username: "dev", host: "192.0.2.10" } as SshConnection;
const sessions: SshSessionRef[] = ["a", "b", "c"].map(id => ({ sessionId: id, tabId: `tab-${id}`, conn, closedReason: null, splitOnly: id === "b" }));
const split: SplitInfo = { first: "tab-a", second: "tab-b", ratio: 58, dir: "h" };
let root: Root, container: HTMLDivElement, host: HTMLDivElement;
const noop = () => {};
function Harness({ activeId, splitState, data = sessions, fullscreen=false, retainedData=[] }: { activeId: string; splitState: SplitInfo | null; data?: SshSessionRef[]; fullscreen?: boolean; retainedData?: SshSessionRef[] }) {
  const [focus, setFocus] = useState<string | null>(null);
  return <TerminalPanes retainedSessions={retainedData} sessions={data} activeId={activeId} split={splitState} toolbarHost={host} focusedTabId={focus} onFocusPane={setFocus} emptyState={<div>空态</div>} dragSelectEnabled copyOnSelectEnabled fullscreen={fullscreen} onToggleFullscreen={noop} onClosed={noop} onReconnect={noop} onCloseTab={noop} onCwd={noop} onMeta={noop} onOpenFilePath={noop} onCloseSplit={h.closeSplit} onDetachPane={h.closeSplit} onSplitRatio={h.ratio} onZoomPane={h.zoom} onRename={h.rename} onDisconnect={noop}/>;
}
async function render(activeId = "a", splitState: SplitInfo | null = null, data = sessions, fullscreen=false, retainedData: SshSessionRef[] = []) { await act(async () => root.render(<Harness activeId={activeId} splitState={splitState} data={data} fullscreen={fullscreen} retainedData={retainedData}/>)); }
async function focus(id: string) { await act(async () => container.querySelector<HTMLElement>(`[data-session="${id}"]`)!.focus()); }
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  container = document.createElement("div"); host = document.createElement("div"); document.body.append(container, host); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); host.remove(); vi.unstubAllGlobals(); });

describe("terminal workspace lifecycle and shared actions", () => {
  it("分屏标题栏同样先写任务，服务器名留在前面", async () => {
    await act(async () => root.render(<TerminalPanes metaBySession={{ b: { ...EMPTY_TAB_META, title: "修复登录" } }} sessions={sessions} activeId="a" split={split} toolbarHost={host} focusedTabId={null} onFocusPane={noop} emptyState={null} dragSelectEnabled copyOnSelectEnabled fullscreen={false} onToggleFullscreen={noop} onClosed={noop} onReconnect={noop} onCloseTab={noop} onCwd={noop} onMeta={noop} onOpenFilePath={noop} onCloseSplit={noop} onDetachPane={noop} onSplitRatio={noop} onZoomPane={noop} onDisconnect={noop}/>));
    const names = [...container.querySelectorAll(".terminal-pane-head:not([hidden]) .terminal-pane-name")];
    expect(names.map(el => el.textContent)).toEqual(["服务器 #1", "服务器修复登录"]);
    expect(names[1].querySelector(".terminal-pane-server")?.textContent).toBe("服务器");
    expect(container.querySelector('[aria-label="服务器 修复登录"]')).not.toBeNull();
  });

  it("🔴 分屏副格没有标签，右键窗格标题也能改名；改名时标题不可拖动", async () => {
    await render("a", split);
    const handle = container.querySelector('[data-pane-source="pane"][data-pane-id="tab-b"]')!;
    await act(async () => { handle.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="重命名标签"]')!;
    expect(input.value).toBe("服务器");
    expect(input.closest("[data-pane-source]")).toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "日志");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(h.rename).toHaveBeenCalledExactlyOnceWith("tab-b", "日志");
  });

  it("等待副格时显示进度，保留取消入口，不提供无效的选服按钮", async () => {
    await render("a", { ...split, second: "" });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("正在连接");
    expect(container.textContent).not.toContain("选择要在旁边打开的连接");
    const cancel = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "取消分屏");
    act(() => cancel!.click());
    expect(h.closeSplit).toHaveBeenCalledOnce();
  });

  it("每帧只量一次，松手使用最终坐标，取消不采用零坐标", async () => {
    await render("a", split);
    const bar = container.querySelector<HTMLElement>('[role="separator"]')!;
    bar.setPointerCapture = vi.fn();
    const measure = vi.spyOn(container.querySelector(".terminal-panes")!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 1006, 600));
    const send = (type: string, clientX: number) => act(() => {
      bar.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX }));
    });
    vi.useFakeTimers();
    try {
      send("pointerdown", 583); send("pointermove", 553); send("pointermove", 503);
      expect(measure).not.toHaveBeenCalled();
      act(() => vi.advanceTimersToNextFrame());
      expect(measure).toHaveBeenCalledTimes(1);
      expect(h.ratio).toHaveBeenCalledExactlyOnceWith(50);
      send("pointermove", 473); send("pointerup", 403);
      expect(h.ratio).toHaveBeenLastCalledWith(40);
      send("pointerdown", 403); send("pointermove", 603); send("pointercancel", 0);
      act(() => vi.advanceTimersToNextFrame());
      expect(h.ratio.mock.calls).toEqual([[50], [40], [60]]);
    } finally { vi.useRealTimers(); }
  });
  it("分屏、切页签和改变布局不重挂后台终端，也不丢失画布节点", async () => {
    await render(); const original = container.querySelector('[data-session="a"]');
    await render("a", split); await focus("b");
    expect(host.textContent).toBe("");
    const pane = container.querySelector('[aria-label="服务器 #3"]')!;
    await act(async () => pane.querySelector<HTMLButtonElement>('.terminal-pane-tools button')!.click()); expect(h.action).toHaveBeenLastCalledWith("b");
    await render("c", null); expect(host.textContent).toBe("操作 c");
    await render("a", null); expect(host.textContent).toBe("操作 a");
    expect(container.querySelector('[data-session="a"]')).toBe(original);
    expect(h.mount).toHaveBeenCalledTimes(3); expect(h.unmount).not.toHaveBeenCalled();
  });
  it("全屏共用一套焦点工具栏，切换全屏、焦点与分屏不重建终端", async () => {
    await render("a", split); await focus("b");
    const a = container.querySelector('[data-session="a"]'), b = container.querySelector('[data-session="b"]');
    await render("a", split, sessions, true); expect(host.textContent).toBe("操作 b"); expect(host.querySelectorAll("button")).toHaveLength(1);
    await focus("a"); expect(host.textContent).toBe("操作 a");
    await render("a", split); expect(host.textContent).toBe("");
    expect(container.querySelector('[data-session="a"]')).toBe(a); expect(container.querySelector('[data-session="b"]')).toBe(b);
    expect(h.mount).toHaveBeenCalledTimes(3); expect(h.unmount).not.toHaveBeenCalled();
  });
  it("关闭或移除焦点副格，工具栏回主格；已断开会话保持原节点", async () => {
    await render("a", split); await focus("b"); expect(host.textContent).toBe("");
    await render("a", null); expect(host.textContent).toBe("操作 a");
    await render("a", split); await focus("b");
    await render("a", split, [sessions[0], sessions[2]]); expect(host.textContent).toBe("");
    expect(container.querySelector('[aria-label="服务器 #1"] .terminal-pane-tools')?.textContent).toBe("操作 a");
    const original = container.querySelector('[data-session="a"]');
    await render("a", null, [{ ...sessions[0], closedReason: "连接断开" }, sessions[2]]);
    expect(container.querySelector('[data-session="a"]')).toBe(original);
  });
  it("🔴 分屏副格有自己的关闭入口，关掉后焦点回到主格（以前只能去标签栏收起，或干脆断开它）", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { frames.push(fn); return frames.length; });
    await render("a", split);
    expect(container.querySelector('[aria-label="服务器 #1"] .terminal-pane-close')).toBeTruthy();
    const close = container.querySelector<HTMLButtonElement>('[aria-label="关闭分屏窗格 服务器 #3"]')!;
    expect(close).toBeTruthy();
    await act(async () => close.click());
    expect(h.closeSplit).toHaveBeenCalledTimes(1);
    expect(h.closeSplit).toHaveBeenCalledWith("tab-b", false);
    // 关掉后焦点必须回到剩下那格，否则打字没反应
    await act(async () => frames.forEach(fn => fn(0)));
    expect(h.focus).toHaveBeenCalledWith("a");
  });
  it("交换顺序只改变位置，双击标题放大，拆出主格后副格可继续输入", async () => {
    await render("a", split);
    const frame = container.querySelector<HTMLElement>('[aria-label="服务器 #1"]')!;
    const canvas = frame.querySelector('[data-session="a"]');
    await render("a", { ...split, first: "tab-b", second: "tab-a" });
    expect(frame.style.left).toBe("6px");
    expect(container.querySelector('[data-session="a"]')).toBe(canvas);
    act(() => { frame.querySelector('.terminal-pane-handle')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(h.zoom).toHaveBeenCalledWith("tab-a");
    act(() => frame.querySelector<HTMLButtonElement>('.terminal-pane-close')!.click());
    expect(h.closeSplit).toHaveBeenCalledWith("tab-a", false);
    expect(h.unmount).not.toHaveBeenCalled();
  });
  it("恢复占位不会保留先前页签的工具栏", async () => {
    await render("a", split); await focus("b");
    await render("c", null, sessions.map(s => s.sessionId === "c" ? { ...s, closedReason: "restored" } : s));
    expect(host.textContent).toBe(""); expect(container.textContent).toContain("恢复占位");
  });
  it("放大任一格仅隐藏另一格，恢复比例时画布、工具栏与会话节点不重建", async () => {
    await render("a", split); const a = container.querySelector('[data-session="a"]'), b = container.querySelector('[data-session="b"]');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="放大窗格 服务器 #3"]')!.click()); expect(h.zoom).toHaveBeenCalledWith("tab-b");
    await render("a", { ...split, zoomedTabId: "tab-b" });
    expect(a?.getAttribute("data-visible")).toBe("false"); expect(b?.getAttribute("data-visible")).toBe("true");
    expect(container.querySelector('[role="separator"]')).toBeNull();
    await render("a", split);
    expect(container.querySelector('[data-session="a"]')).toBe(a); expect(container.querySelector('[data-session="b"]')).toBe(b);
    expect(h.mount).toHaveBeenCalledTimes(3); expect(h.unmount).not.toHaveBeenCalled();
  });
  it("上下布局的分割条支持键盘和双击均分", async () => {
    await render("a", { ...split, dir: "v" }); const separator = container.querySelector<HTMLElement>('[role="separator"]')!;
    expect(separator.getAttribute("aria-orientation")).toBe("horizontal");
    await act(async () => separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(h.ratio).toHaveBeenLastCalledWith(63);
    await act(async () => separator.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(h.ratio).toHaveBeenLastCalledWith(50);
  });
  it("🔴 拖动分割条不抢焦点：抢了的话用户接着按方向键是在改比例，而不是翻 shell 历史", async () => {
    await render("a", split);
    const separator = container.querySelector<HTMLElement>('[role="separator"]')!;
    separator.setPointerCapture = vi.fn();
    const pane = container.querySelector<HTMLElement>('[data-session="a"]')!;
    act(() => pane.focus());
    await act(async () => separator.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 1 })));
    expect(document.activeElement).toBe(pane);
    // 键盘用户仍能 Tab 到它（tabIndex 0）并用方向键微调
    expect(separator.tabIndex).toBe(0);
    act(() => separator.focus());
    await act(async () => separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(h.ratio).toHaveBeenCalled();
  });
  it.each(["a", "b"])("从 %s 的还原按钮返回分屏后，输入明确归该会话", async id => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { frames.push(fn); return frames.length; });
    await render("a", { ...split, zoomedTabId: `tab-${id}` });
    const ordinal = id === "a" ? "1" : "3";
    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="还原分屏 服务器 #${ordinal}"]`)!.click());
    await render("a", split);
    await act(async () => frames.forEach(fn => fn(0)));
    expect(h.focus).toHaveBeenCalledExactlyOnceWith(id);
  });
});

it("关闭最后一个断开标签时保留同一终端节点，撤销后缓冲标记仍在，到期才卸载", async () => {
  const closed = { ...sessions[0], closedReason: "网络断开" };
  await render("a", null, [closed]);
  const original = container.querySelector<HTMLElement>('[data-session="a"]')!;
  original.dataset.buffer = "original output and selection";
  await render("", null, [], false, [closed]);
  expect(container.querySelector('[data-session="a"]')).toBe(original);
  expect(original.getAttribute("data-visible")).toBe("false");
  expect(host.textContent).toBe("");
  expect(h.unmount).not.toHaveBeenCalled();
  await render("a", null, [closed]);
  expect(container.querySelector('[data-session="a"]')).toBe(original);
  expect(original.dataset.buffer).toBe("original output and selection");
  expect(h.mount).toHaveBeenCalledTimes(1);
  await render("", null, [], false, [closed]);
  await render("", null, []);
  expect(h.unmount).toHaveBeenCalledExactlyOnceWith("a");
});
