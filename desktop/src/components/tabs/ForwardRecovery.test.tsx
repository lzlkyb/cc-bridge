// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { TunnelStatus } from "../../lib/types";
import { ForwardRecovery } from "./ForwardRecovery";

const invoke = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../../lib/tauri", () => ({ invoke }));
vi.mock("../../lib/appVisibility", () => ({ useAppHidden: () => false }));

it("探不通停下后提示检查 VPN，可手动重试", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const status: TunnelStatus = { connectionId: "orders", state: "reconnecting", phase: "offline", retryAt: null,
    message: null, needsSecret: false, lastFailure: "Connection timed out", rules: [] };
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<ForwardRecovery status={status}/>));
  expect(host.textContent).toContain("请检查 VPN");
  expect(host.textContent).toContain("上次失败：Connection timed out");
  await act(async () => host.querySelector("button")!.click());
  expect(invoke).toHaveBeenCalledWith("ssh_tunnel_retry", { connectionId: "orders" });
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
