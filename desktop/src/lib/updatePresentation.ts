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

/**
 * 「重新检查任务」点完之后的回执文案。
 *
 * 为什么需要它：这个按钮的动作是「再查一次」，而多数时候**结论不变** ⇒ 没有 diff ⇒
 * 界面一个字都不动。用户看到的就是「点了没反应」，于是反复点，或者以为软件卡死。
 * 回执必须回答两件事：确实查过了（时间感）、现在到底是什么状态（结论），
 * 这样「还是原来那个按钮」才有解释。
 *
 * 三种终态都要有话说，尤其是 `unknown` —— 探测失败时如果只说「已检查」，
 * 用户会以为「没有任务」，而按钮其实还是不可用（那是第二次死锁）。
 */
export function rescanSummary(safety: RestartSafety): string {
  if (safety.state === "checking") return "正在重新检查…";
  if (safety.state === "unknown") return "已重新检查，但仍读不到任务状态。";
  const now = activitySummary(safety.activity);
  return now ? `已重新检查：仍有 ${now}在运行。` : "已重新检查：当前没有运行中的任务。";
}

/**
 * 「可以安装 / 可以重启」：**唯一**的判定入口。
 *
 * 只被会丢工作的四类活动拦住，终端与中转请求只算提示（见 `restartWarnings`）。
 *
 * ⚠ 这个名字曾经叫 `canRestart`，但它内部用的是 `activitySummary`（含终端与中转），
 * 所以实际语义是**完全空闲**。于是「staged 走严格口径」这个错误在 2026-12-02
 * 又踩了一次：开着 2 个 SSH 终端的用户，按钮永远是「重新检查任务」，点多少次结论
 * 都不变。同一个错误在 11-30 的 `ready` 上已经出现过一次。
 * 现在只有一个口径，名字必须说清它允许什么。
 */
export function canProceed(safety: RestartSafety): boolean {
  return safety.state === "known" && !restartBlockers(safety.activity);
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
