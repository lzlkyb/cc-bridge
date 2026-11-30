import type { SshConnection } from "../types";
import type { ParsedHost } from "./types";

/**
 * 候选键名取第一个非空值。
 *
 * 各客户端的字段名差异很大（`Host` / `HostName` / `hostname` / `host`），
 * 写死单一键名就意味着一换版本全导不出。宁可多列几个候选。
 */
export function pick(
  record: Record<string, string | undefined>,
  keys: string[],
): string {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return "";
}

/** 端口容错：非法值退回 22，而不是让整条记录变成 NaN 传到后端。 */
export function toPort(value: string | number | undefined, fallback = 22): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

/** 统一构造 `SshConnection`：字段齐全，避免每处解析器各漏一两个。 */
export function connectionOf(input: {
  name: string;
  host: string;
  port: number;
  username: string;
  keyPath?: string;
}): SshConnection {
  const keyPath = input.keyPath ?? "";
  return {
    id: "",
    name: input.name,
    host: input.host,
    port: input.port,
    username: input.username,
    authType: keyPath ? "key" : "password",
    rememberPassword: false,
    encryptedPassword: "",
    keyPath,
    rememberPassphrase: false,
    encryptedPassphrase: "",
    proxyJumpId: "",
  };
}

/**
 * 基本合法性校验，返回值即 `issue`（合法则 undefined）。
 *
 * 校验放在这里而不是让后端报错：解析出 `host="-"` 这种脏值直接写库，
 * 用户会在第一次连接时才发现，而且看不出是哪条导错了。
 */
export function validate(
  host: string,
  username: string,
  port: number,
): string | undefined {
  if (!host || !/^[\w.:%[\]-]+$/.test(host) || host.startsWith("-")) return "地址无效";
  if (!username || !/^[\w.\\@-]+$/.test(username) || username.startsWith("-")) {
    return "登录名无效";
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "端口无效";
  return undefined;
}

export type IniSection = { name: string; entries: Record<string, string> };

/**
 * 解析若干 `key=value` 行。
 *
 * 单独拆出来是因为 SecureCRT 的会话文件**没有段头**，整份文件就是键值行。
 * 若只提供按段解析的入口，这类文件会被从头丢到尾。
 */
export function parseEntries(lines: Iterable<string>): Record<string, string> {
  const entries: Record<string, string> = Object.create(null);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = normalizeIniKey(line.slice(0, eq));
    // 先出现的键优先：同一份文件里重复键通常是后写的兼容副本
    if (key && !(key in entries)) entries[key] = line.slice(eq + 1).trim();
  }
  return entries;
}

/**
 * 宽容 INI 解析：段名 + `key=value`。
 *
 * 键名统一归一：SecureCRT 用 `S:"Hostname"` / `D:"[SSH2] Port"` 前缀，
 * WinSCP 用裸 `HostName`，归一到小写裸键后才能用同一套候选名去取。
 */
export function parseIni(text: string): IniSection[] {
  const sections: IniSection[] = [];
  let name: string | undefined;
  let buffer: string[] = [];

  const flush = () => {
    if (name !== undefined) sections.push({ name, entries: parseEntries(buffer) });
    buffer = [];
  };

  for (const raw of text.split("\n")) {
    const header = /^\[(.+)\]$/.exec(raw.trim());
    if (header) {
      flush();
      name = header[1].trim();
      continue;
    }
    // 段头之前的散行不属于任何段（.reg 的文件头、注释）
    if (name !== undefined) buffer.push(raw);
  }
  flush();
  return sections;
}

/** `S:"Hostname"` → `hostname`；`HostName` → `hostname`。 */
function normalizeIniKey(raw: string): string {
  return raw
    .trim()
    .replace(/^[A-Za-z]:/, "")
    .replace(/^"|"$/g, "")
    .trim()
    .toLowerCase();
}

/** 只取路径最后一段（Windows / POSIX 分隔符都认）。 */
export function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** 去掉扩展名。 */
export function stripExtension(name: string): string {
  return name.replace(/\.[^.\\/]+$/, "");
}

/**
 * 保证导入后名字唯一：重名追加 ` (2)`、` (3)`。
 *
 * 不同客户端常有同名会话（都叫 `prod`），直接导入会得到两条同名连接，
 * 之后无法区分——用户也没法在界面上改（列表按名字认）。
 */
export function uniqueNames(
  hosts: ParsedHost[],
  taken: Iterable<string> = [],
): ParsedHost[] {
  const used = new Set(Array.from(taken, name => name.toLowerCase()));
  return hosts.map(host => {
    const base = host.connection.name || `${host.connection.username}@${host.connection.host}`;
    let name = base;
    let index = 2;
    while (used.has(name.toLowerCase())) name = `${base} (${index++})`;
    used.add(name.toLowerCase());
    return { ...host, connection: { ...host.connection, name } };
  });
}
