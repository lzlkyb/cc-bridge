export function shouldOpenCommandPalette(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "k") return false;
  // xterm 的隐藏 textarea 是终端输入焦点；应用输入框沿用原有命令面板快捷键。
  return !(event.target instanceof Element && event.target.closest(".xterm"));
}
