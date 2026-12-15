import { useCallback, useEffect, useRef, useState } from "react";
import type { TerminalOpenRequest } from "../../hooks/useTerminalOpenRequest";
import type { SshConnection } from "../../lib/types";
import { restoreLayout, snapshotLayout, workspaceLayout, loadSshWorkspace, saveSshWorkspace, terminalTasks, type SavedSshWorkspace, type WorkspacePane } from "../../lib/sshWorkbench";
import { getTerminal } from "../../lib/terminalRegistry";
import { invoke } from "../../lib/tauri";
import { toast } from "../ui/toast";
import type { SshSessionRef } from "./TerminalConnectionItem";
import type { useSshSessions } from "./useSshSessions";
import type { useTerminalSplit } from "./useTerminalSplit";
import type { useTerminalFileWorkspace } from "./useTerminalFileWorkspace";

const panelForAnchor = { "ssh-workspace": "workspace", "ssh-tasks": "tasks", "ssh-import": "import" } as const;
type Panel = typeof panelForAnchor[keyof typeof panelForAnchor] | "persistent";
type Props = {
  ssh: ReturnType<typeof useSshSessions>;
  split: ReturnType<typeof useTerminalSplit>;
  files: ReturnType<typeof useTerminalFileWorkspace>;
  connections: SshConnection[];
  active?: SshSessionRef;
  cwd: Record<string, string | null>;
  activate: (id: string) => void;
  setFocusedTabId: (id: string | null) => void;
  openFiles: (conn: SshConnection, directory: string) => void;
  closeFiles: () => void;
  request?: TerminalOpenRequest | null;
};

export function useSshWorkbench(props: Props) {
  const { ssh, split, files, connections, active, cwd, activate, setFocusedTabId, closeFiles, request } = props;
  const [panel, setPanel] = useState<Panel | null>(null);
  const [persistentTarget, setPersistentTarget] = useState<SshConnection>();
  const [saved, setSaved] = useState(loadSshWorkspace);
  const [restore, setRestore] = useState<{ tab: string; split: boolean; files: boolean; snapshot: SavedSshWorkspace }>();
  const [pair, setPair] = useState(false);
  const handled = useRef<number>();
  const restoring = useRef(false);
  const search = useRef<() => void>();
  const latest = useRef(props);
  latest.current = props;
  const tasks = terminalTasks(ssh.sessions, ssh.metaBySession);
  const registerSearch = useCallback((open: () => void) => {
    search.current = open;
    return () => { if (search.current === open) search.current = undefined; };
  }, []);
  const searchAll = useCallback(() => search.current?.(), []);
  const openSavedFiles = useCallback(() => {
    const location = saved?.files;
    const connection = connections.find(conn => conn.id === location?.connectionId);
    if (!location || !connection) { toast("没有可打开的最近文件目录", "info"); return; }
    latest.current.openFiles(connection, location.directory);
  }, [saved, connections]);
  const openPersistent = (connection: SshConnection) => { setPersistentTarget(connection); setPanel("persistent"); };
  useEffect(() => {
    if (!request || handled.current === request.nonce) return;
    const next = panelForAnchor[request.anchor as keyof typeof panelForAnchor];
    if (next && Object.prototype.hasOwnProperty.call(panelForAnchor, request.anchor)) {
      handled.current = request.nonce;
      setPanel(next);
    } else if (request.anchor === "ssh-recent-directory" && connections.length) {
      handled.current = request.nonce;
      openSavedFiles();
    } else if (request.anchor.startsWith("ssh-connect:") && connections.length) {
      handled.current = request.nonce;
      const connection = connections.find(conn => conn.id === request.anchor.slice("ssh-connect:".length));
      if (connection) {
        const existing = ssh.sessions.find(session => !session.closedReason && !session.splitOnly && session.conn.id === connection.id);
        if (existing) activate(existing.sessionId);
        else { closeFiles(); void ssh.connect(connection, { newTab: true }); }
      }
    } else if (request.anchor.startsWith("ssh-resume:") && connections.length) {
      handled.current = request.nonce;
      const [, encoded, name] = request.anchor.split(":");
      const connection = connections.find(conn => encodeURIComponent(conn.id) === encoded);
      if (!connection || !/^[a-zA-Z0-9_-]{1,64}$/.test(name ?? "")) return;
      const existing = ssh.sessions.find(session => !session.splitOnly && session.conn.id === connection.id && session.tmuxSession === name);
      if (existing && !existing.closedReason) activate(existing.sessionId);
      else {
        closeFiles();
        void ssh.connect(connection, { ...(existing ? { intoTab: existing.tabId } : { newTab: true }), startup: { tmuxSession: name } });
      }
    }
  }, [request, connections, openSavedFiles, ssh, activate, closeFiles]);

  useEffect(() => {
    if (!restore) return;
    if (active?.tabId !== restore.tab) {
      if (ssh.sessions.some(session => session.tabId === restore.tab)) {
        setRestore(undefined);
        restoring.current = false;
      }
      return;
    }
    setRestore(undefined);
    void (async () => {
      const stillOnTarget = () => {
        const current = latest.current.active;
        return current?.sessionId === active.sessionId && !current.closedReason;
      };
      try { await invoke("ssh_wait_terminal_startup", { sessionId: active.sessionId }); }
      catch (error) { toast(String(error), "warning"); restoring.current = false; return; }
      if (!stillOnTarget()) { restoring.current = false; return; }
      const { snapshot } = restore;
      const layout = workspaceLayout(snapshot);
      if (restore.split && layout) {
        const complete = await restoreLayout(layout, restore.tab, async (pane, target, branch, before) => {
          if (!stillOnTarget()) return;
          const connection = latest.current.connections.find(conn => conn.id === pane.connectionId);
          if (!connection) { toast("工作区中的连接已删除", "warning"); return; }
          return split.openSplit(connection, branch.dir, startupFor(pane), branch.ratio, before, target);
        });
        if (!complete) toast("工作区未完全恢复，已打开的会话已保留", "warning");
      }
      if (restore.files && snapshot.files && stillOnTarget()) {
        const connection = latest.current.connections.find(conn => conn.id === snapshot.files?.connectionId);
        if (connection) {
          latest.current.openFiles(connection, snapshot.files.directory);
          setPair(connection.id === active.conn.id);
        } else toast("文件面板的连接已删除", "warning");
      }
      restoring.current = false;
    })();
  }, [restore, active, ssh.sessions, split]);

  useEffect(() => {
    if (!pair || files.mode !== "remote") return;
    setPair(false);
    files.toggleTerminal();
  }, [pair, files]);

  function save(name: string) {
    if (!active || active.closedReason) return;
    const snapshotPane = (s: SshSessionRef): WorkspacePane => ({
      connectionId: s.conn.id, directory: cwd[s.sessionId] ?? undefined, tmuxSession: s.tmuxSession,
    });
    if (split.busy()) { toast("请等待分屏连接完成后再保存", "info"); return; }
    const location = files.location;
    const snapshot = { name, main: snapshotPane(active),
      layout: split.split ? snapshotLayout(split.split, active.tabId, id => snapshotPane(ssh.sessions.find(s => s.tabId === id)!)) : undefined,
      files: location?.ready && location.path.startsWith("/") ? { connectionId: location.connectionId, directory: location.path } : undefined };
    try {
      saveSshWorkspace(snapshot);
      setSaved(snapshot);
      toast("已保存当前工作区", "success");
    } catch { toast("工作区保存失败", "error"); }
  }

  async function restoreWorkspace(wantSplit: boolean, wantFiles: boolean) {
    if (!saved || restoring.current) return;
    const connection = connections.find(conn => conn.id === saved.main.connectionId);
    if (!connection) { toast("工作区的主连接已删除", "error"); return; }
    restoring.current = true;
    setPanel(null);
    closeFiles();
    const tab = await ssh.connect(connection, { newTab: true, startup: startupFor(saved.main) ?? {} });
    if (tab) setRestore({ tab, split: wantSplit, files: wantFiles, snapshot: saved });
    else restoring.current = false;
  }

  function selectTask(session: SshSessionRef) {
    setPanel(null);
    const host = split.findHost(session.tabId);
    const target = host ? ssh.sessions.find(candidate => candidate.tabId === host) : session;
    if (!target) return;
    activate(target.sessionId);
    split.revealPane(target.tabId, session.tabId);
    if (host) setFocusedTabId(session.tabId);
    requestAnimationFrame(() => getTerminal(session.sessionId)?.focus());
  }

  function activateSearchHit(id: string) {
    const session = ssh.sessions.find(item => item.sessionId === id);
    if (session) selectTask(session);
  }

  return { panel, setPanel, persistentTarget, openPersistent, saved, save, restoreWorkspace, tasks, selectTask, registerSearch, searchAll, activateSearchHit };
}

function startupFor(pane: WorkspacePane) {
  if (pane.tmuxSession) return { tmuxSession: pane.tmuxSession };
  return pane.directory ? { directory: pane.directory } : undefined;
}
