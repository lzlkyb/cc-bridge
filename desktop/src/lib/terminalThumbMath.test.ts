import { describe, expect, it } from "vitest";
import {
  TUI_EDGE_REARM_LINES,
  TUI_EDGE_SEQ,
  TUI_MAX_WHEEL_PER_FRAME,
  TUI_THUMB_MIN_PX,
  TUI_VIRTUAL_TOTAL,
  clampPos,
  createScrollCursor,
  dragDeltaLines,
  planDrag,
  thumbMetrics,
  wheelCounts,
} from "./terminalThumbMath";

const TOTAL = TUI_VIRTUAL_TOTAL;

describe("thumbMetrics（thumb 几何）", () => {
  it("在底部时 thumb 贴轨道底部，在顶部时贴顶部", () => {
    const track = 400;
    const bottom = thumbMetrics(TOTAL, TOTAL, 40, track);
    expect(bottom.topPx).toBeCloseTo(track - bottom.heightPx, 5);
    expect(thumbMetrics(0, TOTAL, 40, track).topPx).toBe(0);
  });

  it("高度 ∝ 视口占比，但不低于最小值（内容极长时不能被压成一条线）", () => {
    expect(thumbMetrics(TOTAL, TOTAL, 40, 400).heightPx).toBeCloseTo((400 * 40) / TOTAL, 5);
    expect(thumbMetrics(TOTAL, TOTAL, 1, 400).heightPx).toBe(TUI_THUMB_MIN_PX);
    expect(thumbMetrics(TOTAL, TOTAL, 1, 10).heightPx).toBe(10); // 轨道比最小高度还矮
  });

  it("位置越界时夹紧，不会把 thumb 推出轨道", () => {
    expect(thumbMetrics(-50, TOTAL, 40, 400).topPx).toBe(0);
    expect(thumbMetrics(TOTAL + 999, TOTAL, 40, 400).topPx).toBeCloseTo(400 - thumbMetrics(TOTAL, TOTAL, 40, 400).heightPx, 5);
  });
});

describe("planDrag（拖动换算）", () => {
  it("向上拖 → 位置减小（更早），向下拖 → 位置增大（更新）", () => {
    expect(planDrag(100, 20, TOTAL).target).toBe(80);
    expect(planDrag(100, -20, TOTAL).target).toBe(120);
  });

  it("🔴 目标必须量化为整数行：浮点会让「记录的位置」和「实际发送的行」越拖越偏", () => {
    expect(planDrag(100, 10.4, TOTAL).target).toBe(90);
    expect(planDrag(100, 10.6, TOTAL).target).toBe(89);
  });

  it("撞到顶/底：夹紧目标并报告溢出，供接线层决定要不要发 Ctrl+Home/End", () => {
    expect(planDrag(5, 20, TOTAL)).toMatchObject({ target: 0, overflowUp: 15, overflowDown: 0 });
    expect(planDrag(TOTAL - 5, -20, TOTAL)).toMatchObject({ target: TOTAL, overflowUp: 0, overflowDown: 15 });
    expect(planDrag(100, 10, TOTAL).overflowUp).toBe(0);
  });
});

describe("dragDeltaLines（指针位移 → 虚拟行）", () => {
  it("🔴 必须按轨道可走行程等比映射：拖满行程正好走完整个虚拟范围", () => {
    const travel = 368;
    expect(dragDeltaLines(travel, travel, TOTAL)).toBe(TOTAL);
    expect(dragDeltaLines(-travel, travel, TOTAL)).toBe(-TOTAL);
    expect(dragDeltaLines(travel / 2, travel, TOTAL)).toBe(TOTAL / 2);
  });

  it("回归守卫：按行高（18px）换算会让 thumb 完全跟不上指针", () => {
    // 用户把 thumb 从顶拖到底（368px）。等比映射 = 走完 500 行；
    // 若按「Δpx ÷ 行高」= 20 行，thumb 自己只会挪 32 * 20 / 500 ≈ 1.3px。
    const lines = dragDeltaLines(368, 368, TOTAL);
    expect(lines).toBeGreaterThan(400);
    expect(368 / 18).toBeLessThan(30); // 另一种写法差了一个数量级，断言在此显式留证
  });

  it("轨道没有可走行程（thumb 撑满）或总行程非法时不产生位移", () => {
    expect(dragDeltaLines(100, 0, TOTAL)).toBe(0);
    expect(dragDeltaLines(100, 100, 0)).toBe(0);
    expect(dragDeltaLines(100, -5, TOTAL)).toBe(0);
  });
});

describe("wheelCounts（位置差 → wheel 次数）", () => {
  it("1 行 1 格时按行数发", () => {
    expect(wheelCounts(100, 90)).toEqual({ up: 10, down: 0, moved: -10 });
    expect(wheelCounts(100, 130)).toEqual({ up: 0, down: 30, moved: 30 });
    expect(wheelCounts(100, 100)).toEqual({ up: 0, down: 0, moved: 0 });
  });

  it("🔴 远端每格滚 speed 行时，次数按 speed 折算（否则位置记录与实际滚动分家）", () => {
    expect(wheelCounts(100, 90, 3)).toEqual({ up: 3, down: 0, moved: -9 });
    expect(wheelCounts(100, 110, 5)).toEqual({ up: 0, down: 2, moved: 10 });
  });

  it("单帧上限：超出的部分留给下一帧（一次拖动不能甩出几百个 SGR）", () => {
    const plan = wheelCounts(0, 400, 1, TUI_MAX_WHEEL_PER_FRAME);
    expect(plan.down).toBe(TUI_MAX_WHEEL_PER_FRAME);
    expect(plan.moved).toBe(TUI_MAX_WHEEL_PER_FRAME);
  });

  it("差不足一格也要发一次，否则 pump 会空转（永远走不到目标）", () => {
    const plan = wheelCounts(100, 101, 5);
    expect(plan.up + plan.down).toBe(1);
    // 发了一格就是真的滚了 5 行：夹到「还差 1 行」会让位置与画面持续分离。
    expect(plan.moved).toBe(5);
  });

  it("🔴 每帧只差 1 行、速度 5：位移按实际滚掉的格数累计，不按目标差记", () => {
    let pos = TOTAL;
    for (let i = 0; i < 20; i += 1) pos += wheelCounts(pos, pos - 1, 5).moved;
    expect(pos).toBe(TOTAL - 100);
  });
});

describe("clampPos / TUI_EDGE_SEQ", () => {
  it("位置夹在 [0, total]", () => {
    expect(clampPos(-1, TOTAL)).toBe(0);
    expect(clampPos(TOTAL + 1, TOTAL)).toBe(TOTAL);
    expect(clampPos(42, TOTAL)).toBe(42);
  });

  it("边界跳转用 Ctrl+Home / Ctrl+End（不是方向键：Claude Code 把 ↑/↓ 当历史导航）", () => {
    expect(TUI_EDGE_SEQ.home).toBe("\x1b[1;5H");
    expect(TUI_EDGE_SEQ.end).toBe("\x1b[1;5F");
  });
});

describe("createScrollCursor（位置游标）", () => {
  it("初始停在最新：pos 与 desired 都在底部，两个边界都可跳", () => {
    const c = createScrollCursor(TOTAL);
    expect(c.pos).toBe(TOTAL);
    expect(c.desired).toBe(TOTAL);
    expect(c.upArmed && c.downArmed).toBe(true);
  });

  it("aim 只改目标，pos 等逐帧追；jump 两个一起对齐；settle 放弃目标", () => {
    const c = createScrollCursor(TOTAL);
    c.aim(100);
    expect(c.desired).toBe(100);
    expect(c.pos).toBe(TOTAL);

    c.jump(300);
    expect(c.pos).toBe(300);
    expect(c.desired).toBe(300);

    c.aim(0);
    c.settle();
    expect(c.desired).toBe(300);
  });

  it("advance 推进并夹紧，超出总量不会越界", () => {
    const c = createScrollCursor(TOTAL);
    c.advance(-20);
    expect(c.pos).toBe(TOTAL - 20);
    c.advance(999);
    expect(c.pos).toBe(TOTAL);
  });

  it("🔴 撞到底并 disarm 后，必须离开边界够远才重新武装（否则每帧都发一次 Ctrl+End 顶死远端）", () => {
    const c = createScrollCursor(TOTAL);
    c.jump(TOTAL);
    c.disarm("down");
    // 仍在边界附近：不武装
    c.advance(-1);
    expect(c.downArmed).toBe(false);
    c.advance(-(TUI_EDGE_REARM_LINES - 2));
    expect(c.downArmed).toBe(false);
    // 越过重武装线
    c.advance(-2);
    expect(c.downArmed).toBe(true);
  });

  it("rearm 把两个方向都放开（回底/切缓冲后用）", () => {
    const c = createScrollCursor(TOTAL);
    c.disarm("up");
    c.disarm("down");
    c.rearm();
    expect(c.upArmed && c.downArmed).toBe(true);
  });
});
