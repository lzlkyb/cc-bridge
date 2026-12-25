import { useEffect, useRef, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { ProgressAddon, type IProgressState } from "@xterm/addon-progress";
import { isOsc133A } from "../lib/terminalStatusbar";
import { sanitizeTitle } from "../lib/terminalTabMeta";
import type { ProgramStatus } from "../lib/terminalProgramStatus";

export type { IProgressState };

/** 标签 meta 增量：只带本次变化的字段。字段名与 TermTabMeta 对齐，可直接喂 patchMeta。 */
export interface TermTabMetaPatch {
  title?: string | null;
  cwd?: string | null;
  branch?: string | null;
  host?: string | null;
  progress?: IProgressState | null;
  /**
   * BEL 铃事件：附事件时间戳。
   * 🔴 不能用 `bell?: boolean` 之类与 TermTabMeta 不同名的信号字段——patchMeta 是
   * 浅合并 Partial<TermTabMeta>，多余字段（TS 结构兼容、不报错）会被**静默丢弃**，
   * bellAt 永远不会被写上，标签铃点永远不亮。
   */
  bellAt?: number;
  /**
   * OSC 7501 程序状态。`null` 是**有意义的写值**（清空），不是「没传」——
   * 断开与重连都靠它把标签上的「运行中」擦掉。
   */
  agent?: ProgramStatus | null;
}

interface Args {
  termRef: RefObject<Terminal | null>;
  onMeta: (patch: TermTabMetaPatch) => void;
  /**
   * OSC 9 通知（iTerm2 协议）：远端程序主动发的通知正文。
   * Claude Code 的 preferredNotifChannel=iterm2 走这条；与 BEL 互补——BEL 只知道
   * 「响铃了」，这条带正文。弹不弹 toast 由组件决定（本 hook 只转发）。
   */
  onNotify?: (text: string) => void;
  /**
   * OSC 7501 程序状态（`useTerminalProtocol` 的返回值）。只读转发给标签栏，
   * 变化粒度与终端事件不同，所以由下面的独立 effect 上报。
   */
  agent?: ProgramStatus | null;
  /** 远端目录与分支（`useTerminalOsc` 的探测结果），标签没有任务名时显示目录。 */
  cwd: string | null;
  branch: string | null;
  /** 会话已断开：不再挂事件（重连由父组件换 sessionId 重挂组件承接）。 */
  closed: boolean;
}

/**
 * 终端内部事件 → 标签栏 meta 的上报桥（P0 批次「标签页友好化」）：
 * - **OSC 0/2 标题** → 净化后上报；回到提示符（OSC 133;A）时清掉，否则被强杀的程序会留下旧标题；
 * - **OSC 9;4 进度**（ConEmu 协议）→ addon-progress 解析后上报，标签画细进度条；
 * - **BEL 铃** → 上报 bell 事件（toast 与否由组件按可见性决定）；
 * - **OSC 7501 程序状态** → 原样转发给标签栏（标签徽标）。
 *
 * WHY 独立成 hook：`useSshTerminalSession` 在体量棘轮基线上（一行不能加），
 * 这三个事件又都只是「监听 → 转发」，不值得塞进任何现有 hook。
 * ProgressAddon 也在这里 load：xterm 允许随时 loadAddon，与其它 addon 无耦合。
 *
 * WHY onMeta 用 ref 承接：调用方传内联箭头函数，进依赖会让本 effect 每次
 * 渲染重跑（反复 loadAddon / 重挂监听）。
 */
export function useTerminalTabMeta({ termRef, onMeta, onNotify, agent = null, cwd, branch, closed }: Args) {
  const onMetaRef = useRef(onMeta);
  onMetaRef.current = onMeta;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  useEffect(() => {
    const term = termRef.current;
    if (!term || closed) return;
    const progressAddon = new ProgressAddon();
    term.loadAddon(progressAddon);

    const offTitle = term.onTitleChange((raw) => {
      onMetaRef.current({ title: sanitizeTitle(raw) });
    });
    // 下面两个只旁听，返回 false 交给 terminalOscAttach 照常处理。xterm 先问后注册的，
    // 本 hook 在 useTerminalOsc 之后调用，所以轮得到。shell 自己的标题写在 PS1 里，比 A 晚到，不会被误清。
    const offPrompt = term.parser.registerOscHandler(133, (data) => {
      if (isOsc133A(data)) onMetaRef.current({ title: null });
      return false;
    });
    const offHost = term.parser.registerOscHandler(7, (data) => {
      const host = /^file:\/\/([^/]+)\//.exec(data)?.[1];
      if (host) onMetaRef.current({ host });
      return false;
    });
    const offProgress = progressAddon.onChange((state) => {
      onMetaRef.current({ progress: state });
    });
    const offBell = term.onBell(() => {
      onMetaRef.current({ bellAt: Date.now() });
    });
    // 🔴 OSC 9 命名空间与 ConEmu 进度（9;4）共享：payload 以 "4;" 开头的是进度事件，
    // 必须放行（返回 false 让 xterm 继续问下一个 handler，即 ProgressAddon），
    // 否则标签进度条会被这里整条截胡。
    const offNotify = term.parser.registerOscHandler(9, (data) => {
      if (data.startsWith("4;")) return false;
      // 正文超长截断：toast 不是阅读区，200 字符足够传达「什么结束了」。
      onNotifyRef.current?.(data.slice(0, 200));
      return true;
    });
    return () => {
      offTitle.dispose();
      offPrompt.dispose();
      offHost.dispose();
      offProgress.dispose();
      offBell.dispose();
      offNotify.dispose();
      progressAddon.dispose();
    };
    // 终端实例由 session hook 创建（其 effect 先于本 effect 运行），termRef 必有值。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂一次；closed 翻转时卸载
  }, [closed]);

  useEffect(() => {
    onMetaRef.current({ cwd, branch });
  }, [cwd, branch]);

  // OSC 7501 单独转发：它的来源是 useTerminalProtocol 的 state（远端上报），不是终端事件，
  // 变化粒度与上面那套监听完全不同，硬塞进同一个 effect 只会反复重挂监听。
  // 🔴 closed 时必须显式写 null：intoTab 重连保留 tabId、React 不重挂组件，
  // 一旦残留就成了「标签上永久挂着一个转圈，其实早断了」。断开 = 没有程序在跑，这是硬事实。
  useEffect(() => {
    onMetaRef.current({ agent: closed ? null : agent });
  }, [agent, closed]);
}
