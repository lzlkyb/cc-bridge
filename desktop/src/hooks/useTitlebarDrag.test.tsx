// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTitlebarDrag } from "./useTitlebarDrag";

const mock = vi.hoisted(() => ({
  mac: true,
  doubleClick: vi.fn(),
  window: { startDragging: vi.fn(), toggleMaximize: vi.fn() },
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => mock.window }));
vi.mock("../lib/macWindow", () => ({ performMacTitlebarDoubleClick: mock.doubleClick }));
vi.mock("../lib/platform", () => ({ isMacRuntime: () => mock.mac }));

let root: Root, host: HTMLDivElement;
function Probe() {
  return <div onMouseDown={useTitlebarDrag()}><button>操作</button></div>;
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.mac = true;
  mock.doubleClick.mockResolvedValue(undefined);
  mock.window.startDragging.mockResolvedValue(undefined);
  mock.window.toggleMaximize.mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
function mouseDown(target: Element, detail: number) {
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail }));
}
it("macOS 双击按系统偏好执行，Windows 双击仍切换最大化", () => {
  mouseDown(host.firstElementChild!, 2);
  expect(mock.doubleClick).toHaveBeenCalledOnce();
  expect(mock.window.toggleMaximize).not.toHaveBeenCalled();
  mock.mac = false;
  mouseDown(host.firstElementChild!, 2);
  expect(mock.window.toggleMaximize).toHaveBeenCalledOnce();
});
it("空白处仍可拖动，按钮上的双击不会触发窗口动作", () => {
  mouseDown(host.firstElementChild!, 1);
  expect(mock.window.startDragging).toHaveBeenCalledOnce();
  mouseDown(host.querySelector("button")!, 2);
  expect(mock.doubleClick).not.toHaveBeenCalled();
  expect(mock.window.toggleMaximize).not.toHaveBeenCalled();
});
