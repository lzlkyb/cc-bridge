import type { Terminal } from "@xterm/xterm";
import { isSelectHold, setSelectHold } from "./terminalInputHold";
import { createScrollBarView } from "./terminalScrollBarView";
import {
  acceptsRemoteWheel,
  isSynthWheel,
  isTuiScrollUiTarget,
  notePointer,
  ownerOf,
  scrollRemoteLines,
  type WheelOwner,
} from "./terminalScroll";
import {
  TUI_EDGE_SEQ,
  TUI_MAX_WHEEL_PER_FRAME,
  TUI_VIRTUAL_TOTAL,
  createScrollCursor,
  dragDeltaLines,
  planDrag,
  wheelCounts,
} from "./terminalThumbMath";

/**
 * 终端滚动 UI 的**接线层**：位置状态机 + 事件 → 远端。
 *
 * 三层分工：几何与位置模型在 `terminalThumbMath.ts`（纯函数），DOM 与渲染在
 * `terminalScrollBarView.ts`，这里只做「什么时候改位置、什么时候把 wheel 发出去」。
 *
 * ## 为什么要自绘（2026-12-08）
 *
 * `local` 档（普通屏 + 无鼠标追踪）xterm 原生滑块是**真实的**——位置来自
 * `viewportY / baseY`，不用动它。但 `forward` / `forwardMain` 这两档里，滚轮被远端程序
 * 接管、由它自己滚内容，xterm 的 `viewportY` 一直停在底部 ⇒ **原生滑块恒贴底**，
 * 用户明明已经滚到上面，条子还在下面。这不是「没有滚动条」，是「滚动条说谎」。
 *
 * 所以这两档必须**替换**原生条：给终端根加 `data-tui-scrollbar-owned`，CSS 里把
 * `.xterm-scrollable-element > .scrollbar > .slider` 藏掉（只藏，不改 xterm 的滚动模型，
 * 退出该档立刻恢复），再叠一条自绘 thumb。
 *
 * ## 拖动 = 合成 wheel，不是 `scrollLines`
 *
 * 拖动的语义必须与滚轮一致（远端只认滚轮），所以每移动一格就合成一个 `WheelEvent`
 * （`deltaMode=LINE`），交给 xterm 编码成 SGR 报告。复用 [`scrollRemoteLines`]：它已经处理了
 * 「按真实指针坐标做命中测试」和「单次 ≤8 行」——Claude Code 的滚轮是**按坐标**找接收者的，
 * 用屏幕中心会让「拖滚动条」变成「移动对话框选项」。
 *
 * 但**拖拽期间不再刷新命中坐标**：thumb 的 y 会随拖动扫过整个终端高度，扫过权限框就是
 * 一路改选中项。命中点固定在「用户进入滚动条之前最后一次在屏幕上的位置」，只有点轨道时
 * 才更新一次（那一下本来就是一次真实点击）。
 */

interface ScrollControlsOptions {
  onOwnerChange?: (owner: WheelOwner) => void;
  /** 远端每格滚轮滚几行（设置页「TUI 滚动速度」）。 */
  speed?: () => number;
}

/** 给终端挂上滚动 UI（自绘 thumb + 回到最新胶囊）。返回卸载函数。 */
export function attachTerminalScrollControls(
  term: Terminal,
  container: HTMLElement,
  opts: ScrollControlsOptions = {},
): () => void {
  const element = term.element;
  if (!element) return () => {};
  const doc = container.ownerDocument;
  const view = createScrollBarView(doc, term, container);

  /* ── 状态 ── */
  const cursor = createScrollCursor(TUI_VIRTUAL_TOTAL);
  let owner: WheelOwner | undefined;
  const remote = () => acceptsRemoteWheel(owner ?? "unknown");
  const linesPerWheel = () => Math.max(1, Math.round(opts.speed?.() ?? 1));
  const paint = () => { view.render(cursor.pos); view.refreshPill(cursor.pos, remote()); };
  const show = () => { if (remote()) view.show(); };

  /* ── 逐帧推进：拖得再快也每帧最多 8 个 wheel ── */
  let raf = 0;
  const pump = () => {
    raf = 0;
    const per = linesPerWheel();
    const { up, down, moved } = wheelCounts(cursor.pos, cursor.desired, per, TUI_MAX_WHEEL_PER_FRAME);
    const sent =
      up > 0 ? scrollRemoteLines(term, -1, up) : down > 0 ? scrollRemoteLines(term, 1, down) : false;
    // 发不出去（选择态 / 元素未挂载）：放弃这次目标，否则 rAF 会空转。
    if (!sent) {
      cursor.settle();
      return;
    }
    cursor.advance(moved);
    paint();
    // 🔴 差不足一格就停：一格滚 `per` 行，硬要凑到「恰好相等」会一直过冲再回滚。
    if (Math.abs(cursor.desired - cursor.pos) >= per) raf = requestAnimationFrame(pump);
  };
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(pump);
  };

  /* ── 拖动 ── */
  let drag: { startY: number; startPos: number; pointerId: number } | null = null;

  /** 收手。归属切走时也必须走这里：残留的指针捕获会让后续 pointermove 继续发 Ctrl+Home/End。 */
  const endDrag = () => {
    if (!drag) return;
    if (view.thumb.hasPointerCapture(drag.pointerId)) view.thumb.releasePointerCapture(drag.pointerId);
    delete view.thumb.dataset.dragging;
    view.setDragging(false);
    drag = null;
  };

  /**
   * 发边界跳转序列，返回「是否真的发出去了」。
   *
   * 🔴 `term.input()` 在 `disableStdin` 为真时被 `triggerDataEvent` 第一行吞掉，**静默**。
   * 若先改 `pos` 再发，闸闭着就变成「胶囊隐藏 + thumb 贴底，屏幕还停在上面」——
   * 用户失去「回到最新」入口，条子开始说谎。所以调用方必须先拿到 true 才允许改 pos。
   */
  const sendEdgeSeq = (seq: string): boolean => {
    // 选择闸残留（收尾被异常路径漏掉）会让序列无声消失，这里顺手松开再发。
    if (isSelectHold(term)) setSelectHold(term, false);
    if (term.options.disableStdin) return false;
    term.input(seq, false);
    return true;
  };

  const rebase = (nextPos: number, clientY: number) => {
    cursor.jump(nextPos);
    drag = drag ? { ...drag, startY: clientY, startPos: nextPos } : null;
    paint();
  };

  const onThumbDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // 刻意不 stopPropagation：让容器的 grabFocus 照常跑，拖完终端仍持有焦点（否则键盘全哑）。
    view.thumb.setPointerCapture(event.pointerId);
    view.thumb.dataset.dragging = "1";
    view.setDragging(true);
    drag = { startY: event.clientY, startPos: cursor.pos, pointerId: event.pointerId };
    show();
  };

  const onThumbMove = (event: PointerEvent) => {
    // 归属切回本地（TUI 退出 / 切备用屏）就立刻收手：越界分支的 Ctrl+Home/End 会落到本地 shell。
    if (!remote() || !drag) { endDrag(); return; }
    if (!view.thumb.hasPointerCapture(event.pointerId)) return;
    // 🔴 拖拽期间**不更新**命中坐标（`notePointer`）。合成 wheel 是按坐标做命中测试的，
    // 而 thumb 的 y 会随拖动扫过整个终端高度——扫过权限对话框就等于一路改选中项。
    // 这里沿用「用户进入滚动条之前最后一次在屏幕上的位置」：固定不动，拖多久都不会扫。
    const travel = Math.max(1, view.trackPx() - view.thumbPx());
    const plan = planDrag(
      drag.startPos,
      dragDeltaLines(drag.startY - event.clientY, travel, TUI_VIRTUAL_TOTAL),
      TUI_VIRTUAL_TOTAL,
    );
    cursor.aim(plan.target);
    // 发不出去（输入闸闭着）就不 rebase：位置留在原地，条子继续说实话。
    if (plan.overflowUp > 0 && cursor.upArmed && sendEdgeSeq(TUI_EDGE_SEQ.home)) {
      cursor.disarm("up");
      rebase(0, event.clientY);
    } else if (plan.overflowDown > 0 && cursor.downArmed && sendEdgeSeq(TUI_EDGE_SEQ.end)) {
      cursor.disarm("down");
      rebase(TUI_VIRTUAL_TOTAL, event.clientY);
    }
    schedule();
    show();
  };

  const onThumbUp = () => endDrag();

  /* ── 点轨道空白：翻一屏（与系统滚动条一致） ── */
  const onBarDown = (event: PointerEvent) => {
    if (event.target !== view.bar || event.button !== 0) return;
    event.preventDefault();
    const rect = view.bar.getBoundingClientRect();
    // 这一下点击就是一次真实的指针定位：喂给合成 wheel 做命中测试，别退化成屏幕中心
    // （中心常对着权限对话框 ⇒ 点一下滚动条就把选项挪了）。
    notePointer(term, rect.left, event.clientY);
    const thumbTop = view.thumb.getBoundingClientRect().top - rect.top;
    const above = event.clientY - rect.top < thumbTop;
    const page = Math.max(1, term.rows || 24);
    cursor.aim(planDrag(cursor.pos, above ? page : -page, TUI_VIRTUAL_TOTAL).target);
    schedule();
    show();
  };

  /* ── 真实滚轮：把用户的滚动也算进位置（否则一滚 thumb 就落后） ── */
  const onWheel = (event: WheelEvent) => {
    if (isSynthWheel(event) || event.shiftKey || event.deltaY === 0) return;
    if (!remote() || isSelectHold(term)) return;
    const down = event.deltaY > 0;
    // 一格 = 远端滚 speed 行（见 `wheelCounts` 的说明）。
    cursor.jump(cursor.pos + linesPerWheel() * (down ? 1 : -1));
    // 指针压在滚动 UI（轨道/thumb/胶囊）上时，xterm 根本收不到这一格（它们不在它的子树里）——
    // 不补发的话就成了「位置动了、远端没动」。胶囊是轨道的兄弟节点，必须一起兜住。
    if (isTuiScrollUiTarget(event.target)) {
      scrollRemoteLines(term, down ? 1 : -1, 1);
    }
    paint();
    show();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!event.buttons && event.target instanceof Element && event.target.closest(".xterm-screen")) {
      notePointer(term, event.clientX, event.clientY);
    }
    if (!remote()) return;
    // 只认「靠近右缘」：条子淡出后，指针扫到右缘就重新露出来，不会挡住中间的点击。
    if (view.nearRightEdge(event.clientX)) show();
  };

  /* ── 归属 / 缓冲变化 ── */
  const refresh = () => {
    const next = ownerOf(term);
    if (next !== owner) {
      owner = next;
      opts.onOwnerChange?.(next);
      // 归属变了（进/出 TUI、切备用屏）：位置归底并重置边界武装。
      cursor.jump(TUI_VIRTUAL_TOTAL);
      cursor.rearm();
      endDrag();
    }
    const tui = acceptsRemoteWheel(next);
    element.toggleAttribute("data-tui-scrollbar-owned", tui);
    view.setOwned(tui);
    // 必须用 `cursor.pos` 重画：上面可能刚归底，而 view 内部记的是上一次 `render` 的位置。
    paint();
  };

  /** 胶囊：TUI 档直接发 Ctrl+End（远端自己跳最新），本地档才是 `scrollToBottom`。 */
  const backToLatest = () => {
    // Shift 滚轮只动本地视口、不改虚拟位置：远端档也得先把这一半收回来。
    const active = term.buffer.active;
    if (active.type === "normal" && active.viewportY < active.baseY) term.scrollToBottom();
    if (!remote()) {
      term.focus();
      return;
    }
    // 发不出去就什么都别改：否则胶囊消失、thumb 贴底，屏幕却还停在上面。
    if (!sendEdgeSeq(TUI_EDGE_SEQ.end)) return;
    cursor.jump(TUI_VIRTUAL_TOTAL);
    cursor.rearm();
    paint();
    show();
  };

  /* ── 接线 ── */
  // 切缓冲（进/出全屏程序）⇒ 新内容几乎必然在底部，位置归底。
  const onBufferChange = () => { cursor.jump(TUI_VIRTUAL_TOTAL); cursor.rearm(); refresh(); };
  const buffer = term.buffer.onBufferChange(onBufferChange);
  const scroll = term.onScroll(refresh);
  const parsed = term.onWriteParsed(refresh);
  const data = term.onData((chunk) => {
    // 回车 = 提交 = 远端几乎必然回到底部。这是位置估算唯一的「免费校准点」。
    if (!chunk.includes("\r")) return;
    cursor.jump(TUI_VIRTUAL_TOTAL);
    paint();
  });
  const observer = new MutationObserver(refresh);
  observer.observe(element, { attributes: true, attributeFilter: ["class"] });

  view.thumb.addEventListener("pointerdown", onThumbDown);
  view.thumb.addEventListener("pointermove", onThumbMove);
  view.thumb.addEventListener("pointerup", onThumbUp);
  view.thumb.addEventListener("pointercancel", onThumbUp);
  view.bar.addEventListener("pointerdown", onBarDown);
  // 🔴 必须用捕获：xterm 的 wheel handler 会 `stopPropagation`，冒泡阶段收不到正文滚轮 ——
  // 「远端滚了、条子纹丝不动」就是这么来的（条子说谎）。
  container.addEventListener("wheel", onWheel, { passive: true, capture: true });
  container.addEventListener("pointermove", onPointerMove, { passive: true });
  view.latest.addEventListener("click", backToLatest);

  refresh();

  return () => {
    if (raf) cancelAnimationFrame(raf);
    buffer.dispose();
    scroll.dispose();
    parsed.dispose();
    data.dispose();
    observer.disconnect();
    view.thumb.removeEventListener("pointerdown", onThumbDown);
    view.thumb.removeEventListener("pointermove", onThumbMove);
    view.thumb.removeEventListener("pointerup", onThumbUp);
    view.thumb.removeEventListener("pointercancel", onThumbUp);
    view.bar.removeEventListener("pointerdown", onBarDown);
    container.removeEventListener("wheel", onWheel, { capture: true });
    container.removeEventListener("pointermove", onPointerMove);
    view.latest.removeEventListener("click", backToLatest);
    element.removeAttribute("data-tui-scrollbar-owned");
    view.dispose();
  };
}
