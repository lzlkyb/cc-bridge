import type { CcMessage } from "../../lib/ccGuiTypes";
import type { MessageJump } from "../../hooks/useMessageWindow";
import { Icon } from "../ui/icon";
import { toolArgLabel, toolKind } from "./summarize";

function settledTools(messages: CcMessage[], endIndex: number) {
  let start = endIndex;
  while (start >= 0 && messages[start].kind !== "user") start--;
  if (start < 0) return [];
  return messages.slice(start + 1, endIndex + 1).filter((message): message is Extract<CcMessage, { kind: "tool" }> =>
    message.kind === "tool" && message.tool.status !== "running");
}

const isChange = (message: Extract<CcMessage, { kind: "tool" }>) => ["edit", "write", "bash"].includes(toolKind(message.tool.name));

/** Report settled edits and commands, including failures. */
export function turnResults(messages: CcMessage[], endIndex: number) {
  return settledTools(messages, endIndex).filter(isChange);
}

export function TurnResults({ messages, endIndex, reveal }: { messages: CcMessage[]; endIndex: number; reveal: MessageJump }) {
  const results = settledTools(messages, endIndex);
  if (!results.length) return null;
  const changed = results.filter(isChange).length;
  return <details className="cc-turn-results">
    <summary><Icon name={results.some(m => m.tool.status === "error" || m.tool.isError) ? "alertTriangle" : "list"} size={13} />
      工具记录 · {results.length} 项{changed > 0 && <span>修改与命令 · {changed} 项</span>}
    </summary>
    {changed > 0 && <p className="cc-chat-note">这里展示工具的原始结果。验证结论以测试或检查的实际输出为准。</p>}
    <div>{results.map(message => {
      const { id, tool } = message;
      const shell = toolKind(tool.name) === "bash";
      return <button key={id} type="button" title={typeof tool.input.file_path === "string" ? tool.input.file_path : typeof tool.input.path === "string" ? tool.input.path : undefined} onClick={() => reveal(tool.id, { target: "tool" })}>
        <Icon name={shell ? "terminal" : "file"} size={14} />
        <span>{shell ? "执行命令" : isChange(message) ? "文件操作" : tool.name}{tool.status === "error" || tool.isError ? "（失败）" : ""} · {toolArgLabel(tool.input) || tool.name}</span>
      </button>;
    })}</div>
  </details>;
}
