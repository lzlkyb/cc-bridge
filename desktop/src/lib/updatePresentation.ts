export interface UpdateActivity {
  conversations: number;
  agents: number;
  commands: number;
  transfers: number;
  terminals?: number;
  terminalNames?: string[];
  relayRequests?: number;
}

export type RestartSafety =
  | { state: "checking" }
  | { state: "unknown" }
  | { state: "known"; activity: UpdateActivity };

export interface UpdatePresentation {
  status: "available" | "downloading" | "verifying" | "staged" | "installing" | "ready" | "error" | "checking";
  progress: number;
  indeterminate: boolean;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSec: number;
  error?: string | null;
  restarting?: boolean;
  downloadPaused?: boolean;
  safety: RestartSafety;
  /**
   * 点「重启并体验」时后端当场判定为「仍有任务在跑」的说明。
   *
   * 与 `safety` 分开是因为来源不同：`safety` 是 5 秒轮询快照，这个是**点击那一刻**
   * 后端实时判定的结果。只靠轮询会让「刚好在这几秒开了新对话」变成一次静默失败。
   */
  restartBlocked?: string | null;
}

/**
 * 重启会丢的工作：进行中的对话、后台成员、后台命令、文件传输。
 *
 * 只认这四类 —— 见 `restartWarnings` 的说明。
 */
export function restartBlockers(activity: UpdateActivity): string {
  return ([
    [activity.conversations, "个对话"],
    [activity.agents, "个后台成员"],
    [activity.commands, "个后台命令"],
    [activity.transfers, "个文件传输"],
  ] as const).filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`).join("、");
}

/**
 * 重启会断开、但不算「在跑任务」的活动：SSH 终端与中转请求。
 *
 * 为什么单独拎出来：开着终端 ≠ 在干活。把它们算作阻断，用户就会永远看不到
 * 「重启并体验」，按钮一直停在「重新检查任务」上，点下去结果不变 —— 也就是
 * 「点了重启没反应」。它们只作为提示出现，不拦人。
 */
export function restartWarnings(activity: UpdateActivity): string {
  const names = [...new Set(activity.terminalNames ?? [])].filter(Boolean);
  const terminals = names.length ? `个 SSH 终端（${names.join("、")}）` : "个 SSH 终端";
  return ([
    [activity.terminals ?? 0, terminals],
    [activity.relayRequests ?? 0, "个中转请求"],
  ] as const).filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`).join("、");
}

export function activitySummary(activity: UpdateActivity): string {
  return [restartBlockers(activity), restartWarnings(activity)].filter(Boolean).join("、");
}

/** 严格口径：任何活动都算忙。「立即更新」（staged）用。 */
export function canRestart(safety: RestartSafety): boolean {
  return safety.state === "known" && !activitySummary(safety.activity);
}

export function meetsUpdateMinimum(version?: string, minimum?: string | null): boolean {
  if (!minimum) return true;
  const parts = (value?: string) => /^v?(\d+)\.(\d+)\.(\d+)$/i.exec(value?.trim() ?? "")?.slice(1).map(Number);
  const a = parts(version), b = parts(minimum);
  return Boolean(a && b && (a[0] > b[0] ||
    (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] >= b[2])))));
}

export const AVAILABLE_PRESENTATION: UpdatePresentation = {
  status: "available", progress: 0, indeterminate: true, downloadedBytes: 0,
  totalBytes: null, bytesPerSec: 0, safety: { state: "checking" },
};
