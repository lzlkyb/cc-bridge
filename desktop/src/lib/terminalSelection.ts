import type { Terminal } from "@xterm/xterm";
import { toast } from "../components/ui/toast";
import { trimCopyText } from "./terminalPaste";
import { copyText } from "./utils";

export function selectedTerminalText(term: Terminal | null): string {
  const text = term?.getSelection() ?? "";
  return text.trim() ? text : "";
}

export type TerminalSelection = { text: string; raw: string };

type Range = NonNullable<ReturnType<Terminal["getSelectionPosition"]>>;
const rectangles = new WeakMap<Terminal, { buffer: string; range: Range }>();
const extensions = new WeakMap<Terminal, { buffer: string; anchor: number; end: number; range?: Range }>();

export function rememberSelectionShape(term: Terminal, column: boolean): void {
  extensions.delete(term);
  const range = column ? term.getSelectionPosition() : undefined;
  if (range) rectangles.set(term, { buffer: term.buffer.active.type, range });
  else rectangles.delete(term);
}

function rawRectangle(term: Terminal): string | undefined {
  const rectangle = rectangles.get(term);
  if (!rectangle || term.buffer.active.type !== rectangle.buffer) return;
  const range = term.getSelectionPosition();
  const { start, end } = rectangle.range;
  if (!range || range.start.x !== start.x || range.start.y !== start.y || range.end.x !== end.x || range.end.y !== end.y) return;
  const left = Math.min(start.x, end.x);
  const right = Math.max(start.x, end.x);
  const lines: string[] = [];
  for (let row = start.y; row <= end.y; row++) {
    const line = term.buffer.active.getLine(row);
    if (!line) return;
    lines.push(line.translateToString(false, left, right));
  }
  return lines.join("\n");
}

export function copyTerminalSelection(term: Terminal, options: { raw?: boolean; onSuccess?: () => void } = {}): void {
  copyCapturedTerminalSelection(captureTerminalSelection(term), options);
}

export function captureTerminalSelection(term: Terminal): TerminalSelection | null {
  const text = selectedTerminalText(term);
  return text ? { text, raw: rawRectangle(term) ?? text } : null;
}

export function copyCapturedTerminalSelection(selection: TerminalSelection | null, options: { raw?: boolean; onSuccess?: () => void } = {}): void {
  const text = selection && (options.raw ? selection.raw : trimCopyText(selection.text));
  if (!text) {
    toast("选区中没有可复制的文字", "info");
    return;
  }
  void copyText(text, () => {
    options.onSuccess?.();
    toast(`已复制 ${text.length} 字`, "success");
  }, () => toast("复制失败", "error"));
}

/** Extend from the same anchor until the native selection is replaced. */
export function extendTerminalSelection(term: Terminal, key: string): boolean {
  const cols = term.cols;
  const buffer = term.buffer.active;
  if (!cols || !buffer.length) return false;
  const range = term.getSelectionPosition();
  const offset = (p: Range["start"]) => p.y * cols + p.x;
  const cursorRow = buffer.baseY + buffer.cursorY;
  const cursor = cursorRow >= buffer.viewportY && cursorRow < buffer.viewportY + term.rows
    ? cursorRow * cols + buffer.cursorX : buffer.viewportY * cols;
  const previous = extensions.get(term);
  const continuing = previous?.buffer === buffer.type && (range && previous.range
    ? offset(range.start) === offset(previous.range.start) && offset(range.end) === offset(previous.range.end)
    : !range && !previous.range);
  const anchor = continuing ? previous.anchor : range ? offset(range.start) : cursor;
  const end = continuing ? previous.end : range ? offset(range.end) : cursor;
  let next: number;
  switch (key) {
    case "ArrowLeft": next = end - 1; break;
    case "ArrowRight": next = end + 1; break;
    case "ArrowUp": next = end - cols; break;
    case "ArrowDown": next = end + cols; break;
    case "Home": next = Math.floor(end / cols) * cols; break;
    case "End": next = Math.min(Math.floor(end / cols) + 1, buffer.length) * cols; break;
    default: return false;
  }
  const max = buffer.length * cols;
  next = Math.max(0, Math.min(max, next));
  // Do not stop in the trailing cell of an ideograph or emoji.
  if (buffer.getLine(Math.floor(next / cols))?.getCell(next % cols)?.getWidth() === 0) {
    next += next < end ? -1 : 1;
  }
  const first = Math.min(anchor, next);
  if (first === Math.max(anchor, next)) term.clearSelection();
  else term.select(first % cols, Math.floor(first / cols), Math.abs(next - anchor));
  const current = term.getSelectionPosition();
  if (current && rectangles.get(term)?.buffer === buffer.type) rectangles.set(term, { buffer: buffer.type, range: current });
  extensions.set(term, { buffer: buffer.type, anchor, end: next, range: current });
  const row = Math.min(buffer.length - 1, Math.floor(next / cols));
  if (row < buffer.viewportY) term.scrollLines(row - buffer.viewportY);
  else if (row >= buffer.viewportY + term.rows) term.scrollLines(row - buffer.viewportY - term.rows + 1);
  return true;
}
