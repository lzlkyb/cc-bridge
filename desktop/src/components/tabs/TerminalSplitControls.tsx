import { Menu, MenuItem } from "../ui/Menu";
import { Icon } from "../ui/icon";
import { TerminalAppearanceMenu } from "./TerminalAppearanceMenu";
import type { SplitInfo } from "./useTerminalSplit";

export function TerminalSplitControls({ split, onDirection, onSwap, onEqualize, onCollapse, compact = false, workbench = false }: {
  onSwap: () => void;
  split: SplitInfo; onDirection: (dir: "h" | "v") => void; onEqualize: () => void; onCollapse: () => void; compact?: boolean; workbench?: boolean;
}) {
  return <div className="terminal-split-controls" aria-label="分屏布局">
    <Menu portal={workbench} width={workbench ? "w-48" : undefined} trigger={(open, toggle) => <button type="button" className={workbench ? "terminal-workbench-button terminal-workbench-split" : "terminal-layout-button"} aria-label={workbench ? "分屏布局" : "选择分屏方向"} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
      <Icon name="monitor" size={14}/><span className={workbench ? "terminal-workbench-compact-label" : undefined}>{workbench ? "分屏" : split.dir === "h" ? "左右" : "上下"}</span><Icon name="chevronDown" size={12}/>
    </button>}>
      {close => <>
        <MenuItem label="左右分屏" active={split.dir === "h"} onClick={() => { onDirection("h"); close(); }}/>
        <MenuItem label="上下分屏" active={split.dir === "v"} onClick={() => { onDirection("v"); close(); }}/>
        <MenuItem label="交换窗格位置" disabled={!!split.zoomedTabId} onClick={() => { onSwap(); close(); }}/>
        {(compact || workbench) && <><MenuItem label="均分所有窗格" disabled={!!split.zoomedTabId} onClick={() => { onEqualize(); close(); }}/><MenuItem label="收起分屏（保留会话）" onClick={() => { onCollapse(); close(); }}/></>}
      </>}
    </Menu>
    {!compact && !workbench && <><button type="button" className="terminal-layout-button" onClick={onEqualize} disabled={!!split.zoomedTabId} title="恢复 50 / 50 比例">均分</button>
    <button type="button" className="terminal-layout-button" onClick={onCollapse} title="所有窗格转为独立标签，连接与历史保留（Ctrl+Shift+D）">收起分屏</button>
    <TerminalAppearanceMenu/></>}
  </div>;
}
