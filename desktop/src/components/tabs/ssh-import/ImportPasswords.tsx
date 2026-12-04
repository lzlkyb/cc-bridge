export function ImportPasswords({ passphrase, onPassphrase, client = "securecrt" }: {
  passphrase?: string; onPassphrase?: (value: string) => void;
  client?: "securecrt" | "mremoteng";
}) {
  const id = `${client}-config-passphrase`;
  return <div className="space-y-1">
      <label className="block text-xs" htmlFor={id}>{client === "securecrt" ? "SecureCRT 配置口令（可选）" : "mRemoteNG 主密码（可选）"}</label>
      <input id={id} type="password" autoComplete="off" value={passphrase ?? ""} onChange={e => onPassphrase?.(e.currentTarget.value)} placeholder={client === "securecrt" ? "未设置配置口令时留空" : "使用默认密码时留空"} className="w-full max-w-sm rounded-md border border-border bg-background px-2.5 py-1.5 text-xs focus:outline-primary" />
  </div>;
}
