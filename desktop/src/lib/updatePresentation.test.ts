import { describe, expect, it } from "vitest";
import { activitySummary, canProceed, rescanSummary, restartBlockers, restartWarnings, type UpdateActivity } from "./updatePresentation";

const base: UpdateActivity = { conversations: 0, agents: 0, commands: 0, transfers: 0 };

describe("安装 / 重启共用的唯一口径", () => {
  it("终端与中转请求只算提示，不算阻断", () => {
    const busy = { ...base, terminals: 2, terminalNames: ["prod"], relayRequests: 1 };
    // 开着终端 ≠ 在跑任务：两条路都必须放行，它们只作为提示出现。
    expect(restartBlockers(busy)).toBe("");
    expect(restartWarnings(busy)).toBe("2 个 SSH 终端（prod）、1 个中转请求");
    // 🔴 这条断言原本是 `canRestart(...) === false`（staged 走严格口径），
    // 那个严格口径正是 2026-12-02「卡在重新检查任务」的成因，已删除。
    expect(canProceed({ state: "known", activity: busy })).toBe(true);
  });

  it("会丢工作的活动仍然阻断安装与重启", () => {
    const working = { ...base, conversations: 1, commands: 1 };
    expect(restartBlockers(working)).toBe("1 个对话、1 个后台命令");
    expect(canProceed({ state: "known", activity: working })).toBe(false);
  });

  it("状态未知时不能当成「可以」", () => {
    // 未知时前端的按钮是「仍要更新」（用户明确知情才越过），不能默认放行。
    expect(canProceed({ state: "unknown" })).toBe(false);
    expect(canProceed({ state: "checking" })).toBe(false);
  });

  it("汇总文案保持原有顺序：先阻断项，再提示项", () => {
    expect(activitySummary({ ...base, conversations: 1, agents: 2, terminals: 1, terminalNames: [] }))
      .toBe("1 个对话、2 个后台成员、1 个 SSH 终端");
  });
});

describe("「重新检查任务」的回执文案", () => {
  it("结论不变也要说清「仍有谁在跑」", () => {
    // 只开着终端正是「按钮永远是重新检查任务」的典型现场：回执必须点名它，
    // 否则用户不知道点什么才有用。
    expect(rescanSummary({ state: "known", activity: { ...base, terminals: 2 } }))
      .toBe("已重新检查：仍有 2 个 SSH 终端在运行。");
  });

  it("真的空下来了要说「没有运行中的任务」", () => {
    // 这一句是「按钮马上会变立即更新」的前置说明，不能和「仍有…」混为一谈。
    expect(rescanSummary({ state: "known", activity: base })).toBe("已重新检查：当前没有运行中的任务。");
  });

  it("探测失败不能只说「已检查」", () => {
    // 说成「已检查」会被读成「没有任务」，而按钮其实仍然不可用 —— 那是第二次死锁。
    expect(rescanSummary({ state: "unknown" })).toContain("仍读不到任务状态");
    expect(rescanSummary({ state: "checking" })).toBe("正在重新检查…");
  });
});
