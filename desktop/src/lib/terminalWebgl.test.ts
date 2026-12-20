import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";

const created: FakeAddon[] = [];
let failNext = false;

class FakeAddon {
  calls: string[] = [];
  lose: () => void = () => {};
  _renderer = { _cursorBlinkStateManager: { clear: () => this.calls.push("clearBlink") } };
  constructor() {
    if (failNext) throw new Error("WebGL 不可用");
    created.push(this);
  }
  onContextLoss(fn: () => void) {
    this.lose = fn;
  }
  dispose() {
    this.calls.push("dispose");
  }
}

vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: FakeAddon }));

const { createTerminalWebgl } = await import("./terminalWebgl");

const term = { loadAddon: vi.fn() } as unknown as Terminal;

beforeEach(() => {
  created.length = 0;
  failNext = false;
});

describe("createTerminalWebgl", () => {
  it("摘下时先清光标闪烁定时器再销毁（addon-webgl 0.19.0 漏注册的那一个）", () => {
    const webgl = createTerminalWebgl(term);
    webgl.attach();
    webgl.detach();
    expect(created[0].calls).toEqual(["clearBlink", "dispose"]);
  });

  it("摘下后可以重新挂上，重复挂不会叠第二个", () => {
    const webgl = createTerminalWebgl(term);
    webgl.attach();
    webgl.attach();
    webgl.detach();
    webgl.attach();
    expect(created).toHaveLength(2);
  });

  it("上下文丢失后释放，并且不再重试", () => {
    const webgl = createTerminalWebgl(term);
    webgl.attach();
    created[0].lose();
    expect(created[0].calls).toEqual(["clearBlink", "dispose"]);
    webgl.attach();
    expect(created).toHaveLength(1);
  });

  it("WebGL 不可用时静默退回 DOM 渲染，之后也不再尝试", () => {
    failNext = true;
    const webgl = createTerminalWebgl(term);
    webgl.attach();
    failNext = false;
    webgl.attach();
    expect(created).toHaveLength(0);
    webgl.detach();
  });
});
