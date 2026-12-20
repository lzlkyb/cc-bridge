import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../lib/tauri";
import type { AuditPage } from "../lib/types";
import { auditFilter, changeAuditFilter, type AuditView } from "../lib/auditQuery";
import { useAppHidden } from "../lib/appVisibility";

const initial: AuditView = { page: 1, pageSize: 50, query: "", tool: "", status: "all" };

/// 性能面板（page_size=500）的最小刷新间隔。见事件回调里的注释。
const PERF_REFRESH_MS = 5000;

/// `active` = 本页当前是否可见（App 的 `activeTab === "log"`）。
///
/// 🔴 日志页是 `keepMounted` 的：切走不卸载，所以「挂载」不等于「用户在
/// 看」。`active` 同时控制两件事——后端事件流的订阅开关、以及 60s 兜底轮询的
/// `enabled`。少了它，用户停在连接页时仍在为每一批审计刷新并在后台拉数据。
export function useAuditLog(active = true) {
  const [view, setView] = useState(initial);
  const [search, setSearch] = useState("");
  const appHidden = useAppHidden();
  const queryClient = useQueryClient();
  const perfInvalidatedAt = useRef(0);
  // 输入立即显示，IPC 查询合并短时间内的键入；提交关键词和回到第一页同时发生。
  useEffect(() => {
    const timer = setTimeout(() => setView(v => v.query === search.trim() ? v : changeAuditFilter(v, { query: search.trim() })), 180);
    return () => clearTimeout(timer);
  }, [search]);
  const filter = useMemo(() => auditFilter(view), [view]);

  // 事件驱动：后端把审计落盘**合并后** emit `audit:appended`（audit.rs 单一漏斗，
  // 200ms 合并窗口），前端即时失效缓存 —— 日志页从「10s 一刷」变成逐条活起来。
  // 500ms 防抖收敛突发（batch / 高频工具调用时一次失效顶一串事件）。
  // 窗口隐藏 / 切到别的页面时一律不订阅（规则 8）：回来时重新订阅，
  // 并由轮询/焦点刷新补上。
  //
  // 🔴 **必须同时开关后端的事件流**（`set_audit_stream`）：Tauri 的 emit 不看有没有
  // 监听者，多 agent 时每秒几十~几百条会把 UI/JS 线程打满（macOS 上尤其明显）。
  // 订阅是「这一页真的在看」才有，离开就在后端断掉、零成本。
  useEffect(() => {
    if (appHidden || !active) {
      void invoke("set_audit_stream", { on: false }).catch(() => {});
      return;
    }
    let un: (() => void) | undefined;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void invoke("set_audit_stream", { on: true }).catch(() => {
      // 后端不存在这个命令（旧版本 / 测试环境）时不影响轮询兜底。
    });
    void listen("audit:appended", () => {
      if (timer != null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void queryClient.invalidateQueries({ queryKey: ["auditLog"] });
        // 性能面板是 page_size=500 的大响应（macOS 上还要经 WKURLSchemeHandler
        // 在主线程整块 copy 一次），按事件频率刷它没有意义：5s 一次足够看趋势，
        // 却把这条 IPC 的字节量压掉一个数量级。
        const now = Date.now();
        if (now - perfInvalidatedAt.current >= PERF_REFRESH_MS) {
          perfInvalidatedAt.current = now;
          void queryClient.invalidateQueries({ queryKey: ["auditLogPerf"] });
        }
      }, 500);
    }).then((f) => {
      // listen 异步返回：切页 / 窗口隐藏时 effect 可能已经清理过，这时要立刻注销，否则监听器永久挂着。
      if (disposed) f();
      else un = f;
    });
    return () => {
      disposed = true;
      un?.();
      if (timer != null) clearTimeout(timer);
      void invoke("set_audit_stream", { on: false }).catch(() => {});
    };
  }, [appHidden, active, queryClient]);

  // 轮询降级为 60s 兜底：主刷新已是事件驱动，这里只防事件丢失的尾部场景。
  // 页面不可见时连兜底也不跑（`keepMounted` 下这个判断才是真省）。
  const visible = !appHidden && active;
  const query = useQuery<AuditPage>({
    queryKey: ["auditLog", view.page, view.pageSize, filter],
    queryFn: () => invoke<AuditPage>("get_audit_log", { page: view.page, page_size: view.pageSize, filter }),
    enabled: visible,
    refetchInterval: visible ? 60000 : false,
    placeholderData: previous => previous,
  });
  const setPage = useCallback((page: number) => setView(v => ({ ...v, page })), []);
  const setPageSize = useCallback((pageSize: number) => setView(v => ({ ...v, page: 1, pageSize })), []);
  const setToolFilter = useCallback((tool: string) => setView(v => changeAuditFilter(v, { tool })), []);
  const setStatusFilter = useCallback((status: AuditView["status"]) => setView(v => changeAuditFilter(v, { status })), []);
  const resetFilters = useCallback(() => { setSearch(""); setView(v => ({ ...initial, pageSize: v.pageSize })); }, []);
  return { ...query, ...view, filter, search, setSearch, setPage, setPageSize, setToolFilter, setStatusFilter, resetFilters, appHidden, pending: query.isFetching || search.trim() !== view.query };
}
