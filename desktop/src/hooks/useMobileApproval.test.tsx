// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../lib/types";
import type { ProgramStatus } from "../lib/terminalProgramStatus";
import { EMPTY_TAB_META, type TermTabMeta } from "../lib/terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { MobileApprovalRequest } from "../lib/mobileApproval";
import { useMobileApproval } from "./useMobileApproval";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  handler: null as ((payload: MobileApprovalRequest) => void) | null,
}));

vi.mock("../lib/tauri", () => ({
  invoke: h.invoke,
  listen: vi.fn(async (_event: string, handler: (payload: MobileApprovalRequest) => void) => {
    h.handler = handler;
    return () => {
      h.handler = null;
    };
  }),
}));

const conn = () => ({ id: "c1", name: "公司开发服务器", host: "10.0.0.8" }) as SshConnection;
const meta = (agent: ProgramStatus | null): TermTabMeta => ({
  ...EMPTY_TAB_META,
  title: null,
  progress: null,
  bellAt: null,
  agent,
  agentUnread: false,
});
const waiting: ProgramStatus = {
  approvalId: "approval-A",
  state: "blocked",
  kind: "permission",
  app: "claude-code",
  title: null,
  msg: "approve PowerShell: bash -c \"echo ok\"",
  progress: null,
};
const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({
  tabId: "t1",
  sessionId: "s1",
  conn: conn(),
  closedReason: null,
  ...extra,
});

const request = (extra: Partial<MobileApprovalRequest> = {}): MobileApprovalRequest => ({
  requestId: "ap1",
  sessionId: "t1",
  label: "公司开发服务器",
  action: "allow",
  approvalId: "approval-A",
  ...extra,
});

let root: Root;
let host: HTMLDivElement;
const render = (sessions: SshSessionRef[], metaBySession: Record<string, TermTabMeta>) =>
  act(async () => {
    root.render(<Probe sessions={sessions} metaBySession={metaBySession} />);
  });
const fire = async (req: MobileApprovalRequest) => {
  await act(async () => {
    h.handler?.(req);
  });
  // 处理链里有一次 await invoke：让它跑完再断言。
  await act(async () => {
    await Promise.resolve();
  });
};
function Probe(props: { sessions: SshSessionRef[]; metaBySession: Record<string, TermTabMeta> }) {
  useMobileApproval(props.sessions, props.metaBySession);
  return null;
}
const calls = (name: string) => h.invoke.mock.calls.filter((c) => c[0] === name);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.invoke.mockReset();
  h.handler = null;
  h.invoke.mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("允许：核对实时状态后写一个回车，并回话成功", async () => {
  await render([tab()], { s1: meta(waiting) });
  await fire(request());

  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_execute")).toEqual([["mobile_execute", { kind: "approval", requestId: "ap1", sshSessionId: "s1", approvalId: "approval-A" }]]);
  expect(calls("mobile_approval_result")).toHaveLength(0);
});

it("拒绝：写 Esc", async () => {
  await render([tab()], { s1: meta(waiting) });
  await fire(request({ action: "deny" }));

  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_execute")[0][1]).toMatchObject({ kind: "approval", requestId: "ap1" });
});

it("终端已经关掉：不发键，回一句原因", async () => {
  await render([], {});
  await fire(request());

  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_approval_result")[0][1]).toMatchObject({
    ok: false,
    message: expect.stringContaining("关掉"),
  });
});

it("终端断线了：不发键", async () => {
  await render([tab({ closedReason: "连接被对端关闭" })], { s1: meta(waiting) });
  await fire(request());

  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_approval_result")[0][1]).toMatchObject({
    ok: false,
    message: expect.stringContaining("断开"),
  });
});

it("提示已经不在了（状态不再是 blocked:permission）：绝不盲发回车", async () => {
  await render([tab()], { s1: meta({ ...waiting, state: "working", kind: null }) });
  await fire(request());

  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_approval_result")[0][1]).toMatchObject({
    ok: false,
    message: expect.stringContaining("结束"),
  });
});

it("从没上报过状态的终端同样不发键", async () => {
  await render([tab()], { s1: meta(null) });
  await fire(request());

  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_approval_result")[0][1]).toMatchObject({ ok: false });
});

it("写键失败时把原因回给手机", async () => {
  h.invoke.mockImplementation(async (name: string) => {
    if (name === "mobile_execute") throw new Error("SSH 会话不存在或已断开：s1");
    return undefined;
  });
  await render([tab()], { s1: meta(waiting) });
  await fire(request());

  expect(calls("mobile_approval_result")[0][1]).toMatchObject({
    ok: false,
    message: "SSH 会话不存在或已断开：s1",
  });
});

it("过期事件不能绕过后端执行登记直接写终端", async () => {
  h.invoke.mockResolvedValue(false);
  await render([tab()], { s1: meta(waiting) });
  await fire(request());
  expect(calls("ssh_input")).toHaveLength(0);
});

it("手机看到 A 而当前是 B 时不执行审批", async () => {
  await render([tab()], { s1: meta({ ...waiting, approvalId: "B" } as ProgramStatus) });
  await fire({ ...request(), approvalId: "A" } as MobileApprovalRequest);
  expect(calls("ssh_input")).toHaveLength(0);
  expect(calls("mobile_execute")).toHaveLength(0);
});

it("卸载之后不再处理事件", async () => {
  await render([tab()], { s1: meta(waiting) });
  await act(async () => root.unmount());
  expect(h.handler).toBeNull();
});
