import { connectionOf } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

/** 官方 CLI export-ssh-config 的平面输出；不读取 Termius 私有数据库。 */
export function parseTermius(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];
  const blocks: { name: string; values: Map<string, string>; issues: string[] }[] = [];
  let block: typeof blocks[number] | undefined;
  for (const raw of (file.content.charCodeAt(0) === 0xfeff ? file.content.slice(1) : file.content).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-z][\w-]*)\s+(.*)$/i.exec(line);
    if (!match) throw new Error("Termius 文件不是有效的 SSH 配置");
    const key = match[1].toLowerCase();
    const value = match[2].trim().replace(/^"(.*)"$/, "$1");
    if (key === "host") {
      if (blocks.length >= 200) throw new Error("Termius 会话超过 200 条，请分批导入");
      block = { name: value, values: new Map(), issues: [] };
      blocks.push(block);
    } else {
      if (!block) throw new Error("请选择 Termius CLI 导出的 sshconfig 文件");
      if (!["hostname", "user", "port", "identityfile"].includes(key)) block.issues.push("包含未迁移的 SSH 选项，请核对原配置");
      if (!block.values.has(key)) block.values.set(key, value);
    }
  }
  return blocks.map(({ name, values, issues }) => {
    const host = values.get("hostname") ?? name;
    const username = values.get("user") ?? ctx.username;
    const port = Number(values.get("port") ?? 22);
    const keyPath = values.get("identityfile") ?? "";
    const invalid = !name || [...name].some(ch => ch.charCodeAt(0) < 32) || /[*?!]/.test(name) ? "会话名称无效或包含通配符"
      : !/^[\w.:%[\]-]+$/.test(host) || host.startsWith("-") ? "地址无效"
      : !/^[\p{Alphabetic}\p{Number}._-]+$/u.test(username) || username.startsWith("-") ? "登录名无效"
      : !Number.isInteger(port) || port < 1 || port > 65535 ? "端口无效" : "";
    // 导出只保留原私钥引用，选择单个配置文件不能证明该私钥在本机存在。
    if (keyPath) issues.push("请核对本机私钥路径");
    return { connection: connectionOf({ name, host, username, port, keyPath }), jump: "", group: "",
      origin: "Termius", blocked: Boolean(invalid), issue: invalid || [...new Set(issues)].join("；") || undefined };
  });
}
