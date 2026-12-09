// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const DESKTOP = existsSync(new URL("../package.json", import.meta.url))
  ? new URL("../", import.meta.url)
  : new URL("../../", import.meta.url);
const SOURCE = readFileSync(new URL("src-tauri/mobile/web/core.js", DESKTOP), "utf8");

interface Queue {
  run<T>(task: () => T | Promise<T>, options?: { pipeline?: boolean } | null): Promise<T>;
  runBatch<T>(task: (value: T) => T | Promise<T>, value: T, merge: (previous: T, next: T) => T | null, options?: { pipeline?: boolean } | null): Promise<T>;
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
  mouse?: { supported: boolean; encoding?: string; revision?: number } | null;
  grid?: Record<number, unknown[][]>;
  rowTokens?: Record<number, string>;
}
interface Terminal {
  epoch: string;
  seq: number;
  lines: Record<number, unknown[][]>;
  needsFull: boolean;
  retiredEpochs: string[];
  lastRequest: number;
  mouse: Frame["mouse"];
  grid: Record<number, unknown[][]>;
  rowTokens: Record<number, string>;
}
interface Api {
  state(): Promise<unknown>;
  input(id: string, text: string, operationId: string, action?: string): Promise<unknown>;
  key(id: string, key: string, operationId: string): Promise<unknown>;
  mouse(id: string, target: unknown, operationId: string, feedback?: unknown): Promise<unknown>;
  terminal(id: string, since?: number, epoch?: string): Promise<unknown>;
  wheel(id: string, direction: number, steps: number, since?: number, epoch?: string): Promise<unknown>;
  cancelReads(): void;
}
interface Core {
  createApi(options: { fetchFn: typeof fetch; getToken(): string; readTimeoutMs?: number; writeTimeoutMs?: number; transport?: { request(path: string, body: unknown): Promise<unknown> | null } }): Api;
  createWriteQueue(): Queue;
  isPipelinedKey(name: string): boolean;
  createLiveTransport(options: {
    createSocket(url: string): FakeSocket;
    getFrame(): Terminal;
    onFrame(frame: Frame): void;
    onTiming?(ms: number): void;
  }): { open(path: string, token: string): void; close(): void; ready(): boolean; request(path: string, body: unknown): (Promise<unknown> & { dispatched?: Promise<void> }) | null };
  emptyTerminal(): Terminal;
  copyTerminal(view: Terminal): Terminal;
  applyFrame(view: Terminal, frame: Frame, request?: number): boolean;
  mergeTurns<T>(current: T[], incoming: T[]): { turns: T[]; changed: boolean; pruned?: boolean };
}
class FakeSocket {
  onopen?: () => void; onmessage?: (event: { data: string }) => void; onclose?: () => void; onerror?: () => void;
  respondWrites = false;
  sent: string[] = [];
  send(value: string) {
    this.sent.push(value);
    const packet = JSON.parse(value);
    queueMicrotask(() => {
      if (packet.token) this.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
      else if (packet.type === "ping") this.onmessage?.({ data: JSON.stringify({ type: "pong", id: packet.id }) });
      else if (packet.type === "write" && this.respondWrites) this.onmessage?.({ data: JSON.stringify({ type: "result", id: packet.id, status: 200, body: { status: "keyed" } }) });
    });
  }
  open() { this.onopen?.(); }
  close() { this.onclose?.(); }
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

describe("mobile mouse frame and delivery", () => {
  it("merges exact grids and row proofs, freezes history and fails closed on old servers", () => {
    const c = core(), view = c.emptyTerminal();
    c.applyFrame(view, { ...full("epoch", 1), mouse: { supported: true, encoding: "sgr", revision: 9 },
      grid: { 0: [[0, "中", 2]], 1: [[0, "menu", 1]] }, rowTokens: { 0: "a", 1: "b" } });
    const history = c.copyTerminal(view);
    c.applyFrame(view, { epoch: "epoch", seq: 2, cols: 40, rows: 2, changed: [1], lines: { 1: [[0, "new", -1, -1, 0]] },
      mouse: view.mouse, grid: { 1: [[0, "n", 1]] }, rowTokens: { 1: "c" } });
    expect(view.grid[0]).toEqual([[0, "中", 2]]); expect(view.rowTokens).toEqual({ 0: "a", 1: "c" });
    view.grid[0][0][1] = "changed"; view.mouse!.revision = 10;
    expect(history.grid[0][0][1]).toBe("中"); expect(history.mouse?.revision).toBe(9);
    c.applyFrame(view, { ...full("epoch", 3), mouse: null });
    expect(view.mouse).toBeNull(); expect(view.grid).toEqual({ 0: [], 1: [] });
    expect(view.rowTokens).toEqual({ 0: "", 1: "" });
  });

  it("routes a click as an acknowledged websocket barrier before Enter", async () => {
    const c = core(), socket = new FakeSocket(), order: string[] = [];
    const live = c.createLiveTransport({ createSocket: () => socket, getFrame: () => c.emptyTerminal(), onFrame: () => {} });
    live.open("/api/sessions/t1/terminal", "token"); socket.open(); await tick();
    const queue = c.createWriteQueue();
    const click = queue.run(() => live.request("/api/sessions/t1/mouse", { target: { row: 1 }, operationId: "click-1" })!);
    const enter = queue.run(() => { order.push("enter"); return true; });
    await tick();
    const packet = JSON.parse(socket.sent.find(s => JSON.parse(s).type === "write")!);
    expect(packet.action).toBe("mouse"); expect(order).toEqual([]);
    socket.onmessage?.({ data: JSON.stringify({ type: "result", id: packet.id, status: 200, body: { status: "clicked" } }) });
    await click; await enter; expect(order).toEqual(["enter"]); live.close();
  });

  // 切后台 / 切页 / 换会话是主动关闭：已发出的写入要等回执，不能一律判「结果未知」。
  it("keeps a deliberately closed socket until in-flight writes are acknowledged", async () => {
    const c = core(), socket = new FakeSocket();
    const live = c.createLiveTransport({ createSocket: () => socket, getFrame: () => c.emptyTerminal(), onFrame: () => {} });
    live.open("/api/sessions/t1/terminal", "token"); socket.open(); await tick();
    const write = live.request("/api/sessions/t1/input", { text: "hi", operationId: "op-1" })!;
    await tick();
    const packet = JSON.parse(socket.sent.find(s => JSON.parse(s).type === "write")!);
    live.close();
    expect(live.ready()).toBe(false);
    expect(live.request("/api/sessions/t1/input", { text: "x" })).toBeNull();
    socket.onmessage?.({ data: JSON.stringify({ type: "result", id: packet.id, status: 200, body: { status: "sent" } }) });
    await expect(write).resolves.toEqual({ status: "sent" });
  });

  it("reuses the draining socket when the same session is reopened", async () => {
    const c = core(), socket = new FakeSocket();
    const createSocket = vi.fn(() => socket);
    const live = c.createLiveTransport({ createSocket, getFrame: () => c.emptyTerminal(), onFrame: () => {} });
    live.open("/api/sessions/t1/terminal", "token"); socket.open(); await tick();
    const write = live.request("/api/sessions/t1/key", { key: "enter", operationId: "op-2" })!;
    await tick();
    const packet = JSON.parse(socket.sent.find(s => JSON.parse(s).type === "write")!);
    live.close();
    live.open("/api/sessions/t1/terminal", "token");
    expect(live.ready()).toBe(true); expect(createSocket).toHaveBeenCalledOnce();
    socket.onmessage?.({ data: JSON.stringify({ type: "result", id: packet.id, status: 200, body: { status: "keyed" } }) });
    await expect(write).resolves.toEqual({ status: "keyed" });
    live.close();
  });

  it("does not replay a timed-out click and blocks later Enter until explicitly resumed", async () => {
    vi.useFakeTimers();
    const c = core(), fetchFn = vi.fn<typeof fetch>().mockImplementation(() => new Promise<Response>(() => {}));
    const api = c.createApi({ fetchFn, getToken: () => "token", writeTimeoutMs: 30 }), queue = c.createWriteQueue();
    const clicked = queue.run(() => api.mouse("t1", { row: 1 }, "click-1")).catch(error => error);
    const key = vi.fn(async () => true), enter = queue.run(key).catch(error => error);
    await vi.advanceTimersByTimeAsync(30);
    expect(await clicked).toMatchObject({ code: "execution-unknown" });
    expect(await enter).toMatchObject({ code: "execution-unknown" });
    expect(fetchFn).toHaveBeenCalledOnce(); expect(key).not.toHaveBeenCalled(); expect(queue.blocked()).toBe(true);
  });
});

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

describe("mobile live transport", () => {
  it("falls back to the existing HTTP write when WebSocket is unavailable", async () => {
    const c = core(), terminal = c.emptyTerminal();
    const transport = c.createLiveTransport({ createSocket: () => { throw new Error("WebSocket unavailable"); }, getFrame: () => terminal, onFrame: () => {} });
    transport.open("/api/sessions/t1/terminal", "mb_token");
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response({ status: "keyed" }));
    const api = c.createApi({ fetchFn, getToken: () => "mb_token", transport });
    await expect(api.key("t1", "up", "op-fallback")).resolves.toEqual({ status: "keyed" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe("/api/sessions/t1/key");
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toEqual({ key: "up", operationId: "op-fallback" });
    transport.close();
  });

  it("opens with a one-time hello and sends an ordered write without HTTP", async () => {
    const c = core(), socket = new FakeSocket(), terminal = c.emptyTerminal(); socket.respondWrites = true;
    terminal.seq = 4; terminal.epoch = "epoch-a";
    const transport = c.createLiveTransport({ createSocket: () => socket, getFrame: () => terminal, onFrame: () => {} });
    transport.open("/api/sessions/tab%2Fa/terminal", "mb_token"); socket.open(); await tick();
    expect(transport.ready()).toBe(true);
    expect(JSON.parse(socket.sent[0])).toMatchObject({ token: "mb_token", since: 4, epoch: "epoch-a" });
    const receipt = transport.request("/api/sessions/tab%2Fa/key", { key: "up", operationId: "op-1" });
    expect(receipt).not.toBeNull();
    await expect(receipt!).resolves.toMatchObject({ status: "keyed" });
    expect(socket.sent.some(value => JSON.parse(value).type === "write")).toBe(true);
    transport.close();
  });

  it("marks an in-flight write unknown on disconnect and never retries it", async () => {
    const c = core(), socket = new FakeSocket(), terminal = c.emptyTerminal();
    const transport = c.createLiveTransport({ createSocket: () => socket, getFrame: () => terminal, onFrame: () => {} });
    transport.open("/api/sessions/t1/terminal", "mb_token"); socket.open(); await tick();
    const receipt = transport.request("/api/sessions/t1/key", { key: "up", operationId: "op-2" });
    socket.onclose?.();
    await expect(receipt!).rejects.toMatchObject({ code: "execution-unknown" });
    expect(socket.sent.filter(value => JSON.parse(value).type === "write")).toHaveLength(1);
    transport.close();
  });

  it("does not let a wheel take the only waiting slot from the keyboard", async () => {
    const c = core(), socket = new FakeSocket();
    const transport = c.createLiveTransport({ createSocket: () => socket, getFrame: () => c.emptyTerminal(), onFrame: () => {} });
    transport.open("/api/sessions/t1/terminal", "mb_token"); socket.open(); await tick();
    const writes = () => socket.sent.map(value => JSON.parse(value)).filter(packet => packet.type === "write");
    for (let i = 0; i < 8; i += 1) void transport.request("/api/sessions/t1/key", { key: "up", operationId: `op-${i}` })!.catch(() => {});
    await tick();
    expect(writes()).toHaveLength(8);
    // 8 条都在途：滚轮可丢可合并，只能让位，不能占住唯一的等待位。
    await expect(transport.request("/api/sessions/t1/wheel", { direction: 1, steps: 1 })!).rejects.toMatchObject({ code: "keys-busy" });
    const typed = transport.request("/api/sessions/t1/key", { key: "a", operationId: "op-a" })!;
    let rejected = false;
    typed.catch(() => { rejected = true; });
    await tick();
    // 键盘进的是等待位（等回执），不是被拒。
    expect(rejected).toBe(false);
    socket.onmessage?.({ data: JSON.stringify({ type: "result", id: writes()[0].id, status: 200, body: {} }) });
    await tick();
    expect(writes().some(packet => packet.body.key === "a")).toBe(true);
    transport.close();
  });

  it("holds a queued Enter until the preceding insert has a receipt", async () => {
    const c = core(), socket = new FakeSocket();
    const transport = c.createLiveTransport({ createSocket: () => socket, getFrame: () => c.emptyTerminal(), onFrame: () => {} });
    transport.open("/api/sessions/t1/terminal", "mb_token"); socket.open(); await tick();
    const api = c.createApi({ fetchFn: vi.fn<typeof fetch>(), getToken: () => "mb_token", transport });
    const queue = c.createWriteQueue();
    const writes = () => socket.sent.map(value => JSON.parse(value)).filter(packet => packet.type === "write");
    const insert = queue.run(() => api.input("t1", "x".repeat(5000), "op-ins", "insert"), { pipeline: true }).catch(error => error);
    const enter = queue.run(() => api.key("t1", "enter", "op-enter")).catch(error => error);
    await tick();
    await new Promise(resolve => setTimeout(resolve, 0));
    // 粘贴刚上 socket、还没有回执：Enter 不能跟着发出去。
    expect(writes().map(packet => packet.action)).toEqual(["input"]);
    socket.onmessage?.({ data: JSON.stringify({ type: "result", id: writes()[0].id, status: 413, body: { error: "input-too-long", message: "一次最多 4096 字节" } }) });
    expect(await insert).toMatchObject({ code: "input-too-long" });
    expect(await enter).toMatchObject({ code: "sequence-cancelled" });
    expect(writes().map(packet => packet.action)).toEqual(["input"]);
    transport.close();
  });

  it("still lets arrow keys overtake an unreceipted insert", async () => {
    const c = core(), socket = new FakeSocket();
    const transport = c.createLiveTransport({ createSocket: () => socket, getFrame: () => c.emptyTerminal(), onFrame: () => {} });
    transport.open("/api/sessions/t1/terminal", "mb_token"); socket.open(); await tick();
    const api = c.createApi({ fetchFn: vi.fn<typeof fetch>(), getToken: () => "mb_token", transport });
    const queue = c.createWriteQueue();
    void queue.run(() => api.input("t1", "abc", "op-ins", "insert"), { pipeline: true }).catch(() => {});
    void queue.run(() => api.key("t1", "up", "op-up"), c.isPipelinedKey("up") ? { pipeline: true } : null).catch(() => {});
    await tick();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(socket.sent.map(value => JSON.parse(value)).filter(packet => packet.type === "write")
      .map(packet => packet.action)).toEqual(["input", "key"]);
    transport.close();
  });
});

describe("mobile write ordering policy", () => {
  it("only lets cursor movement overtake an unreceipted write", () => {
    const c = core();
    // 只动光标/翻页/行编辑：可以抢跑，连按才跟手。
    for (const key of ["up", "down", "left", "right", "tab", "shift-tab", "backspace", "delete", "home", "end", "page-up", "page-down"]) {
      expect(c.isPipelinedKey(key), key).toBe(true);
    }
    // 会让远端提交、执行、挂起或中断：必须等前一条的回执。
    for (const key of ["enter", "shift-enter", "alt-enter", "1", "2", "3", "4", "esc", "ctrl-c", "ctrl-d", "ctrl-z", "ctrl-a", "f1", "f12"]) {
      expect(c.isPipelinedKey(key), key).toBe(false);
    }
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
