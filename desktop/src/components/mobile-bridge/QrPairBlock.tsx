import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { toast } from "../ui/toast";
import {
  errorMessage,
  mobileApi,
  qrSecondsLeft,
  qrTarget,
  retryHint,
  type MobileQrInfo,
  type MobileStatus,
} from "../../lib/mobileBridge";
import { QrAddressSelect } from "./QrAddressSelect";
import { QrCode } from "./QrCode";

/**
 * 配对二维码：出码、倒计时、到点自动换新。
 *
 * 码只活 60 秒，这是定死的规矩（方案 §十四）；但「过期了要回电脑点一下刷新」是多出来的一步，
 * 所以浮层开着的时候到点就自动换——用户看到的永远是能扫的码。
 * 另外两个换码时机：入口地址变了（码里写着地址），有新设备配对成功（那张码已经用掉了）。
 */
export function QrPairBlock({ status, compact = false, active = true }: { status: MobileStatus; compact?: boolean; active?: boolean }) {
  const [{ qr, error, busy }, setRequest] = useState<{ qr: MobileQrInfo | null; error: string | null; busy: boolean }>({ qr: status.qr, error: null, busy: false });
  const [now, setNow] = useState(() => Date.now());
  const renewing = useRef(false);
  const pending = useRef<boolean | null>(null);
  const generation = useRef(0);
  const enabled = useRef(active);
  enabled.current = active;
  const [visible, setVisible] = useState(() => !document.hidden);
  /** 用户在多网卡里选定的地址；`undefined` = 用排第一的。 */
  const chosen = useRef<string | undefined>(undefined);
  // 二维码编码的是外网主机名，没有隧道时才是局域网地址列表；换了隧道、换了网络，码都得跟着换。
  const entrance = qrTarget(status);
  const address = entrance === "tunnel" ? `https://${status.tunnel?.host}` : (status.lan?.urls.join("|") ?? "");
  const previous = useRef({ address, paired: status.devices.length });

  const renew = useCallback(async function renewCode(force: boolean): Promise<void> {
    if (!enabled.current || document.hidden) return;
    if (force) generation.current += 1;
    if (renewing.current) {
      // 切网卡、换入口恰好发生在出码中：合并成最后一次请求，不能丢掉新地址。
      pending.current = force || pending.current === true;
      return;
    }
    const started = generation.current;
    renewing.current = true;
    setRequest((previous) => ({ ...previous, busy: true, error: null }));
    try {
      const next = await mobileApi.pairCode(force, chosen.current);
      if (started === generation.current) { setRequest((previous) => ({ ...previous, qr: next })); setNow(Date.now()); }
    } catch (e) {
      if (started === generation.current) setRequest((previous) => ({ ...previous, error: errorMessage(e) }));
    } finally {
      renewing.current = false;
      if (enabled.current) setRequest((previous) => ({ ...previous, busy: false }));
      const next = pending.current;
      pending.current = null;
      if (next !== null) void renewCode(next);
    }
  }, []);

  useEffect(() => {
    enabled.current = active;
    const onVisibility = () => { setVisible(!document.hidden); setNow(Date.now()); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      enabled.current = false;
      pending.current = null;
      generation.current += 1;
    };
  }, [active]);

  // 恢复前台时以绝对时间检查，不在后台持续续码。
  useEffect(() => {
    if (!active || !visible) return;
    void renew(false);
  }, [active, visible, renew]);

  // 地址列表变了（换了网络、重启入口、端口顺延）：之前选的可能已经不在，手里的码也指向旧地址。
  useEffect(() => {
    if (previous.current.address !== address) {
      previous.current.address = address;
      chosen.current = undefined;
      void renew(true);
    }
  }, [address, renew]);

  // 有新设备配对成功：那张码已经用掉了，立刻换新，免得下一台手机扫到一张废码。
  useEffect(() => {
    if (status.devices.length > previous.current.paired) void renew(true);
    previous.current.paired = status.devices.length;
  }, [status.devices.length, renew]);

  const seconds = qrSecondsLeft(qr, now);
  const expired = seconds === 0;
  // 每秒画一次倒计时；到点停表并换码。一张码最多走 60 次。
  useEffect(() => {
    if (!qr || expired || !active || !visible || error) return;
    const expires = qr.expiresAtMs;
    const timer = window.setInterval(() => {
      const left = expires - Date.now();
      setNow(Date.now());
      if (left <= 0) void renew(true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [qr, expired, renew, active, visible, error]);

  const waiting = expired && !error;
  // 出不了码是因为外网入口没起来：原因与剩余时间取实时状态，不用出码那一刻的报错。
  // 此时手里没过期的旧码也指向失效的地址，一并盖住。
  const retrying = error && status.tunnel?.state === "retry" ? status.tunnel : null;
  const connecting = Boolean(error) && status.tunnel?.state === "connecting";
  const covered = expired || retrying !== null || connecting;
  const retry = () => {
    if (!retrying) return void renew(true);
    // 申请成功后入口地址会变，上面的 effect 会自动换码。
    mobileApi.retryTunnel().catch((e: unknown) => toast(errorMessage(e), "warning"));
  };
  return (
    <div className={compact ? "mb-qr-column mb-quick-qr" : "mb-qr-column"}>
      <div className={`mb-qr ${covered ? "is-expired" : ""}`}>
        {qr && <QrCode value={qr.url} />}
        {covered && (
          <div className="mb-qr-expired">
            <Icon name={error && !connecting ? "alertTriangle" : "clock"} size={24} />
            <b>
              {connecting ? "正在申请外网地址…" : retrying ? "外网入口暂时连不上" : error ? "二维码没有更新" : "正在更新二维码…"}
            </b>
            {error && !connecting && (
              <p className="mb-qr-error">
                {retrying ? `${retrying.lastError ?? "联系不上 Cloudflare"}，${retryHint(retrying, Date.now())}` : error}
              </p>
            )}
            {error && !connecting && (
              <Button size="sm" onClick={retry}>
                重试
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="mb-qr-meta">
        <span aria-live="off">
          {connecting ? "正在申请…" : error ? "更新失败" : waiting ? "正在更新…" : `${seconds} 秒后更新`}
        </span>
        <Button
          size="sm"
          variant="ghost"
          aria-label="刷新配对二维码"
          disabled={busy}
          onClick={() => void renew(true)}
        >
          <Icon name="refresh" size={13} />
          刷新
        </Button>
      </div>
      <small>微信扫码后，点右上角菜单选择「在浏览器中打开」；iPhone 也可以用系统相机扫码。</small>
      <small>扫码打不开时，可让手机切换 Wi‑Fi 或移动网络后重新扫码。</small>
      {!compact && <small>二维码每分钟自动更新</small>}
      {entrance === "lan" && status.lan && status.lan.urls.length > 1 && (
        <details className="mb-qr-networks">
        <summary>其他网络地址</summary>
        <QrAddressSelect
          key={address}
          urls={status.lan.urls}
          onPick={(url) => {
            chosen.current = url;
            void renew(true);
          }}
        />
        </details>
      )}
    </div>
  );
}
