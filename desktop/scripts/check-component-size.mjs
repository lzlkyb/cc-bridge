#!/usr/bin/env node
/**
 * 组件体量门禁（规则 7 的机器执行版）。
 *
 * 为什么要写这个（2026-09-02）：“单个 .tsx 禁止超过 300 行”写在 CLAUDE.md 里，
 * 但**没有任何东西执行**，于是：
 *   - 实际有 5 个文件超标（最大 575 行），而豁免名单只登记了 1 个且行数已过期；
 *   - 它只在“有人恰好想起来”时生效，等于靠运气执行。
 *
 * 两个指标，缺一不可：
 *
 * 1. **行数**，且同时管 `.tsx` 与 `.ts`。只管 `.tsx` 的话，复杂度会直接搬家到 hooks 里
 *    躲计数器——本仓库就有现成例子：`useSshTransfer.ts` 345 行，是整个终端功能里
 *    最危险的代码（凭据填充、覆盖确认、取消语义），却因为扩展名是 `.ts` 而豁免。
 *
 * 2. **单个文件里的 `useState` + `useEffect` 总数**。这个比行数准：
 *    100 行 JSX 与 100 行异步状态逻辑的阅读成本差一个数量级。真实事故：
 *    `SshFileBrowser` 曾有 10 个 useState + 4 个 useEffect，新加的一个回写 effect
 *    撞上“切连接时组件不重挂”，把 A 连接的目录存成了 B 的。300 行那条线拦不住它。
 *
 * 采用**棘轮（ratchet）**而不是一刀切：存量超标文件记在下面的 BASELINE 里，
 * **只允许变小不允许变大**；新文件必须直接合规。否则要么得先做一次大重构才能启用，
 * 要么又变成一条没人执行的规则。修小了记得把 BASELINE 里的数字一起调低（脚本会提醒）。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SCAN_DIRS = ["src/components", "src/hooks"];
/**
 * 目录之外单独纳管的文件。
 *
 * `src/lib` 整体纳入会一次牵出十几个存量超标文件（`types.ts` 965 行等），那是一次独立清理；
 * 但**新写的 lib 模块没有理由不进棘轮**：`terminalScrollControls.ts` 一落地就 500 行，
 * 正是规则 7 要堵的「复杂度搬到 `.ts` 里就没人管」（2026-12-08 审查）。
 * 以后新增 lib 文件按需往这里加，只增不减地收口。
 */
const EXTRA_FILES = [
  "src/lib/terminalScroll.ts",
  "src/lib/terminalScrollControls.ts",
  "src/lib/terminalScrollDrag.ts",
  "src/lib/terminalScrollBarView.ts",
  "src/lib/terminalThumbMath.ts",
];

const MAX_LINES = 300;
const MAX_HOOKS = 8;

/**
 * 存量超标登记（棘轮基线）。键 = 仓库相对路径（POSIX 分隔符）。
 * `lines` / `hooks` 是**当前允许的上限**，不是目标值。目标永远是上面两个常量。
 */
const BASELINE = {
  // ── 行数超标 ──
  "src/components/backup/VersionHistoryModal.tsx": { lines: 575, hooks: 11 },
  // 2026-10-13：`ConnectTab.tsx` 已从本表**移除**。它原本登记 470 行 / 13 hooks，
  // 本次（连接页评审修复 ⑤）把向导状态整体下沉 `hooks/useConnectGuideState.ts`、
  // ConnectGuide 独立成 `connect/ConnectGuide.tsx` 后降到 168 行 / 2 hooks，
  // 重新落在 300 行 / 8 hooks 的默认上限之内——不需要豁免了。
  // 2026-09-16：475 → 411（内联的「关于」弹窗 → AboutInfoModal.tsx）。
  "src/components/tabs/AboutGroup.tsx": { lines: 330 },
  // 🔴 514 行，而且是 2026-09-02 本次重构**新建**的。当时把 621 行的
  // `SshTerminal.tsx` 拆成 115 行 + 这个 hook，并声称“符合规则 7”——
  // 那只是因为当时的规则只管 `.tsx`。这正是本脚本要堵的“搬家”。
  // 2026-09-03：513 → 443（快捷键钩子→terminalKeymap.ts，粘贴→useTerminalPaste.ts）。
  // 2026-09-04：443 → 425（尺寸适配→hooks/useTerminalFit.ts；终端预设功能在同文件内净减）。
  // 2026-09-16：425 → 423（清理终端交互摩擦时净减）。
  // 2026-10-16：423 → 421（选择手势改走 terminalInputHold 输入闸，session hook 里的
  // 每帧重关鼠标报告的接线与其依赖一并下线）。
  // 2026-10-21：421 → 404（可见尺寸适配与选中窗格聚焦分离，避免还原分屏抢焦点）。
  // 2026-10-29：404 → 388（整屏快照复制→hooks/useTerminalCopyScreen.ts，为重连滚动/清红标腾位置）。
  "src/components/tabs/useSshTerminalSession.ts": { lines: 381 },
  "src/components/tabs/PerfCharts.tsx": { lines: 401 },
  // 2026-09-16：`LogDetailPanel.tsx` 已从本表**移除**。它原本登记 361 行，本次把
  // 内联的 DiffModal / RestoreConfirmDialog 抽成 `LogDiffModal.tsx` / `LogRestoreDialog.tsx`
  // 后降到 180 行、1 个 hook，重新落在 300 行 / 8 状态的默认上限之内——不需要豁免了。
  // 2026-11-17：`useSshTransfer.ts` 已从本表**移除**。它原本登记 303 行，
  // 本次（批量传输多源 scp 合并）把传输态核心抽去 `useTransferCore.ts`、
  // 批量编排搬去 `batchTransfer.ts`（纯函数）后降到 126 行 / 0 hooks，
  // 重新落在 300 行 / 8 hooks 的默认上限之内——不需要豁免了。
  // 2026-10-20：343 → 336（搜索过滤的 IIFE + 三行 filter 收成两行，语义不变）。
  // 上一版基线 342 在提交 d4bb165 时就被突破到 343 却没人跑门禁 —— 棘轮只在被跑到时才转。
  // 2026-10-25：336 → 314（列表渲染拆到 CommandPaletteList.tsx：拼音/模糊/frecency 升级
  // 要加渲染逻辑，先拆再装，别把基线当配额用）。
  // 2026-11-15：连接操作共享后降到 288 行 / 7 hooks，移出豁免名单。
  // 2026-10-13：`FileControlCard.tsx` 已从本表**移除**。它原本登记 301 行（贴线），
  // 本次把备份/限流/后台命令三节改成 SumRow 摘要行（渐进披露）、展开区拆到
  // `tabs/filecontrol/`（BackupSection 210 行 / LimitSections 83 行）后降到 117 行，
  // 重新落在默认上限之内——不需要豁免了。
  // ── 行数合格、但状态数超标 ──
  // 状态数同样采用棘轮；SshFileBrowser 的目录请求已独立，现已回到默认上限内。
  "src/components/backup/BackupCleanupDialog.tsx": { hooks: 13 },
  // ── `src/lib` 单独纳管（见 EXTRA_FILES） ──
  // 2026-12-08：`terminalScrollControls.ts` 原本 506 行，已按
  // 「纯几何/游标（terminalThumbMath）→ 视图（terminalScrollBarView）→ 接线（本文件）」
  // 拆成 181 / 207 / 296，三份都在默认上限内，**已移出本表**。拆的理由不是行数好看：
  // 那次审查的两个真 bug（thumb 跟不上指针、轨道比 24px 矮时溢出）都在纯函数层，
  // 而接线层的 P1-2（滚轮压在胶囊上不动内容）只有 DOM 测试抓得到——混在一个文件里
  // 两类测试都得重读全文。
  "src/lib/terminalScroll.ts": { lines: 322 },
};

function walk(dir, out = []) {
  let items;
  try {
    items = readdirSync(dir);
  } catch {
    return out; // 目录不存在（如 src/hooks 还没建）不算错
  }
  for (const name of items) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

/** 数 useState / useEffect 的调用次数。注释里提到的不算（要求后面跟开括号）。 */
function countHooks(src) {
  const m = src.match(/\buse(State|Effect|LayoutEffect)\s*[<(]/g);
  return m ? m.length : 0;
}

const violations = [];
const shrunk = [];

for (const file of [
  ...SCAN_DIRS.flatMap((d) => walk(join(ROOT, d))),
  ...EXTRA_FILES.map((f) => join(ROOT, f)),
]) {
  const rel = relative(ROOT, file).split(sep).join("/");
  const src = readFileSync(file, "utf8");
  // 与 `wc -l` 一致（数换行符）：文件末尾那个换行后面的空串不算一行。
  // 不统一的话，人用 wc 看到 575、脚本报 576，登基线时必错。
  const lines = src.split("\n").length - (src.endsWith("\n") ? 1 : 0);
  const hooks = countHooks(src);
  const base = BASELINE[rel];

  const lineCap = base?.lines ?? MAX_LINES;
  const hookCap = base?.hooks ?? MAX_HOOKS;

  if (lines > lineCap) {
    violations.push(
      base
        ? `${rel}：${lines} 行，超过登记基线 ${lineCap}（存量文件只允许变小）`
        : `${rel}：${lines} 行，超过上限 ${MAX_LINES}`,
    );
  } else if (base?.lines && lines < base.lines) {
    shrunk.push(`${rel}：${lines} 行（基线 ${base.lines}，可以调低了）`);
  }

  if (hooks > hookCap) {
    violations.push(
      `${rel}：${hooks} 个 useState/useEffect，超过上限 ${hookCap}` +
        `（互相牵扯的状态越多，越容易出“新 effect 撞旧生命周期”这类 bug）`,
    );
  }
}

if (shrunk.length) {
  console.log("ℹ️  以下文件已经变小，请把 BASELINE 里的数字跟着调低（棘轮只往一个方向转）：");
  for (const s of shrunk) console.log(`   - ${s}`);
  console.log("");
}

if (violations.length) {
  console.error("❌ 组件体量门禁未通过（规则 7）：");
  for (const v of violations) console.error(`   - ${v}`);
  console.error("");
  console.error("   拆分思路：复杂状态逻辑 → hooks/useXxx.ts，独立 UI 区块 → 子组件，纯计算 → lib/。");
  console.error("   注意：把代码搬进 hook 只为了降行数不算拆分，本脚本同样扫 `.ts`。");
  process.exit(1);
}

console.log("✅ 组件体量门禁通过");
