import { expect, it } from "vitest";
import { insertPane, removePane, paneIds, paneLayout, equalize, exchange, resizeBranch, fits, movePane } from "./terminalPaneTree";

const pair = insertPane("a", "a", "b", "right");
const three = insertPane(pair, "b", "c", "bottom");
const four = insertPane(three, "a", "d", "top");

it("任意叶子可再分屏，移除只折叠空分支，换位不改变其他比例", () => {
  expect(paneIds(four)).toEqual(["d", "a", "b", "c"]);
  expect(removePane(four, "d")).toEqual(three);
  expect(paneIds(exchange(four, "d", "c"))).toEqual(["c", "a", "b", "d"]);
  const moved = movePane(four, "b", "a", "left");
  expect(paneIds(moved)).toEqual(["d", "b", "a", "c"]);
  expect(removePane(moved, "b")).toEqual(removePane(four, "b"));
});

it("独立拖动子分隔线，父级和另一列不变，支持四格以上", () => {
  const changed = resizeBranch(four, "1", 60);
  const { panes, bars } = paneLayout(changed, 1606, 1006);
  expect(bars).toHaveLength(3);
  expect(panes.get("b")).toEqual({ left: 806, top: 0, width: 800, height: 600 });
  expect(panes.get("a")?.height).toBe(500);
  expect(equalize(changed)).toEqual(four);
  const five = insertPane(four, "d", "e", "left");
  expect(fits(five, 1606, 1006)).toBe(true);
  expect(fits(five, 1000, 1006)).toBe(false);
  expect(paneLayout(five, 1606, 1006).panes.size).toBe(5);
});

it("刚好容纳三列或三行时，每格都满足最小尺寸", () => {
  const columns = insertPane(pair, "b", "c", "right");
  expect(fits(columns, 1092, 500)).toBe(true);
  expect([...paneLayout(columns, 1092, 500).panes.values()].map(p => p.width)).toEqual([360, 360, 360]);
  const rows = insertPane(insertPane("a", "a", "b", "bottom"), "b", "c", "bottom");
  expect([...paneLayout(rows, 800, 492).panes.values()].map(p => p.height)).toEqual([160, 160, 160]);
});

it("同方向连续分三列时均分全部窗格", () => {
  const layout = equalize(insertPane(pair, "b", "c", "right"));
  const { panes } = paneLayout(layout, 1512, 600);
  for (const box of panes.values()) expect(box.width).toBeCloseTo(500, -1);
});
