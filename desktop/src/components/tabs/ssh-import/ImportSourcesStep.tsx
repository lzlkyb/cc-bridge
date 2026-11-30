import { useRef } from "react";
import { Icon } from "../../ui/icon";
import type { ProbeSource } from "../../../lib/sshImport";

type Props = {
  sources: ProbeSource[];
  selected: string[];
  onToggle: (id: string) => void;
  onPickFiles: (files: File[]) => void;
  loading: boolean;
  error: string;
};

/**
 * 第 1 步：选来源。
 *
 * 只展示探测到的东西，不在此处读任何会话内容——用户点下一步才会真正读文件。
 */
export function ImportSourcesStep({
  sources,
  selected,
  onToggle,
  onPickFiles,
  loading,
  error,
}: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const found = sources.filter(source => source.found);

  return (
    <>
      <div className="max-h-[46vh] space-y-2 overflow-y-auto px-4 py-3">
        {loading && (
          <p className="py-6 text-center text-xs text-muted-foreground">正在探测本机已安装的客户端…</p>
        )}
        {!loading && !found.length && (
          <p className="py-6 text-center text-xs text-muted-foreground">
            没有找到已安装的 SSH 客户端。可以手动选择会话文件、CSV 清单或 PuTTY 导出的 .reg。
          </p>
        )}

        {found.map(source => {
          const on = selected.includes(source.id);
          return (
            <label
              key={source.id}
              className="flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-2.5 transition-colors hover:border-primary/40"
            >
              <input
                type="checkbox"
                className="mt-1"
                checked={on}
                onChange={() => onToggle(source.id)}
                aria-label={`选择 ${source.label}`}
              />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {source.label}
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                    {source.sessionCount > 0 ? `${source.sessionCount} 个会话` : "暂无会话"}
                  </span>
                </span>
                <span className="block truncate font-mono text-[11px] text-muted-foreground">
                  {source.paths[0] ?? "—"}
                </span>
                {source.note && (
                  <span className="flex items-start gap-1 text-[11px] text-warning-ink">
                    <Icon name="info" size={12} className="mt-0.5 shrink-0" />
                    {source.note}
                  </span>
                )}
              </span>
            </label>
          );
        })}

        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border py-2.5 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
        >
          <Icon name="plus" size={13} />
          从文件导入（CSV 清单 / .reg / 会话文件）
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          aria-label="选择要导入的会话文件"
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length) onPickFiles(files);
          }}
        />

        {error && (
          <p role="alert" className="break-words text-xs text-destructive-ink">
            {error}
          </p>
        )}
      </div>
    </>
  );
}
