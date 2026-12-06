import { describe, expect, it } from "vitest";
import {
  DEFAULT_PALETTE,
  FLAG_BOLD,
  FLAG_INVERSE,
  frameToText,
  lineFingerprint,
  lineSpans,
  nearest16,
  paletteOf,
  parseHex,
  rgbOf256,
  sampleFrame,
  type FrameCell,
  type FrameLine,
  type FrameState,
  type FrameTheme,
} from "./terminalFrame";

/** 造一个单元格。默认就是「普通空格」。 */
function cell(patch: Partial<Record<keyof FrameCell, unknown>> = {}): FrameCell {
  const flags = { bold: 0, dim: 0, italic: 0, underline: 0, inverse: 0 };
  const base: FrameCell = {
    getChars: () => " ",
    getWidth: () => 1,
    isFgPalette: () => false,
    isFgRGB: () => false,
    isBgPalette: () => false,
    isBgRGB: () => false,
    getFgColor: () => 0,
    getBgColor: () => 0,
    isBold: () => flags.bold,
    isDim: () => flags.dim,
    isItalic: () => flags.italic,
    isUnderline: () => flags.underline,
    isInverse: () => flags.inverse,
  };
  return { ...base, ...(patch as Partial<FrameCell>) };
}

/** 一个普通的可打印字符。 */
function glyph(ch: string, patch: Partial<Record<keyof FrameCell, unknown>> = {}): FrameCell {
  const c = cell(patch);
  return { ...c, getChars: () => ch, getWidth: () => (patch.getWidth as (() => number))?.() ?? 1 };
}

/** 一行：给定字符铺满，剩余补空格。 */
function line(text: string): FrameLine {
  const chars = [...text];
  return {
    getCell: (x) => (x < chars.length ? glyph(chars[x]) : cell()),
  };
}

/** 逐格造行：`chars[x]` 是第 x 格的字符（缺省空格），`patchFor(x)` 给这一格的属性。 */
function cellsOf(
  chars: readonly string[],
  patchFor?: (x: number) => Partial<Record<keyof FrameCell, unknown>> | undefined
): FrameLine {
  return {
    getCell: (x) => glyph(chars[x] ?? " ", patchFor?.(x)),
  };
}

/** 造一屏。`rows` 是行数，越界的行返回 `undefined`。 */
function screen(lines: FrameLine[]): (y: number) => FrameLine | undefined {
  return (y) => lines[y];
}

const THEME: FrameTheme = { black: "#101010", red: "#ff5555" };

function input(lines: FrameLine[], patch: Partial<{ cols: number; rows: number; cursor: { x: number; y: number; visible: boolean } }> = {}) {
  return {
    line: screen(lines),
    cols: patch.cols ?? 10,
    rows: patch.rows ?? lines.length,
    theme: THEME,
    defaultFg: "#c0caf5",
    defaultBg: "#1a1b26",
    cursor: patch.cursor ?? { x: 0, y: 0, visible: true },
  };
}

describe("颜色归一", () => {
  it("调色板索引取主题色，缺键回落内置表", () => {
    const palette = paletteOf(THEME);
    expect(palette).toHaveLength(16);
    expect(palette[0]).toBe("#101010");
    expect(palette[1]).toBe("#ff5555");
    // 没给的键用内置表，不能留空——留空会让手机画不出那个字。
    expect(palette[2]).toBe(DEFAULT_PALETTE[2]);
  });

  it("真彩降级到最近的 16 色，纯红就是 red", () => {
    expect(nearest16(0xff0000, DEFAULT_PALETTE)).toBe("#ff0000");
    expect(nearest16(0x000000, DEFAULT_PALETTE)).toBe("#000000");
  });

  it("256 色表按标准公式展开", () => {
    expect(rgbOf256(16)).toEqual([0, 0, 0]);
    expect(rgbOf256(231)).toEqual([255, 255, 255]);
    expect(rgbOf256(232)).toEqual([8, 8, 8]);
    expect(rgbOf256(255)).toEqual([238, 238, 238]);
    // 6x6x6 cube 里第 196 号是纯红 (255,0,0)。
    expect(rgbOf256(196)).toEqual([255, 0, 0]);
  });

  it("认不出的 hex 返回 null，不抛", () => {
    expect(parseHex("#gggggg")).toBeNull();
    expect(parseHex("#fff")).toBeNull();
    expect(parseHex("#00ff00")).toEqual([0, 255, 0]);
  });
});

describe("lineSpans", () => {
  const palette = DEFAULT_PALETTE;

  it("整行空白折成空数组（行尾裁剪）", () => {
    expect(lineSpans(line(""), 10, palette)).toEqual([]);
  });

  it("相邻同色同属性合并成一个 span", () => {
    expect(lineSpans(line("abc"), 10, palette)).toEqual([[0, "abc", -1, -1, 0]]);
  });

  it("属性一变就断开", () => {
    const spans = lineSpans(
      cellsOf(["a", "b", " ", "c"], (x) => (x < 2 ? { isBold: () => 1 } : undefined)),
      10,
      palette
    );
    // 「ab」一段加粗；之后是无属性的空格 + c，合成第二段。
    expect(spans).toEqual([
      [0, "ab", -1, -1, FLAG_BOLD],
      [2, " c", -1, -1, 0],
    ]);
  });

  it("宽字符只出首格，续格跳过", () => {
    // 「中」占两格：x=0 是字，x=1 是 width 0 的续格。
    const spans = lineSpans(
      {
        getCell: (x) => {
          if (x === 0) return glyph("中", { getWidth: () => 2 });
          if (x === 1) return glyph("", { getWidth: () => 0 });
          return cell();
        },
      },
      10,
      palette
    );
    expect(spans).toEqual([[0, "中", -1, -1, 0]]);
  });

  it("有背景色的行尾空格不裁（那是整行底色）", () => {
    const spans = lineSpans(
      cellsOf(["o", "k"], () => ({ isBgPalette: () => true, getBgColor: () => 4 })),
      6,
      palette
    );
    // 整行都是蓝底：尾部空格保留，否则手机只画 2 格，剩下露白。
    expect(spans).toHaveLength(1);
    expect(spans[0][1]).toBe("ok    ");
    expect(spans[0][3]).toBe(DEFAULT_PALETTE[4]);
  });

  it("反色的行尾空格不裁", () => {
    const spans = lineSpans(cellsOf(["h", "i"], () => ({ isInverse: () => 1 })), 6, palette);
    expect(spans).toHaveLength(1);
    expect(spans[0][4] & FLAG_INVERSE).toBe(FLAG_INVERSE);
    // 反色行整行有底色，尾部空格必须留着，否则手机只画 2 格。
    expect(spans[0][1]).toBe("hi    ");
  });

  it("真彩前景降到 16 色", () => {
    const spans = lineSpans(
      cellsOf(["x"], () => ({ isFgRGB: () => true, getFgColor: () => 0xff0000 })),
      4,
      palette
    );
    expect(spans[0][2]).toBe("#ff0000");
  });

  it("256 色索引降到 16 色", () => {
    const spans = lineSpans(
      cellsOf(["x"], () => ({ isFgPalette: () => true, getFgColor: () => 196 })),
      4,
      palette
    );
    // 196 是纯红 (255,0,0)，16 色里最接近的是亮红。
    expect(spans[0][2]).toBe("#ff0000");
  });
});

describe("sampleFrame", () => {
  it("第一帧是整屏", () => {
    const res = sampleFrame(input([line("a"), line("b")]), null);
    expect(res.update?.full).toBe(true);
    expect(res.update?.seq).toBe(1);
    expect(res.update?.changed).toEqual([0, 1]);
    // 尺寸要随帧走：手机靠它补空行，Rust 靠它判「尺寸变了 ⇒ 必须整屏」。
    expect(res.update?.cols).toBe(10);
    expect(res.update?.rows).toBe(2);
    expect(frameToText(res.update!, 2)).toBe("a\nb");
  });

  it("第二帧只带变化的行，且 full=false", () => {
    const first = sampleFrame(input([line("a"), line("b"), line("c")]), null);
    const second = sampleFrame(input([line("a"), line("B"), line("c")]), first.state);
    expect(second.update?.full).toBe(false);
    expect(second.update?.changed).toEqual([1]);
    expect(Object.keys(second.update!.lines)).toEqual(["1"]);
    expect(second.update?.seq).toBe(2);
  });

  it("完全静止时 update 为 null（零流量）", () => {
    const first = sampleFrame(input([line("a")]), null);
    const again = sampleFrame(input([line("a")]), first.state);
    expect(again.update).toBeNull();
    // seq 仍然递增：手机端靠它判断「有没有新东西」不成立，但它不该被重置。
    expect(again.state.seq).toBe(first.state.seq + 1);
  });

  it("只有光标移动也算有变化（在输入框里打字前的等待）", () => {
    const first = sampleFrame(input([line("a")], { cursor: { x: 0, y: 0, visible: true } }), null);
    const moved = sampleFrame(input([line("a")], { cursor: { x: 3, y: 0, visible: true } }), first.state);
    expect(moved.update).not.toBeNull();
    expect(moved.update?.changed).toEqual([]);
    expect(moved.update?.cursor.x).toBe(3);
  });

  it("尺寸变化强制整屏", () => {
    const first = sampleFrame(input([line("a")], { cols: 10, rows: 1 }), null);
    const resized = sampleFrame(input([line("a")], { cols: 20, rows: 1 }), first.state);
    expect(resized.update?.full).toBe(true);
    expect(resized.update?.changed).toEqual([0]);
  });

  it("行数变少时不会留着上一帧的行", () => {
    const first = sampleFrame(input([line("a"), line("b")], { cols: 10, rows: 2 }), null);
    const shrunk = sampleFrame(input([line("a")], { cols: 10, rows: 1 }), first.state);
    expect(shrunk.state.prints).toHaveLength(1);
    expect(shrunk.update?.changed).toEqual([0]);
  });

  it("指纹相同的两行共用同一份内容", () => {
    const res = sampleFrame(input([line("same"), line("same")]), null);
    const [a, b] = res.state.prints;
    expect(lineFingerprint(res.update!.lines[0])).toBe(a);
    expect(a).toBe(b);
  });
});

describe("FrameState", () => {
  it("拿上一帧的 prints 直接比，不依赖对象引用", () => {
    const prev: FrameState = {
      seq: 5,
      cols: 10,
      rows: 1,
      prints: ["0\u0001a\u0001-1\u0001-1\u00010"],
      cursor: { x: 0, y: 0, visible: true },
    };
    const res = sampleFrame(input([line("a")]), prev);
    expect(res.update).toBeNull();
    expect(res.state.seq).toBe(6);
  });
});
