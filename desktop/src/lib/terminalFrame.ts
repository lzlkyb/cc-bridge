/**
 * 手机端「屏幕镜像」帧：把 xterm 的一屏折成「行 → run-length spans」。
 *
 * 方案见 `docs/手机端共享服务账号环境最优形态-2026-12-06.md` §三（乙 屏幕镜像）。
 * 这里只有纯函数，不碰 DOM、不碰 IPC：`hooks/useMobileTerminalFrame.ts` 负责什么时候采样，
 * Rust 侧 `mobile/frame.rs` 只当透明缓存（不认识这里的内容结构），手机页负责画。
 *
 * 三条口径：
 *
 * - **颜色统一归成 hex 或 `-1`（默认）**。xterm 有 default / palette(256) / RGB 三种模式，
 *   直接发索引会让手机依赖一张「调色板表」；归成 hex 后手机只认颜色，不认索引，
 *   真彩也不需要手机自己降级。代价是每 span 多几字节，换来「不出现手机没这个色」的 bug。
 * - **行尾空白裁剪**。Claude Code 的每一行右边都是几十个空格，不裁的话体积翻三倍。
 *   但有背景色或有反色的行尾不能裁——那是选中行/输入框的整行底色，裁掉就露底。
 * - **宽字符**（CJK、emoji）只输出首格，`getWidth() === 0` 的续格跳过；文本本身是完整字符。
 */

import { gridCells, mouseRowToken, type GridCell, type MouseSnapshot } from "./terminalTouch";

/** span 里的属性位。 */
export const FLAG_BOLD = 1;
export const FLAG_DIM = 2;
export const FLAG_ITALIC = 4;
export const FLAG_UNDERLINE = 8;
export const FLAG_INVERSE = 16;

/**
 * 一个 run-length span：`[起始列, 文本, 前景, 背景, flags]`。
 * 颜色是 `number`（`-1` = 用主题默认）或 `string`（`#rrggbb`）。
 */
export type Span = [col: number, text: string, fg: number | string, bg: number | string, flags: number];

/** xterm `IBufferCell` 里这里用到的部分。写成结构化接口，单测不必真的造一个 Terminal。 */
export interface FrameCell {
  getChars(): string;
  getWidth(): number;
  isFgPalette(): boolean;
  isFgRGB(): boolean;
  isBgPalette(): boolean;
  isBgRGB(): boolean;
  getFgColor(): number;
  getBgColor(): number;
  isBold(): number;
  isDim(): number;
  isItalic(): number;
  isUnderline(): number;
  isInverse(): number;
}

/** xterm `IBufferLine` 里这里用到的部分。 */
export interface FrameLine {
  getCell(x: number): FrameCell | undefined;
}

/** xterm 默认 16 色（`theme` 里没给的键回落到这份）。 */
export const DEFAULT_PALETTE: readonly string[] = [
  "#000000",
  "#cd0000",
  "#00cd00",
  "#cdcd00",
  "#0000ee",
  "#cd00cd",
  "#00cdcd",
  "#e5e5e5",
  "#7f7f7f",
  "#ff0000",
  "#00ff00",
  "#ffff00",
  "#5c5cff",
  "#ff00ff",
  "#00ffff",
  "#ffffff",
];

/** 主题里这 16 个键按 ANSI 顺序取。Claude Code 用的是自定义主题，必须读它而不是内置表。 */
const PALETTE_KEYS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

export interface FrameTheme {
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
}

/** 主题 → 16 色。缺的键回落内置表，保证长度恒为 16。 */
export function paletteOf(theme: FrameTheme | undefined): string[] {
  return PALETTE_KEYS.map((key, i) => theme?.[key] ?? DEFAULT_PALETTE[i]);
}

/** 256 色表里 `16..255` 的 RGB（`0..15` 走主题调色板，不在这里）。 */
export function rgbOf256(index: number): [number, number, number] {
  if (index >= 232) {
    const v = 8 + 10 * (index - 232);
    return [v, v, v];
  }
  const cube = [0, 95, 135, 175, 215, 255];
  const n = index - 16;
  return [cube[Math.floor(n / 36)], cube[Math.floor(n / 6) % 6], cube[n % 6]];
}

/** `#rrggbb` → 三个分量；认不出来返回 `null`。 */
export function parseHex(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/** 把 `0xRRGGBB` 归到 16 色里最近的一个，返回 hex。 */
export function nearest16(rgb: number, palette: readonly string[]): string {
  const r = (rgb >> 16) & 255;
  const g = (rgb >> 8) & 255;
  const b = rgb & 255;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < 16; i++) {
    const c = parseHex(palette[i]);
    if (!c) continue;
    // 人眼对绿色最敏感，用 2/4/3 权重比等权更接近肉眼判断。
    const d = 2 * (r - c[0]) ** 2 + 4 * (g - c[1]) ** 2 + 3 * (b - c[2]) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return palette[best];
}

/** 把单元格的某个颜色归成 `-1` 或 `#rrggbb`。 */
function colorOf(
  isPalette: boolean,
  isRgb: boolean,
  value: number,
  palette: readonly string[]
): number | string {
  if (isRgb) return nearest16(value, palette);
  if (isPalette) {
    if (value < 16) return palette[value];
    // 8 位调色板：`16..255` 按标准公式展开，再归到 16 色——手机端只有 16 色，多发的索引它也不认。
    if (value < 256) {
      const [r, g, b] = rgbOf256(value);
      return nearest16((r << 16) | (g << 8) | b, palette);
    }
    return nearest16(value, palette);
  }
  return -1;
}

function flagsOf(cell: FrameCell): number {
  return (
    (cell.isBold() ? FLAG_BOLD : 0) |
    (cell.isDim() ? FLAG_DIM : 0) |
    (cell.isItalic() ? FLAG_ITALIC : 0) |
    (cell.isUnderline() ? FLAG_UNDERLINE : 0) |
    (cell.isInverse() ? FLAG_INVERSE : 0)
  );
}

/** 裁掉行尾「默认底色 + 无属性」的空格 span。 */
function trimTail(spans: Span[]): Span[] {
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    // 有背景色或反色：这一整行是有底色的（选中行、输入框），尾部空格属于画面。
    if (span[3] !== -1 || (span[4] & FLAG_INVERSE) !== 0) return spans;
    const trimmed = span[1].replace(/ +$/, "");
    if (trimmed.length === span[1].length) return spans;
    if (trimmed.length === 0) {
      spans.pop();
      continue;
    }
    spans[i] = [span[0], trimmed, span[2], span[3], span[4]];
    return spans;
  }
  return spans;
}

/**
 * 一行的 spans。相邻同色同属性的格并进一个 span；宽字符只出首格。
 * `cols` 是终端的列数（`term.cols`），越界的格直接停。
 */
export function lineSpans(line: FrameLine, cols: number, palette: readonly string[]): Span[] {
  const out: Span[] = [];
  let run: Span | null = null;
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (!cell) break;
    const width = cell.getWidth();
    // 宽字符的续格：字符已经算在前一格了，再输出会变成重复字。
    if (width === 0) continue;
    const text = cell.getChars() || " ";
    const fg = colorOf(cell.isFgPalette(), cell.isFgRGB(), cell.getFgColor(), palette);
    const bg = colorOf(cell.isBgPalette(), cell.isBgRGB(), cell.getBgColor(), palette);
    const flags = flagsOf(cell);
    if (run && run[2] === fg && run[3] === bg && run[4] === flags) {
      run[1] += text;
    } else {
      if (run) out.push(run);
      run = [x, text, fg, bg, flags];
    }
  }
  if (run) out.push(run);
  return trimTail(out);
}

/** 一行的指纹，用来判断这一行有没有变。比 `JSON.stringify` 快，且顺序稳定。 */
export function lineFingerprint(spans: readonly Span[]): string {
  if (spans.length === 0) return "";
  return spans.map((s) => `${s[0]}\u0001${s[1]}\u0001${s[2]}\u0001${s[3]}\u0001${s[4]}`).join("\u0000");
}

/** 一帧的增量：手机拿到后按 `changed` 覆盖对应行，`full` 时整屏替换。 */
export interface FrameUpdate {
  /** 单调递增。手机把它原样带回来当 `since`。 */
  seq: number;
  /** 整屏有效（首帧、尺寸变化、或手机落后太多时由 Rust 侧改写）。 */
  full: boolean;
  /** 终端列数 / 行数。手机要知道画几列、补几行空行。 */
  cols: number;
  rows: number;
  /** 变化的行号（`full` 时是全部行）。 */
  changed: number[];
  /** 行号 → spans。只含 `changed` 里的行。 */
  lines: Record<number, Span[]>;
  /** 主题默认色：手机用它解析 `-1`。 */
  defaultFg: string;
  defaultBg: string;
  cursor: { x: number; y: number; visible: boolean };
  mouse?: MouseSnapshot;
  grid?: Record<number, GridCell[]>;
  rowTokens?: Record<number, string>;
}

/** 采样需要的上一帧状态。跨调用保存，别每次重建。 */
export interface FrameState {
  seq: number;
  cols: number;
  rows: number;
  /** 上一帧每一行的指纹，长度 = rows。 */
  prints: string[];
  cursor: { x: number; y: number; visible: boolean };
  mouse?: MouseSnapshot;
  rowTokens?: Record<number, string>;
}

export interface SampleInput {
  /** 逐行取 `IBufferLine`；越界返回 `undefined`。 */
  line(y: number): FrameLine | undefined;
  cols: number;
  rows: number;
  theme: FrameTheme | undefined;
  defaultFg: string;
  defaultBg: string;
  cursor: { x: number; y: number; visible: boolean };
  mouse?: MouseSnapshot;
}

export interface SampleResult {
  /** 没有任何变化时为 `null`——静止时手机不该收到任何流量。 */
  update: FrameUpdate | null;
  /** 下一次采样的基线，无论有没有变化都要保存。 */
  state: FrameState;
}

/**
 * 采样一屏。`prev` 为 `null`（第一次）或尺寸变化时给整屏。
 *
 * 只比较指纹，不比较 spans 对象：xterm 每次 `getCell` 都返回新对象，
 * 拿引用比会永远「有变化」。
 */
export function sampleFrame(input: SampleInput, prev: FrameState | null): SampleResult {
  const palette = paletteOf(input.theme);
  const resized = !prev || prev.cols !== input.cols || prev.rows !== input.rows;
  const contextChanged = JSON.stringify(prev?.mouse) !== JSON.stringify(input.mouse);
  const full = resized || contextChanged;
  const seq = (prev?.seq ?? 0) + 1;
  const prints: string[] = [];
  const lines: Record<number, Span[]> = {}, allLines: Record<number, Span[]> = {};
  const grid: Record<number, GridCell[]> = {}, rowTokens: Record<number, string> = {};
  const changed: number[] = [];

  for (let y = 0; y < input.rows; y++) {
    const line = input.line(y);
    const spans = line ? lineSpans(line, input.cols, palette) : [];
    if (input.mouse?.supported) grid[y] = gridCells(line, input.cols);
    const print = lineFingerprint(spans) + (input.mouse?.supported ? JSON.stringify(grid[y]) : "");
    prints.push(print); allLines[y] = spans;
    if (full || prev?.prints[y] !== print) { changed.push(y); lines[y] = spans; }
  }
  if (input.mouse?.supported) {
    for (let y = 0; y < input.rows; y++) {
      rowTokens[y] = mouseRowToken(prints, y);
      if (prev?.rowTokens?.[y] !== rowTokens[y] && !changed.includes(y)) { changed.push(y); lines[y] = allLines[y]; }
    }
  }

  const cursorMoved =
    !prev ||
    prev.cursor.x !== input.cursor.x ||
    prev.cursor.y !== input.cursor.y ||
    prev.cursor.visible !== input.cursor.visible;

  const state: FrameState = {
    seq,
    cols: input.cols,
    rows: input.rows,
    prints,
    cursor: { ...input.cursor },
    ...(input.mouse ? { mouse: input.mouse, rowTokens } : {}),
  };

  // 画面没变、光标也没动：不发。光标也要比——停在输入框里等下一次输入时，
  // 屏幕上什么都没有，但「光标在哪」正是用户想看的。
  if (!full && changed.length === 0 && !cursorMoved) {
    return { update: null, state };
  }

  return {
    update: {
      seq,
      full,
      cols: input.cols,
      rows: input.rows,
      changed: full ? Array.from({ length: input.rows }, (_, i) => i) : changed,
      lines,
      defaultFg: input.defaultFg,
      defaultBg: input.defaultBg,
      cursor: { ...input.cursor },
      ...(input.mouse ? { mouse: input.mouse, grid: Object.fromEntries(changed.map(y => [y, grid[y] ?? []])), rowTokens: Object.fromEntries(changed.map(y => [y, rowTokens[y] ?? ""])) } : {}),
    },
    state,
  };
}

/** 一屏纯文本（降级用：手机端渲染不动 spans 时的兜底，也是单测的方便入口）。 */
export function frameToText(update: FrameUpdate, rows: number): string {
  const lines: string[] = [];
  for (let y = 0; y < rows; y++) {
    const spans = update.lines[y];
    lines.push(spans ? spans.map((s) => s[1]).join("") : "");
  }
  return lines.join("\n");
}
