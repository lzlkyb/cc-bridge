// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("./tauri", () => ({ invoke: mocks.invoke }));

import type { Terminal } from "@xterm/xterm";
import { registerTerminal } from "./terminalRegistry";
import { __resetWheelDiagForTests, noteWheelOutcome } from "./wheelDiag";
import {
  clearFrameSink,
  MAX_SYNC_SKIPS,
  reportFrames,
  retainSessions,
  sampleBurst,
  sampleSession,
} from "./terminalFrameSink";

/*
 * 「屏幕镜像」的采样出口。这些用例守的是「什么时候采、采了谁、报给谁」：
 *
 * - 基线只有一份，拍点采样与滚轮补采共用（各存一份会互相看不出变化）；
 * - 滚轮发出后必须**立刻**补采，不能等 500 毫秒的拍点——那是手机「滑了不动」的根因；
 * - 同步输出块里不许采（读到的是「已擦干净、还没画上」的中间态）。
 */

/** 一个只有 `lineSpans` 真正读到的字段的 cell。 */
const cell = (ch: string) => ({
  getChars: () => ch,
  getWidth: () => 1,
  isFgPalette: () => false,
  isFgRGB: () => false,
  isBgPalette: () => false,
  isBgRGB: () => false,
  getFgColor: () => 0,
  getBgColor: () => 0,
  isBold: () => 0,
  isDim: () => 0,
  isItalic: () => 0,
  isUnderline: () => 0,
  isInverse: () => 0,
});

/** 假终端：`lines` 是可变数组，改内容就等于远端重绘。 */
function fakeTerm(lines: string[], options: { sync?: boolean } = {}) {
  const term = {
    cols: 20,
    rows: lines.length,
    options: { theme: { background: "#000000", foreground: "#ffffff" } },
    modes: { synchronizedOutputMode: options.sync ?? false },
    buffer: {
      active: {
        viewportY: 0,
        cursorX: 0,
        cursorY: 0,
        getLine: (y: number) =>
          y >= 0 && y < lines.length
            ? { getCell: (x: number) => cell((lines[y] || "").charAt(x) || " ") }
            : undefined,
      },
    },
  };
  return { term: term as unknown as Terminal, lines, raw: term };
}

const cleanups: Array<() => void> = [];

it("滚轮补采遇到慢 IPC 只合并一个最新待采屏，不堆积旧增量", async () => {
  vi.useFakeTimers();
  const { term, lines } = fakeTerm(["initial"]);
  mount("s1", term);
  retainSessions(new Set(["s1"]));
  let release!: (value: boolean) => void;
  mocks.invoke.mockResolvedValue(true).mockImplementationOnce(() => new Promise<boolean>((r) => { release = r; }));
  sampleBurst("s1", "t1");
  await vi.advanceTimersByTimeAsync(100);
  for (let i = 0; i < 10; i++) {
    lines[0] = `round${i}`;
    sampleBurst("s1", "t1");
    await vi.advanceTimersByTimeAsync(400);
  }
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  release(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(mocks.invoke.mock.calls[1][1])).toContain("round9");
});
function mount(sessionId: string, term: Terminal) {
  cleanups.push(registerTerminal(sessionId, term));
}

afterEach(() => {
  for (const off of cleanups.splice(0)) off();
  clearFrameSink();
  vi.useRealTimers();
  mocks.invoke.mockReset();
});

describe("sampleSession（采一屏）", () => {
  it("点按前只读核验不消耗待上报增量，未完成同步重绘时拒绝核验", () => {
    const { term, lines, raw } = fakeTerm(["before"]);
    mount("s1", term);
    sampleSession("s1");
    lines[0] = "after";
    expect(sampleSession("s1", true)?.lines[0][0][1]).toBe("after");
    expect(sampleSession("s1")?.changed).toEqual([0]);
    expect(sampleSession("s1")).toBeNull();
    raw.modes.synchronizedOutputMode = true;
    for (let i = 0; i < MAX_SYNC_SKIPS + 2; i++) expect(sampleSession("s1", true)).toBeNull();
  });

  it("没有终端就什么都不报", () => {
    expect(sampleSession("missing")).toBeNull();
  });

  it("首帧是整屏；内容没变时返回 null（静止不该有流量）", () => {
    const { term } = fakeTerm(["$ claude", "> 正在读取文件"]);
    mount("s1", term);

    const first = sampleSession("s1");
    expect(first?.full).toBe(true);
    expect(first?.changed).toEqual([0, 1]);
    expect(sampleSession("s1")).toBeNull();
  });

  it("只带变化的行：改一行就只报那一行", () => {
    const { term, lines } = fakeTerm(["a", "b"]);
    mount("s1", term);
    sampleSession("s1");

    lines[1] = "c";
    const update = sampleSession("s1");
    expect(update?.full).toBe(false);
    expect(update?.changed).toEqual([1]);
    // 没变的行连内容都不带：手机只换那几行。
    expect(update?.lines[0]).toBeUndefined();
  });

  it("🔴 同步输出块里不采：前几次跳过，到上限后强制采一次", () => {
    const { term } = fakeTerm(["a"], { sync: true });
    mount("s1", term);

    for (let i = 0; i < MAX_SYNC_SKIPS; i++) expect(sampleSession("s1")).toBeNull();
    // 一直收不到结束标记时不能永远不更新：第 5 次降级采样。
    expect(sampleSession("s1")).not.toBeNull();
  });
});

describe("retainSessions（对账）", () => {
  it("不在集合里的会话基线被丢掉，下次重新整屏", () => {
    const { term } = fakeTerm(["a"]);
    mount("s1", term);
    sampleSession("s1");
    expect(sampleSession("s1")).toBeNull();

    retainSessions(new Set(["s2"]));
    expect(sampleSession("s1")).toBeNull(); // 未订阅不能读屏。
    retainSessions(new Set(["s1", "s2"]));
    // 重新订阅时基线已释放，必须发送完整首帧。
    expect(sampleSession("s1")?.full).toBe(true);
  });

  it("还在集合里的会话不受影响", () => {
    const { term } = fakeTerm(["a"]);
    mount("s1", term);
    sampleSession("s1");
    retainSessions(new Set(["s1"]));
    expect(sampleSession("s1")).toBeNull();
  });
});

describe("sampleBurst（滚轮后补采）", () => {
  /** 从 `mocks.invoke` 里挑出诊断上报，读它写下的窗口正文。 */
  const diagMessages = () =>
    mocks.invoke.mock.calls
      .filter((call) => call[0] === "report_ui_diag")
      .map((call) => String((call[1] as Record<string, unknown> | undefined)?.message ?? ""));

  it("🔴 80ms 就上报第一帧，不等 500ms 拍点；没有第二次变化就不再发", async () => {
    vi.useFakeTimers();
    mocks.invoke.mockResolvedValue(true);
    const { term } = fakeTerm(["a", "b"]);
    mount("s1", term);

    sampleBurst("s1", "tab-1");
    // 不是同步发：先让 PTY 把字节送出去、程序重绘完。
    expect(mocks.invoke).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(80);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke.mock.calls[0][0]).toBe("mobile_terminal_frames_report");
    const frames = mocks.invoke.mock.calls[0][1].frames as Array<{ id: string }>;
    // 手机按 `tabId` 指认会话，不是 SSH sessionId。
    expect(frames[0].id).toBe("tab-1");

    await vi.advanceTimersByTimeAsync(220);
    // 画面没再变：第二次补采不发空帧。
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("两段重绘时第二拍再报一次", async () => {
    vi.useFakeTimers();
    mocks.invoke.mockResolvedValue(true);
    const { term, lines } = fakeTerm(["a"]);
    mount("s1", term);

    sampleBurst("s1", "tab-1");
    await vi.advanceTimersByTimeAsync(80);
    lines[0] = "b";
    await vi.advanceTimersByTimeAsync(220);

    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });

  it("连续滚动时，新的补采把上一批顶掉（不会越积越多）", async () => {
    vi.useFakeTimers();
    mocks.invoke.mockResolvedValue(true);
    const { term } = fakeTerm(["a"]);
    mount("s1", term);

    sampleBurst("s1", "tab-1");
    sampleBurst("s1", "tab-1");
    sampleBurst("s1", "tab-1");
    await vi.advanceTimersByTimeAsync(80);
    // 只留下最后一组：三次调用只产生一次上报。
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("上报失败会让后一拍重采整屏，并且不抛给其他功能", async () => {
    vi.useFakeTimers();
    mocks.invoke.mockRejectedValue(new Error("no such command"));
    const { term } = fakeTerm(["a"]);
    mount("s1", term);

    sampleBurst("s1", "tab-1");
    // 第一拍失败后，300ms 补采必须重建整屏基线。
    await vi.advanceTimersByTimeAsync(320);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.invoke.mock.calls[1][1].frames[0].update.full).toBe(true);
  });

  it("🔴 两拍都没采到新内容 ⇒ 记「转发后无新帧」", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
    __resetWheelDiagForTests();
    mocks.invoke.mockResolvedValue(true);
    // 第一拍会建立基线（必然有 update），要的是「两拍都没有新东西」：
    // 先手工采一次，把基线坐实，再触发补采。
    const { term } = fakeTerm(["a"]);
    mount("s1", term);
    sampleSession("s1");
    mocks.invoke.mockClear();

    sampleBurst("s1", "tab-1");
    await vi.advanceTimersByTimeAsync(320);
    // 画面一格没动 ⇒ 上游会收到 `unchanged`，手机把手势位移弹回去。
    for (let i = 0; i < 20; i += 1) noteWheelOutcome("forwarded", 1);
    const line = diagMessages().find((m) => m.includes("转发后无新帧"));
    expect(line, "补采窗口内没有新帧时必须留下证据").toContain("转发后无新帧 1");
  });

  it("两拍里有一次采到新内容 ⇒ 不记「无新帧」", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
    __resetWheelDiagForTests();
    mocks.invoke.mockResolvedValue(true);
    const { term, lines } = fakeTerm(["a"]);
    mount("s1", term);
    sampleSession("s1");
    mocks.invoke.mockClear();

    sampleBurst("s1", "tab-1");
    lines[0] = "b";
    await vi.advanceTimersByTimeAsync(320);
    for (let i = 0; i < 20; i += 1) noteWheelOutcome("forwarded", 1);
    const line = diagMessages().find((m) => m.includes("转发后无新帧"));
    expect(line).toContain("转发后无新帧 0");
  });
});

describe("reportFrames", () => {
  it("把 Rust 的返回值原样交回（`false` = 没人收）", async () => {
    mocks.invoke.mockResolvedValue(false);
    await expect(reportFrames([])).resolves.toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith("mobile_terminal_frames_report", { frames: [] });
  });

  it("缓存要求重同步后，下次采样重新发送整屏", async () => {
    mocks.invoke.mockResolvedValue({ active: true, resync: ["tab-1"], historyResync: [] });
    const { term } = fakeTerm(["a"]);
    mount("s1", term);
    const first = sampleSession("s1");
    expect(first?.full).toBe(true);
    await reportFrames(
      [{ id: "tab-1", sshSessionId: "s1", update: first! }],
      [{ id: "tab-1", sshSessionId: "s1" }],
    );
    expect(sampleSession("s1")?.full).toBe(true);
  });
});
