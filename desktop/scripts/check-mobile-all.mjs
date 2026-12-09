/* global fetch, setTimeout */
// 手机页人工验收入口：`npm run check:mobile`。
//
// 这几套用例守的是 jsdom 测不到的东西——软键盘挤压、滚动条位置、表格横向滚动、
// 手势与系统返回。它们要真浏览器 + 一份带假 API 的整站，所以**不进** CI 与 pre-push
// （跑一次一两分钟，还要求本机装了 Edge 或改 `CCB_BROWSER`）。
//
// 为什么要一个总入口：五个脚本原先各自要求「先手动起 `--serve`」且端口写死在各处
// （59117 / 59119 混用），结果是谁也没跑。这里统一起服务、统一端口、跑完关掉。
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..");
// 各脚本默认 `require.resolve('playwright')`，但本仓只装了 `playwright-core`（不下载浏览器，
// 用系统 Edge）。这里先解析一次、通过 `CCB_PLAYWRIGHT_MODULE` 传给子进程，省得每套各自踩。
const require = createRequire(import.meta.url);
const playwrightModule = ["playwright", "playwright-core"].reduce((found, name) => {
  if (found) return found;
  try {
    return require.resolve(name);
  } catch {
    return "";
  }
}, "");
// `check-mobile-swipe.mjs` 把地址写死成 59117，所以端口不能随便换。
const port = Number(process.env.PORT || 59117);
const base = `http://127.0.0.1:${port}/`;

/** 依赖 `--serve` 实例的用例（它们用 `CCB_REVIEW_URL` 指过去）。 */
const suites = [
  "check-mobile-keyboard.mjs",
  "check-mobile-pan.mjs",
  "check-mobile-touch.mjs",
  "check-mobile-regressions.mjs",
  "check-mobile-sheets.mjs",
  "check-mobile-swipe.mjs",
];

/**
 * 允许「失败一次再重试」的用例。
 *
 * `check-mobile-web.mjs` **不在**里面：它的两处抖动（面板几何、短距下滑）已经治掉
 * ——2026-12-08 把「改视口」统一成等 `--app-height` 落定、拖拽起点等连续两帧几何不变、
 * 滑动后等惯性停止。既然根因清了就不该再重试，否则真回归也会被第二次侥幸盖住。
 * 其余四套还没做过同类治理，先保留一次重试。
 */
const retryable = new Set(suites.filter(suite => suite !== "check-mobile-touch.mjs"));

const run = (file, env = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(here, file)], {
      cwd: desktop,
      env: {
        // 空串 = 让脚本自己 `require.resolve`（各脚本都写成 `|| require.resolve(...)`）。
        CCB_PLAYWRIGHT_MODULE: playwrightModule,
        ...process.env,
        ...env,
      },
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${file} 退出码 ${code}`))
    );
  });

// 存活探针的 nonce：让「起服务」这件事可证。只等「有进程回 200」时，上一版服务
// 还占着端口也会被当成自己的——整套专项就对着旧源码通过（2026-12-09 审查 §3.13）。
const nonce = `${process.pid}-${Date.now().toString(36)}`;

const waitForServer = async (deadline = Date.now() + 20_000) => {
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`手机页面服务已退出（退出码 ${server.exitCode}）：端口 ${port} 可能被占用`);
    }
    try {
      const res = await fetch(`${base}__ccb_ping`);
      if (res.ok && (await res.text()) === nonce) return;
    } catch {
      // 还没起来：继续等。
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`手机页面服务没起来（或端口 ${port} 上是别的进程）：${base}`);
};

const server = spawn(process.execPath, [join(here, "check-mobile-web.mjs"), "--serve"], {
  cwd: desktop,
  env: { ...process.env, PORT: String(port), CCB_REVIEW_NONCE: nonce },
  stdio: "ignore",
});

const failed = [];
try {
  await waitForServer();
  // 先跑整站（它自带服务与截图），再跑各专项。
  const order = ["check-mobile-web.mjs", ...suites];
  for (const suite of order) {
    const attempts = retryable.has(suite) ? 2 : 1;
    let passed = false;
    for (let attempt = 1; attempt <= attempts && !passed; attempt++) {
      try {
        await run(suite, { CCB_REVIEW_URL: base });
        passed = true;
        console.log(`✅ ${suite}${attempt > 1 ? "（重试后通过）" : ""}`);
      } catch (error) {
        if (attempt < attempts) {
          console.warn(`↻ ${suite} 第 1 次失败（${error.message}），重试一次`);
        } else {
          failed.push(suite);
          console.error(`❌ ${suite}：${error.message}`);
        }
      }
    }
  }
} finally {
  server.kill();
}

if (failed.length) {
  console.error(`\n手机页验收失败 ${failed.length} 套：${failed.join("、")}`);
  process.exit(1);
}
console.log("\n手机页验收全部通过。截图在 .impeccable/review/ 下。");
