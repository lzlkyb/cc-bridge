import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAppHidden } from "../../lib/appVisibility";
import { invoke, listen } from "../../lib/tauri";
import { TERMINAL_INPUT_FAILED } from "../../lib/terminalUserInput";
import { SSH_DISCONNECTED } from "../../lib/terminalSessionPhase";
import type { useSshSessions } from "./useSshSessions";

/** 退出事件可能早于终端挂载，或在 WebView 暂停时丢失。整个工作区共用一次本地复核。 */
export function useSshSessionHealth({ sessions, retainedSessions, markClosed }: ReturnType<typeof useSshSessions>) {
  const hidden = useAppHidden();
  const sessionIds = [...sessions, ...retainedSessions].filter(s => !s.closedReason).map(s => s.sessionId);
  const enabled = !hidden && sessionIds.length > 0;
  const { refetch } = useQuery({
    // 以工作区为单位计时。某个标签断开后，剩余标签不需要再查一轮。
    queryKey: ["sshClosedSessions"],
    enabled,
    refetchInterval: enabled ? 15_000 : false,
    refetchOnWindowFocus: false,
    networkMode: "always", // 断网时仍须查询本机进程。
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const closed = await invoke<string[]>("ssh_closed_sessions", { sessionIds });
      signal.throwIfAborted();
      for (const id of closed) markClosed(id, SSH_DISCONNECTED);
      return closed;
    },
  });

  useEffect(() => {
    if (!enabled) return;
    // 聚焦、恢复和同一批输入失败可能同时触发，共用正在进行的请求。
    let disposed = false;
    const check = () => { if (!disposed) void refetch({ cancelRefetch: false }); };
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    window.addEventListener(TERMINAL_INPUT_FAILED, check);
    document.addEventListener("resume", check);
    const stop = listen("app:resume", check).catch(() => undefined);
    return () => {
      disposed = true;
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener(TERMINAL_INPUT_FAILED, check);
      document.removeEventListener("resume", check);
      void stop.then(unlisten => unlisten?.());
    };
  }, [enabled, refetch]);
}
