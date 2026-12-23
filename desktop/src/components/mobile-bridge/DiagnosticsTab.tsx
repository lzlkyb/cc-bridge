import { useState, type ReactNode } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Switch } from "../ui/switch";
import { toast } from "../ui/toast";
import {
  errorMessage,
  firewallLabel,
  hostOf,
  mobileApi,
  onBackup,
  onRelay,
  relayLine,
  tunnelLabel,
  type MobileFirewallState,
  type MobileStatus,
} from "../../lib/mobileBridge";
import { runMobileAction, useMobileBridgeUi } from "./context";

/**
 * 抽屉的「连接诊断」页：外网入口、同一网络直连的开关、监听与地址、防火墙。
 * 顺序按「先确认电脑入口，再检查手机网络」：出了问题时从上往下看一遍就知道卡在哪。
 * 只列真查得到的东西——外网入口那一行是监督任务报上来的状态，不是示例数据。
 */
export function DiagnosticsTab() {
  const { status, setStatus } = useMobileBridgeUi();
  const [switching, setSwitching] = useState(false);
  const [checking, setChecking] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const lan = status?.lan ?? null;
  const tunnel = status?.tunnel ?? null;
  const firewall: MobileFirewallState = lan?.firewall ?? "unsupported";

  const setLan = async (enabled: boolean) => {
    setSwitching(true);
    await runMobileAction(async () => setStatus(await mobileApi.setLanEnabled(enabled)), "修改失败");
    setSwitching(false);
  };

  /** 重查防火墙：要跑一次 PowerShell（约 1 秒），所以是「重新检测」而不是实时值。 */
  const recheck = async () => {
    setChecking(true);
    try {
      const next: MobileStatus = await mobileApi.checkFirewall();
      setStatus(next);
      const blocked = next.lan?.firewall === "blocked";
      toast(blocked ? "检测完成：防火墙仍未放行" : "检测完成，入口可用", blocked ? "warning" : "success");
    } catch (e) {
      toast(`检测失败：${errorMessage(e)}`, "error");
    }
    setChecking(false);
  };

  /** 放行：一次 UAC 授权里删旧规则并写入带正确 profile 的规则。用户没处理弹窗时会一直等着。 */
  const allow = async () => {
    setAllowing(true);
    if (await runMobileAction(async () => setStatus(await mobileApi.openFirewall()), "放行失败")) {
      toast("已放行局域网端口");
    }
    setAllowing(false);
  };

  const relay = status ? relayLine(status) : null;
  const rows: Array<readonly [string, ReactNode]> = [
    [
      "入口方式",
      tunnel?.state === "ready" ? lan ? "外网入口 + 同一网络直连" : "外网入口" : lan ? "同一网络直连" : "暂无可用入口",
    ],
    [
      "外网入口",
      <>
        <span className={tunnel?.state === "retry" ? "mb-text-warn" : ""}>{tunnelLabel(tunnel, Date.now())}</span>
        {tunnel?.state === "retry" && (
          <Button size="sm" onClick={() => void runMobileAction(() => mobileApi.retryTunnel(), "重试失败")}>
            重试
          </Button>
        )}
        {/* 起不来、或地址还在生效时把原因摆在这儿：用户要看的就是这句话。 */}
        {tunnel?.lastError && tunnel.state !== "ready" && (
          <span className="mb-caption mb-diagnostic-note">{tunnel.lastError}</span>
        )}
        {/* 外网地址能被本机解析、但手机解析不到的情况常见于部分网络：提示先换网络。 */}
        {tunnel?.state === "verifying" && (
          <span className="mb-caption mb-diagnostic-note">
            扫码打不开时，可让手机切换 Wi‑Fi 或移动网络后重试。
          </span>
        )}
      </>,
    ],
    ...(relay ? [[
      "中转服务器",
      <>
        <span className={relay.tone === "warn" || relay.tone === "bad" ? "mb-text-warn" : ""}>{relay.text}</span>
        {relay.note && <span className="mb-caption mb-diagnostic-note">{relay.note}</span>}
      </>,
    ] as const] : []),
    [
      "局域网监听",
      lan ? `0.0.0.0:${lan.port} · 仅手机接口` : status?.lanEnabled ? "没有启动" : "已关闭",
    ],
    ["局域网地址", lan ? lan.urls.map(hostOf).join("、") : "—"],
    [
      "防火墙",
      <>
        <span className={firewall === "blocked" ? "mb-text-warn" : ""}>{firewallLabel(firewall)}</span>
        {firewall === "blocked" && (
          <Button
            size="sm"
            className="mb-diagnostic-action"
            isLoading={allowing}
            loadingText="放行中…"
            onClick={() => void allow()}
          >
            <Icon name="shield" size={13} />
            放行
          </Button>
        )}
      </>,
    ],
    [
      "地址有效期",
      status && onRelay(status) ? "固定不变" : status && onBackup(status) ? "切回固定地址前" : tunnel?.state === "ready" ? "外网地址随隧道重建而改变" : "本次运行期间",
    ],
  ];

  return (
    <>
      <div className="mb-section-heading">
        <h3>连接诊断</h3>
      </div>
      <p className="mb-muted mb-diagnostic-intro">先确认电脑入口，再检查手机网络；不自动修改系统路由。</p>
      <div className="mb-settings-row">
        <div>
          <span className="mb-row-label">允许同一网络直连</span>
          <p>手机与电脑在同一 Wi‑Fi 或局域网时不经过外网，连接更快</p>
        </div>
        <Switch
          checked={status?.lanEnabled ?? false}
          onChange={(next) => void setLan(next)}
          disabled={!status || switching}
          ariaLabel="允许同一网络直连"
        />
      </div>
      <dl className="mb-diagnostics">
        {rows.map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {status?.lastError && (
        <p className="mb-error" role="alert">
          上次错误：{status.lastError}
        </p>
      )}
      <Button variant="outline" size="sm" isLoading={checking} loadingText="检测中…" onClick={() => void recheck()}>
        <Icon name="refresh" size={14} />
        重新检测
      </Button>
      <details className="mb-diagnostic-detail">
        <summary>
          高级配置
          <Icon name="chevronDown" size={14} />
        </summary>
        <p>同一网络直连只在局域网内使用；每台设备的访问都可以在「已配对设备」里随时撤销。</p>
        <p>外网入口默认走中转服务器，地址固定不变；连不上时自动改用临时备用地址。</p>
      </details>
    </>
  );
}
