import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { mockIPC } from "@tauri-apps/api/mocks";
import type { Terminal } from "@xterm/xterm";
import { SshSessionHistoryPanel } from "../components/tabs/SshSessionHistoryPanel";
import { TerminalSidebar } from "../components/tabs/TerminalSidebar";
import { TerminalTabsBar } from "../components/tabs/TerminalTabsBar";
import { SshTerminalToolbar } from "../components/tabs/SshTerminalToolbar";
import { Icon } from "../components/ui/icon";
import { ToastProvider } from "../components/ui/toast";
import { emptySshConnection } from "../lib/sshConnectionForm";
import { applyTheme } from "../lib/theme";
import { setTerminalMode } from "../lib/terminalAppearance";
import { setCmdPanelOpen, useCmdPanelOpen } from "../lib/terminalPanelStore";
import { TerminalSample } from "./terminal-sample";
import "../index.css";
import "../appearance.css";
import "../terminal-workspace.css";
import "./terminal-history-preview.css";

const noop = () => {};
const query = new URLSearchParams(location.search);
applyTheme(query.get("theme") === "dark" ? "dark" : "light");
setTerminalMode("dark");
document.documentElement.dataset.uiStyle = query.get("style") ?? "glass";
const connections = ["公司开发服务器", "预发布环境", "办公跳板机"].map((name, i) => ({ ...emptySshConnection(), id: "preview-" + i, name, host: "192.0.2." + (10 + i), username: "developer" }));
const session = { sessionId: "demo-terminal", tabId: "demo-tab", conn: connections[0], closedReason: null };
const turns = [
  { id: "one", prompt: "帮我编译一下 NC 补丁，把修改的文件整理好。", reply: "已检查修改范围并完成编译。补丁包含本次修改的类文件，未包含本地环境配置。", at: "2026-12-04T09:42:00+08:00", images: 0 },
  { id: "two", prompt: "补丁包的位置和内容再确认一下，别漏了 SQL。", reply: "补丁位于 /workspace/output/patch.zip。包含更新后的类文件及 SQL 脚本，已核对文件清单。", at: "2026-12-04T09:45:00+08:00", images: 0 },
  { id: "three", prompt: "再检查一下清理逻辑，确认事务会回滚。", reply: "已检查事务边界；异常分支执行回滚。建议部署前在测试库确认影响行数。", at: "2026-12-04T09:48:00+08:00", images: 0 },
];
const row = { sessionId: "example", cwd: "/workspace/nc", title: "编译 NC 补丁", path: "/home/developer/.claude/projects/example/example.jsonl", fileMtimeMs: Date.now(), messageCount: 3 };
const ipc: { command: string; args: unknown }[] = [];
mockIPC((command, args) => {
  ipc.push({ command, args });
  if (command === "terminal_history_list") return query.has("empty") ? { rows: [], failed: 0, dirFound: false } : { rows: query.has("multiple") ? [row, { ...row, sessionId: "other", title: "另一份会话" }] : [row], failed: 0, dirFound: true };
  if (command === "terminal_history_read") { if (query.has("error")) throw new Error("示例：SFTP 读取失败"); return { ...row, turns, truncated: query.has("truncated") }; }
  if (command === "plugin:dialog|save") return "D:/示例导出/会话记录.md";
  if (command === "save_export_text") return "D:/示例导出/会话记录.md";
  return null;
});
Object.assign(window, { historyPreviewIpc: ipc });
setCmdPanelOpen(true);

function Preview() {
  const [collapsed, setCollapsed] = useState(false);
  const [dark, setDark] = useState(query.get("theme") === "dark");
  const [glass, setGlass] = useState(query.get("style") !== "classic");
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const open = useCmdPanelOpen();
  useEffect(() => {
    termRef.current?.write("\r\n\x1b[90mClaude Code · 示例对话（验收夹具，未连接 SSH）\x1b[0m\r\n\r\n" + turns.map(t => "❯ " + t.prompt + "\r\n\r\n" + t.reply).join("\r\n\r\n") + "\r\n");
  }, []);
  return <div className="history-production-preview">
    <div className="history-reviewbar"><strong>正式组件验收 · 示例数据</strong><span>100% 原生尺寸 · IPC 模拟</span><button onClick={() => { setGlass(!glass); document.documentElement.dataset.uiStyle = glass ? "classic" : "glass"; }}>{glass ? "柔光玻璃" : "经典"}</button><button onClick={() => { setDark(!dark); applyTheme(dark ? "light" : "dark"); }}>{dark ? "深色" : "浅色"}</button></div>
    <div className="app-shell">
      <aside className="app-side" data-mode="terminal" data-collapsed={collapsed || undefined}>
        <div className="app-side-head"><Icon name="terminal" size={28} />{!collapsed && <div className="app-side-brand"><span className="app-side-name">CC Bridge</span><span className="app-side-tagline">连接你的 AI 工作流</span></div>}</div>
        <nav className="app-side-nav">{(["plug", "terminal", "shield", "log"] as const).map((icon, i) => <button key={icon} className="app-side-item" data-active={i === 1 || undefined}><Icon name={icon} size={17} /><span className="app-side-label">{["连接", "终端", "安全", "日志"][i]}</span></button>)}</nav>
        <div className="app-terminal-connections"><TerminalSidebar embedded connections={connections} sessions={[session]} activeId={session.sessionId} isLoading={false} collapsed={collapsed} connectingId={null} confirmingDelete={null} onSetCollapsed={setCollapsed} onNew={noop} onConnect={noop} onDisconnect={noop} onNewTerminal={noop} onActivate={noop} onOpenFiles={noop} onEdit={noop} onDeleteRequest={noop} onConfirmDelete={noop} onCancelDelete={noop} /></div>
      </aside>
      <div className="app-main flex min-h-0 flex-col">
        <header className="app-topbar history-preview-topbar"><button title="折叠导航" onClick={() => setCollapsed(!collapsed)}><Icon name="chevronLeft" size={16} /></button><span>终端</span><span className="ml-auto text-xs text-muted-foreground">本地验收环境</span></header>
        <div className="terminal-workspace flex min-h-0 flex-1 flex-col overflow-hidden">
          <TerminalTabsBar sessions={[session]} metaBySession={{}} activeId={session.sessionId} onActivate={noop} onDisconnect={noop} onCloseTab={noop} onNewTerminal={noop} onToggleSplit={noop} splitActive={false} onToolbarReady={setToolbar} />
          {toolbar && createPortal(<SshTerminalToolbar conn={session.conn} compact focused closed={false} inputErr={null} selectMode={false} shiftActive={false} dragSelecting={false} fullscreen={false} imgBusy={false} onCopy={noop} onCopyScreen={noop} onPaste={noop} onPasteImage={noop} onRepaint={noop} onSearch={noop} onSearchAll={noop} onToggleSelectMode={noop} onClear={noop} onClearInput={noop} onToggleFullscreen={noop} onExport={noop} />, toolbar)}
          <div className="history-preview-canvas"><TerminalSample session={session} termRef={termRef} />{open && <SshSessionHistoryPanel termRef={termRef} connectionId={session.conn.id} cwd="/workspace/nc" name="公司 / Claude Code" closed={false} onClose={() => setCmdPanelOpen(false)} />}</div>
          <div className="history-preview-status">developer@192.0.2.10 · /workspace/nc <span>示例终端 · 未建立远端连接</span></div>
        </div>
      </div>
    </div>
  </div>;
}
createRoot(document.getElementById("root")!).render(<ToastProvider><Preview /></ToastProvider>);
