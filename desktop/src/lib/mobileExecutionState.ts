import type { ProgramStatus } from "./terminalProgramStatus";

/** OSC parser 同步更新，手机执行器读取时不等待 React 渲染/300ms 上报。
 * approvalId 标识本机观察到的 permission 状态段，不伪装成远端原生操作 ID。
 * 远端若无任何状态变化却偷偷替换同文操作，OSC 7501 本身无法提供这种保证。
 */
const current = new Map<string, ProgramStatus | null>();
const listeners = new Set<() => void>();

function sameStatus(a: ProgramStatus | null | undefined, b: ProgramStatus | null | undefined): boolean {
  return a === b || !!a && !!b
    && a.approvalId === b.approvalId
    && a.state === b.state
    && a.kind === b.kind
    && a.app === b.app
    && a.title === b.title
    && a.msg === b.msg
    && a.progress === b.progress;
}

function notifyStatusChanged(): void {
  for (const listener of listeners) listener();
}

/** 订阅 OSC 状态变化。手机同步器仅在有实际查看需求时订阅。 */
export function subscribeMobileStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function observeMobileStatus(sessionId: string, value: ProgramStatus | null): ProgramStatus | null {
  const previous = current.get(sessionId);
  let next = value;
  if (value?.state === "blocked" && value.kind === "permission") {
    const same = previous?.state === "blocked" && previous.kind === "permission"
      && previous.app === value.app && previous.title === value.title && previous.msg === value.msg;
    next = { ...value, approvalId: same && previous.approvalId ? previous.approvalId : crypto.randomUUID() };
  }
  if (!current.has(sessionId) || !sameStatus(previous, next)) {
    current.set(sessionId, next);
    notifyStatusChanged();
  }
  return next;
}

export function currentMobileStatus(sessionId: string, fallback: ProgramStatus | null): ProgramStatus | null {
  return current.has(sessionId) ? current.get(sessionId)! : fallback;
}

export function forgetMobileStatus(sessionId: string): void {
  if (current.delete(sessionId)) notifyStatusChanged();
}
