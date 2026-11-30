import { connectionOf, toPort, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

/**
 * electerm / Termius 等 JSON 形态的会话解析。
 *
 * 这两家的 JSON 结构差异大（electerm 是 `{ bookmarks: [...] }`，Termius 层级更深
 * 且部分字段加密），且版本间会变。与其逐个版本跟字段名，不如**按形状找**：
 * 递归遍历所有对象，凡是带 `host`/`hostname` 字符串的就当一条会话。
 * 认不出的分支自然被跳过，不会因为多了一层包裹就整体导出 0 条。
 */
export function parseJsonSessions(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  let data: unknown;
  try {
    data = JSON.parse(file.content);
  } catch {
    return [];
  }

  const records: Record<string, unknown>[] = [];
  collect(data, records, 0);

  const seen = new Set<string>();
  return records.flatMap(record => {
    const host = stringOf(record, ["host", "hostname", "hostName", "addr"]);
    if (!host) return [];

    const username = stringOf(record, ["username", "user", "userName", "login"]) || ctx.username;
    const port = toPort(stringOf(record, ["port"]));
    const keyPath = stringOf(record, ["keyPath", "privateKey", "private_key", "identity"]);
    const password = stringOf(record, ["password", "passwd"]);
    const name = stringOf(record, ["title", "name", "label", "alias"]) || `${username}@${host}`;

    // 同一份文件里可能既有 bookmarks 又有 jump hosts，去重避免导入两遍
    const key = `${name}|${host}|${port}|${username}`.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);

    return [
      {
        connection: connectionOf({ name, host, port, username, keyPath }),
        jump: "",
        group: stringOf(record, ["group", "folder", "category"]),
        plainPassword: password || undefined,
        issue: validate(host, username, port),
        origin: "",
      },
    ];
  });
}

/** 递归收集「像一条会话」的对象。深度有上限，防止异常文件把栈打爆。 */
function collect(node: unknown, out: Record<string, unknown>[], depth: number): void {
  if (depth > 8 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collect(item, out, depth + 1);
    return;
  }
  const record = node as Record<string, unknown>;
  if (stringOf(record, ["host", "hostname", "hostName", "addr"])) out.push(record);
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") collect(value, out, depth + 1);
  }
}

function stringOf(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}
