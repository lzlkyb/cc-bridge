import { connectionOf, toPort, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

/**
 * CSV 导入：给「用户自己整理一份表」或从别的工具导出 CSV 的场景兜底。
 *
 * 表头驱动而非列序驱动——列顺序各人不同，认表头才可靠。中英文表头都认，
 * 因为用户手写的表格往往是中文。
 */
export function parseCsv(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  const lines = file.content.split("\n").filter(line => line.trim() !== "");
  if (lines.length < 2) return [];

  const header = splitLine(lines[0]).map(cell => cell.trim().toLowerCase());
  const at = (...names: string[]): number => {
    for (const name of names) {
      const index = header.indexOf(name);
      if (index >= 0) return index;
    }
    return -1;
  };

  const hostCol = at("host", "hostname", "地址", "主机", "ip");
  if (hostCol < 0) return [];
  const nameCol = at("name", "名称", "别名", "会话名");
  const portCol = at("port", "端口");
  const userCol = at("username", "user", "用户名", "登录名");
  const groupCol = at("group", "分组", "组");
  const keyCol = at("keypath", "key", "私钥", "私钥路径");
  const passwordCol = at("password", "密码");

  return lines.slice(1).flatMap(line => {
    const cells = splitLine(line);
    const host = (cells[hostCol] ?? "").trim();
    if (!host) return [];

    const username = (cells[userCol] ?? "").trim() || ctx.username;
    const port = toPort(cells[portCol]);
    const name = (cells[nameCol] ?? "").trim() || `${username}@${host}`;
    const keyPath = (cells[keyCol] ?? "").trim();
    const password = (cells[passwordCol] ?? "").trim();

    return [
      {
        connection: connectionOf({ name, host, port, username, keyPath }),
        jump: "",
        group: (cells[groupCol] ?? "").trim(),
        plainPassword: password || undefined,
        issue: validate(host, username, port),
        origin: "",
      },
    ];
  });
}

/** 支持双引号包裹与 `""` 转义的最小 CSV 切分。 */
function splitLine(line: string): string[] {
  const cells: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        value += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
      } else {
        value += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      cells.push(value);
      value = "";
    } else {
      value += char;
    }
  }
  cells.push(value);
  return cells;
}
