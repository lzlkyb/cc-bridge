import { invoke } from "./tauri";
import { getTerminal } from "./terminalRegistry";
import { sampleFrame, type FrameState, type FrameUpdate } from "./terminalFrame";
import { noteForwardedWithoutChange } from "./wheelDiag";
import { terminalMouseSnapshot } from "./terminalTouch";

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
const generations = new Map<string, number>();
const sampledBy = new WeakMap<FrameUpdate, { sessionId: string; generation: number }>();
let reports: Promise<unknown> = Promise.resolve();
let revision = 0;
let retained: ReadonlySet<string> | null = null;
let burstReporting = false;
/** 一次补采的「有没有采到新东西」跟踪器。只在诊断里用，不进上报内容。 */
interface BurstTracker {
  produced: boolean;
}

/** 每个会话在途补采的跟踪器；`cancelBurst` 与最后一拍都会清。 */
const burstTrackers = new Map<string, BurstTracker>();
/** 待补采的会话 → 重放要用的上下文（`tabId` + 是否最后一拍 + 跟踪器）。 */
const pendingBursts = new Map<string, { tabId: string; isLast: boolean; tracker?: BurstTracker }>();

/** 一条待上报的帧。`id` 是手机会话 id（= 标签的 `tabId`），不是 SSH `sessionId`。 */
export interface FramePayload {
  id: string;
  sshSessionId?: string;
  update: FrameUpdate;
}

export interface FrameSession {
  id: string;
  sshSessionId: string;
  hasHistory?: boolean;
}

function invalidate(sessionId: string): void {
  states.delete(sessionId);
  generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1);
}

/**
 * 采一个会话的当前一屏。没有终端、没变化、或正卡在同步输出块里时返回 `null`。
 *
 * 无论有没有变化都会保存基线——不保存的话下一次会把整屏都算成「变了」。
 */
export function sampleSession(sessionId: string, inspectOnly = false): FrameUpdate | null {
  if (retained && !retained.has(sessionId)) return null;
  const term = getTerminal(sessionId);
  if (!term) return null;

  if (term.modes.synchronizedOutputMode) {
    if (inspectOnly) return null;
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
      mouse: terminalMouseSnapshot(term),
    },
    inspectOnly ? null : states.get(sessionId) ?? null
  );
  if (inspectOnly) return sampled.update;
  states.set(sessionId, sampled.state);
  if (sampled.update) sampledBy.set(sampled.update, { sessionId, generation: generations.get(sessionId) ?? 0 });
  return sampled.update;
}

/**
 * 上报一批帧。返回值 = Rust 那边「还有没有人收」（手机入口是否在跑）。
 *
 * 失败不在这里吞：调用方要区分「静默重试」与「该降频」，`catch` 交给它。
 */
export function reportFrames(
  frames: FramePayload[],
  sessions: FrameSession[] = [],
  onResync?: (sessionIds: string[], historySessionIds?: string[]) => void,
): Promise<boolean> {
  const started = revision;
  const identityById = new Map(sessions.map((session) => [session.id, session]));
  for (const frame of frames) {
    const sshSessionId = frame.sshSessionId ?? sampledBy.get(frame.update)?.sessionId;
    if (sshSessionId) identityById.set(frame.id, { ...identityById.get(frame.id), id: frame.id, sshSessionId });
  }
  const identities = [...identityById.values()];
  const reset = (ids?: string[], notify = true) => {
    const affected = identities.filter((session) => !ids || ids.includes(session.id));
    for (const session of affected) invalidate(session.sshSessionId);
    if (notify) onResync?.(affected.map((session) => session.sshSessionId), affected.filter((session) => session.hasHistory).map((session) => session.sshSessionId));
  };
  // 补采和固定拍点共用串行出口；前一帧失败后，排队中的旧增量必须重采整屏。
  const send = async () => {
    if (started !== revision) return false;
    const outgoing: FramePayload[] = [];
    for (const frame of frames) {
      const meta = sampledBy.get(frame.update);
      const sessionId = frame.sshSessionId ?? meta?.sessionId;
      if (sessionId && retained && !retained.has(sessionId)) continue;
      let update = frame.update;
      if (meta && meta.generation !== (generations.get(meta.sessionId) ?? 0)) {
        invalidate(meta.sessionId);
        const fresh = sampleSession(meta.sessionId);
        if (!fresh) continue;
        update = fresh;
      }
      outgoing.push({ ...frame, ...(sessionId ? { sshSessionId: sessionId } : {}), update });
    }
    try {
      const response = await invoke<boolean | { active: boolean; resync: string[]; historyResync?: string[] }>(
        "mobile_terminal_frames_report",
        { frames: outgoing, ...(sessions.length ? { sessions } : {}) },
      );
      if (started !== revision) return false;
      const active = typeof response === "boolean" ? response : response.active;
      if (!active) reset(undefined, false);
      else if (typeof response !== "boolean") {
        reset(response.resync);
        onResync?.([], (response.historyResync ?? []).map((id) => identities.find((session) => session.id === id)?.sshSessionId).filter((id): id is string => !!id));
      }
      return active;
    } catch (error) {
      if (started === revision) reset();
      throw error;
    }
  };
  const result = reports.then(send);
  reports = result.catch(() => {});
  return result;
}

/**
 * 滚轮发出后立刻补采：80ms 与 300ms 各一次，谁有变化谁上报。
 *
 * 不做「等到第二次再发」——80ms 那次可能已经是终态（单行滚动），手机早收到就早动。
 */
export function sampleBurst(sessionId: string, tabId: string): void {
  cancelBurst(sessionId);
  if (retained && !retained.has(sessionId)) return;
  // 记这一批补采到底有没有采到新东西。**两次都没采到**正是手机收到 `unchanged`
  // 然后把手势预测的位移弹回去的成因（见 `lib/wheelDiag.ts`），只有这里知道。
  const tracker: BurstTracker = { produced: false };
  burstTrackers.set(sessionId, tracker);
  bursts.set(
    sessionId,
    WHEEL_BURST_MS.map((ms, index) =>
      setTimeout(
        () => sendBurst(sessionId, tabId, index === WHEEL_BURST_MS.length - 1, tracker),
        ms,
      ),
    ),
  );
}

function sendBurst(
  sessionId: string,
  tabId: string,
  isLast = false,
  tracker?: BurstTracker,
): void {
  if (retained && !retained.has(sessionId)) return;
  if (burstReporting) {
    // 慢 IPC 时每个会话只记一次待补采，发送前再读最新屏幕。
    // 上下文要一起存：否则重放时丢掉 `isLast` / `tracker`，「转发后无新帧」就永远漏记。
    pendingBursts.set(sessionId, { tabId, isLast, tracker });
    return;
  }
  const update = sampleSession(sessionId);
  if (!update) {
    // 最后一次采样仍没有变化 ⇒ 补采窗口内桌面端确实没画出新内容。
    if (isLast && tracker && !tracker.produced) noteForwardedWithoutChange();
    if (isLast) burstTrackers.delete(sessionId);
    return;
  }
  if (tracker) tracker.produced = true;
  const started = revision;
  burstReporting = true;
  void reportFrames([{ id: tabId, sshSessionId: sessionId, update }])
    .catch(() => { /* 下一拍重新采样，不打扰桌面用户。 */ })
    .finally(() => {
      if (started !== revision) return;
      burstReporting = false;
      const pending = [...pendingBursts];
      pendingBursts.clear();
      for (const [id, ctx] of pending) sendBurst(id, ctx.tabId, ctx.isLast, ctx.tracker);
    });
}

/** 取消一个会话在途的补采（标签关掉、重连换 sessionId 时用）。 */
export function cancelBurst(sessionId: string): void {
  const timers = bursts.get(sessionId);
  burstTrackers.delete(sessionId);
  if (!timers) return;
  for (const timer of timers) clearTimeout(timer);
  bursts.delete(sessionId);
}

/** 丢掉一个会话的基线：标签关闭、重连换了 sessionId 时调用，避免长开的工作区攒成泄漏。 */
function forgetSession(sessionId: string): void {
  invalidate(sessionId);
  skips.delete(sessionId);
  cancelBurst(sessionId);
  pendingBursts.delete(sessionId);
}

/** 只保留这几个会话的基线（其余全丢）。每拍对账一次，标签关了不会留下悬空项。 */
export function retainSessions(live: ReadonlySet<string>): void {
  retained = live;
  for (const key of [...new Set([...states.keys(), ...skips.keys(), ...bursts.keys()])]) {
    if (!live.has(key)) forgetSession(key);
  }
}

/** 全部清空（hook 卸载）。补采定时器一并收掉，否则卸载后还会去 invoke。 */
export function clearFrameSink(): void {
  revision += 1;
  reports = Promise.resolve();
  retained = null;
  burstReporting = false;
  pendingBursts.clear();
  burstTrackers.clear();
  for (const sessionId of [...bursts.keys()]) cancelBurst(sessionId);
  states.clear();
  skips.clear();
  generations.clear();
}
