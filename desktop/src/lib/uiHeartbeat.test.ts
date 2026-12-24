// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { __stopHeartbeatForTests, startHeartbeat } from "./uiHeartbeat";

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(undefined);
  vi.useFakeTimers();
  // jsdom 默认 visibilityState 就是 "visible"，但要显式重置免得被别的用例改过。
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

afterEach(() => {
  __stopHeartbeatForTests();
  vi.useRealTimers();
});

it("启动时立刻报一次，之后按间隔继续报", async () => {
  startHeartbeat();
  // 启动那一拍：不能等满一个周期，否则刚启动就白屏时后端要多等一轮。
  expect(mocks.invoke).toHaveBeenCalledWith("ui_heartbeat", { blank: true });

  mocks.invoke.mockClear();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).toHaveBeenCalledWith("ui_heartbeat", { blank: true });
});

it("界面根节点有内容时报「不是空白」", () => {
  const root = document.createElement("div");
  root.id = "root";
  root.appendChild(document.createElement("main"));
  document.body.appendChild(root);
  try {
    startHeartbeat();
    expect(mocks.invoke).toHaveBeenCalledWith("ui_heartbeat", { blank: false });
  } finally {
    root.remove();
  }
});

it("一直停在骨架屏也算没渲染出来", () => {
  const root = document.createElement("div");
  root.id = "root";
  root.innerHTML = '<div class="boot"></div>';
  document.body.appendChild(root);
  try {
    startHeartbeat();
    expect(mocks.invoke).toHaveBeenCalledWith("ui_heartbeat", { blank: true });
  } finally {
    root.remove();
  }
});

it("窗口隐藏时不发心跳", async () => {
  // WebView2 对后台窗口降频定时器，后端已按「可见且未最小化」门控；
  // 前端也不该在隐藏时无谓唤醒主线程，更不能让「隐藏」被算成「活着」。
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  Object.defineProperty(document, "hidden", { value: true, configurable: true });

  startHeartbeat();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("心跳失败不抛错，也不会中断后续心跳", async () => {
  // 心跳每 15 秒一次；若它自己抛异常，会变成全局 error 污染 ui.log，
  // 反而盖掉真正的白屏现场。
  mocks.invoke.mockRejectedValueOnce(new Error("ipc busy"));
  startHeartbeat();
  await vi.advanceTimersByTimeAsync(15_000);

  // 第一次失败，第二次照常发出。
  expect(mocks.invoke.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it("重复调用只装一个定时器", async () => {
  startHeartbeat();
  startHeartbeat();
  mocks.invoke.mockClear();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
});