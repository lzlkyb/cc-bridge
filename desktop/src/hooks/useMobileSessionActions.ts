import { useEffect, useRef } from "react";
import { invoke, listen } from "../lib/tauri";
import type { SshConnection } from "../lib/types";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { useSshSessions } from "../components/tabs/useSshSessions";

export const MOBILE_SESSION_ACTION_EVENT = "mobile:session-action-request";
interface Action {
  action: "create" | "reconnect" | "rename" | "close";
  connectionId?: string | null;
  sessionId?: string | null;
  sshSessionId?: string | null;
  label?: string | null;
}
type Controller = Pick<ReturnType<typeof useSshSessions>, "connect" | "disconnect" | "closeTab" | "renameTab" | "currentSessions">;
async function reportResult(payload: { requestId: string; ok: boolean; sessionId?: string | null; message?: string }) {
  for (const delay of [0, 100, 300]) {
    if (delay) await new Promise(resolve => window.setTimeout(resolve, delay));
    try {
      await invoke("mobile_session_action_result", payload);
      return;
    } catch { /* Retry only the receipt; never repeat the controller action. */ }
  }
}

/** 只处理可信 IPC 单次领取的操作；事件载荷本身不能创建或关闭终端。 */
export function useMobileSessionActions(ssh: Controller, connections: readonly SshConnection[], enabled: boolean) {
  const live = useRef({ ssh, connections, enabled });
  live.current = { ssh, connections, enabled };
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    const handle = async (requestId: string) => {
      let claimed = false;
      let applied = false;
      try {
        const action = await invoke<Action | null>("mobile_session_action_claim", { requestId });
        if (!action) return;
        claimed = true;
        if (!alive || !live.current.enabled) throw new Error("终端工作区不可用，未执行");
        const controller = live.current.ssh;
        let target: SshSessionRef | undefined;
        let sessionId: string | null = action.sessionId ?? null;
        if (action.action !== "create") {
          target = controller.currentSessions().find(s => s.tabId === action.sessionId);
          if (!target || target.sessionId !== action.sshSessionId) throw new Error("终端身份已变化，请刷新后重试");
        }
        if (action.action === "create") {
          const connection = live.current.connections.find(c => c.id === action.connectionId);
          if (!connection) throw new Error("保存的连接不存在，请在电脑端核对");
          sessionId = await controller.connect(connection, { newTab: true });
          if (!sessionId) throw new Error("未能新建终端，请在电脑端查看连接状态");
        } else if (action.action === "reconnect" && target) {
          if (!target.closedReason) throw new Error("终端已连接，无需重连");
          const connection = live.current.connections.find(c => c.id === target.conn.id);
          if (!connection) throw new Error("保存的连接已删除，请在电脑端核对");
          await controller.connect(connection, { intoTab: target.tabId, forSplit: !!target.splitOnly, ...(target.tmuxSession ? { startup: { tmuxSession: target.tmuxSession } } : {}) });
          const next = controller.currentSessions().find(s => s.tabId === target.tabId);
          if (!next || next.closedReason || next.sessionId === target.sessionId) throw new Error("未能重连，请在电脑端查看连接状态");
        } else if (action.action === "rename" && target) {
          controller.renameTab(target.tabId, action.label ?? "");
        } else if (action.action === "close" && target) {
          if (!target.closedReason) await controller.disconnect(target.sessionId);
          const current = controller.currentSessions().find(s => s.tabId === target.tabId);
          if (current?.sessionId === target.sessionId) controller.closeTab(target.sessionId);
          sessionId = null;
        } else throw new Error("不支持的会话操作");
        applied = true;
        await reportResult({ requestId, ok: true, sessionId });
      } catch (error) {
        // 未领取的 IPC 失败不伪造失败回执；已执行后的回执失败保留未知，不能重跑动作。
        if (claimed && !applied) await reportResult({ requestId, ok: false, message: error instanceof Error ? error.message : String(error) });
      }
    };
    void listen<{ requestId: string }>(MOBILE_SESSION_ACTION_EVENT, payload => {
      if (alive && payload.requestId) void handle(payload.requestId);
    }).then(off => { if (alive) unlisten = off; else off(); }).catch(() => undefined);
    return () => { alive = false; unlisten?.(); };
  }, []);
}
