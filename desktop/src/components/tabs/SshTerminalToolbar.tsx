import { Icon } from "../ui/icon";
import { MenuItem } from "../ui/Menu";
import { terminalClipboardHint } from "../../lib/platform";
import { setCmdPanelOpen, useCmdPanelOpen } from "../../lib/terminalPanelStore";
import type { SshConnection } from "../../lib/types";
import { MoreMenu, ButtonIcon } from "./SshTerminalMoreMenu";
import { TerminalAppearanceMenu } from "./TerminalAppearanceMenu";
import { TerminalPaneActions } from "./TerminalPaneActions";
import { TerminalFullscreenTools } from "./TerminalFullscreenTools";

export interface SshTerminalToolbarProps {
  pane?: boolean;
  onDisconnect?: () => void;
  compact?: boolean;
  conn: SshConnection;
  /** 会话已断开（终端保留、仅可读） */
  closed: boolean;
  /** 终端是否聚焦（未聚焦时提示点击） */
  focused: boolean;
  /** 最近一次 ssh_input 失败原因，null = 正常 */
  inputErr: string | null;
  selectMode: boolean;
  shiftActive: boolean;
  dragSelecting: boolean;
  fullscreen: boolean;
  onCopy: () => void;
  onCopyRaw?: () => void;
  onCopyScreen: () => void;
  onPaste: () => void;
  /** 剪贴板图片上传远端（无图/断开时由 hook 侧 toast 说明）。 */
  onPasteImage: () => void;
  /** 图片上传进行中：按钮禁用防连按。 */
  imgBusy: boolean;
  /** 强制全量重绘（Claude Code 差分渲染残影的社区共识自救）。 */
  onRepaint: () => void;
  onSearch: () => void;
  onSearchAll?: () => void;
  onOpenPersistent?: () => void;
  onToggleSelectMode: () => void;
  onClear: () => void;
  /** 清空已输入未提交的文本（「清屏」清的是显示，两者别混）。 */
  onClearInput: () => void;
  onToggleFullscreen: () => void;
  /** 导出整个滚动历史为 .txt（「更多」菜单项）。 */
  onExport: () => void;
}

/**
 * SSH 终端标题栏：连接名 + 地址 + 状态徽标组 + 操作。
 *
 * 按钮分两层：常用的（复制选中 / 粘贴 / 全屏）直接露出，不常用的（复制整屏 / 选择模式 / 清屏）
 * 收进「更多」菜单并**带上文字**——纯图标并列时 `sliders` 代表「选择模式」基本猜不出来。
 * 清屏收进去也顺带降了误点风险（它会清掉滚动历史且无法撤销）。
 *
 * 另有一枚常驻「外观」按钮：终端页面内一步切换风格 / 明暗 / 字体，避免每次都进设置页。
 *
 * 注意这里**没有「断开」按钮**：断开入口在标签栏的 × 与左侧连接列表。
 */
export function SshTerminalToolbar({
  pane,
  onDisconnect,
  compact = false,
  conn,
  closed,
  focused,
  inputErr,
  selectMode,
  shiftActive,
  dragSelecting,
  fullscreen,
  onCopy,
  onCopyRaw,
  onCopyScreen,
  onPaste,
  onPasteImage,
  imgBusy,
  onRepaint,
  onSearch,
  onSearchAll,
  onOpenPersistent,
  onToggleSelectMode,
  onClear,
  onClearInput,
  onToggleFullscreen,
  onExport,
}: SshTerminalToolbarProps) {
  // 命令历史面板的开关在模块级 store 里：按钮在每个会话自己的工具栏上，面板本体挂在
  // 会话容器（SshTerminal）里——两端不同子树，靠 props 串会把 SshTerminal.tsx 撑破 300 行线。
  const cmdOpen = useCmdPanelOpen();
  if (fullscreen && compact) return <TerminalFullscreenTools {...{ pane, conn, closed, focused, inputErr, selectMode, shiftActive, dragSelecting, fullscreen, onCopy, onCopyRaw, onCopyScreen, onPaste, onPasteImage, imgBusy, onRepaint, onSearch, onToggleSelectMode, onClear, onClearInput, onToggleFullscreen, onExport, onDisconnect, cmdOpen }}/>;
  if (pane && !onSearchAll) return <TerminalPaneActions {...{ conn, closed, inputErr, selectMode, shiftActive, dragSelecting, onCopy, onCopyRaw, onCopyScreen, onPaste, onPasteImage, imgBusy, onRepaint, onSearch, onToggleSelectMode, onClear, onClearInput, onExport, fullscreen, onToggleFullscreen, onDisconnect, cmdOpen }}/>;
  return (
    <div className="terminal-session-toolbar flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-2" data-compact={compact || undefined} data-focused={focused || undefined} aria-label={`${conn.name || conn.host}终端操作${focused ? "" : "（未聚焦，点击终端可继续输入）"}`}>
      {!compact && <><Icon name="terminal" size={14} className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-sm font-medium" title={conn.name || conn.host}>
        {conn.name || conn.host}
      </span>
      <span
        className="hidden min-w-0 truncate text-xs text-muted-foreground sm:inline"
        title={`${conn.username}@${conn.host}:${conn.port}`}
      >
        {conn.username}@{conn.host}:{conn.port}
      </span>
      </>}
      {closed && !onSearchAll ? (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive-ink">
          <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
          已断开
        </span>
      ) : !compact && (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-green-500/15 px-2 py-0.5 text-xs font-medium text-green-600 dark:text-green-400">
          <span className="h-1.5 w-1.5 rounded-full bg-green-500" />
          已连接
        </span>
      )}
      {fullscreen && (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium text-primary">
          全屏 · F11 退出
        </span>
      )}
      {(selectMode || shiftActive || dragSelecting) && (
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-indigo-500/15 px-2 py-0.5 text-xs font-medium text-indigo-600 dark:text-indigo-400">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500" />
          {dragSelecting
            ? "拖选文字"
            : shiftActive && !selectMode
              ? "按住 Shift · 拖选文字"
              : "选择模式 · 可用 Shift+方向键"}
        </span>
      )}
      {inputErr ? (
        <span
          title={inputErr}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-red-500/15 px-2 py-0.5 text-xs font-medium text-red-600 dark:text-red-400"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />
          输入失败
        </span>
      ) : null}
      {/* 这里曾有一个「点击终端以输入」的琥珀胶囊，条件写的是 `!compact && !focused`，
          而唯一的调用点恒传 compact ⇒ 永远是死代码：用户点完工具栏键盘哑火时，
          屏幕上其实一个提示都没有。
          现在真正的修法是「动作点完自动把焦点还给终端」（hooks/useTerminalFocusReturn），
          拿不到焦点的情形只剩「用户主动点了别处」，那时再喊一句是噪音而不是帮助。
          焦点状态仍保留：进 aria-label，屏幕阅读器用户能听到。 */}
      <div className={onSearchAll ? "flex shrink-0 items-center" : "ml-auto flex shrink-0 items-center gap-1 border-l border-border pl-2"}>
        {!onSearchAll && <>
        <ButtonIcon title={`复制选中（${terminalClipboardHint("copy")}）`} onClick={onCopy}>
          <Icon name="copy" size={14} />
        </ButtonIcon>
        <ButtonIcon
          title={closed ? "连接已断开，无法粘贴" : `粘贴（${terminalClipboardHint("paste")} / 右键）`}
          disabled={closed}
          onClick={onPaste}
        >
          <Icon name="clipboard" size={14} />
        </ButtonIcon>
        <ButtonIcon
          title={closed ? "连接已断开，无法发送图片" : "把剪贴板里的图片传到远端（Ctrl+Shift+V 优先粘文本）"}
          disabled={closed || imgBusy}
          onClick={onPasteImage}
        >
          <Icon name="image" size={14} />
        </ButtonIcon>
        <ButtonIcon title="搜索（Ctrl+Shift+F）" onClick={onSearch}>
          <Icon name="search" size={14} />
        </ButtonIcon>
        {/* 会话记录包含只读对话转录与普通 Shell 命令。 */}
        <ButtonIcon
          title="会话记录（Ctrl+Shift+H）"
          highlight={cmdOpen}
          onClick={() => setCmdPanelOpen(!cmdOpen)}
        >
          <Icon name="history" size={14} />
        </ButtonIcon>
        <ButtonIcon
          title={fullscreen ? "退出全屏（F11）" : "全屏（F11）"}
          highlight={fullscreen}
          onClick={onToggleFullscreen}
        >
          <Icon name={fullscreen ? "collapse" : "expand"} size={14} />
        </ButtonIcon>
        <TerminalAppearanceMenu /></>}
        {onSearchAll && <button type="button" className="terminal-history-entry" aria-pressed={cmdOpen} title="会话记录（Ctrl+Shift+H）" onClick={() => setCmdPanelOpen(!cmdOpen)}><Icon name="history" size={14} /><span>记录</span></button>}
        <MoreMenu
          onCopyRaw={onCopyRaw}
          appearance={!!onSearchAll}
          portal={!!onSearchAll}
          findActions={onSearchAll && { current: onSearch, all: onSearchAll }}
          extraItems={onSearchAll && (close => <>
            <MenuItem label="复制选中" icon="copy" hint="Ctrl+Shift+C" onClick={() => { close(); onCopy(); }}/>
            <MenuItem label="粘贴" icon="clipboard" hint="Ctrl+V" disabled={closed} onClick={() => { close(); onPaste(); }}/>
            <MenuItem label="粘贴剪贴板图片" icon="image" disabled={closed || imgBusy} onClick={() => { close(); onPasteImage(); }}/>
            <div className="my-1 border-t border-border" role="separator"/>
            <MenuItem label="会话记录" icon="history" active={cmdOpen} onClick={() => { close(); setCmdPanelOpen(!cmdOpen); }}/>
            <MenuItem label="全屏" icon="expand" hint="F11" onClick={() => { close(); onToggleFullscreen(); }}/>
            {onOpenPersistent && <MenuItem label="打开可续接的 tmux 终端…" icon="terminal" onClick={() => { close(); onOpenPersistent(); }}/>}
          </>)}
          footerItems={pane && onDisconnect ? close => <MenuItem label="断开此会话（保留历史）" icon="power" disabled={closed} onClick={() => { close(); onDisconnect(); }}/> : undefined}
          selectMode={selectMode}
          onCopyScreen={onCopyScreen}
          onToggleSelectMode={onToggleSelectMode}
          onClear={onClear}
          onClearInput={onClearInput}
          onRepaint={onRepaint}
          onExport={onExport}
        />
      </div>
    </div>
  );
}

/** 「更多」下拉与 ButtonIcon 已迁至 SshTerminalMoreMenu.tsx（含快捷键面板）；「外观」菜单在 TerminalAppearanceMenu.tsx。 */
