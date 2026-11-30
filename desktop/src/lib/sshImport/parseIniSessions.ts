import {
  basename,
  connectionOf,
  parseEntries,
  parseIni,
  stripExtension,
  toPort,
} from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

const WINSCP_PREFIX = "sessions\\";

/**
 * SecureCRT（一份文件一个会话）与 WinSCP（一份文件多个 `[Sessions\...]` 段）解析。
 *
 * 两家都是 INI 形态但组织方式不同：SecureCRT 的会话文件没有段头，文件名就是
 * 会话名；WinSCP 便携模式把多条会话塞在同一个 `WinSCP.ini` 里。所以先看文件
 * 里有没有 `Sessions\` 段来决定走哪条分支，而不是靠调用方指定。
 *
 * 两家的密码都是 machine-bound（SecureCRT 官方口径即不可移植，WinSCP 用
 * DPAPI 加密），本期一律不导密码，只标注原因。
 */
export function parseIniSessions(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  const sections = parseIni(file.content);
  const winScp = sections.filter(section =>
    section.name.toLowerCase().startsWith(WINSCP_PREFIX),
  );
  if (winScp.length) {
    return winScp.flatMap(section =>
      winScpHost(section.name.slice(WINSCP_PREFIX.length), section.entries, ctx),
    );
  }

  // 没有 Sessions 段 = SecureCRT 单会话文件
  return secureCrtHost(file, ctx);
}

function secureCrtHost(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  const fields = parseEntries(file.content.split("\n"));
  const host = pickHost(fields);
  if (!host) return [];

  const username = (fields.username ?? "").trim() || ctx.username;
  const port = secureCrtPort(fields["[ssh2] port"] ?? fields.port);
  const keyPath = (fields["identity filename v2"] ?? fields["identity filename"] ?? "").trim();
  const savedPassword = (fields["password v2"] ?? fields.password ?? "").trim();

  return [
    {
      connection: connectionOf({
        name: stripExtension(basename(file.path)),
        host,
        port,
        username,
        keyPath,
      }),
      jump: "",
      group: "",
      issue: savedPassword
        ? "SecureCRT 的密码与当前机器绑定，无法导入，请手动填写"
        : undefined,
      origin: "SecureCRT",
    },
  ];
}

function winScpHost(
  name: string,
  entries: Record<string, string>,
  ctx: ParseContext,
): ParsedHost[] {
  const host = pickHost(entries);
  if (!host) return [];

  const username = (entries.username ?? "").trim() || ctx.username;
  const port = toPort(entries.portnumber);
  const keyPath = (entries.publickeyfile ?? "").trim();
  const savedPassword = (entries.password ?? "").trim();

  return [
    {
      connection: connectionOf({ name, host, port, username, keyPath }),
      jump: "",
      group: "",
      issue: savedPassword
        ? "WinSCP 的密码由 Windows 凭据保护，暂不支持导入，请手动填写"
        : undefined,
      origin: "WinSCP",
    },
  ];
}

/** WinSCP 用 `HostName`，SecureCRT 用 `Hostname`，归一后都是同一个键。 */
function pickHost(fields: Record<string, string>): string {
  return (fields.hostname ?? fields.host ?? "").trim();
}

/**
 * SecureCRT 的 `D:"..."` 值是 8 位十六进制（`00000016` = 22）。
 * 按十进制解析会把 22 读成 16，端口一错就连不上。
 */
function secureCrtPort(value: string | undefined): number {
  const text = (value ?? "").trim();
  if (/^[0-9a-f]{8}$/i.test(text)) return toPort(Number.parseInt(text, 16));
  return toPort(text);
}
