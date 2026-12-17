/**
 * 运行日志（`ui.log` / `app.log` / `app.1.log`）的前端展示辅助。
 *
 * 后端 `read_runtime_logs` 只读回三份日志的尾部文本；级别判定与筛选在纯函数里做，
 * 便于单测，也避免把解析逻辑散在组件里。
 */

/** `read_runtime_logs` 的返回项，字段与 Rust `RuntimeLogFile` 一一对应。 */
export interface RuntimeLogFile {
  name: string;
  exists: boolean;
  bytes: number;
  truncated: boolean;
  error: string | null;
  content: string;
}

export type LogLevel = "error" | "warn" | "info" | "other";

/** 展示名。三份日志用途不同，界面按它挑默认文件与说明。 */
export const RUNTIME_LOG_META: Record<string, { label: string; hint: string }> = {
  "ui.log": {
    label: "界面异常",
    hint: "白屏告警（BLANK）、崩溃（PANIC）与前端上报的界面错误",
  },
  "app.log": {
    label: "主日志",
    hint: "后端按时间顺序的运行记录，轮转上限 2MB",
  },
  "app.1.log": {
    label: "上一份主日志",
    hint: "主日志滚动切走的前一份，保留最近现场",
  },
};

export function logLabel(name: string): string {
  return RUNTIME_LOG_META[name]?.label ?? name;
}

/** 一行日志的级别。两种格式都要认：
 *
 * - `ui.log`：`[2026-12-17 09:40:26.066] HIJACK 启动时检测到...`（本地时间 + 大写级别）
 * - `app.log`：`[2026-12-17T01:40:32Z INFO  module::path] 消息`（UTC + env_logger 级别）
 */
export function classifyLogLine(line: string): LogLevel {
  const tag = parseLineTag(line);
  if (tag) {
    if (tag === "ERROR" || tag === "PANIC" || tag === "BLANK") return "error";
    if (tag === "WARN" || tag === "HIJACK") return "warn";
    return "info";
  }
  return "other";
}

/** 行首的级别词；认不出时返回空串。两种格式共用。 */
export function lineTag(line: string): string {
  return parseLineTag(line) ?? "";
}

function parseLineTag(line: string): string | null {
  // 先认 env_logger 格式：括号里是「时间 级别 模块路径」，级别后跟两个空格或空格+模块。
  // 不能反过来让 ui 格式先试：`[时间 ERROR 模块] SSH 通道中断` 会被 ui 正则整段吃掉，
  // 取到消息里的 `SSH` 当级别（2026-12-17 实测栽过）。
  const env = /^\[[^\]]+\s+(ERROR|WARN|INFO|DEBUG|TRACE)\s+[^\]]+\]/.exec(line);
  if (env) return env[1];
  // ui.log 的格式有固定本地时间戳前缀，用它把两种格式隔开。
  const ui = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[^\]]*\]\s+([A-Z]+)\s/.exec(line);
  if (ui) return ui[1];
  return null;
}

/** 是否算「异常」行。`BLANK`/`PANIC`/`ERROR` 都算；`HIJACK` 是启动告警也算。 */
export function isAbnormalLine(line: string): boolean {
  const level = classifyLogLine(line);
  return level === "error" || level === "warn";
}

export interface DisplayLine {
  /** 原始行文本（复制与展示用）。 */
  text: string;
  level: LogLevel;
  abnormal: boolean;
  /** 行首级别标签（`ui.log` 的 BLANK/PANIC/HIJACK 等原样给出；`app.log` 的 ERROR/WARN 也给出）。 */
  tag: string;
}

/**
 * 把日志尾部文本切成带级别的行。
 *
 * @param content 设备返回的尾部文本
 * @param onlyAbnormal 仅异常时只留 `BLANK` / `PANIC` / `ERROR` / `WARN` / `HIJACK`
 */
export function splitLogLines(content: string, onlyAbnormal: boolean): DisplayLine[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/);
  // 末尾换行会切出一个空串，丢掉它，不制造一条空白行。
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const result: DisplayLine[] = [];
  for (const text of lines) {
    const level = classifyLogLine(text);
    const abnormal = isAbnormalLine(text);
    if (onlyAbnormal && !abnormal) continue;
    result.push({ text, level, abnormal, tag: lineTag(text) });
  }
  return result;
}

/** 一屏里最多渲染多少行。尾部最多 256KB，但极端长行会让一次渲染卡住；超出时提示并截断。 */
export const MAX_RENDER_LINES = 2000;

export function capLines(lines: DisplayLine[], max = MAX_RENDER_LINES): { lines: DisplayLine[]; omitted: number } {
  if (lines.length <= max) return { lines, omitted: 0 };
  return { lines: lines.slice(lines.length - max), omitted: lines.length - max };
}

/** 文件大小展示；后端回的是字节数。 */
export function formatLogBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
