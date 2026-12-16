import { useRef } from "react";
import { Icon } from "../../ui/icon";
import type { ProbeSource } from "../../../lib/sshImport";

type Props = {
  sources: ProbeSource[];
  platform?: string;
  selected: string[];
  onToggle: (id: string) => void;
  onPickFiles: (files: File[], sourceId?: string) => void;
  loading: boolean;
  error: string;
  onPickSecureCrt?: (kind: "folder" | "files") => void;
  busy?: boolean;
};

/**
 * 第 1 步：选来源。
 *
 * 只展示探测到的东西，不在此处读任何会话内容——用户点下一步才会真正读文件。
 */
export function ImportSourcesStep({
  sources,
  platform,
  selected,
  onToggle,
  onPickFiles,
  loading,
  error,
  onPickSecureCrt, busy,
}: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const manualSource = useRef<string | undefined>(undefined);
  const manual = new Set(["securecrt", "termius", "windterm", "mremoteng"]);
  const found = sources.filter(source => source.found);
  const displayed = sources.filter(source => source.found || manual.has(source.id));
  const pick = (id?: string) => { manualSource.current = id; fileInput.current?.click(); };

  return (
    <>
      <div className="max-h-[46vh] space-y-2 overflow-y-auto px-4 py-3">
        {platform === "macos" && (
          <p className="rounded-lg bg-muted p-2.5 text-xs leading-relaxed text-muted-foreground">
            自动探测会跳过文稿、桌面、下载和链接目录。配置放在这些位置时，请手动选择文件；SecureCRT 也可选择配置目录。
          </p>
        )}
        {loading && (
          <p className="py-6 text-center text-xs text-muted-foreground">正在探测本机已安装的客户端…</p>
        )}
        {!loading && !found.length && (
          <p className="py-6 text-center text-xs text-muted-foreground">
            没有找到已安装的 SSH 客户端。可以手动选择会话文件、CSV 清单或 PuTTY 导出的 .reg。
          </p>
        )}

        {displayed.map(source => {
          const on = selected.includes(source.id);
          return (
            <div
              key={source.id}
              className="flex items-start gap-3 rounded-lg border border-border bg-card p-2.5 transition-colors hover:border-primary/40"
            >
              <input
                type="checkbox"
                className="mt-1"
                checked={on}
                disabled={!source.found || busy}
                onChange={() => onToggle(source.id)}
                aria-label={`选择 ${source.label}`}
              />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {source.label}
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                    {!source.found ? "未找到默认配置" : source.sessionCount > 0 ? `${source.sessionCount} 个候选会话` : "暂无会话"}
                  </span>
                </span>
                <span className="block truncate font-mono text-[11px] text-muted-foreground">
                  {source.paths[0] ?? ({ termius: "官方 CLI 导出的 sshconfig", windterm: ".wind/profiles/default.v10/terminal/user.sessions", mremoteng: "confCons.xml 或原生 XML 导出" }[source.id] ?? "可手动选择配置目录或备份文件")}
                </span>
                {source.note && (
                  <span className="flex items-start gap-1 text-[11px] text-warning-ink">
                    <Icon name="info" size={12} className="mt-0.5 shrink-0" />
                    {source.note}
                  </span>
                )}
                {source.id === "securecrt" && <span className="flex flex-wrap gap-2 pt-2">
                  <button type="button" disabled={busy} onClick={() => onPickSecureCrt?.("folder")} className="rounded-md border border-border px-2 py-1.5 text-xs hover:bg-muted disabled:opacity-40">选择配置目录</button>
                  <button type="button" disabled={busy} onClick={() => onPickSecureCrt?.("files")} className="rounded-md border border-border px-2 py-1.5 text-xs hover:bg-muted disabled:opacity-40">选择会话文件 / XML 备份</button>
                </span>}
                {["termius", "windterm", "mremoteng"].includes(source.id) && <span className="block pt-2">
                  <button type="button" disabled={busy} onClick={() => pick(source.id)} className="rounded-md border border-border px-2 py-1.5 text-xs hover:bg-muted disabled:opacity-40">
                    {source.id === "termius" ? "选择 SSH 配置" : source.id === "mremoteng" ? "选择 XML 文件" : "选择会话文件"}
                  </button>
                </span>}
              </span>
            </div>
          );
        })}

        <button
          type="button"
          disabled={busy}
          onClick={() => pick()}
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
            if (files.length) onPickFiles(files, manualSource.current);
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
