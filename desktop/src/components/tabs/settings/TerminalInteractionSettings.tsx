import { useState } from "react";
import type { StaticStatus } from "../../../lib/types";
import { ToggleRow } from "../../ui/ToggleRow";
import { SettingsRow } from "../../ui/SettingsRow";
import { SettingsChoice } from "../../ui/SettingsChoice";
import { InlineNotice } from "../../ui/notice";
import { TUI_SCROLL_SPEEDS, loadTuiScrollSpeed, saveTuiScrollSpeed, type TuiScrollSpeed } from "../../../lib/terminalScrollSpeed";
import { useSettingSave } from "./useSettingSave";
import { useTerminalSettingFeedback } from "./useTerminalSettingFeedback";

const noop = () => {};

export function TerminalInteractionSettings({ status, onSaved = noop }: { status?: StaticStatus; onSaved?: () => void }) {
  const [speed, setSpeed] = useState(loadTuiScrollSpeed);
  const saveState = useSettingSave(onSaved);
  const feedback = useTerminalSettingFeedback();
  return <section className="terminal-settings-section" aria-labelledby="terminal-interaction-title">
    <h2 id="terminal-interaction-title">选择与滚动</h2>
    <ToggleRow id="toggle-ssh-drag-select" label="TUI 拖拽即选" sub="远端程序接管鼠标后，仍可直接拖选文字"
      info="关闭后仍可使用 Shift 拖选或工具栏的选择模式。远端未开启鼠标追踪时，原生拖选本来就可用。Claude Code 自带选择（拖到边缘会滚、可跨多屏、松手自动复制），认出是它时普通拖拽总是交给它。"
      checked={status?.sshDragSelectEnabled ?? true} disabled={!status}
      pending={saveState.isPending("ssh-drag-select")} saved={saveState.isSaved("ssh-drag-select")} error={saveState.errorFor("ssh-drag-select")}
      onChange={value => { void saveState.save({ sshDragSelectEnabled: value }, "ssh-drag-select"); }} />
    <ToggleRow id="toggle-ssh-copy-on-select" label="选中即复制" sub="拖选后松手自动复制；关闭后使用菜单或快捷键"
      info="双击选词、三击选行也会触发自动复制。关闭后使用右键菜单、工具栏或 Ctrl+Shift+C 复制。Claude Code 等程序自己选中、松手自动复制时也听这一项；在程序里用键盘主动复制不受影响。"
      checked={status?.sshCopyOnSelectEnabled ?? true} disabled={!status}
      pending={saveState.isPending("ssh-copy-on-select")} saved={saveState.isSaved("ssh-copy-on-select")} error={saveState.errorFor("ssh-copy-on-select")}
      onChange={value => { void saveState.save({ sshCopyOnSelectEnabled: value }, "ssh-copy-on-select"); }} />
    <SettingsRow id="terminal-scroll-speed" label="TUI 滚动速度" sub="全屏程序里每格滚轮滚动的行数（也决定滚动条拖动步长）" last
      info="远端应用决定每一步实际移动多少。改动即时生效。"
      saved={feedback.isSaved("speed")} error={feedback.errorFor("speed")}
      control={<SettingsChoice label="TUI 滚动速度" value={String(speed)} options={TUI_SCROLL_SPEEDS.map(v => ({ value: String(v), label: `${v} 步` }))}
        onChange={value => { const next = Number(value) as TuiScrollSpeed; setSpeed(next); feedback.apply("speed", () => saveTuiScrollSpeed(next)); }} />} />
    <InlineNotice variant="info" className="mt-3">全屏程序管理自己的历史。沿用拖选、右键复制与选中即复制设置，按住 Shift 可临时选字。</InlineNotice>
  </section>;
}
