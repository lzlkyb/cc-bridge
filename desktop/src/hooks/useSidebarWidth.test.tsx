// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSidebarWidth } from "./useSidebarWidth";

let api: ReturnType<typeof useSidebarWidth>, root: Root, host: HTMLDivElement;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
function Harness({ collapsed = false }) { api = useSidebarWidth("test-width", !collapsed); return null; }
beforeEach(() => {
  vi.useFakeTimers(); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => window.setTimeout(() => fn(0), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  act(() => root.render(<Harness />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("折叠时取消待绘制的拖动，重新展开后可以再次捕获指针", () => {
  const target = document.createElement("button");
  target.setPointerCapture = vi.fn();
  const start = (x: number) => api.start({ currentTarget: target, pointerId: 1, clientX: x, preventDefault: vi.fn() } as never);
  act(() => { start(100); api.move({ pointerId: 1, clientX: 140 } as never); });
  act(() => root.render(<Harness collapsed />));
  act(() => { vi.advanceTimersToNextFrame(); });
  expect(api.width).toBe(240);
  act(() => root.render(<Harness />));
  act(() => { start(220); api.end({ type: "pointerup", pointerId: 1, clientX: 260 } as never); });
  expect(target.setPointerCapture).toHaveBeenCalledTimes(2);
  expect(api.width).toBe(280);
});

it("每帧合并侧栏拖动并在松手采用最后坐标", () => {
  const target = document.createElement("button");
  target.setPointerCapture = vi.fn();
  act(() => api.start({ currentTarget: target, pointerId: 1, clientX: 100, preventDefault: vi.fn() } as never));
  act(() => { api.move({ pointerId: 1, clientX: 150 } as never); api.move({ pointerId: 1, clientX: 190 } as never); });
  expect(api.width).toBe(240);
  act(() => { vi.advanceTimersToNextFrame(); });
  expect(api.width).toBe(330);
  act(() => { api.move({ pointerId: 1, clientX: 200 } as never); api.end({ type: "pointerup", pointerId: 1, clientX: 205 } as never); });
  expect(api.width).toBe(345);
});
