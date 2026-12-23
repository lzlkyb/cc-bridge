import type { Terminal } from "@xterm/xterm";

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

/** 输入法占用按键时浏览器统一上报的 keyCode。 */
const IME_KEY_CODE = 229;

/**
 * 让输入法直接插入的文字不被 xterm 丢掉。
 *
 * 用户报障（2026-12-23）：搜狗中文状态下打英文再按 Shift，字母进不了终端。
 * xterm 6.0 每次 keydown（包括单独的 Shift）都置 `_keyDownSeen`，此后到 keyup 之前的
 * insertText 一律当成「按键已经发过」丢弃，而搜狗正是在这段时间里提交文字。
 *
 * 只在 xterm 自己不会再发一次时才放行，否则会重复上屏：
 * - 组词期间与刚结束时，由 xterm 的 CompositionHelper 发送；
 * - keyCode 229 之后，xterm 会排一个 0ms 检查去比对输入框，检查没跑完前由它发送；
 * - 普通按键还按着时，xterm 已经在 keydown / keypress 里发过。
 *
 * `_keyDownSeen` 是私有字段，升级 xterm 后以 terminalImeGuard.test.ts（跑真 xterm）为准。
 */
export function attachTerminalImeGuard(term: Terminal): () => void {
  const { textarea, element } = term;
  if (!textarea || !element) return () => {};
  const core = (term as unknown as { _core: { _keyDownSeen: boolean } })._core;
  let composing = false;
  let normalKeyDown = false;
  let pendingChecks = 0;

  const waitForXtermCheck = () => {
    pendingChecks += 1;
    setTimeout(() => (pendingChecks -= 1), 0);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.keyCode === IME_KEY_CODE) {
      normalKeyDown = false;
      waitForXtermCheck();
    } else if (!MODIFIER_KEYS.has(e.key)) {
      normalKeyDown = true;
    }
  };
  const onKeyUp = () => {
    normalKeyDown = false;
  };
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    waitForXtermCheck();
  };
  const onInput = (event: Event) => {
    const e = event as InputEvent;
    if (e.inputType !== "insertText" || e.isComposing) return;
    if (composing || normalKeyDown || pendingChecks > 0) return;
    core._keyDownSeen = false;
  };

  // 按键与组词监听挂在 textarea 上、晚于 xterm 注册：我们的 0ms 定时器才会排在它的检查之后。
  textarea.addEventListener("keydown", onKeyDown, true);
  textarea.addEventListener("keyup", onKeyUp, true);
  textarea.addEventListener("compositionstart", onCompositionStart);
  textarea.addEventListener("compositionend", onCompositionEnd);
  // input 相反，必须抢在 xterm 之前：挂到外层元素的捕获阶段。
  element.addEventListener("input", onInput, true);
  return () => {
    textarea.removeEventListener("keydown", onKeyDown, true);
    textarea.removeEventListener("keyup", onKeyUp, true);
    textarea.removeEventListener("compositionstart", onCompositionStart);
    textarea.removeEventListener("compositionend", onCompositionEnd);
    element.removeEventListener("input", onInput, true);
  };
}
