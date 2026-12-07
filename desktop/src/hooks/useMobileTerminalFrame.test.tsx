// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("../lib/terminalRegistry", () => ({ getTerminal: vi.fn() }));

import { invoke } from "../lib/tauri";
import { getTerminal } from "../lib/terminalRegistry";
import { FRAME_SAMPLE_MS, useMobileTerminalFrame } from "./useMobileTerminalFrame";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { FrameUpdate } from "../lib/terminalFrame";
import { historyFor, peekHistory, type ScreenSnap } from "../lib/terminalScreenHistory";

/* 🔴 这一组守的是「同步输出块里不采样」那三行闸门。
   xterm 6 对 DEC 2026 是只延后画、不延后解析：`CSI ? 2026 h` 期间 buffer 照写，
   而 Claude Code 把「擦屏 + 重画」整段包在块里 —— 块内读 buffer 会拿到
   「已擦干净、还没画上」的中间态，采成帧就是手机上闪一下半屏空白。
   但跳过不能无限跳：程序崩在块里（永不发 `CSI ? 2026 l`）会让手机永远停在旧帧，
   所以有 MAX_SYNC_SKIPS 的强制采兜底。两条行为都要有测试，缺一条就会退化成另一种 bug。
   变异实跑：关闭模式判断时 2 条失败；取消强制采样上限时 1 条失败；删除计数复位时
   复位用例失败。恢复后 6 条通过，证明断言覆盖了三处行为，而非只测替身。 */

const invokeMock = vi.mocked(invoke);
const getTerminalMock = vi.mocked(getTerminal);

interface FakeTerm {
  cols: number;
  rows: number;
  options: { theme: undefined };
  modes: { synchronizedOutputMode: boolean };
  buffer: {
    active: {
      type: string;
      viewportY: number;
      cursorX: number;
      cursorY: number;
      getLine: () => undefined;
    };
  };
}

/** 一屏两行、内容恒为空 —— 只验「这一拍采不采」，不验渲染（那有 20 条断言在 terminalFrame.test）。 */
function makeTerm(): FakeTerm {
  return {
    cols: 10,
    rows: 2,
    options: { theme: undefined },
    modes: { synchronizedOutputMode: false },
    buffer: {
      active: { type: "normal", viewportY: 0, cursorX: 0, cursorY: 0, getLine: () => undefined },
    },
  };
}

const SESSION = { tabId: "t1", sessionId: "s1" } as unknown as SshSessionRef;

let root: Root;
let host: HTMLDivElement;
let term: FakeTerm;

function Probe({ targets = ["t1"], sessions = [SESSION] }: { targets?: string[]; sessions?: SshSessionRef[] }) {
  useMobileTerminalFrame(sessions, targets);
  return null;
}

/** 推进一拍（默认 500ms），把定时器回调和 `probe()` 的 Promise 都跑完。 */
async function tick(ms = FRAME_SAMPLE_MS) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

/** 真正带了帧内容的上报（`frames: []` 只是「手机入口开着吗」的探测，不算）。 */
function frameReports(): FrameUpdate[] {
  return invokeMock.mock.calls
    .filter(([cmd, args]) => cmd === "mobile_terminal_frames_report" && (args as { frames: unknown[] }).frames.length > 0)
    .flatMap(([, args]) => (args as { frames: Array<{ update: FrameUpdate }> }).frames.map((f) => f.update));
}

beforeEach(async () => {
  vi.useFakeTimers();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(true);
  getTerminalMock.mockReset();
  term = makeTerm();
  getTerminalMock.mockReturnValue(term as unknown as ReturnType<typeof getTerminal>);

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("第一拍只探「有没有人看」，不采样；第二拍才上首帧", async () => {
  await tick();
  expect(frameReports()).toHaveLength(0);

  await tick();
  const [first] = frameReports();
  expect(first?.full).toBe(true);
  expect(first?.rows).toBe(2);
});

it("同步输出块里不采样：内容变了也不上报", async () => {
  await tick(); // 探测
  await tick(); // 首帧
  expect(frameReports()).toHaveLength(1);

  term.modes.synchronizedOutputMode = true;
  // 块内确实有变化（光标动了），但这一拍采到的会是「已擦、未画」的中间态，不能发。
  term.buffer.active.cursorX = 7;
  await tick();

  expect(frameReports()).toHaveLength(1);
});

it("跳过不会无限持续：连续 4 拍后强制采一次，内容照样送出去", async () => {
  await tick();
  await tick();
  expect(frameReports()).toHaveLength(1);

  term.modes.synchronizedOutputMode = true;
  term.buffer.active.cursorX = 7;
  for (let i = 0; i < 4; i++) await tick();
  expect(frameReports()).toHaveLength(1); // 4 拍都在跳

  // 第 5 拍：越过 MAX_SYNC_SKIPS，宁可半屏也要让手机知道它还活着。
  await tick();
  expect(frameReports()).toHaveLength(2);
});

it("强制采一次之后计数复位，重新进块仍然先跳过", async () => {
  await tick();
  await tick();
  expect(frameReports()).toHaveLength(1);

  term.modes.synchronizedOutputMode = true;
  term.buffer.active.cursorX = 7;
  for (let i = 0; i < 4; i++) await tick();
  await tick(); // 强制采这一拍，同时把 skip 计数清零
  const afterForced = frameReports().length;
  expect(afterForced).toBe(2);

  // 还在块里。若计数没复位，这一拍会被判成「已超限」而立刻采，闸门就白设了。
  term.buffer.active.cursorX = 3;
  await tick();
  expect(frameReports()).toHaveLength(afterForced);
});

it("块一关掉就立刻恢复采样", async () => {
  await tick();
  await tick();

  term.modes.synchronizedOutputMode = true;
  await tick(); // 被跳过
  term.modes.synchronizedOutputMode = false;
  term.buffer.active.cursorX = 5;
  await tick();

  const reports = frameReports();
  const last = reports[reports.length - 1];
  expect(last?.cursor.x).toBe(5);
});

it("终端还没挂上时不崩，也不占着 skip 计数", async () => {
  getTerminalMock.mockReturnValue(null);
  await tick();
  await tick();
  expect(frameReports()).toHaveLength(0);

  getTerminalMock.mockReturnValue(term as unknown as ReturnType<typeof getTerminal>);
  await tick();
  expect(frameReports()).toHaveLength(1);
});

it("无人订阅时没有定时器、探测 IPC 和屏幕采样", async () => {
  await act(async () => root.render(<Probe targets={[]} />));
  expect(vi.getTimerCount()).toBe(0);
  await tick(60_000);
  expect(invokeMock).not.toHaveBeenCalled();
  expect(getTerminalMock).not.toHaveBeenCalled();
});

it("只读取被订阅的会话，取消后立即停采，重订阅发送完整首帧", async () => {
  const other = { ...SESSION, tabId: "t2", sessionId: "s2" };
  await act(async () => root.render(<Probe sessions={[SESSION, other]} />));
  await tick();
  await tick();
  expect(getTerminalMock.mock.calls.every(([id]) => id === "s1")).toBe(true);
  await act(async () => root.render(<Probe targets={[]} />));
  const count = invokeMock.mock.calls.length;
  await tick(60_000);
  expect(invokeMock).toHaveBeenCalledTimes(count);
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => root.render(<Probe />));
  await tick();
  await tick();
  const reports = frameReports();
  expect(reports[reports.length - 1]?.full).toBe(true);
});

it("慢 IPC 不累积每拍上报队列", async () => {
  invokeMock.mockImplementation(() => new Promise(() => {}));
  for (let i = 0; i < 20; i++) await tick();
  expect(invokeMock).toHaveBeenCalledTimes(1);
});

it("其他手机加入或离开，不清空仍在查看的会话历史", async () => {
  const snap = { cols: 1, rows: 1, lines: {}, defaultFg: "#fff", defaultBg: "#000" } as ScreenSnap;
  historyFor("s1").push(snap);
  const other = { ...SESSION, tabId: "t2", sessionId: "s2" };
  await act(async () => root.render(<Probe sessions={[SESSION, other]} targets={["t1", "t2"]} />));
  expect(peekHistory("s1")?.screens).toEqual([snap]);
  historyFor("s2").push(snap);
  await act(async () => root.render(<Probe sessions={[SESSION, other]} />));
  expect(peekHistory("s1")?.size).toBe(1);
  expect(peekHistory("s2")).toBeUndefined();
  await act(async () => root.render(<Probe targets={[]} />));
  expect(peekHistory("s1")).toBeUndefined();
});

it("历史全量恢复在途时的新屏，成功后仍会作为增量发送", async () => {
  const first = { cols: 1, rows: 1, lines: {}, defaultFg: "#fff", defaultBg: "#000" } as ScreenSnap;
  historyFor("s1").push(first);
  let release!: (v: boolean) => void;
  invokeMock.mockImplementation((command) => {
    if (command === "mobile_terminal_history_report") return new Promise<boolean>((r) => { release = r; });
    return Promise.resolve({ active: true, resync: [], historyResync: ["t1"] });
  });
  await tick();
  const second = { ...first, cols: 2 };
  historyFor("s1").push(second);
  await tick();
  const historyCalls = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "mobile_terminal_history_report");
  expect(historyCalls()).toHaveLength(1);
  await act(async () => release(true));
  await tick();
  expect(historyCalls()).toHaveLength(2);
  expect(historyCalls()[1][1]).toEqual({ screens: [expect.objectContaining({ append: [second], replace: false })] });
});

it("首次探测前的新历史不被丢弃，后端无需全量恢复时也正常发送", async () => {
  const screen = { cols: 1, rows: 1, lines: {}, defaultFg: "#fff", defaultBg: "#000" } as ScreenSnap;
  historyFor("s1").push(screen);
  invokeMock.mockResolvedValue({ active: true, resync: [], historyResync: [] });
  await tick();
  expect(invokeMock.mock.calls.some(([cmd]) => cmd === "mobile_terminal_history_report")).toBe(false);
  await tick();
  expect(invokeMock).toHaveBeenCalledWith("mobile_terminal_history_report", { screens: [expect.objectContaining({ append: [screen] })] });
});
