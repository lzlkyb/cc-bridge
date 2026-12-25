import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Header } from '../../components/layout/Header';
import { SideNav, visibleNav } from '../../components/layout/SideNav';
import { ConnectTab } from '../../components/tabs/ConnectTab';
import { CommandPalette } from '../../components/modals/CommandPalette';
import { ToastProvider } from '../../components/ui/toast';
import { CurrentConnectionProvider } from '../../hooks/useCurrentConnection';
import { useStableConnectSnapshot } from '../../hooks/useStableConnectSnapshot';
import { useConnectionCopy } from '../../hooks/useConnectionCopy';
import { currentConnection } from '../../lib/connectionAccess';
import { applyTheme } from '../../lib/theme';
import { setTerminalMode } from '../../lib/terminalAppearance';
import { setInjectEnabled } from '../../lib/terminalPreset';
import type { StatusResponse } from '../../lib/types';
import { invoke } from './fixture';
import { TerminalView } from './TerminalView';
import { PreviewWindowContext } from './WindowControls';
import '../../index.css';
import '../../interaction-refinements.css';
import '../../appearance.css';
import '../../glass-pages.css';
import '../../connection-access.css';
import '../../terminal-workspace.css';
import '../../terminal-fullscreen.css';
import './preview.css';

const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
setInjectEnabled(false);
applyTheme('light'); setTerminalMode('light');
document.documentElement.dataset.uiStyle = 'glass';

function Preview() {
  const { data: status } = useQuery({ queryKey: ['status'], queryFn: () => invoke<StatusResponse>('get_status') });
  const snapshot = useStableConnectSnapshot(status);
  const copy = useConnectionCopy(status);
  const [proposal, setProposal] = useState(true), [collapsed, setCollapsed] = useState(false);
  const [native, setNative] = useState(false), [fullscreen, setFullscreen] = useState(false);
  const [zoomed, setZoomed] = useState(false), [hidden, setHidden] = useState('');
  const [page, setPage] = useState('connect'), [search, setSearch] = useState(false);
  const [terminalVisited, setTerminalVisited] = useState(false);
  const [dimensions, setDimensions] = useState('1280×800'), [material, setMaterial] = useState('glass');
  const [dark, setDark] = useState(false), [tileMenu, setTileMenu] = useState(false), [tile, setTile] = useState('');
  const [sidebar, setSidebar] = useState<HTMLDivElement | null>(null);
  const [ip, setIp] = useState('10.203.5.36');
  const [anchor, setAnchor] = useState<{ anchor: string; nonce: number } | null>(null);
  const [note, setNote] = useState('连接与终端复用正式组件。示例数据仅保存在本页，不连接 SSH。');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const refresh = useCallback(() => { void client.invalidateQueries(); }, []);
  const navigate = useCallback((tab: string, target?: string) => {
    setSearch(false);
    if (!['connect', 'terminal'].includes(tab)) { setNote('此稿聚焦 mac 顶栏。可预览连接页与终端，其他工作区请在正式应用查看。'); return; }
    setPage(tab); setFullscreen(false);
    if (tab === 'terminal') setTerminalVisited(true);
    if (target) setAnchor({ anchor: target, nonce: Date.now() });
  }, []);
  const toggleTerminal = useCallback(() => { setTerminalVisited(true); setPage('terminal'); setFullscreen(value => !value); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'F11') { event.preventDefault(); toggleTerminal(); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setSearch(value => !value); }
      if (event.ctrlKey && event.metaKey && event.key.toLowerCase() === 'f') { event.preventDefault(); setNative(value => !value); }
      if (event.key === 'Escape') { setTileMenu(false); if (!search) { if (native) setNative(false); else setFullscreen(false); } }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleTerminal, native, search]);
  useEffect(() => { const sync = (event: Event) => { const value = (event as CustomEvent<string>).detail === 'dark'; setDark(value); setTerminalMode(value ? 'dark' : 'light'); }; window.addEventListener('themechange', sync); return () => window.removeEventListener('themechange', sync); }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  const toggleNative = () => { clearTimeout(timer.current); setNative(value => !value); setTile(''); setTileMenu(false); };
  const zoom = () => { clearTimeout(timer.current); setZoomed(value => !value); setTile(''); setTileMenu(false); setNote('模拟系统缩放。双击顶栏空白处使用相同行为。'); };
  const [width, height] = dimensions.split('×').map(Number);
  const actualWidth = tile ? 700 : zoomed || native ? 1440 : width;
  const actualHeight = zoomed || native ? 900 : height;
  const sideWidth = collapsed ? 56 : page === 'terminal' ? actualWidth <= 1100 ? 280 : 300 : 200;
  const metrics = fullscreen ? `终端顶栏 48px · 左保留 ${proposal && !native ? 80 : 10}px` : `顶栏 52px · 侧栏 ${sideWidth}px${proposal && !native ? ' · 控件避让至 x=80px' : ''}`;
  return <PreviewWindowContext.Provider value={{ proposal, native, zoom, minimize: () => setHidden('窗口已最小化'), close: () => setHidden('窗口已关闭，服务保留在后台') }}>
    <div className="mac-review">
      <header className="mac-review-head"><div><h1>CC Bridge <span>macOS 顶栏</span></h1><p>基于当前真实 UI 的 1∶1 交互稿</p></div><span className="mac-review-scale">100% 像素尺寸 · 无缩放</span></header>
      <div className="mac-review-tools" aria-label="预览选项">
        <div className="mac-segment"><button aria-pressed={proposal} onClick={() => setProposal(true)}>原生红绿灯方案</button><button aria-pressed={!proposal} onClick={() => setProposal(false)}>当前自绘顶栏</button></div>
        <label>窗口尺寸<select aria-label="窗口尺寸" value={dimensions} onChange={event => { setDimensions(event.target.value); setZoomed(false); setNative(false); setTile(''); }}><option>1024×768</option><option>1280×800</option><option>1440×900</option></select></label>
        <label>材质<select aria-label="界面材质" value={material} onChange={event => { setMaterial(event.target.value); document.documentElement.dataset.uiStyle = event.target.value; }}><option value="glass">柔光玻璃</option><option value="classic">经典</option></select></label>
        <button onClick={() => applyTheme(dark ? 'light' : 'dark')}>{dark ? '浅色' : '深色'}</button>
        <button aria-pressed={collapsed} onClick={() => setCollapsed(value => !value)}>折叠侧栏</button>
        <button aria-pressed={native} onClick={toggleNative}>{native ? '退出原生全屏' : '原生全屏'}</button>
        <button aria-pressed={fullscreen} onClick={toggleTerminal}>终端 F11</button>
      </div>
      <div className="mac-review-meta"><span>{proposal ? '方案预览' : '现状对照'} · {actualWidth} × {actualHeight}</span><span>{metrics}</span></div>
      <div className="mac-review-stage" data-tile={tile || undefined}>
        <section aria-label="CC Bridge 应用预览" data-active-page={page} className="mac-window app-boot-fade flex flex-col bg-background text-foreground" data-proposal={proposal || undefined} data-native={native || undefined} data-terminal-full={fullscreen || undefined} data-hidden={hidden ? true : undefined} style={{ width: actualWidth, height: actualHeight, '--preview-sidebar-width': `${sideWidth}px` } as React.CSSProperties} onDoubleClick={event => { const el = event.target as HTMLElement; if (!el.closest('button, input, a, select') && el.closest('.app-topbar, .app-side-head, .terminal-fullscreen-drag')) zoom(); }}>
          {proposal && !native && <div className="mac-lights" aria-label="模拟 macOS 窗口控制">
            <button className="mac-light mac-light-close" aria-label="关闭窗口并保留后台服务" onClick={() => setHidden('窗口已关闭，服务保留在后台')}><span>×</span></button>
            <button className="mac-light mac-light-min" aria-label="最小化窗口" onClick={() => setHidden('窗口已最小化')}><span>−</span></button>
            <button className="mac-light mac-light-full" aria-label="进入原生全屏，Option 点击缩放" onMouseEnter={() => { timer.current = setTimeout(() => setTileMenu(true), 650); }} onMouseLeave={() => clearTimeout(timer.current)} onContextMenu={event => { event.preventDefault(); setTileMenu(true); }} onClick={event => event.altKey ? zoom() : toggleNative()}><span>⤢</span></button>
          </div>}
          {proposal && !native && tileMenu && <div className="mac-tile-menu" role="menu" onMouseLeave={() => setTileMenu(false)}><button role="menuitem" onClick={toggleNative}>进入全屏</button><button role="menuitem" onClick={zoom}>缩放窗口</button><button role="menuitem" onClick={() => { setTile('left'); setTileMenu(false); }}>窗口移到屏幕左侧</button><button role="menuitem" onClick={() => { setTile('right'); setTileMenu(false); }}>窗口移到屏幕右侧</button></div>}
          <CurrentConnectionProvider access={currentConnection(status, snapshot.data)}><div className="app-shell">
            <SideNav activeTab={page} onNavigate={navigate} navItems={visibleNav(status?.relayEnabled)} unreadCount={0} status={status} collapsed={collapsed} onTerminalSidebarReady={setSidebar}/>
            <div className="app-main flex min-h-0 min-w-0 flex-col"><Header status={status} onChanged={refresh} onNavigate={navigate} onOpenSearch={() => setSearch(true)} collapsed={collapsed} onToggleCollapse={() => setCollapsed(value => !value)}/>
              <main className="app-main-content flex min-h-0 flex-1 flex-col overflow-hidden" data-page={page} data-terminal={page === 'terminal' || undefined}>
                <div className="page-scroll min-h-0 flex-1 overflow-y-auto" data-page-panel hidden={page !== 'connect'}><div className="app-content-box"><ConnectTab status={status} onRefresh={refresh} selectedIp={ip} onSelectIp={setIp} ipResolvedByUser={false} onSedResolved={() => {}} onNavigate={navigate} onCopySed={() => copy.copy('ip-update')} highlightAnchor={anchor}/></div></div>
                {terminalVisited && <div className="mac-terminal-panel min-h-0 flex-1" data-page-panel hidden={page !== 'terminal'}><TerminalView fullscreen={fullscreen} onFullscreen={toggleTerminal} sidebar={sidebar} collapsed={collapsed}/></div>}
              </main>
            </div>
          </div></CurrentConnectionProvider>
        </section>
        {hidden && <div className="mac-window-restorer"><img src="/icon.png" alt="CC Bridge"/><strong>{hidden}</strong><button onClick={() => setHidden('')}>重新打开窗口</button></div>}
      </div>
      <footer className="mac-review-footer"><p aria-live="polite">{note}</p><p>绿灯进入原生全屏模拟 · Option / Alt 点击绿灯缩放 · 悬停绿灯查看窗口菜单 · 双击顶栏空白缩放 · F11 切换终端全屏 · Esc 退出全屏</p><p>窗口动作与分屏菜单均为网页模拟。原生 AppKit 行为需在 macOS 实机验收。</p></footer>
      {search && <CommandPalette status={status} navItems={visibleNav(status?.relayEnabled)} onClose={() => setSearch(false)} onNavigate={navigate} onChanged={refresh}/>}
    </div>
  </PreviewWindowContext.Provider>;
}
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><ToastProvider><Preview/></ToastProvider></QueryClientProvider>);
