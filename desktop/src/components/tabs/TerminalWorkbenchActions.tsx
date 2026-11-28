import { Icon } from "../ui/icon";
import { Menu, MenuItem } from "../ui/Menu";
import type { ReactNode } from "react";

export function TerminalWorkbenchActions({ onNew, onSplit, splitControls, onWorkspace, onTasks, waiting }: {
  onNew: (() => void) | null;
  onSplit: (() => void) | null;
  splitControls?: ReactNode;
  onWorkspace: () => void;
  onTasks: () => void;
  waiting: number;
}) {
  const badge = waiting > 0 ? <span className="terminal-workbench-task-count" title={`${waiting} 个任务待确认`}>{waiting}</span> : undefined;
  return <div className="terminal-workbench-actions" aria-label="终端工作台操作">
    <button type="button" className="terminal-workbench-button" aria-label="新终端" disabled={!onNew}
      title={onNew ? "为当前连接另开终端" : "切换到已连接的终端后可另开终端"} onClick={onNew ?? undefined}>
      <Icon name="plus" size={16}/><span className="terminal-workbench-compact-label">新终端</span>
    </button>
    {splitControls ?? <button type="button" className="terminal-workbench-button" aria-label="分屏" disabled={!onSplit}
      title="分屏（Ctrl+Shift+D）" onClick={onSplit ?? undefined}>
      <Icon name="monitor" size={15}/><span className="terminal-workbench-compact-label">分屏</span>
    </button>}
    <Menu portal width="w-48" trigger={(open, toggle) => (
      <button type="button" className="terminal-workbench-button terminal-workbench-label" aria-haspopup="menu" aria-expanded={open}
        aria-label={waiting ? `工作区，${waiting} 个任务待确认` : "工作区"} onClick={toggle}>
        <Icon name="folder" size={15}/><span>工作区</span>{badge}<Icon name="chevronDown" size={12}/>
      </button>
    )}>
      {close => <>
        <MenuItem label="恢复工作区" icon="restore" onClick={() => { close(); onWorkspace(); }}/>
        <MenuItem label="终端任务" icon="activity" trailing={badge} onClick={() => { close(); onTasks(); }}/>
      </>}
    </Menu>
  </div>;
}
