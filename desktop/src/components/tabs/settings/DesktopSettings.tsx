import { useEffect, useState } from "react";
import { invoke } from "../../../lib/tauri";
import type { StaticStatus } from "../../../lib/types";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { SettingsChoice } from "../../ui/SettingsChoice";
import { SettingsRow } from "../../ui/SettingsRow";
import { useToast } from "../../ui/toast";
import { AgentSection, NameList } from "./AgentSection";
import { useSettingSave } from "./useSettingSave";

const MODES = {
  off: { label: "关闭", sub: "AI 看不到你电脑上的应用" },
  view: { label: "只看", sub: "能截图、读界面，不能点和输入" },
  control: { label: "可以操作", sub: "能点击、输入，你动一下鼠标就停" },
};

/**
 * 电脑操作：一个「关闭 / 只看 / 可以操作」选择 + 一份「禁止的应用」名单，不弹窗。
 * 只在 Windows 上显示。设计见 docs/桌面操作能力规划-2026-12-21.md 第二、三期。
 */
export function DesktopSettings({ status, onSaved }: { status?: StaticStatus; onSaved: () => void }) {
  const setting = useSettingSave(onSaved);
  const { savedKey, save, isPending, errorFor } = setting;
  const { toast } = useToast();
  const on = status?.desktopEnabled ?? false;
  const mode = !on ? "off" : status?.desktopControl ? "control" : "view";
  const [running, setRunning] = useState<string[]>([]);
  const [javaBridge, setJavaBridge] = useState<boolean>();

  useEffect(() => {
    if (!on) return;
    invoke<string[]>("desktop_running_apps").then(setRunning, () => setRunning([]));
    invoke<boolean>("desktop_java_bridge_enabled").then(setJavaBridge, () => setJavaBridge(undefined));
  }, [on]);

  // MCP 客户端只在连接时取工具清单，切换后必须提示重连。
  const choose = async (v: string) => {
    if (await save({ desktopEnabled: v !== "off", desktopControl: v === "control" }, "desktop")) {
      toast("已保存。已连接的 AI 客户端需重新连接（Claude Code 里用 /mcp 重连）才生效", "success");
    }
  };

  const enableJavaBridge = async () => {
    try {
      await invoke("desktop_enable_java_bridge");
      setJavaBridge(true);
      toast("已启用。已经打开的 Java 程序（如 NC）要重启后才生效", "success");
    } catch (e) {
      toast(String(e), "error");
    }
  };

  return (
    <AgentSection
      id="desktop-mode"
      icon="monitor"
      title="电脑上的应用"
      sub={MODES[mode].sub}
      info="能在后台做的就在后台做，要动鼠标键盘时才短暂切到前台。切换之后，AI 客户端要重新连接才生效。"
      on={on}
      saved={savedKey === "desktop"}
      error={errorFor("desktop")}
      control={
        <SettingsChoice
          label="电脑上的应用"
          value={mode}
          options={Object.entries(MODES).map(([value, { label }]) => ({ value, label }))}
          disabled={isPending("desktop") || !status}
          onChange={(v) => void choose(v)}
        />
      }
    >
      <NameList
        id="desktop-blocked"
        label="禁止的应用"
        info="AI 看不到它们，全屏截图里也会涂黑。cc-bridge 自己固定禁止，不用填。"
        placeholder="输入程序名，回车添加"
        empty="没有禁止任何应用"
        value={status?.desktopBlockedApps}
        candidates={running.filter(a => !status?.desktopBlockedApps?.includes(a))}
        setting={setting}
        toPatch={(list) => ({ desktopBlockedApps: list })}
      />
      <SettingsRow
        id="desktop-java-bridge"
        label="读取 NC 等 Java 程序"
        info="开启 Java Access Bridge（等同执行 jabswitch -enable），只对之后启动的 Java 程序生效。"
        last
        control={javaBridge
          ? <span className="inline-flex items-center gap-1 text-xs text-success-ink"><Icon name="check" size={13} />已启用</span>
          : <Button size="sm" disabled={javaBridge === undefined} onClick={() => void enableJavaBridge()}>启用</Button>}
      />
    </AgentSection>
  );
}
