import { useLayoutEffect, useRef, useState, type Dispatch } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { sessions, type Action, type Model } from './model';

const command = 'git diff --stat';
const earlierCommand = 'git diff --name-only --diff-filter=ACMR origin/main...HEAD -- src/main/java/nc/impl/patch sql/upgrade';

function Command({ value }: { value: string }) {
  const [feedback, setFeedback] = useState('');
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setFeedback('已复制'); }
    catch { setFeedback('复制失败，请长按命令选择'); }
  };
  return <div className="mb-mobile-code"><pre tabIndex={0} aria-label="命令内容"><code>{value}</code></pre><button onClick={copy} aria-label="复制命令"><Icon name={feedback === '已复制' ? 'check' : 'copy'} size={14} /><span>{feedback === '已复制' ? '已复制' : '复制'}</span></button><span className="sr-only" role="status">{feedback}</span></div>;
}

export function PhoneConversation({ s, dispatch }: { s: Model; dispatch: Dispatch<Action> }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const approvalRef = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState('record');
  const [earlier, setEarlier] = useState(false);
  const [seenUpdates, setSeenUpdates] = useState(s.updates);
  const beforeEarlier = useRef<{ top: number; height: number } | null>(null);
  const session = sessions[s.session];
  const pending = s.approval === 'pending' || s.approval === 'approving';
  const connected = s.paired && !s.stale && s.link === 'ready';
  const readonly = s.devicePermission === 'read';
  useLayoutEffect(() => {
    if (view === 'approval') approvalRef.current?.focus({ preventScroll: true });
  }, [view]);
  // Loading earlier entries must leave the same text under the reader's eyes.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (earlier && element && beforeEarlier.current) element.scrollTop = beforeEarlier.current.top + element.scrollHeight - beforeEarlier.current.height;
  }, [earlier, scrollRef]);
  const loadEarlier = () => {
    const element = scrollRef.current;
    if (element) beforeEarlier.current = { top: element.scrollTop, height: element.scrollHeight };
    setEarlier(true);
  };
  const showLatest = () => {
    setSeenUpdates(s.updates);
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollTo({ top: scroll.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  return <div className="mb-mobile-conversation">
    <div className="mb-conversation-tabs" role="group" aria-label="会话视图"><button aria-pressed={view === 'record'} onClick={() => setView('record')}><Icon name="message" size={16} />记录</button>{s.session === 0 && <button className={pending ? 'is-warn' : ''} aria-pressed={view === 'approval'} onClick={() => setView('approval')}><Icon name="shield" size={16} />{pending ? '待审批 1' : '审批结果'}</button>}<span>{readonly ? '只读' : session.server}</span></div>
    <div className="mb-message-list" ref={scrollRef} hidden={view !== 'record'} role="region" aria-label="会话消息列表" tabIndex={0}>
    <div className="mb-conversation-meta"><span><Icon name="server" size={14} />{session.server}</span><code><Icon name="folder" size={13} />{session.cwd}</code></div>
    <div className="mb-history-control">{earlier ? <span>已显示更早的记录</span> : <button onClick={loadEarlier}><Icon name="history" size={14} />查看更早记录</button>}</div>
    {earlier && <article className="mb-earlier-message"><span className="mb-message-byline"><Icon name="terminal" size={15} />此前的检查记录</span><p>已读取当前工作目录与分支，准备核对本次变更文件。</p><Command value={earlierCommand} /></article>}
    <div className="mb-turn-time">09:41 · 示例会话记录</div>
    <article className="mb-user-message"><span className="mb-message-byline">你</span><div data-cc-bubble className="mb-user-bubble">{session.prompt}</div></article>
    <article className="mb-assistant-message"><div className="mb-message-byline"><Icon name="sparkles" size={17} /><b>Claude Code</b><time>09:41</time></div><p>{session.answer}</p>
      {s.session === 0 ? <><h2>先核对改动范围</h2><p>我会依次检查以下内容，确认后再整理补丁清单：</p><ol><li>业务代码与本次需求是否对应。</li><li>数据库脚本是否包含在补丁中。</li><li>是否混入与本次修复无关的文件。</li></ol><div className="mb-file-summary"><span><Icon name="file" size={15} /><code>PatchServiceImpl.java</code><small>业务实现</small></span><span><Icon name="file" size={15} /><code>upgrade_patch.sql</code><small>升级脚本</small></span><span><Icon name="file" size={15} /><code>patch-list.md</code><small>补丁清单</small></span></div><p>下一步先查看文件摘要。这条命令只读取变更信息，不修改文件。</p></> : <><h2>当前检查进度</h2><ul><li>已读取最近一批服务日志。</li><li>正在按时间与错误类型整理记录。</li><li>整理完成后会补充检查结果。</li></ul></>}
    </article>
    {s.session !== 0 && <div className="mb-phone-result" role="status"><Icon name="activity" size={17} /><span>正在整理日志检查结果…</span></div>}
    {Array.from({ length: s.updates }, (_, index) => <article key={index} className="mb-assistant-message mb-live-update"><div className="mb-message-byline"><Icon name="sparkles" size={17} /><b>Claude Code</b><span>新记录 {index + 1}</span></div><p>会话进度已更新。正在继续核对补丁清单，检查结果会同步到这里。</p></article>)}
    {s.updates > seenUpdates && <button className="mb-new-message" onClick={showLatest}><Icon name="arrowDown" size={15} />有 {s.updates - seenUpdates} 条新消息，点击查看</button>}
    </div>
    {s.session === 0 && view === 'approval' && <section className="mb-approval" data-testid="approval-card" aria-labelledby="mobile-approval-title">
      <div className={'mb-approval-title ' + (pending ? 'is-warn' : s.approval === 'denied' ? 'is-muted' : 'is-good')}><Icon name={s.approval === 'denied' ? 'ban' : s.approval === 'allowed' ? 'check' : 'shield'} size={20} /><h2 ref={approvalRef} id="mobile-approval-title" tabIndex={-1}>{s.approval === 'allowed' ? '已允许本次操作' : s.approval === 'denied' ? '已拒绝本次操作' : '查看变更摘要'}</h2></div>
      <Command value={command} />
      <dl className="mb-approval-scope"><div><dt>执行位置</dt><dd>{session.server}</dd></div><div><dt>工作目录</dt><dd><code>{session.cwd}</code></dd></div><div><dt>授权范围</dt><dd>仅限本次操作</dd></div></dl>
      {pending ? <><div className="mb-approval-actions"><Button variant="outline" disabled={!connected || readonly || s.approval === 'approving'} onClick={() => dispatch({ type: 'deny' })}>拒绝</Button><Button disabled={!connected || readonly} isLoading={s.approval === 'approving'} loadingText="提交中…" onClick={() => dispatch({ type: 'allow' })}>允许一次</Button></div>{(readonly || !connected) && <p className="mb-approval-explain is-warn">{readonly ? '只读设备，请在电脑上审批。' : '离线，重连后可审批。'}</p>}</> : <div className={'mb-approval-result ' + (s.approval === 'denied' ? 'is-muted' : '')} role="status"><Icon name={s.approval === 'denied' ? 'ban' : 'check'} size={16} />{s.approval === 'denied' ? '已同步拒绝结果，本次操作不会执行。' : '已同步到电脑，任务将继续执行。'}</div>}
    </section>}
  </div>;
}
