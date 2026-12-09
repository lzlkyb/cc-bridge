import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMobileBridge } from "../../hooks/useMobileBridge";
import { permissionLabel, summarizeMobile } from "../../lib/mobileBridge";
import { toast } from "../ui/toast";
import { MobileBridgeContext, type MobileBridgeUi, type MobileDrawerTab } from "./context";
import { QrIcon } from "./icons";
const MobileBridgeDrawer = lazy(() => import("./MobileBridgeDrawer").then((module) => ({ default: module.MobileBridgeDrawer })));
const MobileQuickPanel = lazy(() => import("./MobileQuickPanel").then((module) => ({ default: module.MobileQuickPanel })));

/**
 * 「手机连接」：挂在侧栏底部的工具（入口按钮 + 快捷浮层 + 管理抽屉）。
 *
 * 点入口弹快捷浮层（二维码）；「管理设备与权限」进抽屉。两者互斥：开一个关另一个。
 * 它常驻挂载，所以配对成功、设备撤销这些变化即使面板关着也能收到并提示。
 * 起停连接的只有总开关；关浮层、关抽屉都不碰监听。
 */
export function MobileBridge({ collapsed, hidden = false }: { collapsed: boolean; hidden?: boolean }) {
  const [surface, setSurface] = useState<"quick" | "drawer" | null>(null);
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<number>();
  const [drawerTab, setDrawerTab] = useState<MobileDrawerTab>("devices");
  const trigger = useRef<HTMLButtonElement>(null);
  const { status, error, refresh, setStatus } = useMobileBridge(!hidden && surface !== null && !closing);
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

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  useEffect(() => {
    if (!hidden) return;
    // Keep the connection hook mounted, but never reopen a stale surface on return.
    window.clearTimeout(closeTimer.current);
    setSurface(null);
    setClosing(false);
  }, [hidden]);

  const manage = useCallback((tab: MobileDrawerTab) => {
    window.clearTimeout(closeTimer.current);
    setClosing(false);
    setDrawerTab(tab);
    // 扫码只有一个入口，管理页里的“添加手机”也回到同一浮层。
    setSurface(tab === "pair" ? "quick" : "drawer");
  }, []);
  const close = useCallback((restoreFocus = true) => {
    window.clearTimeout(closeTimer.current);
    if (restoreFocus) trigger.current?.focus();
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setSurface(null);
      setClosing(false);
      return;
    }
    setClosing(true);
    // 退出态立即停止交互与二维码工作，等短淡出结束才卸载表面。
    closeTimer.current = window.setTimeout(() => { setSurface(null); setClosing(false); }, 140);
  }, []);

  const ui = useMemo<MobileBridgeUi>(
    () => ({ status, error, refresh, setStatus, manage }),
    [status, error, refresh, setStatus, manage]
  );

  const tone = summary.tone === "ok" ? "is-good" : summary.tone === "warn" ? "is-warn" : "";
  if (hidden) return null;
  return (
    <MobileBridgeContext.Provider value={ui}>
      <button
        ref={trigger}
        type="button"
        className="app-side-item mb-sidebar-entry"
        aria-label="手机连接"
        title={collapsed ? `手机连接 · ${summary.text}` : undefined}
        aria-expanded={surface !== null && !closing}
        aria-controls={surface && !closing ? surface === "quick" ? "mobile-quick-panel" : "mobile-management-panel" : undefined}
        aria-haspopup="dialog"
        onClick={() => {
          if (surface === "quick" && !closing) close();
          else manage("pair");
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
      <Suspense fallback={null}>
        {surface === "quick" && <MobileQuickPanel anchorRef={trigger} closing={closing} onClose={close} />}
        {surface === "drawer" && <MobileBridgeDrawer anchorRef={trigger} tab={drawerTab} closing={closing} onClose={close} />}
      </Suspense>
    </MobileBridgeContext.Provider>
  );
}
