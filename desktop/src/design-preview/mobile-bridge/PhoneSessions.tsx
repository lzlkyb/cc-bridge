import { useState, type Dispatch } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { sessions, type Action, type Model } from './model';

export function PhoneSessions({ s, dispatch }: { s: Model; dispatch: Dispatch<Action> }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const pending = s.approval === 'pending' || s.approval === 'approving';
  const query = search.trim().toLocaleLowerCase();
  const filtered = sessions.map((session, index) => ({ ...session, index })).filter(session => {
    const matches = [session.title, session.server, session.cwd].some(value => value.toLocaleLowerCase().includes(query));
    return matches && (filter === 'all' || (filter === 'pending' ? session.index === 0 && pending : session.index !== 0 || !pending));
  });
  return <div className="mb-phone-sessions">
    <div className="mb-phone-section-title"><h1>会话</h1><p><Icon name="monitor" size={14} />我的电脑 · {s.sessionFeed === 'loading' ? '同步中' : (s.sessionFeed === 'empty' ? 0 : sessions.length) + ' 个'}</p></div>
    {s.sessionFeed === 'loading' ? <div className="mb-feed-loading" aria-busy="true" aria-label="正在加载会话">
      {[0, 1].map(index => <div className="mb-session-skeleton" key={index}><span /><div><i /><i /></div></div>)}
      <p role="status">正在同步电脑上的会话…</p><Button variant="outline" onClick={() => dispatch({ type: 'sessions-ready' })}>重新加载</Button>
    </div> : s.sessionFeed === 'empty' ? <div className="mb-inline-empty"><span className="mb-phone-state-icon"><Icon name="terminal" size={26} /></span><h2>电脑上还没有会话</h2><p>在电脑端打开终端会话后，即可在此查看。</p><Button variant="outline" onClick={() => dispatch({ type: 'sessions-ready' })}><Icon name="refresh" size={16} />刷新会话</Button></div> : <>
      <label className="mb-phone-search"><Icon name="search" size={19} /><input aria-label="搜索手机会话" placeholder="搜索名称、服务器或目录" value={search} onChange={event => setSearch(event.target.value)} autoComplete="off" spellCheck={false} />{search && <button aria-label="清空搜索" onClick={() => setSearch('')}><Icon name="close" size={16} /></button>}</label>
      <div className="mb-session-filters" role="group" aria-label="筛选会话">{[{ value: 'all', label: '全部', count: 2 }, { value: 'pending', label: '待审批', count: pending ? 1 : 0 }, { value: 'running', label: '进行中', count: pending ? 1 : 2 }].map(item => <button key={item.value} aria-pressed={filter === item.value} onClick={() => setFilter(item.value)}>{item.label}<span>{item.count}</span></button>)}</div>
      <div className="mb-session-list" aria-live="polite">{filtered.map(session => <button className="mb-session-row" key={session.title} onClick={() => dispatch({ type: 'open-session', index: session.index })}>
        <span className="mb-session-symbol"><Icon name="terminal" size={21} /></span><span className="mb-session-copy"><span className="mb-session-row-title"><b>{session.title}</b><time>{session.index === 0 ? '刚刚' : '2 分钟前'}</time></span><small>{session.server}</small><code>{session.cwd}</code><span className={'mb-session-state ' + (session.index === 0 && pending ? 'is-warn' : '')}><Icon name={session.index === 0 && pending ? 'shield' : s.approval === 'denied' && session.index === 0 ? 'ban' : 'activity'} size={13} />{session.index === 0 ? pending ? '等待你的确认' : s.approval === 'denied' ? '本次操作已拒绝' : '继续处理中' : '正在整理结果'}</span></span><Icon name="chevronRight" size={17} />
      </button>)}{filtered.length === 0 && <div className="mb-search-empty"><Icon name="search" size={25} /><h2>{query ? '没有找到匹配的会话' : '当前没有这类会话'}</h2><p>{query ? '换个名称、服务器或目录试试。' : '会话状态更新后会显示在这里。'}</p><Button variant="outline" onClick={() => { setSearch(''); setFilter('all'); }}>查看全部会话</Button></div>}</div>
    </>}
  </div>;
}
