import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { CcMessage } from "../lib/ccGuiTypes";
/** 距底多近仍算「贴着底」。再大就开始把普通阅读位置误判成贴底，再小滚轮一格就脱钉。 */
const STICK_GAP = 32;

/**
 * 流式回复仅在用户贴底时跟随。主动跳转通过 cc-reading-jump 离开底部。
 * `active`（本 pane 是否可见）必须参与：隐藏用 `display:none`，浏览器会把
 * `scrollTop` 归零 —— 切回来时贴底的要补一次贴底，没贴底的要还原到离开时的位置
 * （位置在可见期间的 scroll 事件里持续记录，隐藏期间的归零不记）。
 */
export function useCcStreamScroll(
  scrollRef: RefObject<HTMLDivElement>,
  deps: { active: boolean; messages: CcMessage[]; resolved: unknown },
) {
  /** 用户是否贴在底部。 */
  const pinnedRef = useRef(true);
  /** 最后一次**可见时**的滚动位置。 */
  const lastTopRef = useRef(0);
  const readingUntilRef = useRef(0);
  const activeRef = useRef(deps.active);
  activeRef.current = deps.active;

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    let height = node.clientHeight;
    let contentHeight = node.scrollHeight;
    const rememberSize = () => { height = node.clientHeight; contentHeight = node.scrollHeight; };
    const readingJump = () => {
      pinnedRef.current = false;
      // Disclosure transitions can resize the transcript after a deliberate jump.
      // Keep that resize from reclaiming the user's reading position.
      readingUntilRef.current = Date.now() + 700;
    };
    const onScroll = () => {
      // 隐藏期间浏览器可能把 scrollTop 归零，那不是用户的滚动，别记。
      if (!activeRef.current) return;
      if (Date.now() < readingUntilRef.current) {
        pinnedRef.current = false; lastTopRef.current = node.scrollTop; rememberSize(); return;
      }
      const gap = node.scrollHeight - node.scrollTop - node.clientHeight;
      const resized = height !== node.clientHeight || contentHeight !== node.scrollHeight;
      // 队列展开会缩短视口，浏览器也会发 scroll；它不代表用户上翻。
      // 真正离开底部时 scrollTop 会减小，仍立即停止追随。
      if (pinnedRef.current && resized && node.scrollTop >= lastTopRef.current) node.scrollTop = node.scrollHeight;
      else pinnedRef.current = gap <= STICK_GAP;
      lastTopRef.current = node.scrollTop;
      rememberSize();
    };
    const returnToBottom = () => {
      readingUntilRef.current = 0;
      onScroll();
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    node.addEventListener("cc-reading-jump", readingJump);
    node.addEventListener("cc-return-to-bottom", returnToBottom);
    const observer = new ResizeObserver(() => {
      if (activeRef.current && pinnedRef.current) node.scrollTop = node.scrollHeight;
      rememberSize();
    });
    observer.observe(node);
    // 折叠过程、延迟排版也会改变正文高度，而滚动容器本身不一定变大。
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => {
      node.removeEventListener("scroll", onScroll);
      node.removeEventListener("cc-reading-jump", readingJump);
      node.removeEventListener("cc-return-to-bottom", returnToBottom);
      observer.disconnect();
    };
  }, [scrollRef]);

  // 新内容贴底：只有「可见 && 贴着底」才追。隐藏 pane 上 scrollHeight 是 0，写了也无意义。
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || !deps.active || !pinnedRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [scrollRef, deps.active, deps.messages, deps.resolved]);

  // 切回 pane 的那一次：贴底的回底，没贴底的还原离开时的位置。
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || !deps.active) return;
    node.scrollTop = pinnedRef.current ? node.scrollHeight : lastTopRef.current;
  }, [scrollRef, deps.active]);

}
