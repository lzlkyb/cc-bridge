import { useState, useEffect, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../ui/icon";
import { isMacRuntime } from "../../lib/platform";
import { requestMacWindowAction, watchMacWindowMode, type MacWindowMode } from "../../lib/macWindow";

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
  const [mode, setMode] = useState<MacWindowMode>("windowed");
  // 全屏键只在 mac 渲染：Windows 侧无边框窗口的惯例是最大化，没有「全屏」这个独立
  // 窗口态（F11 是浏览器概念），多一个按钮只会让右上角变挤。
  // 判据用 UA 而不是插件（`isMacRuntime` 与窗口尺寸修复共用同一套判断）。
  const mac = isMacRuntime(typeof navigator === "undefined" ? undefined : navigator.userAgent);
  const transitioning = mode === "entering" || mode === "exiting";

  useEffect(() => {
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

    const stopMode = mac ? watchMacWindowMode(win, (next) => {
      setMode(next);
      if (next === "windowed") void sync();
    }) : undefined;
    void sync();

    // 拖拽时 onResized 每像素触发，避免反复请求窗口状态。
    const unlisten = win.onResized(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), 120);
    });

    return () => {
      cancelled = true;
      clearTimeout(timer);
      stopMode?.();
      void unlisten.then((fn) => fn()).catch(() => {});
    };
    // mac 是每次渲染重算的 boolean，值稳定 ⇒ 不会因为加进依赖而重跑订阅。
  }, [mac]);

  const minimize = useCallback(() => {
    const win = tryWin();
    if (win) void (mac ? requestMacWindowAction("minimize") : win.minimize()).catch(() => {});
  }, [mac]);

  const toggleMaximize = useCallback(() => {
    const win = tryWin();
    if (win) void (mac ? requestMacWindowAction("toggle-maximize") : win.toggleMaximize()).catch(() => {});
  }, [mac]);

  const toggleFullscreen = useCallback(() => {
    if (tryWin()) void requestMacWindowAction("toggle-fullscreen").catch(() => {});
  }, []);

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

  const btnCls = "flex items-center justify-center w-8 h-8 rounded-lg transition-[color,background-color,border-color,transform,box-shadow,opacity] hover:bg-accent hover:text-accent-foreground active:scale-95";
  const fullscreenLabel = {
    windowed: "进入全屏",
    entering: "正在进入全屏",
    fullscreen: "退出全屏",
    exiting: "正在退出全屏",
  }[mode];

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

      {(!mac || mode === "windowed") && (
        <button
          className={btnCls}
          onClick={toggleMaximize}
          title={maximized ? "还原" : "最大化"}
          aria-label={maximized ? "还原" : "最大化"}
        >
          <Icon name={maximized ? "restore" : "maximize"} size={16} />
        </button>
      )}

      {/* 全屏（仅 mac，对应系统绿灯） */}
      {mac && (
        <button
          className={`${btnCls} disabled:opacity-50`}
          onClick={toggleFullscreen}
          disabled={transitioning}
          title={transitioning ? fullscreenLabel : `${fullscreenLabel} (⌃⌘F)`}
          aria-label={fullscreenLabel}
        >
          <Icon name={mode === "fullscreen" || mode === "exiting" ? "collapse" : "expand"} size={16} />
        </button>
      )}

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
