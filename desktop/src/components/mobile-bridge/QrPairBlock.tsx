import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import {
  errorMessage,
  mobileApi,
  qrSecondsLeft,
  qrTarget,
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
export function QrPairBlock({ status, compact = false }: { status: MobileStatus; compact?: boolean }) {
  const [qr, setQr] = useState<MobileQrInfo | null>(status.qr);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const renewing = useRef(false);
  /** 用户在多网卡里选定的地址；`undefined` = 用排第一的。 */
  const chosen = useRef<string | undefined>(undefined);
  // 二维码编码的是外网主机名，没有隧道时才是局域网地址列表；换了隧道、换了网络，码都得跟着换。
  const entrance = qrTarget(status);
  const address = entrance === "tunnel" ? `https://${status.tunnel?.host}` : (status.lan?.urls.join("|") ?? "");
  const previous = useRef({ address, paired: status.devices.length });

  const renew = useCallback(async (force: boolean) => {
    if (renewing.current) return;
    renewing.current = true;
    setBusy(true);
    setError(null);
    try {
      setQr(await mobileApi.pairCode(force, chosen.current));
      setNow(Date.now());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      renewing.current = false;
      setBusy(false);
    }
  }, []);

  // 打开时先看服务端手里有没有一张还够用的码；不够就换新的。
  useEffect(() => {
    void renew(false);
  }, [renew]);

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
    if (!qr || expired) return;
    const expires = qr.expiresAtMs;
    const timer = window.setInterval(() => {
      const left = expires - Date.now();
      setNow(Date.now());
      if (left <= 0) void renew(true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [qr, expired, renew]);

  const waiting = expired && !error;
  return (
    <div className={compact ? "mb-qr-column mb-quick-qr" : "mb-qr-column"}>
      <div className={`mb-qr ${expired ? "is-expired" : ""}`}>
        {qr && <QrCode value={qr.url} />}
        {expired && (
          <div className="mb-qr-expired">
            <Icon name={error ? "alertTriangle" : "clock"} size={24} />
            <b>{error ? "二维码没有更新" : "正在更新二维码…"}</b>
            {error && <p className="mb-qr-error">{error}</p>}
            {error && (
              <Button size="sm" onClick={() => void renew(true)}>
                重试
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="mb-qr-meta">
        <span aria-live="off">
          {error ? "更新失败" : waiting ? "正在更新…" : `${seconds} 秒后过期`}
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
      <small>二维码每分钟自动更新</small>
      {entrance === "lan" && status.lan && status.lan.urls.length > 1 && (
        <QrAddressSelect
          key={address}
          urls={status.lan.urls}
          onPick={(url) => {
            chosen.current = url;
            void renew(true);
          }}
        />
      )}
    </div>
  );
}
