import { useLayoutEffect, useRef, useState, type Dispatch } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { toast } from '../../components/ui/toast';
import qr from './demo-qr.svg?raw';
import { DiagnosticsTab } from './DiagnosticsTab';
import { LAN_URL, type Model, type Action } from './model';
export function PhoneIcon({ size = 18 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M10 5h4M11 18.5h2"/></svg>;
}
export function DesktopPanel({ s, dispatch, onClose, initialTab = 'pair' }: { s: Model; dispatch: Dispatch<Action>; onClose: () => void; initialTab?: string }) {
  const [tab, setTab] = useState(initialTab);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    // The popover action unmounts on navigation, so the new panel must receive its keyboard focus.
    panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, []);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const ready = s.link === 'ready';
  // No tunnel and no LAN listener: nothing a phone could reach, so there is no QR to show.
  const noEntrance = ready && !s.tunnel && !s.lanEnabled;
  const status = s.link === 'off' ? '未开启' : s.link === 'starting' ? '正在建立入口' : s.link === 'error' ? '入口不可达' : s.link === 'offline' ? '电脑离线' : s.paired ? (s.stale ? '手机需重新扫码' : '手机已连接') : '等待手机扫码';
  const revoke = () => { dispatch({ type: 'revoke' }); setConfirmRevoke(false); toast('已撤销 iPhone 的访问权限'); };
  return <aside ref={panel} className="mb-drawer modal-surface" aria-label="手机连接面板">
    <div className="mb-drawer-head"><div className="mb-heading"><span className="title-chip"><PhoneIcon/></span><div><h2>手机连接</h2><p>扫码打开浏览器，随时查看进度与审批</p></div></div><Button size="icon" variant="ghost" aria-label="关闭手机连接面板" title="关闭面板，连接仍保留" onClick={onClose}><Icon name="close" size={18}/></Button></div>
    <div className="mb-tabs" role="tablist" aria-label="手机连接设置">{[['pair','扫码连接'],['devices',`已配对设备${s.paired ? ' · 1' : ''}`],['diagnostics','连接诊断']].map(([id,label]) => <button key={id} role="tab" id={`desktop-tab-${id}`} aria-controls={`desktop-panel-${id}`} aria-selected={tab===id} tabIndex={tab===id?0:-1} onKeyDown={e=>{ if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return; e.preventDefault();const ids=['pair','devices','diagnostics']; const i=e.key==='Home'?0:e.key==='End'?2:(ids.indexOf(tab)+(e.key==='ArrowRight'?1:2))%3;setTab(ids[i]);requestAnimationFrame(()=>document.getElementById(`desktop-tab-${ids[i]}`)?.focus()); }} onClick={()=>setTab(id)}>{label}</button>)}</div>
    <div className="mb-drawer-scroll" role="tabpanel" id={`desktop-panel-${tab}`} aria-labelledby={`desktop-tab-${tab}`}>
      <div className="mb-link-summary"><span className={`mb-status ${ready&&!s.stale?'is-good':s.link==='error'?'is-bad':ready?'is-warn':''}`}><span className="mb-dot"/>{status}</span><span className="mb-caption">{!ready ? '临时地址 · 本次运行有效' : s.tunnel ? '外网 + 同一网络' : '仅同一网络可用'}</span></div>
      {tab==='pair' && <>
        {s.link==='off' || s.link==='starting' ? <div className="mb-setup"><span className="mb-feature-icon"><PhoneIcon size={32}/></span><h3>把正在进行的工作带到手机</h3><p>手机无需安装 App，也不用配置 VPN。<br/>扫码后核对这台电脑并确认一次，即可查看会话、处理待审批操作。</p><Button onClick={()=>dispatch({type:'start'})} isLoading={s.link==='starting'} loadingText="正在建立安全入口…"><PhoneIcon size={16}/>开启手机连接</Button><p className="mb-caption mb-setup-note">预览中的连接为本地模拟。</p></div>
          : s.link==='error' ? <div className="mb-state-block"><Icon name="alertTriangle" size={32}/><h3>手机入口暂时无法访问</h3><p>请检查当前网络，然后重新检测。<br/>这不会中断电脑上的 SSH 连接和远端任务。</p><Button onClick={()=>dispatch({type:'start'})}><Icon name="refresh" size={15}/>重试建立入口</Button><Button variant="ghost" size="sm" onClick={()=>setTab('diagnostics')}>查看诊断信息</Button></div>
          : s.link==='offline' ? <div className="mb-state-block"><Icon name="monitor" size={32}/><h3>电脑当前离线</h3><p>示例：电脑休眠后，手机无法访问桥。<br/>远端任务可能仍在继续运行。</p><Button onClick={()=>dispatch({type:'recover'})}>模拟电脑恢复在线</Button></div>
          : noEntrance ? <div className="mb-state-block"><Icon name="plug" size={32}/><h3>没有可用的入口</h3><p>没有外网隧道时，需要开启「允许同一网络直连」，同一 Wi-Fi 下的手机才能扫码连接。</p><Button onClick={()=>dispatch({type:'lan',value:true})}>开启同一网络直连</Button></div>
          : <>
            {s.lanBlocked&&s.lanEnabled&&!s.tunnel&&<div className="mb-inline-confirm" role="alert"><b className="is-warn">防火墙未放行：同一网络的手机连不上这台电脑。</b><div><Button size="sm" variant="outline" onClick={()=>setTab('diagnostics')}>去放行</Button></div></div>}
            <div className="mb-pair-grid"><div className="mb-qr-column"><div className={`mb-qr ${s.qrSeconds===0?'is-expired':''}`}><div dangerouslySetInnerHTML={{__html:qr}}/>{s.qrSeconds===0&&<div className="mb-qr-expired"><Icon name="clock" size={24}/><b>二维码已过期</b><Button size="sm" onClick={()=>dispatch({type:'refresh'})}>刷新二维码</Button></div>}</div><div className="mb-qr-meta"><span aria-live="off">{s.qrSeconds>0?`${s.qrSeconds} 秒后过期`:'等待刷新'}</span><Button size="sm" variant="ghost" onClick={()=>{dispatch({type:'refresh'});toast('配对码已更新；已连接设备不受影响');}} aria-label="刷新配对二维码"><Icon name="refresh" size={13}/>刷新</Button></div><small>示例二维码，不提供真实连接</small></div>
            <div className="mb-pair-steps"><h3>用手机相机扫码</h3><p className="mb-muted">浏览器打开后，按提示完成连接。</p><ol><li><b>确认这台电脑</b><span>核对设备名称与访问权限，无需邮箱或账号</span></li><li><b>查看会话与审批</b><span>沿用电脑已建立的远端连接</span></li></ol><Button size="sm" variant="outline" data-testid="simulate-scan" onClick={()=>{dispatch({type:'scan'});toast(s.paired&&!s.stale?'这台手机已配对，直接进入会话':s.stale?'入口已更换：手机需重新核对并确认连接':'已在右侧手机预览打开配对页');}}>模拟手机扫码<Icon name="arrowRight" size={14}/></Button></div></div>
            <div className="mb-settings-row"><div><label htmlFor="device-permission">新设备访问权限</label><p>仅影响下一次配对，已有设备权限不变</p></div><select id="device-permission" value={s.permission} onChange={e=>dispatch({type:'permission',value:e.target.value as 'approve'|'read'})}><option value="approve">查看记录 + 审批</option><option value="read">仅查看记录</option></select></div>
            <div className="mb-security-note"><Icon name="shield" size={16}/><span>手机不会获得 SSH 私钥或 VPN 配置；审批操作记录在桥的审计中。</span></div>
            <div className="mb-address-list">{s.tunnel?<><div className="mb-address"><Icon name="external" size={14}/><span title="示例域名">preview-{s.entranceGeneration}.trycloudflare.com</span><span className="mb-caption">外网 · 示例地址</span></div><p className="mb-caption mb-address-help">临时地址，重启后会改变；届时已配对的手机需要重新扫码并再确认一次。</p></>:<p className="mb-caption mb-address-help">外网入口建立后，手机在外出时也能访问。现在只有同一网络下的手机可以连接。</p>}{s.lanEnabled?<><div className="mb-address"><Icon name="plug" size={14}/><span>{LAN_URL}</span><span className={`mb-caption ${s.lanBlocked?'is-warn':''}`}>{s.lanBlocked?'防火墙未放行':s.tunnel?'同一网络 · 更快':'仅同一网络可用'}</span></div><p className="mb-caption mb-address-help">手机与电脑连同一个 Wi-Fi 或局域网时使用，不经过外网。</p></>:null}</div>
          </>}
      </>}
      {tab==='devices'&&<><div className="mb-section-heading"><h3>已配对设备</h3><span className="mb-caption">{s.paired?'1 台设备':'暂无设备'}</span></div>{s.paired?<><div className="mb-device-row"><span className="mb-device-icon"><PhoneIcon size={24}/></span><div><b>iPhone · Safari</b><p className={s.stale?'is-warn':''}>尾号 A7F2 · {s.stale?'入口已更换 · 需重新扫码':ready?'刚刚活跃':'当前未连接'}</p><span className="mb-tag">{s.devicePermission==='approve'?'查看记录 + 审批':'仅查看记录'}</span></div><Button size="sm" variant="ghost" className="mb-danger-text" onClick={()=>setConfirmRevoke(true)}>撤销访问</Button></div>{confirmRevoke&&<div className="mb-inline-confirm" role="group" aria-label="确认撤销设备"><b>撤销后，这台手机需要重新配对。</b><div><Button size="sm" variant="outline" onClick={()=>setConfirmRevoke(false)}>取消</Button><Button size="sm" variant="destructive" onClick={revoke}>确认撤销</Button></div></div>}{s.stale&&<div className="mb-inline-confirm" role="status"><b>入口地址已更换，这台手机需要重新扫码；确认一次即可恢复。</b><div><Button size="sm" variant="outline" onClick={()=>setTab('pair')}>去扫码连接</Button></div></div>}</>:<div className="mb-empty"><PhoneIcon size={30}/><b>还没有配对的手机</b><p>扫码完成配对后，可在这里查看和撤销访问权限。</p><Button size="sm" variant="outline" onClick={()=>setTab('pair')}>去扫码连接</Button></div>}<p className="mb-caption mb-device-help">7 天内有活动会自动续期。撤销设备不会停止远端任务。</p><div className="mb-section-heading"><h3>最近活动</h3><span className="mb-caption">示例审计</span></div><ul className="mb-audit">{s.audit.length?s.audit.slice(0,5).map((line,i)=><li key={i}><Icon name="check" size={14}/><span>{line}</span><small>刚刚</small></li>):<li className="mb-muted">配对与审批后，活动会显示在这里。</li>}</ul></>}
      {tab==='diagnostics'&&<DiagnosticsTab s={s} dispatch={dispatch}/>}
    </div>
    <div className="mb-drawer-foot">{confirmStop?<div className="mb-stop-confirm"><span>停止后，所有手机立即断开。</span><Button size="sm" variant="ghost" onClick={()=>setConfirmStop(false)}>取消</Button><Button size="sm" variant="destructive" onClick={()=>{dispatch({type:'stop'});setConfirmStop(false);toast('手机连接已停止，远端任务不受影响');}}>确认停止</Button></div>:<><span className="mb-caption"><Icon name="info" size={14}/>关闭此面板，连接仍会继续</span>{s.link!=='off'&&<Button variant="outline" size="sm" className="mb-danger-text" onClick={()=>setConfirmStop(true)}><Icon name="power" size={14}/>停止手机连接</Button>}</>}</div>
  </aside>;
}
