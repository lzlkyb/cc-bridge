import { Select } from "../ui/select";
import { useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { mobileApi, onBackup, onRelay, qrTarget, relayLine, type MobilePermission } from "../../lib/mobileBridge";
import { runMobileAction, useMobileBridgeUi } from "./context";

export const PERMISSION_OPTIONS: ReadonlyArray<readonly [MobilePermission, string]> = [
  ["approve", "终端控制与文件上传"],
  ["read", "只读：终端、记录与文件"],
];

/** 连接选项只承载配置；二维码始终留在快捷浮层，避免两处续码互相作废。 */
export function PairTab() {
  const { status, manage } = useMobileBridgeUi();
  const [choice, setChoice] = useState<MobilePermission | "">("");
  const [saving, setSaving] = useState(false);
  const permission = choice || (status?.defaultPermission === "read" ? "read" : "approve");
  const target = status ? qrTarget(status) : null;
  const verifying = status?.tunnel?.state === "verifying";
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
        <Select id="mobile-default-permission" value={permission} disabled={saving}
          onChange={(event) => void savePermission(event.target.value as MobilePermission)}>
          {PERMISSION_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </div>
      <p className="mb-caption">只读权限包含终端画面、记录和 SSH 账号可访问的文件浏览、预览与下载。控制权限还可输入、按键、审批、创建/关闭/重命名/重连会话及上传文件。</p>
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
            <span title={`https://${status.tunnel?.host}`}>{status.tunnel?.host}</span>
            {status.relay && <span className="mb-caption">{onBackup(status) ? "备用" : "固定"}</span>}</div>}
          {verifying && <div className="mb-address"><Icon name="clock" size={14} />
            <span title={status.tunnel?.host ? `https://${status.tunnel.host}` : undefined}>{status.tunnel?.host ?? "外网地址"}</span>
            <span className="mb-caption">生效中</span></div>}
          {status.lan && <div className="mb-address"><Icon name="plug" size={14} />
            <span title={status.lan.urls[0]}>{status.lan.urls[0]}</span>
            <span className="mb-caption">仅同一网络</span></div>}
          <p className="mb-caption mb-address-help">{onRelay(status)
            ? "这个地址固定不变，电脑重启或断网重连后，手机不用重新扫码。"
            : onBackup(status)
            ? `${relayLine(status)?.note ?? ""}现在新扫码的手机，切回固定地址后要再扫一次。`
            : target === "tunnel"
            ? "临时外网地址随隧道重建而改变。地址变更后，已配对手机需要重新扫码确认。"
            : verifying
              ? "外网地址正在确认能不能访问，确认后手机在任何网络下都能扫码。"
              : "手机与电脑连接同一个 Wi-Fi 或局域网时可使用直连入口。"}</p>
          <Button size="sm" variant="outline" onClick={() => manage("diagnostics")}>检查网络与防火墙</Button>
        </div>
      )}
    </>
  );
}
