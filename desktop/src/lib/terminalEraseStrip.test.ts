import { describe, expect, it } from "vitest";
import { createEraseStripper, ERASE_SAVED } from "./terminalEraseStrip";

/** 一次性喂完（单批场景）。 */
const once = (s: string) => createEraseStripper().push(s);

describe("createEraseStripper（剥掉 CSI 3J）", () => {
  it("不含 3J 时原样返回，erased 为 false", () => {
    expect(once("hello\r\nworld")).toEqual({ text: "hello\r\nworld", erased: false });
  });

  it("含 3J 时剥掉它，其余字节不动", () => {
    expect(once("before\x1b[3Jafter")).toEqual({ text: "beforeafter", erased: true });
  });

  it("一批里多个 3J 全部剥掉", () => {
    expect(once("\x1b[3J\x1b[3Jmid\x1b[3J")).toEqual({ text: "mid", erased: true });
  });

  it("整批只有 3J 时返回空串，但 erased 仍为 true", () => {
    expect(once(ERASE_SAVED)).toEqual({ text: "", erased: true });
  });

  it("🔴 不误伤 2J（清可视区必须放行）", () => {
    expect(once("\x1b[2J\x1b[H")).toEqual({ text: "\x1b[2J\x1b[H", erased: false });
  });

  it("🔴 不误伤 13J 这类其它参数", () => {
    expect(once("\x1b[13J")).toEqual({ text: "\x1b[13J", erased: false });
  });
});

describe("createEraseStripper（跨 chunk）", () => {
  it("🔴 切成 ESC[3 + J 时仍能剥掉，且 erased 在第二批复位", () => {
    const s = createEraseStripper();
    expect(s.push("before\x1b[3")).toEqual({ text: "before", erased: false });
    expect(s.push("Jafter")).toEqual({ text: "after", erased: true });
  });

  it("切成 ESC[ + 3J", () => {
    const s = createEraseStripper();
    expect(s.push("a\x1b[")).toEqual({ text: "a", erased: false });
    expect(s.push("3Jb")).toEqual({ text: "b", erased: true });
  });

  it("切成 ESC + [3J", () => {
    const s = createEraseStripper();
    expect(s.push("a\x1b")).toEqual({ text: "a", erased: false });
    expect(s.push("[3Jb")).toEqual({ text: "b", erased: true });
  });

  it("🔴 扣住的 ESC[3 后面不是 J：原样吐出，不当成擦除", () => {
    const s = createEraseStripper();
    expect(s.push("\x1b[3")).toEqual({ text: "", erased: false });
    // ESC[31m 是合法的 SGR（前景红），不能被吞掉，也不能被剥成别的
    expect(s.push("1m")).toEqual({ text: "\x1b[31m", erased: false });
  });

  it("扣住的是普通转义前缀时，下一批照常拼回", () => {
    const s = createEraseStripper();
    expect(s.push("abc\x1b[")).toEqual({ text: "abc", erased: false });
    expect(s.push("0m")).toEqual({ text: "\x1b[0m", erased: false });
  });

  it("3J 后面紧跟被切断的前缀，两件事互不干扰", () => {
    const s = createEraseStripper();
    expect(s.push("\x1b[3J\x1b[")).toEqual({ text: "", erased: true });
    expect(s.push("0m")).toEqual({ text: "\x1b[0m", erased: false });
  });
});

describe("createEraseStripper（前导 0 的等价写法）", () => {
  it("🔴 CSI 允许前导 0：ESC[03J 与 ESC[3J 等价，必须同样剥掉", () => {
    expect(once("a\x1b[03Jb")).toEqual({ text: "ab", erased: true });
    expect(once("a\x1b[003Jb")).toEqual({ text: "ab", erased: true });
  });

  it("切成 ESC[0 + 3J 时也能剥（前缀扣留必须覆盖带 0 的写法）", () => {
    const s = createEraseStripper();
    expect(s.push("a\x1b[0")).toEqual({ text: "a", erased: false });
    expect(s.push("3Jb")).toEqual({ text: "b", erased: true });
  });

  it("🔴 前导 0 也不能把 13J / 23J 这类误伤", () => {
    expect(once("\x1b[13J")).toEqual({ text: "\x1b[13J", erased: false });
    expect(once("\x1b[023J")).toEqual({ text: "\x1b[023J", erased: false });
  });
});

describe("createEraseStripper（flush 尾部）", () => {
  it("🔴 流结束时把扣住的尾部吐回来（否则这几个字节永远写不进 xterm）", () => {
    const s = createEraseStripper();
    expect(s.push("abc\x1b[3")).toEqual({ text: "abc", erased: false });
    expect(s.flush()).toBe("\x1b[3");
    // 已经交出去了，再 flush 不能重复吐
    expect(s.flush()).toBe("");
  });

  it("没有扣留时 flush 返回空串", () => {
    const s = createEraseStripper();
    s.push("hello");
    expect(s.flush()).toBe("");
  });
});
