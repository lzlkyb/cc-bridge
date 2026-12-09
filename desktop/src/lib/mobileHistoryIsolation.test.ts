import { afterEach, expect, it, vi } from "vitest";
vi.mock("./tauri", () => ({ invoke: vi.fn(), listen: vi.fn() }));
import { createEraseCapture, MAX_SNAPS, peekHistory, ScreenHistory, type ScreenSnap } from "./terminalScreenHistory";
import { setMobileHistorySessions } from "./mobileDemand";
import { createTerminalOutputPipe, type PipeTerminal } from "./terminalOutputPipe";
import { invoke } from "./tauri";

afterEach(() => setMobileHistorySessions(new Set()));

it("未订阅的终端输出直通（3J 除外），不访问屏幕 buffer；OSC 颜色应答仍正常", () => {
  const write = vi.fn((_s: string, done: () => void) => done());
  const term = { write, get buffer() { throw new Error("不应读取屏幕"); } } as unknown as PipeTerminal;
  vi.mocked(invoke).mockResolvedValue(undefined);
  const pipe = createTerminalOutputPipe("s1", term, () => ({ fg: "#ffffff", bg: "#000000" }));
  const done = vi.fn();
  pipe.feed("before\x1b[3Jafter", done);
  // 3J 在这一层被剥掉（它只砍 scrollback、不改画面），其余字节原样直通。
  expect(write).toHaveBeenCalledWith("beforeafter", expect.any(Function));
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

/*
 * 这条钉的是「剥 3J」与「抢屏」的接缝：字节被剥掉之后，截流器不能再靠
 * `hasEraseSaved(data)` 判断——必须靠上游传下来的 `erased`。漏了 ⇒ 手机
 * 「看历史」静默变空，而且没有任何报错。
 */
it("🔴 订阅时 3J 仍能抢屏，但写进 xterm 的是剥掉后的字节", () => {
  setMobileHistorySessions(new Set(["s1"]));
  const write = vi.fn((_s: string, done: () => void) => done());
  const term = {
    write,
    cols: 10,
    rows: 2,
    options: { theme: {} },
    buffer: { active: { viewportY: 0, getLine: () => undefined } },
  } as unknown as PipeTerminal;
  const pipe = createTerminalOutputPipe("s1", term, () => ({ fg: "#ffffff", bg: "#000000" }));

  pipe.feed("before\x1b[3Jafter", vi.fn());

  expect(write).toHaveBeenCalledWith("beforeafter", expect.any(Function));
  // 抢屏确实发生了：判定走的是 erased，不是 data 里还留着 3J。
  expect(peekHistory("s1")?.size).toBe(1);
  pipe.dispose();
});
