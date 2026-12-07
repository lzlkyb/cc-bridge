import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { useTerminalWorkspace } from "../../hooks/useTerminalWorkspace";
import { useMobileSessionActions } from "../../hooks/useMobileSessionActions";
import { useTerminalOpenRequest, type TerminalOpenRequest } from "../../hooks/useTerminalOpenRequest";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "../../lib/tauri";
import { toast } from "../ui/toast";
import { useTerminalThemeMode } from "../../hooks/useTerminalAppearance";
import { useTerminalPreset } from "../../hooks/useTerminalPreset";
import { TERMINAL_SURFACE } from "../../lib/terminalTheme";
import type { SshConnection, SshConnectionList, SshCheckResult, StaticStatus } from "../../lib/types";
import { SshConnectionDialog } from "./SshConnectionDialog";
import type { SshSessionRef } from "./TerminalConnectionItem";
import { TerminalFilePanelHost } from "./TerminalFilePanelHost";
import { TerminalFileWorkspace, useTerminalFileWorkspace } from "./useTerminalFileWorkspace";
import { TerminalSidebar } from "./TerminalSidebar";
import { TerminalPanes } from "./TerminalPanes";
import { useTerminalSplit } from "./useTerminalSplit";
import { useTerminalTabCycling } from "../../hooks/useTerminalTabCycling";
import { SshEnableGate, SshMissingCard } from "./TerminalGates";
import { useTerminalViewState } from "./useTerminalViewState";
import { useSshSessions } from "./useSshSessions";
import { useTerminalCwds } from "./useTerminalCwds";
import { TerminalTabsBar } from "./TerminalTabsBar";
import { TerminalEmptyState } from "./TerminalEmptyState";
import { RestoreBanner } from "./TerminalRestore";
import { useSessionRestore } from "../../hooks/useSessionRestore";
import { useFileDrop } from "./useFileDrop";
import { TerminalClipboardFiles, useTerminalUpload } from "./useTerminalUpload";
import { TerminalDropLayer } from "./TerminalDropLayer";
import { TerminalSplitControls } from "./TerminalSplitControls";
import { TerminalFullscreenProvider } from "./TerminalFullscreenContext";
import { zoneOf, type DropZone } from "../../lib/dropHit";
import { forwardPanelOpen, offerForward } from "../../lib/sshTunnelStore";
import { useSshWorkbench } from "./useSshWorkbench";
import { SshPersistentDialog, SshTaskList, SshWorkspaceDialog } from "./SshWorkbenchPanels";
import { SshImportWizard } from "./SshImportWizard";
import { emptySshConnection } from "../../lib/sshConnectionForm";
/** SSH 工作区：共享侧栏，终端保活；首次使用仍需显式启用。 */
export function TerminalTab({ status, sidebarHost, sidebarCollapsed, onSidebarCollapsedChange, onNavigate, onChanged, openRequest }: { status?: StaticStatus; sidebarHost: HTMLDivElement | null; sidebarCollapsed: boolean; onSidebarCollapsedChange: Dispatch<SetStateAction<boolean>>; onNavigate?: (tab: string, anchor?: string) => void; onChanged?: () => void; openRequest?: TerminalOpenRequest | null }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery<SshConnectionList, Error>({
    queryKey: ["sshConnections"],
    queryFn: () => invoke<SshConnectionList>("ssh_list_connections"),
  });
  const enabled = data?.enabled ?? false;
  const connections = data?.connections ?? [];

  const [check, setCheck] = useState<SshCheckResult | null>(null);
  const [fileConn, setFileConn] = useState<SshConnection | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [showDialog, setShowDialog] = useState(false);
  const [editing, setEditing] = useState<SshConnection | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const mode = useTerminalThemeMode();
  const preset = useTerminalPreset();
  const surface = TERMINAL_SURFACE[preset][mode];

  const ssh = useSshSessions();
  useMobileSessionActions(ssh, connections, enabled);
  const { sessions, activeId } = ssh;
  useSessionRestore({ ssh, connections, ready: data !== undefined });
  const { collapsed, setCollapsed, fullscreen, setFullscreen } = useTerminalViewState(rootRef, activeId, { collapsed: sidebarCollapsed, setCollapsed: onSidebarCollapsedChange });

  // 拖拽上传（终端侧）。只对**当前活动且未断开**的会话生效：没有会话就没有「传到哪台机器」。
  const termAreaRef = useRef<HTMLDivElement>(null);
  const activeSession = sessions.find((s) => s.sessionId === activeId);
  const splitCtl = useTerminalSplit({ ssh, activeSession: activeSession ?? null, areaRef: termAreaRef });
  useTerminalTabCycling(sessions.filter((s) => !s.splitOnly).map((s) => s.sessionId), activeId, ssh.setActiveId);
  const workspace = useTerminalWorkspace(sessions, activeId, splitCtl.split);
  const activeConn =
    activeSession && !activeSession.closedReason ? activeSession.conn : null;
  // 各会话的远端 cwd（OSC 7 探测，见 hooks/useTerminalOsc.ts）。拖拽上传拿它当目标目录，
  // 省掉「每次拖文件都问传到哪」——那正是文件面板侧早就免掉的一步。
  // 表本体与清理在 useTerminalCwds（会话移除 / 重连换 sessionId 后同步删旧 key）。
  const { onCwd, activeCwd, cwdBySession } = useTerminalCwds(sessions, activeId, ssh.metaBySession);
  const files = useTerminalFileWorkspace(fileConn, activeConn?.id === fileConn?.id ? activeCwd : null, sessions, activeId, id => (workspace.setFocusedTabId(null), ssh.setActiveId(id)));
  const up = useTerminalUpload(activeConn, activeCwd);
  const drop = useFileDrop({
    collectZones: () => {
      // 文件面板盖在终端之上时交给它自己的监听器。
      // 注意这里**不再**拿 up.busy 当排除条件：忙的时候也要收集拖放区，
      // 否则遮罩不出、也不提示，用户只知道「没反应」。接不接在 onDrop 里拿主意。
      if (fileConn || forwardPanelOpen() || !activeConn) return [];
      const z = zoneOf("terminal", termAreaRef.current);
      return z ? [z] : ([] as DropZone[]);
    },
    // 忙的时候不接（两个循环共用同一个 idRef，混在一起进度会打错），
    // 但**不能静默丢**：遮罩刚高亮过，接着什么都不发生比报个原因更让人困惑。
    onDrop: (_zone, paths) => {
      if (up.busy) {
        toast("上一批还没处理完（传输中或确认框开着），先完成再拖", "info");
        return;
      }
      void up.dropped(paths);
    },
  });

  const openSession = (sessionId: string) => {
    workspace.setFocusedTabId(null);
    ssh.setActiveId(sessionId);
    ssh.patchMeta(sessionId, { bellAt: null }); // 激活即读，未读铃点清零。
    setFileConn(null);
  };
  const connect = (conn: SshConnection) => {
    workspace.setFocusedTabId(null);
    setFileConn(null);
    void ssh.connect(conn).then((sid) => sid && offerForward(conn));
  };
  const newTerminal = (conn: SshConnection) => {
    workspace.setFocusedTabId(null); setFileConn(null);
    void ssh.connect(conn, { newTab: true });
  };
  useTerminalOpenRequest(enabled ? openRequest : null, connections, newTerminal, (conn) => { setEditing(conn); setShowDialog(true); });
  // 重连某会话回它自己的标签（断开横幅 / 恢复横幅 / 恢复占位卡共用）。
  // 🔴 返回 Promise：「全部恢复」靠它 await 出串行，`void` 掉就变成并发。
  const reconnectSession = useCallback((s: SshSessionRef) => {
    setFileConn(null);
    return ssh.connect(s.conn, { intoTab: s.tabId, forSplit: !!s.splitOnly, ...(s.tmuxSession && { startup: { tmuxSession: s.tmuxSession } }) });
  }, [ssh]);
  const closeFiles = () => { files.reset(); setFileConn(null); setFilePath(null); };
  const openFiles = (conn: SshConnection, directory: string) => { files.reset(); setFileConn(conn); setFilePath(directory); };
  const bench = useSshWorkbench({ ssh, split: splitCtl, files, connections, active: activeSession, cwd: cwdBySession, activate: openSession, setFocusedTabId: workspace.setFocusedTabId, closeFiles, openFiles, request: enabled ? openRequest : null });
  const closeBench = () => bench.setPanel(null);

  // 启用后探测系统 ssh 可用性（决定降级卡片）。
  useEffect(() => {
    if (!enabled) { setCheck(null); return; }
    let cancelled = false;
    // 探测失败保持 check=null（视为未知：不弹降级卡、不阻断终端），只消掉 unhandled rejection。
    void invoke<SshCheckResult>("ssh_check")
      .then((r) => { if (!cancelled) setCheck(r); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled]);

  const enableSsh = async () => {
    try {
      await invoke("save_config", { patch: { sshEnabled: true } });
      await queryClient.invalidateQueries({ queryKey: ["sshConnections"] });
    } catch (e) {
      toast(`启用失败：${e}`, "error");
    }
  };

  const removeConnection = async (id: string) => {
    // 先请求后端删除，成功后才断本地会话并清 UI——之前是先 dropConnection 再 invoke，
    // 后端失败时 UI 已移除而连接还在（假删除），下次刷新列表连接又冒出来。
    try {
      await invoke("ssh_delete_connection", { id });
      setFileConn((fc) => (fc && fc.id === id ? null : fc));
      ssh.dropConnection(id);
      setConfirmingDelete(null);
      await queryClient.invalidateQueries({ queryKey: ["sshConnections"] });
    } catch (e) {
      toast(`删除失败：${e}`, "error");
    }
  };

  if (!enabled) return <SshEnableGate onEnable={() => void enableSsh()} />;

  if (check && !check.available) {
    return (
      <SshMissingCard
        check={check}
        onDismiss={() => setCheck(null)}
        onRecheck={() => void invoke<SshCheckResult>("ssh_check").then(setCheck).catch((e) => toast(`检测失败：${e}`, "error"))}
      />
    );
  }

  return (
    <TerminalFullscreenProvider fullscreen={fullscreen} status={status} sessions={sessions} onActivate={openSession} onNavigate={onNavigate} onChanged={onChanged} onExit={() => setFullscreen(false)} onToggleSplit={activeSession ? splitCtl.toggleSplit : undefined}>
    <div
      ref={rootRef} data-fullscreen={fullscreen || undefined}
      className="terminal-workspace flex h-full min-h-0 overflow-hidden bg-card"
    >
      {sidebarHost && createPortal(<TerminalSidebar
        embedded
        connections={connections}
        sessions={sessions}
        activeId={activeId}
        isLoading={isLoading}
        collapsed={collapsed}
        connectingId={ssh.connectingId}
        connectingIds={ssh.connectingIds} connectionErrors={ssh.connectionErrors}
        confirmingDelete={confirmingDelete}
        onSetCollapsed={setCollapsed}
        onImport={() => bench.setPanel("import")}
        groups={data?.groups ?? []} onGroupChange={async change => {
          await invoke("ssh_update_group", { change });
          await queryClient.invalidateQueries({ queryKey: ["sshConnections"] });
        }}
        onNew={group => { setEditing(group === undefined ? null : { ...emptySshConnection(), group }); setShowDialog(true); }}
        onConnect={connect}
        onDisconnect={(sessionId) => void ssh.disconnect(sessionId)}
        onNewTerminal={newTerminal}
        onActivate={openSession}
        onOpenFiles={(conn) => { files.reset(); setFilePath(null); setFileConn(conn); }}
        onEdit={(conn) => {
          setEditing(conn);
          setShowDialog(true);
        }}
        onDeleteRequest={setConfirmingDelete}
        onConfirmDelete={(id) => void removeConnection(id)}
        onCancelDelete={() => setConfirmingDelete(null)}
      />, sidebarHost)}

      <div
        ref={termAreaRef}
        data-file-workspace={fileConn && !fullscreen ? files.mode : undefined}
        className={
          fullscreen
            ? "terminal-fullscreen-area fixed inset-0 z-50 overflow-hidden"
            : "relative min-h-0 min-w-0 flex-1 overflow-hidden"
        }
        style={{ background: surface }}
      >
        {/* 终端隐藏时保持会话和输出。 */}
        <div className="file-workspace-terminal flex h-full min-h-0 flex-col" aria-hidden={fileConn && files.mode !== "terminal" ? true : undefined}>
          <TerminalDropLayer
            up={up}
            dropping={drop.zone === "terminal"}
            count={drop.count}
            cwd={activeCwd}
          />
          <TerminalTabsBar
              fullscreen={fullscreen} onExitFullscreen={() => setFullscreen(false)}
              sessions={sessions}
              metaBySession={ssh.metaBySession}
              activeId={activeId}
              onActivate={openSession}
              onDisconnect={(sessionId) => void ssh.disconnect(sessionId)}
              onCloseTab={ssh.closeTab}
              onRename={ssh.renameTab}
              onNewTerminal={workspace.focusedSession && !workspace.focusedSession.closedReason ? () => newTerminal(workspace.focusedSession!.conn) : null}
              onToggleSplit={activeSession ? splitCtl.toggleSplit : null}
              splitActive={splitCtl.split !== null}
              splitControls={splitCtl.split && <TerminalSplitControls compact={fullscreen} workbench={!fullscreen} split={splitCtl.split} onDirection={splitCtl.setDirection} onEqualize={() => splitCtl.setRatio(50)} onCollapse={() => activeSession && splitCtl.closeSplit(activeSession.tabId)}/>}
              workbench={{ onWorkspace: () => bench.setPanel("workspace"), onTasks: () => bench.setPanel("tasks"), registerSearch: bench.registerSearch, activateSearchHit: bench.activateSearchHit, waiting: bench.tasks.filter(task => task.status === "等待确认").length }}
              onToolbarReady={workspace.setToolbarHost}
          />
          <RestoreBanner sessions={sessions} onReconnect={reconnectSession} />
          <TerminalClipboardFiles.Provider value={up.pasteFiles}><TerminalPanes
            sessions={sessions}
            retainedSessions={ssh.retainedSessions}
            activeId={activeId}
            split={splitCtl.split}
            toolbarHost={workspace.toolbarHost}
            focusedTabId={workspace.focusedTabId}
            onFocusPane={workspace.setFocusedTabId}
            connections={connections}
            connectingId={ssh.connectingId}
            emptyState={<TerminalEmptyState collapsed={collapsed} onExpand={() => setCollapsed(false)} connections={connections} connectingId={ssh.connectingId} onNew={() => { setEditing(null); setShowDialog(true); }} onConnect={connect} />}
            dragSelectEnabled={status?.sshDragSelectEnabled ?? true}
            copyOnSelectEnabled={status?.sshCopyOnSelectEnabled ?? false}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((v) => !v)}
            onClosed={(s, reason) => ssh.markClosed(s.sessionId, reason)}
            onReconnect={reconnectSession}
            onSearchAll={bench.searchAll} onOpenPersistent={bench.openPersistent} onOpenNew={newTerminal}
            onCloseTab={(s) => ssh.closeTab(s.sessionId)}
            onCwd={onCwd}
            onMeta={(sessionId, p) => ssh.patchMeta(sessionId, p)}
            onOpenFilePath={(conn, p) => { if (fileConn?.id !== conn.id) files.reset(); setFileConn(conn); setFilePath(p); }}
            onPickSplitConn={(conn) => void splitCtl.openSplit(conn, splitCtl.split?.dir ?? "h")}
            onCloseSplit={() => activeSession && splitCtl.closeSplit(activeSession.tabId)}
            onToggleDir={splitCtl.toggleDir}
            onSplitRatio={splitCtl.setRatio}
            onZoomPane={splitCtl.toggleZoom} onDisconnect={(sessionId) => void ssh.disconnect(sessionId)}
          /></TerminalClipboardFiles.Provider>
        </div>

        <TerminalFileWorkspace.Provider value={files}><TerminalFilePanelHost
          conn={fileConn}
          initialPath={filePath ?? undefined}
          onBack={closeFiles}
          sessions={sessions} activeId={activeId} connections={connections} onNavigate={onNavigate} onConnect={ssh.connect}
        /></TerminalFileWorkspace.Provider>
        {bench.panel === "tasks" && <SshTaskList tasks={bench.tasks} onClose={closeBench} onSelect={bench.selectTask}/>}
      </div>
      {bench.panel === "workspace" && <SshWorkspaceDialog saved={bench.saved} canSave={!!activeConn} onClose={closeBench} onSave={bench.save} onRestore={(split, files) => void bench.restoreWorkspace(split, files)}/>}
      {bench.panel === "import" && <SshImportWizard connections={connections} groups={data?.groups} onClose={closeBench} onSaved={() => void queryClient.invalidateQueries({ queryKey: ["sshConnections"] })}/>}
      {bench.panel === "persistent" && bench.persistentTarget && <SshPersistentDialog connection={bench.persistentTarget.name || bench.persistentTarget.host} onClose={closeBench}
        onOpen={tmuxSession => { if (!bench.persistentTarget) return; closeBench(); closeFiles(); void ssh.connect(bench.persistentTarget, { newTab: true, startup: { tmuxSession, createTmux: true } }); }}/>}

      <SshConnectionDialog open={showDialog} initial={editing?.id ? editing : null}
        defaultGroup={editing?.id ? undefined : editing?.group} connections={connections} groups={data?.groups}
        onClose={() => setShowDialog(false)}
        onSaved={() => void queryClient.invalidateQueries({ queryKey: ["sshConnections"] })}
        onConnect={(conn, credentials) => {
          workspace.setFocusedTabId(null); setFileConn(null);
          void ssh.connect(conn, { newTab: true, credentials }).then((sid) => sid && offerForward(conn, credentials));
        }}
      />
    </div></TerminalFullscreenProvider>
  );
}
