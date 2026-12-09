import { sampleBurst } from "../lib/terminalFrameSink";
import { useEffect, useRef } from "react";
import { enqueueMobileWrite } from "../lib/mobileWriteQueue";
import { getTerminal } from "../lib/terminalRegistry";
import { invoke, listen } from "../lib/tauri";
import {
  MOBILE_INPUT_EVENT,
  resolveInput,
  type MobileInputRequest,
} from "../lib/mobileInput";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "../lib/terminalTabMeta";

/**
 * 手机发来一句话之后，在电脑上真正把它写进那个终端。
 *
 * 与审批同一个形状（`useMobileApproval`）：事件而不是轮询，因为窗口最小化时定时器会被
 * 节流。核对用的是**最近一次渲染**的标签状态（`metaBySession`），比 Rust 手里那份 300 毫秒
 * 采样的快照新一档，但它终究是 React 的渲染快照、不是与终端同一刻的读数——两者不一致时
 * 宁可发出去（由终端自己决定接不接），也不要因为一个过期的「忙」把人挡在外面。
 *
 * 区别有两点：
 * - 这里写的是**用户正文**，不是固定按键，所以 `resolveInput` 还要再过一遍控制字符；
 * - 拒绝的原因会原样回给手机展示（「它还在干活」「它在等你确认权限」），比审批更需要
 *   说清楚为什么不发。
 *
 * 不出界面：收到 → 核对 → 交唯一执行点写 → 回话就结束，所以不用 useState。
 */
export function useMobileInput(
  sessions: SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>
) {
  const live = useRef({ sessions, metaBySession });
  live.current = { sessions, metaBySession };

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    const reply = (request: MobileInputRequest, ok: boolean, message?: string) => {
      void invoke<boolean>("mobile_input_result", { requestId: request.requestId, ok, message, ...(request.action === "insert" ? { action: "insert" } : {}) }).catch(() => {
        /* 手机那头已经超时撤销：这里没有用户可做的事，不弹提示。 */
      });
    };

    const handle = async (request: MobileInputRequest) => {
      const resolution = resolveInput(request, live.current.sessions, live.current.metaBySession);
      if (!resolution.ok) {
        reply(request, false, resolution.reason);
        return false;
      }
      try {
        const accepted = await invoke<boolean>("mobile_execute", {
          kind: request.action === "insert" ? "insert" : "input",
          requestId: request.requestId,
          sshSessionId: resolution.sshSessionId,
          approvalId: null,
          ...(/[\r\n\t]/.test(request.text) ? { bracketedPaste: getTerminal(resolution.sshSessionId)?.modes.bracketedPasteMode === true } : {}),
        });
        if (accepted) sampleBurst(resolution.sshSessionId, request.sessionId);
        return accepted;
      } catch (error) {
        reply(
          request,
          false,
          error instanceof Error ? error.message : String(error)
        );
        return false;
      }
    };

    void listen<MobileInputRequest>(MOBILE_INPUT_EVENT, (payload) => {
      void enqueueMobileWrite(payload.sessionId, () => {
        if (!alive) { reply(payload, false, "输入监听已结束，请重新操作"); return Promise.resolve(false); }
        return handle(payload);
      }, () => reply(payload, false, "前一个按键或文字未确认，后续操作已取消，请核对终端后重试"));
    })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {
        /* 挂不上监听只影响手机输入，终端本身不受影响。 */
      });

    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
}
