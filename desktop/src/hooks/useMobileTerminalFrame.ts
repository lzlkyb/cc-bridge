import { useEffect, useRef } from "react";
import { invoke } from "../lib/tauri";
import { peekHistory, type ScreenSnap } from "../lib/terminalScreenHistory";
import {
  clearFrameSink,
  reportFrames,
  retainSessions,
  sampleSession,
  type FramePayload,
} from "../lib/terminalFrameSink";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 把电脑上每个终端的**当前一屏**定期折成帧，交给 Rust 侧的帧缓存（手机来取）。
 *
 * 方案见 `docs/手机端共享服务账号环境最优形态-2026-12-06.md` §三（乙 屏幕镜像）。
 * 采样本身与基线在 `lib/terminalFrameSink.ts`（滚轮补采也要用它，两边必须共用一份基线），
 * 这个 hook 只负责**节奏**：多久采一次、没人看时降到多慢。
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

/**
 * 采样间隔。这是「静止时」的兜底节奏：用户滚动画面的那一下由
 * `terminalFrameSink::sampleBurst` 立刻补采，不用等这个拍点。
 */
export const FRAME_SAMPLE_MS = 500;
/** 手机入口没开时的探测间隔（按拍数算，`FRAME_SAMPLE_MS` × 10）。 */
const IDLE_EVERY = 10;

export function useMobileTerminalFrame(sessions: SshSessionRef[]): void {
  // 监听只建一次，用 ref 读最新会话列表：sessions 数组每次渲染都是新引用，
  // 依赖它会每渲染重建一次定时器（而且会把上一份帧基线丢掉，导致每帧都变「整屏」）。
  const live = useRef(sessions);
  live.current = sessions;

  useEffect(() => {
    /** 上一次上报有没有人要（= 手机入口在跑）。初值 `false`：先按「没人看」探一次。 */
    let sinkActive = false;
    let beat = 0;
    let alive = true;

    /** 只问一句「手机入口开着吗」，不带任何帧内容。 */
    const probe = () => {
      void reportFrames([])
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
      retainSessions(liveSessionIds);

      const frames: FramePayload[] = [];
      for (const session of current) {
        const update = sampleSession(session.sessionId);
        if (update) frames.push({ id: session.tabId, update });
      }

      if (frames.length === 0) {
        // 画面静止时也要偶尔确认一次「还有没有人收」：手机入口关掉之后，
        // 这里不该继续按 500 毫秒采样（每 20 拍 = 10 秒探一次，比采样便宜得多）。
        if (beat % 20 === 0) probe();
        return;
      }
      void reportFrames(frames)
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
      clearFrameSink();
    };
  }, []);
}
