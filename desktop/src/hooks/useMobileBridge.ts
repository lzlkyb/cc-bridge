import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "../lib/tauri";
import {
  MOBILE_CHANGED_EVENT,
  MOBILE_POLL_MS,
  errorMessage,
  mobileApi,
  type MobileStatus,
} from "../lib/mobileBridge";

/**
 * 手机连接的状态源（入口按钮、快捷浮层、管理抽屉共用这一份）。
 *
 * 平时只靠 `mobile:changed` 事件刷新——配对、撤销、入口起停都是 Rust 主动通知；
 * 只有浮层或抽屉打开、且窗口可见时才每 5 秒轮询，因为「谁在线」没有事件可听。
 * 页面不可见即停；关掉面板也停。
 *
 * 请求串行：上一圈没回来不排下一圈。期间又有事件或轮询到期，只记一笔「还要再读」，
 * 等这一圈回来补读一次——慢的时候宁可拉长间隔，也不让几个快照乱序覆盖
 * （晚出发的先回来，界面就会闪回旧状态）。
 */
export function useMobileBridge(active: boolean) {
  const [status, setStatus] = useState<MobileStatus | null>(null);
  const polling = active && status?.enabled !== false;
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const again = useRef(false);
  /** 标记「挂载时那次读取」所在的提交：同一个提交里的轮询 effect 不必再立刻读一遍。 */
  const mountedNow = useRef(false);

  const refresh = useCallback(async () => {
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    try {
      do {
        again.current = false;
        try {
          setStatus(await mobileApi.status());
          setError(null);
        } catch (e) {
          setError(errorMessage(e));
        }
      } while (again.current);
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    mountedNow.current = true;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void refresh();
    listen(MOBILE_CHANGED_EVENT, () => void refresh())
      .then((off) => {
        // cleanup 可能已经跑过（`await listen` 期间组件卸载）：那一刻得亲手摘掉它。
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {
        /* 监听挂不上还有轮询兜底；这里没有用户可做的事，不弹提示。 */
      });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [refresh]);

  useEffect(() => {
    // 与挂载同一次提交时，上面那个 effect 刚发过读取：这次不重复，从 5 秒后排起。
    const sameCommitAsMount = mountedNow.current;
    mountedNow.current = false;
    if (!polling) return;
    let timer = 0;
    let stopped = false;
    function schedule() {
      window.clearTimeout(timer);
      if (!stopped && !document.hidden) timer = window.setTimeout(tick, MOBILE_POLL_MS);
    }
    function tick() {
      void refresh().then(schedule);
    }
    function onVisibility() {
      if (document.hidden) window.clearTimeout(timer);
      else tick();
    }
    // 打开面板时现读一次：事件只保证「最后一次变化之后」是新的，「谁在线」得现读。
    if (sameCommitAsMount) schedule();
    else tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [polling, refresh]);

  return { status, error, refresh, setStatus };
}
