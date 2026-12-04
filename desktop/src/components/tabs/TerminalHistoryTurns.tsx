import { useState } from "react";
import { Icon } from "../ui/icon";
import type { TerminalHistoryTurn } from "../../lib/terminalHistory";

function Match({ text, query }: { text: string; query: string }) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return <>{text}</>;
  const lower = text.toLocaleLowerCase();
  const parts = [];
  let cursor = 0, at = lower.indexOf(needle);
  while (at >= 0) {
    parts.push(text.slice(cursor, at), <mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    cursor = at + needle.length;
    at = lower.indexOf(needle, cursor);
  }
  return <>{parts}{text.slice(cursor)}</>;
}

export function TerminalHistoryTurnRow({ turn, round, selected, mine, query, onSelect, onCopy, onLocate }: {
  turn: TerminalHistoryTurn; round: number; selected: boolean; mine: boolean; query: string;
  onSelect: () => void; onCopy: (text: string) => void; onLocate: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const time = turn.at && !Number.isNaN(Date.parse(turn.at))
    ? new Date(turn.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "时间未记录";
  return <article className="sh-record" data-selected={selected} data-turn={turn.id}>
    <div className="sh-record-meta"><span>第 {round} 轮</span><time title={turn.at ?? undefined}>{time}</time>{selected && <small>已选中</small>}</div>
    <div className="sh-prompt">
      <button className="sh-prompt-select" aria-pressed={selected} onClick={onSelect}>
        <span className="sh-prompt-heading"><Icon name="user" size={12} />我</span>
        <span className="sh-prompt-text"><Match text={turn.prompt || "（图片消息）"} query={query} /></span>
        {turn.images > 0 && <span className="sh-image-note">{turn.images} 张图片 · 转录不包含原图</span>}
      </button>
      <div className="sh-record-actions">
        <button onClick={() => onCopy(turn.prompt)} disabled={!turn.prompt}><Icon name="copy" size={11} />复制</button>
        <button onClick={onLocate} disabled={!turn.prompt}><Icon name="search" size={11} />定位</button>
      </div>
    </div>
    {!mine && <div className="sh-assistant">
      <p className="sh-assistant-summary"><Match text={turn.reply ? turn.reply.slice(0, 280) + (turn.reply.length > 280 ? "…" : "") : "暂无文字回复"} query={query} /></p>
      {turn.reply && <button className="sh-assistant-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><Icon name="chevronRight" size={12} />{expanded ? "收起回复" : "展开回复"}</button>}
      {expanded && <div className="sh-assistant-full"><Match text={turn.reply} query={query} /></div>}
    </div>}
  </article>;
}
