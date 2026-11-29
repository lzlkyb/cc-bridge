#!/usr/bin/env node
/**
 * 项目构建产物清理（A 组白名单）
 *
 * 背景（2026-11-29）：一次手工清理释放了约 89.8 GiB，其中 `target/debug` 一项
 * 就占 88 GB。这类产物随时能重建，但没人盯着就会一直长；把它做成脚本后由
 * 定时提醒驱动「看一眼、确认再删」，比想起来才手动删可靠。
 *
 * ── 安全边界（脚本存在的意义就是不越线）─────────────────────────────
 * 1. 只认下面 TARGETS 白名单里的 A 组 8 项，全部是可重建产物。
 *    明确不碰：源码、配置、文档、测试、`.workbuddy/`、`.git/`、`.githooks/`、
 *    B 组（`desktop/design-preview/`、插件 types、两个排障脚本、两个已入库 .pyc）。
 * 2. 路径必须解析到项目根以内；白名单是硬编码相对路径，不接受命令行传入路径。
 * 3. 递归扫描符号链接 / junction：发现任意一个就跳过整项并报错。Windows 上
 *    `rm -rf` 跟随 junction 会删掉链接指向的外部目录，这是必须挡住的事故。
 * 4. 编译期间不删 `target/`：检测到 cargo/rustc 进程就跳过并报错，避免把正在
 *    跑的编译从脚下抽走。
 * 5. 默认 dry-run，只列清单和体积；只有显式 `--apply` 才删除，删后逐项核验。
 *
 * ── 用法 ────────────────────────────────────────────────────────────
 *   node tools/clean-build-artifacts.mjs              # 预览，不删
 *   node tools/clean-build-artifacts.mjs --apply      # 真正删除
 *   node tools/clean-build-artifacts.mjs --json       # 机器可读（定时提醒消费）
 *
 * 退出码：0 = 全部正常（含「没有可清理项」）；1 = 有删除失败或安全拦截。
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A 组 8 项：只列可重建产物。新增条目前先确认它不在 B 组、且能重建。 */
const TARGETS = [
  { rel: "desktop/src-tauri/target", category: "Rust 构建产物", rebuild: "cargo build / cargo test 重建" },
  { rel: "desktop/node_modules", category: "前端依赖缓存", rebuild: "cd desktop && npm install" },
  { rel: "node_modules", category: "根依赖壳", rebuild: "npm install" },
  { rel: "desktop/dist", category: "前端构建产物", rebuild: "npm run vite:build" },
  { rel: "desktop/src-tauri/gen", category: "Tauri 生成代码", rebuild: "构建时自动生成" },
  { rel: ".impeccable", category: "审查临时产物", rebuild: "无需重建" },
  { rel: "desktop/.impeccable", category: "审查临时产物", rebuild: "无需重建" },
  { rel: "desktop/src-tauri/icons/backup_20260709_185231", category: "旧图标备份", rebuild: "无需重建" },
];

const APPLY = process.argv.includes("--apply");
const AS_JSON = process.argv.includes("--json");

/** 拒绝任何解析到项目根以外的路径。 */
function insideRoot(abs) {
  const rel = path.relative(ROOT, abs);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** 递归找出符号链接 / junction。只读，不跟随。 */
function findLinks(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        out.push(p);
        continue; // 不进去，避免跟随
      }
      if (st.isDirectory()) findLinks(p, out);
    } catch {
      // 单文件读不到就跳过；真正的问题会在删除阶段暴露
    }
  }
  return out;
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = path.join(cur, entry.name);
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) stack.push(p);
        else total += st.size;
      } catch {
        // 忽略读不到的单个文件
      }
    }
  }
  return total;
}

function isRunning(name) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "tasklist",
        ["/NH", "/FI", `IMAGENAME eq ${name}.exe`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
      );
      return out.toLowerCase().includes(`${name}.exe`);
    }
    execFileSync("pgrep", ["-x", name], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function freeGb() {
  try {
    const s = fs.statfsSync(ROOT);
    return (s.bavail * s.bsize) / 1024 ** 3;
  } catch {
    return null;
  }
}

const results = [];
let compileCheck = null;

for (const target of TARGETS) {
  const abs = path.resolve(ROOT, target.rel);
  const item = {
    path: target.rel,
    category: target.category,
    rebuild: target.rebuild,
    present: false,
    bytes: 0,
    action: "absent",
    reason: "",
  };

  if (!insideRoot(abs)) {
    item.action = "blocked";
    item.reason = "路径越出项目根，已拒绝";
    results.push(item);
    continue;
  }
  if (!fs.existsSync(abs)) {
    results.push(item);
    continue;
  }

  item.present = true;
  const links = findLinks(abs);
  if (links.length) {
    item.action = "blocked";
    item.reason = `发现 ${links.length} 个符号链接 / junction，跳过以免删掉外部目标`;
    results.push(item);
    continue;
  }

  if (target.rel === "desktop/src-tauri/target") {
    compileCheck ??= {
      cargo: isRunning("cargo"),
      rustc: isRunning("rustc"),
    };
    if (compileCheck.cargo || compileCheck.rustc) {
      item.action = "blocked";
      item.reason = `编译仍在运行（cargo=${compileCheck.cargo}, rustc=${compileCheck.rustc}），跳过`;
      results.push(item);
      continue;
    }
  }

  item.bytes = dirSize(abs);

  if (!APPLY) {
    item.action = "would-delete";
  } else {
    try {
      fs.rmSync(abs, { recursive: true, force: true });
      item.action = fs.existsSync(abs) ? "failed" : "deleted";
      if (item.action === "failed") item.reason = "删除后目录仍然存在";
    } catch (err) {
      item.action = "failed";
      item.reason = err?.message || String(err);
    }
  }
  results.push(item);
}

const reclaimable = results
  .filter((r) => r.action === "would-delete" || r.action === "deleted")
  .reduce((sum, r) => sum + r.bytes, 0);
const gib = (bytes) => (bytes / 1024 ** 3).toFixed(2);

if (AS_JSON) {
  console.log(JSON.stringify({
    root: ROOT,
    mode: APPLY ? "apply" : "dry-run",
    freeGB: freeGb() === null ? null : Number(freeGb().toFixed(2)),
    reclaimableGB: Number(gib(reclaimable)),
    results,
  }, null, 2));
} else {
  const mode = APPLY ? "执行删除" : "预览（未删除任何文件）";
  console.log(`[清理] ${mode} · 项目 ${ROOT}`);
  const shown = results.filter((r) => r.present);
  if (!shown.length) {
    console.log("  项目已干净：没有 A 组构建产物可清理。");
  }
  for (const r of shown) {
    const size = `${(r.bytes / 1024 / 1024).toFixed(1)} MB`;
    const verb = {
      "would-delete": "可删除",
      deleted: "已删除",
      absent: "不存在",
      blocked: "已拦截",
      failed: "失败",
    }[r.action];
    console.log(`  ${verb}  ${r.path}  [${r.category}]  ${size}`);
    if (r.reason) console.log(`         原因：${r.reason}`);
    if (r.action === "would-delete" || r.action === "deleted") {
      console.log(`         重建：${r.rebuild}`);
    }
  }
  const free = freeGb();
  console.log(
    `  合计${APPLY ? "释放" : "可释放"} ${gib(reclaimable)} GiB` +
    (free === null ? "" : `；磁盘剩余 ${free.toFixed(1)} GiB`),
  );
  if (!APPLY) console.log('  要真正删除，追加 --apply；B 组与源码/配置/文档/测试不在白名单内。');
}

if (results.some((r) => r.action === "failed" || r.action === "blocked")) {
  process.exitCode = 1;
}
