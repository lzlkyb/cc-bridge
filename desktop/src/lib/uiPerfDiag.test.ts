import { describe, expect, it } from "vitest";
import { noteTick, type JankWindow } from "./uiPerfDiag";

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
