import * as base from "../quick-connect/mock";
import type {
  MobileDevice,
  MobileFirewallState,
  MobilePermission,
  MobileQrInfo,
  MobileStatus,
  MobileTunnelStatus,
} from "../../lib/mobileBridge";

/**
 * 正式组件自检页用的假 IPC。
 *
 * 只接管 `mobile_*` 命令和 `mobile:changed` 事件；外壳要的其余命令（status、连接列表……）
 * 原样交给连接页那份 fixture。状态全在内存里，由页面上的按钮或 `window.__mobileFixture`
 * 驱动——不监听端口、不连任何东西。出码复用、停隧道即清在线这些语义照着 Rust 侧来，
 * 但它只为自检服务，不是那份逻辑的第二实现，别拿它当行为依据。
 */

const LAN_PORT = 7825;
const CODE_TTL_MS = 60_000;
/** 假装「申请地址 + 握手」要这么久：好看到「外网入口正在建立」的样子。 */
const BRING_UP_MS = 1500;

const state = {
  enabled: false,
  running: false,
  lanEnabled: true,
  lanPort: null as number | null,
  urls: ["http://192.168.31.20:7825"],
  firewall: "allowed" as MobileFirewallState,
  defaultPermission: "approve" as MobilePermission,
  devices: [] as MobileDevice[],
  lastError: null as string | null,
  qr: null as MobileQrInfo | null,
  tunnel: null as MobileTunnelStatus | null,
  relay: null as MobileTunnelStatus | null,
  /** 每重建一次隧道换一个域名：对应真机「隧道重建后外网地址会变」。 */
  generation: 0,
  /** 模拟 IPC 整体不可用。 */
  broken: false,
};
const RELAY_HOST = "x4k9t2mw7qhd.m.example.com";
const IDLE: MobileTunnelStatus = { state: "retry", host: null, readyAtMs: null, retryAtMs: null, attempt: 0, lastError: null };
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};

const hostOf = () => `preview-${state.generation}.trycloudflare.com`;

function tunnelUp(): MobileTunnelStatus {
  state.generation += 1;
  return {
    state: "ready",
    host: hostOf(),
    readyAtMs: Date.now(),
    retryAtMs: null,
    attempt: 0,
    lastError: null,
  };
}

function snapshot(): MobileStatus {
  return {
    enabled: state.enabled,
    running: state.running,
    lan:
      state.lanPort === null
        ? null
        : { port: state.lanPort, urls: state.urls, firewall: state.firewall },
    tunnel: state.tunnel ? { ...state.tunnel } : null,
    relay: state.relay ? { ...state.relay } : null,
    qr: state.qr && state.qr.expiresAtMs > Date.now() ? { ...state.qr } : null,
    devices: state.devices.map((device) => ({ ...device })),
    defaultPermission: state.defaultPermission,
    lanEnabled: state.lanEnabled,
    lastError: state.lastError,
  };
}

const fresh = (qr: MobileQrInfo) => qr.expiresAtMs - Date.now() > 15_000;
const code = () => Math.random().toString(36).slice(2, 29);

function issueQr(base: string, kind: MobileQrInfo["kind"]): MobileQrInfo {
  state.qr = { url: `${base}/pair/#code=${code()}`, kind, expiresAtMs: Date.now() + CODE_TTL_MS };
  return { ...state.qr };
}

/** 与 Rust 侧同一个顺序：外网入口可用就编码外网地址，否则退回局域网地址；编码着同一地址的码够新就复用。 */
function issueCode(force: boolean, lanUrl?: string): MobileQrInfo {
  const current = state.qr;
  const tunnel = state.tunnel?.state === "ready" ? state.tunnel.host : null;
  if (tunnel) {
    const base = `https://${tunnel}`;
    if (!force && current?.kind === "tunnel" && current.url.startsWith(base) && fresh(current)) return { ...current };
    return issueQr(base, "tunnel");
  }
  const base = lanUrl && state.urls.includes(lanUrl) ? lanUrl : state.urls[0];
  if (!force && current?.kind === "lan" && current.url.startsWith(base) && fresh(current)) return { ...current };
  return issueQr(base, "lan");
}

export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (state.broken) throw new Error("自检：模拟 IPC 不可用");
  switch (command) {
    case "mobile_status":
      return snapshot() as T;
    case "mobile_enable":
      state.enabled = true;
      state.running = true;
      state.lanPort = state.lanEnabled ? LAN_PORT : null;
      // 先「正在建立」，一会儿才就绪——真机也是如此。
      state.tunnel = { state: "connecting", host: null, readyAtMs: null, retryAtMs: null, attempt: 0, lastError: null };
      setTimeout(() => {
        if (state.enabled && state.running && state.tunnel?.state === "connecting") {
          state.tunnel = tunnelUp();
          changed();
        }
      }, BRING_UP_MS);
      changed();
      return snapshot() as T;
    case "mobile_disable":
      state.enabled = false;
      state.running = false;
      state.lanPort = null;
      state.qr = null;
      state.tunnel = null;
      for (const device of state.devices) device.connected = false;
      changed();
      return undefined as T;
    case "mobile_pair_code":
      return issueCode(args?.force === true, args?.lanUrl as string | undefined) as T;
    case "mobile_retry_tunnel":
      state.tunnel = tunnelUp();
      changed();
      return undefined as T;
    case "mobile_set_lan_enabled":
      // 改这个开关只重起监听，隧道照跑、外网地址不变（Rust 侧也是这样）。
      state.lanEnabled = args?.enabled === true;
      state.lanPort = state.enabled && state.running && state.lanEnabled ? LAN_PORT : null;
      changed();
      return snapshot() as T;
    case "mobile_set_default_permission":
      state.defaultPermission = args?.permission as MobilePermission;
      return undefined as T;
    case "mobile_device_revoke":
      state.devices = state.devices.filter((device) => device.id !== args?.deviceId);
      changed();
      return undefined as T;
    case "mobile_device_set_permission": {
      const device = state.devices.find((item) => item.id === args?.deviceId);
      if (!device) throw new Error("设备不存在或已被撤销");
      device.permission = args?.permission as string;
      changed();
      return undefined as T;
    }
    case "mobile_firewall_check":
      return snapshot() as T;
    case "mobile_open_firewall":
      // UAC 弹窗要人点：这里停顿一下，好看到「放行中…」的样子。
      await new Promise((resolve) => setTimeout(resolve, 800));
      state.firewall = "allowed";
      changed();
      return snapshot() as T;
    default:
      return base.invoke<T>(command, args);
  }
}

export const invokeOrToast = invoke;

export async function listen(event: string, handler: () => void) {
  if (event === "mobile:changed") {
    listeners.add(handler);
    return () => listeners.delete(handler);
  }
  return base.listen(event, handler);
}

function device(id: string, name: string, connected: boolean, permission: MobilePermission = "approve"): MobileDevice {
  return {
    id,
    name,
    permission,
    createdAtMs: Date.now() - 86_400_000,
    lastSeenMs: connected ? Date.now() : Date.now() - 42 * 60_000,
    lastEntry: "lan",
    needsRescan: false,
    waitsRelay: false,
    connected,
  };
}

export type FixtureScenario =
  | "relay-ready" | "relay-backup" | "relay-back" | "relay-quota" | "off" | "ready" | "firewall" | "devices" | "multi" | "lan-off" | "lan-failed" | "tunnel-connecting" | "tunnel-verifying" | "tunnel-retry" | "stuck" | "broken";

/** 页面工具条与浏览器控制台共用的开关：`window.__mobileFixture.scenario("firewall")`。 */
export const fixture = {
  scenario(name: FixtureScenario) {
    Object.assign(state, {
      enabled: name !== "off",
      running: name !== "off" && name !== "stuck",
      lanEnabled: name !== "lan-off" && name !== "tunnel-connecting" && name !== "tunnel-retry",
      lanPort: null as number | null,
      urls: ["http://192.168.31.20:7825"],
      firewall: "allowed" as MobileFirewallState,
      devices: [] as MobileDevice[],
      lastError: null as string | null,
      qr: null as MobileQrInfo | null,
      tunnel: null as MobileTunnelStatus | null,
      relay: null as MobileTunnelStatus | null,
      broken: name === "broken",
    });
    if (state.enabled && state.running) state.tunnel = tunnelUp();
    if (state.enabled && state.running && state.lanEnabled && name !== "lan-failed") {
      state.lanPort = LAN_PORT;
    }
    if (name === "firewall") state.firewall = "blocked";
    if (name === "multi") state.urls = ["http://10.0.7.191:7825", "http://192.168.31.20:7825"];
    if (name === "devices") {
      state.devices = [
        device("d2", "Android · Chrome", false, "read"),
        device("d1", "iPhone · Safari", true),
      ];
      // 这台是经外网入口配对的：隧道一换域名它就要重扫。
      state.devices[1].lastEntry = "tunnel";
    }
    if (name.startsWith("relay-")) {
      state.lanPort = null;
      state.lanEnabled = false;
      state.devices = [device("d1", "iPhone · Safari", name === "relay-ready"), device("d2", "Android · Chrome", false, "read")];
      const ready: MobileTunnelStatus = { ...IDLE, state: "ready", host: RELAY_HOST, readyAtMs: Date.now() };
      if (name === "relay-ready") { state.relay = ready; state.tunnel = { ...ready }; }
      if (name === "relay-back") state.relay = ready;
      if (name === "relay-backup") state.relay = { ...IDLE, attempt: 4, retryAtMs: Date.now() + 30_000, lastError: "连不上中转服务器" };
      if (name === "relay-quota") state.relay = { ...IDLE, attempt: 4, retryAtMs: Date.now() + 30_000, lastError: "本月中转流量已用完（下月恢复）" };
      if (name !== "relay-ready") for (const item of state.devices) Object.assign(item, { waitsRelay: true, lastEntry: "tunnel" });
    }
    if (name === "lan-failed") {
      state.lastError = "局域网直连没有启动：0.0.0.0 上从 7825 起 8 个端口都无法监听：由于目标计算机积极拒绝，无法连接。(os error 10048)";
    }
    if (name === "stuck") {
      state.lastError = "手机入口没有启动：127.0.0.1 上从 7824 起 8 个端口都无法监听：通常每个套接字地址只允许使用一次。(os error 10048)";
    }
    if (name === "tunnel-connecting") {
      state.tunnel = { state: "connecting", host: null, readyAtMs: null, retryAtMs: null, attempt: 0, lastError: null };
    }
    if (name === "tunnel-verifying") {
      state.tunnel = {
        state: "verifying",
        host: hostOf(),
        readyAtMs: null,
        retryAtMs: Date.now() + 9_000,
        attempt: 1,
        lastError: "域名解析失败（DNS 查不到这个地址）",
      };
    }
    if (name === "tunnel-retry") {
      state.tunnel = {
        state: "retry",
        host: null,
        readyAtMs: null,
        retryAtMs: Date.now() + 45_000,
        attempt: 3,
        lastError: "连不上 Cloudflare 的接入点（需要放行 UDP 7844），请检查网络",
      };
    }
    changed();
  },
  /** 一台手机完成了配对，此刻在线。 */
  pair(name = "iPhone · Safari", permission: MobilePermission = "approve") {
    const id = `d${Date.now()}`;
    state.devices = [device(id, name, true, permission), ...state.devices];
    changed();
    return id;
  },
  online(id: string, value: boolean) {
    const target = state.devices.find((item) => item.id === id);
    if (target) target.connected = value;
    changed();
  },
  /** 隧道死了（库的重连预算用完）：退回重试，二维码改走局域网地址。 */
  tunnelDown() {
    if (!state.tunnel) return;
    state.tunnel = {
      state: "retry",
      host: null,
      readyAtMs: null,
      retryAtMs: Date.now() + 45_000,
      attempt: 1,
      lastError: "外网入口已断开，正在重连",
    };
    // 经外网入口配对的手机此刻找不回这个源了：要重扫。
    for (const device of state.devices) if (device.lastEntry === "tunnel") device.needsRescan = true;
    changed();
  },
  /** 重试成功：换了一个新域名。 */
  tunnelUp() {
    if (!state.enabled || !state.running) return;
    state.tunnel = tunnelUp();
    changed();
  },
  snapshot,
};

declare global {
  interface Window {
    __mobileFixture?: typeof fixture;
  }
}
