import { invoke } from "./tauri";
import { getTerminal } from "./terminalRegistry";
import { sampleFrame, type FrameState, type FrameUpdate } from "./terminalFrame";

/**
 * 「屏幕镜像」的采样出口：把 xterm 的一屏折成帧，报给 Rust 侧的帧缓存（手机来取）。
 *
 * # 为什么从 hook 里抽出来
 *
 * 手机滑一下画面，用户要的是「立刻看到」。原来的节奏只有一个 500ms 的固定拍点：
 * 滚轮发出后 Claude Code 的重绘若落在两拍之间，手机就得白等最多 500ms，再叠上手机
 * 自己 2 秒的轮询 —— 一次上滑 1.7 秒才见结果，手感就是「卡」。
 *
 * 拍点不动（全局采样太贵：10 个标签 × 4800 格 × 10 次/秒 ≈ 每秒 50 万次 `getCell`），
 * 但**滚过的那一个会话要单独补采**：`sampleBurst` 在滚轮发出后 80ms / 300ms 各采一次，
 * 直接上报，不等拍点。这两个时点是按「PTY 回写 + 程序重绘」的量级定的，第二次兜住
 * Claude Code 分两段重绘的情况。
 *
 * # 三条与 hook 共用的口径
 *
 * - **同步输出块里不采样**（DEC 2026）：xterm 只延后画、不延后解析，块内读到的
 *   `buffer.active` 是「已擦干净、还没画上」的中间态，采成帧就是半屏空白。
 * - **基线只存一份**（`states`），拍点采样与补采共用。各存一份会让两边互相「看不出变化」。
 * - **没人收就不发**：`reportFrames` 把 Rust 的返回值原样给你（`false` = 手机入口没开）。
 */

/** 滚轮发出后补采的两个时点（毫秒）。 */
export const WHEEL_BURST_MS = [80, 300] as const;

/**
 * 同步输出块里最多跳过几次，之后强制采一次。
 *
 * 连续 4 次都处于块内时第 5 次降级采样：避免长期收不到结束标记或连续命中不同更新块时
 * 一直不更新。降级采样仍可能读到中间态，只在持续跳帧与画面可用性之间取舍。
 */
export const MAX_SYNC_SKIPS = 4;

/** 每个会话的上一帧基线（键 = SSH `sessionId`）。 */
const states = new Map<string, FrameState>();
/** 每个会话当前连在同步输出块里第几次（见 `MAX_SYNC_SKIPS`）。 */
const skips = new Map<string, number>();
/** 在途的补采定时器：同一会话连续滚动时，新的把旧的顶掉。 */
const bursts = new Map<string, Array<ReturnType<typeof setTimeout>>>();

/** 一条待上报的帧。`id` 是手机会话 id（= 标签的 `tabId`），不是 SSH `sessionId`。 */
export interface FramePayload {
  id: string;
  update: FrameUpdate;
}

/**
 * 采一个会话的当前一屏。没有终端、没变化、或正卡在同步输出块里时返回 `null`。
 *
 * 无论有没有变化都会保存基线——不保存的话下一次会把整屏都算成「变了」。
 */
export function sampleSession(sessionId: string): FrameUpdate | null {
  const term = getTerminal(sessionId);
  if (!term) return null;

  if (term.modes.synchronizedOutputMode) {
    const skipped = (skips.get(sessionId) ?? 0) + 1;
    if (skipped <= MAX_SYNC_SKIPS) {
      skips.set(sessionId, skipped);
      return null;
    }
  }
  skips.delete(sessionId);

  const buffer = term.buffer.active;
  const sampled = sampleFrame(
    {
      // `getLine` 要的是 buffer 内的绝对行号：普通缓冲区滚动后视口起点不是 0。
      line: (y) => buffer.getLine(buffer.viewportY + y),
      cols: term.cols,
      rows: term.rows,
      theme: term.options.theme,
      defaultFg: term.options.theme?.foreground ?? "#ffffff",
      defaultBg: term.options.theme?.background ?? "#000000",
      // 光标可见性读不到（`\x1b[?25l` 只在渲染器内部生效），先恒为真。
      cursor: { x: buffer.cursorX, y: buffer.cursorY, visible: true },
    },
    states.get(sessionId) ?? null
  );
  states.set(sessionId, sampled.state);
  return sampled.update;
}

/**
 * 上报一批帧。返回值 = Rust 那边「还有没有人收」（手机入口是否在跑）。
 *
 * 失败不在这里吞：调用方要区分「静默重试」与「该降频」，`catch` 交给它。
 */
export function reportFrames(frames: FramePayload[]): Promise<boolean> {
  // 手机用 `tabId` 指认会话（`/api/sessions/{id}` 用的是同一个 id），不是 sessionId。
  return invoke<boolean>("mobile_terminal_frames_report", { frames });
}

/**
 * 滚轮发出后立刻补采：80ms 与 300ms 各一次，谁有变化谁上报。
 *
 * 不做「等到第二次再发」——80ms 那次可能已经是终态（单行滚动），手机早收到就早动。
 */
export function sampleBurst(sessionId: string, tabId: string): void {
  cancelBurst(sessionId);
  const run = () => {
    const update = sampleSession(sessionId);
    if (!update) return;
    void reportFrames([{ id: tabId, update }]).catch(() => {
      /* 手机没开 / 窗口正在关：下一拍还会再试，不必打扰用户。 */
    });
  };
  bursts.set(
    sessionId,
    WHEEL_BURST_MS.map((ms) => setTimeout(run, ms))
  );
}

/** 取消一个会话在途的补采（标签关掉、重连换 sessionId 时用）。 */
export function cancelBurst(sessionId: string): void {
  const timers = bursts.get(sessionId);
  if (!timers) return;
  for (const timer of timers) clearTimeout(timer);
  bursts.delete(sessionId);
}

/** 丢掉一个会话的基线：标签关闭、重连换了 sessionId 时调用，避免长开的工作区攒成泄漏。 */
function forgetSession(sessionId: string): void {
  states.delete(sessionId);
  skips.delete(sessionId);
  cancelBurst(sessionId);
}

/** 只保留这几个会话的基线（其余全丢）。每拍对账一次，标签关了不会留下悬空项。 */
export function retainSessions(live: ReadonlySet<string>): void {
  for (const key of [...new Set([...states.keys(), ...skips.keys(), ...bursts.keys()])]) {
    if (!live.has(key)) forgetSession(key);
  }
}

/** 全部清空（hook 卸载）。补采定时器一并收掉，否则卸载后还会去 invoke。 */
export function clearFrameSink(): void {
  for (const sessionId of [...bursts.keys()]) cancelBurst(sessionId);
  states.clear();
  skips.clear();
}
