import { useEffect, useRef, type MutableRefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { sendTerminalUserInput } from "../lib/terminalUserInput";
import { navJump, navBlockCount } from "../lib/terminalCommandNav";
import { decideCtrlC } from "../lib/terminalCtrlC";
import { copyTerminalSelection } from "../lib/terminalSelection";
import { isImeComposing } from "../lib/utils";
import { toast } from "../components/ui/toast";
import { isCmdPanelOpen, setCmdPanelOpen } from "../lib/terminalPanelStore";

interface Args {
  sessionId: string;
  termRef: MutableRefObject<Terminal | null>;
  /** 终端是否聚焦（ref：window 级监听只挂一次，闭包必须读到最新值）。 */
  focusedRef: MutableRefObject<boolean>;
  closedRef: MutableRefObject<boolean>;
  /** 字号：+1 / -1 / 归位（Ctrl+= / Ctrl+- / Ctrl+0，与 Ctrl+滚轮走同一条 bump）。 */
  fontZoomRef: MutableRefObject<(kind: "in" | "out" | "reset") => void>;
}

/**
 * 终端聚焦时的 window capture 快捷键。
 *
 * 🔴 WHY window capture 而不是 `attachTerminalKeymap`：xterm 的 custom key handler 是
 * **单槽位**，已被 useSshTerminalSession 的复制/粘贴/搜索键位占用；而且这里要处理的是
 * 命令导航等动作。capture 阶段先于 xterm 的 textarea 处理。
 */
export function useTerminalShortcuts({
  sessionId,
  termRef,
  focusedRef,
  closedRef,
  fontZoomRef,
}: Args): void {
  // 复制后选区会消失，但同一次按住触发的重复按键仍不能成为远端中断。
  const copiedInHoldRef = useRef(false);
  /**
   * 这一轮 Shift 是「打大写/符号」的修饰键，还是「Shift+Enter 换行」的组合键？
   *
   * 🔴 用户报障（2026-12-09）：中文输入法下按住 Shift 打大写字母，接着按回车，
   * 输入的内容直接消失、要重新打。根因是下面 Enter 分支只看 `e.shiftKey` 就当成
   * Shift+Enter 换行，除了改发 `\n` 还会 `preventDefault()`——而输入法确认候选
   * 靠的正是这个默认动作，被取消后组合中的字符整个丢掉。
   *
   * 判据：Shift 按下后只要还按过别的键，这次 Shift 就是在打字符，不是要换行。
   * 单独按住 Shift 直接 Enter 的用法不受影响（标记仍是 false）。
   * 必须在 `isImeComposing` 早退**之前**维护：IME 组合期间字母的 key 是 `Process`，
   * 漏记就会让「打完大写再回车」重新落回换行分支。
   */
  const shiftTypedRef = useRef(false);

  useEffect(() => {
    const send = (data: string) => {
      if (closedRef.current || termRef.current?.options.disableStdin) return;
      void sendTerminalUserInput(sessionId, data).catch(() => toast("输入失败，请检查终端连接", "error"));
    };
    const onKey = (e: KeyboardEvent) => {
      if (!focusedRef.current) return;
      // 先记 Shift 的用途，再让下面的 IME 早退——顺序见 shiftTypedRef 的注释。
      // `!e.repeat` 是防御：万一某平台对按住不放的 Shift 发重复 keydown，
      // 不能把「已经打过字」重置掉，否则回车又跳回换行分支。
      if (e.key === "Shift") { if (!e.repeat) shiftTypedRef.current = false; }
      else if (e.shiftKey && e.key !== "Enter") shiftTypedRef.current = true;
      const ctrl = e.ctrlKey || e.metaKey;
      const composing = isImeComposing(e);
      const copyKey = ctrl && !e.shiftKey && !e.altKey
        && (e.key === "c" || e.key === "C" || composing && e.code === "KeyC");
      if (composing && !copyKey) return;
      if (ctrl && e.shiftKey && !e.altKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) setCmdPanelOpen(!isCmdPanelOpen());
        return;
      }
      // Ctrl+C：**有 live 选区 = 复制**（复制完清选区），没选区才放行成 SIGINT。
      // 为什么必须在这里拦：`terminalKeymap` 只抢带 shift 的组合，不带 shift 的 Ctrl+C
      // 原样放行给 xterm ⇒ 发 \x03。而在 TUI（Claude Code）里选定文字后按 Ctrl+C 想
      // 复制的人，收到的就是「任务被打断」。语义裁决见 lib/terminalCtrlC.ts。
      if (copyKey) {
        // 新的一次按下（非自动重复）⇒ 本次按住的「已复制」标记重新开始。
        if (!e.repeat) copiedInHoldRef.current = false;
        // 🔴 只认 live 选区，不兜 10 秒缓存：否则「十分钟前选过、现在想中断」会被
        // 静默改成复制，用户按几次都停不下来。
        const terminal = termRef.current;
        const selection = terminal?.getSelection() ?? "";
        const action = decideCtrlC({
          hasSelection: !!terminal?.hasSelection(),
          composing,
          repeat: e.repeat,
          copiedInHold: copiedInHoldRef.current,
        });
        if (action === "interrupt") return; // 放行给 xterm → 发 \x03
        // 组合输入由输入法处理，拦住 xterm 时保留系统默认动作。
        if (!composing) e.preventDefault();
        e.stopPropagation();
        if (action === "swallow") return; // 复制后的按住不放：一个字节都不发
        copiedInHoldRef.current = true;
        if (terminal) copyTerminalSelection(terminal, { onSuccess: () => {
          if (termRef.current === terminal && terminal.getSelection() === selection) terminal.clearSelection();
        }});
        return;
      }
      // 命令导航：Ctrl+Shift+↑/↓ 跳到上一条/下一条命令的提示符行。
      if (e.ctrlKey && e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const term = termRef.current;
        if (!term || term.buffer.active.type !== "normal" || navBlockCount(term) === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const dir = e.key === "ArrowUp" ? -1 : 1;
        if (!navJump(term, dir)) {
          toast(dir === -1 ? "没有更早的命令了" : "已经是最新的命令了", "info");
        }
        return;
      }
      // 沿用已有换行键位，不要求为每个终端额外启用兼容。
      // 🔴 Shift 按住期间打过别的键 ⇒ 这次 Enter 是「提交」，不拦：让 xterm 走正常
      // 路径（组合中的候选由输入法的默认动作确认，随后发 `\r`）。拦下来改发 `\n`
      // 不仅不提交，`preventDefault()` 还会让输入法丢掉未确认的候选。
      if (e.key === "Enter" && !ctrl) {
        const newline = e.shiftKey && !e.altKey && !shiftTypedRef.current;
        const seq = newline ? "\n" : e.altKey && !e.shiftKey ? "\x1b\r" : null;
        if (seq !== null) {
          e.preventDefault();
          e.stopPropagation();
          send(seq);
          return;
        }
      }
      // Ctrl+= / Ctrl+- / Ctrl+0 → 字号放大 / 缩小 / 归位。以前只有 Ctrl+滚轮：笔记本
      // 触控板或不想动鼠标时没有入口，而 VS Code / 浏览器的惯例就是这个组合。
      if (e.ctrlKey && !e.shiftKey && !e.altKey) {
        const zoom =
          e.key === "=" || e.key === "+" || e.key === "Add"
            ? "in"
            : e.key === "-" || e.key === "_" || e.key === "Subtract"
              ? "out"
              : e.key === "0"
                ? "reset"
                : null;
        if (zoom) {
          e.preventDefault();
          e.stopPropagation();
          fontZoomRef.current(zoom);
          return;
        }
      }
      // 阻止旧快捷键退化成远端 Ctrl+U；没有可靠能力时不发送任何推断删除。
      if (e.ctrlKey && e.shiftKey && (e.key === "u" || e.key === "U")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) toast("当前程序未提供可确认的清空能力，请使用程序自身的编辑操作", "info");
        return;
      }
    };
    // 松手复位：下一次按 Ctrl+C 才是「新的一次」。
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "c" || e.key === "C") copiedInHoldRef.current = false;
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [sessionId, termRef, focusedRef, closedRef, fontZoomRef]);
}
