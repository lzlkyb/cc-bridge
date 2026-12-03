import { currentMonitor } from "@tauri-apps/api/window";
import type { WorkArea } from "./windowState";

/** 当前显示器的工作区与缩放。 */
export interface MonitorArea {
  /** 逻辑像素（左上角为原点）。macOS 上来自 NSScreen.visibleFrame。 */
  area: WorkArea;
  /** 物理像素 → 逻辑像素的除数。 */
  scale: number;
}

/**
 * 读当前显示器的工作区。
 *
 * 为什么不在这里直接返回 `Monitor`：调用方还要用它换算 `outerPosition`
 * （物理像素），而 `Monitor` 是前端 API 的类实例，跨模块传递会让纯逻辑
 * 与 Tauri 耦合。只把两个数带出去。
 *
 * 🔴 必须用 monitor 自己的 `scaleFactor`，不能混用 `devicePixelRatio`：
 * 后者是 webview 的缩放（受页面 zoom 影响），在非整数倍显示器上两者可能
 * 不一致，混用会把工作区算小/算大。`Monitor.workArea` 本身是物理像素。
 *
 * 拿不到（纯浏览器 dev / 权限缺失）返回 `null`——调用方应当**放弃修正**，
 * 而不是退回「整块屏幕 - 80」的旧口径：那是错的值，用它改窗口只会更糟。
 */
export async function readCurrentMonitorArea(): Promise<MonitorArea | null> {
  try {
    const monitor = await currentMonitor();
    if (!monitor) return null;
    const scale = monitor.scaleFactor > 0 ? monitor.scaleFactor : 1;
    return {
      area: {
        x: monitor.workArea.position.x / scale,
        y: monitor.workArea.position.y / scale,
        width: monitor.workArea.size.width / scale,
        height: monitor.workArea.size.height / scale,
      },
      scale,
    };
  } catch {
    return null;
  }
}
