import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Icon } from "../ui/icon";
import { getTerminal } from "../../lib/terminalRegistry";
import type { TerminalTabView } from "../../lib/terminalTabView";
import type { SshSessionRef } from "./TerminalConnectionItem";
import { useTabRename } from "./TerminalTabRename";

/**
 * Keep the header host and terminal siblings stable as a session moves in and out of a split.
 *
 * 关闭任一窗格只拆分标签，输入焦点留给另一格。
 */
export function TerminalPaneFrame({ session, label, view = { server: null, main: label, seq: null }, splitPane, focused, zoomed, style, onFocus, onZoom, onClosePane, onRename, children }: {
  /** label = view 拼成的一整句，给朗读文字和悬停提示用。 */
  session: SshSessionRef; label: string; view?: TerminalTabView; splitPane: boolean; focused: boolean; zoomed: boolean;
  style: CSSProperties; onFocus: () => void; onZoom: () => void; onClosePane?: () => void;
  onRename?: (tabId: string, label: string) => void;
  children: (toolbarHost: HTMLDivElement | null) => ReactNode;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const rename = useTabRename(onRename, session);
  const renameInput = rename.input(session, view.main);
  const zoom = () => {
    onZoom();
    // 控制按钮在终端画布外；布局更新后把输入还给选中的会话，不能让新露出的另一格抢走。
    requestAnimationFrame(() => {
      if (!session.closedReason && frameRef.current?.dataset.focused) getTerminal(session.sessionId)?.focus();
    });
  };
  return <div ref={frameRef} className="terminal-pane-frame" style={style} onPointerDown={onFocus} onFocusCapture={onFocus}
    data-upload-session={!session.closedReason && style.display !== "none" ? session.sessionId : undefined}
    data-pane={splitPane || undefined} data-focused={focused || undefined} aria-label={splitPane ? label : undefined}>
    <div className="terminal-pane-head" hidden={!splitPane}>
      {/* 改名时换掉整个拖动手柄：留在里面的话，在输入框里拖选文字会变成拖窗格。 */}
      {renameInput ? <div className="terminal-pane-handle">{renameInput}</div> :
      <div className="terminal-pane-handle" data-pane-source="pane" data-pane-id={session.tabId} onDoubleClick={zoom} onContextMenu={e => rename.openMenu(e, session)}
        title={`${label} · ${session.conn.username}@${session.conn.host}:${session.conn.port} · 拖动换位，拖回标签栏拆出，双击放大或还原${onRename ? "，右键重命名" : ""}`}>
        <Icon name="gripVertical" size={15} className="shrink-0 text-muted-foreground"/>
        <span className={`terminal-pane-dot ${session.closedReason ? "bg-destructive" : "bg-green-500"}`} aria-label={session.closedReason ? "已断开" : "已连接"}/>
        <span className="terminal-pane-name">{view.server && <small className="terminal-pane-server">{view.server}</small>}{view.main}{view.seq && ` #${view.seq}`}</span>
      </div>}
      {rename.menu}
      <div className="terminal-pane-tools" ref={setHost}/>
      <button type="button" className="terminal-pane-zoom" onClick={zoom} aria-pressed={zoomed}
        aria-label={`${zoomed ? "还原分屏" : "放大窗格"} ${label}`} title={zoomed ? "还原分屏布局" : "临时放大此窗格"}>
        <Icon name={zoomed ? "collapse" : "expand"} size={14}/>
      </button>
      {onClosePane && (
        <button type="button" className="terminal-pane-close" onClick={onClosePane}
          aria-label={`关闭分屏窗格 ${label}`} title="关闭这个分屏窗格（会话保留在标签栏）">
          <Icon name="close" size={14}/>
        </button>
      )}
    </div>
    {children(host)}
  </div>;
}
