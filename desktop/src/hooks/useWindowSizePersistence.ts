import { useEffect } from "react";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalPosition, LogicalSize } from "@tauri-apps/api/dpi";
import {
  clampToWorkArea,
  fitMarginFor,
  fitToWorkArea,
  isWorkAreaSize,
  overflowsWorkArea,
  parseSavedSize,
  saveSize,
  WINDOW_SIZE_KEY,
} from "../lib/windowState";
import { readCurrentMonitorArea } from "../lib/windowArea";
import { isMacRuntime } from "../lib/platform";

/** 拖拽缩放时 onResized 每像素都触发，防抖后再写 localStorage */
const SAVE_DEBOUNCE_MS = 400;

/**
 * 窗口尺寸持久化：启动恢复上次尺寸 + resize 防抖落盘（纯前端，零 Rust 改动）。
 * 设计边界见 lib/windowState.ts 顶部注释。
 *
 * macOS 走另一套口径（见 `lib/windowState.ts` 的「按系统工作区夹取」一节）：
 * - 恢复时用 `Monitor.workArea`（= NSScreen.visibleFrame）夹取，并补 `setPosition`；
 * - 落盘时用「尺寸是否铺满工作区」判断，不再依赖 `isMaximized()`。
 *
 * 🔴 为什么不能全平台共用一套：Windows 现有口径已经稳定，`workArea` 在
 * Windows 上虽然也排除了任务栏，但会改变已经验收过的启动尺寸；这次只修
 * macOS 的溢出问题，不在 Windows 上引入新变量。
 */
export function useWindowSizePersistence(): void {
  useEffect(() => {
    // 纯浏览器 dev（非 Tauri WebView）里 getCurrentWindow 会直接抛错，静默跳过
    let win: ReturnType<typeof getCurrentWindow>;
    try {
      win = getCurrentWindow();
    } catch {
      return;
    }

    const mac = isMacRuntime(typeof navigator === "undefined" ? undefined : navigator.userAgent);

    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // 1) 启动恢复。上次关闭时若是最大化则跳过——恢复出来的也是最后一次的正常尺寸。
    void (async () => {
      try {
        const saved = parseSavedSize(localStorage.getItem(WINDOW_SIZE_KEY));

        // macOS：**即使没有历史尺寸也要夹一次**。首次启动用的是 tauri.conf 的
        // 1280x840，而 13 寸 MacBook 的默认逻辑分辨率是 1280x800——窗口一出生就
        // 比屏幕高，底部那条（含终端底部工具条）永远露在屏幕外。CI 的 1024x768
        // runner 上实测同样溢出（2026-12-03，窗口 1280x840 @ -128,-52）。
        // 这里也不拿 `isMaximized()` 当开关：它对无边框窗口只是尺寸比对，不可信。
        if (mac) {
          await restoreOnMac(win, saved);
          return;
        }

        if (!saved || (await win.isMaximized())) return;

        // ── Windows / 其它平台：维持原有口径 ──
        // 按当前显示器尺寸夹取（审查 P2）：换到更小的屏幕后，上次的 2400×1400
        // 会让窗口比屏幕还大，标题栏跑到屏幕外、右下角永远拖不到。
        // 拿不到显示器信息时传 Infinity，clampToWorkArea 只做最小尺寸兜底。
        let availW = Number.POSITIVE_INFINITY;
        let availH = Number.POSITIVE_INFINITY;
        try {
          // `currentMonitor` 是模块级函数（`Window` 实例上没有这个方法，只有
          // `availableMonitors()` 这类静态导出）。
          const monitor = await currentMonitor();
          const scale = monitor?.scaleFactor && monitor.scaleFactor > 0 ? monitor.scaleFactor : 1;
          if (monitor) {
            availW = monitor.size.width / scale;
            availH = monitor.size.height / scale;
          }
        } catch {
          // 权限缺失/纯浏览器：不夹取，保持原尺寸
        }
        const size = clampToWorkArea(saved, availW, availH);
        await win.setSize(new LogicalSize(size.width, size.height));
      } catch {
        // Tauri API 不可用时静默跳过
      }
    })();

    // 2) resize 落盘。最大化期间不写（临时尺寸不覆盖用户偏好）；
    //    onResized 载荷在 Windows 下是物理像素，按 devicePixelRatio 折算成
    //    逻辑像素再存（用 devicePixelRatio 而非 win.scaleFactor()，省一个
    //    core:window:allow-scale-factor 权限；两者语义等价）。
    //    最小化不再单独判：最小化尺寸 160x27 低于最小值，saveSize 钳制天然拒收。
    void win
      .onResized(async ({ payload }) => {
        try {
          // mac 上 `isMaximized()` 对无边框窗口只是「尺寸是否恰好等于
          // visibleFrame」的猜测（tao-0.37.2/.../window.rs:960-966），Dock 显隐
          // 或台前调度改一下 visibleFrame 它就翻成 false。那一翻就会把整屏尺寸
          // 当普通尺寸存下来，下次启动窗口比屏幕还大。所以 mac 只信工作区比对。
          if (!mac && (await win.isMaximized())) return;
          const logical = payload.toLogical(window.devicePixelRatio || 1);
          clearTimeout(timer);
          timer = setTimeout(async () => {
            try {
              if (mac) {
                const monitor = await readCurrentMonitorArea();
                if (monitor) {
                  // 🔴 mac 分支必须用 monitor 自己的 scale 重新折算一次，
                  // 不能复用上面用 devicePixelRatio 算出的 logical：
                  // `readCurrentMonitorArea` 的 area 是按 monitor.scaleFactor
                  // 折出来的，两者不同源的话（页面 zoom 会让 DPR 偏移）比较
                  // 就是在拿两把不同的尺子量同一个距离。
                  const exact = payload.toLogical(monitor.scale);
                  if (isWorkAreaSize(exact, monitor.area)) return;
                  saveSize(exact.width, exact.height);
                  return;
                }
              }
              saveSize(logical.width, logical.height);
            } catch {
              // 读工作区失败：退回保存，宁可多存一次也不丢用户尺寸
              saveSize(logical.width, logical.height);
            }
          }, SAVE_DEBOUNCE_MS);
        } catch {
          // 同上：API 不可用时静默
        }
      })
      .then((fn) => {
        // 竞态防护：监听建立前组件已卸载，则立即解绑
        if (cancelled) fn();
        else unlisten = fn;
      });

    return () => {
      cancelled = true;
      clearTimeout(timer);
      unlisten?.();
    };
  }, []);
}

/**
 * macOS 启动恢复：夹进工作区 + 必要时摆正位置。
 *
 * 单独抽出来是因为它比 Windows 多两次 IPC（读工作区、读当前位置），
 * 塞在闭包里会让那条 if/else 难以对照检查。
 *
 * `saved` 为 `null`（首次启动 / 清理过 localStorage）时以**当前尺寸**为基准，
 * 也就是 tauri.conf 里那条默认值——它可能比屏幕还大，同样必须夹。
 *
 * 🔴 `setSize` 在 macOS 上是 `setContentSize:`——只改尺寸，左上角不动。
 * 所以尺寸被夹小之后，若窗口原本贴着屏幕下沿，缩小只是把内容往上收，
 * 位置仍然是错的；必须配合 `setPosition`（工作区内居中）。
 */
async function restoreOnMac(
  win: ReturnType<typeof getCurrentWindow>,
  saved: { width: number; height: number } | null,
): Promise<void> {
  const monitor = await readCurrentMonitorArea();
  if (!monitor) return;

  let base = saved;
  if (!base) {
    try {
      const inner = await win.innerSize();
      base = {
        width: inner.width / monitor.scale,
        height: inner.height / monitor.scale,
      };
    } catch {
      // 读不到当前尺寸：放弃这次修正（宁可不动，也不要拿猜的尺寸去写窗口）
      return;
    }
  }

  // 首次启动（saved=null）留一圈边距：否则 tauri.conf 的默认尺寸在小屏上会被
  // 夹到恰好铺满工作区，用户看到的是「还原」按钮 + 四周零留白，像默认开了最大化
  // （2026-12-04 CI 实测）。恢复历史尺寸时 fitMarginFor 返回 0，行为不变。
  const fit = fitToWorkArea(base, monitor.area, fitMarginFor(saved));

  // 读当前位置：只在「设完尺寸后会越界」时才 setPosition，否则每次启动
  // 窗口都会被拽回中间，用户会以为位置没记住（虽然本来也没记）。
  let overflows = true;
  try {
    const pos = await win.outerPosition();
    overflows = overflowsWorkArea(
      {
        x: pos.x / monitor.scale,
        y: pos.y / monitor.scale,
        width: fit.size.width,
        height: fit.size.height,
      },
      monitor.area,
    );
  } catch {
    // 读不到位置：按需要摆正处理，安全侧
  }

  const sizeChanged = fit.size.width !== base.width || fit.size.height !== base.height;
  // 不写成「无条件 setSize」：尺寸本来就合规时再写一次同值，会在每次启动都
  // 触发一轮 Resized（进而惊动窗口守卫），白白多一次几何复核。
  if (sizeChanged) {
    await win.setSize(new LogicalSize(fit.size.width, fit.size.height));
  }
  if (overflows) {
    await win.setPosition(new LogicalPosition(fit.position.x, fit.position.y));
  }
}
