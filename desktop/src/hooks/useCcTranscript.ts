import { useLayoutEffect, useReducer, useRef } from "react";
import { useAppHidden } from "../lib/appVisibility";
import { initialCcView, type CcView } from "../lib/ccReducer";

// Only coalesce updates to the same long answer. A new message (including an
// approval), a verdict or a completed turn must reach the DOM immediately.
function canWait(prev: CcView, next: CcView) {
  const tail = next.messages.length - 1;
  const answer = next.messages[tail];
  return prev.running && next.running && prev.sessionId === next.sessionId &&
    prev.resolved === next.resolved && prev.turns === next.turns &&
    answer?.kind === "assistant" && answer.text.length >= 12_000 &&
    prev.messages.length === next.messages.length && prev.messages[tail]?.kind === "assistant" &&
    prev.messages[tail].id === answer.id && prev.messages[tail] !== answer &&
    prev.messages.every((message, i) => i === tail || message === next.messages[i]);
}

/** Keep the reducer and sidebar live. Only the transcript uses this presentation snapshot. */
export function useCcTranscript(view: CcView, active: boolean) {
  const visible = !useAppHidden() && active;
  const last = useRef(initialCcView);
  const deadline = useRef(0);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const waiting = visible && canWait(last.current, view) && Date.now() < deadline.current;
  const transcript = !visible || waiting ? last.current : view;

  useLayoutEffect(() => {
    if (!visible) {
      deadline.current = 0;
      return;
    }
    if (waiting) {
      // Keep the first deadline across incoming chunks so continuous output never starves.
      const timer = window.setTimeout(refresh, Math.max(0, deadline.current - Date.now()));
      return () => window.clearTimeout(timer);
    }
    if (last.current.messages !== view.messages) deadline.current = Date.now() + 180;
    last.current = view;
  }, [visible, waiting, view]);

  return { visible, transcript };
}
