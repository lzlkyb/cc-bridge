import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CcHistoryRow } from "../../lib/ccEventTypes";
import type { CcMessage, CcSession } from "../../lib/ccGuiTypes";
import { useCcApprovalAudit } from "../../hooks/useCcApprovalAudit";
import { useCcTargets } from "../../hooks/useCcTargets";
import { useCcStoredSessions } from "../../hooks/useCcStoredSessions";
import { useCcExport } from "../../hooks/useCcExport";
import type { TranscriptNavigation } from "../../hooks/useMessageWindow";
import { Icon } from "../ui/icon";
import { ApprovalAuditPanel } from "./ApprovalAuditPanel";
import { HistoryPanel } from "./HistoryPanel";
import { ChatPopover } from "./ChatPopover";
import { ConversationDirectory } from "./ConversationDirectory";
import { ReadingOptions } from "./ReadingOptions";

const POPOVER_TITLES = { more: "会话操作", info: "会话信息", directory: "问题目录", reading: "阅读选项" };
type SessionPanel = keyof typeof POPOVER_TITLES | "history" | "changes";

function SessionActionsImpl({ session, messages, resolved, title, modelLabel, newSessionHint,
  onOpenHistory, onOpenStored, bridgeSessionId, isRemote, compact, navigation, onNewSession, onSwitchTerminal }: {
  session: CcSession; messages: CcMessage[];
  resolved: Record<string, { decision: "allow" | "deny"; auto?: boolean }>;
  title: string; modelLabel: string; newSessionHint: string;
  onOpenHistory: (row: CcHistoryRow) => void;
  onOpenStored?: (rowId: number) => void;
  bridgeSessionId?: number | null;
  isRemote?: boolean;
  compact?: boolean;
  navigation: TranscriptNavigation;
  onNewSession: () => void; onSwitchTerminal: () => void;
}) {
  const [open, setOpen] = useState<SessionPanel | null>(null);
  const [readPosition, setReadPosition] = useState<ReturnType<TranscriptNavigation["remember"]>>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const panel = more.current?.closest("[data-cc-panel]");
    const openChanges = (event: Event) => {
      if (!(event.target instanceof HTMLButtonElement)) return;
      anchor.current = event.target;
      setOpen("changes");
    };
    panel?.addEventListener("cc-review-changes", openChanges);
    return () => panel?.removeEventListener("cc-review-changes", openChanges);
  }, []);
  const activate = (panel: SessionPanel, trigger: HTMLButtonElement) => {
    const same = anchor.current === trigger;
    anchor.current = trigger;
    setOpen(same && open ? null : panel);
  };
  const { data: stored } = useCcStoredSessions();
  const targets = useCcTargets();
  const audit = useCcApprovalAudit({ messages, resolved, cwd: session.cwd, sessionId: session.sessionId, bridgeSessionId, isRemote, enabled: open === "changes" });
  const { exportMarkdown, canExport } = useCcExport({ messages, title, cwd: session.cwd, model: modelLabel });
  return <>
    <button type="button" hidden={compact} className="cc-chat-icon" aria-label="问题目录" title="问题目录" aria-expanded={open === "directory"} onClick={event => activate("directory", event.currentTarget)}><Icon name="list" size={17} /></button>
    <button type="button" hidden={compact} className="cc-chat-icon" aria-label="阅读选项" title="阅读选项" aria-expanded={open === "reading"} onClick={event => activate("reading", event.currentTarget)}><Icon name="sliders" size={17} /></button>
    <button type="button" hidden={compact} className="cc-chat-icon" aria-label="历史对话" title="历史对话" data-cc-toggle="history" aria-expanded={open === "history"} onClick={event => activate("history", event.currentTarget)}><Icon name="history" size={17} /></button>
    {session.changeset.length > 0 && <button type="button" hidden={compact} className="cc-chat-chip" data-cc-toggle="changeset" aria-label="本会话改动" aria-expanded={open === "changes"} title={`本会话改动：${session.changeset.length} 个文件`} onClick={event => activate("changes", event.currentTarget)}><Icon name="file" size={15} /><span>{session.changeset.length}</span></button>}
    <button ref={more} type="button" className="cc-chat-icon" aria-label="更多会话操作" title="更多会话操作" aria-expanded={open === "more" || open === "info" || (!!compact && !!open)} onClick={event => activate("more", event.currentTarget)}><Icon name="more" size={18} /></button>
    {readPosition && messages.some(message => message.id === readPosition.id) && <button type="button" className="cc-reading-return" onClick={() => {
      navigation.reveal(readPosition.id, { offset: readPosition.offset });
      setReadPosition(null);
    }}>回到刚才阅读处</button>}
    {open && open !== "history" && open !== "changes" && <ChatPopover key={open} anchorRef={anchor} label={POPOVER_TITLES[open]} width={open === "directory" ? 340 : undefined} onClose={() => setOpen(null)}>
      <div className="cc-chat-section"><strong>{POPOVER_TITLES[open]}</strong></div>
      {open === "directory" && <ConversationDirectory messages={messages} onPick={id => {
        setReadPosition(navigation.remember());
        setOpen(null);
        navigation.reveal(id);
      }} />}
      {open === "reading" && <ReadingOptions />}
      {open === "info" && <>
        <dl className="cc-session-info"><dt>当前模型</dt><dd>{modelLabel}</dd><dt>工作目录</dt><dd>{session.cwd || "默认目录"}</dd><dt>分支</dt><dd>{session.branch || "未检测到"}</dd><dt>累计用量</dt><dd>{(session.inputTokens + session.outputTokens).toLocaleString()} tokens</dd><dt>累计费用</dt><dd>${session.costUsd.toFixed(2)}</dd></dl>
        <button className="cc-chat-menu-item" type="button" onClick={() => setOpen("more")}><Icon name="arrowLeft" size={15} />返回会话操作</button>
      </>}
      {open === "more" && <>
        {compact && <>
          <button className="cc-chat-menu-item" type="button" onClick={() => setOpen("directory")}><Icon name="list" size={16} />问题目录</button>
          <button className="cc-chat-menu-item" type="button" onClick={() => setOpen("reading")}><Icon name="sliders" size={16} />阅读选项</button>
          <button className="cc-chat-menu-item" type="button" onClick={() => setOpen("history")}><Icon name="history" size={16} />历史对话</button>
        </>}
        <button className="cc-chat-menu-item" type="button" onClick={() => setOpen("info")}><Icon name="activity" size={16} /><span>会话信息<small>模型、用量与费用</small></span></button>
        {session.changeset.length > 0 && <button className="cc-chat-menu-item" type="button" onClick={() => setOpen("changes")}><Icon name="file" size={16} /><span>本会话改动<small>{session.changeset.length} 个文件</small></span></button>}
        <p className="cc-chat-note">文件撤销见“本会话改动”；当前不支持整轮恢复，已执行的命令及外部操作不会撤销。</p>
        <button className="cc-chat-menu-item" type="button" disabled={!canExport} onClick={() => { exportMarkdown(); setOpen(null); }}><Icon name="download" size={16} /><span>导出对话<small>复制为 Markdown</small></span></button>
        <button className="cc-chat-menu-item" type="button" onClick={() => { setOpen(null); onNewSession(); }}><Icon name="plus" size={16} /><span>新对话<small>{newSessionHint} · 当前会话保留</small></span></button>
        <button className="cc-chat-menu-item" type="button" onClick={() => { setOpen(null); onSwitchTerminal(); }}><Icon name="terminal" size={16} />切换到终端</button>
      </>}
    </ChatPopover>}
    {open === "history" && createPortal(<HistoryPanel onClose={() => setOpen(null)} onOpen={(row) => {
      setOpen(null);
      const match = stored?.find(item => item.connectionId === row.connectionId && item.sessionId === row.sessionId);
      if (match && onOpenStored) onOpenStored(match.rowId);
      else onOpenHistory(row);
    }} onOpenStored={onOpenStored && ((id) => { setOpen(null); onOpenStored(id); })} stored={stored} targetLabels={Object.fromEntries(targets.map(t => [t.id, t.label]))} anchorRef={anchor} />, document.body)}
    {open === "changes" && createPortal(<ApprovalAuditPanel groups={audit.groups} stat={audit.stat} reverted={audit.reverted} busyKey={audit.busyKey} onRevertOne={(p, f) => void audit.revertOne(p, f)} onRevertGroup={(g) => void audit.revertGroup(g)} onJump={(id) => { setOpen(null); navigation.reveal(id, { target: "tool" }); }} onClose={() => setOpen(null)} anchorRef={anchor} />, document.body)}
  </>;
}
export const SessionActions = memo(SessionActionsImpl);
