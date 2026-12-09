import { useEffect, useRef } from "react";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { enqueueMobileWrite } from "../lib/mobileWriteQueue";
import { getTerminal } from "../lib/terminalRegistry";
import { sampleBurst, sampleSession } from "../lib/terminalFrameSink";
import { terminalMouseSnapshot, type MouseTarget } from "../lib/terminalTouch";
import { invoke, listen } from "../lib/tauri";

interface MouseRequest { requestId: string; sessionId: string; target: MouseTarget }
/** Mouse clicks and keys share the same desktop queue; no DOM mouse simulation or focus stealing. */
export function useMobileMouse(sessions: SshSessionRef[]) {
  const live = useRef(sessions); live.current = sessions;
  useEffect(() => {
    let alive = true, off: (() => void) | undefined;
    const refuse = (requestId: string, message: string) => {
      void invoke("mobile_mouse_result", { requestId, ok: false, message }).catch(() => {});
    };
    /** 同步输出块只持续几毫秒到一两百毫秒；等它结束再采样，别把逐帧刷新当成“不支持鼠标”。 */
    const waitForSync = async (term: NonNullable<ReturnType<typeof getTerminal>>, sessionId: string) => {
      const deadline = Date.now() + 180;
      while (alive && term.modes?.synchronizedOutputMode && Date.now() < deadline) {
        if (getTerminal(sessionId) !== term) return;
        await new Promise(resolve => setTimeout(resolve, 12));
      }
    };
    const handle = async (request: MouseRequest): Promise<boolean> => {
      const session = live.current.find(item => item.tabId === request.sessionId);
      const term = session && !session.closedReason && getTerminal(session.sessionId);
      if (!alive || !term) { refuse(request.requestId, "终端已断开或切换，点按未发送"); return false; }
      const target = request.target;
      if (terminalMouseSnapshot(term).refreshing) await waitForSync(term, session.sessionId);
      if (!alive) return false;
      const mouse = terminalMouseSnapshot(term);
      // Force a current sample: accepting a cached row would let queued taps hit a different menu.
      const fresh = sampleSession(session.sessionId, true);
      if (!fresh) {
        refuse(request.requestId, "画面正在刷新，点按未发送，请稍后再试");
        sampleBurst(session.sessionId, request.sessionId); return false;
      }
      if (!mouse.supported || mouse.refreshing || target.revision !== mouse.revision || target.buffer !== mouse.buffer
        || target.viewport !== mouse.viewport || target.cols !== term.cols || target.rows !== term.rows
        || fresh.rowTokens?.[target.row] !== target.rowToken || target.column < 0 || target.column >= term.cols) {
        refuse(request.requestId, "画面或鼠标模式已变化，点按未发送，请刷新后重试");
        sampleBurst(session.sessionId, request.sessionId); return false;
      }
      try {
        const accepted = await invoke<boolean>("mobile_execute", { kind: "mouse", requestId: request.requestId,
          sshSessionId: session.sessionId, approvalId: null, mouseTarget: target });
        if (accepted) sampleBurst(session.sessionId, request.sessionId);
        return accepted;
      } catch { refuse(request.requestId, "无法确认点按结果，请核对终端"); return false; }
    };
    void listen<MouseRequest>("mobile:mouse-request", request => {
      void enqueueMobileWrite(request.sessionId, () => handle(request),
        () => refuse(request.requestId, "前序操作未确认，点按已取消"));
    }).then(stop => { if (alive) off = stop; else stop(); }).catch(() => {});
    return () => { alive = false; off?.(); };
  }, []);
}
