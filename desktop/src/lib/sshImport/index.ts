import { uniqueNames } from "./common";
import { parseCsv } from "./parseCsv";
import { parseFinalShell } from "./parseFinalShell";
import { parseIniSessions } from "./parseIniSessions";
import { parseJsonSessions } from "./parseJsonSessions";
import { parseMobaIni } from "./parseMobaIni";
import { parsePutty } from "./parsePutty";
import { parseTabbyYaml } from "./parseTabbyYaml";
import { parseXshell } from "./parseXshell";
import { parseSecureCrt } from "./parseSecureCrt";
import { parseWindTerm } from "./parseWindTerm";
import { parseTermius } from "./parseTermius";
import { parseMRemoteNg } from "./parseMremoteNg";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

/** 来源 id → 展示名。与后端 `ssh_probe.rs` 的 `ProbeSource.label` 保持一致。 */
export const SOURCE_LABELS: Record<string, string> = {
  openssh: "OpenSSH",
  xshell: "Xshell",
  finalshell: "FinalShell",
  mobaxterm: "MobaXterm",
  putty: "PuTTY",
  securecrt: "SecureCRT",
  winscp: "WinSCP",
  electerm: "electerm",
  tabby: "Tabby",
  termius: "Termius",
  windterm: "WindTerm",
  mremoteng: "mRemoteNG",
  csv: "CSV 文件",
  json: "会话文件",
  ini: "会话文件",
};

type Parser = (file: ImportFile, ctx: ParseContext) => ParsedHost[];

/** 一个来源可以有多个扩展名/形态，但解析入口只有一份。 */
const PARSERS: Record<string, Parser> = {
  xshell: parseXshell,
  finalshell: parseFinalShell,
  putty: parsePutty,
  mobaxterm: parseMobaIni,
  securecrt: parseSecureCrt,
  termius: parseTermius,
  windterm: parseWindTerm,
  mremoteng: parseMRemoteNg,
  winscp: parseIniSessions,
  electerm: parseJsonSessions,
  tabby: parseTabbyYaml,
  csv: parseCsv,
  // 手动选文件时只知道扩展名，不知道具体是哪一家：
  // 先按最严格的那个试，解析不出再交给宽容的那个。
  json: (file, ctx) => {
    // 原生加密凭据不能落入通用 JSON 的明文密码映射。
    if (/"session\.[^"]+"\s*:/.test(file.content)) return parseWindTerm(file, ctx);
    const strict = parseFinalShell(file, ctx);
    return strict.length ? strict : parseJsonSessions(file, ctx);
  },
  ini: (file, ctx) => {
    const strict = parseMobaIni(file, ctx);
    return strict.length ? strict : parseIniSessions(file, ctx);
  },
};

export type ParseFailure = { path: string; reason: string };

export type ImportParseResult = {
  hosts: ParsedHost[];
  failures: ParseFailure[];
};

/**
 * 把后端读回来的文件分派给对应解析器，汇总成一份待导入列表。
 *
 * `taken` 是已有连接名：重名会追加序号，否则导入后两条同名连接在界面上无法区分。
 * 单份文件解析失败只进 `failures`，不影响同批其他文件——导 20 家里的 18 家
 * 远比「有一份坏了就整批退回去」有用。
 */
export function parseImportFiles(
  files: ImportFile[],
  ctx: ParseContext,
  taken: Iterable<string> = [],
): ImportParseResult {
  const hosts: ParsedHost[] = [];
  const failures: ParseFailure[] = [];
  const counts = new Map<string, number>();

  for (const file of files) {
    if (file.error) {
      failures.push({ path: file.path, reason: file.error });
      continue;
    }
    const parser = PARSERS[file.sourceId];
    if (!parser) {
      failures.push({ path: file.path, reason: `暂不支持解析 ${file.sourceId} 格式` });
      continue;
    }

    let parsed: ParsedHost[];
    try {
      parsed = parser(file, ctx);
    } catch (error) {
      // 解析器都是纯函数，理论上不抛；真抛了也不能让整次导入崩掉
      failures.push({ path: file.path, reason: `解析出错：${String(error)}` });
      continue;
    }

    if (!parsed.length) {
      failures.push({ path: file.path, reason: "没有解析出可导入的主机" });
      continue;
    }
    const origin = parsed[0]?.origin;
    const bounded = ["SecureCRT", "Termius", "WindTerm", "mRemoteNG"].includes(origin);
    const count = (counts.get(origin) ?? 0) + parsed.length;
    if (bounded && count > 200) {
      failures.push({ path: file.path, reason: `本批 ${origin} 会话超过 200 条，此文件已跳过，请分批导入` });
      continue;
    }
    counts.set(origin, count);
    const label = SOURCE_LABELS[file.sourceId] ?? file.sourceId;
    hosts.push(...parsed.map(host => ({ ...host, origin: host.origin || label })));
  }

  return { hosts: uniqueNames(hosts, taken), failures };
}

export * from "./types";
export { uniqueNames } from "./common";
