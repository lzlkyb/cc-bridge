import {
  connectionOf,
  parseIni,
  toPort,
} from "./common";
import { parseSecureCrt } from "./parseSecureCrt";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

const WINSCP_PREFIX = "sessions\\";

/**
 * SecureCRT（一份文件一个会话）与 WinSCP（一份文件多个 `[Sessions\...]` 段）解析。
 *
 * 两家都是 INI 形态但组织方式不同：SecureCRT 的会话文件没有段头，文件名就是
 * 会话名；WinSCP 便携模式把多条会话塞在同一个 `WinSCP.ini` 里。所以先看文件
 * 里有没有 `Sessions\` 段来决定走哪条分支，而不是靠调用方指定。
 *
 * SecureCRT 独立处理协议、分组及密码格式；WinSCP 保留既有导入行为。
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
  return parseSecureCrt(file, ctx);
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
