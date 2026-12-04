import { useContext, useRef, type MutableRefObject } from "react";
import { Image } from "@tauri-apps/api/image";
import type { Terminal } from "@xterm/xterm";
import { invoke } from "../../lib/tauri";
import type { SshConnection } from "../../lib/types";
import { preparePaste, quoteShellArgIfNeeded } from "../../lib/terminalPaste";
import { sendTerminalUserInput } from "../../lib/terminalUserInput";
import { useViewActive } from "../../lib/viewActivity";
import { useClipboardImagePaste } from "../../hooks/useClipboardImagePaste";
import { toast } from "../ui/toast";
import { TerminalClipboardFiles } from "./useTerminalUpload";
import { useTerminalPaste } from "./useTerminalPaste";

type ClipboardContent =
  | { type: "files"; value: string[] }
  | { type: "text"; value: string }
  | { type: "image"; value: number }
  | { type: "empty" };

interface Args {
  sessionId: string;
  conn: SshConnection;
  cwd: string | null;
  closedRef: MutableRefObject<boolean>;
  termRef: MutableRefObject<Terminal | null>;
  visible: boolean;
  active: boolean;
}

export function useSshClipboardPaste({ sessionId, conn, cwd, closedRef, termRef, visible, active }: Args) {
  const filePaste = useContext(TerminalClipboardFiles);
  const { pasteText, reset } = useTerminalPaste({ sessionId, closedRef, termRef });
  const image = useClipboardImagePaste();
  const reading = useRef(false);
  const paneVisible = useViewActive() && visible;
  const current = useRef({ sessionId, paneVisible, active });
  current.current = { sessionId, paneVisible, active };

  const read = async (imageOnly: boolean) => {
    const term = termRef.current;
    if (reading.current || !term || !paneVisible) return;
    if (closedRef.current) {
      toast("连接已断开，无法粘贴", "error");
      return;
    }
    if (term.options.disableStdin) { reset(); toast("正在拖选，请松开鼠标后再粘贴", "info"); return; }
    const isLive = () => current.current.sessionId === sessionId && termRef.current === term && !closedRef.current && !term.options.disableStdin;
    const canShow = () => isLive() && current.current.paneVisible && (!active || current.current.active);
    const focus = () => {
      const focused = document.activeElement;
      // A right-click menu item may already be gone. Don't interrupt a form opened during the read.
      if (canShow() && (focused === document.body ||
        (current.current.active && !focused?.matches("input, textarea, [contenteditable=true]")))) term.focus();
    };
    const onUploaded = async (paths: string[]) => {
      try {
        if (!isLive()) throw new Error("原终端已断开");
        // Even a quoted path must not send controls or newlines as terminal input.
        // eslint-disable-next-line no-control-regex
        if (paths.some(path => /[\x00-\x1f\x7f-\x9f]/.test(path))) throw new Error("路径含控制字符");
        const input = paths.map(quoteShellArgIfNeeded).join(" ");
        await sendTerminalUserInput(sessionId, preparePaste(input, term.modes.bracketedPasteMode));
        toast(`已上传 ${paths.length} 个文件，路径已填入终端`, "success");
      } catch (err) {
        toast(`上传成功，填入路径失败：${err}。远端路径：${paths.join("、")}`, "warning");
      }
    };

    reading.current = true;
    try {
      const content = await invoke<ClipboardContent>("read_terminal_clipboard", { imageOnly });
      if (!canShow()) {
        if (content.type === "image") await new Image(content.value).close().catch(() => {});
        return;
      }
      if (content.type === "text") {
        await pasteText(content.value, focus);
        return;
      }
      reset();
      if (content.type === "files") {
        await filePaste?.(content.value, { conn, cwd, isLive, canShow, onUploaded });
      } else if (content.type === "image") {
        await image.prepareImage(new Image(content.value), { connId: conn.id, cwd, isLive, canShow, onUploaded });
      } else {
        toast(imageOnly ? "剪贴板里没有图片" : "剪贴板里没有可粘贴的内容", "info");
      }
    } catch (error) {
      reset();
      if (canShow()) toast(`读取剪贴板失败：${error}`, "error");
    } finally {
      reading.current = false;
    }
  };

  return { paste: () => void read(false), pasteImage: () => void read(true), image };
}
