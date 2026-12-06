// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../lib/types";
import type { ProgramStatus } from "../lib/terminalProgramStatus";
import type { TermTabMeta } from "../lib/terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import {
  REPORT_DEBOUNCE_MS,
  mobileSessionsOf,
  useMobileBridgeSessions,
  type MobileSessionReport,
} from "./useMobileBridgeSessions";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../lib/tauri", () => ({ invoke: h.invoke }));

const conn = (extra: Partial<SshConnection> = {}) =>
  ({ id: "c1", name: "公司开发服务器", host: "10.0.0.8", ...extra }) as SshConnection;
const meta = (agent: ProgramStatus | null): TermTabMeta =>
  ({ title: null, progress: null, bellAt: null, agent, agentUnread: false });
const working: ProgramStatus = {
  state: "working",
  kind: null,
  app: "claude-code",
  title: null,
  msg: null,
  progress: 40,
};

const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({
  tabId: "t1",
  sessionId: "s1",
  conn: conn(),
  closedReason: null,
  ...extra,
});

it("只报手机要用的那几项，标签名依次取 自定义名 → 连接名 → 主机", () => {
  const named = tab({ label: "编译 NC 补丁" });
  const plain = tab({ tabId: "t2", sessionId: "s2" });
  const bare = tab({ tabId: "t3", sessionId: "s3", conn: conn({ name: "", host: "10.0.0.9" }) });

  const out = mobileSessionsOf([named, plain, bare], { s1: meta(working) }, { s1: "/workspace/nc" });

  expect(out).toEqual<MobileSessionReport[]>([
    {
      id: "t1",
      connectionId: "c1",
      sshSessionId: "s1",
      label: "编译 NC 补丁",
      server: "公司开发服务器",
      cwd: "/workspace/nc",
      connected: true,
      agent: { state: "working", kind: null, app: "claude-code", title: null, msg: null, progress: 40 },
    },
    {
      id: "t2",
      connectionId: "c1",
      sshSessionId: "s2",
      label: "公司开发服务器",
      server: "公司开发服务器",
      cwd: null,
      connected: true,
      agent: null,
    },
    {
      id: "t3",
      connectionId: "c1",
      sshSessionId: "s3",
      label: "10.0.0.9",
      server: "10.0.0.9",
      cwd: null,
      connected: true,
      agent: null,
    },
  ]);
});

it("断开的标签照报，只是标成未连接；没有上报过状态的终端 agent 为 null", () => {
  const out = mobileSessionsOf(
    [tab({ closedReason: "连接被对端关闭" })],
    { s1: meta(null) },
    {}
  );
  expect(out[0].connected).toBe(false);
  expect(out[0].agent).toBeNull();
});

it("同一台机器开两个终端时名字不重复", () => {
  const out = mobileSessionsOf(
    [tab(), tab({ tabId: "t2", sessionId: "s2" }), tab({ tabId: "t3", sessionId: "s3" })],
    {},
    {}
  );
  expect(out.map((s) => s.label)).toEqual(["公司开发服务器", "公司开发服务器 2", "公司开发服务器 3"]);
});

let root: Root;
let host: HTMLDivElement;
const render = (props: Parameters<typeof useMobileBridgeSessions>) =>
  act(async () => {
    root.render(<Probe {...props} />);
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
function Probe(props: Parameters<typeof useMobileBridgeSessions>) {
  useMobileBridgeSessions(props[0], props[1], props[2]);
  return null;
}
const sent = () => h.invoke.mock.calls.filter((c) => c[0] === "mobile_sessions_report");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("等 300 毫秒发一次；连着来的变化合成最后那一份", async () => {
  await render([[tab()], {}, {}]);
  await advance(REPORT_DEBOUNCE_MS - 1);
  expect(sent()).toHaveLength(0);
  await render([[tab({ closedReason: "断网" })], {}, {}]);
  await render([[tab(), tab({ tabId: "t2", sessionId: "s2" })], {}, {}]);
  await advance(REPORT_DEBOUNCE_MS);
  expect(sent()).toHaveLength(1);
  expect(sent()[0][1]).toEqual({
    sessions: [
      expect.objectContaining({ id: "t1", label: "公司开发服务器" }),
      expect.objectContaining({ id: "t2", label: "公司开发服务器 2" }),
    ],
  });
});

it("对象换了引用但内容没变时不发", async () => {
  await render([[tab()], { s1: meta(working) }, { s1: "/srv/app" }]);
  await advance(REPORT_DEBOUNCE_MS);
  expect(sent()).toHaveLength(1);
  await render([[tab()], { s1: meta({ ...working }) }, { s1: "/srv/app" }]);
  await advance(60_000);
  expect(sent(), "一个字没变就不再打扰 Rust 侧").toHaveLength(1);
});

it("内容变了才再发，发的是变化后的那份", async () => {
  await render([[tab()], { s1: meta(working) }, {}]);
  await advance(REPORT_DEBOUNCE_MS);
  await render([[tab()], { s1: meta({ ...working, state: "blocked", kind: "permission" }) }, {}]);
  await advance(REPORT_DEBOUNCE_MS);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual({
    sessions: [expect.objectContaining({ agent: expect.objectContaining({ state: "blocked", kind: "permission" }) })],
  });
});

it("卸载时取消还没发的那一份", async () => {
  await render([[tab()], {}, {}]);
  await act(async () => root.unmount());
  await advance(REPORT_DEBOUNCE_MS);
  expect(sent()).toHaveLength(0);
});

it("发不出去不出声，下一次变化照发", async () => {
  h.invoke.mockRejectedValueOnce(new Error("IPC 断了"));
  await render([[tab()], {}, {}]);
  await advance(REPORT_DEBOUNCE_MS);
  await render([[tab({ label: "改名了" })], {}, {}]);
  await advance(REPORT_DEBOUNCE_MS);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual({ sessions: [expect.objectContaining({ label: "改名了" })] });
});
