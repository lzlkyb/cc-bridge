import { useState } from "react";
import { Button } from "../ui/button";
import { toast } from "../ui/toast";
import {
  deviceActivity,
  mobileApi,
  sortDevices,
  type MobileDevice,
  type MobilePermission,
} from "../../lib/mobileBridge";
import { runMobileAction, useMobileBridgeUi } from "./context";
import { PhoneIcon } from "./icons";
import { PERMISSION_OPTIONS } from "./PairTab";

/** 抽屉的「已配对设备」页：每台设备的在线情况、权限、撤销。 */
export function DevicesTab() {
  const { status, refresh, manage } = useMobileBridgeUi();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const devices = sortDevices(status?.devices ?? []);
  const now = Date.now();

  const revoke = async (device: MobileDevice) => {
    setRevoking(true);
    // 这两条命令都不带快照回来，改完要补读一次，列表才会跟上。
    if (await runMobileAction(() => mobileApi.revokeDevice(device.id), "撤销失败")) {
      toast(`已撤销「${device.name}」的访问权限`);
      await refresh();
    }
    setRevoking(false);
    setConfirmId(null);
    // 这一行连同它的按钮一起消失了：把焦点接回标签页，别让它掉到页面主体上。
    document.getElementById("mobile-tab-devices")?.focus();
  };
  const changePermission = async (device: MobileDevice, permission: MobilePermission) => {
    if (
      !(await runMobileAction(
        () => mobileApi.setDevicePermission(device.id, permission),
        "修改权限失败"
      ))
    ) {
      return;
    }
    await refresh();
  };

  return (
    <>
      <div className="mb-section-heading">
        <h3>已配对设备</h3>
        <span className="mb-caption">
          {devices.length ? `${devices.length} 台设备` : "暂无设备"}
        </span>
      </div>
      {!status ? (
        <p className="mb-muted">正在读取…</p>
      ) : devices.length === 0 ? (
        <div className="mb-empty">
          <PhoneIcon size={30} />
          <b>还没有配对的手机</b>
          <p>扫码完成配对后，可在这里查看和撤销访问权限。</p>
          <Button size="sm" variant="outline" onClick={() => manage("pair")}>
            去扫码连接
          </Button>
        </div>
      ) : (
        devices.map((device) => (
          <div key={device.id}>
            <div className="mb-device-row">
              <span className="mb-device-icon">
                <PhoneIcon size={24} />
              </span>
              <div className="mb-device-main">
                <b>
                  {device.name}
                  {device.connected && (
                    <span className="mb-live">
                      <span className="mb-dot" />
                      在线
                    </span>
                  )}
                </b>
                <p className={device.needsRescan ? "is-warn" : ""}>{deviceActivity(device, now)}</p>
              </div>
              <select
                className="mb-device-permission"
                aria-label={`「${device.name}」的权限`}
                value={device.permission}
                onChange={(event) => void changePermission(device, event.target.value as MobilePermission)}
              >
                {PERMISSION_OPTIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="ghost"
                className="mb-danger-text"
                onClick={() => setConfirmId(device.id)}
              >
                撤销访问
              </Button>
            </div>
            {confirmId === device.id && (
              <div className="mb-inline-confirm" role="group" aria-label="确认撤销设备">
                <b>撤销后，这台手机需要重新配对。</b>
                <div>
                  <Button size="sm" variant="outline" onClick={() => setConfirmId(null)}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    isLoading={revoking}
                    loadingText="撤销中…"
                    onClick={() => void revoke(device)}
                  >
                    确认撤销
                  </Button>
                </div>
              </div>
            )}
            {device.needsRescan && (
              <div className="mb-inline-confirm" role="status">
                <b>入口地址已更换，这台手机需要重新扫码；确认一次即可恢复。</b>
                <div>
                  <Button size="sm" variant="outline" onClick={() => manage("pair")}>
                    去扫码连接
                  </Button>
                </div>
              </div>
            )}
          </div>
        ))
      )}
      <p className="mb-caption mb-device-help">7 天内有活动会自动续期。撤销设备不会停止远端任务。</p>
    </>
  );
}
