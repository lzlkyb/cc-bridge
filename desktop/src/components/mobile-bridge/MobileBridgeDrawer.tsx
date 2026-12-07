import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { useEscapeToClose } from "../../hooks/useEscapeToClose";
import { useSidebarEdge } from "../../hooks/useSidebarPopover";
import { mobileApi, summarizeMobile } from "../../lib/mobileBridge";
import { toast } from "../ui/toast";
import { runMobileAction, useMobileBridgeUi, type MobileDrawerTab } from "./context";
import { DiagnosticsTab } from "./DiagnosticsTab";
import { DevicesTab } from "./DevicesTab";
import { PhoneIcon } from "./icons";
import { PairTab } from "./PairTab";

const TABS: ReadonlyArray<readonly [MobileDrawerTab, string]> = [
  ["devices", "已配对设备"],
  ["options", "连接选项"],
  ["diagnostics", "连接诊断"],
];

/**
 * 管理抽屉：窗口右侧留边的独立面板，不压住侧栏。
 * 它是非模态的——开着的时候页面照常可用；关掉它连接照常继续，只有「停止手机连接」才断。
 */
export function MobileBridgeDrawer({
  anchorRef,
  tab,
  onClose,
  closing = false,
}: {
  anchorRef: RefObject<HTMLElement>;
  tab: MobileDrawerTab;
  onClose: () => void;
  closing?: boolean;
}) {
  const { status, error, manage } = useMobileBridgeUi();
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const edge = useSidebarEdge(anchorRef, true);
  const panel = useRef<HTMLElement>(null);
  const enabled = !!status?.enabled;
  const summary = summarizeMobile(status, error);

  // 打开时把焦点交给选中的标签页：抽屉是从别处（浮层里的按钮）进来的，焦点还留在原处。
  useLayoutEffect(() => {
    panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [tab]);
  useLayoutEffect(() => { if (panel.current) panel.current.inert = closing; }, [closing]);

  const dismiss = useCallback(() => {
    onClose();
    anchorRef.current?.focus();
  }, [onClose, anchorRef]);
  useEscapeToClose(!closing, panel, dismiss);

  /** 焦点所在的按钮消失后（停止、撤销），把焦点接回标签页，别让它掉到页面主体上。 */
  const refocus = () => {
    panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  };

  const stop = async () => {
    setStopping(true);
    if (await runMobileAction(() => mobileApi.disable(), "停止失败")) {
      toast("手机连接已停止，远端任务不受影响");
    }
    setStopping(false);
    setConfirmStop(false);
    refocus();
  };

  /** 左右方向键与首尾键在标签之间移动，焦点跟着走。 */
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = TABS.findIndex(([id]) => id === tab);
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (index + TABS.length - 1) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else return;
    event.preventDefault();
    const target = TABS[next][0];
    manage(target);
    document.getElementById(`mobile-tab-${target}`)?.focus();
  };

  const deviceCount = status?.devices.length ?? 0;

  return createPortal(
    <aside
      ref={panel}
      className="mb-drawer modal-surface"
      id="mobile-management-panel"
      style={{ maxWidth: edge === undefined ? "calc(100vw - 24px)" : `max(240px, calc(100vw - ${edge + 24}px))` }}
      data-state={closing ? "closing" : "open"}
      aria-hidden={closing || undefined}
      aria-label="手机连接面板"
    >
      <div className="mb-drawer-head">
        <div className="mb-heading">
          <span className="title-chip">
            <PhoneIcon />
          </span>
          <div>
            <h2>手机连接</h2>
            <p>管理已配对设备与访问权限</p>
          </div>
        </div>
        <Button
          size="icon"
          variant="ghost"
          aria-label="关闭手机连接面板"
          title="关闭面板，连接仍保留"
          onClick={dismiss}
        >
          <Icon name="close" size={18} />
        </Button>
      </div>
      <div className="mb-tabs" role="tablist" aria-label="手机连接设置">
        {TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`mobile-tab-${id}`}
            aria-controls={`mobile-panel-${id}`}
            aria-selected={tab === id}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => manage(id)}
            onKeyDown={onTabKey}
          >
            {id === "devices" && deviceCount > 0 ? `${label} · ${deviceCount}` : label}
          </button>
        ))}
      </div>
      <div
        className="mb-drawer-scroll"
        role="tabpanel"
        id={`mobile-panel-${tab}`}
        aria-labelledby={`mobile-tab-${tab}`}
        tabIndex={0}
      >
        <div className="mb-link-summary">
          <span
            className={`mb-status ${summary.tone === "ok" ? "is-good" : summary.tone === "warn" ? "is-warn" : summary.tone === "bad" ? "is-bad" : ""}`}
          >
            <span className="mb-dot" />
            {summary.text}
          </span>
          <Button variant="outline" size="sm" onClick={() => manage("pair")}>添加手机</Button>
        </div>
        {tab === "options" && <PairTab />}
        {tab === "devices" && <DevicesTab />}
        {tab === "diagnostics" && <DiagnosticsTab />}
      </div>
      <div className="mb-drawer-foot">
        {confirmStop ? (
          <div className="mb-stop-confirm" role="group" aria-label="确认停止手机连接">
            <span>停止后，所有手机立即断开。</span>
            <Button size="sm" variant="ghost" onClick={() => setConfirmStop(false)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="destructive"
              isLoading={stopping}
              loadingText="停止中…"
              onClick={() => void stop()}
            >
              确认停止
            </Button>
          </div>
        ) : (
          <>
            <span className="mb-caption">
              <Icon name="info" size={14} />
              关闭此面板，连接仍会继续
            </span>
            {enabled && (
              <Button
                variant="outline"
                size="sm"
                className="mb-danger-text"
                onClick={() => setConfirmStop(true)}
              >
                <Icon name="power" size={14} />
                停止手机连接
              </Button>
            )}
          </>
        )}
      </div>
    </aside>,
    document.body
  );
}
