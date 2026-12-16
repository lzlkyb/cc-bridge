import { useState } from "react";
import { readPath } from "../../lib/ccChangeset";
import { appendCcDraft } from "../../lib/ccDraftInsert";
import type { CcMessage, CcToolCall } from "../../lib/ccGuiTypes";
import { TurnReviewDialog } from "./TurnReviewDialog";
import { fileCounts, groupResults, outcome, type FileReview } from "./turnReview";
import type { MessageJump } from "../../hooks/useMessageWindow";
import { Icon } from "../ui/icon";
import { asString, toolArgLabel, toolKind } from "./summarize";

// 运行中的补充消息也会落成 user，只有完成或停止才切分两轮。
export function turnResults(messages: CcMessage[], endIndex: number, isBoundary: (id: string) => boolean) {
  let start = endIndex;
  while (start > 0 && !isBoundary(messages[start - 1].id)) start--;
  return messages.slice(start, endIndex + 1).filter((message): message is Extract<CcMessage, { kind: "tool" }> =>
    message.kind === "tool" && message.tool.status !== "running" && ["edit", "write", "bash"].includes(toolKind(message.tool.name)));
}

function Operation({ tool, reveal }: { tool: CcToolCall; reveal: MessageJump }) {
  const [open, setOpen] = useState(false);
  const shell = toolKind(tool.name) === "bash";
  const label = (shell ? asString(tool.input.command) : readPath(tool.input)) || toolArgLabel(tool.input) || tool.name;
  const status = outcome(tool);
  return <div className="cc-result-operation">
    <div className="cc-result-row">
      <button type="button" className="cc-result-target" title={label} aria-label={`定位${shell ? "执行命令" : "文件操作"} · ${label}`}
        onClick={() => reveal(tool.id, { target: "tool" })}>
        <Icon name={shell ? "terminal" : "file"} size={14} /><code className="truncate">{label}</code>
      </button>
      <span className={status === "执行失败" ? "text-destructive-ink" : "text-muted-foreground"}>{status}</span>
      <button type="button" className="cc-result-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起输出" : "查看输出"}</button>
    </div>
    {open && <div className="cc-result-detail">
      <pre className="cc-result-output">{label}</pre>
      {shell && <p className="cc-chat-note">验证结论请核对命令输出。</p>}
      <pre className="cc-result-output">{tool.result || "没有返回输出"}</pre>
      {tool.result && <button type="button" className="cc-result-link" onClick={event => appendCcDraft(event.currentTarget, `${label}\n\n${tool.result}`)}>引用输出到草稿</button>}
    </div>}
  </div>;
}

export function TurnResults({ results, reveal }: { results: ReturnType<typeof turnResults>; reveal: MessageJump }) {
  const [review, setReview] = useState<{ file: FileReview; source: HTMLButtonElement } | null>(null);
  const [expanded, setExpanded] = useState(false);
  if (!results.length) return null;
  const { files, others } = groupResults(results.map(message => message.tool));
  const count = files.length + others.length;
  // 即使改了很多文件，也留一行给命令或异常记录。
  const fileLimit = expanded ? files.length : Math.min(files.length, others.length ? 2 : 3);
  const hidden = others.slice(3 - fileLimit);
  const issues = hidden.filter(tool => tool.canceled || tool.isError || tool.status === "error").length;
  return <section className="cc-turn-results" aria-label="本轮结果">
    <div className="cc-result-row">
      <strong>{files.length ? `本轮改动 · ${files.length} 个文件` : "本轮操作"}</strong>
      {files.length > 0 && <button type="button" className="cc-result-link ml-auto" onClick={event =>
        event.currentTarget.dispatchEvent(new Event("cc-review-changes", { bubbles: true }))}>会话改动与撤销</button>}
    </div>
    {files.slice(0, fileLimit).map(file => {
      const stats = fileCounts(file);
      return <div className="cc-result-row" key={file.path}>
        <button type="button" className="cc-result-target" title={file.path} aria-label={`定位文件操作 · ${file.path}`}
          onClick={() => reveal(file.tools[0].id, { target: "tool" })}>
          <Icon name="file" size={14} /><code className="truncate">{file.path}</code>
        </button>
        {stats && <span className="cc-result-count" title="按工具提供的编辑片段累计，不含未返回的改动">
          {stats.approximate && "约 "}{file.tools.length > 1 && "累计 "}<span className="text-success-ink">+{stats.added}</span> <span className="text-destructive-ink">−{stats.removed}</span>
        </span>}
        <button type="button" className="cc-result-link" onClick={event => setReview({ file, source: event.currentTarget })}>审阅改动</button>
      </div>;
    })}
    {others.slice(0, expanded ? others.length : 3 - fileLimit).map(tool => <Operation key={tool.id} tool={tool} reveal={reveal} />)}
    {count > 3 && <button type="button" className="cc-result-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起本轮结果" : `另有 ${count - 3} 项${issues ? `（含 ${issues} 项失败或停止）` : ""} · 展开全部`}
    </button>}
    {review && <TurnReviewDialog {...review} reveal={reveal} onClose={() => setReview(null)} />}
  </section>;
}
