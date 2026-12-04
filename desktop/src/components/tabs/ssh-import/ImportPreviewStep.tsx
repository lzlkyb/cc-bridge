import { Icon } from "../../ui/icon";
import type { ParsedHost, ParseFailure } from "../../../lib/sshImport";
import { ImportPasswords } from "./ImportPasswords";

type Props = {
  hosts: ParsedHost[];
  failures: ParseFailure[];
  picked: string[];
  loading: boolean;
  onToggle: (name: string) => void;
  onToggleAll: (names: string[]) => void;
  passphrase?: string;
  onPassphrase?: (value: string) => void;
  mremotePassphrase?: string;
  onMremotePassphrase?: (value: string) => void;
};

/** 第 2 步：预览与密码。 */
export function ImportPreviewStep({
  hosts,
  failures,
  picked,
  loading,
  onToggle,
  onToggleAll,
  passphrase, onPassphrase,
  mremotePassphrase, onMremotePassphrase,
}: Props) {
  const names = hosts.filter(host => !host.blocked).map(host => host.connection.name);
  const allPicked = names.length > 0 && names.every(name => picked.includes(name));
  const issueCount = hosts.filter(host => host.issue).length;

  return (
    <div className="max-h-[48vh] space-y-2 overflow-y-auto px-4 py-3">
      {loading && (
        <p className="py-6 text-center text-xs text-muted-foreground">正在读取并解析会话…</p>
      )}

      {!loading && hosts.some(h => h.secret?.client === "securecrt") && (
        <ImportPasswords passphrase={passphrase} onPassphrase={onPassphrase} />
      )}
      {!loading && hosts.some(h => h.secret?.client === "mremoteng") && (
        <ImportPasswords client="mremoteng" passphrase={mremotePassphrase} onPassphrase={onMremotePassphrase} />
      )}

      {!loading && issueCount > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-wash p-2.5 text-[11px]">
          <Icon name="alert" size={13} className="mt-0.5 shrink-0 text-warning-ink" />
          <span className="min-w-0 text-warning-ink">
            {issueCount} 条需要你看一眼，原因见「备注」列；待确认项默认不勾选，不支持的协议不能导入。
          </span>
        </div>
      )}

      {!loading && !hosts.length && (
        <p className="py-6 text-center text-xs text-muted-foreground">
          选中的来源里没有解析出可导入的连接。
        </p>
      )}

      {hosts.length > 0 && (
        <div className="overflow-x-auto"><table className="w-full min-w-[660px] table-fixed text-left text-xs">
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
              <th className="w-[23%] py-2 font-normal">名称 / 认证</th>
              <th className="w-[23%] py-2 font-normal">地址 / 用户</th>
              <th className="w-[13%] py-2 font-normal">分组</th>
              <th className="w-[12%] py-2 font-normal">来源</th>
              <th className="w-[10%] py-2 font-normal">密码</th>
              <th className="w-[19%] py-2 font-normal">备注</th>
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
                      disabled={host.blocked}
                      onChange={() => onToggle(name)}
                    />
                  </td>
                  <td className="pr-2" title={name}>
                    <span className="block truncate font-medium">{name}</span>
                    <span className="block text-[10px] text-muted-foreground" title={host.connection.keyPath}>{host.connection.authType === "key" ? "私钥认证" : "密码认证"}</span>
                  </td>
                  <td className="pr-2 font-mono text-muted-foreground">
                    <span className="block truncate" title={`${address}:${port}`}>{address}:{port}</span>
                    <span className="block truncate text-[10px]" title={host.connection.username}>{host.connection.username}</span>
                  </td>
                  <td className="truncate pr-2 text-muted-foreground">{host.group || "未分组"}</td>
                  <td className="truncate pr-2 text-muted-foreground">{host.origin}</td>
                  <td className="pr-2">
                    {hasSecret ? (
                      <span className="inline-flex items-center gap-1 text-success-ink">
                        <Icon name="lock" size={11} />
                        已保存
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
        </table></div>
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
