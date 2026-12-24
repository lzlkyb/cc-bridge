import { invoke } from "@tauri-apps/api/core";

/**
 * 界面心跳：让后端能判断「前端是不是已经死了」。
 *
 * ## 为什么方向是反的
 *
 * 白屏时前端已经不能执行代码，它没法上报「我死了」。所以只能由活着的这一侧持续
 * 报「我还在」，后端发现该报却没报，就记一条。渲染进程崩溃后端另有回调，
 * 这里兜住前端卡死等没有回调的情况。
 *
 * 顺带报「界面根节点是不是空的」：前端活着但什么都没渲染出来也是白屏，
 * 而那时心跳照常，光看有没有心跳发现不了。
 *
 * ## 三条约束
 *
 * 1. **不能抛错**：心跳失败要静默。它每 15 秒一次，抛一次就是一次全局异常，
 *    会反过来污染 `ui.log`。
 * 2. **窗口隐藏时不发**：WebView2 对后台窗口降频定时器，后端已按「可见且未最小化」
 *    门控，但前端也不该在隐藏时无谓地唤醒主线程。
 * 3. **只带一个布尔值**：后端只做计数和白屏判定，不需要知道别的界面状态。
 */

/** 心跳间隔。与后端 `SILENT_LIMIT`（60s）配合：连丢 4 次才判定白屏。 */
const BEAT_MS = 15_000;

let timer: number | undefined;
let started = false;

/** 当前是否应当发心跳：页面可见且未被隐藏。 */
function shouldBeat(): boolean {
  // `document.hidden` 在窗口最小化 / 切到后台时为 true。
  return document.visibilityState === "visible";
}

/**
 * 界面没渲染出来：根节点是空的，或还停在 index.html 自带的骨架屏（渲染前的脚本报错就会这样）。
 * 后端要连续两次才算，启动时渲染前的那一拍不会误报。
 */
function isBlank(): boolean {
  const root = document.getElementById("root");
  return !root?.childElementCount || root.querySelector(":scope > .boot") !== null;
}

async function beat(): Promise<void> {
  if (!shouldBeat()) return;
  try {
    await invoke("ui_heartbeat", { blank: isBlank() });
  } catch {
    // 心跳失败不代表界面坏了（可能只是 IPC 忙），下一次会补上。
  }
}

/**
 * 启动心跳。重复调用是安全的（只装一次定时器）。
 *
 * 必须在 `installGlobalErrorReporting()` 之后调用：如果这里本身出错，
 * 要能走既有的上报通道。
 */
export function startHeartbeat(): void {
  if (started) return;
  started = true;
  // 立刻先报一次：否则启动后的前 15 秒窗口是「静默」状态，若那时正好白屏，
  // 后端要多等一个完整周期才发现。
  void beat();
  timer = window.setInterval(() => void beat(), BEAT_MS);
  // 从后台切回前台立即补一拍：否则用户切回来看到的可能是「已静默 15 分钟的旧账」。
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void beat();
  });
}

/** 仅测试用：停掉定时器，重置状态。 */
export function __stopHeartbeatForTests(): void {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
  started = false;
}