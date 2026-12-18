// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TitleBarControls } from "./TitleBarControls";

const mock = vi.hoisted(() => ({
  mac: true,
  invoke: vi.fn(),
  window: {
    listen: vi.fn(),
    onResized: vi.fn(),
    isFullscreen: vi.fn(),
    isMaximized: vi.fn(),
    minimize: vi.fn(),
    close: vi.fn(),
  },
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => mock.window }));
vi.mock("../../lib/tauri", () => ({ invoke: mock.invoke }));
vi.mock("../../lib/platform", () => ({ isMacRuntime: () => mock.mac }));
vi.mock("../../lib/windowArea", () => ({ readCurrentMonitorArea: async () => null }));

let container: HTMLDivElement;
let root: Root;

function control(label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.mac = true;
  mock.invoke.mockResolvedValue("fullscreen");
  mock.window.listen.mockResolvedValue(vi.fn());
  mock.window.onResized.mockResolvedValue(vi.fn());
  mock.window.isFullscreen.mockResolvedValue(true);
  mock.window.isMaximized.mockResolvedValue(false);
  mock.window.minimize.mockResolvedValue(undefined);
  mock.window.close.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("macOS 使用系统红绿灯，不渲染自绘窗口按钮", async () => {
  await act(async () => root.render(<TitleBarControls />));
  expect(container.querySelectorAll("button")).toHaveLength(0);
});

it("Windows 最小化仍直接使用系统窗口命令", async () => {
  mock.mac = false;
  await act(async () => root.render(<TitleBarControls />));
  await act(async () => control("最小化").click());
  expect(mock.window.minimize).toHaveBeenCalledOnce();
  expect(mock.invoke).not.toHaveBeenCalled();
});
