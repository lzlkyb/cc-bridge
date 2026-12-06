import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { PhoneIcon } from './DesktopPanel';
import { type Action, type Model } from './model';

export function PhoneConnection({ s, dispatch }: { s: Model; dispatch: Dispatch<Action> }) {
  const [confirmExit, setConfirmExit] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!confirmExit) return;
    cancelRef.current?.focus();
    const trigger = triggerRef.current;
    return () => trigger?.focus();
  }, [confirmExit]);
  const trapFocus = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') { event.stopPropagation(); setConfirmExit(false); }
    if (event.key !== 'Tab') return;
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button');
    const target = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
    if (document.activeElement === target) { event.preventDefault(); (event.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus(); }
  };
  const direct = s.origin === 'lan';
  return <div className="mb-phone-device-info">
    <div className="mb-connection-details"><div className="mb-connection-intro"><span className="mb-phone-state-icon"><Icon name="monitor" size={25} /></span><div><h1>我的电脑</h1><p>{s.link === 'ready' ? 'Windows · 已连接' : 'Windows · 暂时离线'}</p></div></div>
    <section className="mb-connection-section" aria-label="连接信息"><dl><div><dt>连接方式</dt><dd><span className="mb-connection-value"><Icon name={direct ? 'plug' : 'external'} size={14} />{direct ? '同一网络直连' : '外网连接'}</span></dd></div><div><dt>此设备</dt><dd>iPhone · Safari</dd></div><div><dt>访问权限</dt><dd>{s.devicePermission === 'approve' ? '查看与单次审批' : '仅查看记录'}</dd></div><div><dt>有效期</dt><dd>7 天 · 自动续期</dd></div></dl></section></div>
    <div className="mb-connection-controls">{s.tunnel && s.lanEnabled && !direct && <section className="mb-direct-section" aria-label="切换连接方式">{s.handoffError && <p role="alert" className="mb-handoff-error"><Icon name="alertTriangle" size={16} />直连失败，仍在使用外网。</p>}<div className={s.handoffError ? "mb-direct-actions" : ""}><Button variant="outline" className="mb-full" disabled={s.link !== 'ready'} onClick={() => dispatch({ type: 'handoff' })}><Icon name="plug" size={17} />{s.handoffError ? '重试直连' : '切换为同一网络直连'}</Button>{s.handoffError ? <button className="mb-text-button" onClick={() => dispatch({ type: 'dismiss-handoff' })}>继续使用外网</button> : null}</div>{!s.handoffError && <p>手机与电脑需在同一 Wi-Fi。</p>}</section>}
    {direct && <p className="mb-direct-success" role="status"><Icon name="check" size={16} />当前通过同一网络直连访问。</p>}
    <div className="mb-connection-security"><Icon name="shield" size={17} /><p>密钥留在电脑，可随时撤销访问。</p></div>
    <button ref={triggerRef} className="mb-mobile-logout" onClick={() => setConfirmExit(true)}><Icon name="power" size={17} />退出此设备</button></div>
    {confirmExit && <div className="mb-mobile-dialog-backdrop" onClick={event => { if (event.target === event.currentTarget) setConfirmExit(false); }}><section className="mb-mobile-dialog" role="alertdialog" aria-modal="true" aria-labelledby="mobile-exit-title" aria-describedby="mobile-exit-description" onKeyDown={trapFocus}><span className="mb-dialog-symbol"><PhoneIcon size={25} /></span><h2 id="mobile-exit-title">退出当前设备？</h2><p id="mobile-exit-description">电脑任务继续运行。此手机再次访问需重新扫码。</p><div><button ref={cancelRef} onClick={() => setConfirmExit(false)}>保留连接</button><Button variant="destructive" onClick={() => dispatch({ type: 'logout' })}>确认退出</Button></div></section></div>}
  </div>;
}
