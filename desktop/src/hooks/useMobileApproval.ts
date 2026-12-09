import { sampleBurst } from "../lib/terminalFrameSink";
import { useEffect, useRef } from "react";
import { invoke, listen } from "../lib/tauri";
import {
  MOBILE_APPROVAL_EVENT,
  resolveApproval,
  type MobileApprovalRequest,
} from "../lib/mobileApproval";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "../lib/terminalTabMeta";

/**
 * 手机点了「允许 / 拒绝」之后，在电脑上真正把键写进那个终端。
 *
 * 事件而不是轮询（清单 C4）：窗口最小化时定时器会被浏览器节流，事件不会。
 *
 * 🔴 核对必须用**此刻**的实时状态（`resolveApproval`），事件载荷只说「手机想做什么」：
 * Rust 手里的会话快照是前端 300 毫秒去抖才上报的，可能已经旧了 —— 提示已经不在了还发
 * 回车，会把用户正在输入的内容送出去（实测）。所以每次收到事件都现查 `sessions` / `meta`。
 *
 * 这里不 useState：它不出任何界面，收到→核对→交唯一执行点写键→回话就结束。
 */
export function useMobileApproval(
  sessions: SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>
) {
  // 监听只挂一次，用 ref 读最新状态，免得每次标签变动都重挂监听。
  const live = useRef({ sessions, metaBySession });
  live.current = { sessions, metaBySession };

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    const reply = (requestId: string, ok: boolean, message?: string) => {
      void invoke<boolean>("mobile_approval_result", { requestId, ok, message }).catch(() => {
        /* 手机那头已经超时撤销了：这里没有用户可做的事，不弹提示。 */
      });
    };

    const handle = async (request: MobileApprovalRequest) => {
      const resolution = resolveApproval(
        request,
        live.current.sessions,
        live.current.metaBySession
      );
      if (!resolution.ok) {
        reply(request.requestId, false, resolution.reason);
        return;
      }
      try {
        const accepted = await invoke<boolean>("mobile_execute", {
          kind: "approval",
          requestId: request.requestId,
          sshSessionId: resolution.sshSessionId,
          approvalId: request.approvalId,
        });
        if (accepted) sampleBurst(resolution.sshSessionId, request.sessionId);
      } catch (error) {
        reply(
          request.requestId,
          false,
          error instanceof Error ? error.message : String(error)
        );
      }
    };

    void listen<MobileApprovalRequest>(MOBILE_APPROVAL_EVENT, (payload) => {
      void handle(payload);
    })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {
        /* 挂不上监听只影响手机审批，终端本身不受影响。 */
      });

    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
}
