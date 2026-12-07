import { useEffect, useRef } from "react";
import { invoke } from "../lib/tauri";
import { setMobileHistorySessions } from "../lib/mobileDemand";
import { forgetHistory, peekHistory, type ScreenSnap } from "../lib/terminalScreenHistory";
import {
  clearFrameSink,
  reportFrames,
  retainSessions,
  sampleSession,
  type FramePayload,
} from "../lib/terminalFrameSink";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 按固定节奏采集静止终端；滚轮产生的变化由 terminalFrameSink 的补采另行处理。
 * 后端租约决定采哪些标签；无人查看时没有定时器，也不做入口探测。
 */
export const FRAME_SAMPLE_MS = 500;
export function useMobileTerminalFrame(sessions: SshSessionRef[], terminalIds: readonly string[] = []): void {
  const live = useRef(sessions);
  const historyOwned = useRef<ReadonlySet<string>>(new Set());
  const historyBusy = useRef(false);
  live.current = sessions;
  const targetKey = JSON.stringify(terminalIds);
  const identityKey = terminalIds.length
    ? JSON.stringify(sessions.filter((s) => terminalIds.includes(s.tabId)).map((s) => [s.tabId, s.sessionId, !!s.closedReason]))
    : "";

  useEffect(() => {
    const targets = new Set<string>(JSON.parse(targetKey));
    const wanted = () => live.current.filter((s) => !s.closedReason && targets.has(s.tabId));
    const ids = new Set(wanted().map((s) => s.sessionId));
    for (const id of historyOwned.current) if (!ids.has(id)) forgetHistory(id);
    historyOwned.current = ids;
    retainSessions(ids);
    setMobileHistorySessions(ids);
    if (ids.size === 0) return () => {
      setMobileHistorySessions(new Set());
      clearFrameSink();
    };
    let sinkActive = false;
    let beat = 0;
    let alive = true;
    let reporting = false;
    const historyNeedsSync = new Set([...ids].filter((id) => (peekHistory(id)?.size ?? 0) > 0));
    let previousLive = new Set(ids);

    const sendHistory = (screens: unknown[]) => {
      // 慢消费者只保留有界的本地历史，恢复后整批替换，不排无界增量队列。
      if (!alive || historyBusy.current) return Promise.resolve(false);
      historyBusy.current = true;
      return invoke<boolean>("mobile_terminal_history_report", { screens })
        .finally(() => { historyBusy.current = false; });
    };

    const syncHistory = (sshIds: string[] = [...historyNeedsSync], historyIds: string[] = []) => {
      if (!alive || historyBusy.current) return;
      const selected = new Set([...sshIds, ...historyIds]);
      const screens = wanted().flatMap((session) => {
        if (session.closedReason || !selected.has(session.sessionId)) return [];
        const history = peekHistory(session.sessionId);
        if (!history?.screens.length) return [];
        // 全量快照包含此前所有待发增量；之后生成的屏继续留在pending里。
        history.drain();
        return [{
          id: session.tabId,
          sshSessionId: session.sessionId,
          replace: true,
          append: [...history.screens],
          tail: null,
        }];
      });
      if (!screens.length) return;
      void sendHistory(screens)
        .then((on) => {
          if (on) for (const screen of screens) historyNeedsSync.delete(screen.sshSessionId);
          else for (const screen of screens) historyNeedsSync.add(screen.sshSessionId);
        })
        .catch(() => {
          for (const screen of screens) historyNeedsSync.add(screen.sshSessionId);
        });
    };

    const drainHistories = () => {
      const out: Array<{ id: string; append: ScreenSnap[]; tail: ScreenSnap | null }> = [];
      for (const session of wanted()) {
        if (session.closedReason) continue;
        const delta = peekHistory(session.sessionId)?.drain();
        if (delta) out.push({ id: session.tabId, ...delta });
      }
      return out;
    };

    const tick = () => {
      if (!alive || reporting) return;
      beat += 1;
      const current = wanted();
      const identities = current.map((session) => ({ id: session.tabId, sshSessionId: session.sessionId, hasHistory: (peekHistory(session.sessionId)?.screens.length ?? 0) > 0 }));
      const currentIds = new Set(identities.map((session) => session.sshSessionId));
      for (const id of previousLive) {
        if (!currentIds.has(id)) {
          forgetHistory(id);
          historyNeedsSync.delete(id);
        }
      }
      previousLive = currentIds;
      retainSessions(new Set(identities.map((session) => session.sshSessionId)));

      // 仅处理订阅会话，完整环形缓冲用于缓存失效后的重发。
      const histories = !sinkActive || historyBusy.current ? [] : drainHistories();
      if (histories.length > 0 && sinkActive) {
        const payload = histories.flatMap((screen) => {
          const session = current.find((item) => item.tabId === screen.id);
          return session ? [{ ...screen, sshSessionId: session.sessionId, replace: false }] : [];
        });
        if (payload.length) {
          void sendHistory(payload)
            .then((on) => {
              if (!on) for (const screen of payload) historyNeedsSync.add(screen.sshSessionId);
            })
            .catch(() => {
              for (const screen of payload) historyNeedsSync.add(screen.sshSessionId);
            });
        }
      }

      if (!sinkActive) {
        reporting = true;
        void reportFrames([], identities, syncHistory)
          .then((on) => { if (alive) sinkActive = on; })
          .catch(() => {})
          .finally(() => { reporting = false; });
        return;
      }

      const frames: FramePayload[] = [];
      for (const session of current) {
        const update = sampleSession(session.sessionId);
        if (update) frames.push({ id: session.tabId, sshSessionId: session.sessionId, update });
      }

      if (frames.length === 0) {
        if (beat % 20 === 0 || historyNeedsSync.size > 0) {
          reporting = true;
          void reportFrames([], identities, syncHistory)
            .then((on) => {
              if (!alive) return;
              sinkActive = on;
              if (on && historyNeedsSync.size > 0) syncHistory();
            })
            .catch(() => { sinkActive = false; })
            .finally(() => { reporting = false; });
        }
        return;
      }
      reporting = true;
      void reportFrames(frames, identities, syncHistory)
        .then((on) => {
          if (!alive) return;
          sinkActive = on;
          if (on && historyNeedsSync.size > 0) syncHistory();
        })
        .catch(() => {})
        .finally(() => { reporting = false; });
    };

    const timer = window.setInterval(tick, FRAME_SAMPLE_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
      setMobileHistorySessions(new Set());
      clearFrameSink();
    };
  }, [targetKey, identityKey]);

  useEffect(() => () => {
    for (const id of historyOwned.current) forgetHistory(id);
  }, []);
}
