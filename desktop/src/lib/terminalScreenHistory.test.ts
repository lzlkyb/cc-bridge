import { expect, it, vi } from "vitest";
import {
  ERASE_SAVED,
  MAX_SNAPS,
  ScreenHistory,
  createEraseCapture,
  forgetHistory,
  hasEraseSaved,
  historyCount,
  historyFor,
  peekHistory,
  sameScreen,
  screenDiff,
  shouldAppend,
  snapshotScreen,
  type ScreenSnap,
  type SnapTerminal,
} from "./terminalScreenHistory";
import type { Span } from "./terminalFrame";

/*
 * 这一层的价值全在「时机」和「折叠」上，两点都看不见、错了也不会报错：
 *
 * - 时机错了 ⇒ 历史里全是空白或落后一屏，用户翻上去看到的不是他刚看过的内容；
 * - 折叠错了 ⇒ 60 屏额度被同一段流式输出的中间态吃光，翻上去还是刚看过的话。
 *
 * 所以下面的用例大多在钉这两个判据，而不是在钉数据形状。
 */

/** 一屏：`rows` 行，第 `fill` 行往后不是空行，文本由 `tag` 区分。 */
function snap(rows: number, tag: string, cols = 10): ScreenSnap {
  const lines: Record<number, Span[]> = {};
  for (let y = 0; y < rows; y++) lines[y] = [[0, `${tag}${y}`, -1, -1, 0]];
  return { cols, rows, lines, defaultFg: "#fff", defaultBg: "#000" };
}

it("只认 CSI 3J：2J（清屏）不触发截流", () => {
  expect(hasEraseSaved(`\u001b[2J\u001b[3J\u001b[H`)).toBe(true);
  // 2J 只清可视区，历史还在缓冲区里，不该抢屏。
  expect(hasEraseSaved("\u001b[2J\u001b[H")).toBe(false);
  // 行内文本恰好含 "3J" 不算。
  expect(hasEraseSaved("see 3J here")).toBe(false);
});

/** 假终端：`getLine` 按 `viewportY + y` 取，模拟滚动过的缓冲区。 */
function fakeTerm(rows: number, cols: number, text: (index: number) => string): SnapTerminal {
  const buffer = Array.from({ length: rows + 20 }, (_, i) => ({
    getCell: (x: number) =>
      x === 0
        ? {
            getChars: () => text(i),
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
          }
        : undefined,
  }));
  return {
    cols,
    rows,
    buffer: { active: { viewportY: 5, getLine: (y) => buffer[y] } },
    options: {},
  };
}

it("快照取的是视口那一段（滚动过的缓冲区不能从第 0 行开始读）", () => {
  const term = fakeTerm(3, 10, (i) => `L${i}`);
  const screen = snapshotScreen(term);
  expect(screen).not.toBeNull();
  expect(screen!.rows).toBe(3);
  // viewportY = 5 ⇒ 第 0 行是缓冲区的第 5 行。
  expect(screen!.lines[0][0][1]).toBe("L5");
  expect(screen!.lines[2][0][1]).toBe("L7");
});

it("终端还没 fit 好（cols/rows 为 0）时不产快照", () => {
  expect(snapshotScreen({ ...fakeTerm(0, 0, () => "x"), cols: 0 })).toBeNull();
});

it("变化行数：小改不算翻页，大改才算", () => {
  const base = snap(30, "a");
  // 只动 2 行：流式输出在长，仍是同一屏。
  const tweaked = snap(30, "a");
  tweaked.lines[28] = [[0, "new", -1, -1, 0]];
  tweaked.lines[29] = [[0, "new", -1, -1, 0]];
  expect(screenDiff(base, tweaked)).toBe(2);
  expect(shouldAppend(base, tweaked)).toBe(false);
  // 动 10 行（> 30 × 0.25）：对话往上推了一屏。其余 20 行原样，模拟"上移"。
  const scrolled = snap(30, "a");
  for (let y = 0; y < 10; y++) scrolled.lines[y] = [[0, "pushed", -1, -1, 0]];
  expect(screenDiff(base, scrolled)).toBe(10);
  expect(shouldAppend(base, scrolled)).toBe(true);
});

it("尺寸变了就一定算新屏：整屏重排后旧行已经对不上号", () => {
  expect(shouldAppend(snap(30, "a"), snap(24, "a"))).toBe(true);
  expect(shouldAppend(snap(30, "a", 10), snap(30, "a", 12))).toBe(true);
});

it("小屏（行数少）时不会因为动两行就判成新屏", () => {
  // 8 行 × 0.25 = 2，但有下限 3：只动 2 行仍算同一屏。
  const base = snap(8, "a");
  const tweaked = snap(8, "a");
  tweaked.lines[6] = [[0, "x", -1, -1, 0]];
  tweaked.lines[7] = [[0, "y", -1, -1, 0]];
  expect(shouldAppend(base, tweaked)).toBe(false);
});

it("完全相同的一屏既不新增也不替换", () => {
  const history = new ScreenHistory();
  history.push(snap(30, "a"));
  expect(sameScreen(snap(30, "a"), snap(30, "a"))).toBe(true);
  expect(history.push(snap(30, "a"))).toBe(false);
  expect(history.size).toBe(1);
  // 但得让它上报过一次，否则第一屏永远到不了 Rust 侧。
  expect(history.drain()?.append.length).toBe(1);
  // 再来一次同样的屏：没有新内容，连请求都不该发。
  expect(history.push(snap(30, "a"))).toBe(false);
  expect(history.drain()).toBeNull();
});

it("同一屏在长：就地替换，额度不被中间态吃掉", () => {
  const history = new ScreenHistory();
  history.push(snap(30, "a"));
  history.drain();
  for (let i = 0; i < 10; i++) {
    const grown = snap(30, "a");
    grown.lines[29] = [[0, `grown${i}`, -1, -1, 0]];
    expect(history.push(grown)).toBe(false);
  }
  expect(history.size).toBe(1);
  // 队尾变了，得告诉 Rust 侧：只带 tail，不新增。
  const delta = history.drain();
  expect(delta?.append.length).toBe(0);
  expect(delta?.tail?.lines[29][0][1]).toBe("grown9");
});

it("替换之后又翻过去一屏：被替换的上一屏要一起补上", () => {
  const history = new ScreenHistory();
  history.push(snap(30, "a"));
  history.drain();
  const grown = snap(30, "a");
  grown.lines[29] = [[0, "grown", -1, -1, 0]];
  history.push(grown);
  // 还没上报就往下一屏了：Rust 侧手里那份还是旧的 `a`，必须补这次替换。
  const next = snap(30, "b");
  expect(history.push(next)).toBe(true);
  const delta = history.drain();
  expect(delta?.append.length).toBe(1);
  expect(delta?.append[0].lines[0][0][1]).toBe("b0");
  expect(delta?.tail?.lines[29][0][1]).toBe("grown");
});

it("超过上限时丢最旧的，编号由 Rust 侧维护（这边只管顺序）", () => {
  const history = new ScreenHistory();
  for (let i = 0; i < MAX_SNAPS + 5; i++) {
    history.push(snap(30, `s${i}`));
  }
  expect(history.size).toBe(MAX_SNAPS);
  expect(history.screens[0].lines[0][0][1]).toBe("s50");
});

it("注册表：按会话分开存，会话关掉就连内容一起丢", () => {
  const a = historyFor("s1");
  const b = historyFor("s2");
  expect(a).not.toBe(b);
  expect(peekHistory("s1")).toBe(a);
  expect(peekHistory("s3")).toBeUndefined();
  expect(historyCount()).toBe(2);
  forgetHistory("s1");
  expect(peekHistory("s1")).toBeUndefined();
  a.push(snap(30, "a"));
  expect(a.size).toBe(1);
  forgetHistory("s2");
  expect(historyCount()).toBe(0);
});

/*
 * 时序：`term.write` 只是排队，解析是异步的。含 3J 的批次若在「队里还有没落地的」
 * 时候立刻快照，读到的是上一批还没画上去的画面 —— 屏幕上最后几行永远缺席。
 */

it("不含 3J 的批次直接写，不快照", () => {
  const snapshot = vi.fn(() => snap(3, "a"));
  const write = vi.fn((_data: string, done: () => void) => done());
  const onSnap = vi.fn();
  const capture = createEraseCapture({ snapshot, write, onSnap });

  capture.feed("plain", () => {});
  expect(write).toHaveBeenCalledTimes(1);
  expect(snapshot).not.toHaveBeenCalled();
});

it("含 3J 且队列空：先抢屏、再让它擦（顺序就是全部意义）", () => {
  const order: string[] = [];
  const snapshot = vi.fn(() => {
    order.push("snapshot");
    return snap(3, "before");
  });
  const write = vi.fn((_data: string, done: () => void) => {
    order.push("write");
    done();
  });
  const onSnap = vi.fn((s: ScreenSnap) => order.push(`snap:${s.lines[0][0][1]}`));
  const capture = createEraseCapture({ snapshot, write, onSnap });

  capture.feed(`\u001b[2J\u001b[3J\u001b[Hredraw`, () => {});
  expect(order).toEqual(["snapshot", "snap:before0", "write"]);
});

it("含 3J 但队列非空：先挂住，等前面落地；放行时仍是抢屏在前", () => {
  const order: string[] = [];
  /** 手工控制解析完成时机，模拟「上一批还没画上去」。 */
  let pending: (() => void) | null = null;
  const write = vi.fn((data: string, done: () => void) => {
    order.push(`write:${data}`);
    if (data === "first") pending = done;
    else done();
  });
  const snapshot = vi.fn(() => {
    order.push("snapshot");
    return snap(3, "x");
  });
  const capture = createEraseCapture({ snapshot, write, onSnap: () => order.push("snap") });

  capture.feed("first", () => {});
  // 这一批含 3J，但 first 还没解析完：不能现在快照（那会读到 first 之前的画面）。
  capture.feed(`\u001b[3J后一批`, () => {});
  expect(snapshot).not.toHaveBeenCalled();
  expect(order).toEqual(["write:first"]);

  // first 落地 ⇒ 先抢屏，再把挂住的那批写进去。
  pending!();
  expect(order).toEqual([
    "write:first",
    "snapshot",
    "snap",
    "write:\u001b[3J后一批",
  ]);
});

it("两批同时被挂住时按先后放行，不会颠倒", () => {
  const written: string[] = [];
  const dones: Array<() => void> = [];
  const write = vi.fn((data: string, done: () => void) => {
    written.push(data);
    dones.push(done);
  });
  const capture = createEraseCapture({
    snapshot: () => snap(3, "s"),
    write,
    onSnap: () => {},
  });

  capture.feed("a", () => {});
  capture.feed(`\u001b[3Jb`, () => {});
  capture.feed(`\u001b[3Jc`, () => {});
  expect(written).toEqual(["a"]);

  dones[0]();
  // b 被放行后自己也算 inflight，c 得继续等 b 落地。
  expect(written).toEqual(["a", "\u001b[3Jb"]);
  dones[1]();
  expect(written).toEqual(["a", "\u001b[3Jb", "\u001b[3Jc"]);
});

it("500 毫秒内只抢一次屏：流式输出每秒能重绘十几次", () => {
  let clock = 1_000;
  const snapshot = vi.fn(() => snap(3, "a"));
  const capture = createEraseCapture({
    snapshot,
    write: (_data, done) => done(),
    onSnap: () => {},
    now: () => clock,
  });

  capture.feed(`\u001b[3J1`, () => {});
  clock += 100;
  capture.feed(`\u001b[3J2`, () => {});
  clock += 100;
  capture.feed(`\u001b[3J3`, () => {});
  expect(snapshot).toHaveBeenCalledTimes(1);
  clock += 500;
  capture.feed(`\u001b[3J4`, () => {});
  expect(snapshot).toHaveBeenCalledTimes(2);
});

it("卸载之后不再抢屏，也不再往里写", () => {
  const write = vi.fn((_data: string, done: () => void) => done());
  const capture = createEraseCapture({
    snapshot: () => snap(3, "a"),
    write,
    onSnap: () => {},
  });
  capture.dispose();
  capture.feed(`\u001b[3Jlate`, () => {});
  expect(write).not.toHaveBeenCalled();
});

/** 常量存在的意义是让别处能引用同一份口径；这里钉住它的字面值。 */
it("擦除序列的字面值不能被改写", () => {
  expect(ERASE_SAVED).toBe("\u001b[3J");
});

/*
 * `erased` 参数存在的唯一理由：上游（`terminalEraseStrip`）已经把 `3J` 从字节里剥掉，
 * 这里再从 `data` 里找就永远找不到。漏了它 ⇒ 手机「看历史」静默失效，且**不会报错**。
 */
it("🔴 上游剥掉 3J 后，靠 erased 参数仍能抢屏", () => {
  const order: string[] = [];
  const snapshot = vi.fn(() => {
    order.push("snapshot");
    return snap(3, "before");
  });
  const write = vi.fn((_data: string, done: () => void) => {
    order.push("write");
    done();
  });
  const capture = createEraseCapture({ snapshot, write, onSnap: () => order.push("snap") });

  // 数据里已经没有 3J，只有上游给的标记。
  capture.feed("redraw", () => {}, true);
  expect(order).toEqual(["snapshot", "snap", "write"]);
});

it("🔴 挂起后放行：erased 跟着批次走，不因 data 已剥而丢失", () => {
  /** 手工控制解析完成时机，模拟「上一批还没画上去」。 */
  let pending: (() => void) | null = null;
  const snapshot = vi.fn(() => snap(3, "x"));
  const write = vi.fn((data: string, done: () => void) => {
    if (data === "first") pending = done;
    else done();
  });
  const capture = createEraseCapture({ snapshot, write, onSnap: () => {} });

  capture.feed("first", () => {});
  capture.feed("second", () => {}, true);
  // 还没轮到它：这时快照会读到 first 之前的画面。
  expect(snapshot).not.toHaveBeenCalled();
  pending!();
  expect(snapshot).toHaveBeenCalledTimes(1);
});
