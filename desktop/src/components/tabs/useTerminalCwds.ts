import { useCallback, useEffect, useState } from "react";
import type { TermTabMeta } from "../../lib/terminalTabMeta";
import { useMobileApproval } from "../../hooks/useMobileApproval";
import { useMobileBridgeSessions } from "../../hooks/useMobileBridgeSessions";
import { useMobileInput } from "../../hooks/useMobileInput";
import { useMobileKeys } from "../../hooks/useMobileKeys";
import { useMobileMouse } from "../../hooks/useMobileMouse";
import { useMobileTerminalFrame } from "../../hooks/useMobileTerminalFrame";
import { useMobileWheel } from "../../hooks/useMobileWheel";
import { useMobileDemand } from "../../hooks/useMobileDemand";
import type { SshSessionRef } from "./TerminalConnectionItem";

/**
 * 各会话的远端 cwd（OSC 7 探测，见 hooks/useTerminalOsc.ts）登记表。
 * 拖拽上传拿它当目标目录，省掉「每次拖文件都问传到哪」。
 *
 * 从 TerminalTab 内联状态抽出（规则 7）：抽出时补上**对账清理**——会话移除
 * （关标签 / 删连接）与重连换新 sessionId 后同步删掉旧 key。只增不减的旧版
 * 在长开的工作区里会攒下几百条永远用不到的死映射。
 *
 * 第三个参数是标签的 OSC 7501 状态。手机连接的会话上报（`useMobileBridgeSessions`）
 * 要的正好是这里凑齐的三样：标签列表、cwd、程序状态，所以从这里挂上去——
 * `TerminalTab` 与 `useSshSessions` 都已在体量门槛上，加不了行。
 */
export function useTerminalCwds(
  sessions: SshSessionRef[],
  activeId: string | null,
  metaBySession: Readonly<Record<string, TermTabMeta>>
) {
  const [cwdBySession, setCwdBySession] = useState<Record<string, string | null>>({});

  const onCwd = useCallback((sessionId: string, cwd: string | null) => {
    setCwdBySession((m) => (m[sessionId] === cwd ? m : { ...m, [sessionId]: cwd }));
  }, []);

  useEffect(() => {
    setCwdBySession((m) => {
      const live = new Set(sessions.map((s) => s.sessionId));
      if (Object.keys(m).every((k) => live.has(k))) return m;
      const next: Record<string, string | null> = {};
      for (const k of Object.keys(m)) if (live.has(k)) next[k] = m[k];
      return next;
    });
  }, [sessions]);

  const activeCwd = activeId ? (cwdBySession[activeId] ?? null) : null;
  const mobile = useMobileDemand();
  useMobileBridgeSessions(sessions, metaBySession, cwdBySession, mobile.enabled && mobile.sessions);
  // 手机审批的执行器：收到事件后用上面的实时状态核对，再交 mobile_execute 唯一执行点写键。
  useMobileApproval(sessions, metaBySession);
  // 手机发来的那句话：同一套核对，同样交 mobile_execute —— 但写的是用户正文。
  useMobileInput(sessions, metaBySession);
  // 手机按下的键：只核对会话在不在，**不判程序状态**——Esc / Ctrl+C 的意义就是打断。
  useMobileKeys(sessions);
  useMobileMouse(sessions);
  // 手机滑出来的滚轮：不写 PTY，在桌面的 xterm 上合成 WheelEvent（能不能滚由下游判）；
  // 「等人回答」的标签不转发，所以这里把状态表也传下去。
  useMobileWheel(sessions, metaBySession);
  // 手机端「屏幕镜像」的采样器：把每个终端的当前一屏折成帧推给 Rust 的帧缓存。
  useMobileTerminalFrame(sessions, mobile.enabled ? mobile.terminalIds : []);
  return { onCwd, activeCwd, cwdBySession };
}
