import type { Terminal } from "@xterm/xterm";
import { invoke } from "./tauri";

/**
 * 终端输入延迟的分段计时，写进 app.log 的 `[ui-diag:term-input]`。
 *
 * 用户报「输入卡一会才出现」时，用它分清慢在哪一段：
 * - 按键→发出：本机界面与输入法；
 * - 发出→受理：本机后端写入；
 * - 发出→输出：网络 + 远端程序；
 * - 输出→上屏：本机过滤、解析与绘制。
 *
 * 「输出」取发出之后的第一批，远端正在刷屏时它未必是这次按键的回显，所以要在安静时测。
 * 只记耗时，不记输入内容。默认关闭：localStorage 的 LATENCY_KEY 设为 "1"，新开的终端生效。
 */
export const LATENCY_KEY = "terminal-latency";

const BATCH = 20;
/** 超过这么久还没走完就丢弃：远端可能没有回显（如输密码）。 */
const SAMPLE_TIMEOUT_MS = 3000;

const SEGMENTS = ["按键→发出", "发出→受理", "发出→输出", "输出→上屏", "合计"] as const;

interface Sample {
  key: number;
  sent: number;
  accepted?: number;
  output?: number;
}

export interface LatencyRecorder {
  key(): void;
  sent(): void;
  accepted(): void;
  output(): void;
  rendered(): void;
}

function summarize(name: string, values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => Math.round(sorted[Math.floor((sorted.length - 1) * p)]);
  return `${name} P50=${at(0.5)} P95=${at(0.95)} 最大=${at(1)}ms`;
}

export function createLatencyRecorder(
  report: (message: string) => void,
  now: () => number = () => performance.now(),
): LatencyRecorder {
  let keyAt: number | null = null;
  let sample: Sample | null = null;
  let rows: number[][] = [];

  return {
    key() {
      keyAt = now();
    },
    sent() {
      // 鼠标报告和 xterm 的自动应答也走 onData，前面没有按键的不算。
      if (keyAt === null) return;
      const key = keyAt;
      keyAt = null;
      if (sample && now() - sample.sent < SAMPLE_TIMEOUT_MS) return;
      sample = { key, sent: now() };
    },
    accepted() {
      if (sample) sample.accepted ??= now();
    },
    output() {
      if (sample) sample.output ??= now();
    },
    rendered() {
      if (sample?.output === undefined) return;
      const { key, sent, output, accepted = output } = sample;
      const end = now();
      sample = null;
      rows.push([sent - key, accepted - sent, output - sent, end - output, end - key]);
      if (rows.length < BATCH) return;
      const batch = rows;
      rows = [];
      report(`${BATCH} 次：` + SEGMENTS.map((name, i) => summarize(name, batch.map((row) => row[i]))).join("｜"));
    },
  };
}

const recorders = new Map<string, LatencyRecorder>();

/** 输入输出链路上的打点；没开计时时只是一次 Map 查找。 */
export function markTerminalLatency(sessionId: string, stage: "accepted" | "output"): void {
  recorders.get(sessionId)?.[stage]();
}

export function attachTerminalLatency(sessionId: string, term: Terminal): () => void {
  const { element } = term;
  if (!element || localStorage.getItem(LATENCY_KEY) !== "1") return () => {};
  const recorder = createLatencyRecorder(
    (message) => void invoke("report_ui_diag", { tag: "term-input", message }).catch(() => undefined),
  );
  recorders.set(sessionId, recorder);
  element.addEventListener("keydown", recorder.key, true);
  const data = term.onData(recorder.sent);
  const render = term.onRender(recorder.rendered);
  return () => {
    recorders.delete(sessionId);
    element.removeEventListener("keydown", recorder.key, true);
    data.dispose();
    render.dispose();
  };
}
