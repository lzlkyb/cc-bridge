import { useCallback, useRef, type MutableRefObject, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { sendTerminalUserInput } from "../../lib/terminalUserInput";
import { toast } from "../ui/toast";
import { preparePaste, shouldConfirmPaste } from "../../lib/terminalPaste";

/** 两段式确认的窗口：第一次 Ctrl+V 之后多久内再按才算确认。 */
export const PASTE_CONFIRM_WINDOW_MS = 10_000;

interface Args {
  sessionId: string;
  /** 会话已断开：粘贴直接报错而不是静默失败。 */
  closedRef: MutableRefObject<boolean>;
  termRef: RefObject<Terminal | null>;
}

/**
 * 终端文本粘贴：规范化 + 按远端模式包裹 → 发给远端。
 *
 * **多行内容走两段式确认**（不是模态弹窗）：远端没开 bracketed paste 且内容含
 * 换行时，第一次 Ctrl+V 只弹 toast 提示，窗口期内再按一次 Ctrl+V 才真正发送。
 * 判据见 `shouldConfirmPaste`——bracketed paste 开着的程序（bash/zsh/Claude Code）
 * 整块插入不执行，永远不打断；模态框在终端场景太重（打键盘流），两段式是
 * 「多按一次键」级别的确认，可发现性由 toast 文案负责。
 *
 * 单独成 hook 是为了把这块逻辑从 `useSshTerminalSession` 里拿出来：那个 hook 的
 * 状态/effect 数量已经顶到规则 7 的上限，而粘贴与终端的生命周期、尺寸同步没有耦合。
 */
export function useTerminalPaste({ sessionId, closedRef, termRef }: Args) {
  const pendingRef = useRef<{ expiresAt: number; text: string; sessionId: string } | null>(null);
  const reset = useCallback(() => { pendingRef.current = null; }, []);

  /** 把文本规范化 + 包裹后发给远端 PTY。 */
  const sendPaste = useCallback(
    async (text: string) => {
      if (closedRef.current) {
        toast("连接已断开，无法输入", "error");
        return;
      }
      if (termRef.current?.options.disableStdin) {
        toast("正在拖选，请松开鼠标后再粘贴", "info");
        return;
      }
      // 每次都读远端当前模式，不缓存：同一会话里 vi / less / cat 各会开关各的。
      const data = preparePaste(text, termRef.current?.modes.bracketedPasteMode === true);
      try {
        await sendTerminalUserInput(sessionId, data);
      } catch (e) {
        toast(`粘贴失败：${e}`, "error");
      }
    },
    [sessionId, closedRef, termRef],
  );

  const pasteText = useCallback(
    async (text: string, focus: () => void) => {
      const pending = pendingRef.current;
      pendingRef.current = null;
      // 两段式：上次被拦的粘贴还在窗口内 **且剪贴板内容没变** → 这次就是确认。
      // 必须比对内容：拦下之后用户又复制了别的东西，照旧内容执行是危险的（他以为在执行新的）。
      if (pending && pending.sessionId === sessionId && Date.now() <= pending.expiresAt && pending.text === text) {
        await sendPaste(text);
        focus();
        return;
      }
      const bracketed = termRef.current?.modes.bracketedPasteMode === true;
      if (shouldConfirmPaste(text, bracketed)) {
        pendingRef.current = { expiresAt: Date.now() + PASTE_CONFIRM_WINDOW_MS, text, sessionId };
        // 🔴 必须把焦点还给终端：从工具栏 / 右键菜单触发时焦点还在按钮上，而确认按键走的是
        // xterm 的 custom key handler（只在终端聚焦时触发）⇒ 不给焦点这 10 秒就是死路。
        focus();
        toast("内容含多行且远端未开启安全粘贴模式，10 秒内再按一次 Ctrl+V 确认执行", "info");
        return;
      }
      await sendPaste(text);
      focus();
    },
    [sessionId, sendPaste, termRef],
  );

  return { pasteText, reset };
}
