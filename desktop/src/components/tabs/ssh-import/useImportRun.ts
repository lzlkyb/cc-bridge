import { useCallback, useState } from "react";
import { invoke } from "../../../lib/tauri";
import type { ParsedHost } from "../../../lib/sshImport";
import type { SshConnection, SshConnectionList } from "../../../lib/types";

export type ImportSummary = {
  ok: number;
  withPassword: number;
  failed: { name: string; reason: string }[];
  passwordFailed?: { name: string; reason: string }[];
};

/**
 * 逐条保存连接，自动携带来源已保存的密码：
 * 密文凭据交给后端解密，明文立刻随保存请求交给后端重新加密，不在前端留存。
 */
export function useImportRun() {
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummary>();
  const [error, setError] = useState("");

  const run = useCallback(async (chosen: ParsedHost[], configPassphrase = "", mremotePassphrase = "") => {
    setBusy(true);
    setError("");
    const failed: { name: string; reason: string }[] = [];
    const passwordFailed: { name: string; reason: string }[] = [];
    let ok = 0;
    let withPassword = 0;

    try {
      const { connections } = await invoke<SshConnectionList>("ssh_list_connections");
      const saved = [...connections];

      // 直连先导：跳板机得先有 id，依赖它的连接才拿得到 proxyJumpId
      const ordered = [...chosen].sort(
        (a, b) => Number(Boolean(a.jump)) - Number(Boolean(b.jump)),
      );

      for (const host of ordered) {
        if (host.blocked) { failed.push({ name: host.connection.name, reason: host.issue || "会话不受支持" }); continue; }
        const jump = host.jump
          ? saved.find(
              conn => !conn.proxyJumpId && conn.name.toLowerCase() === host.jump.toLowerCase(),
            )
          : undefined;
        if (host.jump && !jump) {
          failed.push({ name: host.connection.name, reason: `跳板机 ${host.jump} 未导入` });
          continue;
        }

        try {
          let password: string | null = null;
          if (host.connection.authType === "password") {
            // 密码失败和连接保存失败分开，不能把空凭据计成迁移成功。
            try { password = await resolvePassword(host, configPassphrase, mremotePassphrase); } catch { /* 统一在保存成功后报告 */ }
          }
          const connection = await invoke<SshConnection>(
            "ssh_save_connection",
            toSaveArgs(host, password, jump?.id ?? ""),
          );
          saved.push(connection);
          ok += 1;
          if (password) withPassword += 1;
          if (host.connection.authType === "password" && host.secret && !password) passwordFailed.push({ name: host.connection.name, reason: host.secret.client === "securecrt" ? "连接已导入，密码未解开；请核对配置口令或密码格式，连接前需重新填写" : "连接已导入，密码未解开，连接前需重新填写" });
        } catch (reason) {
          failed.push({ name: host.connection.name, reason: String(reason) });
        }
      }

      setSummary({ ok, withPassword, failed, passwordFailed });
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  return { busy, summary, error, run };
}

/**
 * 组装 `ssh_save_connection` 的参数。
 *
 * 抽成纯函数是为了让「有密码时 `rememberPassword` 必须为真」这条能被断言到：
 * 后端只在 `remember_password == true` 时才把 `password` 加密落库，否则走
 * `encrypted_password.clear()` 直接丢掉。解析器构造连接时该字段恒为 false，
 * 漏了这一步就会「界面说导入了密码、库里一条没有」，用户下次连接才发现要重填。
 */
export function toSaveArgs(
  host: ParsedHost,
  password: string | null,
  jumpId: string,
): {
  args: {
    connection: SshConnection;
    password: string | null;
    passphrase: string | null;
  };
} {
  return {
    args: {
      connection: {
        ...host.connection,
        group: host.group,
        proxyJumpId: jumpId,
        rememberPassword: Boolean(password),
      },
      password,
      passphrase: null,
    },
  };
}

/** 取这条连接要一起存的密码；没有或解不开都返回 null（仍导入，只是不带密码）。 */
async function resolvePassword(host: ParsedHost, configPassphrase: string, mremotePassphrase: string): Promise<string | null> {
  if (host.plainPassword) return host.plainPassword;
  if (!host.secret) return null;
  return invoke<string | null>("ssh_decrypt_secret", {
    client: host.secret.client,
    secret: host.secret.value,
    sessionVersion: host.secret.sessionVersion ?? null,
    login: host.secret.login ?? null,
    configPassphrase: host.secret.client === "securecrt" ? configPassphrase : host.secret.client === "mremoteng" ? mremotePassphrase : null,
  });
}
