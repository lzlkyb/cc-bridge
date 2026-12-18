import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { useEscapeToClose } from "../../hooks/useEscapeToClose";
import { useSidebarPopover } from "../../hooks/useSidebarPopover";
import { entranceBlock, entranceNote, mobileApi, qrTarget, summarizeMobile } from "../../lib/mobileBridge";
import { runMobileAction, useMobileBridgeUi } from "./context";
import { QrPairBlock } from "./QrPairBlock";
import { StateBlock } from "./StateBlock";

const WIDTH = 336;

/**
 * 快捷浮层：点侧栏底部的「手机连接」弹出，主要内容就是二维码。
 *
 * 它只回答一个问题——「现在能不能扫、不能的话差哪一步」：没开启给开关，入口起不来给原因，
 * 能扫就给码。设备管理与诊断都在抽屉里，这里只留一个入口。
 * 关掉浮层不影响连接（方案 §十一：关面板 ≠ 停止）。
 */
export function MobileQuickPanel({
  anchorRef,
  onClose,
  closing = false,
}: {
  anchorRef: RefObject<HTMLElement>;
  onClose: (restoreFocus?: boolean) => void;
  closing?: boolean;
}) {
  const { status, error, refresh, setStatus, manage } = useMobileBridgeUi();
  const [working, setWorking] = useState<"enable" | "lan" | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const style = useSidebarPopover(anchorRef, true, WIDTH);
  const summary = summarizeMobile(status, error);
  const paired = useRef<Set<string> | null>(status ? new Set(status.devices.map((device) => device.id)) : null);
  const [connectedName, setConnectedName] = useState<string | null>(null);
  useEffect(() => {
    if (!status) return;
    const next = status.devices;
    const previous = paired.current;
    const added = previous ? next.find((device) => !previous.has(device.id)) : undefined;
    if (added) setConnectedName(added.name);
    paired.current = new Set(next.map((device) => device.id));
  }, [status]);
  useLayoutEffect(() => { if (panel.current) panel.current.inert = closing; }, [closing]);

  // 打开时把焦点交给浮层里的第一个控件：键盘用户不用再去找。
  useLayoutEffect(() => {
    panel.current?.querySelector<HTMLElement>("button, select")?.focus();
  }, []);

  // 点到浮层和入口按钮之外就收起。
  useEffect(() => {
    if (closing) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !anchorRef.current?.contains(target)) onClose(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [anchorRef, onClose, closing]);

  const dismiss = useCallback(() => {
    onClose();
    anchorRef.current?.focus();
  }, [onClose, anchorRef]);
  useEscapeToClose(!closing, panel, dismiss);

  /** 开总开关，或在总开关已开的情况下补开同一网络直连。 */
  const start = async (kind: "enable" | "lan") => {
    setWorking(kind);
    await runMobileAction(async () => {
      setStatus(await (kind === "enable" ? mobileApi.enable() : mobileApi.setLanEnabled(true)));
    }, kind === "enable" ? "开启失败" : "开启同一网络直连失败");
    setWorking(null);
  };

  let body: ReactNode;
  if (!status) {
    body = error ? (
      <StateBlock
        className="mb-quick-state"
        icon="alertTriangle"
        title="读不到手机连接的状态"
        text={error}
        action={{ label: "重试", onClick: () => void refresh() }}
      />
    ) : (
      <p className="mb-quick-intro">正在读取…</p>
    );
  } else if (!status.enabled) {
    body = (
      <div className="mb-quick-setup">
        <h3>把工作进度带到手机</h3>
        <p>
          手机无需安装 App，可查看记录与处理审批。
          <br />
          扫码后核对电脑并确认一次即可，不需要邮箱或账号。
        </p>
        <Button
          className="mb-full"
          isLoading={working === "enable"}
          loadingText="正在开启…"
          onClick={() => void start("enable")}
        >
          开启手机连接
        </Button>
      </div>
    );
  } else if (!status.running) {
    body = (
      <StateBlock
        className="mb-quick-state"
        icon="alertTriangle"
        title="手机入口没有启动"
        text={status.lastError ?? "可能是端口被占用。重试一次，或到诊断里查看。"}
        action={{ label: "重试", onClick: () => void start("enable"), loading: working === "enable" }}
      />
    );
  } else if (qrTarget(status) === null) {
    const verifying = status.tunnel?.state === "verifying";
    const block = entranceBlock(status);
    body = (
      <StateBlock
        className="mb-quick-state"
        icon={block.tone === "bad" ? "alertTriangle" : "plug"}
        title={block.title}
        text={verifying ? <>{block.text}<br />扫码打不开时，可让手机切换 Wi‑Fi 或移动网络后重试。</> : block.text}
        action={
          status.lanEnabled ? (
            { label: "打开连接诊断", onClick: () => manage("diagnostics") }
          ) : (
            { label: "开启同一网络直连", onClick: () => void start("lan"), loading: working === "lan" }
          )
        }
      />
    );
  } else {
    // 二维码此刻走的是局域网时，直连被挡才是眼前的麻烦；走外网时它只是同网加速用不上。
    const blocked = qrTarget(status) === "lan" && status.lan?.firewall === "blocked";
    body = (
      <>
        {connectedName && <p className="mb-pair-success" role="status"><span className="mb-dot" />{connectedName} 已连接</p>}
        <p className="mb-quick-intro">手机相机扫码，在浏览器中打开</p>
        <QrPairBlock status={status} compact active={!closing} />
        {blocked ? (
          <p className="mb-quick-scope is-warn">
            <Icon name="alertTriangle" size={13} />
            <span>
              防火墙未放行，同一网络的手机连不上。
              <button type="button" className="mb-inline-link" onClick={() => manage("diagnostics")}>
                去放行
              </button>
            </span>
          </p>
        ) : (
          <p className="mb-quick-scope">
            <Icon name="info" size={13} />
            <span>{entranceNote(status)}</span>
          </p>
        )}
      </>
    );
  }

  return createPortal(
    <div
      ref={panel}
      id="mobile-quick-panel"
      role="dialog"
      aria-modal="false"
      aria-labelledby="mobile-quick-title"
      className="mb-quick-panel"
      data-state={closing ? "closing" : "open"}
      aria-hidden={closing || undefined}
      style={style}
    >
      <div className="mb-quick-head">
        <div>
          <h2 id="mobile-quick-title">手机连接</h2>
          <span className={`mb-status ${summary.tone === "ok" ? "is-good" : summary.tone === "warn" ? "is-warn" : summary.tone === "bad" ? "is-bad" : ""}`}>
            <span className="mb-dot" />
            {summary.text}
          </span>
        </div>
        <Button size="icon" variant="ghost" aria-label="关闭扫码浮层" onClick={dismiss}>
          <Icon name="close" size={17} />
        </Button>
      </div>
      {body}
      <div className="mb-quick-footer">
        <button type="button" className="mb-quick-manage" onClick={() => manage("devices")}>
          <span>{summary.connected > 0 ? `已连接 ${summary.connected} 台手机` : "管理设备"}</span>
          <span className="mb-quick-action">设备与权限<Icon name="chevronRight" size={14} /></span>
        </button>
        <button type="button" className="mb-quick-manage mb-quick-more" onClick={() => manage("options")}>
          <span>连接选项</span><Icon name="settings" size={14} />
        </button>
      </div>
    </div>,
    document.body
  );
}
