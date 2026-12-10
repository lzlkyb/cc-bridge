import { useEffect, useRef, type RefObject } from "react";

/** Expanding the message window must precede scrolling to a pending request that aged out. */
export function usePendingRequestReveal(
  scrollRef: RefObject<HTMLDivElement>,
  request: { id: string; nonce: number } | null | undefined,
  includeMessage: (id: string) => void,
) {
  const handled = useRef<typeof request>(null);
  useEffect(() => {
    if (!request || handled.current === request) return;
    const root = scrollRef.current;
    const find = () => root?.querySelector<HTMLElement>(`[data-cc-message="${CSS.escape(request.id)}"] [data-cc-approval]`);
    if (!find()) includeMessage(request.id);
    const frame = requestAnimationFrame(() => {
      const card = find();
      if (!card) return;
      handled.current = request;
      const review = card.querySelector<HTMLButtonElement>("[data-cc-approval-focus]");
      if (review) { review.click(); return; }
      root?.dispatchEvent(new Event("cc-reading-jump"));
      card.scrollIntoView({ block: "center", behavior: "instant" });
      card.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollRef, request, includeMessage]);
}
