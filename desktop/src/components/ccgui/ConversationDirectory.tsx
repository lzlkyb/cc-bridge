import { useState } from "react";
import type { CcMessage } from "../../lib/ccGuiTypes";

export function ConversationDirectory({ messages, onPick }: { messages: CcMessage[]; onPick: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const questions = messages.filter(m => m.kind === "user").map((m, i) => ({
    id: m.id, number: i + 1, text: m.text || "图片消息",
  }));
  const visible = questions.filter(question => question.text.toLocaleLowerCase().includes(term));
  return <>
    {questions.length > 0 && <div className="cc-chat-section">
      <input type="search" className="cc-directory-filter" aria-label="筛选提问" placeholder={`筛选 ${questions.length} 轮提问`} value={query} onChange={event => setQuery(event.target.value)} />
    </div>}
    {visible.length === 0 && <p className="cc-chat-section cc-chat-note">{questions.length ? "没有匹配的提问" : "发送第一个问题后，这里会列出你的提问。"}</p>}
    {visible.map(question => <button key={question.id} type="button" className="cc-chat-menu-item" onClick={() => onPick(question.id)}>
      <span className="line-clamp-2">{question.number}. {question.text}</span>
    </button>)}
  </>;
}
