import { expect, it } from "vitest";
import { MAX_WHEEL_STEPS, resolveWheel } from "./mobileWheel";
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
