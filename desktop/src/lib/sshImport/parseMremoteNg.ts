import { connectionOf, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

type Fields = Record<string, string>;
const inheritedFields = ["Username", "Password", "Protocol", "Port", "PuttySession", "SSHTunnelConnectionName", "OpeningCommand", "SSHOptions", "PreExtApp", "PostExtApp", "ExternalCredentialProvider", "UserViaAPI"] as const;

/** Native confCons.xml and native XML exports share Connections/Node attributes. */
export function parseMremoteNg(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];
  if (!file.content.trimStart().replace(/^\uFEFF/, "").startsWith("<")) throw new Error("mRemoteNG 旧版整份加密文件暂不支持，请在原客户端导出未启用整份加密的 XML");
  if (/<!DOCTYPE|<!ENTITY/i.test(file.content)) throw new Error("XML 不能包含外部实体或文档类型声明");
  const doc = new DOMParser().parseFromString(file.content, "application/xml");
  const root = doc.documentElement;
  if (doc.querySelector("parsererror") || root.tagName !== "Connections") throw new Error("不是有效的 mRemoteNG confCons.xml 或 XML 导出文件");
  if (/^true$/i.test(root.getAttribute("FullFileEncryption") || "") || (!root.children.length && root.textContent?.trim())) {
    throw new Error("mRemoteNG 整份加密文件暂不支持，请在原客户端导出未启用整份加密的 XML");
  }
  if (root.getAttribute("KeyProtection")) throw new Error("mRemoteNG DPAPI 或其他密钥保护暂不支持，请在原客户端重新导出密码保护的 XML");
  const version = root.getAttribute("ConfVersion") || "";
  if (!/^2\.[5-9]$/.test(version)) throw new Error("仅支持 mRemoteNG ConfVersion 2.5–2.9 XML，请在原客户端重新导出");
  const engine = root.getAttribute("EncryptionEngine");
  const mode = root.getAttribute("BlockCipherMode");
  const iterationsText = root.getAttribute("KdfIterations") || "";
  const iterations = Number(iterationsText);
  const gcm = engine === "AES" && mode === "GCM" && /^\d+$/.test(iterationsText) && iterations >= 1000 && iterations <= 1_000_000;
  const legacy = version === "2.5" && engine === null && mode === null && !iterationsText;
  const secretVersion = gcm ? `gcm:${iterations}` : legacy ? "cbc" : undefined;
  const hosts: ParsedHost[] = [];
  const pending = Array.from(root.children).reverse().map(el => ({ el, group: [] as string[], parent: {} as Fields, depth: 1 }));
  while (pending.length) {
    const { el, group, parent, depth } = pending.pop()!;
    if (el.tagName !== "Node") continue;
    if (depth > 32) throw new Error("XML 分组层级超过 32 层");
    const fields: Fields = {};
    for (const key of inheritedFields) {
      // An empty local value clears a parent value unless InheritX is explicitly true.
      fields[key] = /^true$/i.test(el.getAttribute(`Inherit${key}`) || "") ? parent[key] || "" : el.getAttribute(key) || "";
    }
    const name = el.getAttribute("Name")?.trim() || "未命名会话";
    if (el.getAttribute("Type") === "Container") {
      if (name === "." || name === ".." || /[/\\]/.test(name)) throw new Error("XML 分组名称含路径分隔符或无效路径");
      for (const child of Array.from(el.children).reverse()) pending.push({ el: child, group: [...group, name], parent: fields, depth: depth + 1 });
      continue;
    }
    if (el.getAttribute("Type") !== "Connection") throw new Error("mRemoteNG Node 类型无效，请重新导出");
    const host = (el.getAttribute("Hostname") || "").trim();
    const username = fields.Username || ctx.username;
    const rawPort = fields.Port.trim();
    const port = rawPort ? Number(rawPort) : 22;
    const validPort = (!rawPort || /^\d+$/.test(rawPort)) && Number.isInteger(port) && port > 0 && port <= 65535;
    const protocol = fields.Protocol.trim();
    const notes: string[] = [];
    const externalCredentials = Boolean(fields.ExternalCredentialProvider && fields.ExternalCredentialProvider.toLowerCase() !== "none") || Boolean(fields.UserViaAPI && fields.UserViaAPI.toLowerCase() !== "false");
    // 外部库会覆盖 XML 里的旧身份和密码，不能把残留密文计为迁移成功。
    if (externalCredentials) notes.push("依赖外部凭据库，用户名需核对，密码需重新填写");
    const unsupported = protocol !== "SSH2";
    if (unsupported) notes.push(`不支持的协议（${protocol || "未记录"}），仅支持 SSH2`);
    const invalid = validate(host, "validated", validPort ? port : 22)
      || (!username || username.startsWith("-") || !/^[\p{Alphabetic}\p{Number}._-]+$/u.test(username) ? "登录名无效" : undefined);
    if (invalid) notes.push(invalid);
    if (!validPort) notes.push("端口无效，请修改后重新导入");
    if (!fields.Username) notes.push("源会话未保存用户名，请核对系统登录名");
    if (fields.Password && !secretVersion) notes.push("此 mRemoteNG 密码加密引擎、模式或 KDF 参数暂不支持，密码需重新填写");
    if (fields.PuttySession && fields.PuttySession !== "Default Settings") notes.push("依赖自定义 PuTTY 会话，私钥、代理及认证配置需手动核对");
    if (fields.SSHTunnelConnectionName.trim()) notes.push("依赖 mRemoteNG SSH 隧道，请手动配置跳板");
    if ([fields.OpeningCommand, fields.SSHOptions, fields.PreExtApp, fields.PostExtApp].some(value => value.trim())) notes.push("自动命令、额外 SSH 参数及外部程序不迁移");
    hosts.push({ connection: connectionOf({ name, host, username, port: validPort ? port : 22 }),
      group: group.join("/"), jump: "", origin: "mRemoteNG", blocked: unsupported || !!invalid || !validPort,
      issue: notes.length ? notes.join("；") : undefined,
      secret: fields.Password && secretVersion && !unsupported && !externalCredentials ? { client: "mremoteng", value: fields.Password, sessionVersion: secretVersion } : undefined });
    if (hosts.length > 200) throw new Error("XML 超过 200 个会话，请分批导出后导入");
  }
  return hosts;
}

export const parseMRemoteNg = parseMremoteNg;
