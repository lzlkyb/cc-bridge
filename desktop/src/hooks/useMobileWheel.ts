import { useEffect, useRef } from "react";
import { listen } from "../lib/tauri";
import { getTerminal } from "../lib/terminalRegistry";
import { scrollRemoteLines } from "../lib/terminalScroll";
import { sampleBurst } from "../lib/terminalFrameSink";
import { noteWheelOutcome } from "../lib/wheelDiag";
import {
  MOBILE_WHEEL_EVENT,
  resolveWheel,
  type MobileWheelRequest,
} from "../lib/mobileWheel";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "../lib/terminalTabMeta";

/**
 * 手机让画面「上翻 / 下翻」时，在电脑上真正去滚那个终端。
 *
 * 与审批、输入同一个形状（`useMobileApproval` / `useMobileInput`）：事件而不是轮询，
 * 因为窗口最小化时定时器会被节流——而手机翻页恰恰最常发生在人不在电脑前的时候。
 *
 * 不出界面、不回话：收到 → 映射 → 交给 `scrollRemoteLines` → 补采一帧 → 结束。
 * 滚不动就是滚不动，静默丢弃（原因见 `lib/mobileWheel.ts` 的文件头）。
 */
export function useMobileWheel(
  sessions: SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>
) {
  // 监听只建一次，用 ref 读最新会话列表：sessions 数组每次渲染都是新引用，
  // 依赖它会每渲染重挂一次监听。
  const live = useRef(sessions);
  live.current = sessions;
  const meta = useRef(metaBySession);
  meta.current = metaBySession;

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    void listen<MobileWheelRequest>(MOBILE_WHEEL_EVENT, (payload) => {
      const started = performance.now();
      const resolution = resolveWheel(payload, live.current, meta.current);
      if (!resolution.ok) {
        // 解析失败 = 会话已关、方向非法、或正在等回答。后一种是**故意**不转发，
        // 日志里必须能区分它和「终端不接滚轮」，否则会误改转发判据。
        noteWheelOutcome("unresolved", performance.now() - started);
        return;
      }
      const term = getTerminal(resolution.sshSessionId);
      if (!term) {
        noteWheelOutcome("no-term", performance.now() - started);
        return;
      }
      // 返回 false = 这个终端不接滚轮（普通屏 / 没开鼠标追踪）：什么也不做，
      // 也不往手机回话，手机的「滚了没反应」由界面文案解释。
      if (!scrollRemoteLines(term, resolution.direction, resolution.steps)) {
        noteWheelOutcome("not-forwarded", performance.now() - started);
        return;
      }
      noteWheelOutcome("forwarded", performance.now() - started);
      // 真的滚了才补采：这一下不等 500 毫秒的下一个拍点，80/300 毫秒各采一次直接上报。
      // 少了这一步，手机要等到「拍点 + 自己下一次轮询」才看见画面动（最坏 2.5 秒）。
      sampleBurst(resolution.sshSessionId, payload.sessionId);
    })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {
        /* 监听装不上时翻页只是不可用，不该影响别的功能。 */
      });

    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
}
