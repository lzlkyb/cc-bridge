import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "./terminalTabMeta";
import { currentMobileStatus } from "./mobileExecutionState";

/**
 * 手机往终端里发一句话：桌面端这一侧的契约与判定。
 *
 * 与 Rust 侧 `mobile::input` / `mobile::EVENT_INPUT` 一一对应。流程是：
 * 手机 `POST /api/sessions/:id/input` → Rust 清洗正文、登记、发下面这个事件 → 这里
 * **用此刻的实时状态**核对 → 交给 `mobile_execute` 写进终端并回话。
 *
 * # 为什么这里必须是唯一的状态判定点
 *
 * Rust 手里的会话快照是前端 300 毫秒去抖才上报的，`working` / `idle` 在一次工具调用
 * 前后高频切换，那份快照永远偏旧。拿它判「现在能不能打字」会误拒、也会误放。
 * 所以 `mobile/http.rs::session_input` 刻意不判状态，只在这里读 OSC 7501 的实时值。
 *
 * # 闸门（任一不过就不发）
 *
 * - 终端不在了 / 已断开 → 不发
 * - `working` → 不发（正在跑工具，发进去只会排队，用户会以为没送到）
 * - `blocked` → 不发（它在等确认 / 提问 / 登录，这时打字会变成答案）
 * - `idle` / `done` / `error` → 发。这三个都是「程序停下来了，在等输入」。
 * - **没有任何状态上报 → 发，但要提示用户**。
 *
 * # 为什么「未知」放行而不是拒绝
 *
 * 一开始写的是拒绝（不知道它在不在输入框，赌不起）。在真机上想清楚后改了：Claude Code
 * 不一定上报 OSC 7501（这台共享服务账号的机器就没法确认），一律拒绝等于输入条永远置灰、
 * 功能等于不存在。
 *
 * 而且**最大的风险已经被设计消掉了**：发的是「整句 + 一个回车」一次性写入，不存在
 * 「半句话卡在输入框、过一会儿被别的东西回车送出去」——那是逐字符实时写入的毛病。
 * 剩下的最坏情况是「字进去了但它没理会」，用户看画面就知道，可以重发。
 * 所以这里按可用性优先，把「不知道」当放行处理，但界面必须明说。
 */

/** Rust 发来「手机发了一句话」的事件名（`mobile::EVENT_INPUT`）。 */
export const MOBILE_INPUT_EVENT = "mobile:input-request";

/** 事件载荷（`http.rs::session_input` 里的 `emit_input`）。 */
export interface MobileInputRequest {
  requestId: string;
  /** 手机会话 id = 标签的 `tabId`，**不是** SSH 的 `sessionId`。 */
  sessionId: string;
  label: string;
  /** 已由 Rust 清洗过：无首尾空白、无控制字符、长度在上限内。不带回车。 */
  text: string;
}

/** 核对结论：能交就带「写进哪个 SSH 会话、写什么字节」，不能交就带一句给手机看的原因。 */
export type InputResolution =
  | { ok: true; sshSessionId: string; data: string }
  | { ok: false; reason: string };

/** 提交用的回车。与 `mobile/input.rs::SUBMIT` 一致：PTY 输入侧只认 CR。 */
export const SUBMIT_KEY = "\r";

/** 正文里是否含控制字符（含换行、Tab、Esc、方向键序列）。 */
// eslint-disable-next-line no-control-regex -- 要查的就是控制字符
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * 用此刻的实时状态判断这句话能不能发。
 *
 * `text` 再做一遍控制字符检查：Rust 已经清洗过，但这一层不能假设上游一定对——
 * 一个 `\x1b` 就能在 TUI 里当按键用，绕过下面所有闸门。
 */
export function resolveInput(
  request: Pick<MobileInputRequest, "sessionId" | "text">,
  sessions: readonly SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>
): InputResolution {
  const session = sessions.find((item) => item.tabId === request.sessionId);
  if (!session) {
    return { ok: false, reason: "这个终端已经在电脑上关掉了" };
  }
  if (session.closedReason) {
    return { ok: false, reason: "这个终端已经断开，请在电脑上看看" };
  }
  if (!request.text.trim()) {
    return { ok: false, reason: "没有内容可以发送" };
  }
  if (CONTROL.test(request.text)) {
    return { ok: false, reason: "内容里有控制字符，已拦下（换行、Tab、方向键不能通过手机发送）" };
  }
  const agent = currentMobileStatus(session.sessionId, metaBySession[session.sessionId]?.agent ?? null);
  switch (agent?.state) {
    case "idle":
    case "done":
    case "error":
      return {
        ok: true,
        sshSessionId: session.sessionId,
        data: `${request.text}${SUBMIT_KEY}`,
      };
    case "working":
      return { ok: false, reason: "它还在干活，等它回到输入框再发" };
    case "blocked":
      switch (agent.kind) {
        case "permission":
          return { ok: false, reason: "它正在等你确认权限，先处理那一步" };
        case "question":
          return { ok: false, reason: "它有一个问题等你回答，请先在电脑上回它" };
        case "auth":
          return { ok: false, reason: "远端登录已经失效，需要重新登录" };
        default:
          return { ok: false, reason: "它正卡在某一步等你处理，请在电脑上看看" };
      }
    default:
      // `null`（从没上报）与 `clear`（删除记录，不是状态）：不知道它在不在输入框。
      // 按「可用性优先」放行——理由见文件头；界面上由 `inputNotice` 提示用户自己确认。
      return {
        ok: true,
        sshSessionId: session.sessionId,
        data: `${request.text}${SUBMIT_KEY}`,
      };
  }
}

/**
 * 手机侧根据会话上报判定「输入条能不能用」。与上面的闸门同源，供手机页置灰用。
 *
 * 返回 `null` = 可以发；否则是给用户看的一句话。
 * 这里只做**乐观**判断（Rust 快照），真正的闸门仍在 `resolveInput`。
 */
export function inputBlockedReason(
  agent: { state: string; kind?: string | null } | null | undefined
): string | null {
  switch (agent?.state) {
    case "working":
      return "它还在干活，等它回到输入框";
    case "blocked":
      if (agent.kind === "permission") return "它在等你确认权限";
      if (agent.kind === "question") return "它有一个问题等你回答";
      if (agent.kind === "auth") return "远端登录已失效";
      return "它卡在某一步等你处理";
    default:
      // idle / done / error / 未知 都能发。未知那种要提示，但那是 `inputNotice` 的事——
      // 它不是闸门，不该让按钮变灰。
      return null;
  }
}

/**
 * 「能发，但你可能想知道」的那类提示。空串 = 没什么要说的。
 *
 * 目前只有一种：**这个终端从没上报过状态**。Claude Code 不一定实现 OSC 7501，
 * 这时我们既不能确认它在输入框、也不该拦着不让发，只能发出去让用户自己看一眼。
 */
export function inputNotice(
  agent: { state: string } | null | undefined
): string {
  switch (agent?.state) {
    case "idle":
    case "done":
    case "error":
    case "working":
    case "blocked":
      return "";
    default:
      // 从没上报，或 `clear`（删除记录，不是状态）。
      return "这个终端没有上报状态，发送后请在电脑上确认它收到了";
  }
}
