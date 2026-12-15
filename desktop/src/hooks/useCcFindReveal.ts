import { useEffect, useRef, type RefObject } from "react";
import type { useCcConvSearch } from "./useCcConvSearch";
import type { MessageJump } from "./useMessageWindow";

/**
 * 把会话内搜索接到浏览器上：唤起、命中滚进视口、以及「命中在渲染窗口外」时的扩窗。
 *
 * 流式期间命中索引会重算。只有查询或当前命中改变时才滚动。
 */
export function useCcFindReveal({
  scrollRef,
  findRequest,
  search,
  reveal,
}: {
  scrollRef: RefObject<HTMLDivElement>;
  /** 外部请求唤起搜索的计数器（顶栏的「查找」按钮、快捷键）。 */
  findRequest: number;
  search: ReturnType<typeof useCcConvSearch>;
  reveal: MessageJump;
}): void {
  const { hits, occ, openSearch, query, paused } = search;

  useEffect(() => {
    if (findRequest > 0) openSearch();
  }, [findRequest, openSearch]);

  const scrolledKeyRef = useRef("");
  useEffect(() => {
    // 暂停索引期间保留滚动记录，切回同一命中时沿用阅读位置。
    if (paused) return;
    if (hits.length === 0) {
      scrolledKeyRef.current = "";
      return;
    }
    const key = `${query}\u0000${occ}`;
    if (scrolledKeyRef.current === key) return;
    scrolledKeyRef.current = key;
    if (scrollRef.current && hits[occ]) reveal(hits[occ].msgId, { target: "match" });
  }, [scrollRef, hits, occ, query, paused, reveal]);
}
