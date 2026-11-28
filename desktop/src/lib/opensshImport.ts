import type { SshConnection } from "./types";

export type OpenSshSource = { content: string; path: string; home: string; username: string };
export type ImportHost = { connection: SshConnection; jump: string; issue?: string };

const tokenize = (value: string) => [...value.matchAll(/"([^"]*)"|'([^']*)'|([^\s#]+)|(#.*$)/g)]
  .filter(match => !match[4]).map(match => match[1] ?? match[2] ?? match[3]);
const aliasKey = (value: string) => value.toLowerCase();
const hostKeyOptions = ["hostkeyalias", "userknownhostsfile", "globalknownhostsfile", "knownhostscommand", "verifyhostkeydns", "hostkeyalgorithms", "revokedhostkeys", "checkhostip"];

function matchesHost(pattern: string, alias: string) {
  const glob = aliasKey(pattern);
  let index = 0, char = 0, star = -1, retry = 0;
  while (char < alias.length) {
    if (glob[index] === "*") { star = index++; retry = char; }
    else if (glob[index] === "?" || glob[index] === alias[char]) { index++; char++; }
    else if (star >= 0) { index = star + 1; char = ++retry; }
    else return false;
  }
  return /^\**$/.test(glob.slice(index));
}

export function parseOpenSsh({ content, home, username }: OpenSshSource) {
  const blocks: { patterns: string[]; values: Map<string, string> }[] = [{ patterns: ["*"], values: new Map() }];
  const aliases = new Set<string>();
  const unsupported = new Set<string>();
  let block: typeof blocks[number] | undefined = blocks[0];
  for (const line of content.split(/\r?\n/)) {
    const directive = /^\s*([a-z][\w-]*)\s*(?:=\s*)?(.*)$/i.exec(line);
    if (!directive) continue;
    const key = directive[1].toLowerCase();
    const args = tokenize(directive[2]);
    if (key === "host") {
      block = { patterns: args, values: new Map() };
      blocks.push(block);
      for (const alias of args) if (/^[\w.:-]+$/.test(alias)) aliases.add(aliasKey(alias));
    } else if (key === "match") {
      unsupported.add("Match");
      block = undefined;
    } else if (key === "include") {
      unsupported.add("Include");
    } else if (block && args[0] && !block.values.has(key)) {
      block.values.set(key, args[0]);
    }
  }
  const hosts: ImportHost[] = [...aliases].map(alias => {
    const values = new Map<string, string>();
    for (const { patterns, values: options } of blocks) {
      const matches = (pattern: string) => matchesHost(pattern, alias);
      if (patterns.some(pattern => pattern.startsWith("!") && matches(pattern.slice(1))) ||
          !patterns.some(pattern => !pattern.startsWith("!") && matches(pattern))) continue;
      for (const [key, value] of options) if (!values.has(key)) values.set(key, value);
    }
    const host = (values.get("hostname") ?? alias).replace(/%h/g, alias);
    const user = values.get("user") ?? username;
    const port = Number(values.get("port") ?? 22);
    const key = values.get("identityfile") ?? "";
    const jump = aliasKey(values.get("proxyjump") ?? "");
    const keyPath = key.startsWith("~/") ? `${home}/${key.slice(2)}` : key;
    const validJump = !jump || jump === "none" || (/^[\w.-]+$/.test(jump) && jump !== alias);
    const strictPolicy = values.get("stricthostkeychecking")?.toLowerCase();
    const hasCustomTrust = hostKeyOptions.some(option => values.has(option)) ||
      (strictPolicy !== undefined && strictPolicy !== "accept-new");
    const issue = !/^[\w.:%-]+$/.test(host) || host.startsWith("-") || !/^[\w.\\@-]+$/.test(user) || user.startsWith("-") ||
      !Number.isInteger(port) || port < 1 || port > 65535 ? "地址、登录名或端口无效"
      : !validJump ? "仅支持单个跳板机别名"
      : hasCustomTrust ? "包含专用主机指纹策略，请手动配置"
      : values.has("proxycommand") && values.get("proxycommand") !== "none" ? "暂不支持 ProxyCommand"
      : key.includes("%") || key.startsWith("~") && !key.startsWith("~/") ? "私钥路径包含未支持的变量"
      : undefined;
    return { connection: { id: "", name: alias, host, username: user, port, keyPath,
      authType: keyPath ? "key" : "password", rememberPassword: false, encryptedPassword: "",
      rememberPassphrase: false, encryptedPassphrase: "", proxyJumpId: "" }, jump: jump === "none" ? "" : jump, issue };
  });
  if (hosts.some(host => host.issue === "暂不支持 ProxyCommand")) unsupported.add("ProxyCommand");
  return { hosts, unsupported: [...unsupported], requiresReview: unsupported.has("Include") || unsupported.has("Match") };
}

export const sameImportHost = (existing: SshConnection, candidate: SshConnection) =>
  aliasKey(existing.name) === aliasKey(candidate.name) ||
  (aliasKey(existing.host) === aliasKey(candidate.host) && existing.port === candidate.port && existing.username === candidate.username);
