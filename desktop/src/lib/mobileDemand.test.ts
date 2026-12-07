import { afterEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("./tauri", () => h);
import {
  getMobileDemand, isMobileHistoryActive, setMobileHistorySessions, subscribeMobileDemand,
  type MobileDemand,
} from "./mobileDemand";

const offs: Array<() => void> = [];
const idle: MobileDemand = { enabled: false, sessions: false, terminalIds: [], revision: 0 };
afterEach(() => { for (const off of offs.splice(0)) off(); vi.resetAllMocks(); });
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

it("共享一个事件流与初始查询，旧查询不能覆盖新事件，最后卸载清除监听", async () => {
  let event!: (d: MobileDemand) => void;
  const stop = vi.fn();
  h.listen.mockImplementation((_name, handler) => { event = handler; return Promise.resolve(stop); });
  let resolve!: (d: MobileDemand) => void;
  h.invoke.mockImplementation(() => new Promise<MobileDemand>((r) => { resolve = r; }));
  const a = vi.fn(), b = vi.fn();
  const offA = subscribeMobileDemand(a), offB = subscribeMobileDemand(b);
  offs.push(offA, offB);
  await flush();
  event({ enabled: true, sessions: true, terminalIds: ["t1"], revision: 2 });
  resolve(idle);
  await flush();
  expect(getMobileDemand().terminalIds).toEqual(["t1"]);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.listen).toHaveBeenCalledTimes(1);
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledTimes(1);
  offA();
  expect(stop).not.toHaveBeenCalled();
  offB();
  expect(stop).toHaveBeenCalledTimes(1);
  offs.length = 0;
});

it("停止事件立即关闭输出路径的历史采集，迟到事件不重新启用", async () => {
  let event!: (d: MobileDemand) => void;
  h.listen.mockImplementation((_name, handler) => { event = handler; return Promise.resolve(vi.fn()); });
  h.invoke.mockResolvedValue(idle);
  offs.push(subscribeMobileDemand(vi.fn()));
  await flush();
  setMobileHistorySessions(new Set(["s1"]));
  expect(isMobileHistoryActive("s1")).toBe(true);
  event({ ...idle, revision: 3 });
  expect(isMobileHistoryActive("s1")).toBe(false);
  event({ enabled: true, sessions: true, terminalIds: ["t1"], revision: 2 });
  expect(getMobileDemand().enabled).toBe(false);
});

it("异步注册期间卸载会摘除迟到的监听，不查询或重启", async () => {
  const stop = vi.fn();
  let resolve!: (off: () => void) => void;
  h.listen.mockImplementation(() => new Promise<() => void>((r) => { resolve = r; }));
  const off = subscribeMobileDemand(vi.fn());
  off();
  resolve(stop);
  await flush();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(getMobileDemand().enabled).toBe(false);
});
