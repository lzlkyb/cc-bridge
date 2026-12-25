import { expect, it } from "vitest";
import type { SshConnection } from "./types";
import type { ProgramStatus } from "./terminalProgramStatus";
import { EMPTY_TAB_META, type TermTabMeta } from "./terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { approvalKey, resolveApproval } from "./mobileApproval";

const conn = () => ({ id: "c1", name: "服务器", host: "10.0.0.8" }) as SshConnection;
const meta = (agent: ProgramStatus | null): TermTabMeta => ({
  ...EMPTY_TAB_META,
  title: null,
  progress: null,
  bellAt: null,
  agent,
  agentUnread: false,
});
const blocked = (kind: "permission" | "question" | "auth"): ProgramStatus => ({
  approvalId: "approval-A",
  state: "blocked",
  kind,
  app: "claude-code",
  title: null,
  msg: null,
  progress: null,
});
const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({
  tabId: "t1",
  sessionId: "s1",
  conn: conn(),
  closedReason: null,
  ...extra,
});

it("确认当前选项发回车、取消发 Esc，不猜测菜单位置", () => {
  expect(approvalKey("allow")).toBe("\r");
  expect(approvalKey("deny")).toBe("\x1b");
});

it("事件里的会话 id 是 tabId，写键要用 ssh 的 sessionId", () => {
  const out = resolveApproval(
    { sessionId: "t1", action: "allow", approvalId: "approval-A" },
    [tab({ tabId: "t1", sessionId: "s9" })],
    { s9: meta(blocked("permission")) }
  );
  expect(out).toEqual({ ok: true, sshSessionId: "s9", data: "\r" });
});

it("只有 permission 能代为处理：question / auth 都不发键", () => {
  for (const kind of ["question", "auth"] as const) {
    const out = resolveApproval(
      { sessionId: "t1", action: "allow", approvalId: "approval-A" },
      [tab()],
      { s1: meta(blocked(kind)) }
    );
    expect(out.ok, kind).toBe(false);
  }
});

it("没有状态、正在干活、已完成都不发键", () => {
  for (const agent of [null, { ...blocked("permission"), state: "working" as const }]) {
    const out = resolveApproval(
      { sessionId: "t1", action: "allow", approvalId: "approval-A" },
      [tab()],
      { s1: meta(agent as ProgramStatus | null) }
    );
    expect(out.ok).toBe(false);
  }
});

it("会话不在了 / 断线了都给原因，且原因各不相同", () => {
  const missing = resolveApproval({ sessionId: "t1", action: "deny", approvalId: "approval-A" }, [], {});
  const closed = resolveApproval(
    { sessionId: "t1", action: "deny", approvalId: "approval-A" },
    [tab({ closedReason: "断网" })],
    { s1: meta(blocked("permission")) }
  );
  expect(missing.ok).toBe(false);
  expect(closed.ok).toBe(false);
  expect(missing.ok === false && missing.reason).not.toBe(closed.ok === false && closed.reason);
});
