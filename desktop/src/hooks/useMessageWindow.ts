import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { CcMessage } from "../lib/ccGuiTypes";
import { MESSAGE_WINDOW, windowStart } from "../lib/ccWindow";
import { highlightAnchor, scrollToAnchor } from "../lib/scrollMotion";

type JumpOptions = { target?: "tool" | "match"; block?: "start" | "center"; offset?: number };
export type MessageJump = (id: string, options?: JumpOptions) => void;
type ReadingPosition = { id: string; offset: number };

export type TranscriptNavigation = {
  reveal: MessageJump;
  remember: () => ReadingPosition | null;
};

function scrollToMessage(root: HTMLDivElement, id: string, options: JumpOptions) {
  const escaped = CSS.escape(id);
  const message = root.querySelector<HTMLElement>(`[data-cc-message="${escaped}"]`);
  const node = options.target === "tool" ? root.querySelector<HTMLElement>(`[data-cc-tool="${escaped}"]`)
    : options.target === "match" ? root.querySelector<HTMLElement>("[data-cc-hit-cur]") ?? message
    : message;
  if (!node) return;
  // The message may be inside a collapsed tool group.
  for (let detail = node.closest("details"); detail; detail = detail.parentElement?.closest("details") ?? null) {
    detail.open = true;
  }
  if (options.offset !== undefined) {
    root.scrollBy({ top: node.getBoundingClientRect().top - root.getBoundingClientRect().top - options.offset, behavior: "instant" });
  } else if (options.target === "match") {
    node.scrollIntoView({ block: "nearest", behavior: "instant" });
  } else {
    scrollToAnchor(node, options.block ?? "center", root);
    highlightAnchor(node);
  }
}

export function useMessageWindow(
  messages: CcMessage[],
  sessionKey: string,
  scrollRef: RefObject<HTMLDivElement>,
) {
  const [state, setState] = useState({ key: sessionKey, size: MESSAGE_WINDOW });
  const pending = useRef<{ key: string; id: string; options: JumpOptions } | null>(null);
  const total = messages.length;
  if (state.key !== sessionKey) setState({ key: sessionKey, size: MESSAGE_WINDOW });

  const size = state.key === sessionKey ? state.size : MESSAGE_WINDOW;
  const start = windowStart(total, size);

  const loadEarlier = useCallback(() => {
    setState((s) => ({ ...s, size: s.size + MESSAGE_WINDOW }));
  }, []);

  const includeIndex = useCallback((index: number) => {
    if (index < 0 || index >= start) return false;
    // Keep the chronological tail, with some context above the destination.
    const needed = Math.min(total, total - index + 40);
    setState((s) => ({ ...s, size: Math.max(s.size, needed) }));
    return true;
  }, [start, total]);

  const includeMessage = useCallback((id: string) => includeIndex(messages.findIndex(m => m.id === id)), [messages, includeIndex]);

  const reveal: MessageJump = useCallback((id, options = {}) => {
    const root = scrollRef.current;
    if (!root) return;
    const index = messages.findIndex(m => options.target === "tool" ? m.kind === "tool" && m.tool.id === id : m.id === id);
    if (index < 0) return;
    root.dispatchEvent(new Event("cc-reading-jump"));
    pending.current = null;
    if (includeIndex(index)) pending.current = { key: sessionKey, id, options };
    else scrollToMessage(root, id, options);
  }, [messages, includeIndex, scrollRef, sessionKey]);

  useLayoutEffect(() => {
    const request = pending.current;
    pending.current = null;
    const root = scrollRef.current;
    if (root && request?.key === sessionKey) scrollToMessage(root, request.id, request.options);
  }, [scrollRef, start, sessionKey]);

  const remember = useCallback(() => {
    const root = scrollRef.current;
    if (!root) return null;
    const top = root.getBoundingClientRect().top;
    const message = [...root.querySelectorAll<HTMLElement>("[data-cc-message]")]
      .find(node => node.getBoundingClientRect().bottom > top);
    return message?.dataset.ccMessage ? { id: message.dataset.ccMessage, offset: message.getBoundingClientRect().top - top } : null;
  }, [scrollRef]);

  return { start, loadEarlier, includeMessage, reveal, remember };
}
