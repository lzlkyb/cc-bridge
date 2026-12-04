import type { SshConnection } from "../types";
import type { ParsedHost } from "./types";

/** 名称可变，重复判断使用连接目标；仅提示，不覆盖已有连接。 */
export function markDuplicates(hosts: ParsedHost[], existing: SshConnection[]): ParsedHost[] {
  const identity = (c: SshConnection) => JSON.stringify([c.host.toLowerCase(), c.port, c.username, c.authType, c.keyPath, c.proxyJumpId]);
  const seen = new Set(existing.map(identity));
  return hosts.map(host => {
    if (host.jump) return host; // 未解析的跳板别名不能当作直连比较。
    const id = identity(host.connection);
    const duplicate = seen.has(id);
    seen.add(id);
    return duplicate ? { ...host, issue: [host.issue, "已有相同连接或本批重复，勾选可另存一条"].filter(Boolean).join("；") } : host;
  });
}
