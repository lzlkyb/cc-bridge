import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "./terminalTabMeta";
import { currentMobileStatus } from "./mobileExecutionState";

/**
 * 手机要「上翻 / 下翻」画面：桌面端这一侧的契约。
 *
 * 与 Rust 侧 `mobile::EVENT_WHEEL` / `http_write::session_wheel` 一一对应。流程是：
 * 手机 `POST /api/sessions/:id/wheel` → Rust 校验权限与频率、发下面这个事件 → 这里
 * 把「手机的会话 id」翻成「SSH 会话 id」，再交给 `terminalScroll.ts::scrollRemoteLines`
 * 在桌面的 xterm 上合成滚轮。
 *
 * # 为什么只有这一层做映射，判定全在下游
 *
 * - **只在「等人回答」时拦一下，其余状态一律放行**：滚轮不动远端输入框里的内容，
 *   只动视图，所以 `working` / `idle` 都不该拦——用户看历史的时候程序恰恰可能在跑工具，
 *   那时拦住「翻页」等于把功能关掉一半。唯一例外是 `blocked`（权限框 / 提问框在等回答）：
 *   那一档在 `forwardMain` 里是按坐标命中的，滚一格会把**选中项**挪走（见
 *   `terminalScroll::scrollRemoteLines` 的头注释），那是误操作，所以不发。
 * - **不判能不能滚**：`buffer.type` 与 `mouseTrackingMode` 只有拿到 `Terminal` 才知道，
 *   `resolveWheel` 是纯函数、手里没有终端实例。判定统一放在 `scrollRemoteLines`
 *   （[`acceptsRemoteWheel`]）——`local` / `arrows` 两档直接丢弃，不会有滚轮序列跑进
 *   只该翻本地缓冲的终端。
 * - **不回复、不报错**：滚轮可丢可合并。手机连点十次只该看到画面动，不该看到十句
 *   「这个终端不支持」。
 */

/** Rust 发来「手机要翻页」的事件名（`mobile::EVENT_WHEEL`）。 */
export const MOBILE_WHEEL_EVENT = "mobile:wheel-request";

/** 一次请求最多合并几格。与 `session_wheel` 的 `clamp(1, 8)` 必须一致。 */
export const MAX_WHEEL_STEPS = 8;

/** 事件载荷（`http_write.rs::session_wheel` 里的 `emit_wheel`）。 */
export interface MobileWheelRequest {
  /** 手机会话 id = 标签的 `tabId`，**不是** SSH 的 `sessionId`。 */
  sessionId: string;
  label: string;
  /** `-1` = 上翻（看更早的内容），`1` = 下翻。 */
  direction: number;
  steps: number;
}

/** 核对结论：能滚就带「往哪个 SSH 会话、滚几格」，不能滚就什么都不做。 */
export type WheelResolution =
  | { ok: true; sshSessionId: string; direction: -1 | 1; steps: number }
  | { ok: false };

/**
 * 把手机的请求翻成「往哪个终端发几格滚轮」。
 *
 * 方向与格数都再校验一遍：Rust 已经查过，但这一层不能假设上游一定对——一个越界的
 * `steps` 会变成「一步跨过整段历史」，在 TUI 里和按了 Home / End 没区别。
 *
 * `meta` 是标签的 OSC 7501 状态表（`TermTabMeta`）。缺省视为「没有状态」= 不拦，
 * 这样不传这张表的调用方（含既有单测）行为不变；生产路径一定传。
 */
export function resolveWheel(
  request: Pick<MobileWheelRequest, "sessionId" | "direction" | "steps">,
  sessions: readonly SshSessionRef[],
  meta: Readonly<Record<string, TermTabMeta>> = {}
): WheelResolution {
  if (request.direction !== -1 && request.direction !== 1) return { ok: false };
  const session = sessions.find((item) => item.tabId === request.sessionId);
  if (!session || session.closedReason) return { ok: false };
  // 正在等回答（权限框 / 提问框 / 认证框）：不发。理由见文件头最后一条——
  // 那一档的滚轮是「按坐标命中」的，会把对话框的选中项挪走。
  // 状态表按 SSH 会话编号建索引（不是标签编号），并优先读 OSC 解析器同步更新的实时值：
  // 渲染快照可能晚一拍，权限框刚弹出的那一下正是最危险的时刻。与发话、审批同一判据。
  const agent = currentMobileStatus(session.sessionId, meta[session.sessionId]?.agent ?? null);
  if (agent?.state === "blocked") return { ok: false };
  const raw = Number(request.steps);
  const steps = Math.min(Math.max(Number.isFinite(raw) ? Math.round(raw) : 1, 1), MAX_WHEEL_STEPS);
  return { ok: true, sshSessionId: session.sessionId, direction: request.direction, steps };
}
