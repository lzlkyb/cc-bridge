import { connectionOf, toPort, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

/**
 * Tabby（`config.yaml`）解析。
 *
 * 项目里只有一个 YAML **语法高亮**包（`@codemirror/lang-yaml`），没有解析库。
 * 为一份会话文件引入完整 YAML 解析器不划算，这里只认 tabby 已知的扁平结构：
 * `profiles:` 下每个 `-` 项，项内 `key: value` 全部压平收集（`options:` 这类
 * 值为空的嵌套键自然被跳过，它的子键各自进来）。
 *
 * 因此不支持锚点/多行字符串/流式写法。解析不出来时整份文件进失败列表并说明，
 * 而不是悄悄少导几条。
 */
export function parseTabbyYaml(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  const items = collectProfiles(file.content);
  if (!items.length) return [];

  return items.flatMap(fields => {
    const host = (fields.host ?? fields.hostname ?? "").trim();
    if (!host) return [];

    const type = (fields.type ?? "").trim().toLowerCase();
    if (type && type !== "ssh") return [];

    const username = (fields.user ?? fields.username ?? "").trim() || ctx.username;
    const port = toPort(fields.port);
    const keyPath = (fields["private key"] ?? fields.privatekey ?? "").trim();
    const password = (fields.password ?? "").trim();

    return [
      {
        connection: connectionOf({
          name: (fields.name ?? fields.title ?? "").trim() || `${username}@${host}`,
          host,
          port,
          username,
          keyPath,
        }),
        jump: "",
        group: "",
        plainPassword: password || undefined,
        issue: validate(host, username, port),
        origin: "",
      },
    ];
  });
}

/** 把 `profiles:` 段里的每个 `-` 项压平成一组键值。 */
function collectProfiles(content: string): Record<string, string>[] {
  const items: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  let inside = false;

  for (const raw of content.split("\n")) {
    const line = raw.trimEnd();
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;

    // 缩进为 0 的顶层键决定是否还在 profiles 段内
    if (!line.startsWith(" ") && !line.startsWith("-")) {
      inside = /^profiles:\s*$/.test(text);
      current = undefined;
      continue;
    }
    if (!inside) continue;

    if (text.startsWith("-")) {
      const item: Record<string, string> = Object.create(null);
      items.push(item);
      current = item;
      // `- id: xxx` 这种把首个键写在同行的写法
      assign(item, text.slice(1).trim());
      continue;
    }
    if (current) assign(current, text);
  }
  return items;
}

function assign(target: Record<string, string>, line: string): void {
  const colon = line.indexOf(":");
  if (colon <= 0) return;
  const key = line.slice(0, colon).trim().toLowerCase();
  // 去掉行尾注释与包裹引号
  const value = line
    .slice(colon + 1)
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^["']|["']$/g, "");
  // 值为空说明这是嵌套段的头（`options:`），它本身不入表
  if (key && value && !(key in target)) target[key] = value;
}
