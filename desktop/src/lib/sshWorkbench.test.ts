import { insertPane, type PaneTree } from "./terminalPaneTree";
import { snapshotLayout, restoreLayout, workspaceLayout } from "./sshWorkbench";
import { expect, it, vi } from "vitest";
import { loadSshWorkspace, terminalTasks } from "./sshWorkbench";
import { EMPTY_TAB_META } from "./terminalTabMeta";
import type { SshConnection } from "./types";

it("uses reported program status and keeps disconnected tasks pending review without counting them as live approvals", () => {
  const conn = { id: "server", name: "开发服务器" } as SshConnection;
  const main = { conn, tabId: "a", sessionId: "a", closedReason: null };
  const second = { conn, tabId: "b", sessionId: "b", closedReason: "连接已断开", splitOnly: true };
  const unknown = { ...main, tabId: "c", sessionId: "c" };
  const blocked = { ...EMPTY_TAB_META, agent: { state: "blocked", app: "claude-code", kind: "permission", progress: null, msg: "请确认", title: null } } as const;
  expect(terminalTasks([main, second, unknown], { a: blocked, b: blocked }).map(task => [task.session.tabId, task.status]))
    .toEqual([["a", "等待确认"], ["b", "连接已断开"]]);
});

it("保留拖动后的窗格顺序，兼容旧布局并拒绝损坏的顺序字段", () => {
  const main = { connectionId: "server" };
  const saved = (secondaryFirst?: unknown) => JSON.stringify({ name: "测试", main, split: { pane: main, direction: "h", ratio: 60, secondaryFirst } });
  const getItem = vi.fn().mockReturnValueOnce(saved(true)).mockReturnValueOnce(saved()).mockReturnValueOnce(saved("false"));
  vi.stubGlobal("localStorage", { getItem });
  try {
    expect(loadSshWorkspace()?.split?.secondaryFirst).toBe(true);
    expect(loadSshWorkspace()?.split?.direction).toBe("h");
    expect(loadSshWorkspace()).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

it("does not restore a partially corrupted workspace or an invalid split ratio", () => {
  const main = { connectionId: "server" };
  const getItem = vi.fn().mockReturnValueOnce(JSON.stringify({ name: "测试", main, split: { direction: "h", ratio: 50 } }))
    .mockReturnValueOnce(JSON.stringify({ name: "测试", main, split: { pane: main, direction: "v", ratio: 500 } }))
    .mockReturnValueOnce(JSON.stringify({ name: "测试", main, files: { connectionId: "server", directory: "/srv/orders" } }));
  vi.stubGlobal("localStorage", { getItem });
  try {
    expect(loadSshWorkspace()).toBeNull();
    expect(loadSshWorkspace()).toBeNull();
    expect(loadSshWorkspace()?.files?.directory).toBe("/srv/orders");
  } finally { vi.unstubAllGlobals(); }
});

it("多层布局写入再读取后恢复原顺序、工作目录和比例，兼容旧双栏", async () => {
  const tree = insertPane(insertPane(insertPane("a", "a", "b", "left", 40), "b", "c", "top", 61), "a", "d", "bottom", 38);
  const layout = snapshotLayout(tree, "a", id => ({ connectionId: id, directory: "/srv/" + id }));
  const main = { connectionId: "a" };
  const getItem = vi.fn().mockReturnValue(JSON.stringify({ name: "demo", main, layout }));
  vi.stubGlobal("localStorage", { getItem });
  try {
    const loaded = workspaceLayout(loadSshWorkspace()!)!;
    let result: PaneTree = "a";
    expect(await restoreLayout(loaded, "a", async (pane, target, branch, before) => {
      expect(pane.directory).toBe("/srv/" + pane.connectionId);
      result = insertPane(result, target, pane.connectionId, branch.dir === "h" ? before ? "left" : "right" : before ? "top" : "bottom", branch.ratio);
      return pane.connectionId;
    })).toBe(true);
    expect(result).toEqual(tree);
    const old = workspaceLayout({ name: "old", main, split: { pane: main, direction: "v", secondaryFirst: true, ratio: 33 } });
    expect(old?.tree).toEqual({ first: "1", second: "0", dir: "v", ratio: 33 });
    getItem.mockReturnValue(JSON.stringify({ name: "bad", main, layout: { ...layout, tree: { ...layout.tree, first: "0" } } }));
    expect(loadSshWorkspace()).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
