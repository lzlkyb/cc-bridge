import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { filterHistory, historyMarkdown, locateHistoryPrompt, matchingHistories, type TerminalHistoryTurn, type TerminalHistoryRow } from "./terminalHistory";

const turns: TerminalHistoryTurn[] = [
  { id: "a", prompt: "编译 NC 补丁", reply: "生成 patch.zip", at: "2026-12-04T10:00:00Z", images: 0 },
  { id: "b", prompt: "检查 SQL", reply: "这里包含 NC", at: null, images: 1 },
];

describe("只读终端对话记录", () => {
  it("按目录匹配而不偷偷挑最新会话", () => {
    const rows = [{ sessionId: "a", cwd: "/work/nc" }, { sessionId: "b", cwd: "/work/nc/" }, { sessionId: "c", cwd: "/work/other" }] as TerminalHistoryRow[];
    expect(matchingHistories(rows, "/work/nc").map(r => r.sessionId)).toEqual(["a", "b"]);
    expect(matchingHistories(rows, null)).toEqual([]);
  });
  it("只看我时搜索不包含回复，排序不改原数组", () => {
    expect(filterHistory(turns, "NC", true, false)).toEqual([turns[0]]);
    expect(filterHistory(turns, "NC", false, true)).toEqual([turns[1], turns[0]]);
    expect(turns[0].id).toBe("a");
  });
  it("导出完整轮次并明确图片不可用", () => {
    const md = historyMarkdown(turns, "开发服务器");
    expect(md).toContain("# 开发服务器");
    expect(md).toContain("生成 patch.zip");
    expect(md).toContain("转录不包含原图");
    expect(md).not.toContain("null");
  });
  it("可定位跨行的中文文字；重复或已裁剪内容不会跳转", () => {
    const scrollToLine = vi.fn();
    const make = (lines: string[]) => ({ scrollToLine, buffer: { active: { length: lines.length, getLine: (i: number) => ({ translateToString: () => lines[i] }) } } }) as unknown as Terminal;
    expect(locateHistoryPrompt(make(["Claude", "❯ 请编译这一个", "中文项目补丁", "完成"]), "请编译这一个中文项目补丁")).toBe("found");
    expect(scrollToLine).toHaveBeenCalledWith(1);
    scrollToLine.mockClear();
    expect(locateHistoryPrompt(make(["同样的长文字测试", "同样的长文字测试"]), "同样的长文字测试")).toBe("ambiguous");
    expect(locateHistoryPrompt(make(["已清屏"]), "请编译这一个中文项目补丁")).toBe("missing");
    expect(scrollToLine).not.toHaveBeenCalled();
  });
});
