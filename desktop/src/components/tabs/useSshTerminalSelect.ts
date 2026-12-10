import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { attachContextMenuGuard } from "../../lib/terminalContextMenu";
import { attachSelectionKeepGuard } from "../../lib/terminalSelectionKeep";
import { attachSelectWheelGuard, isTuiScrollbarTarget } from "../../lib/terminalScroll";
import { mouseTrackingActive } from "../../lib/terminalMouse";
import { beginSelection, isSynthMouse, replayMouseUp } from "../../lib/terminalSelectGesture";
import { isSelectHold } from "../../lib/terminalInputHold";
import { abortPointerGesture, beginDragFromDown, endPointerGesture, finishPlainClick, holdInputAtDown } from "../../lib/terminalPointerGate";
import { copyAppSelection, forgetAppCopy, noteProgramRelease, noteTitle, ownsSelection, recentAppCopy } from "../../lib/terminalAppSelection";
import { captureTerminalSelection, copyCapturedTerminalSelection, extendTerminalSelection, rememberSelectionShape, type TerminalSelection } from "../../lib/terminalSelection";

interface Args {
  termRef: RefObject<Terminal | null>;
  focusedRef: MutableRefObject<boolean>;
  dragSelectEnabled: boolean;
  copyOnSelectEnabled: boolean;
  visible: boolean;
}

const REDRAW_SELECTION_MS = 5000;

/** 复制动作；`fromApp` 表示复制的是程序自己选区里的文字（菜单据此换提示）。 */
export type CopyAction = (() => void) & { fromApp?: boolean };

interface PointerGesture {
  id: number;
  x: number;
  y: number;
  column: boolean;
  force: boolean;
  selecting: boolean;
  deferred: boolean;
}

/** xterm owns selection and scrollback. This hook routes each pointer sequence to one owner. */
export function useSshTerminalSelect(args: Args) {
  const { termRef, focusedRef } = args;
  const options = useRef(args);
  options.current = args;
  const [selectMode, setSelectMode] = useState(false);
  const [shiftActive, setShiftActive] = useState(false);
  const [dragSelecting, setDragSelecting] = useState(false);
  const selectModeRef = useRef(false);
  selectModeRef.current = selectMode;

  const completedSelection = useRef<{ term: Terminal; selection: TerminalSelection; until: number } | null>(null);
  useLayoutEffect(() => { if (!args.visible) completedSelection.current = null; }, [args.visible]);
  const readSelection = useCallback(() => {
    const term = termRef.current;
    if (!term) return null;
    const live = captureTerminalSelection(term);
    if (live) return live;
    const completed = completedSelection.current;
    if (completed?.term === term && performance.now() < completed.until) return completed.selection;
    completedSelection.current = null;
    return null;
  }, [termRef]);
  /** 没有本地选区时，退到程序（Claude Code）刚经 OSC 52 复制过的文字：它的选区在程序里，本地看不到。 */
  const appCopyText = useCallback(() => {
    const term = termRef.current;
    return term ? recentAppCopy(term) : null;
  }, [termRef]);
  const getCopyAction = useCallback((): CopyAction | undefined => {
    const selection = readSelection();
    if (selection) return () => copyCapturedTerminalSelection(selection);
    const text = appCopyText();
    return text === null ? undefined : Object.assign(() => copyAppSelection(text), { fromApp: true });
  }, [readSelection, appCopyText]);
  const copySelection = useCallback(() => {
    const selection = readSelection();
    const text = selection ? null : appCopyText();
    if (text !== null) copyAppSelection(text);
    else copyCapturedTerminalSelection(selection);
  }, [readSelection, appCopyText]);
  const copyRawSelection = useCallback(() => {
    copyCapturedTerminalSelection(readSelection(), { raw: true });
  }, [readSelection]);

  const attach = useCallback((term: Terminal, container: HTMLElement) => {
    const win = container.ownerDocument.defaultView ?? window;
    const doc = container.ownerDocument;
    let pointer: PointerGesture | undefined;
    const detachMenu = attachContextMenuGuard(term, container);
    const detachKeep = attachSelectionKeepGuard(term, container);
    const detachWheel = attachSelectWheelGuard(container, () => term, () => !!pointer?.selecting);

    const cancel = () => {
      const aborted = pointer;
      pointer = undefined;
      completedSelection.current = null;
      // The preference path starts with a native down while input is held. Remove its
      // xterm mouseup listener before reopening input, or a late release can reach the TUI.
      if (aborted?.deferred && isSelectHold(term)) replayMouseUp(term, aborted.x, aborted.y);
      // 原生程序已收到按下时，取消也必须结束那次手势，避免远端按钮一直处于按住状态。
      if (aborted && !aborted.deferred && !aborted.selecting) replayMouseUp(term, aborted.x, aborted.y);
      if (aborted?.selecting) term.clearSelection();
      abortPointerGesture(term);
      setDragSelecting(false);
      setShiftActive(false);
    };
    const begin = (e: PointerEvent) => {
      if (e.button !== 0 || isTuiScrollbarTarget(e.target)) return;
      const screen = term.element?.querySelector?.(".xterm-screen");
      if (screen && !screen.contains(e.target as Node)) return;
      // 新的点按或拖拽：程序上一次复制的内容不再代表「当前选区」。
      forgetAppCopy(term);
      if (pointer) {
        if (pointer.id !== e.pointerId) return;
        cancel();
      }
      completedSelection.current = null;
      rememberSelectionShape(term, false);
      if (e.shiftKey) setShiftActive(true);
      const tracked = mouseTrackingActive(term);
      const force = e.shiftKey || e.altKey || selectModeRef.current;
      pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, column: e.altKey, force,
        // 自带选择的程序（Claude Code）不拦：它的选择能拖到边缘自动滚、跨多屏，本地选区最多一屏。
        // Shift / 选择模式仍能强制本地选区。
        selecting: !tracked || force,
        deferred: tracked && !force && options.current.dragSelectEnabled && !ownsSelection(term) };
      holdInputAtDown(term, e, force, pointer.deferred);
    };
    const mouseDown = (e: MouseEvent) => {
      if (!pointer?.selecting || e.button !== 0 || isSynthMouse(e)) return;
      beginSelection(term, e.clientX, e.clientY, pointer.column, e.detail || 1);
      if (pointer.force && mouseTrackingActive(term)) {
        // The synthetic event carries xterm's platform force-selection modifier.
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    };
    const move = (e: PointerEvent) => {
      if (!pointer || pointer.id !== e.pointerId) return;
      if (!(e.buttons & 1)) { cancel(); return; }
      if (!pointer.deferred || pointer.selecting || Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y) < 4) return;
      pointer.selecting = true;
      setDragSelecting(true);
      beginDragFromDown(term, pointer.x, pointer.y, pointer.column);
    };
    const up = (e: PointerEvent) => {
      if (!pointer || pointer.id !== e.pointerId || e.button !== 0) return;
      const owner = e.target instanceof Element ? e.target.closest(".ssh-terminal") : null;
      if (owner && !owner.contains(container)) { cancel(); return; }
      const completed = pointer;
      pointer = undefined;
      setDragSelecting(false);
      if (!completed.selecting) {
        // 这次手势交给了程序：它若松手自动复制（Claude Code、tmux），是否写剪贴板听「选中即复制」的。
        if (mouseTrackingActive(term)) noteProgramRelease(term, !options.current.copyOnSelectEnabled);
        finishPlainClick(term, completed.x, completed.y, e);
        return;
      }
      rememberSelectionShape(term, completed.column);
      // Snapshot before releasing the pending fit, which can clear xterm's live range.
      const selection = captureTerminalSelection(term);
      completedSelection.current = selection ? { term, selection, until: performance.now() + REDRAW_SELECTION_MS } : null;
      endPointerGesture(term);
      if (options.current.copyOnSelectEnabled && selection) copyCapturedTerminalSelection(selection);
    };
    const cancelPointer = (e: PointerEvent) => { if (pointer?.id === e.pointerId) cancel(); };
    const focusChanged = (e: FocusEvent) => {
      if (pointer && e.target instanceof Node && !container.contains(e.target)) cancel();
      const pane = e.target instanceof Element ? e.target.closest(".ssh-terminal") : null;
      if (pane && !pane.contains(container)) completedSelection.current = null;
    };
    const keydown = (e: KeyboardEvent) => {
      if (!focusedRef.current || e.isComposing) return;
      if (e.key === "Shift") setShiftActive(true);
      if (!pointer && selectModeRef.current && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && extendTerminalSelection(term, e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const keyup = (e: KeyboardEvent) => { if (e.key === "Shift") setShiftActive(false); };
    // 在这个终端里打字：程序上一次复制的内容作废（程序若按 Ctrl+C 复制会再发 OSC 52，重新记下）。
    const keySub = term.onKey?.(() => forgetAppCopy(term));
    // 标题开头是 Claude Code 的转圈字符就算认出它：远端没装状态钩子也认得出。
    const titleSub = term.onTitleChange?.(title => noteTitle(term, title));
    const bufferChange = term.buffer?.onBufferChange(() => {
      completedSelection.current = null;
      rememberSelectionShape(term, false);
      if (pointer) cancel();
    });
    container.addEventListener("pointerdown", begin, true);
    container.addEventListener("mousedown", mouseDown, true);
    win.addEventListener("pointermove", move);
    win.addEventListener("pointerup", up, true);
    win.addEventListener("pointercancel", cancelPointer, true);
    win.addEventListener("blur", cancel);
    doc.addEventListener("focusin", focusChanged);
    win.addEventListener("keydown", keydown, true);
    win.addEventListener("keyup", keyup, true);
    return () => {
      container.removeEventListener("pointerdown", begin, true);
      container.removeEventListener("mousedown", mouseDown, true);
      win.removeEventListener("pointermove", move);
      win.removeEventListener("pointerup", up, true);
      win.removeEventListener("pointercancel", cancelPointer, true);
      win.removeEventListener("blur", cancel);
      doc.removeEventListener("focusin", focusChanged);
      win.removeEventListener("keydown", keydown, true);
      win.removeEventListener("keyup", keyup, true);
      bufferChange?.dispose();
      keySub?.dispose();
      titleSub?.dispose();
      detachWheel();
      detachMenu();
      detachKeep();
      completedSelection.current = null;
      if (pointer?.selecting) term.clearSelection();
      abortPointerGesture(term);
    };
  }, [focusedRef]);

  return { selectMode, shiftActive, dragSelecting, toggleSelectMode: () => setSelectMode(value => !value),
    copySelection, copyRawSelection, getCopyAction, attach };
}
