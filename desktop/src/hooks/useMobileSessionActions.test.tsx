// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MOBILE_SESSION_ACTION_EVENT, useMobileSessionActions } from "./useMobileSessionActions";
import type { SshConnection } from "../lib/types";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

const h = vi.hoisted(() => ({ invoke: vi.fn(), handlers: {} as Record<string, (payload: { requestId: string }) => void> }));
vi.mock("../lib/tauri", () => ({ invoke: h.invoke, listen: async (event: string, callback: (payload: { requestId: string }) => void) => { h.handlers[event] = callback; return () => { delete h.handlers[event]; }; } }));
const connection = { id: "c1", host: "example.test", name: "开发" } as SshConnection;
let sessions: SshSessionRef[];
let root: Root;
let host: HTMLDivElement;
let action: Record<string, unknown> | null;
const controller = { currentSessions: () => sessions, connect: vi.fn(), disconnect: vi.fn(), closeTab: vi.fn(), renameTab: vi.fn() };
const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({ tabId: "t1", sessionId: "s1", conn: connection, closedReason: null, ...extra });
function Probe() { useMobileSessionActions(controller, [connection], true); return null; }
const deliver = () => act(async () => h.handlers[MOBILE_SESSION_ACTION_EVENT]?.({ requestId: "request-1" }));
const replies = () => h.invoke.mock.calls.filter(([command]) => command === "mobile_session_action_result");
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessions = [tab()]; action = { action: "create", connectionId: "c1" };
  h.invoke.mockReset(); h.invoke.mockImplementation(async command => command === "mobile_session_action_claim" ? action : true);
  controller.connect.mockReset().mockResolvedValue("new-tab");
  controller.disconnect.mockReset().mockResolvedValue(undefined);
  controller.closeTab.mockReset();controller.renameTab.mockReset();
  host = document.createElement("div");document.body.appendChild(host);root = createRoot(host);
  await act(async () => root.render(<Probe />));
});
afterEach(() => { act(() => root.unmount());host.remove();vi.useRealTimers();vi.unstubAllGlobals(); });

it("未领取的事件不能打开终端，重复事件只执行已领取的一次", async () => {
  h.invoke.mockImplementation(async command => { if (command === "mobile_session_action_claim") { const claimed = action;action = null;return claimed; } return true; });
  await deliver();await deliver();
  expect(controller.connect).toHaveBeenCalledExactlyOnceWith(connection, { newTab: true });
  expect(replies()).toHaveLength(1);
  expect(replies()[0][1]).toEqual({ requestId: "request-1", ok: true, sessionId: "new-tab" });
});
it("连接不存在或连接失败均不返回成功", async () => {
  action = { action: "create", connectionId: "missing" };await deliver();
  expect(controller.connect).not.toHaveBeenCalled();expect(replies()[0][1].ok).toBe(false);
  action = { action: "create", connectionId: "c1" };controller.connect.mockResolvedValue(null);await deliver();
  expect(replies()[1][1].ok).toBe(false);
});
it("重连保留标签身份和远端tmux信息，并核对真实同步快照", async () => {
  sessions = [tab({ closedReason: "disconnected", tmuxSession: "work" })];
  action = { action: "reconnect", sessionId: "t1", sshSessionId: "s1" };
  controller.connect.mockImplementation(async () => { sessions = [tab({ sessionId: "s2" })];return null; });
  await deliver();
  expect(controller.connect).toHaveBeenCalledWith(connection, { intoTab: "t1", forSplit: false, startup: { tmuxSession: "work" } });
  expect(replies()[0][1]).toMatchObject({ ok: true, sessionId: "t1" });
});
it("事件绑定的SSH身份已变化时不关闭或重连新终端", async () => {
  action = { action: "close", sessionId: "t1", sshSessionId: "old-ssh" };await deliver();
  expect(controller.disconnect).not.toHaveBeenCalled();expect(controller.closeTab).not.toHaveBeenCalled();
  expect(replies()[0][1].ok).toBe(false);
});
it("关闭先断开再移除，期间被电脑重连时不误关新会话", async () => {
  action = { action: "close", sessionId: "t1", sshSessionId: "s1" };
  controller.disconnect.mockImplementation(async () => { sessions = [tab({ sessionId: "s2" })]; });
  await deliver();expect(controller.disconnect).toHaveBeenCalledWith("s1");expect(controller.closeTab).not.toHaveBeenCalled();
});
it("改名使用已有标签状态入口，空名称恢复默认", async () => {
  action = { action: "rename", sessionId: "t1", sshSessionId: "s1", label: "" };await deliver();
  expect(controller.renameTab).toHaveBeenCalledWith("t1", "");
  expect(replies()[0][1]).toMatchObject({ ok: true, sessionId: "t1" });
});
it("动作已完成但回执IPC失败时保留未知，不能谎报未执行", async () => {
  vi.useFakeTimers();
  h.invoke.mockImplementation(async command => { if (command === "mobile_session_action_claim") return action;throw new Error("IPC unavailable"); });
  await deliver();
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(replies()).toHaveLength(2);
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(controller.connect).toHaveBeenCalledTimes(1);expect(replies()).toHaveLength(3);
  expect(replies().every(([, payload]) => payload.ok === true)).toBe(true);
});
it("成功动作只自动重试回执，回执恢复后停止重试", async () => {
  vi.useFakeTimers();
  let sent = 0;
  h.invoke.mockImplementation(async command => {
    if (command === "mobile_session_action_claim") return action;
    if (++sent === 1) throw new Error("IPC unavailable");
    return true;
  });
  await deliver();
  await act(async () => vi.advanceTimersByTimeAsync(400));
  expect(controller.connect).toHaveBeenCalledTimes(1);expect(replies()).toHaveLength(2);
  expect(replies()[1][1]).toEqual(replies()[0][1]);
});
it("挂载结束后迟到的领取结果不能执行动作", async () => {
  let finish!: (value: unknown) => void;
  h.invoke.mockImplementation(command => command === "mobile_session_action_claim" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(true));
  await deliver();await act(async () => root.unmount());await act(async () => finish(action));
  expect(controller.connect).not.toHaveBeenCalled();expect(replies()[0][1].ok).toBe(false);
});
