/**
 * 终端输出的入口管道：**所有从 SSH 收到、要写进 xterm 的字节都过这里**。
 *
 * 现在它做两件事，都是「必须在下游看到之前处理」的那种：
 *
 * 1. **颜色查询应答**（`lib/terminalOscQuery.ts`）。xterm.js 不实现 OSC 11 应答，
 *    Claude Code 的 `theme:auto` 探不到背景色就恒用 dark —— 亮色主题下用户消息黑块的根因。
 *    查询在入站路径上被拦下并按**当前**主题回写（切主题后自动跟随）。
 * 2. **擦除前截流**（`lib/terminalScreenHistory.ts`）。Claude Code 每次整屏重绘都发
 *    `CSI 3J`（Erase Saved Lines），把 xterm 的 scrollback 擦掉；等它落地就再也拿不到
 *    那一屏了，手机「看历史」需要的那几十屏只能在这里抢。
 *
 * 两件事共用一个约束：**顺序不能反**。`3J` 检测要看的是「真正写进 xterm 的字节」，
 * 所以先过查询剥离（`feed` 的产物）再判擦除；反过来的话，一批只含颜色查询的数据
 * 会被误判成重绘。
 *
 * 为什么要单独一个文件：`useSshTerminalSession` 已经到了体量上限（登记基线 383 行），
 * 而这段逻辑既不依赖 React，也不依赖组件状态，抽出来反而更好测。
 */

import { invoke } from "./tauri";
import { isMobileHistoryActive } from "./mobileDemand";
import { createOscQueryResponder, type OscQueryColors } from "./terminalOscQuery";
import {
  createEraseCapture,
  forgetHistory,
  historyFor,
  snapshotScreen,
  type SnapTerminal,
} from "./terminalScreenHistory";

/** 管道要用的终端能力：读一屏 + 写入（`done` 在解析完成后回调）。 */
export type PipeTerminal = SnapTerminal & { write(data: string, done: () => void): void };

export interface OutputPipe {
  /** 交给 `listenTerminalOutput` 的 write 回调。 */
  feed(data: string, done: () => void): void;
  /** 组件卸载：丢掉挂在队列里的批次，并连同屏幕原文一起清掉这个会话的历史。 */
  dispose(): void;
}

/**
 * @param colors 当前主题下 OSC 查询要回的前景/背景色（`paletteColors(terminalTheme(mode, preset))`）。
 *   传函数而不是对象：用户随时可能切主题，应答必须跟最新的走。
 */
export function createTerminalOutputPipe(
  sessionId: string,
  term: PipeTerminal,
  colors: () => OscQueryColors
): OutputPipe {
  const oscQuery = createOscQueryResponder({
    colors,
    reply: (data) => void invoke("ssh_input", { sessionId, data }).catch(() => {}),
  });
  const capture = createEraseCapture({
    enabled: () => isMobileHistoryActive(sessionId),
    snapshot: () => snapshotScreen(term),
    write: (data, done) => term.write(data, done),
    onSnap: (snap) => {
      // 按 `sessionId` 存：拿到 `tabId` 的是上报方（`useMobileTerminalFrame`）。
      historyFor(sessionId).push(snap);
    },
  });
  return {
    feed: (data, done) => capture.feed(oscQuery.feed(data), done),
    dispose: () => {
      capture.dispose();
      // 屏幕快照里有终端原文，会话真的关掉了就一起丢掉（不落盘、不留在内存）。
      // 注意不能放在断开时：断开的会话仍要能被手机翻历史。
      forgetHistory(sessionId);
    },
  };
}
