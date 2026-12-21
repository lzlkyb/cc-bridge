import { describe, expect, it } from "vitest";
import { describeFrame, noteTick, type JankWindow } from "./uiPerfDiag";

describe("describeFrame", () => {
  it("归因到耗时最长的脚本：触发者、函数、文件名与位置", () => {
    const text = describeFrame({
      duration: 420,
      scripts: [
        { duration: 30, invoker: "TimerHandler:setTimeout", sourceURL: "tauri://localhost/assets/a.js" },
        {
          duration: 350,
          invoker: "DIV.onclick",
          sourceURL: "tauri://localhost/assets/index-abc.js?v=1",
          sourceFunctionName: "Kt",
          sourceCharPosition: 1234,
          forcedStyleAndLayoutDuration: 120.4,
        },
      ],
    });
    expect(text).toBe("DIV.onclick → Kt@index-abc.js:1234（脚本 350ms，其中强制布局 120ms）");
  });

  it("没有脚本时说明耗时在渲染本身", () => {
    expect(describeFrame({ duration: 300, scripts: [] })).toBe("没有脚本，耗时在样式、布局或绘制");
  });

  it("字段缺失时不报错", () => {
    expect(describeFrame({ duration: 300, scripts: [{ duration: 250 }] })).toBe("? → 匿名函数@?:?（脚本 250ms）");
  });
});

describe("noteTick", () => {
  it("短于阈值的延迟不算卡顿，也不上报", () => {
    const w: JankWindow = { count: 0, worst: 0, since: 0 };
    expect(noteTick(w, 150, 20_000)).toBeNull();
    expect(w.count).toBe(0);
  });

  it("卡顿先累计，到了上报间隔才汇总一次并清零", () => {
    const w: JankWindow = { count: 0, worst: 0, since: 0 };
    expect(noteTick(w, 300, 1_000)).toBeNull();
    expect(noteTick(w, 900, 2_000)).toBeNull();
    expect(noteTick(w, 0, 10_000)).toEqual({ count: 2, worst: 900, since: 0 });
    expect(w).toEqual({ count: 0, worst: 0, since: 10_000 });
    expect(noteTick(w, 0, 30_000)).toBeNull();
  });
});
