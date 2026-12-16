import { expect, it } from "vitest";
import type { CcMessage, CcToolCall } from "../../lib/ccGuiTypes";
import { fileCounts, groupResults, outcome, patches } from "./turnReview";
import { turnResults } from "./TurnResults";

it("只汇总当前轮已完成的修改和命令，保留失败记录，排除读取和执行中项目", () => {
  const tool = (id: string, name: string, status: "ok" | "error" | "running"): CcMessage => ({ kind: "tool", id, at: "", tool: { id, name, status, input: {} } });
  const user = (id: string): CcMessage => ({ kind: "user", id, text: "test", at: "" });
  const messages = [user("old"), tool("old-write", "Write", "ok"), user("new"), tool("read", "Read", "ok"), tool("edit", "Edit", "ok"), user("steer"), tool("failed", "Bash", "error"), tool("running", "Bash", "running"), tool("cmd", "Bash", "ok")];
  expect(turnResults(messages, messages.length - 1, id => id === "old-write").map(m => m.id)).toEqual(["edit", "failed", "cmd"]);
  expect(turnResults(messages, 1, () => false).map(m => m.id)).toEqual(["old-write"]);
});

const edit: CcToolCall = { id: "first", name: "Edit", status: "ok", input: { file_path: "a.ts", old_string: "a", new_string: "b" } };

it("同路径按顺序累计片段，MultiEdit 不把分隔符算作改动", () => {
  const second = { ...edit, name: "MultiEdit", id: "second", input: { path: "a.ts", edits: [
    { old_string: "b", new_string: "c\nd" }, { old_string: "z", new_string: "" },
  ] } };
  const { files } = groupResults([edit, second]);
  expect(files).toEqual([{ path: "a.ts", tools: [edit, second] }]);
  expect(patches(second)).toHaveLength(2);
  expect(fileCounts(files[0])).toEqual({ added: 3, removed: 3, approximate: false });
});

it("写入仅有新内容时不虚构统计，过大的差异明确标记近似值", () => {
  const write = { ...edit, name: "Write", input: { path: "a.ts", content: "hello" } };
  expect(fileCounts(groupResults([edit, write]).files[0])).toBeNull();
  const large = { ...edit, input: { path: "a.ts", old_string: "a\n".repeat(1200), new_string: "b\n".repeat(1200) } };
  expect(fileCounts(groupResults([large]).files[0])?.approximate).toBe(true);
});

it("命令、失败、停止与路径未知的操作都不计入修改文件", () => {
  const tools: CcToolCall[] = [{ ...edit, name: "Bash" }, { ...edit, isError: true }, { ...edit, status: "error", isError: true, canceled: true }, { ...edit, input: {} }];
  expect(groupResults(tools)).toEqual({ files: [], others: tools });
  expect(tools.map(outcome)).toEqual(["执行结束", "执行失败", "已停止", "执行结束"]);
});
