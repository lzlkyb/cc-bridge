import { useState, useEffect, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../ui/icon";
import { isMacRuntime } from "../../lib/platform";

/**
 * 自定义窗口控件：最小化、最大化/还原、关闭（隐藏到托盘）。
 * macOS 的原生外框覆盖在自绘顶栏上，窗口操作共用后端的全屏过渡状态。
 */

/** 纯浏览器 dev（非 Tauri WebView）里 getCurrentWindow 会同步抛错——兜住返回 null。 */
function tryWin(): ReturnType<typeof getCurrentWindow> | null {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

export function TitleBarControls() {
  const [maximized, setMaximized] = useState(false);
  const mac = isMacRuntime(typeof navigator === "undefined" ? undefined : navigator.userAgent);

  useEffect(() => {
    if (mac) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const win = tryWin();
    if (!win) return;

    const sync = async () => {
      try {
        const native = await win.isMaximized();
        if (!cancelled) setMaximized(native);
      } catch {
        // Tauri API 不可用时保持上一次状态
      }
    };

    void sync();

    // 拖拽时 onResized 每像素触发，避免反复请求窗口状态。
    const unlisten = win.onResized(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), 120);
    });

    return () => {
      cancelled = true;
      clearTimeout(timer);
      void unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [mac]);

  const minimize = () => {
    const win = tryWin();
    if (win) void win.minimize().catch(() => {});
  };

  const toggleMaximize = () => {
    const win = tryWin();
    if (win) void win.toggleMaximize().catch(() => {});
  };

  const close = useCallback(() => {
    // 必须是 close() 而不是 hide()。
    //
    // 关窗后的收尾（给前端发 `app:visibility = false` 以暂停轮询与动画）只写在后端
    // 的 `CloseRequested` 里（main.rs）。hide() 不触发那个事件，于是这个按钮会绕过
    // 统一入口：窗口看不见了，前端却以为还可见，5s 轮询和动画照旧跑。而它是用户
    // 关窗的**主要入口**，绕过等于把那条统一路径废掉（托盘左键同样走 w.close()）。
    // 注意：这靠 `capabilities/default.json` 里的 `core:window:allow-close`，
    // 没那条权限的话 IPC 会被 ACL 拦掉、按钮变成完全没反应。
    tryWin()?.close().catch(() => {});
  }, []);

  if (mac) return null;

  const btnCls = "flex items-center justify-center w-8 h-8 rounded-lg transition-[color,background-color,border-color,transform,box-shadow,opacity] hover:bg-accent hover:text-accent-foreground active:scale-95";

  return (
    <div className="flex items-center gap-0.5" data-tauri-drag-region="false">
      {/* 最小化 */}
      <button
        className={btnCls}
        onClick={minimize}
        title="最小化"
        aria-label="最小化"
      >
        <Icon name="minimize" size={16} />
      </button>

      {/* 系统最大化 / 还原。 */}
      <button
        className={btnCls}
        onClick={toggleMaximize}
        title={maximized ? "还原" : "最大化"}
        aria-label={maximized ? "还原" : "最大化"}
      >
        <Icon name={maximized ? "restore" : "maximize"} size={16} />
      </button>

      {/* 关闭（隐藏到托盘） */}
      <button
        className={`${btnCls} hover:bg-destructive hover:text-destructive-foreground`}
        onClick={close}
        title="关闭窗口（后台运行）"
        aria-label="关闭窗口"
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}
