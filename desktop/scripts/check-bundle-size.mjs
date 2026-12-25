#!/usr/bin/env node
/**
 * 前端产物体量门禁，在 `npm run vite:build` 之后跑。
 *
 * 为什么要（2026-12-20）：用户反馈「用久了卡、启动慢」，排查时才发现首屏要加载的 JS/CSS
 * 一直在悄悄变大，没有任何东西拦着。这里和 check-component-size 一样用**棘轮**：
 * 上限取当前实测值往上留一点余量，只许变小不许变大；真的瘦下来了，把数字一起调低。
 *
 * 首屏只看 index.html 直接引用的入口 JS/CSS——按需加载的分块不影响启动速度，
 * 只计入总量，防止整体膨胀。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = join(fileURLToPath(new URL(".", import.meta.url)), "..", "dist");
const KB = 1024;

// 2026-12-20 实测：首屏 JS 600KB（入口 410 + vendor 190）、首屏 CSS 296KB、全部 JS 3546KB。
// 2026-12-25 实测：首屏 JS 609KB、首屏 CSS 296KB、全部 JS 3571KB。全部 JS 增 25KB 来自之后新增的
// 电脑/浏览器操作设置卡、终端标签任务名与悬停卡片等界面功能（package.json 仅版本号变化，无新增第三方依赖），
// 首屏 JS/CSS 未跟着涨；按原留量口径把 totalJs 上限调到 3585KB。
const LIMITS = {
  entryJs: 610 * KB,
  entryCss: 305 * KB,
  totalJs: 3585 * KB,
};

const html = readFileSync(join(DIST, "index.html"), "utf8");
const entryBytes = (pattern) =>
  [...html.matchAll(pattern)].reduce((sum, [, path]) => sum + statSync(join(DIST, path)).size, 0);

const assets = join(DIST, "assets");
const actual = {
  // 入口脚本加上它预加载的 vendor 分块，启动时都要下载并解析。
  entryJs: entryBytes(/(?:<script[^>]+src|<link[^>]+rel="modulepreload"[^>]+href)="\/?([^"]+\.js)"/g),
  entryCss: entryBytes(/<link[^>]+href="\/?([^"]+\.css)"/g),
  totalJs: readdirSync(assets)
    .filter((name) => name.endsWith(".js"))
    .reduce((sum, name) => sum + statSync(join(assets, name)).size, 0),
};

const labels = { entryJs: "首屏 JS", entryCss: "首屏 CSS", totalJs: "全部 JS" };
let failed = false;
for (const key of Object.keys(LIMITS)) {
  const kb = Math.round(actual[key] / KB);
  const limit = Math.round(LIMITS[key] / KB);
  const over = actual[key] > LIMITS[key];
  failed ||= over;
  console.log(`${over ? "✗" : "✓"} ${labels[key]} ${kb}KB / 上限 ${limit}KB`);
  if (!over && LIMITS[key] - actual[key] > 30 * KB) {
    console.log(`  已比上限小 ${limit - kb}KB，可以把 LIMITS.${key} 调低`);
  }
}
if (failed) {
  console.error("前端产物超出体量上限：先看是不是把只在某一页用的库放进了首屏，确实需要再调高 LIMITS 并写明原因。");
  process.exit(1);
}
