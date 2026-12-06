import { useState, type Dispatch } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Switch } from '../../components/ui/switch';
import { toast } from '../../components/ui/toast';
import { LAN_URL, type Action, type Model } from './model';

/** 连接诊断：先说同一网络入口（开关、地址、防火墙），有外网隧道时再列它的行。 */
export function DiagnosticsTab({ s, dispatch }: { s: Model; dispatch: Dispatch<Action> }) {
  const [diagnosing, setDiagnosing] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const tunnel = s.tunnel && s.link !== 'off';
  const tunnelRows: Array<[string, string]> = [
    ['隧道指向', '127.0.0.1:7824 · 仅手机接口'],
    ['外网入口', 'Quick Tunnel · 无邮箱验证'],
    ['隧道协议', s.link === 'starting' ? '正在协商…' : 'QUIC · 已重试 1 次'],
    ['VPN 状态', 'Split tunnel · 已开启'],
    ['手机蜂窝网', s.link === 'error' ? '暂不可达，请检查网络' : '示例检测通过'],
  ];
  const rows: Array<[string, string]> = [
    ...(tunnel ? tunnelRows.slice(0, 3) : []),
    ['局域网入口', s.lanEnabled ? '0.0.0.0:7825 · 仅手机接口' : '已关闭'],
    ...(tunnel ? tunnelRows.slice(3) : []),
    ['地址有效期', '本次运行期间'],
  ];
  return <>
    <div className="mb-section-heading"><h3>连接诊断</h3><span className="mb-tag">示例诊断数据</span></div>
    <p className="mb-muted mb-diagnostic-intro">先确认电脑入口，再检查手机网络；不自动修改系统路由。</p>
    <div className="mb-settings-row mb-lan-row"><div><label>允许同一网络直连</label><p>手机与电脑在同一 Wi-Fi 或局域网时不经过外网，连接更快</p></div><Switch checked={s.lanEnabled} onChange={value => dispatch({ type: 'lan', value })} ariaLabel="允许同一网络直连"/></div>
    <dl className="mb-diagnostics">
      {rows.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
      <div><dt>局域网地址</dt><dd>{s.lanEnabled ? LAN_URL : '—'}</dd></div>
      <div><dt>防火墙</dt><dd>
        {!s.lanEnabled ? '—' : s.lanBlocked ? <><span className="is-warn">未放行 · 手机连不上</span><Button size="sm" className="mb-diagnostic-action" isLoading={allowing} loadingText="放行中…" onClick={() => { setAllowing(true); setTimeout(() => { setAllowing(false); dispatch({ type: 'allow-port' }); toast('已在防火墙放行局域网端口'); }, 900); }}><Icon name="shield" size={13}/>放行</Button></> : '已放行'}
      </dd></div>
    </dl>
    <Button variant="outline" size="sm" isLoading={diagnosing} loadingText="检测中…" onClick={() => { setDiagnosing(true); setTimeout(() => { setDiagnosing(false); toast(s.link === 'error' || s.lanBlocked ? '示例检测：入口不可达，请检查网络' : '示例检测完成，入口可用', s.link === 'error' || s.lanBlocked ? 'warning' : 'success'); }, 750); }}><Icon name="refresh" size={14}/>重新检测</Button>
    <details className="mb-diagnostic-detail"><summary>高级配置<Icon name="chevronDown" size={14}/></summary><p>外网使用临时地址，无需注册域名。固定域名接入保留为后续可选升级。</p><p>同一网络直连为明文 HTTP，仅限局域网内使用；设备令牌可在「已配对设备」中随时撤销。</p></details>
  </>;
}
