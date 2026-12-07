import { afterEach, expect, it, vi } from "vitest";
vi.mock("./tauri", () => ({ invoke: vi.fn(), listen: vi.fn() }));
import { createEraseCapture, MAX_SNAPS, ScreenHistory, type ScreenSnap } from "./terminalScreenHistory";
import { setMobileHistorySessions } from "./mobileDemand";
import { createTerminalOutputPipe, type PipeTerminal } from "./terminalOutputPipe";
import { invoke } from "./tauri";

afterEach(() => setMobileHistorySessions(new Set()));

it("未订阅的终端输出直通，不访问屏幕 buffer；OSC 颜色应答仍正常", () => {
  const write = vi.fn((_s: string, done: () => void) => done());
  const term = { write, get buffer() { throw new Error("不应读取屏幕"); } } as unknown as PipeTerminal;
  vi.mocked(invoke).mockResolvedValue(undefined);
  const pipe = createTerminalOutputPipe("s1", term, () => ({ fg: "#ffffff", bg: "#000000" }));
  const done = vi.fn();
  pipe.feed("before\x1b[3Jafter", done);
  expect(write).toHaveBeenCalledWith("before\x1b[3Jafter", expect.any(Function));
  expect(done).toHaveBeenCalledTimes(1);
  pipe.feed("\x1b]11;?\x07", vi.fn());
  expect(invoke).toHaveBeenCalledWith("ssh_input", { sessionId: "s1", data: "\x1b]11;rgb:0000/0000/0000\x1b\\" });
  pipe.dispose();
});

it("等待 xterm 写入期间取消需求，不截屏且不重排已有输出", () => {
  let enabled = true;
  const snapshot = vi.fn();
  const writes: string[] = [], completions: Array<() => void> = [];
  const capture = createEraseCapture({ enabled: () => enabled, snapshot, onSnap: vi.fn(),
    write: (data, done) => { writes.push(data); completions.push(done); },
  });
  capture.feed("first", vi.fn());
  capture.feed("\x1b[3Jsecond", vi.fn());
  enabled = false;
  capture.feed("third", vi.fn());
  expect(writes).toEqual(["first"]);
  completions.shift()!();
  expect(writes).toEqual(["first", "\x1b[3Jsecond"]);
  completions.shift()!();
  expect(writes).toEqual(["first", "\x1b[3Jsecond", "third"]);
  expect(snapshot).not.toHaveBeenCalled();
});

it("慢消费者的未发送历史也受屏数上限约束", () => {
  const history = new ScreenHistory();
  for (let i = 0; i < MAX_SNAPS * 3; i++) {
    history.push({ cols: i + 1, rows: 1, lines: {}, defaultFg: "#fff", defaultBg: "#000" } as ScreenSnap);
  }
  expect(history.screens).toHaveLength(MAX_SNAPS);
  expect(history.drain()?.append).toHaveLength(MAX_SNAPS);
});
