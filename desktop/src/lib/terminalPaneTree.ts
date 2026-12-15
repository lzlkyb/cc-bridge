import { MIN_PANE_HEIGHT, MIN_PANE_WIDTH, panePlacement, SPLIT_GUTTER, type PaneEdge, type SplitDirection } from "./terminalSplitLayout";

// 叶子只保存 tabId。递归只用于计算位置，React 挂载层始终扁平。
export type PaneTree = string | Branch;
export interface Branch { first: PaneTree; second: PaneTree; dir: SplitDirection; ratio: number }
export interface Box { left: number; top: number; width: number; height: number }
export interface Divider {
  path: string; dir: SplitDirection; ratio: number; min: number; max: number; box: Box; parent: Box;
}
export function paneIds(tree: PaneTree): string[] {
  return typeof tree === "string" ? [tree] : [...paneIds(tree.first), ...paneIds(tree.second)];
}
export function mapPanes(tree: PaneTree, fn: (id: string) => PaneTree): PaneTree {
  return typeof tree === "string" ? fn(tree) : { ...tree, first: mapPanes(tree.first, fn), second: mapPanes(tree.second, fn) };
}
export function exchange(tree: Branch, a: string, b: string): Branch {
  return mapPanes(tree, id => id === a ? b : id === b ? a : id) as Branch;
}
export function insertPane(tree: PaneTree, target: string, id: string, edge: PaneEdge, ratio = 50): Branch {
  const { dir, secondaryFirst } = panePlacement(edge);
  const pair = { dir, ratio, first: secondaryFirst ? id : target, second: secondaryFirst ? target : id };
  return mapPanes(tree, current => current === target ? pair : current) as Branch;
}
export function removePane(tree: PaneTree, id: string): PaneTree {
  if (typeof tree === "string") return tree;
  if (tree.first === id) return tree.second;
  if (tree.second === id) return tree.first;
  return { ...tree, first: removePane(tree.first, id), second: removePane(tree.second, id) };
}
export function movePane(tree: Branch, id: string, target: string, edge: PaneEdge): Branch {
  const ratio = typeof tree.first === "string" && typeof tree.second === "string" ? tree.ratio : 50;
  return insertPane(removePane(tree, id), target, id, edge, ratio);
}
export function resizeBranch(tree: Branch, path: string, ratio: number): Branch {
  if (!path) return { ...tree, ratio };
  const key = path[0] === "0" ? "first" : "second";
  const child = tree[key];
  return typeof child === "string" ? tree : { ...tree, [key]: resizeBranch(child, path.slice(1), ratio) };
}
export function equalize(tree: Branch): Branch {
  // 按子树叶子数分配面积，避免三列被分成 1/2、1/4、1/4。
  const first = typeof tree.first === "string" ? tree.first : equalize(tree.first);
  const second = typeof tree.second === "string" ? tree.second : equalize(tree.second);
  return { ...tree, first, second, ratio: 100 * paneIds(first).length / paneIds(tree).length };
}
function minimum(tree: PaneTree, axis: SplitDirection): number {
  if (typeof tree === "string") return axis === "h" ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT;
  const a = minimum(tree.first, axis), b = minimum(tree.second, axis);
  return tree.dir === axis ? a + b + SPLIT_GUTTER : Math.max(a, b);
}
export function fits(tree: PaneTree, width: number, height: number) {
  return width >= minimum(tree, "h") && height >= minimum(tree, "v");
}
export function paneLayout(tree: PaneTree, width: number, height: number) {
  const panes = new Map<string, Box>(), bars: Divider[] = [];
  function place(node: PaneTree, parent: Box, path: string) {
    if (typeof node === "string") { panes.set(node, parent); return; }
    const { dir, first, second } = node;
    const size = dir === "h" ? "width" : "height", offset = dir === "h" ? "left" : "top";
    const usable = Math.max(0, parent[size] - SPLIT_GUTTER);
    const a = minimum(first, dir), b = minimum(second, dir);
    // 缩窗后布局仍可拖动；空间恢复再使用原记录的比例。
    const min = !usable ? 0 : usable >= a + b ? a / usable * 100 : 50 * a / (a + b);
    const max = !usable ? 100 : usable >= a + b ? 100 - b / usable * 100 : 100 - 50 * b / (a + b);
    const ratio = Math.max(min, Math.min(max, node.ratio));
    const length = Math.round(usable * ratio / 100);
    const box = { ...parent, [offset]: parent[offset] + length, [size]: SPLIT_GUTTER };
    bars.push({ path, dir, ratio, min, max, box, parent });
    place(first, { ...parent, [size]: length }, path + "0");
    place(second, { ...parent, [offset]: box[offset] + SPLIT_GUTTER, [size]: usable - length }, path + "1");
  }
  place(tree, { left: 0, top: 0, width, height }, "");
  return { panes, bars };
}
