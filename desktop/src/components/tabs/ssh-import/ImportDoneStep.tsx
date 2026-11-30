import { Icon } from "../../ui/icon";
import type { ImportSummary } from "./useImportRun";

/** 第 3 步：完成。 */
export function ImportDoneStep({ summary }: { summary: ImportSummary }) {
  return (
    <div className="max-h-[48vh] space-y-3 overflow-y-auto px-4 py-4">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-success-wash text-success-ink">
          <Icon name="check" size={14} />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {summary.ok > 0 ? `已导入 ${summary.ok} 条连接` : "没有导入任何连接"}
          </p>
          <p className="text-xs text-muted-foreground">
            {summary.withPassword > 0
              ? `其中 ${summary.withPassword} 条带已保存的密码，导入后由本产品重新加密`
              : "本次没有导入密码"}
          </p>
        </div>
      </div>

      {summary.failed.length > 0 && (
        <div className="rounded-lg border border-destructive/30 bg-destructive-wash p-2.5">
          <p className="flex items-center gap-1.5 text-xs font-medium text-destructive-ink">
            <Icon name="alert" size={13} />
            {summary.failed.length} 条没有导入成功
          </p>
          <ul className="mt-1.5 space-y-1 text-[11px]">
            {summary.failed.map(item => (
              <li key={item.name} className="break-all text-destructive-ink">
                <span className="font-medium">{item.name}</span>：{item.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
