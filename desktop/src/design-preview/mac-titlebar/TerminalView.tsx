import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { TerminalPanes } from '../../components/tabs/TerminalPanes';
import { TerminalTabsBar } from '../../components/tabs/TerminalTabsBar';
import { TerminalSplitControls } from '../../components/tabs/TerminalSplitControls';
import { TerminalSidebar } from '../../components/tabs/TerminalSidebar';
import { useSshSessions } from '../../components/tabs/useSshSessions';
import { useTerminalSplit } from '../../components/tabs/useTerminalSplit';
import { useTerminalPaneDrag } from '../../hooks/useTerminalPaneDrag';
import { useTerminalWorkspace } from '../../hooks/useTerminalWorkspace';
import { getTerminal } from '../../lib/terminalRegistry';
import { previewConnections } from './fixture';
import { toast } from '../../components/ui/toast';
const noop = () => {};
const unavailable = () => toast('此稿用于顶栏与终端布局预览，文件与连接管理请在正式应用操作。', 'info');
export function TerminalView({ fullscreen, onFullscreen, sidebar, collapsed }: { fullscreen: boolean; onFullscreen: () => void; sidebar: HTMLDivElement | null; collapsed: boolean }) {
  const area = useRef<HTMLDivElement>(null), seeded = useRef(new Set<string>()), started = useRef(false);
  const ssh = useSshSessions();
  const active = ssh.sessions.find(s => s.sessionId === ssh.activeId) ?? null;
  const ctl = useTerminalSplit({ ssh, activeSession: active, areaRef: area });
  const workspace = useTerminalWorkspace(ssh.sessions, ssh.activeId, ctl.split);
  const drag = useTerminalPaneDrag(ssh, ctl, previewConnections, workspace.setFocusedTabId, false);
  useEffect(() => { if (!started.current) { started.current = true; void ssh.connect(previewConnections[0]); } }, [ssh]);
  useEffect(() => {
    const timer = setTimeout(() => { for (const s of ssh.sessions) {
      const term = getTerminal(s.sessionId);
      if (!term || seeded.current.has(s.sessionId)) continue;
      seeded.current.add(s.sessionId);
      term.write(['\x1b[90m# 本地预览 · 示例终端，不连接真实 SSH\x1b[0m', '', '\x1b[32mubuntu@cloud\x1b[0m:\x1b[34m~/projects/orders\x1b[0m$ git status', 'On branch main', 'Your branch is up to date with origin/main.', '', 'nothing to commit, working tree clean', '', '\x1b[32mubuntu@cloud\x1b[0m:\x1b[34m~/projects/orders\x1b[0m$ '].join('\r\n'));
    } }, 400);
    return () => clearTimeout(timer);
  }, [ssh.sessions]);
  const collapse = () => { if (active) ctl.closeSplit(active.tabId); };
  return <>
    {sidebar && createPortal(<TerminalSidebar embedded connections={previewConnections} sessions={ssh.sessions} activeId={ssh.activeId} isLoading={false} collapsed={collapsed} connectingId={ssh.connectingId} confirmingDelete={null} onSetCollapsed={noop} onNew={unavailable} onConnect={c => { void ssh.connect(c); }} onDisconnect={id => { void ssh.disconnect(id); }} onNewTerminal={c => { void ssh.connect(c, { newTab: true }); }} onActivate={ssh.setActiveId} onOpenFiles={unavailable} onEdit={unavailable} onDeleteRequest={unavailable} onConfirmDelete={unavailable} onCancelDelete={noop}/>, sidebar)}
    <div className="mac-terminal-wrap" {...drag.handlers}><div className="terminal-workspace flex min-h-0 flex-1 flex-col overflow-hidden" data-fullscreen={fullscreen || undefined} ref={area}>
      <TerminalTabsBar fullscreen={fullscreen} onExitFullscreen={onFullscreen} sessions={ssh.sessions} metaBySession={ssh.metaBySession} activeId={ssh.activeId} onActivate={ssh.setActiveId} onDisconnect={id => { void ssh.disconnect(id); }} onCloseTab={ssh.closeTab} onNewTerminal={() => { void ssh.connect(active?.conn ?? previewConnections[0], { newTab: true }); }} onToggleSplit={ctl.toggleSplit} splitActive={!!ctl.split} onToolbarReady={workspace.setToolbarHost} splitControls={ctl.split && <TerminalSplitControls workbench split={ctl.split} onDirection={ctl.setDirection} onSwap={ctl.swapPanes} onEqualize={ctl.equalizeAll} onCollapse={collapse}/>}/>
      <TerminalPanes preview={drag.preview} onDetachPane={ctl.detachPane} retainedSessions={ssh.retainedSessions} sessions={ssh.sessions} activeId={ssh.activeId} split={ctl.split} toolbarHost={workspace.toolbarHost} focusedTabId={workspace.focusedTabId} onFocusPane={workspace.setFocusedTabId} emptyState={<button className="mac-empty-terminal" onClick={() => { void ssh.connect(previewConnections[0]); }}>连接示例服务器</button>} dragSelectEnabled copyOnSelectEnabled fullscreen={fullscreen} onToggleFullscreen={onFullscreen} onClosed={(s, reason) => ssh.markClosed(s.sessionId, reason)} onReconnect={s => { void ssh.connect(s.conn, { intoTab: s.tabId, forSplit: !!s.splitOnly }); }} onCloseTab={s => ssh.closeTab(s.sessionId)} onCwd={noop} onMeta={ssh.patchMeta} onOpenFilePath={unavailable} onCloseSplit={collapse} onSplitRatio={ctl.setRatio} onZoomPane={ctl.toggleZoom} onDisconnect={id => { void ssh.disconnect(id); }}/>
    </div></div>
  </>;
}
