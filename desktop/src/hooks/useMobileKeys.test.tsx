// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../lib/types";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { MOBILE_KEY_EVENT } from "../lib/mobileKeys";
import { useMobileKeys } from "./useMobileKeys";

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
