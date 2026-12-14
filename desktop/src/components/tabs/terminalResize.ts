import type { Terminal } from "@xterm/xterm";
import { invoke } from "../../lib/tauri";

/** 每个连接独立同步。串行发送防止旧请求晚到覆盖新尺寸，等待期间只保留最新值。 */
export function attachTerminalResize(sessionId: string, term: Pick<Terminal, "rows" | "cols" | "onResize">) {
  let sent: { rows: number; cols: number } | undefined;
  let busy = false, pending = false, disposed = false;
  const send = async () => {
    pending = false;
    if (disposed) return;
    const { rows, cols } = term;
    if (sent?.rows === rows && sent.cols === cols) return;
    busy = true;
    try {
      await invoke("ssh_resize", { sessionId, rows, cols });
      sent = { rows, cols };
    } catch {
      sent = undefined; // 下次 fit 可以重试，断线期间不循环发送。
    } finally {
      busy = false;
      if (pending) void send();
    }
  };
  // fit() 后的行数回退会同步触发第二次 onResize，只发送回退后的网格。
  const sync = () => {
    if (disposed || pending) return;
    pending = true;
    if (!busy) queueMicrotask(send);
  };
  const listener = term.onResize(sync);
  void send();
  return { sync, dispose() { disposed = true; listener.dispose(); } };
}
