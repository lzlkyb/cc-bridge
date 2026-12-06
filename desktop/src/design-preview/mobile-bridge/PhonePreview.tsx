import { type Dispatch } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { PhoneIcon } from './DesktopPanel';
import { PhoneSessions } from './PhoneSessions';
import { PhoneConversation } from './PhoneConversation';
import { PhoneConnection } from './PhoneConnection';
import { LAN_URL, sessions, type Model, type Action } from './model';

export function PhonePreview({ s, dispatch }: { s: Model; dispatch: Dispatch<Action> }) {
  const connected = s.paired && !s.stale && s.link === 'ready';
  const nested = ['conversation', 'device'].includes(s.phone);
  const offline = s.link !== 'ready';
  const retained = s.paired && !s.stale && s.link === 'offline';
  const entranceChanged = s.stale && ['sessions', 'conversation', 'device'].includes(s.phone);
  const unavailable = s.link === 'off' ? '电脑已停止手机连接' : s.link === 'offline' ? '电脑暂时离线' : s.link === 'starting' ? '正在连接电脑' : '暂时无法连接电脑';
  const title = s.phone === 'conversation' ? sessions[s.session].title : s.phone === 'device' ? '当前连接' : 'CC Bridge';
  const back = () => dispatch({ type: 'phone', page: s.paired && !s.stale ? 'sessions' : 'confirm' });
  const rescan = () => { dispatch({ type: 'refresh' }); dispatch({ type: 'scan' }); };
  return <section className="mb-phone-area" aria-label="手机浏览器交互预览">
    <div className="mb-preview-label"><PhoneIcon size={15} /><b>手机浏览器 · 交互设计稿</b><span>自适应预览</span></div>
    <div className="mb-phone-device"><div className="mb-phone-system"><span>09:41</span><div><svg width="16" height="12" viewBox="0 0 16 12" aria-label="蜂窝信号"><path d="M1 11V8h2v3M5 11V6h2v5M9 11V3h2v8M13 11V0h2v11" fill="currentColor" /></svg><span>5G</span><span className="mb-battery" /></div></div>
      <div className="mb-browser-bar">{s.origin === 'lan' ? <><Icon name="plug" size={12} /><span>{LAN_URL}</span><span className="mb-caption">直连</span></> : <><Icon name="lock" size={12} /><span>cc-bridge-demo.invalid</span><span className="mb-caption">示例</span></>}</div>
      <div className="mb-phone-app"><header className="mb-phone-header"><div className="mb-phone-heading">{nested && <Button size="icon" variant="ghost" aria-label="返回手机会话列表" onClick={back}><Icon name="chevronLeft" size={22} /></Button>}<img className="mb-phone-brand" src="/icon.png" width={32} height={32} alt="CC Bridge 品牌图标" /><div className="mb-brand-lockup"><strong title={title}>{title}</strong></div></div>{s.paired && <button className={'mb-phone-online ' + (connected ? 'is-good' : '')} aria-label="查看当前连接" onClick={() => dispatch({ type: 'phone', page: 'device' })}><span className="mb-dot" />{connected ? s.origin === 'lan' ? '直连' : '已连接' : '离线'}<Icon name="chevronRight" size={13} /></button>}</header>
        {retained && <div className="mb-mobile-offline" role="status"><Icon name="alertTriangle" size={17} /><span>离线 · 显示上次记录</span><button onClick={() => dispatch({ type: 'recover' })}>重试连接</button></div>}
        <div className="mb-phone-content" key={s.phone}>
          {offline && !retained ? <div className="mb-phone-state"><span className="mb-phone-state-icon"><Icon name={s.link === 'starting' ? 'refresh' : 'monitor'} size={29} /></span><h1>{unavailable}</h1><p>请确认电脑在线，并已开启手机连接。</p><Button variant="outline" disabled={s.link === 'starting'} onClick={() => dispatch({ type: s.link === 'offline' ? 'recover' : 'start' })}>{s.link === 'starting' ? '正在建立连接…' : '重试连接'}</Button></div>
          : entranceChanged ? <div className="mb-phone-state"><span className="mb-phone-state-icon"><Icon name="refresh" size={29} /></span><h1>入口地址已更换</h1><p>请从电脑侧栏「手机连接」重新扫码。</p><Button onClick={rescan}>重新扫码（演示）</Button></div>
          : s.phone === 'revoked' ? <div className="mb-phone-state"><span className="mb-phone-state-icon"><Icon name="shield" size={29} /></span><h1>此设备已断开</h1><p>电脑上的任务继续运行，重新扫码即可连接。</p><Button onClick={rescan}>重新扫码（演示）</Button></div>
          : s.phone === 'confirm' ? <div className="mb-phone-onboard mb-confirm">
            <div className="mb-confirm-intro"><span className="mb-phone-state-icon"><Icon name="monitor" size={28} /></span><h1>连接到这台电脑</h1><div className="mb-pair-computer"><b>我的电脑</b><span>Windows · CC Bridge</span></div></div>
            <div className="mb-phone-permissions"><h2>手机访问权限</h2><span><Icon name="check" size={17} />查看会话与记录</span><span><Icon name={s.permission === 'approve' ? 'check' : 'lock'} size={17} />{s.permission === 'approve' ? '允许或拒绝单次操作' : '仅查看，不提交审批'}</span><p><Icon name="shield" size={16} />密钥留在电脑，可随时撤销访问。</p></div>
            <div className="mb-confirm-actions">{(s.pairError || s.qrSeconds <= 0) && <p className="mb-pair-error" role="alert"><Icon name="alertTriangle" size={17} />{s.pairError || '二维码已过期，请重新扫码。'}</p>}{s.pairError || s.qrSeconds <= 0 ? <Button variant="outline" className="mb-full" onClick={rescan}><Icon name="refresh" size={17} />重新扫码（演示）</Button> : <Button className="mb-full" onClick={() => dispatch({ type: 'pair' })}>确认连接<Icon name="arrowRight" size={17} /></Button>}</div>
          </div>
          : s.phone === 'sessions' ? <PhoneSessions s={s} dispatch={dispatch} />
          : s.phone === 'conversation' ? <PhoneConversation key={s.session} s={s} dispatch={dispatch} />
          : <PhoneConnection s={s} dispatch={dispatch} />}
        </div>
      </div>
    </div>
  </section>;
}
