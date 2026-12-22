import { useEffect, useState } from "react";
import { invoke } from "../../../lib/tauri";
import type { StaticStatus } from "../../../lib/types";
import { Button } from "../../ui/button";
import { Select } from "../../ui/select";
import { SettingsChoice } from "../../ui/SettingsChoice";
import { SettingsRow } from "../../ui/SettingsRow";
import { useToast } from "../../ui/toast";
import { useSettingSave } from "./useSettingSave";
import { SubSetting } from "./SubSetting";
import { SitesRow } from "./BrowserSettings";

/**
 * 「命令与访问策略」卡末尾的电脑操作块：一个「关闭 / 只看 / 可以操作」选择 + 一份「不允许的应用」名单，不弹窗。
 * 只在 Windows 上显示。设计见 docs/桌面操作能力规划-2026-12-21.md 第二、三期。
 */
export function DesktopSettings({ status, onSaved }: { status?: StaticStatus; onSaved: () => void }) {
  const setting = useSettingSave(onSaved);
  const { savedKey, save, isPending, errorFor } = setting;
  const { toast } = useToast();
  const on = status?.desktopEnabled ?? false;
  const mode = !on ? "off" : status?.desktopControl ? "control" : "view";
  const blocked = status?.desktopBlockedApps ?? [];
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

  const candidates = running.filter(a => !blocked.includes(a));

  return (
    <div className="border-t">
      <SettingsRow
        id="desktop-mode"
        label="AI 对电脑上的应用"
        saved={savedKey === "desktop"}
        pending={isPending("desktop")}
        error={errorFor("desktop")}
        layout="stack"
        last
        control={
          <SettingsChoice
            label="AI 对电脑上的应用"
            value={mode}
            options={[{ value: "off", label: "关闭" }, { value: "view", label: "只看" }, { value: "control", label: "可以操作" }]}
            disabled={isPending("desktop") || !status}
            onChange={(v) => void choose(v)}
          />
        }
        sub="只看：列出应用、截图、读界面上的按钮和输入框。可以操作：还能点击、输入、按键，能后台做的在后台做；要动鼠标键盘时，你一动就停。切换后 AI 客户端需重新连接"
      />
      <SubSetting disabled={!on || !status} hint="已关闭，以下设置暂不生效">
        <SitesRow
          id="desktop-blocked"
          label="不允许的应用"
          sub="按程序名，每行一个。名单内的应用 AI 看不到，全屏截图里会涂黑。cc-bridge 自己固定在名单里，不用填"
          placeholder={"每行一个程序名，如\nkeepass.exe"}
          value={blocked}
          setting={setting}
          toPatch={(list) => ({ desktopBlockedApps: list })}
        />
        {candidates.length > 0 && (
          <SettingsRow
            id="desktop-blocked-add"
            label="从正在运行的应用里添加"
            layout="stack"
            control={
              <Select
                aria-label="从正在运行的应用里添加"
                value=""
                disabled={isPending("desktop-blocked")}
                onChange={(e) => e.target.value && void save({ desktopBlockedApps: [...blocked, e.target.value] }, "desktop-blocked")}
              >
                <option value="">选择应用…</option>
                {candidates.map(a => <option key={a} value={a}>{a}</option>)}
              </Select>
            }
            sub="选中后直接加到上面的名单"
          />
        )}
        <SettingsRow
          id="desktop-java-bridge"
          label="读取 Java 程序（如 NC）的界面"
          layout="stack"
          last
          control={javaBridge
            ? <span className="text-xs text-muted-foreground">已启用</span>
            : <Button size="sm" disabled={javaBridge === undefined} onClick={() => void enableJavaBridge()}>启用</Button>}
          sub="需要开启 Java Access Bridge（等同执行 jabswitch -enable），只对之后启动的 Java 程序生效"
        />
      </SubSetting>
    </div>
  );
}
