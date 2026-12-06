import { useEffect, useRef } from "react";
import { listen } from "../lib/tauri";
import { getTerminal } from "../lib/terminalRegistry";
import { scrollRemoteLines } from "../lib/terminalScroll";
import {
  MOBILE_WHEEL_EVENT,
  resolveWheel,
  type MobileWheelRequest,
} from "../lib/mobileWheel";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 手机让画面「上翻 / 下翻」时，在电脑上真正去滚那个终端。
 *
 * 与审批、输入同一个形状（`useMobileApproval` / `useMobileInput`）：事件而不是轮询，
 * 因为窗口最小化时定时器会被节流——而手机翻页恰恰最常发生在人不在电脑前的时候。
 *
 * 不出界面、不回话：收到 → 映射 → 交给 `scrollRemoteLines` → 结束。滚不动就是滚不动，
 * 静默丢弃（原因见 `lib/mobileWheel.ts` 的文件头）。
 */
export function useMobileWheel(sessions: SshSessionRef[]) {
  // 监听只建一次，用 ref 读最新会话列表：sessions 数组每次渲染都是新引用，
  // 依赖它会每渲染重挂一次监听。
  const live = useRef(sessions);
  live.current = sessions;

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    void listen<MobileWheelRequest>(MOBILE_WHEEL_EVENT, (payload) => {
      const resolution = resolveWheel(payload, live.current);
      if (!resolution.ok) return;
      const term = getTerminal(resolution.sshSessionId);
      if (!term) return;
      // 返回 false = 这个终端不接滚轮（普通屏 / 没开鼠标追踪）：什么也不做，
      // 也不往手机回话，手机的「滚了没反应」由界面文案解释。
      scrollRemoteLines(term, resolution.direction, resolution.steps);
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
