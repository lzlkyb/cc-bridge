import { invoke, listen } from "./tauri";
import { reportUiError } from "./uiErrorReport";

export interface MobileDemand {
  enabled: boolean;
  sessions: boolean;
  terminalIds: readonly string[];
  revision: number;
}

const EMPTY: MobileDemand = { enabled: false, sessions: false, terminalIds: [], revision: -1 };
let snapshot = EMPTY;
const listeners = new Set<() => void>();
let generation = 0;
let stop: (() => void) | undefined;
let historySessions: ReadonlySet<string> = new Set();

export const getMobileDemand = () => snapshot;

// Output processing reads one set membership; it never subscribes or performs IPC.
export const isMobileHistoryActive = (sessionId: string) => historySessions.has(sessionId);
export function setMobileHistorySessions(sessions: ReadonlySet<string>): void {
  historySessions = sessions;
}

function accept(next: MobileDemand, epoch: number): void {
  if (epoch !== generation || !next || next.revision <= snapshot.revision) return;
  snapshot = next;
  if (!next.enabled || next.terminalIds.length === 0) historySessions = new Set();
  for (const notify of listeners) notify();
}

/** One event stream per desktop terminal workspace; no discovery polling. */
export function subscribeMobileDemand(notify: () => void): () => void {
  listeners.add(notify);
  if (listeners.size === 1) {
    const epoch = ++generation;
    // Register before reading so a start/stop during the initial IPC cannot be lost.
    void listen<MobileDemand>("mobile:demand-changed", (next) => accept(next, epoch))
      .then((off) => {
        if (epoch !== generation) { off(); return; }
        stop = off;
        return invoke<MobileDemand>("mobile_runtime_demand").then((next) => accept(next, epoch));
      })
      .catch((error: unknown) => {
        // Leave terminal output usable and keep one diagnostic for an unavailable event stream.
        if (epoch === generation) reportUiError("mobile-runtime-demand", error);
      });
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    generation += 1;
    stop?.();
    stop = undefined;
    snapshot = EMPTY;
    historySessions = new Set();
  };
}
