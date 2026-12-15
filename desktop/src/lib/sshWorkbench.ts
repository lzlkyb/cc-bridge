import { mapPanes, paneIds, type Branch, type PaneTree } from "./terminalPaneTree";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { ProgramStatus } from "./terminalProgramStatus";
import type { TermTabMeta } from "./terminalTabMeta";

export function terminalTasks(sessions: SshSessionRef[], meta: Record<string, TermTabMeta>) {
  return sessions.flatMap(session => {
    const agent = meta[session.sessionId]?.agent;
    if (!agent || !["blocked", "working", "done", "error"].includes(agent.state)) return [];
    const status = session.closedReason ? "连接已断开" : taskStatus(agent);
    return [{ session, agent, status }];
  });
}

function taskStatus(agent: ProgramStatus) {
  if (agent.state === "blocked") return "等待确认";
  if (agent.state === "working") return "运行中";
  return "已结束";
}

export type WorkspacePane = { connectionId: string; directory?: string; tmuxSession?: string };
export type WorkspaceLayout = { tree: Branch; panes: WorkspacePane[] };
export type SavedSshWorkspace = {
  layout?: WorkspaceLayout;
  name: string;
  main: WorkspacePane;
  split?: { pane: WorkspacePane; direction: "h" | "v"; ratio: number; secondaryFirst?: boolean };
  files?: { connectionId: string; directory: string };
};

const KEY = "cc-bridge.ssh-workspace";
const validDirectory = (value: unknown) => typeof value === "string" && value.startsWith("/") && !value.includes("\0");
const validPane = (pane: WorkspacePane | undefined) => !!pane &&
  typeof pane.connectionId === "string" && pane.connectionId.length > 0 &&
  (pane.directory === undefined || validDirectory(pane.directory)) &&
  (pane.tmuxSession === undefined || (typeof pane.tmuxSession === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(pane.tmuxSession)));

export function loadSshWorkspace(): SavedSshWorkspace | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as SavedSshWorkspace | null;
    if (typeof saved?.name !== "string" || !validPane(saved.main)) return null;
    const { split, files } = saved;
    if (split !== undefined && (!split || !validPane(split.pane) ||
      (split.secondaryFirst !== undefined && typeof split.secondaryFirst !== "boolean") ||
      (split.direction !== "h" && split.direction !== "v") ||
      !Number.isFinite(split.ratio) || split.ratio < 20 || split.ratio > 80)) return null;
    if (saved.layout !== undefined && !validLayout(saved.layout)) return null;
    if (files !== undefined && (!files || !validPane(files) || !validDirectory(files.directory))) return null;
    return saved;
  } catch { return null; }
}

export function saveSshWorkspace(snapshot: SavedSshWorkspace) {
  localStorage.setItem(KEY, JSON.stringify(snapshot));
}

// 存储时用局部编号代替仅在本次启动有效的 tabId，0 始终代表宿主。
export function snapshotLayout(tree: Branch, host: string, lookup: (id: string) => WorkspacePane): WorkspaceLayout {
  const ids = [host, ...paneIds(tree).filter(id => id !== host)];
  const { first, second, dir, ratio } = tree;
  return { tree: mapPanes({ first, second, dir, ratio }, id => String(ids.indexOf(id))) as Branch, panes: ids.slice(1).map(lookup) };
}
function validLayout(layout: WorkspaceLayout) {
  if (!layout || !Array.isArray(layout.panes) || !layout.panes.every(validPane) || !layout.panes.length) return false;
  const remaining = new Set(Array.from({ length: layout.panes.length + 1 }, (_, i) => String(i)));
  function check(tree: PaneTree): boolean {
    if (typeof tree === "string") return remaining.delete(tree);
    return !!tree && (tree.dir === "h" || tree.dir === "v") && Number.isFinite(tree.ratio) && tree.ratio > 0 && tree.ratio < 100
      && check(tree.first) && check(tree.second);
  }
  return check(layout.tree) && !remaining.size;
}

export function workspaceLayout(saved: SavedSshWorkspace): WorkspaceLayout | undefined {
  if (saved.layout) return saved.layout;
  const old = saved.split;
  if (!old) return;
  return { panes: [old.pane], tree: { dir: old.direction, ratio: old.ratio,
    first: old.secondaryFirst ? "1" : "0", second: old.secondaryFirst ? "0" : "1" } };
}

// 父分隔线先恢复，子树用已有会话作锚点。每成功一次都得到独立可用的布局。
export async function restoreLayout(layout: WorkspaceLayout, host: string,
  open: (pane: WorkspacePane, target: string, branch: Branch, before: boolean) => Promise<string | null | undefined>) {
  async function expand(tree: PaneTree, key: string, id: string): Promise<boolean> {
    if (typeof tree === "string") return true;
    const before = paneIds(tree.second).includes(key);
    const other = before ? tree.first : tree.second;
    const next = paneIds(other)[0];
    const created = await open(layout.panes[Number(next) - 1], id, tree, before);
    if (!created) return false;
    return await expand(before ? tree.second : tree.first, key, id) && await expand(other, next, created);
  }
  return expand(layout.tree, "0", host);
}
