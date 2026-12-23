// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { attachTerminalImeGuard } from "./terminalImeGuard";

/**
 * 跑**真 xterm**：守卫依赖它的私有字段与内部定时器顺序，用假终端测不出升级后失效。
 * 各用例是输入法可能给出的事件顺序，断言都是「发出去的内容恰好一份」。
 */

const cleanups: Array<() => void> = [];

beforeAll(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  const context = new Proxy({}, {
    get: (_t, name) =>
      name === "measureText" ? () => ({ width: 8 })
      : name === "getImageData" ? () => ({ data: new Uint8ClampedArray(4) })
      : () => ({ addColorStop() {} }),
    set: () => true,
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
});

afterEach(() => {
  for (const off of cleanups.splice(0)) off();
});

/** 等 xterm 的 0ms 检查跑完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function open(guarded = true) {
  const host = document.body.appendChild(document.createElement("div"));
  const term = new Terminal({ allowProposedApi: true });
  term.open(host);
  const off = guarded ? attachTerminalImeGuard(term) : () => {};
  cleanups.push(() => { off(); term.dispose(); host.remove(); });
  const textarea = term.textarea!;
  const sent: string[] = [];
  term.onData((data) => sent.push(data));
  const key = (type: "keydown" | "keyup", name: string, keyCode: number) =>
    textarea.dispatchEvent(new KeyboardEvent(type, { key: name, keyCode, bubbles: true, cancelable: true }));
  const insert = (data: string) => {
    textarea.value += data;
    textarea.dispatchEvent(new InputEvent("input", { data, inputType: "insertText", bubbles: true, composed: true, cancelable: true }));
  };
  const composition = (type: string, data: string) =>
    textarea.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
  /** 字母留在输入法自己的窗口里：只有 229，没有组词事件。 */
  const typeInImeWindow = async () => {
    for (let i = 0; i < 3; i += 1) {
      key("keydown", "Process", 229);
      await settle();
      key("keyup", "Process", 229);
    }
  };
  const compose = async (text: string) => {
    key("keydown", "Process", 229);
    composition("compositionstart", "");
    textarea.value = text;
    composition("compositionupdate", text);
    await settle();
  };
  return { sent, textarea, key, insert, composition, typeInImeWindow, compose, off };
}

describe("中文状态打英文后按 Shift", () => {
  it("不装守卫时文字确实会丢（xterm 自己修好后这条会红，届时可以删掉守卫）", async () => {
    const t = open(false);
    await t.typeInImeWindow();
    t.key("keydown", "Shift", 16);
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual([]);
  });

  it("Shift 按下后插入", async () => {
    const t = open();
    await t.typeInImeWindow();
    t.key("keydown", "Shift", 16);
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual(["abc"]);
  });

  it("最后一个字母还没松开就按了 Shift", async () => {
    const t = open();
    t.key("keydown", "Process", 229);
    await settle();
    t.key("keydown", "Shift", 16);
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual(["abc"]);
  });

  it("Shift 本身报 229、文字晚到", async () => {
    const t = open();
    await t.typeInImeWindow();
    t.key("keydown", "Shift", 229);
    await settle();
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual(["abc"]);
  });

  it("字母的按键事件全被输入法吞掉，上一个收到的键是回车", async () => {
    const t = open();
    t.key("keydown", "Enter", 13);
    t.key("keyup", "Enter", 13);
    t.key("keydown", "Shift", 16);
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual(["\r", "abc"]);
  });

  it("Shift 松开后才插入", async () => {
    const t = open();
    await t.typeInImeWindow();
    t.key("keydown", "Shift", 16);
    t.key("keyup", "Shift", 16);
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual(["abc"]);
  });

  it("组词直接以英文结束", async () => {
    const t = open();
    await t.compose("abc");
    t.key("keydown", "Shift", 16);
    t.composition("compositionend", "abc");
    await settle();
    expect(t.sent).toEqual(["abc"]);
  });

  it.each([["立刻", false], ["稍后", true]])("组词被取消，%s再插入", async (_name, late) => {
    const t = open();
    await t.compose("abc");
    t.key("keydown", "Shift", 16);
    t.textarea.value = "";
    t.composition("compositionend", "");
    if (late) await settle();
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual(["abc"]);
  });
});

describe("原本正常的输入不能重复上屏", () => {
  it("中文上屏", async () => {
    const t = open();
    await t.compose("你好");
    t.composition("compositionend", "你好");
    await settle();
    expect(t.sent).toEqual(["你好"]);
  });

  it("组词刚结束就来一条 insertText：仍由 xterm 发送", async () => {
    const t = open();
    await t.compose("你好");
    t.composition("compositionend", "你好");
    t.insert("，");
    await settle();
    expect(t.sent.join("")).toBe("你好，");
  });

  it("中文标点：229 后立刻插入", async () => {
    const t = open();
    t.key("keydown", "Process", 229);
    t.insert("，");
    await settle();
    expect(t.sent).toEqual(["，"]);
  });

  it("普通按键还按着时的 insertText 不放行", async () => {
    const t = open();
    t.key("keydown", "a", 65);
    t.insert("a");
    await settle();
    expect(t.sent).toEqual(["a"]);
  });

  it("卸下后恢复 xterm 原样", async () => {
    const t = open();
    t.off();
    t.key("keydown", "Shift", 16);
    t.insert("abc");
    await settle();
    expect(t.sent).toEqual([]);
  });
});
