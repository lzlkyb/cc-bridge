import { expect, it } from "vitest";
import { MAX_WHEEL_STEPS, resolveWheel } from "./mobileWheel";
import { observeMobileStatus } from "./mobileExecutionState";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/*
 * `resolveWheel` 只做两件事：把手机侧的 tabId 翻成 SSH 会话 id，再把方向与格数
 * 重新夹一遍。终端能不能滚不归它管（那要拿到 xterm 实例，见 `scrollRemoteLines`），
 * 所以这里不构造任何终端，只验「翻得对不对、越界会不会漏过去」。
 */

const sessions = [
  { tabId: "t1", sessionId: "ssh-1" },
  { tabId: "t2", sessionId: "ssh-2", closedReason: "连接已断开" }
] as unknown as SshSessionRef[];

it("正常请求：tabId 翻成 SSH 会话 id，方向原样带过去", () => {
  expect(resolveWheel({ sessionId: "t1", direction: -1, steps: 3 }, sessions)).toEqual({
    ok: true,
    sshSessionId: "ssh-1",
    direction: -1,
    steps: 3
  });
  expect(resolveWheel({ sessionId: "t1", direction: 1, steps: 1 }, sessions)).toMatchObject({
    direction: 1
  });
});

it("会话不在清单里、或已经断开：不发", () => {
  expect(resolveWheel({ sessionId: "t9", direction: -1, steps: 1 }, sessions).ok).toBe(false);
  expect(resolveWheel({ sessionId: "t2", direction: -1, steps: 1 }, sessions).ok).toBe(false);
});

it("方向只认 -1 / 1：0 与越界值一律不发", () => {
  for (const direction of [0, 2, -2, 0.5, NaN]) {
    expect(resolveWheel({ sessionId: "t1", direction, steps: 1 }, sessions).ok).toBe(false);
  }
});

it("格数夹在 1..8：0 抬到 1，超限压到上限，小数取整，NaN 当 1", () => {
  const steps = (raw: number) => {
    const result = resolveWheel({ sessionId: "t1", direction: -1, steps: raw }, sessions);
    return result.ok ? result.steps : null;
  };
  expect(steps(0)).toBe(1);
  expect(steps(-5)).toBe(1);
  expect(steps(99)).toBe(MAX_WHEEL_STEPS);
  expect(steps(2.6)).toBe(3);
  expect(steps(NaN)).toBe(1);
});

/*
 * 审批态闸门（2026-12-06 放开 forwardMain 之后新加）。
 *
 * 背景：Claude Code 是「普通屏 + 鼠标追踪」= forwardMain，滚轮是**按坐标命中**的。
 * 权限框开着的时候，滚一格会把对话框的选中项挪走（甚至挪到「否」）。所以这一档
 * 只在没人等回答时才转发。判据用 OSC 7501 报上来的 `agent.state`。
 */
// 状态表的键是 SSH 会话编号。曾经误写成标签编号 "t1"，与生产代码错得一致，这道闸因此从未生效。
const metaWith = (state: "blocked" | "working" | "idle") =>
  ({ "ssh-1": { agent: { state, kind: state === "blocked" ? "permission" : null } } }) as never;

it("🔴 正在等回答（blocked）：不发，哪怕会话在、方向格数都合法", () => {
  const result = resolveWheel(
    { sessionId: "t1", direction: -1, steps: 3 },
    sessions,
    metaWith("blocked")
  );
  expect(result.ok).toBe(false);
});

it("程序在跑 / 空闲：照常发（看历史时程序往往正在跑工具，不能拦）", () => {
  for (const state of ["working", "idle"] as const) {
    expect(
      resolveWheel({ sessionId: "t1", direction: 1, steps: 2 }, sessions, metaWith(state))
    ).toMatchObject({ ok: true, sshSessionId: "ssh-1", steps: 2 });
  }
});

it("状态表缺这个标签、或整张表没传：不拦（未知不等于正在等回答）", () => {
  expect(resolveWheel({ sessionId: "t1", direction: -1, steps: 1 }, sessions, {})).toMatchObject({
    ok: true
  });
  expect(resolveWheel({ sessionId: "t1", direction: -1, steps: 1 }, sessions)).toMatchObject({
    ok: true
  });
  // 别的标签在等回答，不影响这一条
  const meta = { "ssh-2": { agent: { state: "blocked" } } } as never;
  expect(resolveWheel({ sessionId: "t1", direction: -1, steps: 1 }, sessions, meta).ok).toBe(true);
  // 按标签编号建的表不算数：不能靠键碰巧相同来「拦住」。
  const byTab = { t1: { agent: { state: "idle" } }, "ssh-1": { agent: { state: "blocked" } } } as never;
  expect(resolveWheel({ sessionId: "t1", direction: -1, steps: 1 }, sessions, byTab).ok).toBe(false);
});

it("🔴 实时状态已是 blocked、渲染快照还是 idle：以实时为准，不发", () => {
  const live = [{ tabId: "t3", sessionId: "ssh-3" }] as unknown as SshSessionRef[];
  const stale = { "ssh-3": { agent: { state: "idle" } } } as never;
  observeMobileStatus("ssh-3", { state: "blocked", kind: "permission", app: "claude-code", title: null, msg: "请确认", progress: null } as never);
  expect(resolveWheel({ sessionId: "t3", direction: -1, steps: 1 }, live, stale).ok).toBe(false);
  observeMobileStatus("ssh-3", { state: "idle", kind: null, app: "claude-code", title: null, msg: null, progress: null } as never);
  expect(resolveWheel({ sessionId: "t3", direction: -1, steps: 1 }, live, stale).ok).toBe(true);
});

