import { useState, useEffect, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../ui/icon";
import { isWorkAreaSize } from "../../lib/windowState";
import { readCurrentMonitorArea } from "../../lib/windowArea";
import { isMacRuntime } from "../../lib/platform";

/**
 * 自定义窗口控件：最小化、最大化/还原、关闭（隐藏到托盘）。
 * 无系统标题栏（decorations: false）时替代原生按钮。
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
  const [fullscreen, setFullscreen] = useState(false);
  // 全屏键只在 mac 渲染：Windows 侧无边框窗口的惯例是最大化，没有「全屏」这个独立
  // 窗口态（F11 是浏览器概念），多一个按钮只会让右上角变挤。
  // 判据用 UA 而不是插件（`isMacRuntime` 与窗口尺寸修复共用同一套判断）。
  const mac = isMacRuntime(typeof navigator === "undefined" ? undefined : navigator.userAgent);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const win = tryWin();
    if (!win) return;

    // mac 上 `isMaximized()` 对无边框窗口只是「尺寸是否等于 visibleFrame」的
    // 猜测（tao-0.37.2/.../window.rs:960-966），切应用 / Dock 显隐后就会翻，
    // 图标跟着变成「最大化」，与实际（已铺满）不符。所以 mac 以尺寸为准。
    //
    // 注意这里**只修图标、不接管点击**：点击仍走 tao 的 toggle，而它用同一个
    // 猜测判断方向 —— 只要窗口尺寸还等于工作区（后端 `window_guard` 会在越界时
    // 夹回），方向就是对的；即使此刻尺寸真的超了工作区，它也会再「最大化」一次，
    // 把 frame 写回 visibleFrame，等于顺手修正。两种结果都不会出现死点击。
    const sync = async () => {
      // 全屏是独立于「最大化」的系统态（tao 在 `windowDidEnterFullScreen` 回调里才置位，
      // 所以进/出全屏的动画期间读到的仍是旧值，靠后续 Resized 驱动的下一轮纠正）。
      try {
        const fs = await win.isFullscreen();
        if (!cancelled) setFullscreen(fs);
      } catch {
        // API 或权限不可用：保持上一次状态，不阻断下面的最大化同步
      }
      try {
        if (!mac) {
          const native = await win.isMaximized();
          if (!cancelled) setMaximized(native);
          return;
        }
        const monitor = await readCurrentMonitorArea();
        if (!monitor) {
          const native = await win.isMaximized();
          if (!cancelled) setMaximized(native);
          return;
        }
        const size = (await win.outerSize()).toLogical(monitor.scale);
        if (!cancelled) setMaximized(isWorkAreaSize(size, monitor.area));
      } catch {
        // Tauri API 不可用时保持上一次状态
      }
    };

    void sync();

    // onResized 在拖拽时每像素触发，每次同步要 3 个 IPC，必须防抖。
    const unlisten = win.onResized(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void sync(), 120);
    });

    return () => {
      cancelled = true;
      clearTimeout(timer);
      unlisten.then((fn) => fn());
    };
    // mac 是每次渲染重算的 boolean，值稳定 ⇒ 不会因为加进依赖而重跑订阅。
  }, [mac]);

  const minimize = useCallback(() => {
    tryWin()?.minimize().catch(() => {});
  }, []);

  const toggleMaximize = useCallback(() => {
    tryWin()?.toggleMaximize().catch(() => {});
  }, []);

  // mac 惯例：系统绿灯就是「进/退全屏」。`decorations: false` 拿不到那个绿灯，
  // 只剩菜单 Ctrl+Cmd+F —— 用户找不到，所以在自绘标题栏补一个。
  //
  // **现读现翻，不做乐观翻转**：mac 的全屏有约 0.4s 过渡动画，动画期间
  // `isFullscreen()` 仍是旧值，而 `Resized` 在动画里持续触发 —— 乐观值会被紧随其后的
  // 那次 sync 读回旧值，图标闪一下又回去。本地状态只信系统（动画结束后的最后那次
  // `Resized` 会把图标纠正过来），代价是图标晚约半秒变化。
  const toggleFullscreen = useCallback(() => {
    const win = tryWin();
    if (!win) return;
    win.isFullscreen()
      .then((fs) => win.setFullscreen(!fs))
      .catch(() => {});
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

      {/* 最大化 / 还原。全屏时禁用：tao 对无边框窗口的 toggle 是直接写
          `visibleFrame`，在全屏 frame 上执行会把窗口从全屏里拽出来、留下一个
          半屏状态的窗口（用户看到的是「全屏突然坏了」）。原生 mac 应用在全屏下
          也没有这个按钮，语义上本来就该由全屏键接管。 */}
      <button
        className={`${btnCls} disabled:opacity-40 disabled:pointer-events-none`}
        onClick={toggleMaximize}
        disabled={mac && fullscreen}
        title={fullscreen ? "全屏中不可用" : maximized ? "还原" : "最大化"}
        aria-label={maximized ? "还原" : "最大化"}
      >
        <Icon name={maximized ? "restore" : "maximize"} size={16} />
      </button>

      {/* 全屏（仅 mac，对应系统绿灯） */}
      {mac && (
        <button
          className={btnCls}
          onClick={toggleFullscreen}
          title={fullscreen ? "退出全屏 (⌃⌘F)" : "进入全屏 (⌃⌘F)"}
          aria-label={fullscreen ? "退出全屏" : "进入全屏"}
        >
          <Icon name={fullscreen ? "collapse" : "expand"} size={16} />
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
