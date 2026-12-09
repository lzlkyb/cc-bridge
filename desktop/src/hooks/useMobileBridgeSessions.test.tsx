// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../lib/types";
import type { ProgramStatus } from "../lib/terminalProgramStatus";
import type { TermTabMeta } from "../lib/terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { forgetMobileStatus, observeMobileStatus } from "../lib/mobileExecutionState";
import {
  REPORT_THROTTLE_MS,
  REPORT_RETRY_MAX_MS,
  mobileSessionsOf,
  useMobileBridgeSessions,
  type MobileSessionReport,
} from "./useMobileBridgeSessions";

const h = vi.hoisted(() => ({ invoke: vi.fn(), uiError: vi.fn() }));
vi.mock("../lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("../lib/uiErrorReport", () => ({ reportUiError: h.uiError }));

const conn = (extra: Partial<SshConnection> = {}) =>
  ({ id: "c1", name: "公司开发服务器", host: "10.0.0.8", ...extra }) as SshConnection;
const meta = (agent: ProgramStatus | null, title: string | null = null): TermTabMeta =>
  ({ title, progress: null, bellAt: null, agent, agentUnread: false });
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

  const out = mobileSessionsOf([named, plain, bare], { s1: meta(working, "✳ 重构导出模块") }, { s1: "/workspace/nc" });

  expect(out).toEqual<MobileSessionReport[]>([
    {
      id: "t1",
      connectionId: "c1",
      sshSessionId: "s1",
      label: "编译 NC 补丁",
      server: "公司开发服务器",
      title: "✳ 重构导出模块",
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
      title: null,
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
      title: null,
      cwd: null,
      connected: true,
      agent: null,
    },
  ]);
});

it("对话名跟着标签页的 OSC 标题走：变了就重发，手机端才能和电脑端对上", async () => {
  await render([[tab()], { s1: meta(working, "✳ 重构导出模块") }, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  expect(sent()[0][1]).toEqual({ sessions: [expect.objectContaining({ title: "✳ 重构导出模块" })] });

  await render([[tab()], { s1: meta(working, "✳ 跑测试") }, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual({ sessions: [expect.objectContaining({ title: "✳ 跑测试" })] });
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

it("手机快照使用 OSC 解析器的即时状态，不等待 React 标签元数据 effect", () => {
  observeMobileStatus("s1", working);
  expect(mobileSessionsOf([tab()], {}, {})[0].agent).toEqual(working);
  forgetMobileStatus("s1");
});

it("OSC 状态变化不等 React 重渲染也会触发手机快照上报", async () => {
  await render([[tab()], {}, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  expect(sent()[0][1]).toEqual({ sessions: [expect.objectContaining({ agent: null })] });

  // 只改同步状态表；不重新 render Probe，也不改 metaBySession。
  await act(async () => { observeMobileStatus("s1", working); });
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual({
    sessions: [expect.objectContaining({ agent: expect.objectContaining({ state: "working" }) })],
  });
  forgetMobileStatus("s1");
});

it("没有手机查看需求时不订阅状态；开始查看后首份快照读取最新值", async () => {
  forgetMobileStatus("s1");
  await render([[tab()], {}, {}, false]);
  observeMobileStatus("s1", working);
  await advance(60_000);
  expect(sent()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);

  await render([[tab()], {}, {}, true]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  expect(sent()[0][1]).toEqual({
    sessions: [expect.objectContaining({ agent: expect.objectContaining({ state: "working" }) })],
  });
  forgetMobileStatus("s1");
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
  useMobileBridgeSessions(props[0], props[1], props[2], props[3]);
  return null;
}
const sent = () => h.invoke.mock.calls.filter((c) => c[0] === "mobile_sessions_report");

it("无手机需求时不读取会话内容，唤醒发送最新快照，停止后取消待发任务", async () => {
  const guarded = { ...tab(), get label(): string { throw new Error("不应序列化"); } };
  await render([[guarded], {}, {}, false]);
  await advance(60_000);
  expect(sent()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  await render([[tab({ label: "最新任务" })], {}, {}, true]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()[0][1]).toEqual({ sessions: [expect.objectContaining({ label: "最新任务" })] });
  await render([[tab({ label: "待发" })], {}, {}, true]);
  await render([[guarded], {}, {}, false]);
  await advance(60_000);
  expect(sent()).toHaveLength(1);
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  h.uiError.mockReset();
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

it("最多延迟 300 毫秒发一次；窗口内连着来的变化都并进那一次", async () => {
  await render([[tab()], {}, {}]);
  await advance(REPORT_THROTTLE_MS - 1);
  expect(sent()).toHaveLength(0);
  // 计时器已在跑：这两次变化不重置它，到期发的是最后那一份。
  await render([[tab({ closedReason: "断网" })], {}, {}]);
  await render([[tab(), tab({ tabId: "t2", sessionId: "s2" })], {}, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  expect(sent()[0][1]).toEqual({
    sessions: [
      expect.objectContaining({ id: "t1", label: "公司开发服务器" }),
      expect.objectContaining({ id: "t2", label: "公司开发服务器 2" }),
    ],
  });
});

it("标题按 CC 转圈的节奏高频变，也不会把上报饿死", async () => {
  // 🔴 回归用例（2026-12-06）：电脑上标签徽标一直是好的，手机永远停在「程序状态未知」。
  // 原因是去抖被 100 毫秒的标题脉冲无限重置，一份都发不出去。
  // ⚠️ 标题必须每条都不同：固定 3 个转圈字符循环的话，300 毫秒窗口正好回到同一个值，
  //    「内容没变就不发」会挡住它——那考的是去重，不是饥饿。
  await render([[tab()], { s1: meta(working, "✳ 重构 0") }, {}]);
  for (let i = 1; i <= 10; i++) {
    await render([[tab()], { s1: meta(working, `✳ 重构 ${i}`) }, {}]);
    await advance(100);
  }
  const calls = sent().length;
  expect(calls, "1 秒内 10 次变化、窗口 300 毫秒：至少该发 3 次").toBeGreaterThanOrEqual(3);
  expect(calls, "也不能退化成每次变化都发（那就等于放弃限流）").toBeLessThanOrEqual(5);
});

it("脉冲停下后，最后那一份一定发得出去", async () => {
  const spin = ["✳", "✻", "✽"];
  await render([[tab()], { s1: meta(working, spin[0]) }, {}]);
  await advance(100);
  await render([[tab()], { s1: meta(working, spin[2]) }, {}]);
  await advance(100);
  const before = sent().length;
  await render([[tab()], { s1: meta(working, "✳ 跑完了") }, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent().length).toBeGreaterThan(before);
  const last = sent()[sent().length - 1];
  expect(last?.[1]).toEqual({
    sessions: [expect.objectContaining({ title: "✳ 跑完了" })],
  });
});

it("对象换了引用但内容没变时不发", async () => {
  await render([[tab()], { s1: meta(working) }, { s1: "/srv/app" }]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  await render([[tab()], { s1: meta({ ...working }) }, { s1: "/srv/app" }]);
  await advance(60_000);
  expect(sent(), "一个字没变就不再打扰 Rust 侧").toHaveLength(1);
});

it("手机一直看着、内容一个字没变时，也不会隔一阵把同一份重发一遍", async () => {
  // 🔴 回归守卫（2026-12-08）：这里原来挂着一个 10 秒心跳，一小时白花 360 次 IPC、360 条日志，
  // 还把 Rust 的 `sessionRevision` 刷成「每 10 秒 +1」的假计数。它想治的窗口
  // （invoke 回成功但没落库）在 Tauri 下不存在——命令体里的 `replace` 就是最后一步；
  // 手机侧又是每轮拉全量，本来就自带对账。再加回来这条会红。
  await render([[tab()], { s1: meta(working) }, {}, true]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  await advance(5 * 60_000);
  expect(sent(), "内容没变就不该再打扰 Rust 侧").toHaveLength(1);
});

it("内容变了才再发，发的是变化后的那份", async () => {
  await render([[tab()], { s1: meta(working) }, {}]);
  await advance(REPORT_THROTTLE_MS);
  await render([[tab()], { s1: meta({ ...working, state: "blocked", kind: "permission" }) }, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual({
    sessions: [expect.objectContaining({ agent: expect.objectContaining({ state: "blocked", kind: "permission" }) })],
  });
});

it("卸载时取消还没发的那一份", async () => {
  await render([[tab()], {}, {}]);
  await act(async () => root.unmount());
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(0);
});

it("上报被拒时留一条界面异常，不打扰用户；下一次变化照发", async () => {
  h.invoke.mockRejectedValueOnce(new Error("IPC 断了"));
  await render([[tab()], {}, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(h.uiError, "失败必须留痕：不然「手机没状态」只能靠猜").toHaveBeenCalledTimes(1);
  expect(h.uiError).toHaveBeenCalledWith("mobile-sessions-report", expect.any(Error));
  await render([[tab({ label: "改名了" })], {}, {}]);
  await advance(REPORT_THROTTLE_MS * 2);
  expect(sent(), "一次失败不能让后续上报停摆").toHaveLength(2);
  expect(sent()[1][1]).toEqual({ sessions: [expect.objectContaining({ label: "改名了" })] });
});

it("上报失败且内容不变时自动补发，成功后停止重试", async () => {
  h.invoke.mockRejectedValueOnce(new Error("临时 IPC 失败"));
  await render([[tab()], {}, {}]);
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(1);
  await advance(REPORT_THROTTLE_MS * 2);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual(sent()[0][1]);
  await advance(60_000);
  expect(sent()).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("慢上报串行执行，只补最新快照，不让旧确认覆盖新状态", async () => {
  let complete!: () => void;
  h.invoke.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve; }));
  await render([[tab({ label: "旧任务" })], {}, {}]);
  await advance(REPORT_THROTTLE_MS);
  await render([[tab({ label: "中间任务" })], {}, {}]);
  await render([[tab({ label: "最新任务" })], {}, {}]);
  await advance(10_000);
  expect(sent()).toHaveLength(1);
  await act(async () => complete());
  await advance(REPORT_THROTTLE_MS);
  expect(sent()).toHaveLength(2);
  expect(sent()[1][1]).toEqual({ sessions: [expect.objectContaining({ label: "最新任务" })] });
  expect(vi.getTimerCount()).toBe(0);
});

it("持续失败的退避不超过上限，需求停止和卸载取消补发", async () => {
  h.invoke.mockRejectedValue(new Error("IPC 离线"));
  await render([[tab()], {}, {}]);
  await advance(REPORT_RETRY_MAX_MS * 5);
  const count = sent().length;
  expect(count).toBeGreaterThan(5);
  expect(count).toBeLessThan(15);
  await advance(REPORT_RETRY_MAX_MS);
  expect(sent().length).toBeGreaterThan(count);
  await render([[tab()], {}, {}, false]);
  await advance(60_000);
  expect(vi.getTimerCount()).toBe(0);
  await render([[tab()], {}, {}, true]);
  await advance(REPORT_THROTTLE_MS);
  await act(async () => root.unmount());
  await advance(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

it("需求切换后忽略旧在途请求的确认和失败", async () => {
  let fail!: (error: Error) => void;
  h.invoke.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
  await render([[tab()], {}, {}]);
  await advance(REPORT_THROTTLE_MS);
  await render([[tab()], {}, {}, false]);
  await render([[tab({ label: "新需求" })], {}, {}, true]);
  await advance(REPORT_THROTTLE_MS);
  await act(async () => fail(new Error("过期失败")));
  await advance(60_000);
  expect(sent()).toHaveLength(2);
  expect(h.uiError).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
