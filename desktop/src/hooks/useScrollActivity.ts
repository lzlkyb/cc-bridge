import { useCallback, useEffect, useLayoutEffect, useRef, type UIEvent } from "react";

/** 当前显示的页面（或设置分类）已经往下滚过。隐藏的页面会保留自己的标记，不能算。 */
const ACTIVE_STARTED = ["", " .settings-category-panel:not([hidden])"]
  .map((panel) => `:scope > [data-page-panel]:not([hidden])${panel}[data-scroll-started]`)
  .join();

/** 顶栏下的滚动阴影在 `.app-main` 上打标记。不在样式里用 :has 查：终端量字宽时每次都会带着重算整页。 */
function syncEdge(main: HTMLElement) {
  main.closest(".app-main")?.toggleAttribute("data-scroll-edge", main.querySelector(ACTIVE_STARTED) !== null);
}

/**
 * Track scrollbars and the page edge without React renders or layout changes.
 * @param view 当前页面与设置分类；切换后要按新页面的滚动位置重算顶栏阴影。
 */
export function useScrollActivity(view: string) {
  const timers = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>());
  const main = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (main.current) syncEdge(main.current);
  }, [view]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const [element, timer] of pending) {
        clearTimeout(timer);
        delete element.dataset.scrolling;
      }
      pending.clear();
    };
  }, []);
  return useCallback((event: UIEvent<HTMLElement>) => {
    const element = event.target;
    if (!(element instanceof HTMLElement) || !element.classList.contains("page-scroll")) return;
    // Persistent offset belongs to the viewport, so returning to a category restores its edge too.
    element.toggleAttribute("data-scroll-started", element.scrollTop > 8);
    main.current = event.currentTarget;
    syncEdge(event.currentTarget);
    clearTimeout(timers.current.get(element));
    element.dataset.scrolling = "";
    timers.current.set(element, setTimeout(() => {
      delete element.dataset.scrolling;
      timers.current.delete(element);
    }, 700));
  }, []);
}
