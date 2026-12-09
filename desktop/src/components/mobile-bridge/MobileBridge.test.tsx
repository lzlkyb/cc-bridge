// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileBridge } from "./MobileBridge";

const h = vi.hoisted(() => ({ state: { status: null, error: null, refresh: vi.fn(), setStatus: vi.fn() }, hook: vi.fn() }));
vi.mock("../../hooks/useMobileBridge", () => ({ useMobileBridge: (active: boolean) => { h.hook(active); return h.state; } }));
vi.mock("../ui/toast", () => ({ toast: vi.fn() }));
vi.mock("./MobileQuickPanel", async () => {
  const { useMobileBridgeUi } = await import("./context");
  return { MobileQuickPanel: ({ onClose, closing }: { onClose: () => void; closing: boolean }) => {
    const { manage } = useMobileBridgeUi();
    return <div data-testid="quick" data-closing={closing}><button onClick={onClose}>关闭扫码</button><button onClick={() => manage("devices")}>管理</button></div>;
  } };
});
vi.mock("./MobileBridgeDrawer", async () => {
  const { useMobileBridgeUi } = await import("./context");
  return { MobileBridgeDrawer: ({ tab }: { tab: string }) => {
    const { manage } = useMobileBridgeUi();
    return <div data-testid="drawer" data-tab={tab}><button onClick={() => manage("pair")}>添加手机</button></div>;
  } };
});

let host: HTMLDivElement;
let root: Root;
const click = async (label: string) => {
  const button = [...host.querySelectorAll("button")].find((element) => element.textContent === label);
  expect(button).toBeTruthy();
  await act(async () => { button!.click(); });
};
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  h.hook.mockClear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(<MobileBridge collapsed={false} />); });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("未打开时不挂载面板；关闭后立即停轮询，短退出结束后卸载并恢复入口焦点", async () => {
  expect(host.querySelector('[data-testid="quick"]')).toBeNull();
  expect(h.hook).toHaveBeenLastCalledWith(false);
  await click("手机连接");
  expect(host.querySelector('[data-testid="quick"]')).not.toBeNull();
  expect(h.hook).toHaveBeenLastCalledWith(true);
  await click("关闭扫码");
  expect(h.hook).toHaveBeenLastCalledWith(false);
  expect(host.querySelector('[data-testid="quick"]')?.getAttribute("data-closing")).toBe("true");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("手机连接");
  await act(async () => { await vi.advanceTimersByTimeAsync(140); });
  expect(host.querySelector('[data-testid="quick"]')).toBeNull();
});

it("设备管理和扫码互斥，添加手机返回唯一扫码浮层", async () => {
  await click("手机连接");
  await click("管理");
  expect(host.querySelector('[data-testid="quick"]')).toBeNull();
  expect(host.querySelector('[data-testid="drawer"]')?.getAttribute("data-tab")).toBe("devices");
  await click("添加手机");
  expect(host.querySelector('[data-testid="drawer"]')).toBeNull();
  expect(host.querySelector('[data-testid="quick"]')).not.toBeNull();
});

it("退出期间重新打开会取消旧卸载任务，减少动态效果时立即卸载", async () => {
  await click("手机连接");
  await click("关闭扫码");
  await click("手机连接");
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(host.querySelector('[data-testid="quick"]')?.getAttribute("data-closing")).toBe("false");
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
  await click("关闭扫码");
  expect(host.querySelector('[data-testid="quick"]')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])("设置页隐藏入口与面板，返回工作区不自动重开，折叠=%s", async (collapsed) => {
  await act(async () => { root.render(<MobileBridge collapsed={collapsed} />); });
  await click("手机连接");
  expect(h.hook).toHaveBeenLastCalledWith(true);
  await act(async () => { root.render(<MobileBridge collapsed={collapsed} hidden />); });
  expect(host.querySelector("button")).toBeNull();
  expect(host.querySelector('[data-testid="quick"]')).toBeNull();
  expect(h.hook).toHaveBeenLastCalledWith(false);
  expect(h.state.setStatus).not.toHaveBeenCalled();
  await act(async () => { root.render(<MobileBridge collapsed={collapsed} />); });
  expect(host.querySelector('[aria-label="手机连接"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="quick"]')).toBeNull();
  await click("手机连接");
  expect(host.querySelector('[data-testid="quick"]')).not.toBeNull();
});

it("进入设置收起设备管理，取消旧退场计时器，返回后可正常扫码", async () => {
  await click("手机连接");
  await click("管理");
  await act(async () => { root.render(<MobileBridge collapsed={false} hidden />); });
  expect(host.querySelector('[data-testid="drawer"]')).toBeNull();
  expect(h.hook).toHaveBeenLastCalledWith(false);
  await act(async () => { root.render(<MobileBridge collapsed={false} />); });
  expect(host.querySelector('[data-testid="drawer"]')).toBeNull();
  await click("手机连接");
  await click("关闭扫码");
  const clearTimer = vi.spyOn(window, "clearTimeout");
  await act(async () => { root.render(<MobileBridge collapsed={false} hidden />); });
  expect(clearTimer).toHaveBeenCalled();
  clearTimer.mockRestore();
  await act(async () => { root.render(<MobileBridge collapsed={false} />); });
  await click("手机连接");
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(host.querySelector('[data-testid="quick"]')?.getAttribute("data-closing")).toBe("false");
});
