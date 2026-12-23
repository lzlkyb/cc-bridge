import { invoke } from "./tauri";

/**
 * 手机连接：与 Rust 侧 `mobile` 模块的契约（类型 + 命令）和给界面用的纯函数。
 *
 * 类型与 `mobile::runtime::MobileStatus` 一一对应（serde camelCase），字段名不要单边改。
 * 改了那边的手记得同步这里——IPC 边界没有类型帮着守。
 */

/** 二维码指向的入口（`mobile::pair::QrKind`）。 */
export type MobileQrKind = "lan" | "tunnel";

export interface MobileQrInfo {
  /** 二维码内容：`<入口>/pair/#code=<码>`。 */
  url: string;
  kind: MobileQrKind;
  expiresAtMs: number;
}

export type MobilePermission = "approve" | "read";

export interface MobileDevice {
  id: string;
  name: string;
  permission: string;
  createdAtMs: number;
  /** 最近一次活动；`null` = 配了对但从没用过。十分钟才落一次盘，不能当在线依据。 */
  lastSeenMs: number | null;
  lastEntry: string | null;
  /** 隧道域名变过之后没再出现过：要重扫。 */
  needsRescan: boolean;
  /** 在固定地址上配的对，此刻正用备用地址：恢复后自动可用。 */
  waitsRelay: boolean;
  /** 此刻在线（最近半分钟内带着有效令牌来过）。 */
  connected: boolean;
}

export type MobileFirewallState = "allowed" | "blocked" | "unknown" | "off" | "unsupported";

export interface MobileLanStatus {
  port: number;
  /** 手机可以用的直连地址，最可能连得上的排第一。 */
  urls: string[];
  firewall: MobileFirewallState;
}

/** 外网入口此刻的状态（`mobile::tunnel::TunnelState`）。 */
export type MobileTunnelState = "connecting" | "verifying" | "ready" | "retry";

export interface MobileTunnelStatus {
  state: MobileTunnelState;
  /** 外网主机名；`verifying` 与 `ready` 时有。 */
  host: string | null;
  /** 这条隧道确认可用的时刻；只有 `ready` 时有。 */
  readyAtMs: number | null;
  /** 下一轮重试或再次确认的时刻；`retry` 时为 `null` = 已停止自动重试，`verifying` 等下一轮确认时有。 */
  retryAtMs: number | null;
  /** 已经连续失败（或校验失败）几次。 */
  attempt: number;
  /** 最近一次失败的原因。 */
  lastError: string | null;
}

export interface MobileStatus {
  /** 中转服务器那条的状态；`null` = 手机连接没开。`tunnel` 是此刻给手机用的那条，可能是备用地址。 */
  relay: MobileTunnelStatus | null;
  /** 用户开关（已落盘，下次启动恢复）。 */
  enabled: boolean;
  /** 现在有没有监听在跑。开了开关但端口被占时会是 `enabled && !running`。 */
  running: boolean;
  /** `null` = 局域网直连没开或没起来。 */
  lan: MobileLanStatus | null;
  /** 外网入口的状态；`null` = 手机连接没开。 */
  tunnel: MobileTunnelStatus | null;
  /** 当前手里那张配对码；过期或还没出过时为 `null`。 */
  qr: MobileQrInfo | null;
  devices: MobileDevice[];
  defaultPermission: string;
  lanEnabled: boolean;
  lastError: string | null;
}

/** Rust 在配对、撤销、入口起停之后发的事件名。 */
export const MOBILE_CHANGED_EVENT = "mobile:changed";
/** 面板打开时的状态轮询间隔，与手机页一致。 */
export const MOBILE_POLL_MS = 5000;

export const mobileApi = {
  status: () => invoke<MobileStatus>("mobile_status"),
  enable: () => invoke<MobileStatus>("mobile_enable"),
  disable: () => invoke<void>("mobile_disable"),
  /** 出一张二维码。多网卡时可以用 `lanUrl` 指定编码哪个地址（必须是快照里列出来的）。 */
  pairCode: (force: boolean, lanUrl?: string) => invoke<MobileQrInfo>("mobile_pair_code", { force, lanUrl }),
  /** 外网入口在等重试时立刻重新申请；点得太密会报错说明还要等几秒。 */
  retryTunnel: () => invoke<void>("mobile_retry_tunnel"),
  setLanEnabled: (enabled: boolean) => invoke<MobileStatus>("mobile_set_lan_enabled", { enabled }),
  setDefaultPermission: (permission: MobilePermission) =>
    invoke<void>("mobile_set_default_permission", { permission }),
  revokeDevice: (deviceId: string) => invoke<void>("mobile_device_revoke", { deviceId }),
  setDevicePermission: (deviceId: string, permission: MobilePermission) =>
    invoke<void>("mobile_device_set_permission", { deviceId, permission }),
  checkFirewall: () => invoke<MobileStatus>("mobile_firewall_check"),
  openFirewall: () => invoke<MobileStatus>("mobile_open_firewall"),
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type MobileTone = "" | "ok" | "warn" | "bad";

export interface MobileSummary {
  text: string;
  tone: MobileTone;
  /** 此刻在线的手机数。 */
  connected: number;
}

/**
 * 入口按钮、快捷浮层标题、抽屉顶部共用的一句话状态。
 *
 * 先说「有没有手机连着」，再说「入口能不能用」，最后才是等人扫码——
 * 最要紧的事排最前，免得出问题时标题上还写着「等待扫码」。
 * `error` 是最近一次读取失败的原因：读不到快照时标题要照实说，不能停在「读取状态中」。
 */
export function summarizeMobile(status: MobileStatus | null, error: string | null = null): MobileSummary {
  if (!status) {
    return error ? { text: "读取失败", tone: "bad", connected: 0 } : { text: "读取状态中", tone: "", connected: 0 };
  }
  const connected = status.devices.filter((device) => device.connected).length;
  if (!status.enabled) return { text: "未开启", tone: "", connected: 0 };
  if (!status.running) return { text: "入口没有启动", tone: "bad", connected: 0 };
  if (connected > 0) return { text: `${connected} 台手机已连接`, tone: "ok", connected };
  if (qrTarget(status) === null) {
    const block = entranceBlock(status);
    return { text: block.title, tone: block.tone, connected };
  }
  if (onBackup(status)) return { text: "正在用备用地址", tone: "warn", connected };
  if (status.devices.some((device) => device.needsRescan)) {
    return { text: "手机需重新扫码", tone: "warn", connected };
  }
  if (status.lan?.firewall === "blocked") return { text: "防火墙未放行", tone: "warn", connected };
  return { text: "等待扫码", tone: "", connected };
}

/**
 * 二维码此刻能把手机带到哪个入口：外网地址确认可用就是外网（哪个网络都扫得开），
 * 否则是局域网直连；正在确认外网地址能否访问时不出二维码——那个地址可能还没生效，
 * 扫了只会得到解析失败。两个入口都没有时为 `null`。
 */
export function qrTarget(status: MobileStatus): MobileQrKind | null {
  if (!status.enabled || !status.running) return null;
  if (status.tunnel?.state === "ready") return "tunnel";
  if (status.tunnel?.state === "verifying") return null;
  return status.lan ? "lan" : null;
}

export interface MobileEntranceBlock {
  title: string;
  text: string;
  tone: MobileTone;
}

/** 「约 45 秒后自动重试」「约 5 分钟后自动重试」。快照五秒才刷一次，不做逐秒倒计时。 */
export function retryHint(tunnel: MobileTunnelStatus, now: number): string {
  if (tunnel.retryAtMs === null) return "已停止自动重试";
  const seconds = Math.ceil(Math.max(0, tunnel.retryAtMs - now) / 1000);
  return `约 ${seconds < 90 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`}后自动重试`;
}

/**
 * 出不了二维码时卡在哪：入口按钮、浮层标题、抽屉里的说明块共用这一份判断，
 * 三处说的必须是同一件事。
 */
export function entranceBlock(status: MobileStatus, now = Date.now()): MobileEntranceBlock {
  if (!status.enabled) return { title: "未开启", text: "", tone: "" };
  if (!status.running) return { title: "入口没有启动", text: status.lastError ?? "可能是端口被占用。", tone: "bad" };
  if (status.lanEnabled && !status.lan) {
    return {
      title: "局域网直连没有启动",
      text: status.lastError ?? "没有找到可用的局域网地址。",
      tone: "bad",
    };
  }
  const fallback = "同一 Wi‑Fi 下也可以开启「允许同一网络直连」。";
  switch (status.tunnel?.state) {
    case "connecting":
      return { title: "外网入口正在建立", text: `建好后手机在任何网络下都能扫码；${fallback}`, tone: "" };
    case "verifying":
      return {
        title: "外网地址还在生效",
        text: `${status.tunnel.lastError ?? "正在确认这个地址能不能访问到手机入口"}，稍候会自动确认；${fallback}`,
        tone: "",
      };
    case "retry":
      return {
        title: status.tunnel.retryAtMs === null ? "外网入口连不上" : "外网入口稍后再试",
        text: `${status.tunnel.lastError ?? "联系不上 Cloudflare"}，${retryHint(status.tunnel, now)}；${fallback}`,
        tone: "bad",
      };
    default:
      return {
        title: "没有可用的入口",
        text: "没有外网隧道时，需要开启「允许同一网络直连」，同一 Wi‑Fi 下的手机才能扫码连接。",
        tone: "warn",
      };
  }
}

/**
 * 设备列表的显示顺序：在线的最前，其次是要重扫的（用户此刻要处理它），
 * 其余按上次活动倒序。服务端只按 `last_seen` 排，而它是十分钟才落一次盘的。
 */
export function sortDevices(devices: readonly MobileDevice[]): MobileDevice[] {
  const rank = (device: MobileDevice) => (device.connected ? 0 : device.needsRescan ? 1 : 2);
  return [...devices].sort(
    (a, b) => rank(a) - rank(b) || (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0)
  );
}

/** 此刻给手机用的是不是中转服务器的固定地址。 */
export function onRelay(status: MobileStatus): boolean {
  return status.tunnel?.state === "ready" && !!status.relay && status.tunnel.host === status.relay.host;
}

/** 中转服务器用不了，此刻用的是 Cloudflare 备用地址。 */
export function onBackup(status: MobileStatus): boolean {
  return status.tunnel?.state === "ready" && !!status.relay && !onRelay(status);
}

/** 中转服务器此刻怎么样：当前入口、扫码浮层、诊断页共用这一句。 */
export function relayLine(status: MobileStatus): { text: string; tone: MobileTone; note: string } | null {
  const relay = status.relay;
  if (!relay || !status.enabled) return null;
  if (onRelay(status)) return { text: "已连接", tone: "ok", note: "" };
  if (relay.state === "ready") return { text: "已恢复", tone: "ok", note: "中转服务器已恢复，稳定 1 分钟后切回固定地址。" };
  if (!relay.lastError) return { text: "正在连接…", tone: "", note: "" };
  const reason = relay.lastError;
  return {
    text: "暂时用不了",
    tone: "warn",
    note: onBackup(status) ? `${reason}，正在用备用地址，恢复后自动切回。` : `${reason}，正在自动重试。`,
  };
}

/** 现在有没有一个手机够得着的入口可以出二维码。 */
export function hasEntrance(status: MobileStatus): boolean {
  return qrTarget(status) !== null;
}

/**
 * 从二维码内容里取出入口地址（`http://10.0.7.191:7825/pair/#code=…` → `http://10.0.7.191:7825`）。
 * 认不出来时返回空串。
 */
export function qrBaseUrl(url: string): string {
  const at = url.indexOf("/pair/");
  return at > 0 ? url.slice(0, at) : "";
}

/**
 * 二维码下面那句「这个码在哪种网络下扫得开」。外网入口可用时哪个网络都行；
 * 它还在建立、或起不来时，码只能走局域网，要说清楚。
 */
export function entranceNote(status: MobileStatus): string {
  if (onRelay(status)) return "固定地址已就绪：手机在任何网络下都能扫码。";
  if (onBackup(status)) return `${relayLine(status)?.note ?? ""}之前配对的手机到时自动可用，急用就扫这个码。`;
  if (status.tunnel?.state === "ready") return "外网入口已就绪：手机在任何网络下都能扫码。";
  if (!status.lan) return "没有可用的入口：请开启「允许同一网络直连」。";
  if (status.tunnel?.state === "connecting") return "外网入口正在建立；现在扫码仅同一网络可用。";
  if (status.tunnel?.state === "verifying") return "外网地址还在生效；现在扫码仅同一网络可用。";
  if (status.tunnel?.state === "retry" && status.tunnel.retryAtMs === null)
    return "外网入口连不上，已停止自动重试，可到「连接诊断」里重试；现在扫码仅同一网络可用。";
  if (status.tunnel?.state === "retry") return "外网入口暂时连不上，会自动重试；已配对的手机可以先切到同一网络直连。";
  return "当前仅同一网络可用：手机需与电脑连同一个 Wi‑Fi。";
}

/**
 * 诊断页「外网入口」那一行的值。`now` 只用来算「多久后重试」——快照五秒才刷一次，
 * 所以只给到「约 N 秒」，不做逐秒倒计时。
 */
export function tunnelLabel(tunnel: MobileTunnelStatus | null, now: number): string {
  switch (tunnel?.state) {
    case "ready":
      return `已连接 · ${tunnel.host}`;
    case "connecting":
      return tunnel.attempt > 0 ? `正在重试（第 ${tunnel.attempt + 1} 次）…` : "正在连接…";
    case "verifying": {
      const seconds = Math.ceil(Math.max(0, (tunnel.retryAtMs ?? 0) - now) / 1000);
      if (tunnel.retryAtMs === null) return `地址生效中 · ${tunnel.host ?? ""} · 正在确认能否访问…`;
      return tunnel.lastError
        ? `地址还没生效 · ${tunnel.host ?? ""} · 约 ${seconds} 秒后再次确认`
        : `正在确认外网地址能否访问…`;
    }
    case "retry":
      return `${tunnel.retryAtMs === null ? "连不上" : "稍后再试"} · ${retryHint(tunnel, now)}`;
    default:
      return "未开启";
  }
}

/** 二维码还剩几秒；已过期或没有码时为 0。 */
export function qrSecondsLeft(qr: MobileQrInfo | null, now: number): number {
  if (!qr) return 0;
  return Math.max(0, Math.ceil((qr.expiresAtMs - now) / 1000));
}

/** 「刚刚 / 5 分钟前 / 3 小时前 / 2 天前」；从没用过时返回 `idleText`。 */
export function relativeTime(ms: number | null, now: number, idleText = "从未使用"): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return idleText;
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 60) return "刚刚活跃";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前活跃`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前活跃`;
  return `${Math.floor(seconds / 86400)} 天前活跃`;
}

/** 设备行下面那句说明。要重扫的排最前：那是用户此刻要做的事。 */
export function deviceActivity(device: MobileDevice, now: number): string {
  if (device.waitsRelay && !device.connected) return "切回固定地址后自动可用 · 急用可重新扫码";
  if (device.needsRescan) return "入口已更换 · 需重新扫码";
  if (device.connected) return "刚刚活跃";
  return relativeTime(device.lastSeenMs, now, "配对后还没有打开过");
}

export function permissionLabel(permission: string): string {
  if (permission === "approve") return "终端控制与文件上传";
  if (permission === "read") return "只读：终端、记录与文件";
  return permission;
}

export function firewallLabel(state: MobileFirewallState): string {
  switch (state) {
    case "allowed":
      return "已放行";
    case "blocked":
      return "未放行 · 手机连不上";
    case "off":
      return "防火墙已关闭，不需要规则";
    case "unsupported":
      return "这个系统不按端口管理";
    default:
      return "无法确认";
  }
}

/** 地址去掉协议给人看（`http://10.0.7.191:7825` → `10.0.7.191:7825`）；读不懂就原样返回。 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
