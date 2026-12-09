/**
 * 手机滚轮链路的**桌面端**取证（2026-12-08，定位「滑动不丝滑」）。
 *
 * ## 为什么需要
 *
 * 后端 `wheel_probe` 只能看到「请求到了、settle 等到超时、回了未变化」。但
 * 「未变化」有两个完全相反的成因，日志里看起来一模一样：
 *
 * 1. 桌面端**根本没转发**——`scrollRemoteLines` 返回 false（终端是普通屏且没开
 *    鼠标追踪、正在拖选区、`owner` 不是 forward 档、找不到 `.xterm-screen`），
 *    此时 `useMobileWheel` 直接 return，连补采都不做；
 * 2. 桌面端**转发了但补采没赶上**——80 / 300 毫秒两次采样都落在 350 毫秒窗口内却没
 *    拿到新内容（远端 SSH 回写慢、程序没重绘）。
 *
 * 两者的修法完全不同：前者要改转发判据或界面文案，后者要调 `WHEEL_SETTLE`。
 * 只有桌面端自己知道是哪一种。
 *
 * ## 为什么要聚合
 *
 * 一次上滑发十几条请求，逐条上报会把 `app.log` 冲掉（与后端 `wheel_probe` 同一个
 * 理由）。这里按「20 条或空闲 3 秒」聚合成一行，由下一次调用触发结算。
 *
 * ## 边界
 *
 * 只记判定结果的**计数**与耗时，不记终端内容、不记坐标。上报失败静默——诊断
 * 通道出问题绝不该影响滚轮本身。
 */
import { invoke } from "./tauri";

/** 与后端 `wheel_probe` 同一个窗口口径：攒够 20 条结一次账。 */
const BATCH = 20;
/** 空闲多久之后由下一条触发结算，避免「滑两下就停」永远看不到输出。 */
const IDLE_MS = 3_000;

/** 一次滚轮在桌面端的处理结果。 */
export type WheelOutcome =
  /** 找不到对应终端（标签已关、shell 还没挂上）。 */
  | "no-term"
  /** 解析失败：方向非法、会话不在列表里、或正在等回答（blocked 不转发）。 */
  | "unresolved"
  /** 转发了 `scrollRemoteLines`，但它判定这个终端不接滚轮。 */
  | "not-forwarded"
  /** 真的合成并派发了 WheelEvent。 */
  | "forwarded";

interface Window {
  openedAt: number;
  lastAt: number;
  counts: Record<WheelOutcome, number>;
  /** 每个 `forwarded` 从收到事件到补采发起之间的耗时（毫秒）。 */
  syncMs: number[];
}

const EMPTY = (): Window => ({
  openedAt: 0,
  lastAt: 0,
  counts: { "no-term": 0, unresolved: 0, "not-forwarded": 0, forwarded: 0 },
  syncMs: [],
});

let win = EMPTY();

/** 「forwarded」在补采之后是否真的看到了画面变化——由补采回读时补记。 */
let forwardedWithoutChange = 0;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(Math.floor((sorted.length * p) / 100), sorted.length - 1)];
}

function flush(): void {
  const total =
    win.counts["no-term"] +
    win.counts.unresolved +
    win.counts["not-forwarded"] +
    win.counts.forwarded;
  if (total === 0) return;
  const span = Math.max(0, win.lastAt - win.openedAt);
  const sync = [...win.syncMs].sort((a, b) => a - b);
  const message =
    `窗口 ${total} 次/${span}ms：转发 ${win.counts.forwarded}｜` +
    `不接滚轮 ${win.counts["not-forwarded"]}｜解析失败 ${win.counts.unresolved}｜` +
    `无终端 ${win.counts["no-term"]}｜转发后无新帧 ${forwardedWithoutChange}｜` +
    `判定耗时 P50=${percentile(sync, 50)}ms`;
  win = EMPTY();
  forwardedWithoutChange = 0;
  // 上报失败必须静默：诊断通道坏了不该影响滚轮。
  void invoke("report_ui_diag", { tag: "wheel", message }).catch(() => undefined);
}

/**
 * 记一次滚轮判定。`elapsedMs` 是「收到 IPC 事件 → 得出判定」这段同步耗时。
 *
 * 它是**同步**函数：调用方就在事件回调里，不该因为埋点引入 await。
 */
export function noteWheelOutcome(outcome: WheelOutcome, elapsedMs = 0): void {
  const now = Date.now();
  if (win.openedAt !== 0 && now - win.openedAt >= IDLE_MS) {
    flush();
  }
  if (win.openedAt === 0) win.openedAt = now;
  win.lastAt = now;
  win.counts[outcome] += 1;
  if (outcome === "forwarded") win.syncMs.push(Math.max(0, Math.round(elapsedMs)));
  const total =
    win.counts["no-term"] +
    win.counts.unresolved +
    win.counts["not-forwarded"] +
    win.counts.forwarded;
  if (total >= BATCH) flush();
}

/**
 * 记「转发了，但补采窗口内没看到新帧」。
 *
 * 这是两种情况里最关键的那个数字：它大于 0 说明桌面端滚了、但 350 毫秒内画面没变，
 * 于是手机收到 `unchanged` 把预测位移收回去——用户看到的就是「滑了又弹回来」。
 */
export function noteForwardedWithoutChange(): void {
  forwardedWithoutChange += 1;
}

/** 仅供测试：清空窗口状态，避免用例之间互相污染。 */
export function __resetWheelDiagForTests(): void {
  win = EMPTY();
  forwardedWithoutChange = 0;
}