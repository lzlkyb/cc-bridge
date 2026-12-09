/**
 * 手机「看历史」：在 Claude Code 把已保存的行擦掉之前，抢一屏存下来。
 *
 * 为什么必须在这一刻抢：Claude Code 是 inline 渲染 + 自发 `CSI 3J`（Erase Saved
 * Lines）。xterm 的 5000 行 scrollback 本来是好的，是它自己每次重绘都删掉已保存的行，
 * 所以「往上滚」滚过去全是空的（`docs/手机端共享服务账号环境最优形态-2026-12-06.md` §八）。
 * 滚轮转发治不了这个（`terminalScroll::scrollRemoteLines` 只能让程序自己滚，而缓冲里
 * **已经没有**那些行了），只能在我们经手的字节流里、写入之前截住。
 *
 * 三层结构：
 *
 * - `snapshotScreen` 把当前一屏折成整屏快照（复用 `sampleFrame`，`prev = null` 恒给整屏）；
 * - `shouldAppend` 决定这次快照是「同一屏的演进」还是「真的翻过去一屏」——
 *   判定错了历史会被同一段流式输出占满；
 * - `ScreenHistory` 是每个会话的环形缓冲，`drain` 交给 500ms 一跳的上报器，
 *   避免每次重绘都发一次 IPC（Claude Code 流式输出时每秒能重绘十几次）。
 *
 * 与 `lib/terminalHistory.ts` 的区别：那个是**转录**（读远端 `.jsonl`，有完整对话、
 * 能搜索定位），这个是**屏幕快照**（只有我们收到的像素级画面、不含工具调用细节）。
 * 前者在这台机器上读不到（claude 跑在 700 权限的另一个账号），后者不依赖远端权限。
 *
 * ⚠️ 快照内容是终端原文，可能含密钥和内部路径。所以只在内存、限条数、
 * 会话关闭即删，不落盘、不进日志。
 */

import { sampleFrame, type FrameLine, type FrameTheme, type Span } from "./terminalFrame";
import { ERASE_SAVED } from "./terminalEraseStrip";

/** `CSI 3 J` ——「擦掉已保存的行」。定义收口在 `terminalEraseStrip`，这里 re-export 供既有调用方。 */
export { ERASE_SAVED };

/** 两次快照的最小间隔。重绘频率远高于此，没必要每次重绘都存一屏。 */
export const SNAP_MIN_GAP_MS = 500;

/** 每个会话最多留几屏。60 屏 × 约 10 KB ≈ 0.6 MB/标签，够回翻一段对话。 */
export const MAX_SNAPS = 60;

/**
 * 变化行数超过「总行数 × 这个比例」才算翻过去一屏，否则视为同一屏在长。
 *
 * 0.25 的来历：30 行终端 ⇒ 8 行以上不同才新增。流式输出一屏里通常只动底部 1–3 行
 * （那是同一屏在长），而整屏重排（对话往上推）会动十几行以上。两个区间离得够远，
 * 不容易判错。
 */
export const DIFF_RATIO = 0.25;

/** 小屏时比例算出来只有 1–2 行，太容易误判成新屏，给一个下限。 */
const MIN_DIFF_LINES = 3;

/** 一屏快照：整屏内容，不含光标（历史屏不该有一个闪烁的假光标）。 */
export interface ScreenSnap {
  cols: number;
  rows: number;
  lines: Record<number, Span[]>;
  defaultFg: string;
  defaultBg: string;
}

/** `snapshotScreen` 需要的终端接口。写成结构化类型，单测不必造一个真的 Terminal。 */
export interface SnapTerminal {
  cols: number;
  rows: number;
  buffer: {
    active: {
      /** 视口起点在缓冲区里的绝对行号：滚动后不是 0。 */
      viewportY: number;
      getLine(y: number): FrameLine | undefined;
    };
  };
  options: {
    /** xterm 的 `ITheme`：`paletteOf` 只认那 16 个色键，另外两个是整屏默认色。 */
    theme?: FrameTheme & { foreground?: string; background?: string };
  };
}

/** 这一批字节里有没有「擦掉已保存的行」。 */
export function hasEraseSaved(data: string): boolean {
  return data.includes(ERASE_SAVED);
}

/** 把终端当前一屏折成快照。终端已经不可用（cols 为 0）时返回 `null`。 */
export function snapshotScreen(term: SnapTerminal): ScreenSnap | null {
  if (!term.cols || !term.rows) return null;
  const buffer = term.buffer.active;
  const theme = term.options.theme;
  const { update } = sampleFrame(
    {
      line: (y) => buffer.getLine(buffer.viewportY + y),
      cols: term.cols,
      rows: term.rows,
      theme,
      defaultFg: theme?.foreground ?? "#ffffff",
      defaultBg: theme?.background ?? "#000000",
      // 历史屏不画光标：读的是「那一刻的画面」，不是「那一刻的焦点」。
      cursor: { x: 0, y: 0, visible: false },
    },
    // `prev = null` ⇒ `full: true`、`changed` 是全部行 —— 正好是整屏。
    null
  );
  // `prev` 为 null 时 `resized` 恒真，`update` 一定有；这里只是兜底。
  if (!update) return null;
  return {
    cols: update.cols,
    rows: update.rows,
    lines: update.lines,
    defaultFg: update.defaultFg,
    defaultBg: update.defaultBg,
  };
}

/** 两屏有多少行的内容（含样式）不一样。尺寸不同就当整屏都变了。 */
export function screenDiff(a: ScreenSnap, b: ScreenSnap): number {
  if (a.cols !== b.cols || a.rows !== b.rows) return Math.max(a.rows, b.rows);
  let diff = 0;
  for (let y = 0; y < b.rows; y++) {
    if (lineKey(a.lines[y]) !== lineKey(b.lines[y])) diff += 1;
  }
  return diff;
}

/** 行内容的比较键。用 span 元组拼串而不是引用比较：两次采样拿到的是不同对象。 */
function lineKey(spans: Span[] | undefined): string {
  if (!spans || spans.length === 0) return "";
  return spans.map((s) => `${s[0]}\u0001${s[1]}\u0001${s[2]}\u0001${s[3]}\u0001${s[4]}`).join("\u0000");
}

/** 这一屏和上一屏一模一样（连样式都没变）：不必存，也不必替换。 */
export function sameScreen(a: ScreenSnap, b: ScreenSnap): boolean {
  return screenDiff(a, b) === 0;
}

/**
 * 这次快照该**新增一屏**，还是只是**把上一屏替换成更完整的版本**。
 *
 * 「替换」是关键：流式输出时一屏会连续变化十几次，若每次都新增，60 屏的额度
 * 只够装最近半分钟，用户往上翻看到的还是他刚看过的那段话。
 */
export function shouldAppend(prev: ScreenSnap | null, next: ScreenSnap): boolean {
  if (!prev) return true;
  if (prev.cols !== next.cols || prev.rows !== next.rows) return true;
  const threshold = Math.max(MIN_DIFF_LINES, Math.floor(next.rows * DIFF_RATIO));
  return screenDiff(prev, next) > threshold;
}

/** 上报给 Rust 的一份增量。`tail` 是「最后一屏被替换后的最新内容」。 */
export interface HistoryDelta {
  append: ScreenSnap[];
  tail: ScreenSnap | null;
}

/**
 * 一个会话的历史缓冲。
 *
 * 两个队列分开的理由：`items` 是完整历史（受 `MAX_SNAPS` 限制，会被挤出），
 * `pending` 是「还没上报的新屏」。只有新屏需要 append，而「最后一屏被替换」
 * 只需在下次上报时带一次最新内容——混在一个队列里会让 Rust 侧收到重复屏。
 */
export class ScreenHistory {
  private items: ScreenSnap[] = [];
  private pending: ScreenSnap[] = [];
  /** 队尾被替换过、还没上报。 */
  private tailDirty = false;
  /** 被替换后又新增了：这时队尾已经不是当初被替换的那一屏，得单独记住它。 */
  private tailOverride: ScreenSnap | null = null;

  /** 收一屏。返回 `true` 表示历史里多了一屏（调用方据此决定要不要记日志）。 */
  push(snap: ScreenSnap): boolean {
    const last = this.items[this.items.length - 1];
    if (!last) {
      this.items.push(snap);
      this.pending.push(snap);
      return true;
    }
    if (sameScreen(last, snap)) return false;
    if (!shouldAppend(last, snap)) {
      // 同一屏在长：就地换成更完整的版本。**不新增**，否则额度全被中间态吃掉。
      this.items[this.items.length - 1] = snap;
      if (!this.tailOverride) this.tailDirty = true;
      return false;
    }
    // 真的翻过去一屏。上一屏若是被替换过的版本，它还没到过 Rust 侧，得一起带上。
    if (this.tailDirty) {
      this.tailOverride = this.items[this.items.length - 1];
      this.tailDirty = false;
    }
    this.items.push(snap);
    this.pending.push(snap);
    while (this.items.length > MAX_SNAPS) this.items.shift();
    while (this.pending.length > MAX_SNAPS) this.pending.shift();
    return true;
  }

  /** 取走待上报的内容。没有新增也没有替换时返回 `null`（一个请求都不发）。 */
  drain(): HistoryDelta | null {
    if (this.pending.length === 0 && !this.tailDirty && !this.tailOverride) return null;
    const tail = this.tailOverride ?? (this.tailDirty ? this.items[this.items.length - 1] : null);
    const delta: HistoryDelta = { append: this.pending, tail: tail ?? null };
    this.pending = [];
    this.tailDirty = false;
    this.tailOverride = null;
    return delta;
  }

  /** 现在有几屏。诊断与单测用。 */
  get size(): number {
    return this.items.length;
  }

  /** 历史里的屏（最旧的在前）。单测用。 */
  get screens(): readonly ScreenSnap[] {
    return this.items;
  }
}

/**
 * 会话缓冲注册表：`sessionId → ScreenHistory`。
 *
 * WHY 模块级 Map：采集点在 `useSshTerminalSession`（只知道 sessionId），
 * 上报点在 `useMobileTerminalFrame`（知道 tabId 与 sessionId）。两边不是同一个组件，
 * 也没有共同的父级 state 能挂——这个仓库里的终端实例本身就是这么共享的
 * （`lib/terminalRegistry.ts`），保持一致。
 */
const HISTORIES = new Map<string, ScreenHistory>();

export function historyFor(sessionId: string): ScreenHistory {
  let history = HISTORIES.get(sessionId);
  if (!history) {
    history = new ScreenHistory();
    HISTORIES.set(sessionId, history);
  }
  return history;
}

/** 只查不建：上报器每 500 毫秒要把所有会话走一遍，不该顺手建一堆空历史。 */
export function peekHistory(sessionId: string): ScreenHistory | undefined {
  return HISTORIES.get(sessionId);
}

/** 会话真的关掉了（标签销毁 / 换 sessionId）：连同屏幕原文一起丢掉。 */
export function forgetHistory(sessionId: string): void {
  HISTORIES.delete(sessionId);
}

/** 当前登记了几个会话。单测用。 */
export function historyCount(): number {
  return HISTORIES.size;
}

export interface EraseCapture {
  /**
   * 所有终端输出都要过这里（替代直接 `term.write`）。
   *
   * @param erased 这批数据里有没有 `3J`。**上游若已把 `3J` 从 `data` 里剥掉**
   *   （`terminalEraseStrip`），必须用这个参数显式告知——否则这里再判
   *   `hasEraseSaved(data)` 永远为 false，手机历史就再也抢不到屏。
   *   不传时回落到 `hasEraseSaved(data)`（既有调用方与单测不受影响）。
   */
  feed(data: string, done: () => void, erased?: boolean): void;
  /** 组件卸载：丢掉挂在队列里的批次和未上报的快照。 */
  dispose(): void;
}

export interface EraseCaptureDeps {
  /** No phone subscription means no erase scanning or screen capture. */
  enabled?: () => boolean;
  /** 抓当前一屏。**必须在含 3J 的那批数据写进 xterm 之前**调用。 */
  snapshot(): ScreenSnap | null;
  /** 真正写进 xterm，`done` 在解析完成后调用（xterm 的 write 回调就是这个语义）。 */
  write(data: string, done: () => void): void;
  /** 收到一屏快照（由调用方送去 `ScreenHistory`）。 */
  onSnap(snap: ScreenSnap): void;
  now?: () => number;
}

/**
 * 「擦除前截流」的时序控制。
 *
 * 它要解决的是一个不容易看见的竞态：`term.write` 只是**排队**，真正的解析是异步的。
 * 若在队列里还有没落地的批次时立刻快照，读到的是「上一批还没画上去」的画面，
 * 屏幕上最后那几行就会永远缺席。所以含 3J 的批次遇到队列非空时先挂住，
 * 等前面解析完（`inflight === 0`）再快照、再写。
 */
export function createEraseCapture(deps: EraseCaptureDeps): EraseCapture {
  const now = deps.now ?? (() => Date.now());
  /** 已交给 xterm、还没解析完的批次数。 */
  let inflight = 0;
  let lastSnapAt = 0;
  let disposed = false;
  /**
   * 因为队列非空而被推迟的批次（FIFO，正常最多一两条）。
   * `erased` 必须跟着走：`data` 可能已被上游剥掉 3J，放行时再判就永远判不出来。
   */
  const deferred: Array<{ data: string; done: () => void; erased: boolean }> = [];

  const capture = () => {
    if (deps.enabled && !deps.enabled()) return;
    // 限频：Claude Code 流式输出时每秒能重绘十几次，每次都折一屏是纯浪费。
    const at = now();
    if (at - lastSnapAt < SNAP_MIN_GAP_MS) return;
    lastSnapAt = at;
    const snap = deps.snapshot();
    if (snap) deps.onSnap(snap);
  };

  const writeNow = (data: string, done: () => void) => {
    inflight += 1;
    deps.write(data, () => {
      inflight -= 1;
      done();
      flush();
    });
  };

  /** 队列空了就把挂住的批次放行。每一条放行前都重新判一次 3J。 */
  const flush = () => {
    while (!disposed && inflight === 0 && deferred.length > 0) {
      const next = deferred.shift() as { data: string; done: () => void; erased: boolean };
      if ((!deps.enabled || deps.enabled()) && next.erased) capture();
      writeNow(next.data, next.done);
    }
  };

  return {
    feed(data: string, done: () => void, erased?: boolean) {
      if (disposed) return;
      const hit = erased ?? hasEraseSaved(data);
      if ((!deps.enabled || deps.enabled()) && hit) {
        if (inflight > 0 || deferred.length > 0) {
          deferred.push({ data, done, erased: hit });
          return;
        }
        capture();
      } else if (deferred.length > 0) {
        // A pending erase batch must retain its place when demand disappears.
        deferred.push({ data, done, erased: hit });
        return;
      }
      writeNow(data, done);
    },
    dispose() {
      disposed = true;
      deferred.length = 0;
    },
  };
}
