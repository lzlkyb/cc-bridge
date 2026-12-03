import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../ui/icon";
import { Menu, MenuItem } from "../ui/Menu";
import { Modal } from "../ui/Modal";
import { terminalClipboardHint } from "../../lib/platform";
import { TerminalAppearanceOptions } from "./TerminalAppearanceMenu";

/**
 * 工具条「更多」下拉 + 终端快捷键面板（critique P2-2）。
 *
 * 从 SshTerminalToolbar 抽出：工具栏本体贴 300 行棘轮线，而快捷键面板需要
 * 一块自包含的新 UI——连同 ButtonIcon 一起迁到这里，工具栏反向引用本文件。
 *
 * 快捷键面板的动机（critique P2-2）：全部救急键此前只存在于各按钮的 hover
 * title 里，而最需要它们的键盘用户恰恰看不到 title。这里是唯一汇总处。
 * 清单必须与真实键位同步：改动键位时同步维护（来源：SshTerminal.tsx 键盘
 * 处理 / lib/terminalScroll.ts / useTerminalTypography / TerminalTab）。
 */
const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: "Ctrl+Shift+F", desc: "查找终端内容（Enter / Shift+Enter 切下/上一个）" },
  { keys: "Ctrl+Shift+G", desc: "搜索所有标签的终端内容（跨会话滚动历史）" },
  { keys: "Ctrl+Tab / Ctrl+Shift+Tab", desc: "切到下一个 / 上一个标签" },
  { keys: "Ctrl+Shift+↑ / ↓", desc: "跳到上一条 / 下一条命令的提示符行" },
  { keys: "Shift+Enter", desc: "输入框内换行（LF，Claude Code 多行输入）" },
  { keys: "Alt+Enter", desc: "换行并转义（ESC+CR）" },
  { keys: terminalClipboardHint("copy"), desc: "复制选中" },
  { keys: terminalClipboardHint("selectAll"), desc: "全选" },
  { keys: "Ctrl+Shift+U", desc: "清空已输入的文本（多行粘贴也能一次清掉）" },
  { keys: `${terminalClipboardHint("paste")} / Ctrl+Shift+V`, desc: "粘贴文本（无文本时 Ctrl+Shift+V 上传剪贴板图片）" },
  { keys: "Shift+滚轮", desc: "在普通终端翻本地历史" },
  { keys: "Shift+方向键", desc: "在选择模式中扩展选区" },
  { keys: "Ctrl+滚轮 / Ctrl+= / Ctrl+- / Ctrl+0", desc: "缩放字号（9–24px，全局生效；Ctrl+0 归位）" },
  { keys: "Ctrl+Shift+B", desc: "折叠 / 展开会话侧栏" },
  { keys: "F11", desc: "终端全屏 / 退出全屏" },
  { keys: "Ctrl+K", desc: "全局命令面板（应用级）" },
];

export function MoreMenu({
  selectMode,
  onCopyRaw,
  onCopyScreen,
  onToggleSelectMode,
  onClear,
  onClearInput,
  onRepaint,
  onExport,
  extraItems,
  portal = false,
  appearance = false,
  findActions,
  footerItems,
}: {
  selectMode: boolean;
  onCopyRaw?: () => void;
  onCopyScreen: () => void;
  onToggleSelectMode: () => void;
  onClear: () => void;
  /** 清空已输入但还没提交的文本（区别于「清屏」：那个是清显示）。 */
  onClearInput: () => void;
  onRepaint: () => void;
  /** 导出整个滚动历史为 .txt（断开态也能用——读的是本地缓冲区）。 */
  onExport: () => void;
  extraItems?: (close: () => void) => React.ReactNode;
  portal?: boolean;
  appearance?: boolean;
  findActions?: { current: () => void; all: () => void };
  footerItems?: (close: () => void) => React.ReactNode;
}) {
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [page, setPage] = useState<"main" | "appearance" | "find">("main");
  const pageRef = useRef<HTMLDivElement>(null);
  // Changing menu pages removes the focused item; keep keyboard navigation inside the menu.
  useLayoutEffect(() => { pageRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true }); }, [page]);
  return (
    <>
      <Menu
        portal={portal}
        width={page === "appearance" ? "w-[300px]" : portal ? "w-72" : undefined}
        trigger={(open, toggle) => (
          <ButtonIcon title="更多" expanded={open} highlight={open} onClick={() => { setPage("main"); toggle(); }}>
            <Icon name="more" size={14} />
          </ButtonIcon>
        )}
      >
        {(close) => <div ref={pageRef}>{page === "find" && findActions ? <>
          <MenuItem label="返回终端操作" icon="chevronLeft" onClick={() => setPage("main")}/>
          <div className="my-1 border-t border-border" role="separator"/>
          <MenuItem label="当前窗格" icon="search" hint="Ctrl+Shift+F" onClick={() => { close(); findActions.current(); }}/>
          <MenuItem label="所有标签" icon="search" hint="Ctrl+Shift+G" onClick={() => { close(); findActions.all(); }}/>
        </> : page === "appearance" ? <>
          <MenuItem label="返回终端操作" icon="chevronLeft" onClick={() => setPage("main")}/>
          <TerminalAppearanceOptions close={close}/>
        </> : (
          <>
            {findActions && <><MenuItem label="查找…" icon="search" trailing={<Icon name="chevronRight" size={12}/>} onClick={() => setPage("find")}/><div className="my-1 border-t border-border" role="separator"/></>}
            {extraItems?.(close)}
            {appearance && <MenuItem label="终端外观…" icon="palette" onClick={() => setPage("appearance")}/>}
            {onCopyRaw && <MenuItem label="原样复制" icon="copy" onClick={() => { onCopyRaw(); close(); }}/>}
            <MenuItem label="复制整屏" icon="monitor" onClick={() => { onCopyScreen(); close(); }} />
            <MenuItem
              label={selectMode ? "退出选择模式" : "选择模式"}
              hint={selectMode ? "恢复鼠标报告" : "拖选复制"}
              icon="sliders"
              active={selectMode}
              onClick={() => { onToggleSelectMode(); close(); }}
            />
            <MenuItem
              label="清空输入"
              hint="Ctrl+Shift+U"
              icon="trash"
              onClick={() => { onClearInput(); close(); }}
            />
            <MenuItem label="清屏" icon="refresh" onClick={() => { onClear(); close(); }} />
            <MenuItem
              label="强制重绘"
              hint="画面残影/花屏时用"
              icon="paintbrush"
              onClick={() => { onRepaint(); close(); }}
            />
            <MenuItem
              label="导出终端内容…"
              hint="滚动历史 → .txt"
              icon="download"
              onClick={() => { onExport(); close(); }}
            />
            <MenuItem
              label="快捷键"
              hint="全部键位一览"
              icon="info"
              onClick={() => { setShortcutsOpen(true); close(); }}
            />
            {footerItems?.(close)}
          </>
        )}</div>}
      </Menu>
      {shortcutsOpen && <TerminalShortcutsModal onClose={() => setShortcutsOpen(false)} />}
    </>
  );
}

/** 快捷键一览面板：终端页全部键位的唯一汇总处（此前散落在 8 个 hover title 里）。 */
function TerminalShortcutsModal({ onClose }: { onClose: () => void }) {
  return (
    <Modal open onClose={onClose} zIndex={60} className="mx-4 w-full max-w-md rounded-xl modal-surface p-5">
      <h4 className="mb-3 flex items-center gap-2 text-base font-semibold">
        <Icon name="info" size={16} className="text-primary" />
        终端快捷键
      </h4>
      <div className="max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
        {SHORTCUTS.map((s) => (
          <div key={s.keys} className="flex items-center gap-3 text-xs">
            <kbd className="shrink-0 whitespace-nowrap rounded border border-b-2 bg-background px-1.5 py-px font-mono text-xs text-foreground">
              {s.keys}
            </kbd>
            <span className="min-w-0 flex-1 leading-relaxed text-muted-foreground">{s.desc}</span>
          </div>
        ))}
      </div>
      <p className="mt-3 border-t border-border pt-2.5 text-xs leading-relaxed text-muted-foreground">
        Ctrl+K、Ctrl+Shift+G、Ctrl+Shift+B、F11 与 Ctrl+Tab 不要求终端聚焦，其余快捷键
        在终端聚焦时生效。全屏应用的历史由远端程序管理。
      </p>
    </Modal>
  );
}

export function ButtonIcon({
  title,
  onClick,
  highlight,
  disabled,
  expanded,
  children,
}: {
  title: string;
  onClick: () => void;
  highlight?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      className={`terminal-icon-button flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${
        highlight ? "bg-primary/15 text-primary hover:bg-primary/20" : ""
      }`}
    >
      {children}
    </button>
  );
}
