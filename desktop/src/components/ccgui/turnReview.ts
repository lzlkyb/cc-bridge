import { readPath } from "../../lib/ccChangeset";
import { computeLineDiff } from "../../lib/ccDiff";
import type { CcToolCall } from "../../lib/ccGuiTypes";
import { toolKind } from "./summarize";

export type FileReview = { path: string; tools: CcToolCall[] };

export function outcome(tool: CcToolCall) {
  if (tool.canceled) return "已停止";
  return tool.status === "error" || tool.isError ? "执行失败" : "执行结束";
}

export function groupResults(tools: CcToolCall[]) {
  const files = new Map<string, FileReview>();
  const others: CcToolCall[] = [];
  for (const tool of tools) {
    const path = readPath(tool.input);
    if (!path || toolKind(tool.name) === "bash" || outcome(tool) !== "执行结束") {
      others.push(tool);
      continue;
    }
    const file = files.get(path) ?? { path, tools: [] };
    file.tools.push(tool);
    files.set(path, file);
  }
  return { files: [...files.values()], others };
}

// MultiEdit 分段展示，拼接分隔符会产生并不存在的可批注行。
export function patches(tool: CcToolCall) {
  const { input } = tool;
  const entries = Array.isArray(input.edits) ? input.edits : [input];
  return entries.map(entry => {
    if (typeof entry?.old_string !== "string" || typeof entry.new_string !== "string") return null;
    return { oldText: entry.old_string as string, newText: entry.new_string as string };
  });
}

// 流式回复会让历史轮次反复渲染。仅缓存统计，不在消息生命周期内保留整份行级 diff。
const counts = new WeakMap<CcToolCall, { added: number; removed: number; approximate: boolean }>();
export function fileCounts(file: FileReview) {
  let added = 0, removed = 0, approximate = false;
  for (const tool of file.tools) {
    let count = counts.get(tool);
    if (!count) {
      const parts = patches(tool);
      if (!parts.length) return null;
      count = { added: 0, removed: 0, approximate: false };
      for (const pair of parts) {
        // Write 通常只给写入内容，缺少旧版时无法断言新增行数。
        if (!pair) return null;
        const diff = computeLineDiff(pair.oldText, pair.newText);
        count.added += diff.added;
        count.removed += diff.removed;
        count.approximate ||= diff.truncated;
      }
      counts.set(tool, count);
    }
    added += count.added;
    removed += count.removed;
    approximate ||= count.approximate;
  }
  return { added, removed, approximate };
}
