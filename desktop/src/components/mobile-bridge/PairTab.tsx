import { useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { mobileApi, entranceBlock, qrTarget, type MobilePermission } from "../../lib/mobileBridge";
import { runMobileAction, useMobileBridgeUi } from "./context";
import { PhoneIcon } from "./icons";
import { QrPairBlock } from "./QrPairBlock";
import { StateBlock } from "./StateBlock";

export const PERMISSION_OPTIONS: ReadonlyArray<readonly [MobilePermission, string]> = [
  ["approve", "查看记录 + 审批"],
  ["read", "仅查看记录"],
];

/** 抽屉的「扫码连接」页：二维码、扫码步骤、新设备权限、地址说明。 */
export function PairTab() {
  const { status, error, refresh, setStatus, manage } = useMobileBridgeUi();
  // 选过的值先留在本地：保存要跑一趟 IPC，受控_select 若等快照回来会闪回旧值。
  const [choice, setChoice] = useState<MobilePermission | "">("");
  const [working, setWorking] = useState<"enable" | "lan" | null>(null);
  const permission: MobilePermission = choice || (status?.defaultPermission === "read" ? "read" : "approve");

  const start = async (kind: "enable" | "lan") => {
    setWorking(kind);
    await runMobileAction(
      async () => setStatus(await (kind === "enable" ? mobileApi.enable() : mobileApi.setLanEnabled(true))),
      kind === "enable" ? "开启失败" : "开启同一网络直连失败"
    );
    setWorking(null);
  };
  const savePermission = async (value: MobilePermission) => {
    setChoice(value);
    // 没存上就把本地值撤掉，select 回到服务端真正的值。
    if (!(await runMobileAction(() => mobileApi.setDefaultPermission(value), "保存失败"))) setChoice("");
  };

  if (!status) {
    return error ? (
      <StateBlock icon="alertTriangle" title="读不到手机连接的状态" text={error} action={{ label: "重试", onClick: () => void refresh() }} />
    ) : (
      <p className="mb-muted">正在读取…</p>
    );
  }
  if (!status.enabled) {
    return (
      <div className="mb-setup">
        <span className="mb-feature-icon">
          <PhoneIcon size={32} />
        </span>
        <h3>把正在进行的工作带到手机</h3>
        <p>
          手机无需安装 App，也不用配置 VPN。
          <br />
          扫码后核对这台电脑并确认一次，即可查看会话、处理待审批操作。
        </p>
        <Button isLoading={working === "enable"} loadingText="正在开启…" onClick={() => void start("enable")}>
          <PhoneIcon size={16} />
          开启手机连接
        </Button>
      </div>
    );
  }
  if (!status.running) {
    return (
      <StateBlock
        icon="alertTriangle"
        title="手机入口没有启动"
        text={
          <>
            {status.lastError ?? "可能是端口被占用。"}
            <br />
            这不会中断电脑上的 SSH 连接和远端任务。
          </>
        }
        action={{ label: "重试", onClick: () => void start("enable"), loading: working === "enable" }}
      />
    );
  }
  const target = qrTarget(status);
  if (target === null) {
    const block = entranceBlock(status);
    return (
      <StateBlock
        icon={block.tone === "bad" ? "alertTriangle" : "plug"}
        title={block.title}
        text={block.text}
        action={
          status.lanEnabled ? (
            { label: "查看诊断信息", onClick: () => manage("diagnostics") }
          ) : (
            { label: "开启同一网络直连", onClick: () => void start("lan"), loading: working === "lan" }
          )
        }
      />
    );
  }
  const lan = status.lan;
  // 二维码此刻走的是局域网时，直连被挡才是眼前的麻烦；走外网时它只是同网加速用不上。
  const lanBlocked = lan?.firewall === "blocked";
  return (
    <>
      {target === "lan" && lanBlocked && (
        <div className="mb-inline-confirm" role="alert">
          <b className="mb-text-warn">防火墙未放行：同一网络的手机连不上这台电脑。</b>
          <div>
            <Button size="sm" variant="outline" onClick={() => manage("diagnostics")}>
              去放行
            </Button>
          </div>
        </div>
      )}
      <div className="mb-pair-grid">
        <QrPairBlock status={status} />
        <div className="mb-pair-steps">
          <h3>用手机相机扫码</h3>
          <p className="mb-muted">浏览器打开后，按提示完成连接。</p>
          <ol>
            <li>
              <b>确认这台电脑</b>
              <span>核对设备名称与访问权限，无需邮箱或账号</span>
            </li>
            <li>
              <b>查看会话与审批</b>
              <span>沿用电脑已建立的远端连接</span>
            </li>
          </ol>
        </div>
      </div>
      <div className="mb-settings-row">
        <div>
          <label htmlFor="mobile-default-permission">新设备访问权限</label>
          <p>仅影响下一次配对，已有设备权限不变</p>
        </div>
        <select
          id="mobile-default-permission"
          value={permission}
          onChange={(event) => void savePermission(event.target.value as MobilePermission)}
        >
          {PERMISSION_OPTIONS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="mb-security-note">
        <Icon name="shield" size={16} />
        <span>手机不会获得 SSH 私钥或 VPN 配置；审批操作记录在桥的审计中。</span>
      </div>
      <div className="mb-address-list">
        {target === "tunnel" && (
          <div className="mb-address">
            <Icon name="external" size={14} />
            <span title={`https://${status.tunnel?.host}`}>{status.tunnel?.host}</span>
            <span className="mb-caption">外网 · 临时地址</span>
          </div>
        )}
        {lan && (
          <div className="mb-address">
            <Icon name="plug" size={14} />
            <span title={lan.urls[0]}>{lan.urls[0]}</span>
            <span className={`mb-caption ${lanBlocked ? "mb-text-warn" : ""}`}>
              {lanBlocked ? "防火墙未放行" : "仅同一网络可用"}
            </span>
          </div>
        )}
        <p className="mb-caption mb-address-help">
          {target === "tunnel"
            ? "外网地址随隧道重建而改变；届时已配对的手机需要重新扫码并再确认一次连接。"
            : `手机与电脑连同一个 Wi‑Fi 或局域网时使用，不经过外网。${lan && lan.urls.length > 1 ? " 这台电脑有多个网络地址，这里只列最可能连得上的一个。" : ""}`}
        </p>
      </div>
    </>
  );
}
