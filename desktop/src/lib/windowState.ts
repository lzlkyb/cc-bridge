/**
 * 窗口尺寸持久化——纯逻辑层（零 Tauri 依赖，可单测）。
 *
 * WHY：tauri.conf.json 的默认尺寸 1280x840 只管「第一次见面」，用户手动调整后
 * 重启会丢。不引入 tauri-plugin-window-state（多一个 Rust 依赖 + 锁文件体积），
 * 走「onResized → localStorage → 启动 restore」纯前端方案。
 *
 * 设计边界：
 * - 只持久化「尺寸」、不持久化「位置」：窗口保持 tauri.conf 的 center:true 居中，
 *   避免换显示器/改缩放后窗口恢复到已不存在的坐标（经典 off-screen bug）。
 * - 最大化/最小化期间不落盘（临时尺寸不该覆盖用户偏好）。
 * - localStorage 读出的值一律过 parseSavedSize 校验，防污染恢复出离谱尺寸。
 */

export const WINDOW_SIZE_KEY = "cc-bridge.window.size.v1";

/** 与 tauri.conf.json 的 minWidth/minHeight 保持一致，改那边必须同步这里 */
export const MIN_WIDTH = 560;
export const MIN_HEIGHT = 600;

/** localStorage 被污染时的兜底上限 */
const MAX_DIM = 20000;

export interface SavedSize {
  width: number;
  height: number;
}

/**
 * 校验并归一化 localStorage 读出的尺寸。
 * 任何不合法（缺失/非数字/越界/低于最小值）都返回 null，调用方走默认尺寸。
 */
export function parseSavedSize(raw: string | null): SavedSize | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as { width?: unknown; height?: unknown };
    const w = typeof o.width === "number" ? Math.floor(o.width) : NaN;
    const h = typeof o.height === "number" ? Math.floor(o.height) : NaN;
    if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
    if (w < MIN_WIDTH || h < MIN_HEIGHT || w > MAX_DIM || h > MAX_DIM) return null;
    return { width: w, height: h };
  } catch {
    return null;
  }
}

/** 落盘前的基础钳制（调用方保证已折算成逻辑像素）。 */
export function saveSize(width: number, height: number): void {
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return;
  localStorage.setItem(
    WINDOW_SIZE_KEY,
    JSON.stringify({ width: Math.floor(width), height: Math.floor(height) }),
  );
}

/**
 * 把保存的尺寸夹进当前显示器工作区（逻辑像素）。
 *
 * 为什么需要：只校验 `[560, 20000]` 是不够的——用户换到更小/更低分的屏幕（或改了
 * 系统缩放）后，上次的 2400×1400 会恢复成比屏幕还大的窗口，标题栏跑到屏幕外、
 * 右下角永远拖不到（审查 P2）。这里按可用尺寸留 80px 余量（任务栏/窗口边框）。
 *
 * 纯函数：便于单测；`avail*` 传入 `Number.POSITIVE_INFINITY` 表示拿不到显示器信息
 * （纯浏览器 dev / 权限缺失），此时只做最小尺寸兜底、不缩小。
 */
export function clampToWorkArea(
  saved: SavedSize,
  availWidth: number,
  availHeight: number,
): SavedSize {
  const MARGIN = 80;
  const maxW = Number.isFinite(availWidth)
    ? Math.max(MIN_WIDTH, Math.floor(availWidth) - MARGIN)
    : Number.POSITIVE_INFINITY;
  const maxH = Number.isFinite(availHeight)
    ? Math.max(MIN_HEIGHT, Math.floor(availHeight) - MARGIN)
    : Number.POSITIVE_INFINITY;
  return {
    width: Math.min(Math.max(saved.width, MIN_WIDTH), maxW),
    height: Math.min(Math.max(saved.height, MIN_HEIGHT), maxH),
  };
}

// ─── macOS：按系统工作区夹取 ─────────────────────────────
//
// 上面 `clampToWorkArea` 用的是「整块屏幕 - 80」，那是 Windows 的既有口径
// （任务栏高度不固定，留 80 够用）。macOS 不一样：菜单栏约 25pt + Dock 通常
// 50~90pt，80 不一定够；而且 `setSize` 在 mac 上等价 `setContentSize:`，
// **只改尺寸、左上角不动**，多出来的高度全部向右下溢出屏幕，自绘标题栏的
// 三个按钮就点不到了。
//
// 所以 mac 走下面这组：直接吃 `Monitor.workArea`（tauri 在 macOS 上取的就是
// NSScreen.visibleFrame，见 tauri-runtime-wry/src/monitor/macos.rs），
// 并把摆放位置一起算出来。

/** 显示器工作区（逻辑像素，屏幕坐标）。macOS 上即 NSScreen.visibleFrame。 */
export interface WorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 尺寸是否已经铺满工作区（容差覆盖 DPI 取整误差）。
 *
 * 用它替代 `isMaximized()` 在 mac 上的判定：无边框窗口没有系统级最大化状态，
 * tao 只能比较 frame 与 visibleFrame（tao-0.37.2/.../window.rs:960-966），
 * 而 visibleFrame 会随 Dock 显隐 / 菜单栏 / 台前调度变化（Apple 文档明确说
 * 不要缓存），比对就会翻成 false。
 */
export function isWorkAreaSize(
  size: SavedSize,
  area: Pick<WorkArea, "width" | "height">,
  tolerance = 2,
): boolean {
  return (
    Math.abs(size.width - area.width) <= tolerance &&
    Math.abs(size.height - area.height) <= tolerance
  );
}

/**
 * 首次启动（没有历史尺寸）时给窗口留出的边距，逻辑像素。
 *
 * 为什么需要：`fitToWorkArea` 的上限是「恰好等于工作区」，这对「恢复上次尺寸」
 * 没问题（上次本来就不是铺满态），但首次启动拿的是 tauri.conf 的 1280×840，
 * 在小屏上会被夹到**恰好铺满工作区**——用户第一眼看到的是「还原」按钮而不是
 * 「最大化」，四周也没有一点留白，像软件默认开了最大化。CI 的 1024×768 runner
 * 上实测到了这个行为（2026-12-04）。留 80px 与 Windows 的 `clampToWorkArea`
 * 口径一致。
 */
export const INITIAL_WINDOW_MARGIN = 80;

/**
 * 该次恢复用多大的边距：首次启动留白，恢复历史尺寸时保持原口径（0）。
 *
 * 单独抽成纯函数是为了让「哪条路径留白」这件事可单测——调用点写
 * `saved ? 0 : 80` 的话，把条件写反/漏传都只有真机才看得出来。
 */
export function fitMarginFor(saved: SavedSize | null): number {
  return saved ? 0 : INITIAL_WINDOW_MARGIN;
}

/**
 * 把保存的尺寸夹进工作区，并给出它应当摆放的位置（工作区内居中）。
 *
 * 为什么要返回位置：mac 上 `setSize` 不动左上角。只改尺寸时，若窗口原本
 * 位于屏幕下半部分，缩小后的窗口仍然压在 Dock 上；若尺寸没被夹小但位置
 * 已经溢出，也需要一次性摆正。
 *
 * `margin` 默认 0：上限就是工作区本身。首次启动传 [`INITIAL_WINDOW_MARGIN`]
 * 留出四周空白，避免一出生就铺满。
 */
export function fitToWorkArea(
  saved: SavedSize,
  area: WorkArea,
  margin = 0,
): { size: SavedSize; position: { x: number; y: number } } {
  const maxW = Math.max(MIN_WIDTH, Math.floor(area.width) - margin);
  const maxH = Math.max(MIN_HEIGHT, Math.floor(area.height) - margin);
  const width = Math.min(Math.max(saved.width, MIN_WIDTH), maxW);
  const height = Math.min(Math.max(saved.height, MIN_HEIGHT), maxH);
  return {
    size: { width, height },
    position: {
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y + (area.height - height) / 2),
    },
  };
}

/**
 * 窗口是否已经越出工作区（尺寸超出，或位置整块偏出）。
 *
 * 用于决定恢复尺寸后要不要额外 `setPosition`：没有越界就别动，避免每次
 * 启动窗口都跳一下。
 */
export function overflowsWorkArea(
  rect: { x: number; y: number; width: number; height: number },
  area: WorkArea,
  tolerance = 2,
): boolean {
  if (rect.width > area.width + tolerance || rect.height > area.height + tolerance) {
    return true;
  }
  return (
    rect.x < area.x - tolerance ||
    rect.y < area.y - tolerance ||
    rect.x + rect.width > area.x + area.width + tolerance ||
    rect.y + rect.height > area.y + area.height + tolerance
  );
}
