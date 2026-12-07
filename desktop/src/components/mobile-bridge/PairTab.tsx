import { useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { mobileApi, qrTarget, type MobilePermission } from "../../lib/mobileBridge";
import { runMobileAction, useMobileBridgeUi } from "./context";

export const PERMISSION_OPTIONS: ReadonlyArray<readonly [MobilePermission, string]> = [
  ["approve", "查看记录 + 审批"],
  ["read", "仅查看记录"],
];

/** 连接选项只承载配置；二维码始终留在快捷浮层，避免两处续码互相作废。 */
export function PairTab() {
  const { status, manage } = useMobileBridgeUi();
  const [choice, setChoice] = useState<MobilePermission | "">("");
  const [saving, setSaving] = useState(false);
  const permission = choice || (status?.defaultPermission === "read" ? "read" : "approve");
  const target = status ? qrTarget(status) : null;
  const savePermission = async (value: MobilePermission) => {
    setChoice(value);
    setSaving(true);
    if (!(await runMobileAction(() => mobileApi.setDefaultPermission(value), "保存失败"))) setChoice("");
    setSaving(false);
  };

  if (!status) return <p className="mb-muted">正在读取…</p>;
  return (
    <>
      <div className="mb-section-heading"><h3>连接选项</h3></div>
      <div className="mb-settings-row">
        <div>
          <label htmlFor="mobile-default-permission">新设备访问权限</label>
          <p>只影响下一次配对，已有设备权限不变</p>
        </div>
        <select id="mobile-default-permission" value={permission} disabled={saving}
          onChange={(event) => void savePermission(event.target.value as MobilePermission)}>
          {PERMISSION_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <div className="mb-security-note">
        <Icon name="shield" size={16} />
        <span>手机不会获得 SSH 私钥或 VPN 配置。已有设备的访问权限可在设备列表中单独调整。</span>
      </div>
      <div className="mb-section-heading"><h3>当前入口</h3></div>
      {!status.enabled ? (
        <div className="mb-option-note"><p className="mb-muted">手机连接尚未开启。</p>
          <Button size="sm" variant="outline" onClick={() => manage("pair")}>去开启并扫码</Button></div>
      ) : (
        <div className="mb-address-list">
          {target === "tunnel" && <div className="mb-address"><Icon name="external" size={14} />
            <span title={`https://${status.tunnel?.host}`}>{status.tunnel?.host}</span></div>}
          {status.lan && <div className="mb-address"><Icon name="plug" size={14} />
            <span title={status.lan.urls[0]}>{status.lan.urls[0]}</span>
            <span className="mb-caption">仅同一网络</span></div>}
          <p className="mb-caption mb-address-help">{target === "tunnel"
            ? "临时外网地址随隧道重建而改变。地址变更后，已配对手机需要重新扫码确认。"
            : "手机与电脑连接同一个 Wi-Fi 或局域网时可使用直连入口。"}</p>
          <Button size="sm" variant="outline" onClick={() => manage("diagnostics")}>检查网络与防火墙</Button>
        </div>
      )}
    </>
  );
}
