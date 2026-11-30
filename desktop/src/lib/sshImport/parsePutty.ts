import { connectionOf, parseIni, toPort } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

const ORIGIN = "PuTTY";
/**
 * 会话键路径里的定位标记。
 *
 * 不能拿完整 `HKCU\Software\...` 去 `startsWith`：`.reg` 里的段名是
 * `[HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\Sessions\名字]`，前缀更长；
 * 而用户也可能导出 `HKEY_USERS\S-1-5-21-...\Software\...\Sessions`。
 * 只认中间这段，两种导出都能命中。
 */
const SESSIONS_MARKER = "putty\\sessions\\";

/**
 * PuTTY 会话（`.reg` 注册表导出）解析。
 *
 * PuTTY 没有会话文件，配置全在注册表里，用户导出后得到 `.reg` 文本。
 * 只认 `...\PuTTY\Sessions\<会话名>` 段——同一个 .reg 里还混着 `SshHostKeys`
 * （主机指纹）之类，不能一起当会话导。
 */
export function parsePutty(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  return parseIni(file.content)
    .filter(section => section.name.toLowerCase().includes(SESSIONS_MARKER))
    .flatMap(section => {
      const fields: Record<string, string> = Object.create(null);
      for (const [key, value] of Object.entries(section.entries)) {
        fields[key] = regValue(value);
      }

      const host = (fields.hostname ?? "").trim();
      // Sessions\ 下面也可能有空壳段（用户新建未保存完）
      if (!host) return [];

      const username = (fields.username ?? "").trim() || ctx.username;
      const port = toPort(fields.portnumber);
      const keyPath = (fields.publickeyfile ?? "").trim();
      const protocol = (fields.protocol ?? "").trim();

      const issue =
        protocol && !/^ssh/i.test(protocol)
          ? `非 SSH 会话（${protocol}）`
          : // .ppk 是 PuTTY 私有格式，OpenSSH 读不了
            /\.ppk$/i.test(keyPath)
            ? "私钥为 PuTTY .ppk 格式，需先转换为 OpenSSH 私钥"
            : !username
              ? "未记录登录名，请手动填写"
              : undefined;

      const key = section.name.toLowerCase();
      const name = section.name.slice(key.indexOf(SESSIONS_MARKER) + SESSIONS_MARKER.length);

      return [
        {
          connection: connectionOf({
            name: safeDecode(name) || `${username}@${host}`,
            host,
            port,
            username,
            keyPath,
          }),
          jump: "",
          group: "",
          issue,
          origin: ORIGIN,
        },
      ];
    });
}

/** `.reg` 的值形态：`dword:00000016` 是十六进制，文本值带引号与反斜杠转义。 */
function regValue(raw: string): string {
  const text = raw.trim();
  if (/^dword:/i.test(text)) {
    return String(Number.parseInt(text.slice(6), 16) || 0);
  }
  return text.replace(/^"|"$/g, "").replace(/\\\\/g, "\\");
}

/** 会话名在注册表里是 URL 编码的（`My%20Server`）；解不开就原样用。 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
