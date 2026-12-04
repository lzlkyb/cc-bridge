import { describe, expect, it } from "vitest";
import {
  fitMarginFor,
  fitToWorkArea,
  INITIAL_WINDOW_MARGIN,
  isWorkAreaSize,
  overflowsWorkArea,
  parseSavedSize,
  MIN_WIDTH,
  MIN_HEIGHT,
  WINDOW_SIZE_KEY,
} from "./windowState";

describe("parseSavedSize", () => {
  it("合法值原样通过（整型）", () => {
    expect(parseSavedSize('{"width":1280,"height":840}')).toEqual({
      width: 1280,
      height: 840,
    });
  });

  it("浮点值向下取整", () => {
    expect(parseSavedSize('{"width":1280.9,"height":840.2}')).toEqual({
      width: 1280,
      height: 840,
    });
  });

  it("null / 空串返回 null", () => {
    expect(parseSavedSize(null)).toBeNull();
    expect(parseSavedSize("")).toBeNull();
  });

  it("非法 JSON 返回 null", () => {
    expect(parseSavedSize("not-json{")).toBeNull();
  });

  it("非对象字段类型返回 null", () => {
    expect(parseSavedSize('{"width":"1280","height":840}')).toBeNull();
    expect(parseSavedSize('{"width":true,"height":840}')).toBeNull();
    expect(parseSavedSize('{"height":840}')).toBeNull();
    expect(parseSavedSize('{"width":1280}')).toBeNull();
    expect(parseSavedSize('{"width":NaN,"height":840}')).toBeNull();
  });

  it("低于 minWidth/minHeight 视为非法（与 tauri.conf 一致）", () => {
    expect(parseSavedSize(`{"width":${MIN_WIDTH - 1},"height":840}`)).toBeNull();
    expect(parseSavedSize(`{"width":1280,"height":${MIN_HEIGHT - 1}}`)).toBeNull();
    expect(parseSavedSize(`{"width":${MIN_WIDTH},"height":${MIN_HEIGHT}}`)).toEqual({
      width: MIN_WIDTH,
      height: MIN_HEIGHT,
    });
  });

  it("超上限（localStorage 污染兜底）返回 null", () => {
    expect(parseSavedSize('{"width":99999,"height":840}')).toBeNull();
    expect(parseSavedSize('{"width":1280,"height":99999}')).toBeNull();
  });

  it("额外字段不影响解析", () => {
    expect(parseSavedSize('{"width":1280,"height":840,"x":10,"y":20}')).toEqual({
      width: 1280,
      height: 840,
    });
  });

  it("键名常量不被误改（防与其他 localStorage 键冲突）", () => {
    expect(WINDOW_SIZE_KEY).toBe("cc-bridge.window.size.v1");
  });
});

// macOS 口径：工作区是 NSScreen.visibleFrame（含菜单栏 + Dock 之外的位置偏移）
const AREA = { x: 0, y: 25, width: 1440, height: 775 };

describe("fitToWorkArea", () => {
  it("尺寸超过工作区时被夹到工作区尺寸，并贴在工作区左上角", () => {
    // 复现线上：localStorage 里存着「整屏 - 80」的 1920×1000，工作区只有 1440×775
    const fit = fitToWorkArea({ width: 1920, height: 1000 }, AREA);
    expect(fit.size).toEqual({ width: 1440, height: 775 });
    expect(fit.position).toEqual({ x: 0, y: 25 });
  });

  it("尺寸在工作区内时原样保留，位置在工作区内居中", () => {
    const fit = fitToWorkArea({ width: 1000, height: 700 }, AREA);
    expect(fit.size).toEqual({ width: 1000, height: 700 });
    // x = 0 + (1440-1000)/2 = 220；y = 25 + (775-700)/2 = 62.5 → 63
    expect(fit.position).toEqual({ x: 220, y: 63 });
  });

  it("低于最小尺寸时抬到下限（不因屏幕小而返回 0）", () => {
    const fit = fitToWorkArea({ width: 100, height: 100 }, AREA);
    expect(fit.size).toEqual({ width: MIN_WIDTH, height: MIN_HEIGHT });
  });

  it("工作区比最小尺寸还小时以最小尺寸为准（宁可溢出也不返回非法尺寸）", () => {
    const fit = fitToWorkArea({ width: 1000, height: 800 }, { x: 0, y: 0, width: 400, height: 300 });
    expect(fit.size).toEqual({ width: MIN_WIDTH, height: MIN_HEIGHT });
  });

  it("工作区带偏移（副屏）时位置跟着偏移", () => {
    const fit = fitToWorkArea({ width: 800, height: 600 }, { x: 1512, y: 0, width: 1440, height: 900 });
    expect(fit.position).toEqual({ x: 1512 + (1440 - 800) / 2, y: (900 - 600) / 2 });
  });

  it("传 margin 时夹到工作区减边距，并在工作区内居中", () => {
    // 工作区 1440x775 留 80 → 1360x695；居中 x=40，y=25+40=65
    const fit = fitToWorkArea({ width: 1920, height: 1000 }, AREA, INITIAL_WINDOW_MARGIN);
    expect(fit.size).toEqual({ width: 1360, height: 695 });
    expect(fit.position).toEqual({ x: 40, y: 65 });
  });

  it("margin 把上限压到最小尺寸以下时，仍以最小尺寸为准", () => {
    const fit = fitToWorkArea(
      { width: 1920, height: 1000 },
      { x: 0, y: 0, width: 400, height: 300 },
      INITIAL_WINDOW_MARGIN,
    );
    expect(fit.size).toEqual({ width: MIN_WIDTH, height: MIN_HEIGHT });
  });

  it("margin=0（恢复历史尺寸）仍然允许铺满工作区", () => {
    // 锁住「恢复上次尺寸」的既有行为，不被首次启动的留白改动带偏
    const fit = fitToWorkArea({ width: 1920, height: 1000 }, AREA, 0);
    expect(fit.size).toEqual({ width: AREA.width, height: AREA.height });
  });
});

describe("fitMarginFor", () => {
  it("首次启动（无历史尺寸）留边距", () => {
    expect(fitMarginFor(null)).toBe(INITIAL_WINDOW_MARGIN);
    expect(INITIAL_WINDOW_MARGIN).toBeGreaterThan(0);
  });

  it("有历史尺寸时不留边距，保持既有恢复口径", () => {
    expect(fitMarginFor({ width: 1000, height: 700 })).toBe(0);
  });

  it("组合：首次启动的默认尺寸夹完不等于工作区（防「一出生就铺满」回归）", () => {
    // tauri.conf 默认 1280x840，在 1024x677 的 runner 上曾被夹成铺满，
    // 按钮随即从「最大化」变成「还原」，CI 脚本点不到（2026-12-04）。
    const small = { x: 0, y: 31, width: 1024, height: 677 };
    const fit = fitToWorkArea({ width: 1280, height: 840 }, small, fitMarginFor(null));
    expect(fit.size).toEqual({ width: 944, height: 600 });
    expect(isWorkAreaSize(fit.size, small)).toBe(false);
  });
});

describe("isWorkAreaSize", () => {
  it("完全相等为真", () => {
    expect(isWorkAreaSize({ width: 1440, height: 775 }, AREA)).toBe(true);
  });

  it("2px 内取整误差仍算铺满", () => {
    expect(isWorkAreaSize({ width: 1441, height: 776 }, AREA)).toBe(true);
    expect(isWorkAreaSize({ width: 1438, height: 773 }, AREA)).toBe(true);
  });

  it("差 3px 就不算（避免把「快贴近整屏」误判成最大化）", () => {
    expect(isWorkAreaSize({ width: 1443, height: 775 }, AREA)).toBe(false);
    expect(isWorkAreaSize({ width: 1440, height: 772 }, AREA)).toBe(false);
  });
});

describe("overflowsWorkArea", () => {
  it("完整位于工作区内为假", () => {
    expect(overflowsWorkArea({ x: 100, y: 100, width: 800, height: 600 }, AREA)).toBe(false);
  });

  it("贴住工作区四条边仍为假（最大化就是这种状态）", () => {
    expect(overflowsWorkArea({ x: 0, y: 25, width: 1440, height: 775 }, AREA)).toBe(false);
  });

  it("尺寸超出或位置越界为真", () => {
    expect(overflowsWorkArea({ x: 0, y: 25, width: 1443, height: 775 }, AREA)).toBe(true);
    expect(overflowsWorkArea({ x: 0, y: 25, width: 1440, height: 778 }, AREA)).toBe(true);
    expect(overflowsWorkArea({ x: -10, y: 100, width: 800, height: 600 }, AREA)).toBe(true);
    expect(overflowsWorkArea({ x: 100, y: 0, width: 800, height: 600 }, AREA)).toBe(true);
    expect(overflowsWorkArea({ x: 700, y: 100, width: 800, height: 600 }, AREA)).toBe(true);
    expect(overflowsWorkArea({ x: 100, y: 400, width: 800, height: 600 }, AREA)).toBe(true);
  });
});
