// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QrPairBlock } from "./QrPairBlock";
import type { MobileQrInfo, MobileStatus, MobileTunnelStatus } from "../../lib/mobileBridge";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../lib/tauri", () => ({ invoke: h.invoke, listen: vi.fn() }));

const LAN_A = "http://192.168.31.20:7825";
const LAN_B = "http://10.0.7.191:7825";
const ready: MobileStatus = {
  enabled: true,
  running: true,
  lan: { port: 7825, urls: [LAN_A], firewall: "allowed" },
  tunnel: null,
  relay: null,
  qr: null,
  devices: [],
  defaultPermission: "approve",
  lanEnabled: true,
  lastError: null,
};
const tunnelOn = (host: string): MobileTunnelStatus => ({
  state: "ready",
  host,
  readyAtMs: 1,
  retryAtMs: null,
  attempt: 0,
  lastError: null,
});
let root: Root;
let host: HTMLDivElement;
/** 服务端出码记录：每次调用的参数。 */
let issued: Array<{ force: boolean; lanUrl: string | undefined }>;
let failNext: boolean;

function serveQr(args: { force: boolean; lanUrl?: string }): MobileQrInfo {
  issued.push({ force: args.force, lanUrl: args.lanUrl });
  if (failNext) {
    failNext = false;
    throw new Error("手机连接没有开启");
  }
  return {
    url: `${args.lanUrl ?? LAN_A}/pair/#code=c${issued.length}`,
    kind: "lan",
    expiresAtMs: Date.now() + 60_000,
  };
}
const render = (status: MobileStatus, active = true) =>
  act(async () => {
    root.render(<QrPairBlock status={status} active={active} />);
  });
const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const text = () => host.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  issued = [];
  failNext = false;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd: string, args: { force: boolean; lanUrl?: string }) => {
    if (cmd === "mobile_pair_code") return serveQr(args);
    throw new Error(`测试没有准备这个命令：${cmd}`);
  });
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

it("打开即出一张码，倒计时按服务端给的有效期走，到点自动换新", async () => {
  await render(ready);
  await flush();
  expect(issued).toEqual([{ force: false, lanUrl: undefined }]);
  expect(host.querySelector("svg.mb-qr-svg path")?.getAttribute("d")).toContain("M4 4h7v1h-7z");
  expect(text()).toContain("60 秒后更新");
  expect(text()).toContain("微信扫码后，点右上角菜单选择「在浏览器中打开」");

  await advance(10_000);
  expect(text()).toContain("50 秒后更新");
  expect(issued).toHaveLength(1);

  // 60 秒一到自己换一张，不用人点刷新。
  await advance(50_000);
  expect(issued).toHaveLength(2);
  expect(issued[1]).toEqual({ force: true, lanUrl: undefined });
  expect(text()).toContain("60 秒后更新");
});

it("有新设备配对成功时立刻换码——那张码已经用掉了", async () => {
  await render(ready);
  await flush();
  expect(issued).toHaveLength(1);
  await render({ ...ready, devices: [{ id: "d1", name: "iPhone · Safari", permission: "approve", createdAtMs: 1, lastSeenMs: null, lastEntry: "lan", needsRescan: false, waitsRelay: false, connected: false }] });
  await flush();
  expect(issued).toHaveLength(2);
  expect(issued[1].force).toBe(true);
  // 设备减少（撤销）不算新配对，不换码。
  await render(ready);
  await flush();
  expect(issued).toHaveLength(2);
});

it("多网卡时可以选地址，新码编码的是选中的那个；只会传列表里的地址", async () => {
  await render({ ...ready, lan: { ...ready.lan!, urls: [LAN_A, LAN_B] } });
  await flush();
  const select = host.querySelector<HTMLSelectElement>("select.mb-qr-address, label.mb-qr-address select");
  expect(select).not.toBeNull();
  expect(Array.from(select!.options).map((option) => option.textContent)).toEqual(["192.168.31.20:7825", "10.0.7.191:7825"]);
  await act(async () => {
    select!.value = LAN_B;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(issued[issued.length - 1]).toEqual({ force: true, lanUrl: LAN_B });
  // 之后到点自动换新，仍然用选中的地址。
  await advance(60_000);
  expect(issued[issued.length - 1]).toEqual({ force: true, lanUrl: LAN_B });
});

it("只有一个地址时不出现地址选择", async () => {
  await render(ready);
  await flush();
  expect(host.querySelector(".mb-qr-address")).toBeNull();
});

it("外网入口建好、换域名、断掉：每次都立刻换码（码里写着地址），多网卡的地址选择随入口切换", async () => {
  const multi = { ...ready, lan: { ...ready.lan!, urls: [LAN_A, LAN_B] } };
  await render(multi);
  await flush();
  expect(issued).toHaveLength(1);
  expect(host.querySelector(".mb-qr-address")).not.toBeNull();

  // 隧道建好：二维码改编码外网地址，不再是「在几个局域网地址里挑一个」。
  await render({ ...multi, tunnel: tunnelOn("abc-123.trycloudflare.com") });
  await flush();
  expect(issued).toHaveLength(2);
  expect(issued[1].force).toBe(true);
  expect(host.querySelector(".mb-qr-address")).toBeNull();

  // 隧道重建换了域名：又是一次换码。
  await render({ ...multi, tunnel: tunnelOn("def-456.trycloudflare.com") });
  await flush();
  expect(issued).toHaveLength(3);

  // 隧道断了、退回局域网：再换一次，地址选择回来。
  await render(multi);
  await flush();
  expect(issued).toHaveLength(4);
  expect(host.querySelector(".mb-qr-address")).not.toBeNull();
});

it("出码失败时说明原因并可重试；重试成功后恢复倒计时", async () => {
  failNext = true;
  await render(ready);
  await flush();
  expect(text()).toContain("二维码没有更新");
  expect(text()).toContain("手机连接没有开启");
  const retry = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "重试");
  expect(retry).toBeTruthy();
  await act(async () => {
    retry!.click();
  });
  await flush();
  expect(issued).toHaveLength(2);
  expect(text()).toContain("秒后更新");
});

it("外网入口被限流：盖住旧码、说清原因和多久后重试；点重试是重新申请地址，不是再要一次码", async () => {
  await render({ ...ready, tunnel: tunnelOn("abc-123.trycloudflare.com") });
  await flush();
  failNext = true;
  const retrying: MobileTunnelStatus = {
    state: "retry", host: null, readyAtMs: null, retryAtMs: Date.now() + 300_000, attempt: 5, lastError: "Cloudflare 限制了申请外网地址的频率",
  };
  await render({ ...ready, tunnel: retrying });
  await flush();
  expect(text()).toContain("Cloudflare 限制了申请外网地址的频率，约 5 分钟后自动重试");
  expect(host.querySelector(".mb-qr.is-expired")).not.toBeNull();

  h.invoke.mockClear();
  h.invoke.mockResolvedValue(undefined);
  await act(async () => {
    Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "重试")!.click();
  });
  expect(h.invoke.mock.calls.map((call) => call[0])).toEqual(["mobile_retry_tunnel"]);

  await render({ ...ready, tunnel: { ...retrying, state: "connecting", retryAtMs: null } });
  expect(text()).toContain("正在申请外网地址…");
  expect(text()).not.toContain("重试");
});

const visibility = async (hidden: boolean) => act(async () => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  document.dispatchEvent(new Event("visibilitychange"));
});

it("后台不计时续码，恢复时读取有效二维码", async () => {
  await render(ready);
  expect(issued).toHaveLength(1);
  await visibility(true);
  expect(vi.getTimerCount()).toBe(0);
  await advance(120_000);
  expect(issued).toHaveLength(1);
  await visibility(false);
  expect(issued).toHaveLength(2);
  expect(text()).toContain("60 秒后更新");
  expect(vi.getTimerCount()).toBe(1);
});

it("退出态立即停计时，关闭后不会继续自动续码", async () => {
  await render(ready);
  await render(ready, false);
  expect(vi.getTimerCount()).toBe(0);
  await advance(120_000);
  expect(issued).toHaveLength(1);
});

it("可见时续码失败只请求一次，等待显式重试", async () => {
  await render(ready);
  failNext = true;
  await advance(60_000);
  expect(issued).toHaveLength(2);
  expect(text()).toContain("手机连接没有开启");
  await advance(120_000);
  expect(issued).toHaveLength(2);
});

it("出码途中切换地址时不并发请求，也不会丢掉最后选中的网卡", async () => {
  let finish: ((value: MobileQrInfo) => void) | undefined;
  h.invoke.mockImplementationOnce(() => new Promise<MobileQrInfo>((resolve) => { finish = resolve; }));
  await render({ ...ready, lan: { ...ready.lan!, urls: [LAN_A, LAN_B] } });
  const select = host.querySelector<HTMLSelectElement>("label.mb-qr-address select")!;
  await act(async () => { select.value = LAN_B; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  await act(async () => { finish!({ url: LAN_A + '/pair/#code=old', kind: 'lan', expiresAtMs: Date.now() + 60_000 }); });
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(issued).toEqual([{ force: true, lanUrl: LAN_B }]);
  expect(text()).toContain("60 秒后更新");
});

it("出码尚未返回就卸载时，已排队的换码不会在后台继续执行", async () => {
  let finish: ((value: MobileQrInfo) => void) | undefined;
  h.invoke.mockImplementationOnce(() => new Promise<MobileQrInfo>((resolve) => { finish = resolve; }));
  await render({ ...ready, lan: { ...ready.lan!, urls: [LAN_A, LAN_B] } });
  const select = host.querySelector<HTMLSelectElement>("label.mb-qr-address select")!;
  await act(async () => { select.value = LAN_B; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => root.render(null));
  await act(async () => { finish!({ url: LAN_A + '/pair/#code=old', kind: 'lan', expiresAtMs: Date.now() + 60_000 }); });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
