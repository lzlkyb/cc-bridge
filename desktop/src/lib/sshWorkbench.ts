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
export type SavedSshWorkspace = {
  name: string;
  main: WorkspacePane;
  split?: { pane: WorkspacePane; direction: "h" | "v"; ratio: number };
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
      (split.direction !== "h" && split.direction !== "v") ||
      !Number.isFinite(split.ratio) || split.ratio < 20 || split.ratio > 80)) return null;
    if (files !== undefined && (!files || !validPane(files) || !validDirectory(files.directory))) return null;
    return saved;
  } catch { return null; }
}

export function saveSshWorkspace(snapshot: SavedSshWorkspace) {
  localStorage.setItem(KEY, JSON.stringify(snapshot));
}
