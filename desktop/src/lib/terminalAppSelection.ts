import type { Terminal } from "@xterm/xterm";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { toast } from "../components/ui/toast";

/**
 * 程序自己的选区：Claude Code 全屏模式带完整的应用内选择。
 *
 * 它的选择比终端本地选区强：拖到边缘会自己滚，内容滚出视口前先抓下来，所以能跨多屏选；
 * 松手自动复制，SSH 下经 OSC 52 交给我们写系统剪贴板。终端本地选区做不到这些：TUI 在本机
 * 只留一屏，选区最多一屏（2026-12-10 探针 desktop/scripts/probe-term-edge-scroll.mjs 实测）。
 * 所以认出是这类程序时，普通拖拽交给它，不再拦成本地选区。
 *
 * 可代价是右键菜单与复制快捷键看不到本地选区。这里记下程序最近一次复制的文字，让它们也能用。
 */

/** 自带选择功能的程序（OSC 7501 的 app 字段）。 */
const SELF_SELECTING_APPS = new Set(["claude-code"]);

/**
 * Claude Code 的终端标题开头的转圈字符（2026-12-06 实测，见 hooks/useMobileBridgeSessions.ts 头注）。
 * 不依赖远端状态钩子就能认出它：2026-12-10 用户那台机器没装钩子，标题是「✳ cc bridge桥工具测试」。
 */
const CLAUDE_TITLE_MARKS = new Set(["✳", "✻", "✽"]);

/** 程序松手后多久内发来的 OSC 52 算「松手自动复制」（而不是用户用键盘主动复制）。 */
export const AUTO_COPY_WINDOW_MS = 1500;

/** 程序复制记录的有效期：超过就不再拿来用，免得右键复制到早就忘了的内容。 */
export const APP_COPY_TTL_MS = 10 * 60 * 1000;

const PROGRAM = new WeakMap<Terminal, string | null>();
const TITLE_MARKED = new WeakMap<Terminal, boolean>();
const COPIED = new WeakMap<Terminal, { text: string; at: number }>();
const RELEASED = new WeakMap<Terminal, { at: number; hold: boolean }>();

/** OSC 7501 上报的程序身份（程序结束或状态清空时传 null）。 */
export function noteProgram(term: Terminal, app: string | null): void {
  PROGRAM.set(term, app);
}

/** 终端标题变了（OSC 0/2）。 */
export function noteTitle(term: Terminal, title: string): void {
  TITLE_MARKED.set(term, CLAUDE_TITLE_MARKS.has(Array.from(title.trimStart())[0] ?? ""));
}

/**
 * 这个终端里的程序是否自带选择。两条路任一满足：状态钩子上报的程序身份，或标题开头是 Claude Code 的转圈字符。
 * 都认不出就是 false，调用方按用户设置走。程序退出后身份可能还残留，但那时鼠标追踪已关、
 * 本来就走原生选区，不会误判。
 */
export function ownsSelection(term: Terminal): boolean {
  return SELF_SELECTING_APPS.has(PROGRAM.get(term) ?? "") || TITLE_MARKED.get(term) === true;
}

/**
 * 一次交给程序的鼠标手势松手了。`hold` = 用户关了「选中即复制」：紧接着程序发来的自动复制
 * 只记下、不写剪贴板，等用户右键「复制」或按复制快捷键。这样这个开关对程序自己的选区也算数。
 */
export function noteProgramRelease(term: Terminal, hold: boolean, now = Date.now()): void {
  RELEASED.set(term, { at: now, hold });
}

/**
 * 刚到的这条 OSC 52 是否要暂缓写入：只管松手后 {@link AUTO_COPY_WINDOW_MS} 内的。
 * 窗口外的（如在 Claude Code 里按 Ctrl+C、vim 的 "+y）是用户主动复制，照常写。
 */
export function holdsAutoCopy(term: Terminal, now = Date.now()): boolean {
  const released = RELEASED.get(term);
  return !!released && released.hold && now - released.at <= AUTO_COPY_WINDOW_MS;
}

/** 程序经 OSC 52 成功写入剪贴板的文字。 */
export function noteAppCopy(term: Terminal, text: string, now = Date.now()): void {
  COPIED.set(term, { text, at: now });
}

/** 在这个终端里打字或开始新的拖拽时作废：那之后的「复制」不该再指向旧内容。 */
export function forgetAppCopy(term: Terminal): void {
  COPIED.delete(term);
}

/** 有效期内的程序复制文字；没有或已过期返回 null。 */
export function recentAppCopy(term: Terminal, now = Date.now()): string | null {
  const copied = COPIED.get(term);
  if (!copied) return null;
  if (now - copied.at > APP_COPY_TTL_MS) {
    COPIED.delete(term);
    return null;
  }
  return copied.text;
}

/** 把程序复制过的文字再写一次剪贴板（右键「复制」、复制快捷键在没有本地选区时用）。 */
export function copyAppSelection(text: string): void {
  void writeText(text).then(() => toastCopied(text), () => toast("复制失败", "error"));
}

/** 与本地选区复制同一句提示（terminalSelection.ts 的 copyCapturedTerminalSelection）。 */
export function toastCopied(text: string): void {
  toast(`已复制 ${text.length} 字`, "success");
}
