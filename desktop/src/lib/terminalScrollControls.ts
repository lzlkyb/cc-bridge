import type { Terminal } from "@xterm/xterm";
import { isSelectHold, setSelectHold } from "./terminalInputHold";
import { createScrollBarView } from "./terminalScrollBarView";
import { createThumbDrag } from "./terminalScrollDrag";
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
  /**
   * 会话正在等用户回答（权限框 / 提问框）：整条滚动 UI 停手。
   *
   * 这一档远端按坐标做命中测试，滚一格就可能把对话框的选中项挪走——最终一路挪到
   * "No" 上是真实发生过的误操作。手机上早已按同一判据不发（见 `mobileWheel.ts`），
   * 桌面这条路径一直漏着（2026-12-09 审查 S2）。
   */
  blocked?: () => boolean;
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
  const blocked = () => opts.blocked?.() === true;
  const linesPerWheel = () => Math.max(1, Math.round(opts.speed?.() ?? 1));
  /**
   * 普通屏视口离开底部（Shift 滚轮、或切回本地档后用户自己翻的历史）。
   *
   * 这一档自绘条没有意义：真实位置只有 `viewportY` 知道，虚拟位置还停在原处。
   * 继续显示自绘 thumb 就是「条子说谎」，所以交给 xterm 原生滑块（它读的是真实位置），
   * 自绘条整体让位；回到最新后自动收回（2026-12-09 审查 S3）。
   */
  const inLocalHistory = () => {
    const active = term.buffer?.active;
    return !!active && active.type === "normal" && active.viewportY < active.baseY;
  };
  let owned = false;
  const paint = () => { view.render(cursor.pos); view.refreshPill(cursor.pos, remote()); };
  const show = () => { if (owned) view.show(); };

  /* ── 边界序列 / 拖动 / 逐帧推进 ── */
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

  let raf = 0;
  function schedule() {
    if (!raf) raf = requestAnimationFrame(pump);
  }
  const drag = createThumbDrag({
    term,
    view,
    cursor,
    blocked,
    remote,
    sendEdgeSeq,
    paint,
    schedule,
    show,
    notePointer: (x, y) => notePointer(term, x, y),
  });

  /* ── 逐帧推进：拖得再快也每帧最多 8 个 wheel ── */
  function pump() {
    raf = 0;
    // 拖到一半弹出了权限框：立刻收手，否则这一帧的合成 wheel 会去动对话框的选中项。
    if (blocked()) { cursor.settle(); drag.end(); return; }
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
  }

  /* ── 真实滚轮：把用户的滚动也算进位置（否则一滚 thumb 就落后） ── */
  const onWheel = (event: WheelEvent) => {
    if (isSynthWheel(event) || event.shiftKey || event.deltaY === 0) return;
    // Ctrl / Meta + 滚轮是**字号缩放**，不滚内容。此前这条路径照样把虚拟位置加了一格：
    // 条子动了、屏幕没动（2026-12-09 审查 S1）。字号那条监听在同一节点上，
    // stopPropagation 拦不住它，只能在这里先认出来。
    if (event.ctrlKey || event.metaKey) return;
    // 等回答：forward/forwardMain 走坐标命中，滚一格就是挪对话框的选中项；
    // `arrows` 档（备用屏 + 未开鼠标追踪）的滚轮会被 xterm 编成方向键，同样能挪选项。
    // 两档都必须在捕获阶段截死（连 xterm 那一格都不能放过去）；`local` 只翻本地历史，照旧放行。
    if (blocked()) {
      const current = ownerOf(term);
      if (acceptsRemoteWheel(current) || current === "arrows") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    if (!remote()) return;
    if (isSelectHold(term)) return;
    // 视口在历史里时自绘条已让位（见 `inLocalHistory`），虚拟位置不许再动：
    // 那一格由 xterm 按本地历史处理，条子没有资格声称「远端也滚了」。
    if (inLocalHistory()) return;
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
      drag.end();
    }
    // 视口在历史里时自绘条让位给 xterm 原生滑块（S3）：原生滑块读的是真实 `viewportY`，
    // 而虚拟位置此刻不知道用户翻到了哪。只在**变化时**改 DOM/属性，`onWriteParsed`
    // 每批输出都会走到这里，反复 toggle 会白抖一次样式。
    const tui = acceptsRemoteWheel(next) && !inLocalHistory();
    if (tui !== owned) {
      owned = tui;
      element.toggleAttribute("data-tui-scrollbar-owned", tui);
      view.setOwned(tui);
      if (!tui) drag.end();
    }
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
    // 等回答时不发 Ctrl+End：那在对话框里等于「跳到最后一个选项」，和滚一格挪选项同性质。
    // 本地视口已经回底，胶囊会按 `pos` 继续留着，等闸开了再点一次即可。
    if (blocked()) {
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
    // 只认**单独一个** `\r`：粘贴文本里夹的换行不是提交；等回答时按的回车是选项确认，
    // 远端根本没回底——原来 `includes("\r")` 把这两种都当成提交，条子当场归底（S6）。
    if (chunk !== "\r" || blocked()) return;
    cursor.jump(TUI_VIRTUAL_TOTAL);
    paint();
  });
  const observer = new MutationObserver(refresh);
  observer.observe(element, { attributes: true, attributeFilter: ["class"] });

  view.thumb.addEventListener("pointerdown", drag.thumbDown);
  view.thumb.addEventListener("pointermove", drag.thumbMove);
  view.thumb.addEventListener("pointerup", drag.thumbUp);
  view.thumb.addEventListener("pointercancel", drag.thumbUp);
  view.bar.addEventListener("pointerdown", drag.barDown);
  // 🔴 必须用捕获：xterm 的 wheel handler 会 `stopPropagation`，冒泡阶段收不到正文滚轮 ——
  // 「远端滚了、条子纹丝不动」就是这么来的（条子说谎）。
  // 不能 passive：等回答那一档要 `preventDefault` 才能把这一格彻底按死在本地。
  container.addEventListener("wheel", onWheel, { passive: false, capture: true });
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
    view.thumb.removeEventListener("pointerdown", drag.thumbDown);
    view.thumb.removeEventListener("pointermove", drag.thumbMove);
    view.thumb.removeEventListener("pointerup", drag.thumbUp);
    view.thumb.removeEventListener("pointercancel", drag.thumbUp);
    view.bar.removeEventListener("pointerdown", drag.barDown);
    container.removeEventListener("wheel", onWheel, { capture: true });
    container.removeEventListener("pointermove", onPointerMove);
    view.latest.removeEventListener("click", backToLatest);
    element.removeAttribute("data-tui-scrollbar-owned");
    view.dispose();
  };
}
