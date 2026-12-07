// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const DESKTOP = existsSync(new URL("../package.json", import.meta.url))
  ? new URL("../", import.meta.url)
  : new URL("../../", import.meta.url);
const SOURCE = readFileSync(new URL("src-tauri/mobile/web/core.js", DESKTOP), "utf8");

interface Queue {
  run<T>(task: () => T | Promise<T>): Promise<T>;
  blocked(): boolean;
  resume(): void;
}
interface Frame {
  epoch?: string;
  seq: number;
  full?: boolean;
  unchanged?: boolean;
  cols?: number;
  rows?: number;
  changed?: number[];
  lines?: Record<number, unknown[][]>;
}
interface Terminal {
  epoch: string;
  seq: number;
  lines: Record<number, unknown[][]>;
  needsFull: boolean;
  retiredEpochs: string[];
  lastRequest: number;
}
interface Api {
  state(): Promise<unknown>;
  input(id: string, text: string, operationId: string): Promise<unknown>;
  terminal(id: string, since?: number, epoch?: string): Promise<unknown>;
  wheel(id: string, direction: number, steps: number, since?: number, epoch?: string): Promise<unknown>;
  cancelReads(): void;
}
interface Core {
  createApi(options: { fetchFn: typeof fetch; getToken(): string; readTimeoutMs?: number; writeTimeoutMs?: number }): Api;
  createWriteQueue(): Queue;
  emptyTerminal(): Terminal;
  applyFrame(view: Terminal, frame: Frame, request?: number): boolean;
  mergeTurns<T>(current: T[], incoming: T[]): { turns: T[]; changed: boolean; pruned?: boolean };
}
function core(): Core {
  const win: { CCB?: Core } = {};
  new Function("window", SOURCE)(win);
  return win.CCB!;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const failure = (code: string) => Object.assign(new Error(code), { code, status: 0 });
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const full = (epoch: string, seq: number, text = epoch + seq): Frame => ({
  epoch, seq, full: true, cols: 40, rows: 2, changed: [0, 1],
  lines: { 0: [[0, text, -1, -1, 0]], 1: [[0, "unchanged row", -1, -1, 0]] }
});
afterEach(() => vi.useRealTimers());

describe("mobile API request lifetimes", () => {
  it("terminates an ignored read at its deadline and aborts the transport", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    });
    const api = core().createApi({ fetchFn, getToken: () => "token", readTimeoutMs: 25 });
    const outcome = api.state().catch(error => error);
    await tick();
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(25);
    expect(await outcome).toMatchObject({ code: "timeout" });
    expect(signal?.aborted).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("classifies an unacknowledged write as unknown without automatically retrying", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    });
    const api = core().createApi({ fetchFn, getToken: () => "token", writeTimeoutMs: 30 });
    const outcome = api.input("session", "/compact", "same-operation-id").catch(error => error);
    await vi.advanceTimersByTimeAsync(30);
    expect(await outcome).toMatchObject({ code: "execution-unknown" });
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toEqual({ text: "/compact", operationId: "same-operation-id" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels obsolete reads while preserving an in-flight write and its receipt", async () => {
    const write = deferred<Response>();
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      signals.push(init?.signal);
      return init?.method === "GET" ? new Promise<Response>(() => {}) : write.promise;
    });
    const api = core().createApi({ fetchFn, getToken: () => "token" });
    const reading = api.state().catch(error => error);
    const writing = api.input("session", "continue", "op-1");
    await tick();
    api.cancelReads();
    expect(await reading).toMatchObject({ code: "aborted" });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    write.resolve(response({ status: "sent" }));
    expect(await writing).toEqual({ status: "sent" });
  });

  it("also limits time spent waiting for an unfinished response body", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue({ ok: true, text: () => new Promise<string>(() => {}) } as Response);
    const api = core().createApi({ fetchFn, getToken: () => "token", readTimeoutMs: 20 });
    const outcome = api.state().catch(error => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(await outcome).toMatchObject({ code: "timeout" });
  });

  it("carries epoch and baseline through both frame-reading channels", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => response({ unchanged: true }));
    const api = core().createApi({ fetchFn, getToken: () => "token" });
    await api.terminal("tab/a", 12, "epoch a");
    await api.wheel("tab/a", -1, 2, 12, "epoch a");
    expect(fetchFn.mock.calls[0][0]).toBe("/api/sessions/tab%2Fa/terminal?since=12&epoch=epoch%20a");
    expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body))).toEqual({ direction: -1, steps: 2, since: 12, epoch: "epoch a" });
  });
});

describe("mobile ordered write stream", () => {
  it("waits for a move receipt before dispatching its queued Enter", async () => {
    const queue = core().createWriteQueue();
    const move = deferred<string>();
    const events: string[] = [];
    const first = queue.run(() => { events.push("down"); return move.promise; });
    const second = queue.run(() => { events.push("enter"); return "confirmed"; });
    await tick();
    expect(events).toEqual(["down"]);
    move.resolve("moved");
    expect(await Promise.all([first, second])).toEqual(["moved", "confirmed"]);
    expect(events).toEqual(["down", "enter"]);
  });

  it("drops a queued confirmation after a definite failure, but allows a fresh deliberate click", async () => {
    const queue = core().createWriteQueue();
    const enter = vi.fn();
    const first = queue.run(() => Promise.reject(failure("not-now")));
    const second = queue.run(enter);
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "not-now" } });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "sequence-cancelled" } });
    expect(enter).not.toHaveBeenCalled();
    expect(queue.blocked()).toBe(false);
    await queue.run(enter);
    expect(enter).toHaveBeenCalledTimes(1);
  });

  it.each(["execution-unknown", "network", "timeout", "unreachable"])("blocks subsequent writes after %s until reconciliation", async code => {
    const queue = core().createWriteQueue();
    const enter = vi.fn(() => "confirmed");
    const first = queue.run(() => Promise.reject(failure(code)));
    const second = queue.run(enter);
    await Promise.allSettled([first, second]);
    expect(queue.blocked()).toBe(true);
    await expect(queue.run(enter)).rejects.toMatchObject({ code: "execution-unknown" });
    expect(enter).not.toHaveBeenCalled();
    queue.resume();
    expect(queue.blocked()).toBe(false);
    expect(await queue.run(enter)).toBe("confirmed");
    expect(enter).toHaveBeenCalledTimes(1);
  });

  it("keeps independent session queues concurrent", async () => {
    const firstSession = core().createWriteQueue();
    const secondSession = core().createWriteQueue();
    const gate = deferred<string>();
    const first = firstSession.run(() => gate.promise);
    expect(await secondSession.run(() => "other session finished")).toBe("other session finished");
    gate.resolve("first finished");
    await expect(first).resolves.toBe("first finished");
  });
});

describe("mobile frame generations", () => {
  it("rejects older same-generation responses without rolling content or sequence backwards", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, full("A", 10), 1);
    c.applyFrame(view, { epoch: "A", seq: 11, cols: 40, rows: 2, changed: [0], lines: { 0: [[0, "new frame", -1, -1, 0]] } }, 3);
    const latest = structuredClone(view);
    expect(c.applyFrame(view, full("A", 10, "late old frame"), 2)).toBe(false);
    expect(view).toEqual(latest);
  });

  it("accepts a rebuilt cache at sequence one and retires the old generation", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, full("A", 20), 1);
    expect(c.applyFrame(view, full("B", 1, "rebuilt frame"), 3)).toBe(true);
    expect(view).toMatchObject({ epoch: "B", seq: 1, retiredEpochs: ["A"] });
    const current = structuredClone(view);
    expect(c.applyFrame(view, full("A", 22, "late retired frame"), 4)).toBe(false);
    expect(view).toEqual(current);
  });

  it("rejects an unknown-generation full frame from an older request", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, full("current", 1), 8);
    const current = structuredClone(view);
    expect(c.applyFrame(view, full("never-seen-old", 99), 7)).toBe(false);
    expect(view).toEqual(current);
  });

  it("requests a full sample on an incremental gap while preserving the visible screen", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, full("A", 10), 1);
    const lines = structuredClone(view.lines);
    expect(c.applyFrame(view, { epoch: "A", seq: 12, cols: 40, rows: 2, changed: [0], lines: { 0: [[0, "incomplete", -1, -1, 0]] } }, 2)).toBe(false);
    expect(view.needsFull).toBe(true);
    expect(view.lines).toEqual(lines);
    expect(view.seq).toBe(10);
    expect(c.applyFrame(view, full("A", 12, "recovered"), 3)).toBe(true);
    expect(view.needsFull).toBe(false);
    expect(view.lines[0][0][1]).toBe("recovered");
    expect(view.lines[1][0][1]).toBe("unchanged row");
  });

  it("never treats an incremental packet as the first full frame of a new epoch", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, full("A", 10), 1);
    expect(c.applyFrame(view, { ...full("B", 1), full: false }, 2)).toBe(false);
    expect(view).toMatchObject({ epoch: "A", seq: 10, needsFull: true });
  });

  it("leaves content untouched on unchanged responses and detects a mismatched epoch", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, full("A", 10), 1);
    const current = structuredClone(view);
    expect(c.applyFrame(view, { epoch: "A", seq: 10, unchanged: true }, 2)).toBe(false);
    expect(view).toEqual(current);
    expect(c.applyFrame(view, { epoch: "B", seq: 1, unchanged: true }, 3)).toBe(false);
    expect(view.lines).toEqual(current.lines);
    expect(view.needsFull).toBe(true);
  });
});

describe("bounded mobile transcript", () => {
  const turn = (n: number) => ({ at: "turn-" + n, prompt: "question " + n, reply: "answer " + n, images: 0, clipped: false });

  it("caps a large first batch at 200 most-recent turns and reports pruning", () => {
    const c = core();
    const result = c.mergeTurns([], Array.from({ length: 230 }, (_, n) => turn(n)));
    expect(result.turns).toHaveLength(200);
    expect(result.turns[0]).toEqual(turn(30));
    expect(result.turns[199]).toEqual(turn(229));
    expect(result).toMatchObject({ changed: true, pruned: true });
  });

  it("bounds append-only growth without dropping the latest reply", () => {
    const c = core();
    const kept = Array.from({ length: 200 }, (_, n) => turn(n));
    const result = c.mergeTurns(kept, [turn(199), turn(200), turn(201)]);
    expect(result.turns).toHaveLength(200);
    expect(result.turns[0]).toEqual(turn(2));
    expect(result.turns[199]).toEqual(turn(201));
    expect(result.pruned).toBe(true);
  });

  it("does not mark an unchanged bounded suffix as a new transcript", () => {
    const c = core();
    const kept = Array.from({ length: 200 }, (_, n) => turn(n));
    expect(c.mergeTurns(kept, kept.slice(-3))).toEqual({ turns: kept, changed: false });
    expect(c.mergeTurns(kept, [])).toEqual({ turns: kept, changed: false });
  });
});
