import { describe, it, expect, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { wheelOwner, shiftWheelLines, wheelPoint, markSynthWheel, isSynthWheel, attachSelectWheelGuard, acceptsRemoteWheel } from "./terminalScroll";
import { setSelectHold, isSelectHold } from "./terminalInputHold";

describe("wheelOwner（滚轮归属四态，设计稿屏6）", () => {
  it("normal × 无跟踪 = local（缺省态，不出徽章）", () => {
    expect(wheelOwner("normal", false)).toBe("local");
  });
  it("alternate × 跟踪开 = forward（现有 TUI 态）", () => {
    expect(wheelOwner("alternate", true)).toBe("forward");
  });
  it("normal × 跟踪开 = forwardMain（xterm 原生转发给 less 等）", () => {
    expect(wheelOwner("normal", true)).toBe("forwardMain");
  });
  it("alternate × 无跟踪 = 方向键模拟", () => {
    expect(wheelOwner("alternate", false)).toBe("arrows");
  });

  it("正常屏禁用历史缓冲也使用方向键模拟；未知信号不猜测", () => {
    expect(wheelOwner("normal", false, 0)).toBe("arrows");
    expect(wheelOwner("missing", false)).toBe("unknown");
    expect(wheelOwner("alternate", undefined)).toBe("unknown");
  });
});

describe("shiftWheelLines（Shift+滚轮 → 本地滚动行数）", () => {
  it("deltaMode=1（行）：1 格 = 1 行，与 SGR 转发同口径", () => {
    expect(shiftWheelLines(1, 1)).toBe(1);
    expect(shiftWheelLines(-1, 1)).toBe(-1);
    expect(shiftWheelLines(-5, 1)).toBe(-5);
  });
  it("deltaMode=0（像素）：约 3 行/格，34px 一行", () => {
    expect(shiftWheelLines(102, 0)).toBe(3);
    expect(shiftWheelLines(-120, 0)).toBe(-3);
  });
  it("像素不足一行时保底 ±1（否则慢滚没反应）", () => {
    expect(shiftWheelLines(20, 0)).toBe(1);
    expect(shiftWheelLines(-20, 0)).toBe(-1);
  });
  it("deltaY=0 不动", () => {
    expect(shiftWheelLines(0, 0)).toBe(0);
    expect(shiftWheelLines(0, 1)).toBe(0);
  });
});

describe("wheelPoint（合成 wheel 的命中坐标）", () => {
  const rect = { left: 100, top: 50, width: 800, height: 400 };

  it("指针在屏幕内：原样使用真实指针坐标", () => {
    expect(wheelPoint(rect, { x: 300, y: 200 })).toEqual({ x: 300, y: 200 });
  });

  it("🔴 不再钉在屏幕中心：有指针就用指针", () => {
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    expect(wheelPoint(rect, { x: 110, y: 60 })).not.toEqual(center);
  });

  it("指针落在屏幕外时夹回矩形内（1px 内缩，避免命中测试落空）", () => {
    expect(wheelPoint(rect, { x: 0, y: 0 })).toEqual({ x: 101, y: 51 });
    expect(wheelPoint(rect, { x: 9999, y: 9999 })).toEqual({ x: 899, y: 449 });
  });

  it("没有指针时回退屏幕中心", () => {
    expect(wheelPoint(rect, null)).toEqual({ x: 500, y: 250 });
  });

  it("没有屏幕矩形时退化为指针原值（无指针则 0,0）", () => {
    expect(wheelPoint(null, { x: 7, y: 9 })).toEqual({ x: 7, y: 9 });
    expect(wheelPoint(null, null)).toEqual({ x: 0, y: 0 });
  });

  it("矩形退化（宽高 ≤2px）时不夹紧，直接用中心", () => {
    const tiny = { left: 10, top: 10, width: 2, height: 2 };
    expect(wheelPoint(tiny, { x: 999, y: 999 })).toEqual({ x: 11, y: 11 });
  });
});

describe("合成 wheel 标记", () => {
  it("markSynthWheel 后 isSynthWheel 为真，未标记事件为假", () => {
    const plain = { deltaY: -1 } as unknown as WheelEvent;
    expect(isSynthWheel(plain)).toBe(false);
    markSynthWheel(plain);
    expect(isSynthWheel(plain)).toBe(true);
  });
});

/** 记录型 fake 容器：既要断言注册参数（capture/passive），也要手动触发监听。 */
function fakeContainer() {
  const listeners: { type: string; fn: (e: unknown) => void; opts?: AddEventListenerOptions }[] = [];
  return {
    listeners,
    addEventListener(type: string, fn: (e: unknown) => void, opts?: AddEventListenerOptions) {
      listeners.push({ type, fn, opts });
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    fireWheel(e: unknown) {
      for (const l of listeners.filter((x) => x.type === "wheel")) {
        l.fn(e);
        // 与真实 DOM 一致：`stopImmediatePropagation` 之后同节点的后续监听不再执行。
        // 字号缩放与自绘滚动条都挂在同一个 container 上，这条必须模拟出来。
        if ((e as { stoppedImmediately?: boolean }).stoppedImmediately) break;
      }
    },
  };
}

interface FakeWheel {
  deltaY: number;
  deltaMode: number;
  shiftKey: boolean;
  clientX: number;
  clientY: number;
  prevented: boolean;
  stopped: boolean;
  stoppedImmediately: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

function fakeWheel(over: Partial<FakeWheel> = {}): FakeWheel {
  return {
    deltaY: -1,
    deltaMode: 1,
    shiftKey: false,
    clientX: 0,
    clientY: 0,
    prevented: false,
    stopped: false,
    stoppedImmediately: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
    stopImmediatePropagation() {
      this.stopped = true;
      this.stoppedImmediately = true;
    },
    ...over,
  };
}

/** 重放排在 `setTimeout(0)`：等一个宏任务，相当于「整轮事件派发结束」。 */
const flushRestore = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("attachSelectWheelGuard（滚轮守卫）", () => {
  const setup = (extra?: Partial<Terminal>, selecting?: () => boolean) => {
    const container = fakeContainer();
    const scrollLines = vi.fn();
    const term = {
      hasSelection: () => false,
      options: {},
      cols: 80,
      scrollLines,
      ...extra,
    } as unknown as Terminal;
    const detach = attachSelectWheelGuard(container as unknown as HTMLElement, () => term, selecting);
    return { container, scrollLines, term, detach };
  };

  /** 有选区的 TUI（Claude Code 那一档：普通屏 + 鼠标追踪 ⇒ forwardMain）。 */
  const withSelection = (over: Record<string, unknown> = {}) => {
    const select = vi.fn();
    let live = true;
    const base = {
      hasSelection: () => live,
      getSelectionPosition: () => ({ start: { x: 0, y: 5 }, end: { x: 10, y: 7 } }),
      select,
      options: { scrollOnUserInput: true },
      modes: { mouseTrackingMode: "any" },
      buffer: { active: { type: "normal" } },
      ...over,
    } as unknown as Partial<Terminal>;
    return { ...setup(base), select, clear: () => { live = false; } };
  };

  it("🔴 非选择态：输入闸残留（收尾被异常路径漏掉）→ 顺手松开，不让终端一直哑着", () => {
    const { container, term } = setup({
      options: { disableStdin: false },
    } as unknown as Partial<Terminal>);
    setSelectHold(term, true);
    expect(isSelectHold(term)).toBe(true);
    container.fireWheel(fakeWheel());
    expect(isSelectHold(term)).toBe(false);
    expect((term.options as unknown as { disableStdin: boolean }).disableStdin).toBe(false);
  });

  it("非选择态且无残留 → 纯放行：不改任何状态、不吞事件", () => {
    const { container, term } = setup({
      options: { disableStdin: false },
    } as unknown as Partial<Terminal>);
    const e = fakeWheel();
    container.fireWheel(e);
    expect(isSelectHold(term)).toBe(false);
    expect(e.prevented).toBe(false);
    expect(e.stopped).toBe(false);
  });

  it("Shift+滚轮滚本地且必须 preventDefault（否则备用屏下会滚外层页面）", () => {
    const { container, scrollLines } = setup();
    const e = fakeWheel({ shiftKey: true, deltaY: -3, deltaMode: 1 });
    container.fireWheel(e);
    expect(scrollLines).toHaveBeenCalledWith(-3);
    expect(e.prevented).toBe(true);
    expect(e.stopped).toBe(true);
  });

  it("非选择态且 TUI 正常（本地追踪开着）→ 放行，零写入", () => {
    const write = vi.fn();
    const { container } = setup({
      write,
      modes: { mouseTrackingMode: "any" },
      buffer: { active: { type: "alternate" } },
    } as unknown as Partial<Terminal>);
    const e = fakeWheel();
    container.fireWheel(e);
    expect(write).not.toHaveBeenCalled();
    expect(e.prevented).toBe(false);
    expect(e.stopped).toBe(false);
  });

  it("挂在捕获阶段且非 passive（否则拦不住 xterm 的默认行为）", () => {
    const { container } = setup();
    const wheels = container.listeners.filter((l) => l.type === "wheel");
    expect(wheels).toHaveLength(1);
    expect(wheels[0].opts?.capture).toBe(true);
    expect(wheels[0].opts?.passive).toBe(false);
  });

  it("🔴 拖选进行中滚轮必须真的滚（不是吞掉什么都不做）：拦下事件 + 本地翻历史", () => {
    const { container, scrollLines } = setup({ buffer: { active: { type: "normal" } } } as unknown as Partial<Terminal>, () => true);
    const e = fakeWheel({ deltaY: -3, deltaMode: 1 });
    container.fireWheel(e);
    expect(scrollLines).toHaveBeenCalledWith(-3);
    expect(e.prevented).toBe(true);
    expect(e.stopped).toBe(true);
  });

  it("拖选进行中且备用屏（无历史）：只拦不滚，也不放给 xterm 转发", () => {
    const { container, scrollLines } = setup({ buffer: { active: { type: "alternate" } } } as unknown as Partial<Terminal>, () => true);
    const e = fakeWheel({ deltaY: -3, deltaMode: 1 });
    container.fireWheel(e);
    expect(scrollLines).not.toHaveBeenCalled();
    expect(e.prevented).toBe(true);
    expect(e.stopped).toBe(true);
  });

  it("🔴 有选区时滚轮照常送远端，但要临时关掉「弹回底部」并在事后还原", async () => {
    const { container, term } = withSelection();
    const e = fakeWheel();
    container.fireWheel(e);
    // 放行：不 preventDefault / 不 stopPropagation，远端才能收到这一格。
    expect(e.prevented).toBe(false);
    expect(e.stopped).toBe(false);
    // xterm 处理这一格时（同一轮事件派发内）必须看到 false，否则视口直接弹回底部。
    expect((term.options as unknown as { scrollOnUserInput: boolean }).scrollOnUserInput).toBe(false);
    await flushRestore();
    expect((term.options as unknown as { scrollOnUserInput: boolean }).scrollOnUserInput).toBe(true);
  });

  it("🔴 有选区时滚轮结束后按快照重放选区（高亮不能因滚轮消失）", async () => {
    const { container, select, clear } = withSelection();
    container.fireWheel(fakeWheel());
    clear(); // 模拟 xterm 在事件派发中把选区清掉（onUserInput → clearSelection）
    await flushRestore();
    // 绝对行线性展开：anchor=5*80+0，caret=7*80+10 ⇒ 长度 170，起点 (0,5)。
    expect(select).toHaveBeenCalledExactlyOnceWith(0, 5, 170);
  });

  it("🔴 真实（trusted）滚轮：重放必须晚于整轮派发，不能在微任务里提前跑", async () => {
    // Blink 对 trusted 输入会在每个 listener 之后做一次微任务检查点：
    // 我们（捕获）→ 微任务 → xterm（目标/冒泡）。旧实现用 queueMicrotask，重放在
    // 「xterm 清选区」之前就跑了：此刻 hasSelection() 仍为真 ⇒ 直接放弃，随后 xterm
    // 才把选区清掉——真实滚轮永远丢选区，而脚本派发的滚轮（测试里常见）却看不出问题。
    const { container, term, select, clear } = withSelection();
    const ourWheel = container.listeners.find((l) => l.type === "wheel");
    expect(ourWheel).toBeTruthy();
    ourWheel!.fn(fakeWheel());
    // 检查点：旧实现到这里已经重放并还原了 scrollOnUserInput，新实现必须还处于「按住」。
    await Promise.resolve();
    expect((term.options as unknown as { scrollOnUserInput: boolean }).scrollOnUserInput).toBe(false);
    expect(select).not.toHaveBeenCalled();
    // 检查点之后才轮到 xterm 的监听：它清掉选区。
    clear();
    await flushRestore();
    expect(select).toHaveBeenCalledExactlyOnceWith(0, 5, 170);
  });

  it("滚轮期间用户自己重新选了：以用户为准，不覆盖", async () => {
    const select = vi.fn();
    const { container } = setup({
      hasSelection: () => true,
      getSelectionPosition: () => ({ start: { x: 0, y: 5 }, end: { x: 10, y: 7 } }),
      select,
      options: { scrollOnUserInput: true },
      modes: { mouseTrackingMode: "any" },
      buffer: { active: { type: "normal" } },
    } as unknown as Partial<Terminal>);
    container.fireWheel(fakeWheel());
    await flushRestore();
    // 还原时仍有选区 ⇒ 用户已经自己选过一段，别拿旧快照覆盖。
    expect(select).not.toHaveBeenCalled();
  });

  it("缓冲切换后不重放（旧坐标指向别的行），但 scrollOnUserInput 必须还原", async () => {
    let bufferType = "normal";
    let live = true;
    const select = vi.fn();
    const { container, term } = setup({
      hasSelection: () => live,
      getSelectionPosition: () => ({ start: { x: 0, y: 5 }, end: { x: 10, y: 7 } }),
      select,
      options: { scrollOnUserInput: true },
      modes: { mouseTrackingMode: "any" },
      buffer: { active: { type: "normal" } },
    } as unknown as Partial<Terminal>);
    // 展开会求值 getter，所以切换必须用 defineProperty 挂在实例上。
    Object.defineProperty(term, "buffer", { configurable: true, get: () => ({ active: { type: bufferType } }) });
    container.fireWheel(fakeWheel());
    live = false;          // xterm 已清掉选区
    bufferType = "alternate"; // TUI 换屏
    await flushRestore();
    expect(select).not.toHaveBeenCalled();
    expect(term.options.scrollOnUserInput).toBe(true);
  });

  it("本地滚动档（无鼠标追踪）不做快照：xterm 自己滚视口且不清选区", async () => {
    const select = vi.fn();
    const { container, term } = setup({
      hasSelection: () => true,
      getSelectionPosition: () => ({ start: { x: 0, y: 5 }, end: { x: 10, y: 7 } }),
      select,
      options: { scrollOnUserInput: true },
      modes: { mouseTrackingMode: "none" },
      buffer: { active: { type: "normal" } },
    } as unknown as Partial<Terminal>);
    container.fireWheel(fakeWheel());
    expect((term.options as unknown as { scrollOnUserInput: boolean }).scrollOnUserInput).toBe(true);
    await flushRestore();
    expect(select).not.toHaveBeenCalled();
  });

  it("🔴 输入闸残留 → 守卫顺手开闸（收尾被异常路径漏掉时的第二道保险）", () => {
    const { container, term } = setup({
      options: { disableStdin: false },
    } as unknown as Partial<Terminal>);
    setSelectHold(term, true);
    container.fireWheel(fakeWheel());
    expect(isSelectHold(term)).toBe(false);
  });

  it("非选择态：完全放行（普通滚动不受影响）", () => {
    const { container, scrollLines } = setup();
    const e = fakeWheel();
    container.fireWheel(e);
    expect(e.prevented).toBe(false);
    expect(e.stopped).toBe(false);
    expect(scrollLines).not.toHaveBeenCalled();
  });

  it("Shift+滚轮：守卫内就地滚本地并吞掉（不再放行给 xterm —— 那条路不 preventDefault，会滚外层）", () => {
    const { container, scrollLines } = setup();
    const e = fakeWheel({ shiftKey: true, deltaY: -3, deltaMode: 1 });
    container.fireWheel(e);
    expect(scrollLines).toHaveBeenCalledWith(-3);
    expect(e.prevented).toBe(true);
    expect(e.stopped).toBe(true);
    // 必须 stopImmediate：字号缩放挂在同一个 container 上，stopPropagation 拦不住它，
    // 否则 Ctrl+Shift+滚轮会同时翻历史 + 缩放字号（2026-12-09 实测）。
    expect(e.stoppedImmediately).toBe(true);
  });

  it("🔴 合成的滚动条 wheel 不被自己吞掉（否则拖动滚动条失效）", () => {
    const { container } = setup();
    const e = fakeWheel();
    markSynthWheel(e as unknown as WheelEvent);
    container.fireWheel(e);
    expect(e.prevented).toBe(false);
    expect(e.stopped).toBe(false);
  });

  it("🔴 合成的滚动条 wheel 也要保住选区（拖滚动条往下看，上面的高亮不能消失）", async () => {
    const { container, term, select, clear } = withSelection();
    const e = fakeWheel();
    markSynthWheel(e as unknown as WheelEvent);
    container.fireWheel(e);
    // 两条都不能破：不能吞（xterm 还要靠这一格把 SGR 发给远端）、也不能不管（它会清选区）。
    expect(e.prevented).toBe(false);
    expect(e.stopped).toBe(false);
    expect((term.options as unknown as { scrollOnUserInput: boolean }).scrollOnUserInput).toBe(false);
    clear(); // 模拟 xterm 把选区清掉
    await flushRestore();
    expect(select).toHaveBeenCalledExactlyOnceWith(0, 5, 170);
  });

  it("卸载后监听移除", () => {
    const { container, detach } = setup();
    detach();
    expect(container.listeners.filter((l) => l.type === "wheel")).toHaveLength(0);
  });
});

describe("acceptsRemoteWheel（哪一档能把滚轮送到远端）", () => {
  it("备用屏 + 鼠标追踪（forward）能", () => {
    expect(acceptsRemoteWheel("forward")).toBe(true);
  });
  it("🔴 普通屏 + 鼠标追踪（forwardMain）也能——Claude Code 就在这一档", () => {
    expect(acceptsRemoteWheel("forwardMain")).toBe(true);
  });
  it("普通屏无跟踪（local）与方向键那一档（arrows）不能", () => {
    expect(acceptsRemoteWheel("local")).toBe(false);
    expect(acceptsRemoteWheel("arrows")).toBe(false);
    expect(acceptsRemoteWheel("unknown")).toBe(false);
  });
});
