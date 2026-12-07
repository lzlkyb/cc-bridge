// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../lib/types";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { MOBILE_KEY_EVENT } from "../lib/mobileKeys";
import { MOBILE_INPUT_EVENT } from "../lib/mobileInput";
import { useMobileInput } from "./useMobileInput";
import { registerTerminal } from "../lib/terminalRegistry";
import type { Terminal } from "@xterm/xterm";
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
  useMobileInput(sessions, {});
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
  h.invoke.mock.calls.filter((call) => call[0] === "mobile_input_result" || call[0] === "mobile_key_result");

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

it("文字插入交给原输入执行表，不额外附加回车参数", async () => {
  await render([tab()]);
  await act(async () => h.handlers[MOBILE_INPUT_EVENT]?.({ requestId: "insert-1", sessionId: "t1", text: " " , action: "insert" }));
  expect(executions()[0][1]).toEqual({ kind: "insert", requestId: "insert-1", sshSessionId: "s1", approvalId: null });
  expect(replies()).toHaveLength(0);
});

it("同终端文字插入执行中，按键回车等待其结果", async () => {
  let finish!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string, args: { requestId: string }) => command === "mobile_execute" && args.requestId === "insert-first" ? new Promise<boolean>((resolve) => { finish = resolve; }) : Promise.resolve(true));
  await render([tab()]);
  await act(async () => h.handlers[MOBILE_INPUT_EVENT]?.({ requestId: "insert-first", sessionId: "t1", text: "ihello", action: "insert" }));
  await deliver({ requestId: "enter-second", sessionId: "t1", key: "enter" });
  expect(executions().map((call) => call[1].requestId)).toEqual(["insert-first"]);
  await act(async () => finish(true));
  expect(executions().map((call) => call[1].requestId)).toEqual(["insert-first", "enter-second"]);
});

it("无多行粘贴支持时拒绝正文，不能调用执行点", async () => {
  await render([tab()]);
  await act(async () => h.handlers[MOBILE_INPUT_EVENT]?.({ requestId: "multi", sessionId: "t1", text: "a\nb", action: "insert" }));
  expect(executions()).toHaveLength(0);
  expect(replies()[0][1]).toMatchObject({ requestId: "multi", ok: false });
});

it("多行输入必须把桌面实时粘贴模式传给唯一执行点", async () => {
  const off = registerTerminal("s1", { modes: { bracketedPasteMode: true } } as Terminal);
  try {
    await render([tab()]);
    await act(async () => h.handlers[MOBILE_INPUT_EVENT]?.({ requestId: "multi-supported", sessionId: "t1", text: "a\nb", action: "insert" }));
    expect(executions()[0][1]).toMatchObject({ kind: "insert", requestId: "multi-supported", bracketedPaste: true });
  } finally { off(); }
});
