// @vitest-environment node
import { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { afterEach, expect, it } from "vitest";
import { gridCells, observeTerminalMouse, terminalMouseSnapshot } from "./terminalTouch";
import { sampleFrame } from "./terminalFrame";

const cleanups: Array<() => void> = [];
function terminal() {
  const term = new Terminal({ allowProposedApi: true, cols: 24, rows: 6, scrollback: 100 });
  term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = "11";
  const off = observeTerminalMouse(term);
  cleanups.push(() => { off(); term.dispose(); });
  return { term, off };
}
const write = (term: Terminal, data: string) => new Promise<void>(resolve => term.write(data, resolve));
const sample = (term: Terminal, prev: Parameters<typeof sampleFrame>[1] = null) => sampleFrame({
  line: y => term.buffer.active.getLine(term.buffer.active.viewportY + y), cols: term.cols, rows: term.rows,
  theme: undefined, defaultFg: "#ffffff", defaultBg: "#000000",
  cursor: { x: term.buffer.active.cursorX, y: term.buffer.active.cursorY, visible: true }, mouse: terminalMouseSnapshot(term),
}, prev);
afterEach(() => { for (const off of cleanups.splice(0)) off(); });

it("observes combined DEC modes without consuming xterm's real parser", async () => {
  const { term } = terminal();
  expect(terminalMouseSnapshot(term).supported).toBe(false);
  await write(term, "\x1b[?1000;1006hhello");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: true, tracking: "vt200", encoding: "sgr", buffer: "normal" });
  expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("hello");
  const revision = terminalMouseSnapshot(term).revision;
  await write(term, "\x1b[?1000;1006h");
  expect(terminalMouseSnapshot(term).revision).toBe(revision);
  await write(term, "\x1b[?1003h");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: true, tracking: "any" });
  expect(terminalMouseSnapshot(term).revision).toBeGreaterThan(revision);
});

it("rejects X10, pixels, legacy encoding, resets and disposed identity", async () => {
  const { term, off } = terminal();
  await write(term, "\x1b[?9;1006h");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: false, tracking: "x10" });
  await write(term, "\x1b[?1002;1016h");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: false, encoding: "pixels" });
  await write(term, "\x1b[?1006h");
  expect(terminalMouseSnapshot(term).supported).toBe(true);
  await write(term, "\x1b[?1016l");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: false, encoding: "default" });
  await write(term, "\x1b[?1006h\x1bc");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: false, encoding: "default", tracking: "none" });
  await write(term, "\x1b[?1000;1006h\x1b[!p");
  expect(terminalMouseSnapshot(term).supported).toBe(false);
  await write(term, "\x1b[?1000;1006h");
  expect(terminalMouseSnapshot(term).supported).toBe(true);
  off();
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: false, encoding: "unknown" });
});

it("cannot click a scrolled viewport, but an unfinished synchronized redraw stays supported", async () => {
  const { term } = terminal();
  await write(term, "\x1b[?1000;1006h" + "line\r\n".repeat(12));
  expect(terminalMouseSnapshot(term).supported).toBe(true);
  term.scrollLines(-2);
  expect(terminalMouseSnapshot(term).supported).toBe(false);
  term.scrollToBottom();
  await write(term, "\x1b[?2026h");
  // 同步输出只是暂时没画完：协议仍然可用，等它结束再采样。
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: true, refreshing: true });
  await write(term, "\x1b[?2026l\x1b[?1049h");
  expect(terminalMouseSnapshot(term)).toMatchObject({ supported: true, refreshing: false, buffer: "alternate", viewport: 0 });
});

it("uses native cell widths for CJK, surrogate pairs and combining marks", async () => {
  const { term } = terminal();
  await write(term, "中😀e\u0301x");
  expect(gridCells(term.buffer.active.getLine(0), term.cols)).toEqual([[0, "中", 2], [2, "😀", 2], [4, "e\u0301", 1], [5, "x", 1]]);
  await write(term, "\x1b[2;1H\x1b[44m\x1b[2K");
  expect(gridCells(term.buffer.active.getLine(1), term.cols)).toHaveLength(term.cols);
});

it("publishes mode-only changes, neighbor proofs and cursor-only updates", async () => {
  const { term } = terminal();
  await write(term, "one\r\ntwo\r\nthree\r\nfour\r\nfive");
  const before = sample(term);
  await write(term, "\x1b[?1000;1006h");
  const first = sample(term, before.state);
  expect(first.update?.full).toBe(true);
  expect(first.update?.grid?.[0]?.[0]).toEqual([0, "o", 1]);
  expect(first.update?.rowTokens?.[1]).toMatch(/^[a-f0-9]{16}$/);
  const target = first.update!.rowTokens![1];
  await write(term, "\x1b[6;1Hspinner");
  const unrelated = sample(term, first.state);
  expect(unrelated.update?.rowTokens?.[1]).toBeUndefined();
  expect(unrelated.state.rowTokens?.[1]).toBe(target);
  await write(term, "\x1b[1;1HOne");
  const nearby = sample(term, unrelated.state);
  expect(nearby.update?.rowTokens?.[1]).not.toBe(target);
  expect(nearby.update?.changed).toContain(1);
  await write(term, "\x1b[2;8H");
  const cursor = sample(term, nearby.state);
  expect(cursor.update?.changed).toEqual([]);
  expect(cursor.state.rowTokens).toEqual(nearby.state.rowTokens);
  expect(sample(term, cursor.state).update).toBeNull();
});
