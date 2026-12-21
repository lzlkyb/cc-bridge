import { invoke } from "@tauri-apps/api/core";

/**
 * 界面性能取证，写进 app.log 的 `[ui-diag:mem]` / `[ui-diag:jank]` 两类行。
 *
 * 为什么要：用户反馈「用着用着卡、然后白屏」时，没有数据就只能猜。内存走势回答「是不是撑爆了」，
 * 卡顿记录回答「卡在哪个页面、卡了多久」。
 *
 * 卡顿用「定时器晚到多少」来量主线程被堵了多久：`longtask` 观察器只有 Chromium 有，
 * macOS 的 WebKit 没有，这种量法两边都能用。窗口不可见时定时器会被系统节流，这时不计。
 *
 * 「卡在哪段代码」靠 Long Animation Frames（Chromium 123 起，WebView2 有，WebKit 没有）：
 * 它给出一帧里各段脚本的触发者、文件和函数名，卡顿记录里带上最长那一帧的归因。
 */
const MEMORY_EVERY_MS = 5 * 60_000;
const TICK_MS = 1000;
/** 主线程一次被堵超过这么久就算一次卡顿：人能明显感觉到按钮「没反应」。 */
const JANK_MS = 200;
/** 卡顿汇总上报的最小间隔，避免一路卡的时候把日志刷满。 */
const REPORT_EVERY_MS = 10_000;
/** 一次后端调用从发出到拿到结果超过这么久就记下来（含序列化，就是用户干等的时间）。 */
const SLOW_IPC_MS = 500;
const MB = 1024 * 1024;

type ChromiumMemory = { usedJSHeapSize: number; jsHeapSizeLimit: number };

export function memorySample(): string {
  const memory = (performance as Performance & { memory?: ChromiumMemory }).memory;
  const heap = memory ? `js=${Math.round(memory.usedJSHeapSize / MB)}/${Math.round(memory.jsHeapSizeLimit / MB)}MB ` : "";
  return `${heap}dom=${document.getElementsByTagName("*").length}`;
}

export type JankWindow = { count: number; worst: number; since: number };

/**
 * 记一次定时器到点：`lag` 是它比预定时刻晚了多少毫秒。
 * 到了上报间隔且有卡顿时返回要报的内容并清零窗口，否则返回 null。
 */
export function noteTick(window: JankWindow, lag: number, now: number): JankWindow | null {
  if (lag >= JANK_MS) {
    window.count += 1;
    window.worst = Math.max(window.worst, lag);
  }
  if (window.count === 0 || now - window.since < REPORT_EVERY_MS) return null;
  const report = { ...window };
  Object.assign(window, { count: 0, worst: 0, since: now });
  return report;
}

type ScriptTiming = {
  duration: number;
  invoker?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  forcedStyleAndLayoutDuration?: number;
};
export type FrameTiming = { duration: number; scripts?: ScriptTiming[] };

/**
 * 一帧长卡顿的归因：耗时最长的那段脚本是谁触发的、在哪个文件的哪个函数。
 * 发布版的函数名是压缩过的，但文件名加位置能对回源码；没有脚本就是样式、布局或绘制本身重。
 */
export function describeFrame(frame: FrameTiming): string {
  const top = [...(frame.scripts ?? [])].sort((a, b) => b.duration - a.duration)[0];
  if (!top) return "没有脚本，耗时在样式、布局或绘制";
  const file = (top.sourceURL ?? "").split(/[?#]/)[0].split("/").pop() || "?";
  const forced = Math.round(top.forcedStyleAndLayoutDuration ?? 0);
  return (
    `${top.invoker || "?"} → ${top.sourceFunctionName || "匿名函数"}@${file}:${top.sourceCharPosition ?? "?"}` +
    `（脚本 ${Math.round(top.duration)}ms${forced > 0 ? `，其中强制布局 ${forced}ms` : ""}）`
  );
}

type WorstFrame = { ms: number; text: string; at: number };

function watchLongFrames(onFrame: (frame: WorstFrame) => void): void {
  if (typeof PerformanceObserver === "undefined") return;
  if (!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration < JANK_MS) continue;
      onFrame({
        ms: entry.duration,
        text: describeFrame(entry as unknown as FrameTiming),
        at: performance.now(),
      });
    }
  }).observe({ type: "long-animation-frame" });
}

function report(tag: string, message: string): void {
  void invoke("report_ui_diag", { tag, message }).catch(() => undefined);
}

type RawInvoke = (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;

/**
 * 给所有后端调用计时。包在 `__TAURI_INTERNALS__.invoke` 上而不是逐个改调用点：
 * `@tauri-apps/api` 的 `invoke` 就是转调它（core.js），一处包住全部。
 * Rust 侧异步命令没有统一的结束点，所以在这边量。
 */
function watchSlowInvokes(slow: Array<[string, number]>): void {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke: RawInvoke } }).__TAURI_INTERNALS__;
  if (!internals) return;
  const raw = internals.invoke;
  internals.invoke = (cmd, args, options) => {
    const started = performance.now();
    const pending = raw(cmd, args, options);
    // 对话框要等用户点，慢是正常的。
    if (!cmd.startsWith("plugin:dialog|")) {
      const done = () => {
        const ms = performance.now() - started;
        if (ms >= SLOW_IPC_MS) slow.push([cmd, ms]);
      };
      pending.then(done, done);
    }
    return pending;
  };
}

export function startPerfDiag(): void {
  window.setInterval(() => {
    if (document.visibilityState === "visible") report("mem", memorySample());
  }, MEMORY_EVERY_MS);

  const slow: Array<[string, number]> = [];
  let slowReportedAt = 0;
  watchSlowInvokes(slow);

  let worstFrame: WorstFrame | null = null;
  watchLongFrames((frame) => {
    if (!worstFrame || frame.ms > worstFrame.ms) worstFrame = frame;
  });

  const jank: JankWindow = { count: 0, worst: 0, since: performance.now() };
  let last = performance.now();
  let wasVisible = document.visibilityState === "visible";
  window.setInterval(() => {
    const now = performance.now();
    const lag = now - last - TICK_MS;
    last = now;
    if (slow.length > 0 && now - slowReportedAt >= REPORT_EVERY_MS) {
      slowReportedAt = now;
      const worst = slow.splice(0).sort((a, b) => b[1] - a[1]).slice(0, 3);
      report("slow-ipc", worst.map(([cmd, ms]) => `${cmd} ${Math.round(ms)}ms`).join("，"));
    }
    const visible = document.visibilityState === "visible";
    // 上一拍和这一拍都可见才算：刚从后台切回来那一拍的「晚到」是系统节流造成的。
    const counted = wasVisible && visible;
    wasVisible = visible;
    if (!counted) return;
    const due = noteTick(jank, lag, now);
    if (!due) return;
    const page = document.querySelector(".app-main-content")?.getAttribute("data-page") ?? "?";
    // 只用这个上报窗口里的帧：更早的帧归因不到这几次卡顿上。
    const frame: WorstFrame | null = worstFrame;
    worstFrame = null;
    const source =
      frame && now - frame.at <= REPORT_EVERY_MS + TICK_MS
        ? `，最长一帧 ${Math.round(frame.ms)}ms：${frame.text}`
        : "";
    report("jank", `page=${page} 卡顿 ${due.count} 次，最长 ${Math.round(due.worst)}ms${source}`);
  }, TICK_MS);
}
