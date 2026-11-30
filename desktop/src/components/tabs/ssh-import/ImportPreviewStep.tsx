import { Icon } from "../../ui/icon";
import type { ParsedHost, ParseFailure } from "../../../lib/sshImport";

type Props = {
  hosts: ParsedHost[];
  failures: ParseFailure[];
  picked: string[];
  withSecrets: boolean;
  secretCount: number;
  loading: boolean;
  onToggle: (name: string) => void;
  onToggleAll: (names: string[]) => void;
  onSecrets: (value: boolean) => void;
};

/** 第 2 步：预览与密码。 */
export function ImportPreviewStep({
  hosts,
  failures,
  picked,
  withSecrets,
  secretCount,
  loading,
  onToggle,
  onToggleAll,
  onSecrets,
}: Props) {
  const names = hosts.map(host => host.connection.name);
  const allPicked = names.length > 0 && names.every(name => picked.includes(name));
  const issueCount = hosts.filter(host => host.issue).length;

  return (
    <div className="max-h-[48vh] space-y-2 overflow-y-auto px-4 py-3">
      {loading && (
        <p className="py-6 text-center text-xs text-muted-foreground">正在读取并解析会话…</p>
      )}

      {!loading && secretCount > 0 && (
        <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border bg-muted/40 p-2.5">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={withSecrets}
            onChange={event => onSecrets(event.currentTarget.checked)}
          />
          <span className="min-w-0">
            <span className="flex items-center gap-1.5 text-xs font-medium">
              <Icon name="lock" size={13} className="text-warning-ink" />
              同时导入已保存的密码 · {secretCount} 条
            </span>
            <span className="block text-[11px] text-muted-foreground">
              仅在本机解密，导入后由本产品用本机密钥重新加密存储
            </span>
          </span>
        </label>
      )}

      {!loading && issueCount > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-wash p-2.5 text-[11px]">
          <Icon name="alert" size={13} className="mt-0.5 shrink-0 text-warning-ink" />
          <span className="min-w-0 text-warning-ink">
            {issueCount} 条需要你看一眼，原因见「备注」列；它们默认不勾选，但可以手动导入。
          </span>
        </div>
      )}

      {!loading && !hosts.length && (
        <p className="py-6 text-center text-xs text-muted-foreground">
          选中的来源里没有解析出可导入的连接。
        </p>
      )}

      {hosts.length > 0 && (
        <table className="w-full table-fixed text-left text-xs">
          <thead className="sticky top-0 bg-background">
            <tr className="border-b border-border text-muted-foreground">
              <th className="w-8 py-2">
                <input
                  type="checkbox"
                  aria-label="全选"
                  checked={allPicked}
                  onChange={() => onToggleAll(names)}
                />
              </th>
              <th className="w-[26%] py-2 font-normal">名称</th>
              <th className="w-[26%] py-2 font-normal">地址</th>
              <th className="w-[16%] py-2 font-normal">分组</th>
              <th className="w-[12%] py-2 font-normal">来源</th>
              <th className="w-[10%] py-2 font-normal">密码</th>
              <th className="w-[16%] py-2 font-normal">备注</th>
            </tr>
          </thead>
          <tbody>
            {hosts.map(host => {
              const { name, host: address, port } = host.connection;
              const hasSecret = Boolean(host.secret || host.plainPassword);
              return (
                <tr key={name} className="border-b border-border last:border-0">
                  <td className="py-1.5">
                    <input
                      type="checkbox"
                      aria-label={`选择 ${name}`}
                      checked={picked.includes(name)}
                      onChange={() => onToggle(name)}
                    />
                  </td>
                  <td className="truncate pr-2 font-medium" title={name}>
                    {name}
                  </td>
                  <td className="truncate pr-2 font-mono text-muted-foreground">
                    {address}:{port}
                  </td>
                  <td className="truncate pr-2 text-muted-foreground">{host.group || "未分组"}</td>
                  <td className="truncate pr-2 text-muted-foreground">{host.origin}</td>
                  <td className="pr-2">
                    {hasSecret ? (
                      <span className="inline-flex items-center gap-1 text-success-ink">
                        <Icon name="lock" size={11} />
                        含密码
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="truncate text-muted-foreground" title={host.issue}>
                    {host.issue ?? "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {failures.length > 0 && (
        <details className="rounded-lg border border-border p-2.5 text-[11px]">
          <summary className="cursor-pointer text-muted-foreground">
            {failures.length} 个文件没有解析出会话
          </summary>
          <ul className="mt-1.5 space-y-1">
            {failures.map(failure => (
              <li key={failure.path} className="break-all text-muted-foreground">
                <span className="font-mono">{failure.path}</span>：{failure.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
