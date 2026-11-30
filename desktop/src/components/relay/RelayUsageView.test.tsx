// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RelayUsageView } from "./RelayUsageView";
import { EMPTY_RELAY_FILTERS } from "../../hooks/useRelayWorkbench";
import type { RelayRates } from "../../lib/relayUsage";

// 图表/表格与本次改动无关，且依赖尺寸观测；只留弹窗与日期输入。
vi.mock("./RelayRequestTable", () => ({ RelayRequestTable: () => null, tierLabel: (tier: string) => tier }));
vi.mock("./RelayUsageChart", () => ({ RelayUsageChart: () => null, bucketKey: () => "", bucketLabel: () => "", compactTokens: () => "" }));
vi.mock("../../hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => true }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLDivElement;
const onScope = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("自定义时间弹窗点遮罩不关闭，刚填的日期不会丢；Esc 仍可关闭", async () => {
  await act(async () => root.render(<RelayUsageView rows={[]} today="2026-11-30" rates={{} as RelayRates}
    onRequest={vi.fn()} onPricing={vi.fn()} onScope={onScope}
    scope={{ range: { mode: "week", from: "", to: "" }, filters: EMPTY_RELAY_FILTERS, bucket: null, page: 0 }} />));

  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "自定义")!.click());
  const from = document.querySelector<HTMLInputElement>('input[type="date"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(from, "2026-11-28");
    from.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(async () => { document.querySelector<HTMLElement>(".ui-overlay")!.click(); });
  expect(document.querySelector('[aria-label="自定义时间"]')).not.toBeNull();
  expect(document.querySelector<HTMLInputElement>('input[type="date"]')!.value).toBe("2026-11-28");

  await act(async () => {
    document.querySelector<HTMLElement>('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(document.querySelector('[aria-label="自定义时间"]')).toBeNull();
});
