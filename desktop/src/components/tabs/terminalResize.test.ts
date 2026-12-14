import { afterEach, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { attachTerminalResize } from "./terminalResize";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../lib/tauri", () => ({ invoke }));

function harness(rows = 24, cols = 80) {
  let listener: (() => void) | undefined;
  const term = { rows, cols, onResize: vi.fn((fn: () => void) => { listener = fn; return { dispose: vi.fn() }; }) } as unknown as Terminal;
  return { term, resize: (r: number, c: number) => { (term as unknown as { rows: number; cols: number }).rows = r; (term as unknown as { rows: number; cols: number }).cols = c; listener?.(); } };
}

afterEach(() => { vi.resetAllMocks(); });

it("首连发送初始尺寸，忙时合并变化并发送最后尺寸", async () => {
  let resolve!: () => void;
  invoke.mockImplementation(() => new Promise<void>(r => { resolve = r; }));
  const { term, resize } = harness();
  const link = attachTerminalResize("s1", term);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("ssh_resize", { sessionId: "s1", rows: 24, cols: 80 });
  resize(30, 100); resize(32, 120);
  resolve();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke).toHaveBeenLastCalledWith("ssh_resize", { sessionId: "s1", rows: 32, cols: 120 });
  link.dispose();
});

it("重复尺寸不发请求，失败后下次 fit 可重试", async () => {
  invoke.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const { term, resize } = harness();
  const link = attachTerminalResize("s2", term);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  resize(24, 80);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  resize(24, 80);
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(2);
  link.dispose();
});
