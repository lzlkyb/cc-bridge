// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { useMobileMouse } from "./useMobileMouse";
import { enqueueMobileWrite } from "../lib/mobileWriteQueue";

const h = vi.hoisted(() => ({ invoke: vi.fn(), sample: vi.fn(), burst: vi.fn(), mouse: vi.fn(), getTerminal: vi.fn(),
  handlers: {} as Record<string, (request: unknown) => void> }));
vi.mock("../lib/tauri", () => ({ invoke: h.invoke, listen: async (event: string, callback: (request: unknown) => void) => {
  h.handlers[event] = callback; return () => { delete h.handlers[event]; };
} }));
vi.mock("../lib/terminalRegistry", () => ({ getTerminal: h.getTerminal }));
vi.mock("../lib/terminalFrameSink", () => ({ sampleSession: h.sample, sampleBurst: h.burst }));
vi.mock("../lib/terminalTouch", () => ({ terminalMouseSnapshot: h.mouse }));
const target = { row: 1, column: 4, cols: 80, rows: 24, viewport: 3, buffer: "normal", revision: 9, rowToken: "1234567890abcdef" };
const sessions = [{ tabId: "t1", sessionId: "ssh-1", closedReason: null }] as SshSessionRef[];
let host: HTMLDivElement, root: Root;
function Probe({ tabs }: { tabs: SshSessionRef[] }) { useMobileMouse(tabs); return null; }
const render = (tabs = sessions) => act(async () => { root.render(<Probe tabs={tabs} />); });
const deliver = (requestId = "click") => act(async () => {
  h.handlers["mobile:mouse-request"]?.({ requestId, sessionId: "t1", target });
});
const executions = () => h.invoke.mock.calls.filter(call => call[0] === "mobile_execute");
const replies = () => h.invoke.mock.calls.filter(call => call[0] === "mobile_mouse_result");
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.invoke.mockReset().mockResolvedValue(true); h.sample.mockReset().mockReturnValue({ rowTokens: { 1: target.rowToken } });
  h.mouse.mockReset().mockReturnValue({ ...target, supported: true });
  h.getTerminal.mockReset().mockReturnValue({ cols: 80, rows: 24 }); h.burst.mockReset();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("passes a fresh target to the sole writer without changing terminal focus", async () => {
  await render(); await deliver();
  expect(h.sample).toHaveBeenCalledWith("ssh-1", true);
  expect(executions()[0][1]).toEqual({ kind: "mouse", requestId: "click", sshSessionId: "ssh-1", approvalId: null, mouseTarget: target });
  expect(replies()).toHaveLength(0); expect(h.burst).toHaveBeenCalledWith("ssh-1", "t1");
});

it.each(["closed", "proof", "mode", "viewport", "size", "missing"])("rejects a stale %s before touching the writer", async condition => {
  await render(condition === "closed" ? [{ ...sessions[0], closedReason: "disconnected" }] : sessions);
  if (condition === "proof") h.sample.mockReturnValue({ rowTokens: { 1: "different" } });
  if (condition === "mode") h.mouse.mockReturnValue({ ...target, supported: false });
  if (condition === "viewport") h.mouse.mockReturnValue({ ...target, supported: true, viewport: 4 });
  if (condition === "size") h.getTerminal.mockReturnValue({ cols: 81, rows: 24 });
  if (condition === "missing") h.sample.mockReturnValue(null);
  await deliver(); expect(executions()).toHaveLength(0); expect(replies()[0][1]).toMatchObject({ ok: false });
});

it("waits for a synchronized redraw to finish before sampling and clicking", async () => {
  const term = { cols: 80, rows: 24, modes: { synchronizedOutputMode: true } };
  h.getTerminal.mockReturnValue(term);
  h.mouse.mockReturnValueOnce({ ...target, supported: true, refreshing: true })
    .mockReturnValue({ ...target, supported: true, refreshing: false });
  setTimeout(() => { term.modes.synchronizedOutputMode = false; }, 30);
  await render();
  await act(async () => {
    h.handlers["mobile:mouse-request"]?.({ requestId: "click", sessionId: "t1", target });
    await new Promise(resolve => setTimeout(resolve, 120));
  });
  expect(executions()).toHaveLength(1);
  expect(replies()).toHaveLength(0);
});

it("queues Enter behind a click and cancels it when the click is unconfirmed", async () => {
  let finish!: (value: boolean) => void;
  h.invoke.mockImplementation((command: string) => command === "mobile_execute" ? new Promise<boolean>(r => { finish = r; }) : Promise.resolve(true));
  await render(); await deliver();
  const enter = vi.fn(async () => true), cancel = vi.fn();
  const next = enqueueMobileWrite("t1", enter, cancel);
  expect(enter).not.toHaveBeenCalled();
  await act(async () => { finish(false); await next; });
  expect(enter).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledOnce();
});

it("rechecks the live identity and row after a preceding operation completes", async () => {
  let finish!: (value: boolean) => void;
  const first = enqueueMobileWrite("t1", () => new Promise<boolean>(resolve => { finish = resolve; }), () => {});
  await render(); await deliver();
  expect(executions()).toHaveLength(0);
  await render([{ ...sessions[0], sessionId: "ssh-reconnected" }]);
  h.mouse.mockReturnValue({ ...target, supported: true, revision: 10 });
  await act(async () => { finish(true); await first; });
  expect(h.getTerminal).toHaveBeenLastCalledWith("ssh-reconnected");
  expect(executions()).toHaveLength(0); expect(replies()[0][1]).toMatchObject({ requestId: "click", ok: false });
});
