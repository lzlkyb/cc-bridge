import { useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { appendCcDraft, quoteCcText } from "../../lib/ccDraftInsert";
import type { MessageJump } from "../../hooks/useMessageWindow";
import { Icon } from "../ui/icon";
import { ConversationEnvironment } from "./ApprovalEnvironment";
import { DiffBlock } from "./DiffBlock";
import { ReviewLineContext } from "./DiffRows";
import { asString } from "./summarize";
import { patches, type FileReview } from "./turnReview";

export function TurnReviewDialog({ file, source, reveal, onClose }: {
  file: FileReview; source: HTMLButtonElement; reveal: MessageJump; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const comment = useRef<HTMLTextAreaElement>(null);
  const env = useContext(ConversationEnvironment);
  const [selected, setSelected] = useState<{ label: string; text: string } | null>(null);
  const [note, setNote] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);

  function insert() {
    const line = selected ? ` · ${selected.label}\n${quoteCcText(selected.text)}` : "\n";
    // 原生弹窗关闭后输入框才可聚焦。用入口定位当前会话，避免跨分屏写入。
    dialog.current?.close();
    appendCcDraft(source, `审阅 ${file.path}${line}${note.trim()}`.trimEnd());
  }

  return createPortal(<dialog ref={dialog} className="cc-approval-dialog cc-review-dialog" onClose={onClose} aria-label="审阅本轮改动">
    <div className="cc-approval-dialog-head">
      <h2>审阅本轮改动</h2>
      <button type="button" aria-label="关闭审阅" onClick={() => dialog.current?.close()}><Icon name="close" size={16} /></button>
    </div>
    <div className="cc-review-body">
      <p className="text-muted-foreground">{[env.label, env.cwd].filter(Boolean).join(" · ")}</p>
      <strong className="font-mono">{file.path}</strong>
      {file.tools.map((tool, i) => {
        const parts = patches(tool);
        const written = asString(tool.input.content) || asString(tool.input.new_source);
        return <section key={tool.id}>
          <div className="cc-result-row"><span>{tool.name} · 第 {i + 1} 次操作</span>
            <button type="button" className="cc-result-link ml-auto" onClick={() => {
              dialog.current?.close(); reveal(tool.id, { target: "tool" });
            }}>定位原记录</button>
          </div>
          {(parts.length ? parts : [null]).map((pair, j) => {
            if (!pair) return <div key={j}>
              <p className="cc-chat-note">缺少可对比的内容，无法计算增删行数。</p>
              {written && <pre className="cc-result-output">{written}</pre>}
            </div>;
            const label = `第 ${i + 1} 次操作${parts.length > 1 ? ` · 第 ${j + 1} 处` : ""}`;
            return <ReviewLineContext.Provider key={j} value={line => {
              setSelected({ label: `${label} · 改动${line.side === "old" ? "前" : "后"}片段第 ${line.number} 行`, text: line.text });
              comment.current?.focus();
            }}>
              {parts.length > 1 && <p className="cc-chat-note">第 {j + 1} 处</p>}
              <DiffBlock {...pair} />
            </ReviewLineContext.Provider>;
          })}
        </section>;
      })}
    </div>
    {selected ? <div className="cc-review-selection">
      <div className="cc-result-row"><span>{selected.label}</span><button type="button" className="cc-result-link ml-auto" onClick={() => setSelected(null)}>取消选行</button></div>
      <code className="block truncate">{selected.text || "（空行）"}</code>
    </div> : <p className="cc-chat-note">点击差异行号引用代码，或直接批注整个文件。</p>}
    <textarea ref={comment} rows={2} aria-label="审阅意见" placeholder="写下修改建议…" value={note} onChange={event => setNote(event.target.value)} />
    <button type="button" className="cc-composer-send self-end" disabled={!selected && !note.trim()} onClick={insert}>引用到对话草稿</button>
  </dialog>, document.body);
}
