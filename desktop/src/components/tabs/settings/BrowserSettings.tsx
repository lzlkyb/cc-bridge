import { useEffect, useRef, useState } from "react";
import type { StaticStatus } from "../../../lib/types";
import { Button } from "../../ui/button";
import { ToggleRow } from "../../ui/ToggleRow";
import { SettingsRow } from "../../ui/SettingsRow";
import { SettingsChoice } from "../../ui/SettingsChoice";
import { useToast } from "../../ui/toast";
import { useSettingSave } from "./useSettingSave";
import { SubSetting } from "./SubSetting";

const toLines = (sites: string[] = []) => sites.join("\n");
const parse = (text: string) => text.split(/[\s,，]+/).map(s => s.trim().toLowerCase()).filter(Boolean);

/**
 * 「命令与访问策略」卡末尾的「浏览器工具」块：开关 + 用哪个浏览器 + 网站授权。
 * 网站默认全部允许，只拦「不允许的网站」；关掉「允许所有网站」后，新网站弹窗问一次。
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
      toast(`浏览器工具已${v ? "开启" : "关闭"}。已连接的 AI 客户端需重新连接（Claude Code 里用 /mcp 重连）才生效`, "success");
    }
  };

  return (
    <div className="border-t">
      <ToggleRow
        id="toggle-browser"
        label="浏览器工具"
        sub="开启后 AI 可在一个独立配置的浏览器里打开网页、读页面、点击和填表（不碰你日常用的浏览器）。切换后 AI 客户端需重新连接"
        checked={on}
        onChange={(v) => void toggle(v)}
        saved={savedKey === "browser"}
        pending={isPending("browser")}
        disabled={isPending("browser") || !status}
        error={errorFor("browser")}
        last
      />
      <SubSetting disabled={!on || !status} hint="浏览器工具已关闭，以下设置暂不生效">
        <SettingsRow
          id="browser-kind"
          label="使用的浏览器"
          saved={savedKey === "browser-kind"}
          pending={isPending("browser-kind")}
          error={errorFor("browser-kind")}
          layout="stack"
          control={
            <SettingsChoice
              label="使用的浏览器"
              value={status?.browserKind ?? "edge"}
              options={[{ value: "edge", label: "Edge" }, { value: "chrome", label: "Chrome" }]}
              disabled={isPending("browser-kind")}
              onChange={(v) => void save({ browserKind: v }, "browser-kind")}
            />
          }
          sub="需已安装。切换后下次调用浏览器工具时启动新选的浏览器"
        />
        <ToggleRow
          id="toggle-browser-allow-all"
          label="允许所有网站"
          sub="默认打开，不弹窗，只拦下「不允许的网站」。关闭后，AI 第一次操作某个网站会先弹窗问你"
          checked={allowAll}
          onChange={(v) => void save({ browserAllowAllSites: v }, "browser-allow-all")}
          saved={savedKey === "browser-allow-all"}
          pending={isPending("browser-allow-all")}
          disabled={isPending("browser-allow-all")}
          error={errorFor("browser-allow-all")}
        />
        {!allowAll && (
          <SitesRow
            id="browser-sites"
            label="免确认的网站"
            sub="名单内的域名（含子域名）不再弹窗。弹窗里勾「以后都允许」也会加到这里"
            value={status?.browserAllowedSites}
            setting={setting}
            toPatch={(list) => ({ browserAllowedSites: list })}
          />
        )}
        <SitesRow
          id="browser-blocked"
          label="不允许的网站"
          sub="名单内的域名（含子域名）AI 一律不能操作，优先于上面的允许"
          value={status?.browserBlockedSites}
          setting={setting}
          toPatch={(list) => ({ browserBlockedSites: list })}
          last
        />
      </SubSetting>
    </div>
  );
}

/** 一份名单（网站或应用）：每行一项，改完点「应用」保存。 */
export function SitesRow({ id, label, sub, placeholder = "每行一个域名，如\nexample.com", value, setting, toPatch, last }: {
  id: string;
  label: string;
  sub: string;
  placeholder?: string;
  value?: string[];
  setting: ReturnType<typeof useSettingSave>;
  toPatch: (list: string[]) => Record<string, unknown>;
  last?: boolean;
}) {
  const { savedKey, save, isPending, errorFor } = setting;
  const [text, setText] = useState(toLines(value));
  const synced = useRef(toLines(value));

  // 名单可能在别处被改（弹窗里勾「以后都允许」）：没在编辑时跟着刷新，正在编辑时不覆盖。
  useEffect(() => {
    const next = toLines(value);
    setText(cur => (cur === synced.current ? next : cur));
    synced.current = next;
  }, [value]);

  const dirty = parse(text).join("\n") !== synced.current;

  return (
    <SettingsRow
      id={id}
      label={label}
      saved={savedKey === id}
      pending={isPending(id)}
      error={errorFor(id)}
      layout="stack"
      last={last}
      control={
        <div className="space-y-2">
          <textarea
            className="min-h-20 w-full rounded-md border bg-background px-2 py-1.5 font-mono text-xs"
            value={text}
            aria-label={label}
            placeholder={placeholder}
            disabled={isPending(id)}
            onChange={(e) => setText(e.target.value)}
          />
          <Button
            size="sm"
            disabled={!dirty || isPending(id)}
            isLoading={isPending(id)}
            loadingText="应用中…"
            onClick={() => void save(toPatch(parse(text)), id)}
          >
            应用
          </Button>
        </div>
      }
      sub={sub}
    />
  );
}
