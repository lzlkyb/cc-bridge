// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../lib/types";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { MOBILE_KEY_EVENT } from "../lib/mobileKeys";
import { useMobileKeys } from "./useMobileKeys";
import { registerTerminal } from "../lib/terminalRegistry";
import type { Terminal } from "@xterm/xterm";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  handlers: {} as Record<string, (payload: unknown) => void>,
}));
vi.mock("../lib/tauri", () => ({
  invoke: h.invoke,
  listen: async (event: string, cb: (payload: unknown) => void) => {
    h.handlers[event] = cb;
    return () => {
      delete h.handlers[event];
    };
  },
}));

const conn = (extra: Partial<SshConnection> = {}) =>
  ({ id: "c1", name: "公司开发服务器", host: "10.0.0.8", ...extra }) as SshConnection;

const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({
  tabId: "t1",
  sessionId: "s1",
  conn: conn(),
  closedReason: null,
  ...extra,
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const render = (sessions: SshSessionRef[]) =>
  act(async () => {
    root!.render(<Probe sessions={sessions} />);
  });

function Probe({ sessions }: { sessions: SshSessionRef[] }) {
  useMobileKeys(sessions);
  return null;
}

/** 让桌面端「收到一条按键事件」跑完一轮（`handle` 是异步的）。 */
const deliver = (payload: unknown) =>
  act(async () => {
    h.handlers[MOBILE_KEY_EVENT]?.(payload);
  });

const executions = () =>
  h.invoke.mock.calls.filter((call) => call[0] === "mobile_execute");
const replies = () =>
  h.invoke.mock.calls.filter((call) => call[0] === "mobile_key_result");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(true);
  for (const key of Object.keys(h.handlers)) delete h.handlers[key];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

it("按下一个白名单里的键：交给唯一执行点，走「按键」那张表", async () => {
  await render([tab()]);
  await deliver({ requestId: "ap1", sessionId: "t1", label: "编译 NC 补丁", key: "esc" });

  expect(executions()).toHaveLength(1);
  // 🔴 按键必须走单独的 key 表：和正文共用 inputs 表时，连按两分钟方向键就会
  // 把 256 条配额占满，用户发不出消息（实测第 256 条 Full、正文被 Full 挡住）。
  expect(executions()[0][1]).toEqual({
    kind: "key",
    requestId: "ap1",
    sshSessionId: "s1",
    approvalId: null,
  });
  // 写成功不再回话：`mobile_execute` 自己会把结果交回等着的手机请求。
  expect(replies()).toHaveLength(0);
});

it("表外的符号名一律回绝，连执行点都不碰", async () => {
  // 这是「手机端变不出表外字节」的第二道证据（第一道在 Rust 的白名单）。
  await render([tab()]);
  await deliver({ requestId: "ap2", sessionId: "t1", label: "x", key: "\u001b[A" });

  expect(executions()).toHaveLength(0);
  expect(replies()).toHaveLength(1);
  expect(replies()[0][1]).toMatchObject({ requestId: "ap2", ok: false });
  expect(String(replies()[0][1].message)).toContain("不在允许的列表");
});

it("终端已经在电脑上关掉：回一句话，不做任何写操作", async () => {
  await render([tab({ closedReason: "连接已断开" })]);
  await deliver({ requestId: "ap3", sessionId: "t1", label: "x", key: "up" });

  expect(executions()).toHaveLength(0);
  expect(replies()).toHaveLength(1);
  expect(String(replies()[0][1].message)).toContain("断开");
});

it("会话不在清单里：同样只回话", async () => {
  await render([tab()]);
  await deliver({ requestId: "ap4", sessionId: "ghost", label: "x", key: "enter" });

  expect(executions()).toHaveLength(0);
  expect(replies()).toHaveLength(1);
  expect(String(replies()[0][1].message)).toContain("关掉了");
});

it("同会话先方向键后回车：前一个执行未确认时，回车不能越过它", async () => {
  let finishFirst!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) =>
    command === "mobile_execute" && args.requestId === "first"
      ? new Promise<boolean>((resolve) => { finishFirst = resolve; })
      : Promise.resolve(true));
  await render([tab()]);
  await deliver({ requestId: "first", sessionId: "t1", label: "x", key: "down" });
  await deliver({ requestId: "second", sessionId: "t1", label: "x", key: "enter" });
  expect(executions().map((call) => call[1].requestId)).toEqual(["first"]);
  await act(async () => { finishFirst(true); });
  expect(executions().map((call) => call[1].requestId)).toEqual(["first", "second"]);
});

it("不同会话的按键互不等待", async () => {
  let finishFirst!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) =>
    command === "mobile_execute" && args.requestId === "first"
      ? new Promise<boolean>((resolve) => { finishFirst = resolve; })
      : Promise.resolve(true));
  await render([tab(), tab({ tabId: "t2", sessionId: "s2" })]);
  await deliver({ requestId: "first", sessionId: "t1", label: "x", key: "down" });
  await deliver({ requestId: "other", sessionId: "t2", label: "x", key: "enter" });
  expect(executions().map((call) => call[1].requestId)).toEqual(["first", "other"]);
  await act(async () => { finishFirst(true); });
});

it("前键失败时拒绝已排队的回车，防止确认错误选项", async () => {
  let failFirst!: (reason: Error) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) =>
    command === "mobile_execute" && args.requestId === "first"
      ? new Promise<boolean>((_, reject) => { failFirst = reject; })
      : Promise.resolve(true));
  await render([tab()]);
  await deliver({ requestId: "first", sessionId: "t1", label: "x", key: "down" });
  await deliver({ requestId: "second", sessionId: "t1", label: "x", key: "enter" });
  await act(async () => { failFirst(new Error("连接中断")); });
  expect(executions()).toHaveLength(1);
  expect(replies()).toHaveLength(2);
  expect(replies()[1][1]).toMatchObject({ requestId: "second", ok: false });
  expect(String(replies()[1][1].message)).toContain("前一个按键");
});

it("排队期间终端断开：轮到该键时重新核对，不写入旧连接", async () => {
  let finishFirst!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) =>
    command === "mobile_execute" && args.requestId === "first"
      ? new Promise<boolean>((resolve) => { finishFirst = resolve; })
      : Promise.resolve(true));
  await render([tab()]);
  await deliver({ requestId: "first", sessionId: "t1", label: "x", key: "down" });
  await deliver({ requestId: "second", sessionId: "t1", label: "x", key: "enter" });
  await render([tab({ closedReason: "已断开" })]);
  await act(async () => { finishFirst(true); });
  expect(executions()).toHaveLength(1);
  expect(replies()[0][1]).toMatchObject({ requestId: "second", ok: false });
});

it("前键已取消也阻断已排队回车，队列结束后允许重新操作", async () => {
  let finishFirst!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) =>
    command === "mobile_execute" && args.requestId === "first"
      ? new Promise<boolean>((resolve) => { finishFirst = resolve; })
      : Promise.resolve(true));
  await render([tab()]);
  await deliver({ requestId: "first", sessionId: "t1", label: "x", key: "down" });
  await deliver({ requestId: "second", sessionId: "t1", label: "x", key: "enter" });
  await act(async () => { finishFirst(false); });
  expect(executions()).toHaveLength(1);
  expect(replies()[0][1]).toMatchObject({ requestId: "second", ok: false });
  await deliver({ requestId: "fresh", sessionId: "t1", label: "x", key: "esc" });
  expect(executions().map((call) => call[1].requestId)).toEqual(["first", "fresh"]);
});

it("监听卸载后不执行尚在排队的按键", async () => {
  let finishFirst!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) =>
    command === "mobile_execute" && args.requestId === "first"
      ? new Promise<boolean>((resolve) => { finishFirst = resolve; })
      : Promise.resolve(true));
  await render([tab()]);
  await deliver({ requestId: "first", sessionId: "t1", label: "x", key: "down" });
  await deliver({ requestId: "second", sessionId: "t1", label: "x", key: "enter" });
  await act(async () => { root!.render(null); });
  await act(async () => { finishFirst(true); });
  expect(executions()).toHaveLength(1);
  expect(replies()[0][1]).toMatchObject({ requestId: "second", ok: false });
});

it("应用方向键模式开启时让唯一执行点生成 SS3，避免 Vim 导航打出字母", async () => {
  const off = registerTerminal("s1", { modes: { applicationCursorKeysMode: true } } as Terminal);
  try {
    await render([tab()]);
    await deliver({ requestId: "app-cursor", sessionId: "t1", key: "up" });
    expect(executions()[0][1]).toMatchObject({ kind: "key", applicationCursorKeys: true });
  } finally { off(); }
});
