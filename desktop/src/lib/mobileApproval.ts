import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "./terminalTabMeta";
import { currentMobileStatus } from "./mobileExecutionState";

/**
 * 手机提交的审批：桌面端这一侧要的契约与判断。
 *
 * 与 Rust 侧 `mobile::approval` / `mobile::EVENT_APPROVAL` 一一对应。流程是：
 * 手机 `POST /api/sessions/:id/approval` → Rust 登记并发下面这个事件 → 这里**用此刻的
 * 实时状态**核对（事件本身不携带可信状态，Rust 的快照可能是 300 毫秒前的）→ 交给 `mobile_execute` 写键并回话。
 *
 * 回车 = 确认当前高亮选项，Esc = 取消。当前协议无法声明「仅允许一次」；
 * 高亮可能已被桌面或手机按键改变，不能把回车描述成固定选择默认项。
 */

/** Rust 发来「手机点了审批」的事件名（`mobile::EVENT_APPROVAL`）。 */
export const MOBILE_APPROVAL_EVENT = "mobile:approval-request";

export type MobileApprovalAction = "allow" | "deny";

/** 事件载荷（`http.rs::session_approval` 里的 `emit_approval`）。 */
export interface MobileApprovalRequest {
  requestId: string;
  /** 手机会话 id = 标签的 `tabId`，**不是** SSH 的 `sessionId`。 */
  sessionId: string;
  label: string;
  action: MobileApprovalAction;
  approvalId: string;
}

/** 发给终端的字节。 */
export function approvalKey(action: MobileApprovalAction): string {
  return action === "allow" ? "\r" : "\x1b";
}

/** 核对结论：能交就带「给哪个 SSH 会话、写什么字节」，不能交就带一句给手机看的原因。 */
export type ApprovalResolution =
  | { ok: true; sshSessionId: string; data: string }
  | { ok: false; reason: string };

/**
 * 用此刻的实时状态判断这次审批还能不能交。
 *
 * 三道核对，任一不过就不发键 —— 提示已经不在了的时候发回车，会落进主输入框把用户
 * 正在打的东西送出去（实测）。所以宁可回「请在电脑上确认」，也不赌。
 */
export function resolveApproval(
  request: Pick<MobileApprovalRequest, "sessionId" | "action" | "approvalId">,
  sessions: readonly SshSessionRef[],
  metaBySession: Readonly<Record<string, TermTabMeta>>
): ApprovalResolution {
  const session = sessions.find((item) => item.tabId === request.sessionId);
  if (!session) {
    return { ok: false, reason: "这个终端已经在电脑上关掉了" };
  }
  if (session.closedReason) {
    return { ok: false, reason: "这个终端已经断开，请在电脑上确认" };
  }
  const agent = currentMobileStatus(session.sessionId, metaBySession[session.sessionId]?.agent ?? null);
  if (!agent || agent.state !== "blocked" || agent.kind !== "permission") {
    return { ok: false, reason: "这次确认已经结束了，请在电脑上看看" };
  }
  if (!request.approvalId || agent.approvalId !== request.approvalId) {
    return { ok: false, reason: "审批内容已经变化，请刷新后重新核对" };
  }
  return { ok: true, sshSessionId: session.sessionId, data: approvalKey(request.action) };
}
