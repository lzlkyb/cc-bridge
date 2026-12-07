import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "./terminalTabMeta";
import { currentMobileStatus } from "./mobileExecutionState";
import { getTerminal } from "./terminalRegistry";
import { preparePaste } from "./terminalPaste";

/** 手机输入：submit 沿用整句提交闸门，insert 用于 TUI 编辑而不自动回车。
 * 换行与 Tab 只在桌面实时确认 bracketed paste 后放行，避免裸发成执行或补全。
 */

/** Rust 发来「手机发了一句话」的事件名（`mobile::EVENT_INPUT`）。 */
export const MOBILE_INPUT_EVENT = "mobile:input-request";

/** 事件载荷（`http.rs::session_input` 里的 `emit_input`）。 */
export interface MobileInputRequest {
  requestId: string;
  /** 手机会话 id = 标签的 `tabId`，**不是** SSH 的 `sessionId`。 */
  sessionId: string;
  label: string;
  /** 已由 Rust 校验，保留缩进，允许换行和 Tab；不含 Esc 等控制字符。 */
  text: string;
  /** insert 只插入文字，不按回车；缺省为 submit。 */
  action?: "submit" | "insert";
}

/** 核对结论：能交就带「写进哪个 SSH 会话、写什么字节」，不能交就带一句给手机看的原因。 */
export type InputResolution =
  | { ok: true; sshSessionId: string; data: string }
  | { ok: false; reason: string };

/** 提交用的回车。与 `mobile/input.rs::SUBMIT` 一致：PTY 输入侧只认 CR。 */
export const SUBMIT_KEY = "\r";

/** 允许文本换行和 Tab；Esc、其他 C0/C1 控制字符仍由按键白名单负责。 */
// eslint-disable-next-line no-control-regex -- 要查的就是控制字符
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * 用此刻的实时状态判断这句话能不能发。
 *
 * `text` 再做一遍控制字符检查：Rust 已经清洗过，但这一层不能假设上游一定对——
 * 一个 `\x1b` 就能在 TUI 里当按键用，绕过下面所有闸门。
 */
export function resolveInput(
  request: Pick<MobileInputRequest, "sessionId" | "text" | "action">,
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
  const action = request.action ?? "submit";
  if (action !== "submit" && action !== "insert") return { ok: false, reason: "不支持的输入操作，请刷新手机页面" };
  if (!request.text || (action === "submit" && !request.text.trim())) {
    return { ok: false, reason: "没有内容可以发送" };
  }
  if (CONTROL.test(request.text)) {
    return { ok: false, reason: "内容里有控制字符，请使用按键板发送特殊按键" };
  }
  if (new TextEncoder().encode(request.text).length > 4096) return { ok: false, reason: "内容超过 4096 字节，请分段发送" };
  const text = request.text.replace(/\r\n?/g, "\n");
  const bracketed = /[\n\t]/.test(text);
  if (bracketed && !getTerminal(session.sessionId)?.modes.bracketedPasteMode) {
    return { ok: false, reason: "当前程序未开启多行粘贴支持，请分行输入或在电脑端处理" };
  }
  const data = (bracketed ? preparePaste(text, true) : text) + (action === "submit" ? SUBMIT_KEY : "");
  // 显式插入与按键板一样操作 TUI，不自动回车，也不套用 Claude 整句提交的忙闲闸门。
  if (action === "insert") return { ok: true, sshSessionId: session.sessionId, data };
  const agent = currentMobileStatus(session.sessionId, metaBySession[session.sessionId]?.agent ?? null);
  switch (agent?.state) {
    case "idle":
    case "done":
    case "error":
      return {
        ok: true,
        sshSessionId: session.sessionId,
        data,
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
        data,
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
