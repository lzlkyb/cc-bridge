import { basename, connectionOf, stripExtension, toPort, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

const ORIGIN = "FinalShell";

/**
 * FinalShell 会话（`*_connect_config.json`）解析。
 *
 * 一个文件一条会话。字段名在不同版本间有出入（`user_name` / `username`、
 * `host` / `host_name`），所以一律走候选键名，不写死。
 */
export function parseFinalShell(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  let data: unknown;
  try {
    data = JSON.parse(file.content);
  } catch {
    return [];
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];

  const record = data as Record<string, unknown>;
  const fields: Record<string, string> = {
    host: text(record, ["host", "host_name", "hostname", "addr"]),
    port: text(record, ["port"]),
    username: text(record, ["user_name", "username", "user"]),
    password: text(record, ["password", "passwd"]),
    keyPath: text(record, ["private_key", "privateKey", "key_path"]),
    name: text(record, ["name", "session_name", "title"]),
  };

  const host = fields.host;
  if (!host) return [];
  const username = fields.username || ctx.username;

  // 没名字的会话用文件名兜底：`prod_connect_config.json` → `prod`
  const name =
    fields.name ||
    stripExtension(basename(file.path)).replace(/_connect_config$/i, "") ||
    `${username}@${host}`;
  const port = toPort(fields.port);
  const password = fields.password;

  return [
    {
      connection: connectionOf({
        name,
        host,
        port,
        username,
        keyPath: fields.keyPath,
      }),
      jump: "",
      group: "",
      secret: password
        ? { client: "finalshell", value: password }
        : undefined,
      issue: validate(host, username, port),
      origin: ORIGIN,
    },
  ];
}

function text(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    // 端口偶尔被写成数字
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}
