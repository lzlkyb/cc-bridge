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

it.each([
  [false, "最大化"],
  [true, "还原"],
] as const)("macOS 窗口最大化状态为 %s 时只提供%s，不提供进入全屏", async (maximized, label) => {
  mock.invoke.mockResolvedValue("windowed");
  mock.window.isMaximized.mockResolvedValue(maximized);
  await act(async () => root.render(<TitleBarControls />));
  expect(control("进入全屏")).toBeNull();
  await act(async () => control(label).click());
  expect(mock.invoke).toHaveBeenCalledWith("mac_main_window_action", { action: "toggle-maximize" });
});

it("macOS 从系统菜单进入全屏后仍可从标题栏退出", async () => {
  await act(async () => root.render(<TitleBarControls />));
  expect(control("最大化")).toBeNull();
  await act(async () => control("退出全屏").click());
  expect(mock.invoke).toHaveBeenCalledWith("mac_main_window_action", { action: "toggle-fullscreen" });
});

it("在 macOS 全屏下让后端协调退出再最小化", async () => {
  await act(async () => root.render(<TitleBarControls />));
  await act(async () => control("最小化").click());
  expect(mock.invoke).toHaveBeenCalledWith("mac_main_window_action", { action: "minimize" });
  expect(mock.window.minimize).not.toHaveBeenCalled();
});

it("macOS 全屏过渡不接受反复切换，关闭仍交给统一的关闭事件", async () => {
  mock.invoke.mockResolvedValue("entering");
  await act(async () => root.render(<TitleBarControls />));
  expect(control("正在进入全屏").disabled).toBe(true);
  await act(async () => control("关闭窗口").click());
  expect(mock.window.close).toHaveBeenCalledOnce();
});

it("Windows 最小化仍直接使用系统窗口命令", async () => {
  mock.mac = false;
  await act(async () => root.render(<TitleBarControls />));
  await act(async () => control("最小化").click());
  expect(mock.window.minimize).toHaveBeenCalledOnce();
  expect(mock.invoke).not.toHaveBeenCalled();
});
