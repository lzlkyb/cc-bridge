import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 手机按下的那个键：桌面端这一侧的契约与判定。
 *
 * 与 Rust 侧 `mobile::input::key_bytes` / `mobile::EVENT_KEY` 一一对应。流程是：
 * 手机 `POST /api/sessions/:id/key` → Rust 用**符号名**查白名单换字节、登记、发事件 → 这里
 * 核对会话还在，再交给 `mobile_execute` 写进终端并回话。
 *
 * # 为什么键必须是另一条通道
 *
 * 正文通道（`mobileInput.ts`）的证明是「手机发不出一句话之外的东西」——`input::clean` 拒
 * 一切控制字符。放开它去收 `\x1b` 就等于把 Esc / 方向键 / Ctrl-C 塞进正文里，那条证明
 * 立刻失效。所以手机上按的键只能传**符号名**，字节由 Rust 的白名单决定；这里这一份清单
 * 是它的镜像，只用来在写之前再挡一次（前端不该假设上游一定对）。
 *
 * # 为什么这里不判程序状态
 *
 * 与正文相反，而且这条比正文更需要。`working` 时 Esc / Ctrl+C 的**用途就是**打断；
 * `blocked:question` 时方向键与数字就是答案。拿状态去卡键，等于把这两个功能一起废掉。
 * 所以这里只看「这个终端还在不在、断没断」。
 */

/** Rust 发来「手机按了一个键」的事件名（`mobile::EVENT_KEY`）。 */
export const MOBILE_KEY_EVENT = "mobile:key-request";

/**
 * 允许的符号名，与 Rust `mobile::input::KEY_NAMES` **逐字一致**。
 *
 * 顺序也照抄（Rust 的 `KEY_NAMES` 是 `esc tab shift-tab enter ctrl-c up down left right 1 2 3 4`）。
 * 两边任何一边加了键、另一边没加，手机按下去就会得到 `unknown-key` 或「没反应」——
 * 那两种症状都看不出原因，所以有一条单测钉住这份清单。
 */
export const MOBILE_KEYS = [
  "esc",
  "tab",
  "shift-tab",
  "enter",
  "ctrl-c",
  "up",
  "down",
  "left",
  "right",
  "1",
  "2",
  "3",
  "4",
] as const;

export type MobileKey = (typeof MOBILE_KEYS)[number];

/** 事件载荷（`http_write.rs::session_keys` 里的 `emit_key`）。 */
export interface MobileKeyRequest {
  requestId: string;
  /** 手机会话 id = 标签的 `tabId`，**不是** SSH 的 `sessionId`。 */
  sessionId: string;
  label: string;
  /** 符号名。Rust 已经查过白名单，这里再查一次是防上游被改坏。 */
  key: string;
}

/** 核对结论：能交就带「写进哪个 SSH 会话」，不能交就带一句给手机看的原因。 */
export type KeyResolution =
  | { ok: true; sshSessionId: string; key: MobileKey }
  | { ok: false; reason: string };

/** 这个字符串是不是白名单里的符号名。 */
export function isMobileKey(value: string): value is MobileKey {
  return (MOBILE_KEYS as readonly string[]).includes(value);
}

/**
 * 用此刻的标签状态判断这个键能不能写。
 *
 * 只查三件事：会话还在、没断开、名字在白名单里。**刻意不查 `agent.state`**——理由见文件头。
 */
export function resolveKey(
  request: Pick<MobileKeyRequest, "sessionId" | "key">,
  sessions: readonly SshSessionRef[]
): KeyResolution {
  const session = sessions.find((item) => item.tabId === request.sessionId);
  if (!session) {
    return { ok: false, reason: "这个终端已经在电脑上关掉了" };
  }
  if (session.closedReason) {
    return { ok: false, reason: "这个终端已经断开，请在电脑上看看" };
  }
  if (!isMobileKey(request.key)) {
    return { ok: false, reason: "这个按键不在允许的列表里" };
  }
  return { ok: true, sshSessionId: session.sessionId, key: request.key };
}
