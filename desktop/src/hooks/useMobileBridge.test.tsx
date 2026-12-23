// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMobileBridge } from "./useMobileBridge";
import type { MobileStatus } from "../lib/mobileBridge";

const h = vi.hoisted(() => ({ status: vi.fn(), listeners: new Set<() => void>() }));
vi.mock("../lib/tauri", () => ({
  invoke: h.status,
  listen: async (_event: string, handler: () => void) => {
    h.listeners.add(handler);
    return () => h.listeners.delete(handler);
  },
}));

const ready: MobileStatus = {
  enabled: true,
  running: true,
  lan: null,
  tunnel: null,
  relay: null,
  qr: null,
  devices: [],
  defaultPermission: "approve",
  lanEnabled: true,
  lastError: null,
};
let root: Root;
let host: HTMLDivElement;
let seen: ReturnType<typeof useMobileBridge> | undefined;
function Probe({ active }: { active: boolean }) {
  seen = useMobileBridge(active);
  return null;
}
const render = (active: boolean) =>
  act(async () => {
    root.render(<Probe active={active} />);
  });
/** 只推进到当前已排的回调并把微任务跑完，不会触发之后新排的轮询。 */
const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const emitChanged = () =>
  act(async () => {
    for (const listener of h.listeners) listener();
  });
const setVisibility = (value: boolean) =>
  act(async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  h.status.mockReset();
  h.status.mockResolvedValue(ready);
  h.listeners.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("平时只靠事件刷新：面板没打开时不轮询", async () => {
  await render(false);
  await flush();
  expect(h.status).toHaveBeenCalledTimes(1);
  expect(seen?.status).toEqual(ready);
  await advance(60_000);
  expect(h.status).toHaveBeenCalledTimes(1);
  await emitChanged();
  await flush();
  expect(h.status).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  h.status.mockClear();
  await emitChanged();
  await flush();
  expect(h.status.mock.calls, "卸载后不再响应事件").toHaveLength(0);
});

it("面板打开时每 5 秒读一次，关掉即停", async () => {
  await render(true);
  await flush();
  expect(h.status).toHaveBeenCalledTimes(1);
  await advance(15_000);
  expect(h.status).toHaveBeenCalledTimes(4);
  await render(false);
  await advance(60_000);
  expect(h.status).toHaveBeenCalledTimes(4);
});

it("窗口不可见即停，恢复可见立刻读一次", async () => {
  await render(true);
  await flush();
  h.status.mockClear();
  await setVisibility(true);
  await advance(60_000);
  expect(h.status).not.toHaveBeenCalled();
  await setVisibility(false);
  expect(h.status).toHaveBeenCalledTimes(1);
});

it("上一圈没回来时不叠加；期间来的事件只补读一次", async () => {
  let release!: (value: MobileStatus) => void;
  h.status.mockImplementationOnce(
    () =>
      new Promise<MobileStatus>((resolve) => {
        release = resolve;
      })
  );
  await render(true);
  expect(h.status).toHaveBeenCalledTimes(1);
  await emitChanged();
  await emitChanged();
  await advance(20_000);
  expect(h.status).toHaveBeenCalledTimes(1);
  await act(async () => {
    release(ready);
  });
  await flush();
  expect(h.status).toHaveBeenCalledTimes(2);
  await advance(20_000);
  expect(h.status.mock.calls.length, "补读之后恢复 5 秒一轮").toBe(6);
});

it("读失败时给出原因，下一次读成功就清掉", async () => {
  h.status.mockRejectedValueOnce(new Error("IPC 断了"));
  await render(false);
  await flush();
  expect(seen?.status).toBeNull();
  expect(seen?.error).toBe("IPC 断了");
  await emitChanged();
  await flush();
  expect(seen?.error).toBeNull();
  expect(seen?.status).toEqual(ready);
});

it("未启用时即使面板打开也不轮询，启用事件后才恢复", async () => {
  h.status.mockResolvedValue({ ...ready, enabled: false, running: false });
  await render(true);
  await flush();
  expect(h.status).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await advance(60_000);
  expect(h.status).toHaveBeenCalledTimes(1);
  h.status.mockResolvedValue(ready);
  await emitChanged();
  await flush();
  const count = h.status.mock.calls.length;
  await advance(5_000);
  expect(h.status).toHaveBeenCalledTimes(count + 1);
});
