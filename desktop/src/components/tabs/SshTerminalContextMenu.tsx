import { useEffect, useState, type RefObject } from "react";
import { SshTerminalMenu, type TerminalMenuPos } from "./SshTerminalMenu";
import type { CopyAction } from "./useSshTerminalSelect";

interface Props {
  /** 终端容器（右键监听的挂载点）。 */
  containerRef: RefObject<HTMLDivElement>;
  /** 点击时保存复制动作，菜单状态与实际复制的数据共用同一份选区。 */
  getCopyAction: () => CopyAction | undefined;
  /** 会话已断开时置灰「粘贴」。 */
  pasteDisabled: boolean;
  onPaste: () => void;
  onSelectAll: () => void;
}

/**
 * 终端右键菜单层：接管容器的 contextmenu、用自己的菜单替换浏览器默认菜单。
 *
 * WHY 单独一个组件（从 `SshTerminal.tsx` 抽出）：那个文件只有 1 行余量就顶到
 * 300 行棘轮线，而这块是自包含的（一个 state + 一个监听 + 一处渲染），
 * 抽出来零耦合——参照 `SshTerminalMoreMenu.tsx` 先例。
 *
 * 用视口坐标（`MouseEvent.clientX/clientY`）而不是容器内相对坐标：终端容器带
 * `overflow-hidden`，菜单挂在里面会被裁掉（详见 SshTerminalMenu 的头注）。
 */
export function SshTerminalContextMenu({
  containerRef,
  getCopyAction,
  pasteDisabled,
  onPaste,
  onSelectAll,
}: Props) {
  const [menu, setMenu] = useState<{ pos: TerminalMenuPos; copy?: CopyAction } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      setMenu({ pos: { x: e.clientX, y: e.clientY }, copy: getCopyAction() });
    };
    container.addEventListener("contextmenu", onContextMenu);
    return () => container.removeEventListener("contextmenu", onContextMenu);
  }, [containerRef, getCopyAction]);

  if (!menu) return null;
  return (
    <SshTerminalMenu
      pos={menu.pos}
      pasteDisabled={pasteDisabled}
      onCopy={menu.copy}
      copyHint={menu.copy?.fromApp ? "程序选区" : undefined}
      onPaste={onPaste}
      onSelectAll={onSelectAll}
      onClose={() => setMenu(null)}
    />
  );
}
