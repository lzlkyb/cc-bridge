import { useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Modal } from "../ui/Modal";
import type { SavedSshWorkspace, terminalTasks } from "../../lib/sshWorkbench";
import type { SshSessionRef } from "./TerminalConnectionItem";

export function SshTaskList({ tasks, onSelect, onClose }: {
  tasks: ReturnType<typeof terminalTasks>; onSelect: (session: SshSessionRef) => void; onClose: () => void;
}) {
  const [filter, setFilter] = useState("全部");
  const filtered = tasks.filter(task => filter === "全部" || task.status === filter);
  return <aside className="terminal-workbench-drawer border-l border-border bg-card" aria-label="终端任务"
    onKeyDown={event => { if (event.key === "Escape") onClose(); }}>
    <header className="flex items-center gap-2 border-b border-border px-3 py-2.5">
      <Icon name="activity" size={15} className="text-primary"/><h2 className="flex-1 text-sm font-medium">终端任务</h2>
      <button autoFocus type="button" className="terminal-workbench-button" aria-label="关闭终端任务" onClick={onClose}><Icon name="close" size={15}/></button>
    </header>
    <div className="p-3">
      <div className="mb-3 flex flex-wrap gap-1">{["全部", "等待确认", "运行中", "已结束"].map(status =>
        <button key={status} type="button" className="terminal-workbench-button" aria-pressed={status === filter} onClick={() => setFilter(status)}>{status}</button>)}</div>
      <div className="divide-y divide-border rounded-md border border-border">
        {filtered.map(({ session, agent, status }) =>
          <button key={session.sessionId} type="button" className="block w-full px-3 py-2.5 text-left text-xs hover:bg-muted" onClick={() => onSelect(session)}>
            <span className="flex items-start justify-between gap-3"><strong className="min-w-0 break-words">{agent.title || agent.app || session.label || session.conn.name || session.conn.host}</strong><span className={status === "等待确认" ? "shrink-0 text-warning-ink" : "shrink-0 text-muted-foreground"}>{status}</span></span>
            <span className="mt-1 block text-muted-foreground">{session.label || session.conn.name || session.conn.host}{agent.progress != null && ` · ${agent.progress}%`}</span>
            {agent.msg && <span className="block break-words text-muted-foreground">{agent.msg}</span>}
          </button>)}
        {!filtered.length && <p className="p-3 text-xs text-muted-foreground">{filter === "全部" ? "暂无终端上报任务状态" : `暂无${filter}的任务`}</p>}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">选择任务会定位到终端。权限确认在对应终端内完成。</p>
    </div>
  </aside>;
}

export function SshWorkspaceDialog({ saved, canSave, onClose, onSave, onRestore }: {
  saved: SavedSshWorkspace | null; canSave: boolean; onClose: () => void;
  onSave: (name: string) => void; onRestore: (split: boolean, files: boolean) => void;
}) {
  const [name, setName] = useState(saved?.name ?? "");
  const [restoreSplit, setRestoreSplit] = useState(true);
  const [restoreFiles, setRestoreFiles] = useState(true);
  // 里面有叫「工作区名称」的输入框：点遮罩关掉会把刚敲的名字丢掉，只留 Esc / 关闭两条路径。
  return <Modal open onClose={onClose} closeOnOverlay={false} ariaLabel="恢复工作区" className="terminal-workbench-dialog modal-surface rounded-xl">
    <header className="flex items-center gap-2 border-b border-border px-4 py-3 text-sm font-semibold"><Icon name="restore" size={16} className="text-primary"/>恢复工作区</header>
    <div className="space-y-3 px-4 py-3 text-xs">
      {saved ? <>
        <div className="font-semibold">{saved.name}</div>
        <p className="text-muted-foreground">主终端 · <code>{saved.main.directory ?? "默认目录"}</code></p>
        {saved.layout && <label className="flex items-center gap-2 rounded-md border border-border px-3 py-2"><input type="checkbox" checked={restoreSplit} onChange={e => setRestoreSplit(e.target.checked)}/>恢复分屏布局（共 {saved.layout.panes.length + 1} 个窗格）</label>}
        {saved.split && <label className="flex items-center gap-2 rounded-md border border-border px-3 py-2"><input type="checkbox" checked={restoreSplit} onChange={e => setRestoreSplit(e.target.checked)}/>恢复第二窗格 <code>{saved.split.pane.directory ?? "默认目录"}</code></label>}
        {saved.files && <label className="flex items-center gap-2 rounded-md border border-border px-3 py-2"><input type="checkbox" checked={restoreFiles} onChange={e => setRestoreFiles(e.target.checked)}/>打开文件面板 <code>{saved.files.directory}</code></label>}
      </> : <p className="text-muted-foreground">保存当前终端布局、工作目录和文件面板，之后可一键恢复。</p>}
      {canSave && <div className="flex items-end gap-2 border-t border-border pt-3">
        <label className="min-w-0 flex-1">工作区名称<input className="input mt-1 w-full" value={name} maxLength={60} onChange={e => setName(e.target.value)}/></label>
        <Button size="sm" variant="outline" disabled={!name.trim()} onClick={() => onSave(name.trim())}>{saved ? "更新为当前布局" : "保存当前工作区"}</Button>
      </div>}
    </div>
    <footer className="flex justify-end gap-2 border-t border-border px-4 py-3">
      <Button variant="outline" size="sm" onClick={onClose}>关闭</Button>
      {saved && <Button size="sm" onClick={() => onRestore(restoreSplit, restoreFiles)}>连接并恢复</Button>}
    </footer>
  </Modal>;
}

export function SshPersistentDialog({ connection, onClose, onOpen }: { connection: string; onClose: () => void; onOpen: (name: string) => void }) {
  const [name, setName] = useState("");
  return <Modal open onClose={onClose} closeOnOverlay={false} ariaLabel="打开可续接的 tmux 终端" className="terminal-workbench-dialog modal-surface rounded-xl">
    <form onSubmit={event => { event.preventDefault(); if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) onOpen(name); }}>
      <header className="border-b border-border px-4 py-3 text-sm font-semibold">打开可续接的 tmux 终端</header>
      <div className="space-y-2 px-4 py-3 text-xs">
        <p className="text-muted-foreground">{connection} · 远端需要安装 tmux。同名会话存在时会直接接入。</p>
        <label className="block">远端会话名<input className="input mt-1 w-full" value={name} maxLength={64} onChange={event => setName(event.target.value)} autoFocus/></label>
        <p className="text-muted-foreground">可用字母、数字、下划线和连字符。</p>
      </div>
      <footer className="flex justify-end gap-2 border-t border-border px-4 py-3"><Button variant="outline" size="sm" type="button" onClick={onClose}>取消</Button><Button size="sm" type="submit" disabled={!/^[a-zA-Z0-9_-]{1,64}$/.test(name)}>打开终端</Button></footer>
    </form>
  </Modal>;
}
