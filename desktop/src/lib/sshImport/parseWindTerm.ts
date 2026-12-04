import { connectionOf, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

type Session = Record<string, unknown>;
const text = (record: Session, key: string): string => typeof record[key] === "string" ? record[key] as string : "";
const present = (value: unknown): boolean => value !== undefined && value !== null && value !== "" && value !== false && value !== 0;

/** 原生 user.sessions 是点号键对象的数组；不把任意 JSON host 字段猜作会话。 */
export function parseWindTerm(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];
  let data: unknown;
  try {
    data = JSON.parse(file.content.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("WindTerm 会话文件不是有效的 JSON");
  }
  if (!Array.isArray(data)) throw new Error("WindTerm 原生会话文件应为 JSON 数组");
  if (data.length > 200) throw new Error("WindTerm 超过 200 个会话，请分批导入");
  checkDepth(data);
  return data.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || !("session.target" in item || "session.protocol" in item)) {
      throw new Error("WindTerm 会话缺少原生 session.target / session.protocol 字段");
    }
    return hostOf(item as Session, ctx);
  });
}

function hostOf(record: Session, ctx: ParseContext): ParsedHost {
  const target = text(record, "session.target");
  const at = target.lastIndexOf("@");
  const host = at >= 0 ? target.slice(at + 1) : target;
  const embeddedUser = at >= 0 ? target.slice(0, at) : undefined;
  const savedUser = text(record, "session.user");
  // 不 trim 用户名：空格是非法输入，不能悄悄改变用户的登录身份。
  const username = embeddedUser ?? (savedUser || ctx.username);
  const rawPort = record["session.port"];
  const port = rawPort === undefined ? 22
    : typeof rawPort === "number" ? rawPort
      : typeof rawPort === "string" && /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;
  const protocol = text(record, "session.protocol").trim();
  const group = text(record, "session.group").split(">");
  if (group.length > 32) throw new Error("WindTerm 分组超过 32 层");
  const notes: string[] = [];
  let blocked = false;
  const reject = (message: string) => { blocked = true; notes.push(message); };
  if (["session.target", "session.protocol", "session.user", "session.group", "session.label", "ssh.identityFilePath", "session.proxy"]
    .some(key => record[key] !== undefined && typeof record[key] !== "string")) reject("原生会话字段类型无效，请检查源文件");
  if (protocol.toUpperCase() !== "SSH") reject(protocol ? `不支持的协议（${protocol}），已跳过` : "未记录 SSH 协议，无法安全导入");
  const invalidHost = validate(host, "validated", 22);
  if (invalidHost) reject(invalidHost);
  if (!portValid) reject("端口无效，请修改后重新导入");
  if (!username || username.startsWith("-") || !/^[\p{Alphabetic}\p{Number}._-]+$/u.test(username)) reject("登录名无效");
  if (embeddedUser !== undefined && savedUser && embeddedUser !== savedUser) reject("来源用户名字段冲突，请在源会话中核对");
  if (embeddedUser === undefined && !savedUser) notes.push("源会话未保存用户名，请核对系统登录名");
  if (group.some(segment => segment === "." || segment === "..")) reject("来源分组路径无效");
  const keyPath = text(record, "ssh.identityFilePath");
  const platformKeys = Object.keys(record).filter(key => key.startsWith("ssh.identityFilePath.") && present(record[key]));
  if (keyPath) notes.push("仅保留私钥路径，私钥文件未复制，请在本机核对路径和格式；私钥口令需重新填写");
  if (platformKeys.length) notes.push("来源含平台专用私钥路径，未自动选择，请在本机重新指定私钥");
  // session.autoLogin 是加密登录数据，session.oneKey 是凭据引用，均不能当作明文密码。
  if (present(record["session.autoLogin"]) || present(record["session.oneKey"])) notes.push("WindTerm 已保存的登录凭据无法解密或解析，请重新填写密码或私钥口令");
  const proxy = text(record, "session.proxy");
  if (proxy && proxy.toLowerCase() !== "none") notes.push("代理或跳板配置不迁移，请手动配置");
  if (present(record["ssh.tunnels"])) notes.push("SSH 端口转发不迁移，请手动配置");
  if (present(record["ssh.authAgent"])) notes.push("SSH Agent 认证配置不迁移，请核对认证方式");
  // 未知脚本键仅提示，不解释、不执行；autoLogin 本身也可能包含交互登录步骤。
  if (Object.entries(record).some(([key, value]) => /script|command|forward/i.test(key) && present(value))) notes.push("脚本、自动命令或转发配置不迁移");
  const connection = connectionOf({
    name: text(record, "session.label") || `${username}@${host}`,
    host, username, port: portValid ? port : 22, keyPath,
  });
  return { connection, group: group.join("/"), jump: "", origin: "WindTerm",
    blocked, issue: notes.length ? notes.join("；") : undefined };
}

/** JSON.parse 无递归回调；随后用显式栈限制异常配置的嵌套，避免递归爆栈。 */
function checkDepth(data: unknown): void {
  const pending = [{ value: data, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (!value || typeof value !== "object") continue;
    if (depth > 32) throw new Error("WindTerm JSON 嵌套超过 32 层");
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") pending.push({ value: child, depth: depth + 1 });
    }
  }
}
