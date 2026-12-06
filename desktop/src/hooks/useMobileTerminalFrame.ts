import { useEffect, useRef } from "react";
import { invoke } from "../lib/tauri";
import { getTerminal } from "../lib/terminalRegistry";
import { sampleFrame, type FrameState, type FrameUpdate } from "../lib/terminalFrame";
import { peekHistory, type ScreenSnap } from "../lib/terminalScreenHistory";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 把电脑上每个终端的**当前一屏**定期折成帧，交给 Rust 侧的帧缓存（手机来取）。
 *
 * 方案见 `docs/手机端共享服务账号环境最优形态-2026-12-06.md` §三（乙 屏幕镜像）。
 * 这个 hook 是整条链路里唯一碰 xterm 的地方，而且只读：不写、不改 buffer、不订阅事件。
 *
 * 三条设计取舍：
 *
 * - **采样而不是订阅。** xterm 没有「这一行变了」的钩子（`onRender` 只有「重绘了」，
 *   拿不到是哪些格，而且它每帧都触发，比 500ms 更频繁）。读 buffer 的代价是
 *   `getCell` 数组索引级别，一屏 120×40 = 4800 次，比订阅少一层状态同步。
 * - **窗口最小化也照样采样。** 手机正是在「人不在电脑前」时最需要看屏，
 *   一旦按「窗口是否可见」停掉，这个功能在最该用的时候失灵。
 * - **没人看就不采。** 手机入口没开时（上一轮上报返回 `false`）降到 5 秒探一次。
 *   不能让一台没开手机的机器每 500ms 折 10 个标签的屏幕。
 */

/** 采样间隔。与手机页 2 秒的轮询错开，一帧之内不会有两次采样。 */
export const FRAME_SAMPLE_MS = 500;
/** 手机入口没开时的探测间隔（按拍数算，`FRAME_SAMPLE_MS` × 10）。 */
const IDLE_EVERY = 10;
/**
 * 同步输出块（`CSI ? 2026 h`）里最多跳过几拍，之后强制采一次。
 *
 * 连续 4 个采样时点都处于块内时，第 5 拍降级采样，避免长期收不到结束标记或
 * 连续命中不同更新块时一直不更新。这里限制的是采样拍数，不承诺后台节流下的墙钟时长；
 * 降级采样仍可能读到中间态，只在持续跳帧与画面可用性之间取舍。
 */
const MAX_SYNC_SKIPS = 4;

export function useMobileTerminalFrame(sessions: SshSessionRef[]): void {
  // 监听只建一次，用 ref 读最新会话列表：sessions 数组每次渲染都是新引用，
  // 依赖它会每渲染重建一次定时器（而且会把上一份帧基线丢掉，导致每帧都变「整屏」）。
  const live = useRef(sessions);
  live.current = sessions;

  useEffect(() => {
    /** 每个标签的上一帧基线。标签关掉、重连换 sessionId 时一起清。 */
    const states = new Map<string, FrameState>();
    /** 每个标签当前连在同步输出块里第几拍（见 `MAX_SYNC_SKIPS`）。 */
    const skips = new Map<string, number>();
    /** 上一次上报有没有人要（= 手机入口在跑）。初值 `false`：先按「没人看」探一次。 */
    let sinkActive = false;
    let beat = 0;
    let alive = true;

    /** 只问一句「手机入口开着吗」，不带任何帧内容。 */
    const probe = () => {
      void invoke<boolean>("mobile_terminal_frames_report", { frames: [] })
        .then((on) => {
          sinkActive = on;
        })
        .catch(() => {});
    };

    /**
     * 每个会话待上报的「擦除前快照」。
     *
     * 采集点在 `useSshTerminalSession`（按 `sessionId` 存），这里要用 `tabId` 报给手机，
     * 两个 id 只有这个 hook 同时拿得到（`sessions` 里既有 `tabId` 也有 `sessionId`）。
     */
    const drainHistories = () => {
      const out: Array<{ id: string; append: ScreenSnap[]; tail: ScreenSnap | null }> = [];
      for (const session of live.current) {
        const delta = peekHistory(session.sessionId)?.drain();
        if (delta) out.push({ id: session.tabId, ...delta });
      }
      return out;
    };

    const tick = () => {
      if (!alive) return;
      beat += 1;
      // 历史屏先取走。**不管有没有人看都要取**：不取的话待发队列会随每次重绘无限
      // 增长，而那是终端原文，不能就这么留在内存里。没人看时取出来直接丢掉。
      const histories = drainHistories();
      if (histories.length > 0 && sinkActive) {
        void invoke<boolean>("mobile_terminal_history_report", { screens: histories })
          .then((on) => {
            sinkActive = on;
          })
          .catch(() => {
            /* 上报失败不打扰用户：屏还在前端的历史里，下一拍会带着新屏再试。 */
          });
      }
      // 没人看的时候每 10 拍（5 秒）探一次，**不采样**：一台没开手机连接的机器
      // 不该每 5 秒把每个标签的屏幕折一遍。
      if (!sinkActive) {
        if (beat % IDLE_EVERY !== 1) return;
        probe();
        return;
      }

      const current = live.current;
      const liveSessionIds = new Set(current.map((s) => s.sessionId));
      // 对账：关掉的标签、重连换掉的 sessionId 不能留着基线（长开的工作区会攒成泄漏）。
      for (const key of states.keys()) {
        if (!liveSessionIds.has(key)) states.delete(key);
      }
      for (const key of skips.keys()) {
        if (!liveSessionIds.has(key)) skips.delete(key);
      }

      const frames: Array<{ id: string; update: FrameUpdate }> = [];
      for (const session of current) {
        const term = getTerminal(session.sessionId);
        if (!term) continue;

        // 🔴 同步输出块里不采样。xterm 6 对 DEC 2026 是**只延后画、不延后解析**
        // （`refreshRows` / `_renderRows` 被 `synchronizedOutput` 挡住，buffer 照写）：
        // Claude Code 把「擦屏 + 重画」整段包在 `CSI ? 2026 h … l` 里，块内读
        // `buffer.active` 拿到的是「已擦干净、还没画上」的中间态。采成帧发给手机就是
        // 半屏空白，而且 500ms 后自己就恢复 —— 看起来和网络抖动一模一样，很难查。
        if (term.modes.synchronizedOutputMode) {
          const skipped = (skips.get(session.sessionId) ?? 0) + 1;
          if (skipped <= MAX_SYNC_SKIPS) {
            skips.set(session.sessionId, skipped);
            continue;
          }
        }
        skips.delete(session.sessionId);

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
            // 手机端按 cursor 的位置画块，隐藏态最多少画一个块，不影响读数。
            cursor: { x: buffer.cursorX, y: buffer.cursorY, visible: true },
          },
          states.get(session.sessionId) ?? null
        );
        states.set(session.sessionId, sampled.state);
        if (sampled.update) frames.push({ id: session.tabId, update: sampled.update });
      }

      if (frames.length === 0) {
        // 画面静止时也要偶尔确认一次「还有没有人收」：手机入口关掉之后，
        // 这里不该继续按 500 毫秒采样（每 20 拍 = 10 秒探一次，比采样便宜得多）。
        if (beat % 20 === 0) probe();
        return;
      }
      // 手机用 `tabId` 指认会话（`/api/sessions/{id}` 用的是同一个 id），不是 sessionId。
      void invoke<boolean>("mobile_terminal_frames_report", { frames })
        .then((on) => {
          sinkActive = on;
        })
        .catch(() => {
          /* 上报失败（窗口正在关、或 Rust 侧没这个命令）不打扰用户：下一拍还会再试。 */
        });
    };

    const timer = window.setInterval(tick, FRAME_SAMPLE_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
      states.clear();
      skips.clear();
    };
  }, []);
}
