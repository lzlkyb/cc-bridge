import type { Terminal } from "@xterm/xterm";
import type { ScrollBarView } from "./terminalScrollBarView";
import {
  TUI_EDGE_SEQ,
  TUI_VIRTUAL_TOTAL,
  dragDeltaLines,
  planDrag,
  type ScrollCursor,
} from "./terminalThumbMath";

/**
 * thumb / 轨道的指针手势状态机。
 *
 * 从 `terminalScrollControls` 拆出来的理由不是行数：那层同时管「滚轮怎么映射」与
 * 「指针怎么拖」，两组测试互相拖累。这里只管指针：捕获、越界序列、位置 rebase。
 *
 * 🔴 拖拽期间**不更新**命中坐标（见 `terminalScrollControls` 头注）：合成 wheel 按坐标
 * 命中，thumb 的 y 会扫过整个终端高度，扫过权限框就等于一路改选中项。
 */
export interface ThumbDragContext {
  term: Terminal;
  view: ScrollBarView;
  cursor: ScrollCursor;
  /** 会话在等回答：连越界的 Ctrl+Home/End 都不能发。 */
  blocked: () => boolean;
  /** 当前归属还能把滚轮送到远端。 */
  remote: () => boolean;
  /** 发边界序列；返回是否真的发出去了（输入闸闭着时为 false）。 */
  sendEdgeSeq: (seq: string) => boolean;
  /** 位置跳转后重画。 */
  paint: () => void;
  schedule: () => void;
  show: () => void;
  /** 点轨道时喂给合成 wheel 的真实指针位置。 */
  notePointer: (x: number, y: number) => void;
}

export interface ThumbDrag {
  thumbDown(event: PointerEvent): void;
  thumbMove(event: PointerEvent): void;
  thumbUp(): void;
  barDown(event: PointerEvent): void;
  /** 收手。归属切走 / 等回答 / 卸载时都走这里，避免残留指针捕获继续发序列。 */
  end(): void;
}

export function createThumbDrag(ctx: ThumbDragContext): ThumbDrag {
  const { term, view, cursor } = ctx;
  let drag: { startY: number; startPos: number; pointerId: number } | null = null;

  const end = () => {
    if (!drag) return;
    if (view.thumb.hasPointerCapture(drag.pointerId)) view.thumb.releasePointerCapture(drag.pointerId);
    delete view.thumb.dataset.dragging;
    view.setDragging(false);
    drag = null;
  };

  const thumbDown = (event: PointerEvent) => {
    if (event.button !== 0 || ctx.blocked()) return;
    event.preventDefault();
    // 刻意不 stopPropagation：让容器的 grabFocus 照常跑，拖完终端仍持有焦点（否则键盘全哑）。
    view.thumb.setPointerCapture(event.pointerId);
    view.thumb.dataset.dragging = "1";
    view.setDragging(true);
    drag = { startY: event.clientY, startPos: cursor.pos, pointerId: event.pointerId };
    ctx.show();
  };

  const thumbMove = (event: PointerEvent) => {
    // 归属切回本地 / 等回答：立刻收手，越界分支的 Ctrl+Home/End 会落到本地 shell 或对话框。
    if (!ctx.remote() || !drag || ctx.blocked()) { end(); return; }
    if (!view.thumb.hasPointerCapture(event.pointerId)) return;
    const travel = Math.max(1, view.trackPx() - view.thumbPx());
    const plan = planDrag(
      drag.startPos,
      dragDeltaLines(drag.startY - event.clientY, travel, TUI_VIRTUAL_TOTAL),
      TUI_VIRTUAL_TOTAL,
    );
    cursor.aim(plan.target);
    // 发不出去（输入闸闭着）就不 rebase：位置留在原地，条子继续说实话。
    if (plan.overflowUp > 0 && cursor.upArmed && ctx.sendEdgeSeq(TUI_EDGE_SEQ.home)) {
      cursor.disarm("up");
      drag = { ...drag, startY: event.clientY, startPos: 0 };
      cursor.jump(0);
      ctx.paint();
    } else if (plan.overflowDown > 0 && cursor.downArmed && ctx.sendEdgeSeq(TUI_EDGE_SEQ.end)) {
      cursor.disarm("down");
      drag = { ...drag, startY: event.clientY, startPos: TUI_VIRTUAL_TOTAL };
      cursor.jump(TUI_VIRTUAL_TOTAL);
      ctx.paint();
    }
    ctx.schedule();
    ctx.show();
  };

  const barDown = (event: PointerEvent) => {
    if (event.target !== view.bar || event.button !== 0 || ctx.blocked()) return;
    event.preventDefault();
    const rect = view.bar.getBoundingClientRect();
    ctx.notePointer(rect.left, event.clientY);
    const thumbTop = view.thumb.getBoundingClientRect().top - rect.top;
    const above = event.clientY - rect.top < thumbTop;
    const page = Math.max(1, term.rows || 24);
    cursor.aim(planDrag(cursor.pos, above ? page : -page, TUI_VIRTUAL_TOTAL).target);
    ctx.schedule();
    ctx.show();
  };

  return { thumbDown, thumbMove, thumbUp: end, barDown, end };
}