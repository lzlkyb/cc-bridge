import { useEffect, useState } from "react";
import { invoke } from "../lib/tauri";
import type { StatusResponse } from "../lib/types";

/**
 * 进程内缓存：`get_status` 的平台值是编译期常量，取到一次就不用再问。
 *
 * 为什么不复用 App 的 `useQuery(["status"])`：更新弹框这条链上的组件
 * （`UpdateProcess` / `UpdateDialogContent`）也被 `design-preview/update-dialog.tsx`
 * 直接渲染，那个入口**没有** QueryClientProvider —— 用 `useQuery` 会在预览页直接抛
 * 「No QueryClient set」。所以这里用一个不依赖 react-query 的极简实现。
 *
 * 代价是可能在首屏多发一次 `get_status`（本地命令，微秒级），换来的是这条链
 * 在任何渲染环境里都能工作。首帧返回 undefined，`lib/platform.ts` 的所有判断都已按
 * 「宁可当非 mac」处理，不会误展示平台专属行为。
 */
let cached: string | undefined;
let inFlight: Promise<string | undefined> | null = null;

export function usePlatform(): string | undefined {
  const [platform, setPlatform] = useState(cached);
  useEffect(() => {
    if (cached) {
      setPlatform(cached);
      return;
    }
    inFlight ??= invoke<StatusResponse>("get_status")
      .then(status => {
        cached = status?.platform;
        return cached;
      })
      .catch(() => undefined)
      .finally(() => {
        inFlight = null;
      });
    let alive = true;
    void inFlight.then(value => {
      if (alive && value) setPlatform(value);
    });
    return () => {
      alive = false;
    };
  }, []);
  return platform;
}
