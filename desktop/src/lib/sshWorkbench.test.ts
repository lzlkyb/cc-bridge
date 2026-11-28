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
