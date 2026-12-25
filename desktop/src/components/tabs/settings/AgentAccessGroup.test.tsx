// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAccessGroup } from "./AgentAccessGroup";
import type { StaticStatus } from "../../../lib/types";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), toast: vi.fn() }));
vi.mock("../../../lib/tauri", () => ({ invoke: mocks.invoke }));
vi.mock("../../ui/toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));

const base = {
  platform: "windows", browserEnabled: true, browserKind: "edge", browserAllowAllSites: true, browserAllowedSites: [],
  browserBlockedSites: ["a.com"], desktopEnabled: true, desktopControl: true, desktopBlockedApps: ["keepass.exe"],
} as unknown as StaticStatus;
let host: HTMLDivElement, root: Root;
const mount = (patch: Partial<StaticStatus> = {}) =>
  act(async () => root.render(<AgentAccessGroup status={{ ...base, ...patch }} onSaved={() => {}} />));
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find(b => b.textContent?.trim() === text || b.getAttribute("aria-label") === text)!;
const click = (text: string) => act(async () => button(text).click());
const input = () => host.querySelector<HTMLInputElement>('input[aria-label="添加禁止的网站"]')!;
const enter = async (text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
};
const patches = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "save_config").map(([, args]) => args.patch);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  mocks.toast.mockClear();
  mocks.invoke.mockReset().mockImplementation(async (cmd: string) =>
    cmd === "desktop_running_apps" ? ["excel.exe", "keepass.exe"] : cmd === "desktop_java_bridge_enabled" ? true : {});
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("AI 操作浏览器和电脑", () => {
  it("回车添加并立即保存；界面还没刷新就连续添加，前一项不丢", async () => {
    await mount();
    await enter("b.com，c.com");
    expect(input().value).toBe("");
    await enter("d.com");
    expect(patches()).toEqual([
      { browserBlockedSites: ["a.com", "b.com", "c.com"] },
      { browserBlockedSites: ["a.com", "b.com", "c.com", "d.com"] },
    ]);
  });

  it("后端不认时保留输入内容并说明原因", async () => {
    await mount();
    mocks.invoke.mockRejectedValueOnce("「%%」不是网址或域名");
    await enter("%%");
    expect(input().value).toBe("%%");
    expect(host.querySelector('#browser-blocked [role="alert"]')?.textContent).toContain("不是网址或域名");
  });

  it("移除后可以撤销", async () => {
    await mount();
    await click("移除 a.com");
    await act(async () => mocks.toast.mock.calls[0][2].onClick());
    expect(patches()).toEqual([{ browserBlockedSites: [] }, { browserBlockedSites: ["a.com"] }]);
  });

  it("从运行中的应用里选，已经禁止的不再列出", async () => {
    await mount();
    await click("从运行中的选");
    expect([...document.querySelectorAll('[role="menuitem"]')].map(b => b.textContent)).toEqual(["excel.exe"]);
    await click("excel.exe");
    expect(patches()).toEqual([{ desktopBlockedApps: ["keepass.exe", "excel.exe"] }]);
  });

  it("选「先问我」才有「不用问的网站」；关闭后收起下面的设置", async () => {
    await mount();
    expect(host.querySelector("#browser-sites")).toBeNull();
    await click("先问我");
    expect(patches()).toEqual([{ browserAllowAllSites: false }]);
    await mount({ browserAllowAllSites: false });
    expect(host.querySelector("#browser-sites")).not.toBeNull();
    await mount({ browserEnabled: false, desktopEnabled: false });
    expect(host.querySelector("#browser-blocked, #desktop-blocked")).toBeNull();
  });
});
