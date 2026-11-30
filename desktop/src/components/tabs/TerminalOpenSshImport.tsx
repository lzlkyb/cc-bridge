import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../ui/icon";
import { Modal } from "../ui/Modal";
import { Button } from "../ui/button";
import { invoke } from "../../lib/tauri";
import { parseOpenSsh, sameImportHost, type OpenSshSource } from "../../lib/opensshImport";
import type { SshConnection, SshConnectionList } from "../../lib/types";
import { toast } from "../ui/toast";

export function TerminalOpenSshImport({ connections, groups, onClose, onSaved }: {
  connections: SshConnection[]; groups?: string[]; onClose: () => void; onSaved: () => void;
}) {
  const [source, setSource] = useState<OpenSshSource>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [group, setGroup] = useState("");
  const submitting = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const parsed = useMemo(() => source ? parseOpenSsh(source) : null, [source]);
  const hosts = parsed?.hosts ?? [];
  const unsupported = parsed?.unsupported ?? [];

  function load(value: OpenSshSource) {
    const candidates = parseOpenSsh(value);
    setSelected(candidates.requiresReview ? [] : candidates.hosts.filter(row => !row.issue && !connections.some(conn => sameImportHost(conn, row.connection))).map(row => row.connection.name));
    setSource(value);
    setError("");
  }
  useEffect(() => {
    let alive = true;
    void invoke<OpenSshSource>("ssh_read_openssh_config").then(value => {
      if (alive) load(value);
    }).catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
    // Only the initial default-file read belongs to this dialog's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canImport = (row: typeof hosts[number]) => {
    if (row.issue || connections.some(conn => sameImportHost(conn, row.connection))) return false;
    return !row.jump || connections.some(conn => !conn.proxyJumpId && conn.name.toLowerCase() === row.jump) ||
      hosts.some(candidate => candidate.connection.name === row.jump && !candidate.jump && !candidate.issue && selected.includes(row.jump));
  };
  const pending = hosts.filter(row => canImport(row) && selected.includes(row.connection.name));
  const save = async () => {
    if (submitting.current || !pending.length) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    let count = 0;
    const failures: string[] = [];
    try {
      const { connections: saved } = await invoke<SshConnectionList>("ssh_list_connections");
      for (const row of [...pending].sort((a, b) => Number(!!a.jump) - Number(!!b.jump))) {
        if (saved.some(conn => sameImportHost(conn, row.connection))) continue;
        const jump = saved.find(conn => !conn.proxyJumpId && conn.name.toLowerCase() === row.jump);
        if (row.jump && !jump) { failures.push(`${row.connection.name}：跳板机未导入`); continue; }
        try {
          const connection = await invoke<SshConnection>("ssh_save_connection", { args: {
            connection: { ...row.connection, group, proxyJumpId: jump?.id ?? "" }, password: null, passphrase: null,
          } });
          saved.push(connection);
          count++;
        } catch (e) { failures.push(`${row.connection.name}：${String(e)}`); }
      }
      if (count) { onSaved(); toast(`已导入 ${count} 台主机`, "success"); }
      if (!failures.length) onClose();
      else setError(failures.join("；"));
    } catch (e) { setError(String(e)); }
    finally { submitting.current = false; setBusy(false); }
  };
  return <Modal open onClose={onClose} dismissible={!busy} ariaLabel="导入 OpenSSH 连接" className="terminal-workbench-dialog modal-surface rounded-xl">
    <header className="flex items-center gap-2 border-b border-border px-4 py-3 text-sm font-semibold"><Icon name="upload" size={16} className="text-primary"/>导入 OpenSSH 连接</header>
    <div className="space-y-3 px-4 py-3 text-xs">
      <div className="flex items-center justify-between gap-3"><code className="min-w-0 break-all text-muted-foreground">{source?.path ?? "~/.ssh/config"}</code>
        <Button variant="outline" size="sm" disabled={busy || !source} onClick={() => fileInput.current?.click()}>选择配置文件</Button>
        <input type="file" ref={fileInput} hidden aria-label="选择 OpenSSH 配置文件" onChange={async e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (!file || !source) return;
          if (file.size > 512 * 1024) { setError("OpenSSH 配置超过 512 KiB"); return; }
          try { load({ ...source, path: file.name, content: await file.text() }); } catch (err) { setError(String(err)); }
        }}/>
      </div>
      {!!groups?.length && <label className="flex items-center gap-2">导入到分组
        <select className="rounded-md border border-border bg-background px-2 py-1" disabled={busy} value={group} onChange={e => setGroup(e.target.value)}>
          <option value="">未分组</option>{groups.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>}
      {unsupported.length > 0 && <p className="text-warning-ink">配置包含未解析的 {unsupported.join("、")}。{parsed?.requiresReview ? "核对地址、身份验证和跳板机后，逐项勾选要导入的主机。" : "请核对下方地址和跳板机。"}</p>}
      {!hosts.length && <p className="py-3 text-muted-foreground">{source ? "没有找到可预览的 Host 别名。" : error ? "未读到配置文件。" : "正在读取本机 OpenSSH 配置…"}</p>}
      {hosts.length > 0 && <table className="w-full text-left">
        <thead><tr className="border-b border-border text-muted-foreground"><th className="w-10 py-2">选择</th><th>别名</th><th>地址</th><th>导入状态</th></tr></thead>
        <tbody>{hosts.map(row => {
          const { name, host, username, port } = row.connection;
          const duplicate = connections.some(conn => sameImportHost(conn, row.connection));
          const enabled = canImport(row);
          return <tr key={name} className="border-b border-border last:border-0">
            <td className="py-2"><input type="checkbox" aria-label={`选择 ${name}`} disabled={busy || !enabled} checked={enabled && selected.includes(name)} onChange={e => setSelected(list => e.target.checked ? [...list, name] : list.filter(item => item !== name))}/></td>
            <td className="break-all pr-2 font-medium">{name}</td><td className="break-all pr-2 font-mono text-muted-foreground">{username}@{host}:{port}</td>
            <td>{duplicate ? "已存在 · 跳过" : row.issue ?? (row.jump ? enabled ? `经 ${row.jump}` : `请先选择跳板机 ${row.jump}` : "可导入")}</td>
          </tr>;
        })}</tbody>
      </table>}
      {error && <p role="alert" className="break-words text-destructive-ink">{error}</p>}
    </div>
    <footer className="flex justify-end gap-2 border-t border-border px-4 py-3"><Button variant="outline" size="sm" disabled={busy} onClick={onClose}>取消</Button><Button size="sm" disabled={busy || !pending.length} onClick={() => void save()}>{busy ? "正在导入…" : `导入 ${pending.length} 台`}</Button></footer>
  </Modal>;
}
