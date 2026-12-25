import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { getTerminal } from "../../lib/terminalRegistry";
import { isImeComposing } from "../../lib/utils";
import { ContextMenuItem, ContextMenuShell, type TerminalMenuPos } from "./SshTerminalMenu";
import type { SshSessionRef } from "./TerminalConnectionItem";

interface Props {
  initial: string;
  onCommit: (label: string) => void;
  onCancel: () => void;
  /** Enter / Esc 结束编辑后调用，用来把焦点还给终端；点别处结束时不调用。 */
  onKeyboardDone: () => void;
}

/**
 * 标签重命名的行内输入框。
 *
 * WHY 需要：标签名此前只能来自连接名，而**改连接名不影响已开着的标签**——
 * 同一台机器开三个终端（一个 `tail -f`、一个编译、一个调试）时三个标签同名，
 * 分屏与 Ctrl+Tab 切换全靠猜。
 *
 * 语义：Enter 或点别处保存，Esc 取消，清空 = 恢复默认名（跟着任务、目录变）。
 * 2026-11-26 曾定为「失焦不保存」，2026-12-23 用户改定为保存：打好名字直接点回终端是
 * 最自然的动作，丢掉它比存下半截名字更烦人。没改动时不算改名，误双击不会把默认名固定下来。
 * 不用 window.prompt：那是阻塞式系统弹窗，与 Tauri 风格割裂，也没法 Esc 取消。
 */
function TabRenameInput({ initial, onCommit, onCancel, onKeyboardDone }: Props) {
  // 只认打开那一刻的名字：程序标题会在编辑期间变，不能让「没改动」的判断跟着变。
  const [start] = useState(initial);
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  // 按 Esc 后输入框被移除时可能再来一次失焦，不能让它把取消变成保存。
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const next = value.trim();
    if (save && next !== start) onCommit(next);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      value={value}
      aria-label="重命名标签"
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isImeComposing(e.nativeEvent) || (e.key !== "Enter" && e.key !== "Escape")) return;
        e.preventDefault();
        finish(e.key === "Enter");
        onKeyboardDone();
      }}
      // 切到别的窗口也会失焦，但活动元素仍是它：回来接着改，不提前保存。
      onBlur={() => document.activeElement !== ref.current && finish(true)}
      title="Enter 或点别处保存；Esc 取消；清空恢复默认名"
      className="h-5 w-28 min-w-0 rounded border border-primary bg-background px-1 text-xs text-foreground outline-none"
    />
  );
}

/**
 * 标签栏与分屏窗格标题共用的重命名：行内输入框 + 右键菜单。
 *
 * @param focusTarget 用键盘结束改名后接回输入焦点的会话。
 */
export function useTabRename(
  onRename: ((tabId: string, label: string) => void) | null | undefined,
  focusTarget: SshSessionRef | null | undefined,
) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ pos: TerminalMenuPos; session: SshSessionRef } | null>(null);
  const refocus = () => {
    if (focusTarget && !focusTarget.closedReason) requestAnimationFrame(() => getTerminal(focusTarget.sessionId)?.focus());
  };

  return {
    start: (session: SshSessionRef) => { if (onRename) setRenamingId(session.tabId); },
    openMenu: (e: MouseEvent, session: SshSessionRef) => {
      // 正在改名时留给输入框自己的右键菜单（粘贴等）。
      if (!onRename || renamingId === session.tabId) return;
      e.preventDefault();
      setMenu({ pos: { x: e.clientX, y: e.clientY }, session });
    },
    /** 正在改这个标签的名字时返回输入框，否则为 null。`shown` = 标签此刻显示的名字。 */
    input: (session: SshSessionRef, shown: string) => renamingId === session.tabId ? (
      <TabRenameInput
        initial={shown}
        onCommit={(label) => { setRenamingId(null); onRename?.(session.tabId, label); }}
        onCancel={() => setRenamingId(null)}
        onKeyboardDone={refocus}
      />
    ) : null,
    // 挂到 body：柔光主题的标签栏带 backdrop-filter，fixed 在里面会按标签栏定位并被裁掉。
    menu: menu && createPortal(
      <ContextMenuShell pos={menu.pos} height={menu.session.label ? 74 : 42} onClose={() => setMenu(null)}>
        <ContextMenuItem label="重命名" onClick={() => { setMenu(null); setRenamingId(menu.session.tabId); }} />
        {menu.session.label && (
          <ContextMenuItem label="恢复默认名" onClick={() => { setMenu(null); onRename?.(menu.session.tabId, ""); refocus(); }} />
        )}
      </ContextMenuShell>,
      document.body,
    ),
  };
}
