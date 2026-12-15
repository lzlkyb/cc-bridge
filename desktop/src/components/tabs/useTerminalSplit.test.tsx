// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createPortal } from "react-dom";
import { useTerminalPaneDrag } from "../../hooks/useTerminalPaneDrag";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSshSessions } from "./useSshSessions";
import { useTerminalSplit } from "./useTerminalSplit";
import type { SshConnection } from "../../lib/types";

const h = vi.hoisted(() => ({ invoke: vi.fn(), sequence: 0 }));
vi.mock("../../lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("../ui/toast", () => ({ toast: vi.fn() }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const conn = { id: "host", name: "server", username: "dev", host: "192.0.2.10", port: 22 } as SshConnection;
let ssh: ReturnType<typeof useSshSessions>, split: ReturnType<typeof useTerminalSplit>, root: Root, container: HTMLDivElement;
let area: HTMLDivElement;
function Harness() {
  ssh = useSshSessions();
  const ref = useRef(area);
  split = useTerminalSplit({ ssh, activeSession: ssh.sessions.find(s => s.sessionId === ssh.activeId) ?? null, areaRef: ref });
  const drag = useTerminalPaneDrag(ssh, split, [conn], vi.fn(), false);
  return <div {...drag.handlers}>
    {createPortal(<button data-pane-source="server" data-pane-id={conn.id} onClick={() => void ssh.connect(conn, { newTab: true })}/>, area)}
    <button data-pane-source="tab" data-pane-id={ssh.sessions[0]?.tabId} onClick={() => ssh.setActiveId(ssh.sessions[0].sessionId)}/>
    <div className="terminal-panes">{drag.preview?.target}</div>
  </div>;
}
beforeEach(async () => {
  vi.clearAllMocks(); h.sequence = 0;
  h.invoke.mockImplementation(async (cmd: string) => cmd === "ssh_connect" ? `session-${++h.sequence}` : undefined);
  container = document.createElement("div"); area = document.createElement("div"); document.body.append(container, area);
  Object.defineProperty(area, "clientWidth", { configurable: true, value: 1000 });
  Object.defineProperty(area, "offsetParent", { configurable: true, get: () => area.hidden ? null : document.body });
  area.getClientRects = () => (area.hidden ? [] : [area.getBoundingClientRect()]) as unknown as DOMRectList;
  root = createRoot(container); await act(async () => root.render(<Harness/>));
  await act(async () => { await ssh.connect(conn); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); area.remove(); });

function gesture(source: HTMLElement, x: number, y: number) {
  const pane = container.querySelector<HTMLElement>(".terminal-panes")!;
  pane.getBoundingClientRect = () => new DOMRect(0, 100, 1000, 600);
  source.setPointerCapture = vi.fn();
  function send(type: string, clientX: number, clientY: number) {
    act(() => { source.dispatchEvent(new PointerEvent(type, { pointerId: 1, bubbles: true, clientX, clientY, detail: 1 })); });
  }
  send("pointerdown", 20, 20);
  send("pointermove", x, y);
  return { target: pane.textContent, drop() { send("pointerup", x, y); send("click", x, y); } };
}

it("侧栏拖放只建立一次新连接，不足以分三列时仍然拦截点击", async () => {
  const server = area.querySelector("button")!;
  const first = gesture(server, 500, 110);
  expect(first.target).toBe("top");
  await act(async () => first.drop());
  expect(split.split).toMatchObject({ dir: "v", first: ssh.sessions[1].tabId });
  const second = gesture(server, 980, 200);
  await act(async () => second.drop());
  const third = gesture(server, 980, 200);
  expect(third.target).toBe("invalid");
  await act(async () => third.drop());
  expect(h.sequence).toBe(3);
  expect(ssh.activeId).toBe(ssh.sessions[0].sessionId);
});

it("中心、Esc 和区域外取消不切换标签，轻点仍然激活", async () => {
  await act(async () => { await ssh.connect(conn, { newTab: true }); });
  const tab = container.querySelector("button")!;
  const center = gesture(tab, 500, 400);
  expect(center.target).toBe("cancel");
  center.drop();
  const left = gesture(tab, 10, 400);
  expect(left.target).toBe("left");
  act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  left.drop();
  gesture(tab, -20, 400).drop();
  expect(split.split).toBeNull();
  expect(ssh.activeId).toBe(ssh.sessions[1].sessionId);
  gesture(tab, 21, 21).drop();
  expect(ssh.activeId).toBe(ssh.sessions[0].sessionId);
});

it("拖入已开的标签并交换、拆出时保留会话，不发起连接或断开", async () => {
  await act(async () => { await ssh.connect(conn, { newTab: true }); });
  const [a, b] = ssh.sessions;
  h.invoke.mockClear();
  act(() => { split.attachTab(a.tabId, "left"); });
  expect(split.split).toMatchObject({ dir: "h", first: a.tabId });
  expect(ssh.sessions[0].splitOnly).toBe(true);
  expect(ssh.activeId).toBe(b.sessionId);
  act(() => split.setRatio(60));
  act(() => split.toggleZoom(b.tabId));
  act(() => split.placePane(b.tabId, a.tabId, "top"));
  expect(split.split).toMatchObject({ dir: "v", first: b.tabId, ratio: 60, zoomedTabId: null });
  act(() => split.swapPanes());
  expect(split.split).toMatchObject({ dir: "v", first: a.tabId, ratio: 60 });
  act(() => split.detachPane(a.tabId));
  expect(ssh.activeId).toBe(a.sessionId);
  expect(split.split).toBeNull();
  expect(ssh.sessions).toEqual([a, b]);
  expect(h.invoke).not.toHaveBeenCalled();
});

it("拒绝当前标签、已有分屏的宿主，第三格可拆出宿主并保留其余分屏", async () => {
  const a = ssh.sessions[0];
  act(() => { split.attachTab(a.tabId, "right"); });
  expect(split.split).toBeNull();
  await act(async () => { await split.openSplit(conn, "v"); });
  await act(async () => { await ssh.connect(conn, { newTab: true }); });
  const [, b, c] = ssh.sessions;
  act(() => { split.attachTab(a.tabId, "left"); split.attachTab(b.tabId, "left"); });
  expect(split.split).toBeNull();
  act(() => ssh.setActiveId(a.sessionId));
  act(() => { split.attachTab(c.tabId, "bottom"); });
  expect(split.split?.second).toBe(b.tabId);
  expect(split.findHost(c.tabId)).toBe(a.tabId);
  act(() => split.detachPane(a.tabId, false));
  expect(ssh.activeId).toBe(c.sessionId);
  expect(split.findHost(b.tabId)).toBe(c.tabId);
  expect(ssh.sessions.filter(s => !s.splitOnly)).toEqual([a, c]);
});

it("删除当前连接后跳过排在队首的副格，激活可见宿主", async () => {
  await act(async () => { await ssh.connect({ ...conn, id: "b" }); });
  const [a, b] = ssh.sessions;
  act(() => split.attachTab(a.tabId, "right"));
  await act(async () => { await ssh.connect({ ...conn, id: "c" }); });
  act(() => ssh.dropConnection("c"));
  expect(ssh.activeId).toBe(b.sessionId);
  expect(split.split?.second).toBe(a.tabId);
});

it("关闭已断开的放大窗格，仍可操作剩下的两格", async () => {
  await act(async () => { await split.openSplit(conn, "h"); });
  const b = ssh.sessions[1];
  await act(async () => { await split.openSplit(conn, "v", undefined, 50, false, b.tabId); });
  act(() => split.toggleZoom(b.tabId));
  act(() => ssh.markClosed(b.sessionId, "offline"));
  act(() => ssh.closeTab(b.sessionId));
  expect(split.split?.second).toBe(ssh.sessions[1].tabId);
  expect(split.split?.zoomedTabId).toBeFalsy();
});

it.each([true, false])("重连中拆出副格，仅在仍选中它时更新活动会话（选中 %s）", async selected => {
  await act(async () => { await split.openSplit(conn, "h"); });
  const [a, b] = ssh.sessions;
  act(() => ssh.markClosed(b.sessionId, "offline"));
  let resolve!: (id: string) => void;
  h.invoke.mockImplementationOnce(() => new Promise<string>(r => { resolve = r; }));
  let pending!: Promise<unknown>;
  act(() => { pending = ssh.connect(b.conn, { intoTab: b.tabId, forSplit: true }); });
  act(() => split.detachPane(b.tabId));
  if (!selected) act(() => ssh.setActiveId(a.sessionId));
  await act(async () => { resolve("reconnected"); await pending; });
  expect(ssh.sessions[1].sessionId).toBe("reconnected");
  expect(ssh.activeId).toBe(selected ? "reconnected" : a.sessionId);
});

it("收起分屏将副格转为独立标签，不断开或移除会话", async () => {
  const primary = ssh.sessions[0];
  await act(async () => { await split.openSplit(conn, "h"); }); const secondary = ssh.sessions[1];
  expect(split.split).toMatchObject({ ratio: 50, dir: "h", second: secondary.tabId });
  await act(async () => split.closeSplit(primary.tabId));
  expect(split.split).toBeNull(); expect(ssh.sessions).toHaveLength(2);
  expect(ssh.sessions[1]).toMatchObject({ tabId: secondary.tabId, sessionId: secondary.sessionId, closedReason: null });
  expect(ssh.sessions[1].splitOnly).toBeUndefined(); expect(ssh.activeId).toBe(primary.sessionId);
  expect(h.invoke.mock.calls.filter(([cmd]) => cmd === "ssh_disconnect")).toHaveLength(0);
});
it("放大还原与切换方向保留原比例，窄窗口默认上下分屏", async () => {
  Object.defineProperty(area, "clientWidth", { value: 650 });
  await act(async () => split.toggleSplit());
  expect(split.split?.dir).toBe("v"); const secondary = ssh.sessions[1];
  await act(async () => split.setRatio(65));
  await act(async () => split.toggleZoom(secondary.tabId)); expect(split.split?.zoomedTabId).toBe(secondary.tabId);
  await act(async () => split.setDirection("h"));
  await act(async () => split.toggleZoom(secondary.tabId));
  expect(split.split).toMatchObject({ dir: "h", ratio: 65, zoomedTabId: null });
  await act(async () => split.closeSplit(ssh.sessions[0].tabId));
  await act(async () => split.toggleSplit()); expect(split.split?.dir).toBe("h");
});
it("连接尚未返回时收起分屏，迟到的副格作为普通标签保留", async () => {
  let resolve!: (id: string) => void;
  h.invoke.mockImplementation((cmd: string) => cmd === "ssh_connect" ? new Promise<string>(r => { resolve = r; }) : Promise.resolve());
  let opening!: ReturnType<typeof split.openSplit>;
  await act(async () => { opening = split.openSplit(conn, "h"); });
  await act(async () => split.closeSplit(ssh.sessions[0].tabId));
  await act(async () => { resolve("late-session"); await opening; });
  expect(split.split).toBeNull(); expect(ssh.sessions[1].sessionId).toBe("late-session"); expect(ssh.sessions[1].splitOnly).toBeUndefined();
});
it("关闭宿主标签时保留副格，连接中重复操作不会额外连接", async () => {
  await act(async () => { await split.openSplit(conn, "h"); }); const secondary = ssh.sessions[1];
  await act(async () => { await split.openSplit(conn, "h", undefined, 50, false, "missing"); }); expect(ssh.sessions).toHaveLength(2);
  await act(async () => ssh.closeTab(ssh.sessions[0].sessionId));
  expect(ssh.sessions).toHaveLength(1); expect(ssh.sessions[0].splitOnly).toBeUndefined(); expect(ssh.activeId).toBe(secondary.sessionId);
});
it("终端页隐藏时快捷键不切分屏，显示时收起会话也保持连接", async () => {
  const key = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "D", ctrlKey: true, shiftKey: true, bubbles: true }));
  area.hidden = true; await act(async () => { key(); }); expect(split.split).toBeNull();
  area.hidden = false; await act(async () => { key(); }); expect(split.split).not.toBeNull();
  await act(async () => { key(); }); expect(split.split).toBeNull(); expect(ssh.sessions).toHaveLength(2);
});
it("工作区全屏时 offsetParent 为空也能使用分屏快捷键", async () => {
  Object.defineProperty(area, "offsetParent", { value: null });
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "D", ctrlKey: true, shiftKey: true })); });
  expect(split.split).not.toBeNull();
});
it("🔴 输入框里打字时 Ctrl+Shift+D 不抢键（关分屏会把副格会话释放成独立标签）", async () => {
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  const e = new KeyboardEvent("keydown", { key: "D", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  await act(async () => { window.dispatchEvent(e); });
  expect(e.defaultPrevented).toBe(false);
  expect(split.split).toBeNull();
  input.remove();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "D", ctrlKey: true, shiftKey: true, bubbles: true })); });
  expect(split.split).not.toBeNull();
});
