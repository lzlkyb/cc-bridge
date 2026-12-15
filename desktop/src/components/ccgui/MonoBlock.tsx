import type { CcMark } from "../../lib/ccMarkdown";
import { Icon } from "../ui/icon";
import { MarkedText } from "./MarkedText";
import { TOOL_TEXT_LIMIT } from "./summarize";

/**
 * 等宽输出块：Bash 的 stdout 与「其他工具」的 JSON 兜底共用。
 *
 * 错误输出保留独立的提示底色，避免被玻璃主题的普通输出背景覆盖。
 *
 * `clipped` 时正文是截断版，但**复制仍复制全文** —— 复制本来就是给「想拿完整
 * 输出去别处」的人用的，复制到一半等于没复制。
 */
export function MonoBlock({
  text,
  tone = "plain",
  clipped = false,
  copied = false,
  marks,
  onCopy,
}: {
  text: string;
  tone?: "plain" | "error";
  clipped?: boolean;
  copied?: boolean;
  /** 会话内搜索在**这段正文**里的命中（`summarize.convSegments` 的 seg 1）。 */
  marks?: CcMark[];
  onCopy?: () => void;
}) {
  return (
    <div className="group/mono relative">
      <pre
        data-cc-inset={tone === "plain" || undefined}
        className={`max-h-[168px] overflow-auto whitespace-pre-wrap break-words rounded-md pl-3 py-1.5 pr-14 font-mono text-[12px] leading-[1.6] ${
          tone === "error"
            ? "bg-destructive/[.08] text-destructive-ink"
            : "bg-muted/25 text-muted-foreground"
        }`}
      >
        <MarkedText text={text} marks={marks} />
      </pre>
      {clipped && (
        <p className="px-2.5 pt-1 text-[11px] text-muted-foreground">
          内容过长，仅显示前 {TOOL_TEXT_LIMIT / 1000}k 字符（完整内容在会话记录里）
        </p>
      )}
      {onCopy && (
        <button
          type="button"
          onClick={onCopy}
          title={copied ? "已复制" : "复制全文"}
          aria-label="复制全文"
          aria-live="polite"
          className="absolute right-1.5 top-1.5 flex h-6 items-center gap-1 rounded border border-border bg-card/90 px-1.5 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/mono:opacity-100"
        >
          <Icon name={copied ? "check" : "copy"} size={10} />
          {copied ? "已复制" : "复制"}
        </button>
      )}
    </div>
  );
}
