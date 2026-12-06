export type Link = "off" | "starting" | "ready" | "error" | "offline";
export type Phone = "confirm" | "sessions" | "conversation" | "device" | "revoked";
export type Scenario = "ready" | "setup" | "connected" | "expired" | "unreachable" | "offline" | "readonly" | "lanonly" | "firewall" | "empty" | "loading" | "revoked" | "handofffail";
export interface Model {
  link: Link; phone: Phone; paired: boolean; approval: "pending" | "approving" | "allowed" | "denied";
  permission: "approve" | "read"; devicePermission: "approve" | "read"; qrSeconds: number;
  version: number; entranceGeneration: number; ticket: number; pairError: string; audit: string[]; session: number;
  /** The entrance restarted under a new hostname, so this browser origin no longer holds the device token. */
  stale: boolean;
  /** Increments on every successful pairing; the desktop announces each new one. */
  pairNotice: number;
  /** The external entrance (Quick Tunnel) is up. Without it only phones on the same network can reach the bridge. */
  tunnel: boolean;
  /** “允许同一网络直连”: the LAN listener. Off and with no tunnel, there is no entrance to scan. */
  lanEnabled: boolean;
  /** The firewall is on and does not let the LAN port in: same-network phones time out. */
  lanBlocked: boolean;
  /** Which entrance the phone browser is opened on. The QR carries the tunnel URL whenever one exists. */
  origin: "lan" | "tunnel";
  sessionFeed: "ready" | "empty" | "loading";
  handoffError: string;
  updates: number;
}
export const scenarioNames: Record<Scenario, string> = { ready: "等待扫码", setup: "首次开启", connected: "已连接 · 待审批", expired: "二维码过期", unreachable: "入口不可达", offline: "电脑离线", readonly: "仅查看权限", lanonly: "仅同一网络", firewall: "防火墙未放行", empty: "暂无会话", loading: "会话加载中", revoked: "设备已撤销", handofffail: "直连切换失败" };
export function initialModel(scenario: Scenario = "ready"): Model {
  const paired = ["connected", "offline", "readonly", "empty", "loading", "handofffail"].includes(scenario);
  // LAN-only is the state before the tunnel is up (or where Quick Tunnel is unreachable).
  const lanOnly = scenario === "lanonly" || scenario === "firewall";
  return { link: scenario === "setup" ? "off" : scenario === "unreachable" ? "error" : scenario === "offline" ? "offline" : "ready",
    phone: scenario === "revoked" ? "revoked" : scenario === "handofffail" ? "device" : paired ? "sessions" : "confirm", paired, approval: "pending",
    permission: scenario === "readonly" ? "read" : "approve", devicePermission: scenario === "readonly" ? "read" : "approve",
    qrSeconds: scenario === "expired" ? 0 : 60, version: 1, entranceGeneration: 1, ticket: 1,
    pairError: scenario === "firewall" ? "联系不上电脑。请确认手机与电脑在同一网络，并在电脑上放行防火墙。" : "",
    audit: paired ? ["iPhone · Safari 已连接，设备尾号 A7F2"] : [], session: 0, stale: false, pairNotice: 0,
    tunnel: !lanOnly, lanEnabled: true, lanBlocked: scenario === "firewall" || scenario === "handofffail", origin: lanOnly ? "lan" : "tunnel",
    sessionFeed: scenario === "empty" ? "empty" : scenario === "loading" ? "loading" : "ready", updates: 0,
    handoffError: scenario === "handofffail" ? "无法连接同一网络地址，当前仍使用外网连接。请检查 Wi-Fi 与电脑防火墙。" : "" };
}
export type Action =
  | { type: "scenario"; scenario: Scenario }
  | { type: "start" | "ready" | "stop" | "tick" | "refresh" | "scan" | "revoke" | "pair" | "allow" | "deny" | "allowed" | "recover" | "logout" | "allow-port" | "handoff" | "sessions-ready" | "dismiss-handoff" | "message" }
  | { type: "permission"; value: "approve" | "read" }
  | { type: "lan"; value: boolean }
  | { type: "phone"; page: Phone } | { type: "open-session"; index: number };
// Only a paired device on the live entrance with approval rights may answer a pending request.
const canDecide = (s: Model) => s.paired && !s.stale && s.link === "ready" && s.devicePermission === "approve";
// A phone can hand off to the LAN entrance only when it arrived through the tunnel and the LAN is open.
const canHandoff = (s: Model) => s.paired && !s.stale && s.link === "ready" && s.tunnel && s.lanEnabled && s.origin === "tunnel";
export function reducer(s: Model, a: Action): Model {
  switch (a.type) {
    case "scenario": return initialModel(a.scenario);
    case "permission": return { ...s, permission: a.value };
    case "start": return { ...s, link: "starting", pairError: "" };
    // The entrance lives until restart; rotating pairing credentials must not move connected phones.
    // A restarted entrance gets a new hostname, and browser storage is per-origin: a paired device
    // cannot present its token there, so it stays listed but has to scan and confirm again.
    case "ready": return { ...s, link: "ready", qrSeconds: 60, version: s.version + 1, entranceGeneration: s.entranceGeneration + 1, stale: s.paired };
    case "stop": return { ...s, link: "off", approval: s.approval === "approving" ? "pending" : s.approval, qrSeconds: 0 };
    case "recover": return { ...s, link: "ready" };
    case "tick": return s.link !== "ready" ? s : { ...s, qrSeconds: Math.max(0, s.qrSeconds - 1) };
    case "refresh": return { ...s, version: s.version + 1, qrSeconds: 60 };
    // A paired phone scanning the same live entrance reopens its sessions; anything else goes to confirmation.
    // The QR holds the tunnel URL whenever a tunnel exists, so a scan arrives on that origin.
    case "scan": return { ...s, ticket: s.version, phone: s.paired && !s.stale ? "sessions" : "confirm", pairError: "", origin: s.tunnel ? "tunnel" : "lan" };
    case "phone": return { ...s, phone: a.page, pairError: "" };
    case "open-session": return { ...s, phone: "conversation", session: a.index };
    // Turning the LAN listener off while there is no tunnel leaves nothing a phone could reach.
    case "lan": return { ...s, lanEnabled: a.value };
    case "allow-port": return { ...s, lanBlocked: false, pairError: "", handoffError: "" };
    // Same-network direct access is faster and skips the public internet; the long-lived token never enters a URL.
    case "handoff": return !canHandoff(s) ? s : s.lanBlocked ? { ...s, handoffError: "无法连接同一网络地址，当前仍使用外网连接。请检查 Wi-Fi 与电脑防火墙。" } : { ...s, origin: "lan", handoffError: "", audit: ["iPhone · Safari 已切换到同一网络直连", ...s.audit] };
    case "dismiss-handoff": return { ...s, handoffError: "" };
    case "sessions-ready": return { ...s, sessionFeed: "ready" };
    case "message": return !s.paired || s.stale || s.link !== "ready" || s.phone !== "conversation" ? s : { ...s, updates: s.updates + 1 };
    case "pair": {
      if (!s.tunnel && !s.lanEnabled) return { ...s, pairError: "电脑没有可用的入口，请在电脑上开启「允许同一网络直连」。" };
      if (s.link !== "ready") return { ...s, pairError: "电脑当前不可达，请先恢复手机连接。" };
      if (s.ticket !== s.version || s.qrSeconds <= 0) return { ...s, pairError: "配对码已更新或过期，请重新扫码。" };
      // The ticket is single-use: consuming it (ticket 0 never matches a live version) makes a second submit fail.
      return { ...s, paired: true, stale: false, devicePermission: s.permission, phone: "sessions", ticket: 0, pairError: "", pairNotice: s.pairNotice + 1, audit: [s.stale ? "iPhone · Safari 已重新配对 · 入口已更换 · 尾号 A7F2" : "iPhone · Safari 已配对 · 尾号 A7F2", ...s.audit] };
    }
    case "allow": return !canDecide(s) || s.approval !== "pending" ? s : { ...s, approval: "approving" };
    case "allowed": return !canDecide(s) || s.approval !== "approving" ? s : { ...s, approval: "allowed", audit: ["iPhone 允许一次：查看变更摘要 · 已记录审计", ...s.audit] };
    case "deny": return !canDecide(s) || s.approval !== "pending" ? s : { ...s, approval: "denied", audit: ["iPhone 拒绝：查看变更摘要 · 已记录审计", ...s.audit] };
    case "revoke": case "logout": return { ...s, paired: false, stale: false, phone: "revoked", approval: s.approval === "approving" ? "pending" : s.approval, audit: [a.type === "revoke" ? "电脑已撤销 iPhone 的访问权限" : "iPhone 已主动退出，设备会话已注销", ...s.audit] };
  }
}
export const sessions = [
  { title: "编译 NC 补丁", server: "公司开发服务器", cwd: "/workspace/nc", prompt: "帮我核对这次补丁的改动，确认没有漏掉 SQL。", answer: "已读取本次改动。我会先查看文件摘要，再逐项核对补丁与 SQL 清单。" },
  { title: "检查服务日志", server: "预发布环境", cwd: "/srv/app", prompt: "检查最近的服务日志，整理需要关注的问题。", answer: "最近一批日志已读取，未发现新增异常。正在整理检查结果，稍后会更新在这里。" },
];
/** Shown in the diagnostics tab and under the QR: the same-network address a phone can open directly. */
export const LAN_URL = "http://192.168.31.20:7825";
