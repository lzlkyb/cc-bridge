// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { scrollRemoteLines, isSynthWheel } from "./terminalScroll";

/*
 * `scrollRemoteLines` 是本工程「合成 wheel」的唯一出口：桌面右下角那组按钮与手机端
 * （`useMobileWheel`）都走它。这里只造函数真正读到的字段——`element`、`buffer.type`、
 * `modes.mouseTrackingMode`、`options.scrollback`——拿到真实 Terminal 没有意义，
 * 判据全在归属上。
 *
 * 🔴 为什么要单独立一个 jsdom 文件：`Terminal` 的屏幕元素与 `WheelEvent` 都要真 DOM，
 * 而 `terminalScroll.test.ts` 跑在 node 环境（纯几何/归属函数，不需要 DOM）。
 */

function fakeTerm(bufferType: "normal" | "alternate", mouse: "any" | "none") {
  const element = document.createElement("div");
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  element.append(screen);
  const seen: WheelEvent[] = [];
  element.addEventListener("wheel", (event) => seen.push(event as WheelEvent));
  const term = {
    element,
    buffer: { active: { type: bufferType } },
    modes: { mouseTrackingMode: mouse },
    options: { scrollback: 1000 },
    focus: vi.fn(),
  } as unknown as Terminal;
  return { term, seen };
}

describe("scrollRemoteLines（合成 wheel 的出口）", () => {
  it("🔴 forwardMain（Claude Code）真的发出去了：格数按次发、方向带在事件上", () => {
    const { term, seen } = fakeTerm("normal", "any");
    expect(scrollRemoteLines(term, -1, 3)).toBe(true);
    expect(seen).toHaveLength(3);
    expect(seen[0].deltaY).toBe(-1);
    expect(seen[0].deltaMode).toBe(1);
    expect(seen[0].bubbles).toBe(true);
    expect(term.focus).toHaveBeenCalled();
  });

  it("备用屏 + 鼠标追踪（forward）同样成立", () => {
    const { term, seen } = fakeTerm("alternate", "any");
    expect(scrollRemoteLines(term, 1, 1)).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("每一格都打本模块的合成标记（选择态守卫据此放行）", () => {
    const { term, seen } = fakeTerm("normal", "any");
    scrollRemoteLines(term, 1, 2);
    expect(seen.every((event) => isSynthWheel(event))).toBe(true);
  });

  it("local（普通屏、没开鼠标追踪）不发，也不抢焦点", () => {
    const { term, seen } = fakeTerm("normal", "none");
    expect(scrollRemoteLines(term, -1, 2)).toBe(false);
    expect(seen).toHaveLength(0);
    expect(term.focus).not.toHaveBeenCalled();
  });

  it("steps 越界仍夹在 1..8（一次最多 8 格）", () => {
    const { term, seen } = fakeTerm("alternate", "any");
    scrollRemoteLines(term, 1, 99);
    expect(seen).toHaveLength(8);
  });
});
