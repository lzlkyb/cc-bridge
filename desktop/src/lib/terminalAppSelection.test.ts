import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: vi.fn(async () => {}) }));
const {
  APP_COPY_TTL_MS, AUTO_COPY_WINDOW_MS, forgetAppCopy, holdsAutoCopy, noteAppCopy, noteProgram, noteProgramRelease,
  noteTitle, ownsSelection, recentAppCopy,
} = await import("./terminalAppSelection");

const term = () => ({}) as Terminal;

describe("自带选择的程序", () => {
  it("只认 Claude Code；其他程序、未上报、状态清空都不算", () => {
    const t = term();
    expect(ownsSelection(t)).toBe(false);
    noteProgram(t, "claude-code");
    expect(ownsSelection(t)).toBe(true);
    noteProgram(t, "deploy");
    expect(ownsSelection(t)).toBe(false);
    noteProgram(t, "claude-code");
    noteProgram(t, null);
    expect(ownsSelection(t)).toBe(false);
  });

  it("没有状态钩子时靠标题认：开头是 Claude Code 的转圈字符才算", () => {
    const t = term();
    for (const title of ["✳ cc bridge桥工具测试", "✻ 正在干活", "✽ x", "  ✳ 前面有空格"]) {
      noteTitle(t, title);
      expect(ownsSelection(t)).toBe(true);
    }
    for (const title of ["bash", "user@host: ~", "vim a.txt", "标题里夹着 ✳ 不算", ""]) {
      noteTitle(t, title);
      expect(ownsSelection(t)).toBe(false);
    }
  });
});

describe("松手自动复制是否暂缓", () => {
  it("只在用户关了选中即复制、且在松手后的窗口内才暂缓", () => {
    const t = term();
    expect(holdsAutoCopy(t, 0)).toBe(false);
    noteProgramRelease(t, true, 1000);
    expect(holdsAutoCopy(t, 1000 + AUTO_COPY_WINDOW_MS)).toBe(true);
    expect(holdsAutoCopy(t, 1001 + AUTO_COPY_WINDOW_MS)).toBe(false); // 窗口外 = 用户用键盘主动复制
    noteProgramRelease(t, false, 2000);
    expect(holdsAutoCopy(t, 2000)).toBe(false);
  });
});

describe("程序复制记录", () => {
  it("有效期内可用，过期或作废后为 null；不同终端互不串", () => {
    const a = term(), b = term();
    noteAppCopy(a, "第一段", 1000);
    expect(recentAppCopy(a, 1000 + APP_COPY_TTL_MS)).toBe("第一段");
    expect(recentAppCopy(b, 1000)).toBeNull();
    expect(recentAppCopy(a, 1001 + APP_COPY_TTL_MS)).toBeNull();
    noteAppCopy(a, "第二段", 5000);
    forgetAppCopy(a);
    expect(recentAppCopy(a, 5000)).toBeNull();
  });
});
