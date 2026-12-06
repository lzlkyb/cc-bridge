import { useEffect, useLayoutEffect, useRef, useState, type Dispatch } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { toast } from '../../components/ui/toast';
import { type Model, type Action } from './model';
import qr from './demo-qr.svg?raw';

function QrIcon() {
  return <svg className="app-side-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="3" y="15" width="6" height="6" rx="1"/><path d="M15 15h3v3h3v3h-6v-3M21 15v-3M12 3v3M3 12h3M12 9v6M9 12h6M12 21v-3"/></svg>;
}

export function SidebarPhone({ s, dispatch, open, collapsed, onToggle, onDismiss, onManage }: {
  s: Model; dispatch: Dispatch<Action>; open: boolean; collapsed: boolean;
  onToggle: () => void; onDismiss: () => void; onManage: () => void;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [computer, setComputer] = useState<HTMLElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 208, bottom: 54, maxHeight: 720, width: 320 });
  // Mount only the proposed tool in the real footer, preserving the production SideNav and shortcut order.
  useLayoutEffect(() => {
    const shell = document.querySelector<HTMLElement>('.mb-computer');
    const foot = shell?.querySelector('.app-side-foot');
    if (!shell || !foot) return;
    const slot = document.createElement('div');
    slot.className = 'mb-sidebar-slot';
    foot.prepend(slot); setHost(slot); setComputer(shell);
    return () => slot.remove();
  }, []);
  useLayoutEffect(() => {
    if (!open || !host || !computer) return;
    const place = () => {
      const bounds = computer.getBoundingClientRect();
      const nav = host.closest('.app-side')!.getBoundingClientRect();
      const button = trigger.current!.getBoundingClientRect();
      if (!bounds.width) return;
      const left = nav.right - bounds.left + 8;
      setPosition({ left, bottom: Math.max(12, bounds.bottom - button.bottom), maxHeight: Math.max(180, bounds.height - 76), width: Math.min(320, bounds.width - left - 12) });
    };
    const observer = new ResizeObserver(place); observer.observe(computer); observer.observe(host.closest('.app-side')!);
    place(); panel.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => observer.disconnect();
  }, [open, host, computer, collapsed]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) onDismiss();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, onDismiss]);
  const dismiss = () => { onDismiss(); trigger.current?.focus(); };
  // A paired device only counts as connected on the live entrance; after a restart it has to scan again.
  const live = s.link === 'ready' && s.paired && !s.stale;
  const status = s.link === 'off' ? '未开启' : s.link === 'starting' ? '正在建立入口' : s.link === 'error' ? '入口不可达' : s.link === 'offline' ? '电脑离线' : s.paired ? (s.stale ? '手机需重新扫码' : '1 台手机已连接') : '等待扫码';
  const tone = s.link === 'error' || s.link === 'offline' || (s.link === 'ready' && s.stale) ? 'is-warn' : live ? 'is-good' : '';
  return <>
    {host && createPortal(<button ref={trigger} type="button" className="app-side-item mb-sidebar-entry" aria-label="手机连接" title={collapsed ? `手机连接 · ${status}` : undefined} aria-expanded={open} aria-controls={open ? 'mobile-quick-panel' : undefined} aria-haspopup="dialog" onClick={onToggle}><QrIcon/><span className="app-side-label">手机连接</span>{s.link !== 'off' && <span className={`mb-sidebar-indicator ${tone}`} aria-label={status}>{live ? '1' : <span className="mb-dot"/>}</span>}</button>, host)}
    {computer && open && createPortal(<div ref={panel} id="mobile-quick-panel" role="dialog" aria-modal="false" aria-labelledby="mobile-quick-title" className="mb-quick-panel" style={position} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); dismiss(); } }}>
      <div className="mb-quick-head"><div><h2 id="mobile-quick-title">手机连接</h2><span className={`mb-status ${tone}`}><span className="mb-dot"/>{status}</span></div><Button size="icon" variant="ghost" aria-label="关闭扫码浮层" onClick={dismiss}><Icon name="close" size={17}/></Button></div>
      {s.link === 'off' || s.link === 'starting' ? <div className="mb-quick-setup"><h3>把工作进度带到手机</h3><p>手机无需安装 App，可查看记录与处理审批。<br/>扫码后核对电脑并确认一次即可，不需要邮箱或账号。</p><Button className="mb-full" onClick={() => dispatch({ type: 'start' })} isLoading={s.link === 'starting'} loadingText="正在建立入口…">开启手机连接</Button><p className="mb-caption mb-quick-disclosure">连接为本地模拟，不建立真实隧道。</p></div>
      : s.link === 'error' || s.link === 'offline' ? <div className="mb-quick-error"><Icon name="alertTriangle" size={28}/><h3>{s.link === 'error' ? '手机入口暂时无法访问' : '电脑当前离线'}</h3><p>请检查网络或恢复电脑在线。<br/>远端任务可能仍在继续运行。</p><Button onClick={() => dispatch({ type: s.link === 'offline' ? 'recover' : 'start' })}>{s.link === 'offline' ? '模拟恢复在线' : '重试建立入口'}</Button></div>
      : !s.tunnel&&!s.lanEnabled ? <div className="mb-quick-error"><Icon name="plug" size={28}/><h3>没有可用的入口</h3><p>没有外网隧道时，需要开启「允许同一网络直连」，<br/>同一 Wi-Fi 下的手机才能扫码连接。</p><Button onClick={() => dispatch({ type: 'lan', value: true })}>开启同一网络直连</Button></div>
      : <><p className="mb-quick-intro">使用手机相机扫码，无需安装 App</p><div className="mb-qr-column mb-quick-qr"><div className={`mb-qr ${s.qrSeconds === 0 ? 'is-expired' : ''}`}><div dangerouslySetInnerHTML={{ __html: qr }}/>{s.qrSeconds === 0 && <div className="mb-qr-expired"><Icon name="clock" size={24}/><b>二维码已过期</b><Button size="sm" onClick={() => dispatch({ type: 'refresh' })}>刷新二维码</Button></div>}</div><div className="mb-qr-meta"><span>{s.qrSeconds > 0 ? `${s.qrSeconds} 秒后过期` : '等待刷新'}</span><Button size="sm" variant="ghost" aria-label="刷新配对二维码" onClick={() => dispatch({ type: 'refresh' })}><Icon name="refresh" size={13}/>刷新</Button></div><small>示例二维码，不提供真实连接</small></div>{s.tunnel ? null : <p className={`mb-quick-scope ${s.lanBlocked ? 'is-warn' : ''}`}><Icon name={s.lanBlocked ? 'alertTriangle' : 'info'} size={13}/><span>{s.lanBlocked ? '防火墙未放行，手机连不上。到「管理设备与权限」里放行。' : '当前仅同一网络可用：手机需与电脑连同一个 Wi-Fi。'}</span></p>}<Button className="mb-full mb-quick-scan" variant="outline" size="sm" data-testid="quick-simulate-scan" onClick={() => { dispatch({ type: 'scan' }); toast('已在手机预览打开连接页'); }}>模拟手机扫码<Icon name="arrowRight" size={14}/></Button></>}
      <button type="button" className="mb-quick-manage" onClick={onManage}><Icon name="settings" size={15}/>管理设备与权限<Icon name="chevronRight" size={15}/></button>
    </div>, computer)}
  </>;
}
