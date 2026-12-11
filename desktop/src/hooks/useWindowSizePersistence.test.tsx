// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PhysicalSize } from "@tauri-apps/api/dpi";
import { useWindowSizePersistence } from "./useWindowSizePersistence";
import { WINDOW_SIZE_KEY } from "../lib/windowState";

const mock = vi.hoisted(() => ({
  readMode: vi.fn(),
  monitor: vi.fn(),
  window: {
    innerSize: vi.fn(),
    outerSize: vi.fn(),
    isMaximized: vi.fn(),
    outerPosition: vi.fn(),
    onResized: vi.fn(),
  },
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => mock.window }));
vi.mock("../lib/platform", () => ({ isMacRuntime: () => true }));
vi.mock("../lib/macWindow", () => ({ readMacWindowMode: mock.readMode }));
vi.mock("../lib/windowArea", () => ({ readCurrentMonitorArea: mock.monitor }));

function Harness() {
  useWindowSizePersistence();
  return null;
}

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("只保存 macOS 的普通窗口实况，跳过全屏过渡和延迟到达的整屏尺寸", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(WINDOW_SIZE_KEY, JSON.stringify({ width: 900, height: 660 }));
  mock.monitor.mockResolvedValue(null);
  mock.window.onResized.mockResolvedValue(vi.fn());
  mock.window.innerSize.mockResolvedValue(new PhysicalSize(960, 680));
  mock.window.outerSize.mockResolvedValue(new PhysicalSize(960, 680));
  mock.window.isMaximized.mockResolvedValue(false);
  const root = createRoot(document.createElement("div"));

  try {
    await act(async () => root.render(<Harness />));
    const resize = mock.window.onResized.mock.calls[0][0] as (event: { payload: PhysicalSize }) => Promise<void>;
    const fullscreenFrame = { payload: new PhysicalSize(1920, 1080) };

    mock.readMode.mockResolvedValue("exiting");
    await resize(fullscreenFrame);
    await vi.advanceTimersByTimeAsync(400);
    expect(JSON.parse(localStorage.getItem(WINDOW_SIZE_KEY)!)).toEqual({ width: 900, height: 660 });

    mock.readMode.mockResolvedValue("windowed");
    await resize(fullscreenFrame);
    await vi.advanceTimersByTimeAsync(400);
    expect(JSON.parse(localStorage.getItem(WINDOW_SIZE_KEY)!)).toEqual({ width: 960, height: 680 });
  } finally {
    await act(async () => root.unmount());
  }
});
