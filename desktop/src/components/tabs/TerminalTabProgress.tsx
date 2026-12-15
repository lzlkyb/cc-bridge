import type { IProgressState } from "@xterm/addon-progress";

/** OSC 9;4 的错误和暂停可能不带百分比，不能把缺省值读成已完成。 */
export function TerminalTabProgress({ progress }: { progress: IProgressState }) {
  const { state, value } = progress;
  if (!state) return null;
  const amount = state === 3 || (state !== 1 && !value) ? null : Math.max(0, Math.min(100, value));
  const label = ["", "任务进度", "任务出错", "任务进行中", "任务暂停"][state];
  const title = amount === null ? label : label + " " + amount + "%";
  const tone = state === 2 ? "text-destructive-ink" : state === 4 ? "text-amber-600 dark:text-amber-400" : "text-primary";
  return (
    <span role="img" aria-label={title} title={title} className={"flex shrink-0 " + tone}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"
        className={state === 3 ? "animate-spin motion-reduce:animate-none" : undefined}>
        <circle cx="8" cy="8" r="6.5" opacity=".2" />
        <circle cx="8" cy="8" r="6.5" pathLength="100" transform="rotate(-90 8 8)"
          strokeDasharray={(amount ?? (state === 3 ? 30 : 100)) + " 100"} />
        {state === 4 && <path d="M6.5 5.5v5m3-5v5" />}
        {state === 2 && <path d="M8 4.5v4M8 10v1.5" />}
      </svg>
    </span>
  );
}
