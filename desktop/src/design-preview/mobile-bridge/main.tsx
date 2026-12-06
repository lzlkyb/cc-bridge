import { useEffect, useReducer, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SideNav, visibleNav } from '../../components/layout/SideNav';
import { Header } from '../../components/layout/Header';
import { ConnectTab } from '../../components/tabs/ConnectTab';
import { Icon } from '../../components/ui/icon';
import { ToastProvider, toast } from '../../components/ui/toast';
import { applyTheme } from '../../lib/theme';
import { CurrentConnectionProvider } from '../../hooks/useCurrentConnection';
import { useStableConnectSnapshot } from '../../hooks/useStableConnectSnapshot';
import { currentConnection } from '../../lib/connectionAccess';
import { status as sampleStatus, resetPreviewConnections } from '../quick-connect/mock';
import { DesktopPanel } from './DesktopPanel';
import { SidebarPhone } from './SidebarPhone';
import { PhonePreview } from './PhonePreview';
import { initialModel, reducer, scenarioNames, type Scenario } from './model';
import '../../index.css';
import '../../interaction-refinements.css';
import '../../appearance.css';
import '../../connection-access.css';
import './preview.css';
import './sidebar-phone.css';
import './phone-preview.css';
const query = new URLSearchParams(location.search);
declare const __MOBILE_PREVIEW_VERSION__: string;
applyTheme(query.get('theme')==='dark'?'dark':'light');
document.documentElement.dataset.uiStyle=query.get('style')==='classic'?'classic':'glass';
resetPreviewConnections(false,'returning');
// The fixture is isolated; show the version and components from this checkout, not an older preview's version.
Object.assign(sampleStatus,{version:__MOBILE_PREVIEW_VERSION__,deviceName:'我的电脑'});
const client = new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false,staleTime:Infinity}}});
client.setQueryData(['status'],{...sampleStatus});
function Preview() {
  const requested=query.get('scenario') as Scenario;
  const [s,dispatch]=useReducer(reducer,initialModel(requested in scenarioNames?requested:'ready'));
  const [scenario,setScenario]=useState<Scenario>(requested in scenarioNames?requested:'ready');
  const [revision,setRevision]=useState(0);
  const [open,setOpen]=useState(query.get('current')!=='true' && query.get('panel')==='manage');
  const [quickOpen,setQuickOpen]=useState(query.get('current')!=='true' && query.get('panel')==='qr');
  const [proposal,setProposal]=useState(query.get('current')!=='true');
  const [layout,setLayout]=useState(query.get('layout')||(innerWidth<820?'phone':'both'));
  const [collapsed,setCollapsed]=useState(innerWidth<1100);
  const [style,setStyle]=useState(document.documentElement.dataset.uiStyle);
  const [dark,setDark]=useState(document.documentElement.classList.contains('dark'));
  const [clean,setClean]=useState(query.has('clean'));
  const [ip,setIp]=useState(sampleStatus.lanIps[0]);
  const [status,setStatus]=useState({...sampleStatus});
  const snapshot=useStableConnectSnapshot(status);
  const access=currentConnection(status,snapshot.data);
  const refresh=()=>{setStatus({...sampleStatus});client.setQueryData(['status'],{...sampleStatus});};
  useEffect(()=>{if(s.link!=='starting')return;const id=setTimeout(()=>dispatch({type:'ready'}),1000);return()=>clearTimeout(id);},[s.link]);
  useEffect(()=>{if(s.approval!=='approving')return;const id=setTimeout(()=>dispatch({type:'allowed'}),700);return()=>clearTimeout(id);},[s.approval]);
  // With no email gate, announcing each new pairing on the desktop is how an unexpected device becomes visible.
  const noticed=useRef(0);
  useEffect(()=>{if(s.pairNotice>noticed.current)toast('iPhone · Safari 已确认连接：查看记录 + 审批');noticed.current=s.pairNotice;},[s.pairNotice]);
  useEffect(()=>{const id=setInterval(()=>dispatch({type:'tick'}),1000);return()=>clearInterval(id);},[]);
  useEffect(()=>{
    const theme=(e:Event)=>setDark((e as CustomEvent).detail==='dark');
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){if(quickOpen || open){setQuickOpen(false);setOpen(false);document.querySelector<HTMLButtonElement>('.mb-sidebar-entry')?.focus();}else if(clean)setClean(false);}if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();setProposal(true);setOpen(false);setQuickOpen(true);toast('已定位手机连接');}};
    window.addEventListener('themechange',theme);window.addEventListener('keydown',key);
    return()=>{window.removeEventListener('themechange',theme);window.removeEventListener('keydown',key);};
  },[clean,open,quickOpen]);
  useEffect(()=>{Object.assign(window,{mobileBridgePreview:{state:s,dispatch,version:__MOBILE_PREVIEW_VERSION__}});},[s]);
  const reset=(next:Scenario)=>{setScenario(next);setRevision(v=>v+1);dispatch({type:'scenario',scenario:next});setProposal(true);setOpen(false);setQuickOpen(true);};
  const showQuick=()=>{setProposal(true);setOpen(false);setQuickOpen(true);};
  const navigate=(tab:string)=>{setQuickOpen(false);if(tab==='connect'){setOpen(false);return;}toast('此稿聚焦手机连接；其他工作区继续使用正式软件中的原有功能。');};
  return <CurrentConnectionProvider access={access}><div className="mb-review" data-layout={layout} data-clean={clean||undefined}>
    {!clean&&<header className="mb-reviewbar"><div className="mb-review-title"><strong>手机连接</strong><span>手机 UI 升级稿 · 原生尺寸 · 示例数据</span></div><div className="mb-review-controls">
      <div className="mb-segment" aria-label="界面对照"><button aria-pressed={!proposal} onClick={()=>{setProposal(false);setOpen(false);setQuickOpen(false);setLayout('desktop');}}>当前界面</button><button aria-pressed={proposal} onClick={showQuick}>加入手机连接</button></div>
      <select aria-label="预览布局" value={layout} onChange={e=>setLayout(e.target.value)}><option value="both">双端联动</option><option value="desktop">仅电脑</option><option value="phone">仅手机</option></select>
      <select aria-label="演示场景" value={scenario} onChange={e=>reset(e.target.value as Scenario)}>{Object.entries(scenarioNames).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>
      {s.phone==='conversation'&&s.link==='ready'&&<button onClick={()=>dispatch({type:'message'})}><Icon name="message" size={14}/>模拟新消息</button>}
      <button aria-label="切换界面材质" onClick={()=>{const next=style==='glass'?'classic':'glass';setStyle(next);document.documentElement.dataset.uiStyle=next;}}><Icon name="palette" size={14}/>{style==='glass'?'柔光玻璃':'经典实色'}</button>
      <button aria-label="切换明暗主题" onClick={()=>applyTheme(dark?'light':'dark')}><Icon name={dark?'sun':'moon'} size={14}/>{dark?'深色':'浅色'}</button>
      <button aria-label="重置演示" onClick={()=>reset('ready')}><Icon name="refresh" size={14}/></button><button onClick={()=>setClean(true)} title="隐藏评审栏，按 Esc 恢复"><Icon name="expand" size={14}/><span>纯净预览</span></button>
    </div></header>}
    <div className="mb-stage"><div className="mb-computer app-boot-fade flex min-h-0 flex-col overflow-hidden bg-background text-foreground"><div className="app-shell">
      <SideNav activeTab="connect" onNavigate={navigate} navItems={visibleNav(status.relayEnabled)} unreadCount={0} status={status} collapsed={collapsed}/>
      {proposal&&<SidebarPhone s={s} dispatch={dispatch} open={quickOpen} collapsed={collapsed} onToggle={()=>{setOpen(false);setQuickOpen(v=>!v);}} onDismiss={()=>setQuickOpen(false)} onManage={()=>{setQuickOpen(false);setOpen(true);}}/>}
      <div className="app-main mb-desktop-main flex min-h-0 min-w-0 flex-col"><Header status={status} onChanged={refresh} onNavigate={navigate} onOpenSearch={showQuick} collapsed={collapsed} onToggleCollapse={()=>setCollapsed(v=>!v)}/>
        <main className="app-main-content flex min-h-0 flex-1 flex-col overflow-hidden" data-page="connect"><div className="page-scroll min-h-0 flex-1 overflow-y-auto" data-page-panel><div className="app-content-box">
          <ConnectTab status={status} onRefresh={refresh} selectedIp={ip} onSelectIp={setIp} ipResolvedByUser={false} onSedResolved={()=>{}} onNavigate={navigate}/>
        </div></div></main>
        {proposal&&open&&<DesktopPanel key={revision} initialTab="devices" s={s} dispatch={dispatch} onClose={()=>{setOpen(false);document.querySelector<HTMLButtonElement>('.mb-sidebar-entry')?.focus();}}/>}
      </div>
    </div></div><PhonePreview key={revision} s={s} dispatch={dispatch}/></div>
    {clean&&<button className="mb-exit-clean" onClick={()=>setClean(false)} aria-label="恢复评审栏"><Icon name="sliders" size={16}/>评审工具</button>}
  </div></CurrentConnectionProvider>;
}
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><ToastProvider><Preview/></ToastProvider></QueryClientProvider>);
