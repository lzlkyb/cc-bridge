import { useCallback, useRef, useState } from "react";
import { invoke } from "../../lib/tauri";
import { toast } from "../ui/toast";
import type { SshConnection } from "../../lib/types";
import { EMPTY_TAB_META, mergeTabMeta, type TermTabMeta } from "../../lib/terminalTabMeta";
import { useClearUnreadOnActivate } from "../../hooks/useClearUnreadOnActivate";
import type { SshOneTimeCredentials } from "../../lib/sshConnectionForm";
import { sessionLimitMessage } from "../../lib/terminalWorkspace";
import { shouldUpdateCloseReason } from "../../lib/terminalSessionPhase";
import type { SshSessionRef } from "./TerminalConnectionItem";
import { useTabCloseUndo } from "./useTabCloseUndo";
/** 新建会话的初始 PTY 尺寸；终端挂载后会立即用真实尺寸 resize 一次。 */
const INITIAL_ROWS = 30;
const INITIAL_COLS = 100;

/** 标签身份的递增计数。不用 crypto.randomUUID：只要在本次运行内唯一就够了。 */
let tabSeq = 0;
const nextTabId = () => `tab-${++tabSeq}`;
export type TerminalStartup = { directory?: string; tmuxSession?: string; createTmux?: boolean };

/**
 * 终端会话集合的全部状态转移：连接 / 断开 / 重连 / 关标签。
 *
 * 核心设定：**断开不等于移除**。会话断开后只是被打上 `closedReason`，终端仍挂着，
 * 历史输出可读可复制，并能原地重连。以前的做法是直接从数组里删掉，后果是：
 * `term.write("[连接失败] …")` 写完组件就卸载了（xterm 的 write 攒到 rAF 才刷），
 * 那行原因**从来没机会渲染**，用户只看到标签凭空消失。
 */
export function useSshSessions() {
  const [sessions, setSessions] = useState<SshSessionRef[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  // 连接进行中：列表项灰显「连接中…」+ 按钮 loading（纯前端态，无后端依赖）。
  const [connectingIds, setConnectingIds] = useState<Set<string>>(new Set());
  const [connectionErrors, setConnectionErrors] = useState<Record<string, string>>({});
  const connectingId = [...connectingIds].slice(-1)[0] ?? null;
  // 连接重入闸（ref 而非上面的 state：同一帧内的连点两次读到的都是旧 state，挡不住）。
  // 没有它，双击连接按钮会并发出两个 ssh_connect、开出两个重复标签。
  const connectingIdsRef = useRef<Set<string>>(new Set());
  // 标签 meta（OSC 标题 / 进度 / 铃），由 SshTerminal 经 patchMeta 上报，标签栏展示。
  // 按 sessionId 存：重连换 sessionId，旧 key 随 closeTab / dropConnection 清理。
  const [metaBySession, setMetaBySession] = useState<Record<string, TermTabMeta>>({});

  // 事件回调（ssh_closed / ssh_connect_failed）需要读到**当下**的会话列表来去重，
  // 而它们是稳定回调、拿不到最新的 state。所有写入都走 patch，ref 与 state 始终同步。
  const sessionsRef = useRef<SshSessionRef[]>([]);
  const patch = useCallback((fn: (prev: SshSessionRef[]) => SshSessionRef[]) => {
    sessionsRef.current = fn(sessionsRef.current);
    setSessions(sessionsRef.current);
  }, []);

  const { retainedSessions, markClosed: markPendingClosed, liveCount, schedule, dropConnection: dropPendingConnection } = useTabCloseUndo(patch, setActiveId);

  /** 上报/修改某会话的标签 meta（标题、进度、铃、OSC 7501 程序状态）。浅合并，只写传入的字段。 */
  const patchMeta = useCallback((sessionId: string, p: Partial<TermTabMeta>) => {
    setMetaBySession((m) => {
      const cur = m[sessionId] ?? EMPTY_TAB_META;
      const next = mergeTabMeta(cur, p);
      return next === cur ? m : { ...m, [sessionId]: next };
    });
  }, []);

  // 「看过即读」：切标签时把离开的和进入的两个都清（六条激活入口逐个补必漏，见 hook 头注）。
  useClearUnreadOnActivate(activeId, setMetaBySession);

  /** 断线只通知一次，后到的具体原因更新横幅和连接详情。 */
  const markClosed = useCallback(
    (sessionId: string, reason: string) => {
      if (markPendingClosed(sessionId, reason)) return;
      const cur = sessionsRef.current.find((s) => s.sessionId === sessionId);
      if (!cur || !shouldUpdateCloseReason(cur.closedReason, reason)) return;
      patch((prev) =>
        prev.map((s) => (s.sessionId === sessionId ? { ...s, closedReason: reason } : s)),
      );
      if (!cur.closedReason) toast(`${cur.conn.name || cur.conn.host}：${reason}`, "error");
    },
    [patch, markPendingClosed],
  );

  /**
   * 连接。三种落点，优先级从上到下：
   *
   * - `intoTab`：重连指定标签。**保留 tabId**，只换 sessionId——React 不重挂，
   *   xterm 实例和它的历史输出都活着。
   * - `newTab`：强制另开一个。以前同一台机器只能开一个终端，
   *   想一边 `tail -f` 一边敲命令就得开两个 app。
   * - 都没传：有活着的就切过去；否则原位复用该连接残留的已断开标签（位置不跳）；
   *   再否则追加。
   */
  const connect = useCallback(
    async (conn: SshConnection, opts?: { newTab?: boolean; intoTab?: string; forSplit?: boolean; credentials?: SshOneTimeCredentials; startup?: TerminalStartup }) => {
      if (!opts?.newTab && !opts?.intoTab && !opts?.forSplit) {
        const live = sessionsRef.current.find((s) => s.conn.id === conn.id && !s.closedReason && !s.splitOnly);
        if (live) {
          setActiveId(live.sessionId);
          return null;
        }
      }
      // 同一连接的连接请求已在飞：吃掉重复点击（双击 / 回车连发），避免双标签。
      if (connectingIdsRef.current.has(conn.id)) return null;
      // 会话数闸：到顶后**一次都不发** ssh_connect——远端的拒绝信息只是「失败」，
      // 远不如提前说清「已达上限，先断开不用的标签」。断开的标签不计入（它们不占 sshd 会话）。
      const overLimit = sessionLimitMessage(sessionsRef.current.filter((s) => !s.closedReason).length + liveCount() + connectingIdsRef.current.size);
      if (overLimit) {
        toast(overLimit, "info");
        return null;
      }
      connectingIdsRef.current.add(conn.id);
      setConnectingIds(new Set(connectingIdsRef.current));
      setConnectionErrors(prev => ({ ...prev, [conn.id]: "" }));
      try {
        const sessionId = await invoke<string>("ssh_connect", {
          args: { connectionId: conn.id, rows: INITIAL_ROWS, cols: INITIAL_COLS, ...opts?.credentials, ...(opts?.startup && { startup: opts.startup }) },
        });
        // An explicit reconnect owns exactly one tab. Close the transport if that tab was dismissed meanwhile.
        const previous = opts?.intoTab ? sessionsRef.current.find(session => session.tabId === opts.intoTab) : undefined;
        if (opts?.intoTab && !previous) {
          await invoke("ssh_disconnect", { sessionId }).catch(() => undefined);
          return null;
        }
        let createdTabId: string | null = null;
        patch((prev) => {
          // 找要复用的标签：指定了就找它，否则找本连接第一个已断开的；newTab 不复用。
          const idx = opts?.intoTab
            ? prev.findIndex((s) => s.tabId === opts.intoTab)
            : opts?.newTab || opts?.forSplit
              ? -1
              : prev.findIndex((s) => s.conn.id === conn.id && s.closedReason && !s.splitOnly && !s.tmuxSession);
          if (idx < 0) {
            createdTabId = nextTabId();
            return [
              ...prev,
              { tabId: createdTabId, sessionId, conn, closedReason: null, splitOnly: opts?.forSplit || undefined, ...opts?.startup?.tmuxSession && { tmuxSession: opts.startup.tmuxSession } },
            ];
          }
          const next = [...prev];
          // 展开旧项以**保留 tabId**，这正是历史输出能活下来的原因。
          next[idx] = { ...next[idx], sessionId, conn, closedReason: null };
          return next;
        });
        // 分屏会话不抢焦点：主视图仍停在宿主标签（forSplit 语义，见 SshSessionRef.splitOnly）。
        if (!opts?.forSplit) setActiveId(sessionId);
        // 重连等待中副格可能已拆出，只跟随仍选中旧会话的标签。
        else if (previous) setActiveId(cur => cur === previous.sessionId ? sessionId : cur);
        // 前台可见的连接成功提示（注意：进程起来不等于认证成功，
        // 宽限期内失败会由 ssh_connect_failed 补一条带原因的错误提示）。
        if (opts?.startup?.tmuxSession) toast(`正在连接远端会话 ${opts.startup.tmuxSession}`, "info");
        else toast(`SSH 已连接 ${conn.username}@${conn.host}:${conn.port}`, "success");
        return createdTabId;
      } catch (e) {
        setConnectionErrors(prev => ({ ...prev, [conn.id]: String(e) }));
        toast(`连接失败：${e}`, "error");
        return null;
      } finally {
        connectingIdsRef.current.delete(conn.id);
        setConnectingIds(new Set(connectingIdsRef.current));
      }
    },
    [patch, liveCount],
  );

  /**
   * 会话恢复（lib/terminalSessionRestore）：按快照重建「未连接」占位标签。
   *
   * 占位项用假 sessionId（`restore:` 前缀）+ `closedReason: "restored"` 哨兵：
   * 渲染层（TerminalPanes）见到 restored 哨兵就不挂 SshTerminal，改挂恢复占位卡。
   * 用户点「恢复连接」走 intoTab —— connect 按 tabId 展开旧项换真 sessionId，
   * 占位转正，正是「重连保留标签」的现成路径。
   */
  const addRestoredTab = useCallback(
    (conn: SshConnection, label?: string, tmuxSession?: string): string => {
      const tabId = nextTabId();
      patch((prev) => [
        ...prev,
        { tabId, sessionId: `restore:${tabId}`, conn, closedReason: "restored", label, ...(tmuxSession && { tmuxSession }) },
      ]);
      return tabId;
    },
    [patch],
  );

  /** 用户主动断开：杀进程，但**保留标签**。 */
  const disconnect = useCallback(
    async (sessionId: string) => {
      // 先置断开态：随后到达的 ssh_closed 会被 markClosed 的守卫吃掉，不再多弹一条 toast
      // （用户自己点的断开，没必要再告知一遍）。
      patch((prev) =>
        prev.map((s) =>
          s.sessionId === sessionId ? { ...s, closedReason: s.closedReason ?? "已手动断开" } : s,
        ),
      );
      try {
        await invoke("ssh_disconnect", { sessionId });
      } catch {
        /* 已断开也继续保持 UI 一致 */
      }
    },
    [patch],
  );

  /** 真正移除标签（已断开的会话）。 */
  const closeTab = useCallback(
    (sessionId: string) => {
      const prev = sessionsRef.current;
      const idx = prev.findIndex((s) => s.sessionId === sessionId);
      if (idx < 0) return;
      const session = prev[idx];
      const next = prev.filter((s) => s.sessionId !== sessionId);
      patch(() => next);
      setMetaBySession((m) => {
        if (!(sessionId in m)) return m;
        const { [sessionId]: _drop, ...rest } = m;
        return rest;
      });
      // 关掉当前标签后激活相邻会话（优先右邻、没有则左邻），而不是掉进空面板——
      // 以前直接置 null，于是标签栏上明明还剩几个会话，右边却显示「从左侧选择一个连接开始」。
      // 🔴 跳过 splitOnly：那是别的标签分屏里的会话，激活它主视图会落到一个不存在的标签上。
      setActiveId((cur) =>
        cur === sessionId
          ? (() => {
              const visible = next.filter((s) => !s.splitOnly);
              return visible.length ? visible[Math.min(idx, visible.length - 1)].sessionId : null;
            })()
          : cur,
      );
      // 断开标签也保留画布；撤销恢复阅读，不会建立新连接。
      schedule(session, idx);
    },
    [patch, schedule],
  );

  /** 收起分屏仅把副格变为独立标签；稳定的 tabId 让画布与历史继续存活。 */
  const releaseSplit = useCallback((tabId: string) => {
    const session = sessionsRef.current.find(s => s.tabId === tabId);
    if (!session) return;
    patch(prev => prev.map(s => s.tabId === tabId ? { ...s, splitOnly: undefined } : s));
    setActiveId(current => current ?? session.sessionId);
  }, [patch]);

  /** 连接被删除：断掉它的全部会话并移除标签（连接都没了，留着死标签无意义）。 */
  const dropConnection = useCallback(
    (connId: string) => {
      dropPendingConnection(connId);
      const linked = sessionsRef.current.filter((s) => s.conn.id === connId);
      for (const s of linked) {
        void invoke("ssh_disconnect", { sessionId: s.sessionId }).catch(() => {});
      }
      const next = sessionsRef.current.filter((s) => s.conn.id !== connId);
      patch(() => next);
      setMetaBySession((m) => {
        const drop = new Set(linked.map((s) => s.sessionId));
        let changed = false;
        const rest: Record<string, TermTabMeta> = {};
        for (const k of Object.keys(m)) {
          if (drop.has(k)) {
            changed = true;
          } else {
            rest[k] = m[k];
          }
        }
        return changed ? rest : m;
      });
      setActiveId((cur) =>
        linked.some((s) => s.sessionId === cur) ? (next.find(s => !s.splitOnly)?.sessionId ?? null) : cur,
      );
    },
    [patch, dropPendingConnection],
  );

  /** 重命名标签（双击标签名）。空字符串（含纯空格）= 恢复默认名（连接名或主机名）。 */
  const renameTab = useCallback(
    (tabId: string, label: string) => {
      // trim 放在状态层：调用方（输入框）已经 trim 过，但状态层要能自己扛住脏值。
      const next = label.trim();
      patch((prev) =>
        prev.map((s) => (s.tabId === tabId ? { ...s, label: next || undefined } : s)),
      );
    },
    [patch],
  );

  return {
    currentSessions: () => sessionsRef.current,
    sessions,
    retainedSessions,
    activeId,
    connectingId, connectingIds, connectionErrors,
    metaBySession,
    setActiveId,
    connect,
    disconnect,
    closeTab,
    attachSplit: (tabId: string) => patch(prev => prev.map(s => s.tabId === tabId ? { ...s, splitOnly: true } : s)),
    releaseSplit,
    markClosed,
    dropConnection,
    patchMeta,
    renameTab,
    addRestoredTab,
  };
}
