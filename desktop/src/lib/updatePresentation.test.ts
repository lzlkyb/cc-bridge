import { describe, expect, it } from "vitest";
import { activitySummary, canRestart, restartBlockers, restartWarnings, type UpdateActivity } from "./updatePresentation";

const base: UpdateActivity = { conversations: 0, agents: 0, commands: 0, transfers: 0 };

describe("重启判定的两套口径", () => {
  it("终端与中转请求只算提示，不算阻断", () => {
    const busy = { ...base, terminals: 2, terminalNames: ["prod"], relayRequests: 1 };
    // 开着终端 ≠ 在跑任务：重启（ready）放行，它们只作为提示出现。
    expect(restartBlockers(busy)).toBe("");
    expect(restartWarnings(busy)).toBe("2 个 SSH 终端（prod）、1 个中转请求");
    // 「立即更新」（staged）仍要求完全空闲，这条口径不能松。
    expect(canRestart({ state: "known", activity: busy })).toBe(false);
  });

  it("会丢工作的活动仍然阻断重启", () => {
    const working = { ...base, conversations: 1, commands: 1 };
    expect(restartBlockers(working)).toBe("1 个对话、1 个后台命令");
  });

  it("汇总文案保持原有顺序：先阻断项，再提示项", () => {
    expect(activitySummary({ ...base, conversations: 1, agents: 2, terminals: 1, terminalNames: [] }))
      .toBe("1 个对话、2 个后台成员、1 个 SSH 终端");
  });
});
