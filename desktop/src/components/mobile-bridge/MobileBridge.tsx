import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMobileBridge } from "../../hooks/useMobileBridge";
import { permissionLabel, summarizeMobile } from "../../lib/mobileBridge";
import { toast } from "../ui/toast";
import { MobileBridgeContext, type MobileBridgeUi, type MobileDrawerTab } from "./context";
import { QrIcon } from "./icons";
import { MobileBridgeDrawer } from "./MobileBridgeDrawer";
import { MobileQuickPanel } from "./MobileQuickPanel";

/**
 * 「手机连接」：挂在侧栏底部的工具（入口按钮 + 快捷浮层 + 管理抽屉）。
 *
 * 点入口弹快捷浮层（二维码）；「管理设备与权限」进抽屉。两者互斥：开一个关另一个。
 * 它常驻挂载，所以配对成功、设备撤销这些变化即使面板关着也能收到并提示。
 * 起停连接的只有总开关；关浮层、关抽屉都不碰监听。
 */
export function MobileBridge({ collapsed }: { collapsed: boolean }) {
  const [quickOpen, setQuickOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<MobileDrawerTab>("pair");
  const trigger = useRef<HTMLButtonElement>(null);
  const { status, error, refresh, setStatus } = useMobileBridge(quickOpen || drawerOpen);
  const summary = summarizeMobile(status, error);

  // 新设备配对成功要弹一条通知：这个入口没有邮箱门槛，「有人连上了」得让用电脑的人看见。
  const known = useRef<string[] | null>(null);
  useEffect(() => {
    if (!status) return;
    const ids = status.devices.map((device) => device.id);
    // 第一份快照只用来认下已有的设备，不算「新连上的」。
    if (known.current) {
      for (const device of status.devices) {
        if (!known.current.includes(device.id)) {
          toast(`${device.name} 已确认连接：${permissionLabel(device.permission)}`, "success");
        }
      }
    }
    known.current = ids;
  }, [status]);

  const manage = useCallback((tab: MobileDrawerTab) => {
    setDrawerTab(tab);
    setQuickOpen(false);
    setDrawerOpen(true);
  }, []);
  const closeQuick = useCallback(() => setQuickOpen(false), []);
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    trigger.current?.focus();
  }, []);

  const ui = useMemo<MobileBridgeUi>(
    () => ({ status, error, refresh, setStatus, manage }),
    [status, error, refresh, setStatus, manage]
  );

  const tone = summary.tone === "ok" ? "is-good" : summary.tone === "warn" ? "is-warn" : "";
  return (
    <MobileBridgeContext.Provider value={ui}>
      <button
        ref={trigger}
        type="button"
        className="app-side-item mb-sidebar-entry"
        aria-label="手机连接"
        title={collapsed ? `手机连接 · ${summary.text}` : undefined}
        aria-expanded={quickOpen}
        aria-controls={quickOpen ? "mobile-quick-panel" : undefined}
        aria-haspopup="dialog"
        onClick={() => {
          // 抽屉开着时点入口：收起抽屉、弹出浮层（与设计稿一致）。
          setDrawerOpen(false);
          setQuickOpen((open) => !open);
        }}
      >
        <QrIcon />
        <span className="app-side-label">手机连接</span>
        {status?.enabled && (
          <span className={`mb-sidebar-indicator ${tone}`} aria-label={summary.text}>
            {summary.connected > 0 ? summary.connected : <span className="mb-dot" />}
          </span>
        )}
      </button>
      {quickOpen && <MobileQuickPanel anchorRef={trigger} onClose={closeQuick} />}
      {drawerOpen && <MobileBridgeDrawer anchorRef={trigger} tab={drawerTab} onClose={closeDrawer} />}
    </MobileBridgeContext.Provider>
  );
}
