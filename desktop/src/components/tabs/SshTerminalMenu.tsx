import { useEffect, useRef, type ReactNode } from "react";
import { terminalClipboardHint } from "../../lib/platform";

/** 菜单锚点（视口坐标，即 MouseEvent 的 clientX/clientY）。 */
export interface TerminalMenuPos {
  x: number;
  y: number;
}

interface Props {
  pos: TerminalMenuPos;
  /** 会话已断开时置灰「粘贴」。 */
  pasteDisabled: boolean;
  onCopy?: () => void;
  /** 复制项的提示；不传则显示快捷键。复制的是程序（Claude Code）自己的选区时传「程序选区」。 */
  copyHint?: string;
  onPaste: () => void;
  onSelectAll: () => void;
  onClose: () => void;
}

interface ItemProps {
  label: string;
  hint?: string;
  disabled?: boolean;
  /** 主操作视觉引导：有选区时的「复制」行用主色填充，右键直通复制。 */
  primary?: boolean;
  onClick: () => void;
}

const MENU_W = 176;
const MENU_H = 124;

/**
 * 终端页右键菜单的外壳：定位、贴边内收与关闭。画布菜单和标签重命名菜单共用。
 *
 * 🔴 用 `position: fixed` + 视口坐标定位，而不是在终端容器内绝对定位：
 * 终端画布容器带 `overflow-hidden`，菜单挂在里面会被直接裁掉。
 *
 * 关闭时机：点菜单以外、Esc、窗口缩放。两个监听都走**捕获阶段**——
 * 终端自己在 document 上挂了 pointer/key 处理，冒泡阶段会被它们先吞掉。
 */
export function ContextMenuShell({ pos, height, onClose, children }: {
  pos: TerminalMenuPos; height: number; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  // 贴边内收：靠近右 / 下边缘时向内移，避免菜单被视口截断。
  const left = Math.max(4, Math.min(pos.x, window.innerWidth - MENU_W - 4));
  const top = Math.max(4, Math.min(pos.y, window.innerHeight - height - 4));

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left, top, width: MENU_W }}
      className="fixed z-50 rounded-lg border border-border bg-card p-1 shadow-lg"
    >
      {children}
    </div>
  );
}

/** 终端右键菜单：复制 / 粘贴 / 全选。 */
export function SshTerminalMenu({
  pos,
  pasteDisabled,
  onCopy,
  copyHint,
  onPaste,
  onSelectAll,
  onClose,
}: Props) {
  const run = (fn: () => void) => () => {
    fn();
    onClose();
  };

  return (
    <ContextMenuShell pos={pos} height={MENU_H} onClose={onClose}>
      {/* 快捷键提示必须与 useSshTerminalSession 里真正拦下的组合键一致。
          曾经这里写的是 Ctrl+Shift+C / Ctrl+A 但一个都没实现，而 xterm 会把它们发成
          \x03（SIGINT，中断命令）与 \x01（跳行首 / tmux 前缀）——相当于教用户按一个会打断自己任务的键。
          mac 上文案换成 ⌘：功能本来就支持（见 terminalKeymap.ts 的 `ctrlKey || metaKey`），
          但写着 Ctrl+V 会让人真去按 Control+V —— 那个在 shell 里是 quoted-insert。 */}
      <ContextMenuItem label="复制" hint={onCopy ? (copyHint ?? terminalClipboardHint("copy")) : "无选中"} disabled={!onCopy} primary={!!onCopy} onClick={onCopy ? run(onCopy) : () => {}} />
      <ContextMenuItem label="粘贴" hint={pasteDisabled ? "已断开" : terminalClipboardHint("paste")} disabled={pasteDisabled} onClick={run(onPaste)} />
      <ContextMenuItem label="全选" hint={terminalClipboardHint("selectAll")} onClick={run(onSelectAll)} />
    </ContextMenuShell>
  );
}

export function ContextMenuItem({ label, hint, disabled, primary, onClick }: ItemProps) {
  // 主色行：hint 也要换成主色系（primary-foreground 的 70% 透明度），否则在实底上对比度不足。
  const primaryCls = primary
    ? "bg-primary text-primary-foreground hover:bg-primary/90"
    : "text-foreground hover:bg-muted";
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-4 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent ${primaryCls}`}
    >
      <span>{label}</span>
      <span className={`font-mono text-xs ${primary ? "text-primary-foreground/70" : "text-muted-foreground"}`}>
        {hint}
      </span>
    </button>
  );
}
