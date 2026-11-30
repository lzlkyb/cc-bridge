#!/usr/bin/env node
/**
 * 只读探测本机各 SSH 客户端的配置结构，输出「骨架」供确定字段映射用。
 *
 * ⚠️ 这个脚本永不输出密码值。命中的键名一律打成 `<secret N>`，
 *    即使加 --reveal 也不会显示（--reveal 只放开 host / username / port）。
 *
 * 用法：
 *   node tools/probe-ssh-clients.mjs                      # 默认脱敏
 *   node tools/probe-ssh-clients.mjs --reveal             # 显示主机名/用户名/端口
 *   node tools/probe-ssh-clients.mjs --out=probe.txt      # 同时写入文件
 *   node tools/probe-ssh-clients.mjs --extra=D:\a.json    # 额外探测指定文件（如 Termius 导出）
 *
 * 不做的事：不写任何文件（除 --out 指定），不联网，不解析 .xts/.rtsz 加密包。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const REVEAL = args.includes("--reveal");
const outArg = args.find(a => a.startsWith("--out="));
const extraArgs = args.filter(a => a.startsWith("--extra=")).map(a => a.slice(8));

const HOME = os.homedir();
const OS_USER = os.userInfo().username;
const PC_NAME = os.hostname();
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const DOCS = path.join(HOME, "Documents");
const APPDATA = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");

/** 键名命中即视为机密：永不输出值。 */
const SECRET_RE = /pass(word|wd|phrase)?|pwd|secret|token|credential|master/i;
/** 这些键名含 pass 但只是布尔/枚举配置，不算机密（抹掉了就看不到主密码策略）。 */
const NOT_SECRET_RE = /^(StorePasswords|PasswordsInRegistry|WhenToPromptForMasterPassword)$/i;
/** 需要区分「IP 还是域名」的键，默认也不出值。 */
const HOST_RE = /^(host|hostname|address|addr|server|ip|host_name)$/i;
const USER_RE = /^(user|username|user_name|login|account)$/i;
const PORT_RE = /^(port|portnumber|port_number)$/i;

const lines = [];
const log = (...parts) => { const line = parts.join(" "); lines.push(line); console.log(line); };

function maskHost(value) {
  if (REVEAL) return value;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return "<ipv4>";
  if (/^[0-9a-f:]+$/i.test(value) && value.includes(":")) return "<ipv6>";
  return `<hostname ${value.length}>`;
}

function maskValue(key, raw) {
  const value = String(raw);
  if (!NOT_SECRET_RE.test(key) && SECRET_RE.test(key)) return `<secret ${value.length}>`;
  if (HOST_RE.test(key)) return maskHost(value);
  if (USER_RE.test(key)) return REVEAL ? value : (value ? `${value[0]}***` : "<empty>");
  if (PORT_RE.test(key)) return /^\d+$/.test(value) ? `${value}` : "<non-numeric>";
  if (value === "") return "<empty>";
  if (/^-?\d+$/.test(value)) return "<int>";
  if (/^(true|false|yes|no|0|1)$/i.test(value) && value.length <= 5) return value;
  return `<str ${value.length}>`;
}

/* ---------- 骨架提取：每种格式只输出「键名/属性名 + 脱敏值」 ---------- */

function skeletonXml(text) {
  const tags = new Map();
  const attrRe = /<([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*\/?>/g;
  for (const m of text.matchAll(attrRe)) {
    const tag = m[1];
    const attrs = [...m[2].matchAll(/([\w.:-]+)\s*=\s*"([^"]*)"/g)];
    if (attrs.length === 0) { if (!tags.has(tag)) tags.set(tag, new Map()); continue; }
    if (!tags.has(tag)) tags.set(tag, new Map());
    for (const a of attrs) {
      const bag = tags.get(tag);
      if (!bag.has(a[1])) bag.set(a[1], maskValue(a[1], a[2]));
    }
  }
  return [...tags.entries()].map(([tag, bag]) => {
    if (bag.size === 0) return `  <${tag}>`;
    return [...bag.entries()].map(([k, v]) => `  <${tag}>@${k} = ${v}`).join("\n");
  }).join("\n");
}

function skeletonJson(value, prefix = "", depth = 0, seen = new Set()) {
  if (depth > 6) return "  …";
  if (value === null) return `  ${prefix} = <null>`;
  if (Array.isArray(value)) {
    const head = `  ${prefix}[] (len ${value.length})`;
    if (value.length === 0) return `${head} = <empty>`;
    return head + "\n" + skeletonJson(value[0], `${prefix}[]`, depth + 1, seen);
  }
  if (typeof value === "object") {
    return Object.entries(value).map(([k, v]) => {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object") return skeletonJson(v, maskKey(key), depth + 1, seen);
      return `  ${maskKey(key)} = ${maskValue(k, v)}`;
    }).join("\n");
  }
  return `  ${maskKey(prefix)} = ${maskValue(prefix.split(".").pop(), value)}`;
}

/**
 * INI/JSON 的**键名**里经常嵌着主机和用户名（MobaXterm 的 `[Passwords]` 键就是
 * `ssh22:user@host`，`[Sesspass]` 是 `用户@计算机名`），只脱敏值是不够的。
 */
function maskKey(key) {
  if (REVEAL) return key;
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return String(key)
    .replace(/^(.*?)([^\s@:]+)@(.+)$/, (_m, pre) => `${pre}<u>@<h>`)
    .replace(/\d{1,3}(\.\d{1,3}){3}/g, "<ip>")
    .replace(/\(([^)]*)\)/g, "(<n>)")
    // 段名里也会嵌计算机名（MobaXterm 的 WindowPos_<PC>_2560_1440）
    .replace(new RegExp(escape(PC_NAME), "gi"), "<pc>")
    .replace(new RegExp(escape(OS_USER), "gi"), "<u>");
}

function skeletonIni(text) {
  const out = [];
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { section = sec[1]; out.push(`  [${maskKey(section)}]`); continue; }
    const kv = line.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (!kv) continue;
    out.push(`  ${maskKey(kv[1])} = ${maskValue(kv[1], kv[2])}`);
    // MobaXterm 把整条会话压成一行 % 分隔的串，只看 <str 215> 是没法定字段位的。
    if (/bookmark|session/i.test(section) && (kv[2].match(/%/g) ?? []).length >= 4) {
      const parts = kv[2].split("%");
      const role = ["f0", "host", "port", "user"];
      const head = parts.slice(0, 10)
        .map((p, i) => `[${i}]=${maskValue(role[i] ?? `f${i}`, p)}`).join(" ");
      out.push(`     └ 按 % 拆 ${parts.length} 段：${head}${parts.length > 10 ? " …" : ""}`);
    }
  }
  return out.join("\n");
}

function skeletonYaml(text) {
  const out = [];
  const stack = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const indent = rawLine.match(/^\s*/)[0].length;
    const m = rawLine.match(/^\s*-?\s*([\w.$-]+):\s*(.*)$/);
    if (!m) continue;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const full = [...stack.map(s => s.key), m[1]].join(".");
    if (m[2] === "") { stack.push({ indent, key: m[1] }); out.push(`  ${full}:`); }
    else out.push(`  ${full} = ${maskValue(m[1], m[2].replace(/^["']|["']$/g, ""))}`);
  }
  return out.join("\n");
}

function skeletonReg(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const section = rawLine.match(/^\[(.+)\]$/);
    if (section) { out.push(`  [${maskKey(section[1])}]`); continue; }
    const kv = rawLine.match(/^"([^"]+)"=(.*)$/);
    if (kv) {
      const v = kv[2].startsWith('"') ? kv[2].slice(1, -1) : kv[2];
      out.push(`  ${kv[1]} = ${maskValue(kv[1], v)}`);
    }
  }
  return out.join("\n");
}

function skeletonOpenSsh(text) {
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(\w+)\s*=?\s*(.*)$/);
    if (m) out.push(`  ${m[1]} = ${maskValue(m[1], m[2])}`);
  }
  return out.join("\n");
}

function detectKind(file) {
  const ext = path.extname(file).toLowerCase();
  if (path.basename(file) === "config" && path.basename(path.dirname(file)) === ".ssh") return "openssh";
  if (ext === ".reg") return "reg";
  if (ext === ".json") return "json";
  // .xsh 两家格式：Xshell 5 是 INI，6/7 是 XML。不能只看后缀，要嗅内容。
  if (ext === ".xml" || ext === ".xfp" || ext === ".mxt") return "xml";
  if (ext === ".ini" || ext === ".cnf") return "ini";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  const head = readHead(file);
  if (/^\s*<[?A-Za-z!]/.test(head)) return "xml";
  if (/^\s*[[{]/.test(head)) return head.trimStart().startsWith("[") && /\n\[/.test(head) ? "ini" : "json";
  if (/^\s*(Windows Registry Editor|REGEDIT4)/.test(head)) return "reg";
  return "ini";
}

function readHead(file) {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    const b = buf.subarray(0, n);
    // UTF-16LE BOM：.reg 导出常见
    if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString("utf16le");
    if (b[0] === 0xef && b[1] === 0xbb) return b.subarray(3).toString("utf8");
    return b.toString("utf8");
  } catch { return ""; }
}

function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf[0] === 0xfe && buf[1] === 0xff) return buf.subarray(2).swap16().toString("utf16le");
  if (buf[0] === 0xef && buf[1] === 0xbb) return buf.subarray(3).toString("utf8");
  return buf.toString("utf8");
}

function skeletonFor(kind, text) {
  switch (kind) {
    case "xml": return skeletonXml(text);
    case "json": {
      const parsed = JSON.parse(text);
      return skeletonJson(parsed);
    }
    case "yaml": return skeletonYaml(text);
    case "reg": return skeletonReg(text);
    case "openssh": return skeletonOpenSsh(text);
    default: return skeletonIni(text);
  }
}

/* ---------- 来源定义 ---------- */

/** 读一个注册表值，失败一律返回 null（不安装、无权限、被策略拦都属于正常情况）。 */
function regValue(keyPath, valueName) {
  if (!IS_WIN) return null;
  try {
    const out = execFileSync("reg", ["query", keyPath, "/v", valueName], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true,
    });
    const hit = out.match(new RegExp(`${valueName}\\s+REG_\\w+\\s+(.+?)\\s*$`, "m"));
    return hit ? hit[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Xshell 的会话目录不能硬编码：用户可以改 UserData 位置，注册表里的 UserDataPath 才是真路径。
 * 该值若是 `…\NetSarang Computer\7` 这类以版本号结尾的，还要再接 \Xshell\Sessions。
 */
function xshellDirs() {
  const dirs = [];
  for (const v of ["5", "6", "7", "8"]) {
    const userData = regValue(`HKCU\\Software\\NetSarang\\Xshell\\${v}\\UserData`, "UserDataPath");
    if (userData) {
      // 以版本号结尾（…\NetSarang Computer\7）时真实目录还要再接一层；否则把几种可能都当候选。
      if (/[\\/](5|6|7|8)$/.test(userData)) {
        dirs.push(path.join(userData, "Xshell", "Sessions"));
      } else {
        dirs.push(userData, path.join(userData, "Xshell", "Sessions"), path.join(userData, "Sessions"));
      }
    }
  }
  // 注册表读不到时的默认位置（覆盖冷门安装路径）
  for (const v of ["5", "6", "7", "8"]) {
    dirs.push(v === "5"
      ? path.join(DOCS, "NetSarang", "Xshell", "Sessions")
      : path.join(DOCS, "NetSarang Computer", v, "Xshell", "Sessions"));
    dirs.push(path.join(APPDATA, "NetSarang", `Xshell${v === "5" ? "" : v}`, "Sessions"));
  }
  dirs.push(path.join(APPDATA, "NetSarang", "Xshell", "Sessions"));
  return [...new Set(dirs)];
}

const SOURCES = [
  { id: "openssh", label: "OpenSSH", files: () => [path.join(HOME, ".ssh", "config")] },
  { id: "xshell", label: "Xshell", dirs: xshellDirs() },
  {
    id: "finalshell", label: "FinalShell",
    dirs: [path.join(LOCALAPPDATA, "finalshell", "conn"), path.join(HOME, ".finalshell", "conn")],
  },
  { id: "mobaxterm", label: "MobaXterm", files: () => [path.join(DOCS, "MobaXterm", "MobaXterm.ini"), path.join(APPDATA, "MobaXterm", "MobaXterm.ini")],
    hint: "便携版放在任意目录，用 --extra=<MobaXterm.ini 的完整路径>；注册表版本次不读（需管理员权限的 HKEY_USERS 挂载）" },
  {
    id: "securecrt", label: "SecureCRT",
    dirs: IS_MAC
      ? [path.join(HOME, "Library", "Application Support", "VanDyke", "SecureCRT", "Config", "Sessions")]
      : [path.join(APPDATA, "VanDyke", "Config", "Sessions")],
  },
  { id: "winscp", label: "WinSCP", files: () => [path.join(APPDATA, "WinSCP.ini")] },
  {
    id: "electerm", label: "electerm",
    files: () => [path.join(HOME, ".electerm", "bookmarks.json"), path.join(HOME, ".config", "electerm", "bookmarks.json")],
  },
  {
    id: "tabby", label: "Tabby",
    files: () => IS_MAC
      ? [path.join(HOME, "Library", "Application Support", "tabby", "config.yaml")]
      : [path.join(APPDATA, "tabby", "config.yaml")],
  },
  { id: "mremoteng", label: "mRemoteNG", files: () => [path.join(APPDATA, "mRemoteNG", "confCons.xml")] },
  { id: "windterm", label: "WindTerm", dirs: [path.join(HOME, ".wind", "profiles"), path.join(HOME, ".wind")] },
];

/* ---------- 注册表 ---------- */

function probeRegistry(key) {
  if (!IS_WIN) return null;
  try {
    const buf = execFileSync("reg", ["query", key, "/s"], { encoding: "buffer", stdio: ["ignore", "pipe", "ignore"] });
    const text = buf.toString("latin1");
    const sessions = new Set();
    const valueNames = new Set();
    for (const line of text.split(/\r?\n/)) {
      const sk = line.match(/^(HKEY_[^\r\n]+?)\s*$/);
      if (sk) sessions.add(sk[1].split("\\").pop());
      const v = line.match(/^\s{4}(\S[^\r\n]*?)\s+REG_\w+\s/);
      if (v && !/^HKEY_/.test(v[1])) valueNames.add(v[1]);
    }
    return { sessions: sessions.size, values: [...valueNames].sort() };
  } catch {
    return null;
  }
}

/* ---------- 探测 ---------- */

function probeSource(source) {
  const found = [];
  if (source.files) {
    for (const f of source.files()) if (safeExists(f)) found.push(f);
  }
  if (source.dirs) {
    for (const d of source.dirs) {
      if (!safeExists(d)) continue;
      for (const name of safeReaddir(d)) {
        const full = path.join(d, name);
        if (safeIsFile(full)) found.push(full);
      }
      if (found.length) break;
    }
  }
  return found;
}

const safeExists = p => { try { return fs.existsSync(p); } catch { return false; } };
const safeIsFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const safeReaddir = p => { try { return fs.readdirSync(p); } catch { return []; } };

/** 路径里带着 Windows 用户名，输出前换成 ~（正反斜杠两种写法都要认）。 */
const shortPath = p => String(p)
  .replace(HOME, "~")
  .replace(HOME.replace(/\\/g, "/"), "~");

log(`SSH 客户端配置探测 — ${new Date().toISOString()} — ${process.platform}`);
log(`主机名：${REVEAL ? os.hostname() : "<hidden>"}（--reveal ${REVEAL ? "已开启" : "未开启，主机/用户名已脱敏"}）`);
log("密码字段永远不输出值，只显示长度。");
log("");

let totalSecrets = 0;
let anyFound = false;

for (const source of SOURCES) {
  const files = probeSource(source);

  if (files.length === 0) {
    // 仍列出探测过的路径，方便判断「没装」还是「路径不对」
    const tried = [...(source.files?.() ?? []), ...(source.dirs ?? [])];
    log(`## ${source.label} — 未找到`);
    for (const t of tried.slice(0, 6)) log(`   tried: ${shortPath(t)}`);
    if (source.hint) log(`   ${source.hint}`);
    log("");
    continue;
  }

  anyFound = true;
  const kinds = new Map();
  for (const f of files) {
    const k = detectKind(f);
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  log(`## ${source.label} — ${files.length} 个文件（${[...kinds].map(([k, n]) => `${k}×${n}`).join(", ")}）`);
  log(`   目录：${shortPath(source.dirs?.find(d => safeExists(d)) ?? path.dirname(files[0]))}`);

  // 骨架取前 3 个文件，去重后输出
  const skeletons = new Map();
  let secretFiles = 0;
  const versions = new Set();
  for (const f of files.slice(0, 3)) {
    try {
      const kind = detectKind(f);
      const text = readText(f);
      const sk = skeletonFor(kind, text);
      if (sk) skeletons.set(sk, (skeletons.get(sk) ?? 0) + 1);
      if (SECRET_RE.test(text.replace(/<[^>]*>/g, " "))) secretFiles++;
      for (const m of text.matchAll(/[Vv]ersion["']?\s*[=>:]\s*["']?([\d.]+)/g)) versions.add(m[1]);
    } catch (error) {
      log(`   !! 解析失败 ${path.basename(f)}: ${String(error.message || error).slice(0, 80)}`);
    }
  }
  if (versions.size) log(`   Version 值：${[...versions].sort().join(", ")}`);
  if (secretFiles) { totalSecrets += secretFiles; log(`   含 password 类字段的文件：${secretFiles}/${Math.min(3, files.length)}（样本）`); }

  let printed = 0;
  if (skeletons.size === 0) log("   （没有可识别的键，可能是空文件或格式不认识）");
  for (const [sk] of skeletons) {
    if (printed++ >= 2) { log("   …（其余文件骨架相同，已省略）"); break; }
    log("   骨架：");
    for (const line of sk.split("\n")) log(`   ${line}`);
  }
  log("");
}

// PuTTY / WinSCP 注册表
if (IS_WIN) {
  for (const [label, key] of [
    ["PuTTY（注册表）", "HKCU\\Software\\SimonTatham\\PuTTY\\Sessions"],
    ["WinSCP（注册表）", "HKCU\\Software\\Martin Prikryl\\WinSCP 2\\Sessions"],
    ["MobaXterm（注册表）", "HKCU\\Software\\Mobatek\\MobaXterm"],
  ]) {
    const r = probeRegistry(key);
    if (!r) { log(`## ${label} — 未找到或无权限`); log(""); continue; }
    anyFound = true;
    log(`## ${label} — ${r.sessions} 个会话`);
    log(`   值名：${r.values.join(", ") || "<无>"}`);
    log("");
  }
}

// 额外文件（Termius 导出等）
for (const f of extraArgs) {
  if (!safeExists(f)) { log(`## 额外文件 ${f} — 不存在`); continue; }
  try {
    const kind = detectKind(f);
    log(`## 额外文件 ${path.basename(f)}（${kind}）`);
    const sk = skeletonFor(kind, readText(f));
    for (const line of sk.split("\n").slice(0, 80)) log(`   ${line}`);
    log("");
  } catch (error) {
    log(`## 额外文件 ${path.basename(f)} — 解析失败：${String(error.message || error).slice(0, 120)}`);
  }
}

log("---");
log(anyFound ? "探测完成。" : "一个客户端都没找到：确认这些软件装在本机，或把 --extra=<文件路径> 指向导出的会话文件。");
log(`机密字段（密码/口令）出现过的样本文件：${totalSecrets} 个 —— 脚本会读文件，但从不输出其值。`);

if (outArg) {
  const target = outArg.slice(6);
  fs.writeFileSync(target, lines.join("\n") + "\n", "utf8");
  console.log(`\n已写入 ${shortPath(target)}`);
}
