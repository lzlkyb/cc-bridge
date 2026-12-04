import { basename, connectionOf, parseEntries, stripExtension, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

type Fields = Record<string, string>;
const split = (value: string) => value.split(/[\\/]/).filter(Boolean);
const ignored = (name: string) => /^(default|__folderdata__)$/i.test(stripExtension(name));

/** SecureCRT 的类型前缀决定数值进制；XML 的 dword 是十进制。 */
export function parseSecureCrt(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];
  if (file.content.trimStart().replace(/^\uFEFF/, "").startsWith("<")) return parseXml(file, ctx);
  const path = split(file.relativePath || basename(file.path));
  const name = path.pop() || basename(file.path);
  if (ignored(name)) return [];
  const fields = parseEntries(file.content.split("\n"));
  const portKey = fields["[ssh2] port"] !== undefined ? "[ssh2] port" : "port";
  const typedHex = (portKey === "port" ? /^\s*D:"Port"\s*=/im : /^\s*D:"\[SSH2\] Port"\s*=/im).test(file.content);
  return hostOf(fields, stripExtension(name), path.join("/"), ctx, typedHex);
}

function hostOf(fields: Fields, name: string, group: string, ctx: ParseContext, hex: boolean): ParsedHost[] {
  const host = (fields.hostname || fields.host || "").trim();
  if (!host) return [];
  const protocol = (fields["protocol name"] || fields.protocol || "").trim();
  const rawPort = fields["[ssh2] port"] ?? fields.port;
  const parsedPort = rawPort === undefined ? 22 : hex && /^[0-9a-f]+$/i.test(rawPort) ? Number.parseInt(rawPort, 16) : Number(rawPort);
  const validPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535;
  const username = fields.username?.trim() || ctx.username;
  const keyPath = (fields["identity filename v2"] || fields["identity filename"] || "").trim();
  const v2 = fields["password v2"]?.trim();
  const password = v2 || fields.password?.trim();
  const notes: string[] = [];
  const blocked = !!protocol && protocol.toUpperCase() !== "SSH2";
  if (blocked) notes.push(`不支持的协议（${protocol}），已跳过`);
  else if (!protocol) notes.push("未记录协议，请确认是 SSH2 会话");
  // 与后端 identity_ok 一致：保留 Unicode 用户名，同时拒绝选项前缀和参数字符。
  const invalid = validate(host, "validated", validPort ? parsedPort : 22)
    || (!username || username.startsWith("-") || !/^[\p{Alphabetic}\p{Number}._-]+$/u.test(username) ? "登录名无效" : undefined);
  if (invalid) notes.push(invalid);
  if (!validPort) notes.push("端口无效，请修改后重新导入");
  if (!fields.username?.trim()) notes.push("源会话未保存用户名，请核对系统登录名");
  if (keyPath) notes.push("私钥路径或格式需在本机核对，尚未验证文件存在");
  const methods = (fields["authentications v2"] || fields["authenications v2"] || "").toLowerCase().split(",").map(value => value.trim()).filter(Boolean);
  const firstMethod = methods.find(method => ["publickey", "password", "keyboard-interactive"].includes(method));
  const useKey = firstMethod ? firstMethod === "publickey" : !methods.length && !!keyPath && !password;
  if (methods.length && !firstMethod) notes.push("来源认证方式不受支持，暂按密码认证导入，请在连接前核对");
  if (useKey && !keyPath) notes.push("私钥认证未提供私钥路径，连接前需补充");
  if (keyPath && password) notes.push(useKey ? "使用私钥认证，服务器密码不导入；私钥口令需重新填写" : "来源含私钥路径，当前选择密码认证，请核对");
  if ((fields["firewall name"] || "").trim() && !/^(none|无)$/i.test(fields["firewall name"])) notes.push("依赖 SecureCRT 防火墙或跳板配置，请手动配置");
  if (Object.entries(fields).some(([key, value]) => /logon script|login script|logon commands|port forward/i.test(key) && value && !/^0+$/.test(value))) notes.push("登录脚本、自动命令或端口转发不迁移");
  const connection = connectionOf({ name, host, username, port: validPort ? parsedPort : 22, keyPath });
  connection.authType = useKey ? "key" : "password";
  return [{ connection, group, jump: "",
    origin: "SecureCRT", blocked: blocked || !!invalid || !validPort, issue: notes.length ? notes.join("；") : undefined,
    secret: password && !useKey ? { client: "securecrt", value: password, sessionVersion: v2 ? "v2" : "v1" } : undefined }];
}

function parseXml(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  // WebView 和 jsdom 提供 DOMParser；明确拒绝实体声明，备份不能引入外部资源。
  if (/<!DOCTYPE|<!ENTITY/i.test(file.content)) throw new Error("XML 不能包含外部实体或文档类型声明");
  const doc = new DOMParser().parseFromString(file.content, "application/xml");
  if (doc.querySelector("parsererror") || doc.documentElement.tagName !== "VanDyke") throw new Error("不是有效的 SecureCRT XML 备份");
  const sessions = Array.from(doc.documentElement.children).filter(el => el.tagName === "key" && el.getAttribute("name") === "Sessions");
  const result: ParsedHost[] = [];
  const pending = sessions.map(el => ({ el, path: [] as string[], depth: 0 }));
  while (pending.length) {
    const { el, path, depth } = pending.pop()!;
    if (depth > 32) throw new Error("XML 分组层级超过 32 层");
    const children = Array.from(el.children);
    const fields: Fields = Object.create(null);
    for (const child of children) {
      if (!["string", "dword", "binary"].includes(child.tagName)) continue;
      const key = child.getAttribute("name")?.toLowerCase();
      if (key && !(key in fields)) fields[key] = child.textContent?.trim() || "";
    }
    if (path.length && !ignored(path[path.length - 1])) {
      result.push(...hostOf(fields, path[path.length - 1], path.slice(0, -1).join("/"), ctx, false));
      if (result.length > 200) throw new Error("XML 超过 200 个会话，请分批导出后导入");
    }
    for (const child of children.reverse()) {
      if (child.tagName !== "key") continue;
      const segments = split(child.getAttribute("name") || "");
      if (segments.some(segment => segment === "." || segment === "..")) throw new Error("XML 分组路径无效");
      pending.push({ el: child, path: [...path, ...segments], depth: depth + 1 });
    }
  }
  return result;
}
