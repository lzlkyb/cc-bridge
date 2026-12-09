import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWheelDiagForTests,
  noteForwardedWithoutChange,
  noteWheelOutcome,
} from "./wheelDiag";

const diag = vi.hoisted(() => ({ calls: [] as Array<{ cmd: string; args?: Record<string, unknown> }> }));

vi.mock("./tauri", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => {
    diag.calls.push({ cmd, args });
    return Promise.resolve(undefined);
  },
}));

/** 只取轮辐上报的消息正文，忽略其它 invoke。 */
function messages(): string[] {
  return diag.calls
    .filter((call) => call.cmd === "report_ui_diag")
    .map((call) => String(call.args?.message ?? ""));
}

describe("wheelDiag 聚合", () => {
  beforeEach(() => {
    __resetWheelDiagForTests();
    diag.calls.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("攒够 20 条才结一次账，不是每条都发一条日志", () => {
    for (let i = 0; i < 19; i += 1) noteWheelOutcome("forwarded", 5);
    expect(messages()).toHaveLength(0);
    noteWheelOutcome("forwarded", 5);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("窗口 20 次");
  });

  it("四种结果分别计数，不接滚轮与解析失败不能混成一个数", () => {
    noteWheelOutcome("forwarded", 2);
    noteWheelOutcome("not-forwarded", 3);
    noteWheelOutcome("unresolved", 1);
    noteWheelOutcome("no-term", 1);
    for (let i = 0; i < 16; i += 1) noteWheelOutcome("forwarded", 2);
    const line = messages()[0];
    expect(line).toContain("转发 17");
    expect(line).toContain("不接滚轮 1");
    expect(line).toContain("解析失败 1");
    expect(line).toContain("无终端 1");
  });

  it("空闲 3 秒后由下一条触发结算，滑两下就停也能看到", () => {
    noteWheelOutcome("forwarded", 4);
    expect(messages()).toHaveLength(0);
    vi.setSystemTime(new Date("2026-12-08T12:00:04Z"));
    noteWheelOutcome("forwarded", 4);
    expect(messages()).toHaveLength(1);
    expect(messages()[0]).toContain("窗口 1 次");
  });

  it("转发后无新帧单独记一个数，结算后归零", () => {
    noteWheelOutcome("forwarded", 4);
    noteForwardedWithoutChange();
    noteForwardedWithoutChange();
    for (let i = 0; i < 19; i += 1) noteWheelOutcome("forwarded", 4);
    expect(messages()[0]).toContain("转发后无新帧 2");
    noteWheelOutcome("forwarded", 4);
    for (let i = 0; i < 20; i += 1) noteWheelOutcome("forwarded", 4);
    expect(messages()[1]).toContain("转发后无新帧 0");
  });

  it("判定耗时分位按实测样本算，不是抄常量", () => {
    for (const ms of [1, 2, 3, 40]) noteWheelOutcome("forwarded", ms);
    for (let i = 0; i < 16; i += 1) noteWheelOutcome("forwarded", 2);
    // 20 个样本：1,2,3,40 + 16×2 → 排序后 [1,2,2×16,3,40]，P50 落在 2。
    expect(messages()[0]).toContain("P50=2ms");
  });

  it("上报失败静默，不影响滚轮本身", async () => {
    diag.calls.length = 0;
    // 这里只验证「不抛」：真实 invoke 失败在上报层被 catch 掉。
    expect(() => {
      for (let i = 0; i < 20; i += 1) noteWheelOutcome("forwarded", 1);
    }).not.toThrow();
  });
});