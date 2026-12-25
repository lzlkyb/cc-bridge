import type { StaticStatus } from "../../../lib/types";
import { SettingsChoice } from "../../ui/SettingsChoice";
import { SettingsRow } from "../../ui/SettingsRow";
import { Switch } from "../../ui/switch";
import { useToast } from "../../ui/toast";
import { AgentSection, NameList } from "./AgentSection";
import { useSettingSave } from "./useSettingSave";

/**
 * 浏览器工具：开关 + 用哪个浏览器 + 网站授权。
 * 网站默认直接打开，只拦「禁止的网站」；选「先问我」后，新网站弹窗问一次。
 * 设计见 docs/桌面操作能力规划-2026-12-21.md 第一期。
 */
export function BrowserSettings({ status, onSaved }: { status?: StaticStatus; onSaved: () => void }) {
  const setting = useSettingSave(onSaved);
  const { savedKey, save, isPending, errorFor } = setting;
  const { toast } = useToast();
  const on = status?.browserEnabled ?? false;
  const allowAll = status?.browserAllowAllSites ?? true;

  // MCP 客户端只在连接时取工具清单，切换后必须提示重连，否则用户以为没生效。
  const toggle = async (v: boolean) => {
    if (await save({ browserEnabled: v }, "browser")) {
      toast(`浏览器已${v ? "开启" : "关闭"}。已连接的 AI 客户端需重新连接（Claude Code 里用 /mcp 重连）才生效`, "success");
    }
  };

  return (
    <AgentSection
      id="toggle-browser"
      icon="globe"
      title="浏览器"
      sub="AI 用单独的浏览器，不碰你平时用的"
      info="开启后 AI 能打开网页、读内容、点击和填表。开关之后，AI 客户端要重新连接才生效。"
      on={on}
      saved={savedKey === "browser"}
      error={errorFor("browser")}
      control={
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-muted-foreground">{isPending("browser") ? "保存中…" : on ? "已开启" : "已关闭"}</span>
          <Switch checked={on} onChange={(v) => void toggle(v)} ariaLabel="浏览器" disabled={isPending("browser") || !status} />
        </div>
      }
    >
      <SettingsRow
        id="browser-kind"
        label="用哪个浏览器"
        info="电脑上要已经装了它。切换后，AI 下次用浏览器时就打开新选的。"
        saved={savedKey === "browser-kind"}
        error={errorFor("browser-kind")}
        control={
          <SettingsChoice
            label="用哪个浏览器"
            value={status?.browserKind ?? "edge"}
            options={[{ value: "edge", label: "Edge" }, { value: "chrome", label: "Chrome" }]}
            disabled={isPending("browser-kind")}
            onChange={(v) => void save({ browserKind: v }, "browser-kind")}
          />
        }
      />
      <SettingsRow
        id="browser-allow-all"
        label="打开新网站时"
        saved={savedKey === "browser-allow-all"}
        error={errorFor("browser-allow-all")}
        last
        control={
          <SettingsChoice
            label="打开新网站时"
            value={allowAll ? "open" : "ask"}
            options={[{ value: "open", label: "直接打开" }, { value: "ask", label: "先问我" }]}
            disabled={isPending("browser-allow-all")}
            onChange={(v) => void save({ browserAllowAllSites: v === "open" }, "browser-allow-all")}
          />
        }
      />
      {!allowAll && (
        <NameList
          id="browser-sites"
          label="不用问的网站"
          info="包括它们的子域名。"
          placeholder="输入网址，回车添加"
          empty="还没有。弹窗里勾了「以后都允许」会加到这里"
          value={status?.browserAllowedSites}
          setting={setting}
          toPatch={(list) => ({ browserAllowedSites: list })}
        />
      )}
      <NameList
        id="browser-blocked"
        label="禁止的网站"
        info="AI 一律不能打开和操作，包括它们的子域名。"
        placeholder="输入网址，回车添加"
        empty="没有禁止任何网站"
        value={status?.browserBlockedSites}
        setting={setting}
        toPatch={(list) => ({ browserBlockedSites: list })}
      />
    </AgentSection>
  );
}
