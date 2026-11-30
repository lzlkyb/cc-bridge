import {
  connectionOf,
  pick,
  stripExtension,
  toPort,
  validate,
} from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

const ORIGIN = "Xshell";

/**
 * Xshell 会话（`.xsh`）解析。
 *
 * 🔴 必须双通道：Xshell 5 起把会话写成 XML，但更早的版本（以及部分被工具改写的
 * 文件）是行式 `Key=Value`。单走一条会在另一代上**静默导出 0 条**——用户只会看到
 * 「探测到 12 个会话，导入 0 条」，比报错还难查。
 */
export function parseXshell(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];
  const fromXml = parseXmlChannel(file.content, ctx);
  if (fromXml.length) return fromXml;
  return parseLineChannel(file.content, ctx);
}

function parseXmlChannel(content: string, ctx: ParseContext): ParsedHost[] {
  if (!content.includes("<")) return [];

  // 🔴 不用 DOMParser：它依赖运行时提供 DOM，单测环境（node）里根本没有，
  // 一旦调用就抛 ReferenceError。手写扫描既零依赖、又能精确覆盖
  // `Object` 之间不嵌套这一已知结构，不必为一份配置文件引入 XML 解析器。
  const hosts: ParsedHost[] = [];
  for (const match of content.matchAll(/<Object\b([^>]*)>([\s\S]*?)<\/Object>/gi)) {
    const attrs = match[1];
    const body = match[2];
    const host = elementText(body, "Host");
    // Type 属性可能缺失，此时以「有没有 Host」判断是不是连接对象
    if (!/connection/i.test(attribute(attrs, "Type")) && !host) continue;

    hosts.push(
      ...toHost(
        {
          host,
          port: elementText(body, "Port"),
          username: elementText(body, "UserName") || elementText(body, "User"),
          password: elementText(body, "Password"),
          protocol: elementText(body, "Protocol"),
          // 档位既可能在 Object 的 Version 属性上，也可能是子元素
          version: attribute(attrs, "Version") || elementText(body, "Version"),
        },
        elementText(body, "Name"),
        ctx,
      ),
    );
  }
  return hosts;
}

function parseLineChannel(content: string, ctx: ParseContext): ParsedHost[] {
  const fields: Record<string, string> = Object.create(null);
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith(";") || line.startsWith("#") || line.startsWith("[")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    // 先出现的键优先，与 INI 处理保持一致
    if (!(key in fields)) fields[key] = line.slice(eq + 1).trim();
  }
  if (!fields.host && !fields.hostname) return [];
  return toHost(
    {
      host: pick(fields, ["host", "hostname"]),
      port: pick(fields, ["port"]),
      username: pick(fields, ["username", "user"]),
      password: pick(fields, ["password"]),
      protocol: pick(fields, ["protocol"]),
      version: pick(fields, ["version"]),
    },
    pick(fields, ["name"]),
    ctx,
  );
}

function toHost(
  fields: Record<string, string>,
  rawName: string,
  ctx: ParseContext,
): ParsedHost[] {
  const host = fields.host.trim();
  if (!host) return [];

  // `<Name>` 可能是 `Sessions\prod.xsh` 这样的相对路径，目录部分就是分组
  const segments = rawName.split(/[\\/]/).filter(Boolean);
  // 部分版本把 `Sessions\` 前缀也写进 Name，它不该变成组名
  if (segments.length > 1 && segments[0].toLowerCase() === "sessions") segments.shift();
  const name = stripExtension(segments.pop() ?? "");
  const group = segments.join(" / ");
  const username = fields.username.trim() || ctx.username;
  const port = toPort(fields.port);
  const password = fields.password.trim();

  const protocol = fields.protocol.trim();
  const issue =
    validate(host, username, port) ??
    (protocol && !/^ssh/i.test(protocol) ? `非 SSH 会话（${protocol}）` : undefined);

  return [
    {
      connection: connectionOf({
        name: name || `${username}@${host}`,
        host,
        port,
        username,
      }),
      jump: "",
      group,
      // 空密码不产生 SecretRef：省掉一次必然失败的解密调用
      secret: password
        ? {
            client: "xshell",
            value: password,
            sessionVersion: fields.version.trim() || undefined,
            login: username,
          }
        : undefined,
      issue,
      origin: ORIGIN,
    },
  ];
}

/** 取某标签的文本内容。`\b` 保证 `<User` 不会误配 `<UserName>`。 */
function elementText(body: string, name: string): string {
  const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(body);
  return match ? decodeEntities(match[1]).trim() : "";
}

/** 取标签属性值。 */
function attribute(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i").exec(attrs);
  return match ? decodeEntities(match[1]).trim() : "";
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** 会话名/主机名里可能出现 `&amp;` 之类的转义，不解就会带着实体解码后的原文写库。 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code =
        name[1].toLowerCase() === "x"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}
