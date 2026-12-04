import type { Terminal } from "@xterm/xterm";

export interface TerminalHistoryRow {
  sessionId: string; path: string; cwd: string | null; title: string;
  fileMtimeMs: number; messageCount: number;
}
export interface TerminalHistoryList { rows: TerminalHistoryRow[]; failed: number; dirFound: boolean }
export interface TerminalHistoryTurn { id: string; prompt: string; reply: string; at: string | null; images: number }
export interface TerminalHistoryDocument {
  sessionId: string; path: string; cwd: string | null; turns: TerminalHistoryTurn[]; truncated: boolean;
}

export function matchingHistories(rows: TerminalHistoryRow[], cwd: string | null): TerminalHistoryRow[] {
  if (!cwd) return [];
  const clean = (s: string) => s.replace(/\\/g, "/").replace(/\/$/, "");
  return rows.filter(row => row.cwd && clean(row.cwd) === clean(cwd));
}

export function filterHistory(turns: TerminalHistoryTurn[], query: string, mine: boolean, newest: boolean) {
  const needle = query.trim().toLocaleLowerCase();
  const result = turns.filter(t => !needle || `${t.prompt}${mine ? "" : `\n${t.reply}`}`.toLocaleLowerCase().includes(needle));
  return newest ? result.reverse() : result;
}

export function historyMarkdown(turns: TerminalHistoryTurn[], title?: string): string {
  return [title ? `# ${title}\n` : "", ...turns.map(t =>
    `## 我${t.at ? ` · ${t.at}` : ""}\n\n${t.prompt || "（图片消息）"}${t.images ? `\n\n[${t.images} 张图片，转录不包含原图]` : ""}\n\n## Claude\n\n${t.reply || "（暂无文字回复）"}`)].filter(Boolean).join("\n\n---\n\n");
}

/** 只定位完整且唯一的文字；TUI 重绘和缓冲区裁剪无法保证映射，宁可明确未找到。 */
export function locateHistoryPrompt(term: Terminal, prompt: string): "found" | "missing" | "ambiguous" {
  const compact = (s: string) => s.replace(/\s/gu, "");
  const needle = compact(prompt);
  if (needle.length < 8) return "missing";
  const buffer = term.buffer.active;
  let text = "";
  const starts: { offset: number; line: number }[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    starts.push({ offset: text.length, line: i });
    text += compact(line.translateToString(true));
  }
  const offset = text.indexOf(needle);
  if (offset < 0) return "missing";
  if (text.indexOf(needle, offset + 1) >= 0) return "ambiguous";
  const start = starts.reverse().find(s => s.offset <= offset);
  if (!start) return "missing";
  term.scrollToLine(start.line);
  return "found";
}
