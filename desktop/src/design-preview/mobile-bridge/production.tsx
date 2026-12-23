import { useEffect, useState } from "react";
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SideNav, visibleNav } from '../../components/layout/SideNav';
import { Header } from '../../components/layout/Header';
import { Icon } from '../../components/ui/icon';
import { ToastProvider } from '../../components/ui/toast';
import { applyTheme } from '../../lib/theme';
import { CurrentConnectionProvider } from '../../hooks/useCurrentConnection';
import { useStableConnectSnapshot } from '../../hooks/useStableConnectSnapshot';
import { currentConnection } from '../../lib/connectionAccess';
import { status as sampleStatus, resetPreviewConnections } from '../quick-connect/mock';
import { MobileBridge } from '../../components/mobile-bridge/MobileBridge';
import { fixture, type FixtureScenario } from './ipc-mock';
import '../../index.css';
import '../../interaction-refinements.css';
import '../../appearance.css';
import '../../connection-access.css';
import '../../mobile-bridge.css';
import './harness.css';

/*
 * 正式组件自检页：把真正的 `MobileBridge`（入口按钮 + 快捷浮层 + 管理抽屉）挂进真实的侧栏外壳，
 * IPC 换成 `./ipc-mock`。设计稿（`main.tsx`）看的是「长什么样」，这一页看的是「正式代码画出来
 * 是不是那样」——定位、层级、深浅色、折叠态这些只有真浏览器里才看得出来。
 *
 * 构建：node scripts/build-mobile-bridge-preview.mjs --live [--out <path>]
 * 地址栏：?scenario=relay-ready|relay-backup|relay-back|relay-quota|ready|firewall|devices|multi|lan-off|lan-failed|tunnel-connecting|tunnel-retry|stuck|broken|off
 *         &panel=quick|drawer &tab=pair|devices|diagnostics &theme=dark &style=glass|classic &collapsed=1
 * 浏览器控制台：window.__mobileFixture.scenario("firewall") / .pair() / .online(id, false) / .tunnelDown() / .tunnelUp()
 */

const query = new URLSearchParams(location.search);
const scenarios: Record<FixtureScenario, string> = {
  'relay-ready': '固定地址', 'relay-backup': '中转连不上', 'relay-back': '中转已恢复', 'relay-quota': '中转流量用完',
  off: '未开启', ready: '等待扫码', firewall: '防火墙未放行', devices: '已配对设备', multi: '多网卡',
  'lan-off': '仅外网入口', 'lan-failed': '直连起不来', 'tunnel-connecting': '外网建立中', 'tunnel-verifying': '外网地址生效中', 'tunnel-retry': '外网连不上',
  stuck: '入口被占用', broken: 'IPC 不可用',
};

applyTheme(query.get('theme') === 'dark' ? 'dark' : 'light');
document.documentElement.dataset.uiStyle = query.get('style') === 'classic' ? 'classic' : 'glass';
resetPreviewConnections(false, 'returning');
Object.assign(sampleStatus, { version: '3.4.5', deviceName: '我的电脑' });
window.__mobileFixture = fixture;
const requested = query.get('scenario') as FixtureScenario | null;
fixture.scenario(requested && requested in scenarios ? requested : 'off');

const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity } } });
client.setQueryData(['status'], { ...sampleStatus });

function Harness() {
  const [collapsed, setCollapsed] = useState(query.has('collapsed'));
  const [status, setStatus] = useState({ ...sampleStatus });
  const snapshot = useStableConnectSnapshot(status);
  const access = currentConnection(status, snapshot.data);
  const refresh = () => { setStatus({ ...sampleStatus }); client.setQueryData(['status'], { ...sampleStatus }); };
  // 自检页只有这一个工作区：侧栏其它入口点了不动。
  const navigate = () => {};
  // 截图用：进页面就替人点开浮层或抽屉。
  useEffect(() => {
    const panel = query.get('panel');
    if (!panel) return;
    const entry = document.querySelector<HTMLButtonElement>('.mb-sidebar-entry');
    const openDrawer = () => {
      document.querySelector<HTMLButtonElement>('.mb-quick-manage')?.click();
      const tab = query.get('tab');
      if (tab) setTimeout(() => document.getElementById(`mobile-tab-${tab}`)?.click(), 60);
    };
    const timer = window.setTimeout(() => {
      entry?.click();
      if (panel === 'drawer') setTimeout(openDrawer, 120);
    }, 150);
    return () => window.clearTimeout(timer);
  }, []);
  return <CurrentConnectionProvider access={access}>
    <div className="mbx-frame app-boot-fade flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <div className="app-shell">
        <SideNav activeTab="connect" onNavigate={navigate} navItems={visibleNav(status.relayEnabled)} unreadCount={0} status={status} collapsed={collapsed}
          footerTool={<MobileBridge collapsed={collapsed} />} />
        <div className="app-main flex min-h-0 min-w-0 flex-col">
          <Header status={status} stableConnection={access?.method === 'stable'} onChanged={refresh} onNavigate={navigate} onOpenSearch={() => {}} collapsed={collapsed} onToggleCollapse={() => setCollapsed(v => !v)} />
          <main className="app-main-content min-h-0 min-w-0 flex-1 overflow-hidden px-5 pb-5" data-page="connect">
            <div className="page-scroll app-content-box h-full overflow-y-auto overflow-x-hidden">
              <div className="mbx-board">
                <div className="mbx-board-head"><div><h1>手机连接 · 正式组件自检</h1><p>真实的入口、浮层、抽屉与样式；IPC 是假的。点左下角「手机连接」开始。</p></div>
                  <button type="button" className="mbx-button" onClick={() => setCollapsed(v => !v)}><Icon name="panelLeft" size={14}/>{collapsed ? '展开侧栏' : '折叠侧栏'}</button>
                  <button type="button" className="mbx-button" onClick={() => applyTheme(document.documentElement.classList.contains('dark') ? 'light' : 'dark')}><Icon name={document.documentElement.classList.contains('dark') ? 'sun' : 'moon'} size={14}/>明暗</button></div>
                <h2>场景</h2>
                <div className="mbx-actions">{(Object.keys(scenarios) as FixtureScenario[]).map(name => <button key={name} type="button" className="mbx-button" onClick={() => fixture.scenario(name)}>{scenarios[name]}</button>)}</div>
                <h2>动作</h2>
                <div className="mbx-actions">
                  <button type="button" className="mbx-button" onClick={() => fixture.pair()}>模拟手机配对</button>
                  <button type="button" className="mbx-button" onClick={() => fixture.pair('Android · Chrome', 'read')}>配对一台只读设备</button>
                  <button type="button" className="mbx-button" onClick={() => { const s = fixture.snapshot(); const live = s.devices.find(d => d.connected); if (live) fixture.online(live.id, false); }}>让在线的手机锁屏</button>
                  <button type="button" className="mbx-button" onClick={() => fixture.tunnelDown()}>让外网隧道断开</button>
                  <button type="button" className="mbx-button" onClick={() => fixture.tunnelUp()}>隧道重连（换域名）</button>
                </div>
                <div className="mbx-note">这个页面只盖住内容区，抽屉与浮层浮在它上面。</div>
              </div>
            </div>
          </main>
        </div>
      </div>
    </div>
  </CurrentConnectionProvider>;
}

createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><ToastProvider><Harness /></ToastProvider></QueryClientProvider>);
