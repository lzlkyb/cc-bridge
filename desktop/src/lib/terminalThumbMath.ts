/**
 * 终端自绘滚动条的**几何与位置模型**：常量、thumb 换算、位置游标。
 *
 * 这一层刻意零 DOM、零 xterm 依赖，全部可以在 jsdom 之外用纯数字验证——
 * 2026-12-08 的两个真 bug（thumb 跟不上指针、轨道比 24px 矮时溢出）都出在这里，
 * 靠纯函数测试才抓得住。DOM 与事件在 `terminalScrollBarView.ts` /
 * `terminalScrollControls.ts`。
 *
 * ## 为什么位置是「虚拟行」
 *
 * TUI（Claude Code）不上报滚动偏移，xterm 的 `viewportY` 也不跟着动，所以位置只能靠
 * 「滚轮累加 + 回车归底」维护。它不是精确的，但至少不会「明明在看上面却贴在底」。
 */

/** 虚拟总行程（行）。TUI 不报内容长度，这是纯启发式的可拖行程。 */
export const TUI_VIRTUAL_TOTAL = 500;
/** thumb 最小像素高度，避免 `rows / total` 把滑块压成一条线。 */
export const TUI_THUMB_MIN_PX = 24;
/** 触发过顶/底跳转后，要离开边界这么多行才重新武装（防顶死连发）。 */
export const TUI_EDGE_REARM_LINES = 8;
/** 每帧最多发几个 wheel（= 几个 SGR 报告）。与 `scrollRemoteLines` 的 steps 上限同口径。 */
export const TUI_MAX_WHEEL_PER_FRAME = 8;
/** 空闲多久后淡出。用户 2026-12-08 选的是「自动淡出」而不是常驻。 */
export const TUI_IDLE_FADE_MS = 1500;
/** 指针进入容器右缘这么多像素内就把条子显示出来（否则淡出后无从发现）。 */
export const TUI_HOVER_ZONE_PX = 24;

/**
 * 边界跳转的转义序列（xterm 编码：修饰参数 5 = Ctrl）。
 * 虚拟行程撞到顶/底时用它让 TUI 直接跳到最早/最新，而不是继续发几百个 wheel。
 */
export const TUI_EDGE_SEQ = {
  /** Ctrl+Home：跳到最早。 */
  home: "\x1b[1;5H",
  /** Ctrl+End：跳到最新（回底部）。 */
  end: "\x1b[1;5F",
} as const;

/** 把任意位置夹回 [0, total]。 */
export function clampPos(pos: number, total: number): number {
  return Math.min(total, Math.max(0, pos));
}

/**
 * thumb 几何。`pos ∈ [0, total]`（0 = 顶 = 最早，total = 底 = 最新）。
 * `trackPx` 轨道高度，`rows` 终端行数（thumb 高度 ∝ 视口占比）。
 */
export function thumbMetrics(
  pos: number,
  total: number,
  rows: number,
  trackPx: number,
): { topPx: number; heightPx: number } {
  // 先抬到最小高度、再夹进轨道：顺序反了的话，轨道比 24px 还矮时 thumb 会溢出轨道。
  const ideal = (trackPx * rows) / Math.max(1, total);
  const heightPx = Math.min(trackPx, Math.max(TUI_THUMB_MIN_PX, ideal));
  const ratio = total <= 0 ? 1 : clampPos(pos, total) / total;
  return { topPx: (trackPx - heightPx) * ratio, heightPx };
}

export interface DragPlan {
  /** 夹紧后的虚拟位置。 */
  target: number;
  /** 向上越过顶边界的行数（>0 表示用户还想往上）。 */
  overflowUp: number;
  /** 向下越过底边界的行数。 */
  overflowDown: number;
}

/**
 * 拖动换算：从 `startPos` 向上拖 `deltaLinesUp` 行（向下为负），返回夹紧目标与边界溢出。
 *
 * 🔴 `target` 必须量化为整数行：wheel 转发是行级语义，保留浮点会让「记录的位置」与
 * 「实际发送的整数行」越拖越偏。
 */
export function planDrag(startPos: number, deltaLinesUp: number, total: number): DragPlan {
  const raw = startPos - deltaLinesUp;
  return {
    target: clampPos(Math.round(raw), total),
    overflowUp: Math.max(0, -raw),
    overflowDown: Math.max(0, raw - total),
  };
}

/**
 * 指针位移 → 虚拟行数。
 *
 * 🔴 必须按**轨道可走行程**等比映射，不能「Δpx ÷ 行高」：虚拟总行程 500 行、轨道 400px、
 * thumb 32px 时，可走行程只有 368px；若按 18px/行换算，用户把 thumb 从顶拖到底（368px）
 * 只前进 20 行，thumb 自己才挪 1.3px——条子会完全跟不上指针，手感直接废掉。
 */
export function dragDeltaLines(deltaPxUp: number, travelPx: number, total: number): number {
  if (!(travelPx > 0) || !(total > 0)) return 0;
  return (deltaPxUp / travelPx) * total;
}

/**
 * 从 `fromPos` 走到 `toPos` 要发几个 wheel（上/下），以及实际能走多远。
 *
 * `linesPerWheel` 来自设置页的「TUI 滚动速度」——它就是远端每格滚轮滚的行数
 * （`CLAUDE_CODE_SCROLL_SPEED`，由 `terminalStatusbar` 注入），所以「发 N 次」与
 * 「走 N×speed 行」必须一起算，否则位置记录会和实际滚动量分家。
 * `maxEvents` 是单帧上限（见 [`TUI_MAX_WHEEL_PER_FRAME`]）。
 */
export function wheelCounts(
  fromPos: number,
  toPos: number,
  linesPerWheel = 1,
  maxEvents = Number.POSITIVE_INFINITY,
): { up: number; down: number; moved: number } {
  const per = Math.max(1, linesPerWheel);
  const delta = toPos - fromPos;
  if (!delta) return { up: 0, down: 0, moved: 0 };
  const dir = delta > 0 ? 1 : -1;
  // 不足一格也要发一次，否则「差半行」永远走不到，pump 会空转。
  const wanted = Math.max(1, Math.round(Math.abs(delta) / per));
  const events = Math.min(Math.max(1, maxEvents), wanted);
  // 🔴 记录的是**真的滚掉的行数**（events × speed），不是「离目标还差多少」。
  // 夹到 `Math.abs(delta)` 会少记：speed=5、每帧目标只动 1 行时，20 帧记 20 行，
  // 实际滚了 100 行 ⇒ 虚拟位置与远端画面持续分离，边界武装也跟着滞后。
  const moved = dir * events * per;
  return dir < 0 ? { up: events, down: 0, moved } : { up: 0, down: events, moved };
}

/**
 * 位置游标：`pos` 是「已经真的滚到哪」，`desired` 是「还要滚到哪」。
 *
 * 两者分开是逐帧逼近的前提（一次拖动可能要发几百行，但单帧只许 8 个 wheel）；
 * 而边界武装（`upArmed` / `downArmed`）单独记，是因为 `pos` 撞到 0 / total 时若还继续
 * 判溢出，每帧都会再发一次 Ctrl+Home/End，把远端顶死。
 */
export interface ScrollCursor {
  /** 已生效位置（虚拟行，0 = 最早，total = 最新）。 */
  pos: number;
  /** 逐帧逼近的目标。 */
  desired: number;
  /** 向上/向下的边界跳转是否已重新武装。 */
  upArmed: boolean;
  downArmed: boolean;
  /** 位置与目标一起跳到 `next`（归底、边界跳转后用）。 */
  jump(next: number): void;
  /** 只改目标，位置留给逐帧推进。 */
  aim(next: number): void;
  /** 按「这一帧实际走掉的行数」推进，并按离边界的距离重新武装。 */
  advance(moved: number): void;
  /** 放弃当前目标（发不出去时用），否则 rAF 会空转。 */
  settle(): void;
  /** 边界跳转已经发过，清掉该方向的武装。 */
  disarm(edge: "up" | "down"): void;
  /** 两个方向都重新武装（回到「可以再跳」的状态）。 */
  rearm(): void;
}

/** 创建一个停在最新的游标。 */
export function createScrollCursor(total = TUI_VIRTUAL_TOTAL): ScrollCursor {
  const cursor: ScrollCursor = {
    pos: total,
    desired: total,
    upArmed: true,
    downArmed: true,
    jump(next) {
      cursor.pos = cursor.desired = clampPos(next, total);
    },
    aim(next) {
      cursor.desired = clampPos(next, total);
    },
    advance(moved) {
      cursor.pos = clampPos(cursor.pos + moved, total);
      if (cursor.pos >= TUI_EDGE_REARM_LINES) cursor.upArmed = true;
      if (cursor.pos <= total - TUI_EDGE_REARM_LINES) cursor.downArmed = true;
    },
    settle() {
      cursor.desired = cursor.pos;
    },
    disarm(edge) {
      if (edge === "up") cursor.upArmed = false;
      else cursor.downArmed = false;
    },
    rearm() {
      cursor.upArmed = cursor.downArmed = true;
    },
  };
  return cursor;
}
