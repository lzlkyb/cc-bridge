// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { JSDOM, VirtualConsole } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

const DESKTOP = existsSync(new URL("../package.json", import.meta.url)) ? new URL("../", import.meta.url) : new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, DESKTOP), "utf8");
const CORE = read("src-tauri/mobile/web/core.js");
const P1 = read("src-tauri/mobile/web/p1.js");
// Standalone tools receive the same production sheet binder as app.js; do not duplicate its gestures.
const APP = read("src-tauri/mobile/web/app.js");
const SHEET_HELPERS = / {2}function phoneSheet\(\)[\s\S]*?(?=\r?\n\r?\n {2}var p1 =)/.exec(APP)?.[0];
// The binder sizes the sheet from the same production helpers; inject them instead of faking layout rules.
const SHEET_MODE = / {2}function sheetMode\([\s\S]*?\r?\n {2}\}\r?\n/.exec(APP)?.[0];
const APPLY_SHEET_MODE = / {2}function applySheetMode\([\s\S]*?\r?\n {2}\}\r?\n/.exec(APP)?.[0];
if (!SHEET_HELPERS || !SHEET_MODE || !APPLY_SHEET_MODE) throw new Error("Production sheet helpers were not found");
const windows: JSDOM[] = [];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const failure = (code: string, status = 0) => Object.assign(new Error(code), { code, status });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
interface Api {
  connections(): Promise<unknown>;
  sessionAction(body: unknown): Promise<unknown>;
  files(id: string, path: string): Promise<unknown>;
  previewFile(id: string, path: string): Promise<unknown>;
  downloadFile(id: string, path: string): Promise<Blob>;
  uploadFile(id: string, path: string, file: Blob): Promise<unknown>;
  makeDir(id: string, path: string): Promise<unknown>;
  renameEntry(id: string, path: string, name: string): Promise<unknown>;
  deleteEntry(id: string, path: string): Promise<unknown>;
  cancelReads(): void;
}
function api(fetchFn: typeof fetch): Api {
  const root: { CCB?: { createApi(options: unknown): Api } } = {};
  new Function("window", CORE)(root);
  return root.CCB!.createApi({ fetchFn, getToken: () => "private-token" });
}
type Toolkit = { menu(): void; newSession(): void; reset(): void; clear(): void; reading(): boolean };
type Entry = { name: string; isDir: boolean; isSymlink?: boolean; size: number };
function phone(permission = "approve", connected = true, seed: Record<string, string> = {}) {
  const errors: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error: Error) => errors.push(error.message));
  const dom = new JSDOM("<!doctype html><body><main>terminal</main></body>", {
    url: "http://192.168.31.20:7825/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole
  });
  windows.push(dom);
  const win = dom.window as unknown as Window & typeof globalThis & { CCBP1(env: unknown): Toolkit };
  // 偏好是启动时从 localStorage 读的，必须在构造工具之前写进去。
  Object.entries(seed).forEach(([key, value]) => win.localStorage.setItem(key, value));
  const document = win.document;
  const state = { token: "token", offline: false, device: { permission }, sessionId: "t1", sessionEpoch: 1, keys: { open: false }, commandsOpen: false };
  const session = { id: "t1", label: "检查服务日志", cwd: "/srv/app", connected };
  const apiMock = {
    connections: vi.fn(async () => ({ connections: [{ id: "c1", name: "生产", host: "prod.example", group: "线上" }, { id: "c2", name: "开发", host: "dev.example", group: "研发" }] })),
    sessionAction: vi.fn<(body: unknown) => Promise<unknown>>(async () => ({ sessionId: "t1" })),
    files: vi.fn<(id: string, path: string) => Promise<{ path: string; entries: Entry[]; truncated: boolean }>>(async () => ({ path: "/srv/app", entries: [{ name: "logs", isDir: true, size: 0 }, { name: "a' b.txt", isDir: false, size: 5 }], truncated: false })),
    previewFile: vi.fn(async () => ({ text: "<img src=x onerror=alert(1)>", truncated: false })),
    downloadFile: vi.fn(async () => new Blob(["hello"])),
    uploadFile: vi.fn<(id: string, path: string, file: File) => Promise<unknown>>(async () => ({ status: "uploaded" })),
    makeDir: vi.fn<(id: string, path: string) => Promise<unknown>>(async () => ({ status: "created" })),
    renameEntry: vi.fn<(id: string, path: string, name: string) => Promise<unknown>>(async () => ({ status: "renamed", path: "/srv/app/new" })),
    deleteEntry: vi.fn<(id: string, path: string) => Promise<unknown>>(async () => ({ status: "deleted" }))
  };
  function el(tag: string, attributes: Record<string, unknown>, children: HTMLElement[] = []): HTMLElement {
    const node = document.createElement(tag);
    Object.entries(attributes).forEach(([key, value]) => {
      if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      else if (key === "text") node.textContent = String(value);
      else if (key === "class") node.className = String(value);
      else if (key in node) Reflect.set(node, key, value);
      else node.setAttribute(key, String(value));
    });
    node.append(...children); return node;
  }
  let operation = 0;
  const icon = () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("aria-hidden", "true"); return svg;
  };
  const sheet = win.eval(SHEET_MODE + "\n" + APPLY_SHEET_MODE + "\n" + SHEET_HELPERS + "\n({ bindMobileSheet, dismissSheet })");
  const env = { state, el, icon, api: apiMock, operationId: () => "operation-" + ++operation, errorText: (error: Error) => error.message,
    currentSession: () => session, render: vi.fn(), openSession: vi.fn(), closeSession: vi.fn(), disconnected: vi.fn(),
    syncCompose: vi.fn(), measureCompose: vi.fn(), copy: vi.fn(), refreshSessions: vi.fn(async () => {}), fillPath: vi.fn(),
    sheetInteractions: sheet.bindMobileSheet, dismissSheet: sheet.dismissSheet };
  win.eval(P1);
  const tool = win.CCBP1(env);
  const button = (label: string) => {
    const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(node => node.getAttribute("aria-label") === label);
    if (!found) throw new Error("Missing button: " + label);
    return found;
  };
  const click = async (label: string) => { button(label).click(); await flush(); };
  const files = async () => { tool.menu(); await click("查看文件"); };
  const pick = async (file: File) => {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new win.Event("change")); await flush();
  };
  return { win, document, state, session, api: apiMock, env, tool, button, click, files, pick, errors };
}
afterEach(() => { windows.splice(0).forEach(dom => dom.window.close()); vi.restoreAllMocks(); });

describe("P1 API transport", () => {
  it("escapes session and remote paths, keeps bearer out of URLs, uploads raw bytes", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => json({}));
    const client = api(fetchFn);
    const path = "/目录/a &?#.png", id = "id/../other", file = new Blob([new Uint8Array([0, 255, 1])]);
    await client.connections(); await client.files(id, path); await client.previewFile(id, path);
    await client.uploadFile(id, path, file); await client.sessionAction({ action: "create", connectionId: "c1", operationId: "op" });
    const calls = fetchFn.mock.calls;
    expect(calls[1][0]).toBe("/api/sessions/" + encodeURIComponent(id) + "/files?path=" + encodeURIComponent(path));
    expect(calls[2][0]).toContain("/file?preview=1&path=" + encodeURIComponent(path));
    expect(calls[3][1]?.body).toBe(file);
    expect(calls[3][1]?.headers).toMatchObject({ "Content-Type": "application/octet-stream", Authorization: "Bearer private-token" });
    expect(calls[4][1]?.body).toBe(JSON.stringify({ action: "create", connectionId: "c1", operationId: "op" }));
    calls.forEach(([url, options]) => { expect(String(url)).not.toContain("private-token"); expect(options).toMatchObject({ credentials: "omit", cache: "no-store" }); });
  });
  it("sends file writes with escaped paths and the right methods", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => json({}));
    const client = api(fetchFn);
    const path = "/目录/a &?#", id = "id/../other";
    await client.makeDir(id, path); await client.renameEntry(id, path, "b &?#"); await client.deleteEntry(id, path);
    const [mkdir, rename, remove] = fetchFn.mock.calls;
    expect(mkdir[0]).toBe("/api/sessions/" + encodeURIComponent(id) + "/dir?path=" + encodeURIComponent(path));
    expect(mkdir[1]?.method).toBe("POST");
    expect(rename[0]).toBe("/api/sessions/" + encodeURIComponent(id) + "/rename?path=" + encodeURIComponent(path) + "&name=" + encodeURIComponent("b &?#"));
    expect(remove[0]).toBe("/api/sessions/" + encodeURIComponent(id) + "/entry?path=" + encodeURIComponent(path));
    expect(remove[1]?.method).toBe("DELETE");
    fetchFn.mock.calls.forEach(([url]) => expect(String(url)).not.toContain("private-token"));
  });
  it("returns binary downloads and preserves server errors and size limits", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new Uint8Array([0, 255])))
      .mockResolvedValueOnce(json({ error: "file-too-large", message: "超过限制" }, 413))
      .mockResolvedValueOnce(new Response(new Uint8Array(8 * 1024 * 1024 + 1)));
    const client = api(fetchFn);
    expect(new Uint8Array(await (await client.downloadFile("t", "/a")).arrayBuffer())).toEqual(new Uint8Array([0, 255]));
    await expect(client.downloadFile("t", "/b")).rejects.toMatchObject({ code: "file-too-large", status: 413, message: "超过限制" });
    await expect(client.downloadFile("t", "/c")).rejects.toMatchObject({ code: "file-too-large", status: 413 });
  });
  it("cancels an outstanding file read on navigation", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    const client = api(fetchFn), outcome = client.downloadFile("t", "/a").catch(error => error);
    await flush(); client.cancelReads();
    expect(await outcome).toMatchObject({ code: "aborted" });
    expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
  it("preserves the server recovery descriptor on a busy session action error", async () => {
    const recovery = { operationId: "original-op", action: "rename", sessionId: "t1", label: "原名称" };
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(json({ error: "busy", message: "请先核对", recovery }, 409));
    await expect(api(fetchFn).sessionAction({ action: "rename", sessionId: "t1", label: "新名称", operationId: "new-op" }))
      .rejects.toMatchObject({ code: "busy", status: 409, recovery });
  });
});

describe("P1 phone tools", () => {
  it("groups tools with SVG icons and preserves action names and permission gates", async () => {
    const p = phone("read", false); p.tool.menu();
    expect(p.document.querySelector("dialog")?.classList.contains("p1-sheet")).toBe(true);
    expect(Array.from(p.document.querySelectorAll(".ss-gtitle"), node => node.textContent)).toEqual(["当前会话", "会话管理"]);
    expect(p.button("查看文件").querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(p.button("查看文件").disabled).toBe(true);
    expect(p.button("重命名会话").disabled).toBe(true);
    expect(p.button("重新连接会话").disabled).toBe(true);
    expect(p.button("关闭会话").disabled).toBe(true);
    expect(p.errors).toEqual([]);
  });
  it("dismisses only a backdrop tap and restores the opener without executing an action", () => {
    const p = phone(), opener = p.document.createElement("button");
    p.document.body.appendChild(opener); opener.focus(); p.tool.menu();
    const panel = p.document.querySelector("dialog")!;
    panel.getBoundingClientRect = () => ({ left: 10, top: 200, right: 390, bottom: 844 } as DOMRect);
    p.document.querySelector(".p1-body")!.dispatchEvent(new p.win.MouseEvent("click", { bubbles: true, clientX: 40, clientY: 240 }));
    expect(panel.isConnected).toBe(true);
    panel.dispatchEvent(new p.win.MouseEvent("click", { bubbles: true, clientX: 4, clientY: 100 }));
    expect(panel.isConnected).toBe(false); expect(p.document.activeElement).toBe(opener);
    expect(p.api.sessionAction).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("closes only after a downward header drag; canceled, short, body and tablet drags preserve the sheet", () => {
    const p = phone(); Object.defineProperty(p.win, "innerWidth", { configurable: true, value: 390 });
    p.tool.menu();
    const drag = (selector: string, delta: number, end = "pointerup") => {
      const target = p.document.querySelector(selector)!;
      for (const [type, y] of [["pointerdown", 200], ["pointermove", 200 + delta], [end, 200 + delta]] as const) {
        const event = new p.win.MouseEvent(type, { bubbles: true, clientY: y });
        Object.defineProperty(event, "pointerId", { value: 1 }); target.dispatchEvent(event);
      }
    };
    drag(".p1-body", 150); expect(p.document.querySelector("dialog")).not.toBeNull();
    drag(".p1-header", 12); expect(p.document.querySelector("dialog")).not.toBeNull();
    drag(".p1-grab", 150, "pointercancel"); expect(p.document.querySelector("dialog")).not.toBeNull();
    Object.defineProperty(p.win, "innerWidth", { configurable: true, value: 820 });
    drag(".p1-header", 150); expect(p.document.querySelector("dialog")).not.toBeNull();
    Object.defineProperty(p.win, "innerWidth", { configurable: true, value: 390 });
    drag(".p1-header", 150); expect(p.document.querySelector("dialog")).toBeNull();
    expect(p.api.sessionAction).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("disables stale file operations and uploads while changing directories", async () => {
    const p = phone(); await p.files();
    const pending = deferred<{ path: string; entries: Entry[]; truncated: boolean }>();
    p.api.files.mockReturnValueOnce(pending.promise);
    const route = p.document.querySelector<HTMLInputElement>('[aria-label="远端目录"]')!;
    route.value = "/other"; await p.click("前往目录");
    expect(p.button("目录：logs").disabled).toBe(true);
    expect(p.document.querySelector<HTMLInputElement>('.p1-upload')!.disabled).toBe(true);
    await p.pick(new p.win.File(["content"], "test.txt"));
    expect(p.api.uploadFile).not.toHaveBeenCalled();
    pending.resolve({ path: "/other", entries: [], truncated: false }); await flush();
    expect(p.document.querySelector<HTMLInputElement>('.p1-upload')!.disabled).toBe(false);
    expect(p.document.querySelector<HTMLInputElement>('[aria-label="远端目录"]')!.value).toBe("/other");
  });
  it("keeps the path, last successful directory and recovery controls after failed directory navigation", async () => {
    const p = phone(); await p.files();
    p.api.files.mockRejectedValueOnce(failure("directory-not-found", 404));
    const input = p.document.querySelector<HTMLInputElement>('[aria-label="远端目录"]')!;
    input.value = "/missing"; await p.click("前往目录");
    expect(p.document.querySelector<HTMLInputElement>('[aria-label="远端目录"]')!.value).toBe("/missing");
    expect(p.button("上级目录").disabled).toBe(false);
    expect(p.button("目录：logs")).toBeDefined();
    expect(p.document.querySelector<HTMLInputElement>('.p1-upload')!.disabled).toBe(true);
    await p.pick(new p.win.File(["content"], "test.txt")); expect(p.api.uploadFile).not.toHaveBeenCalled();
    const controls = Array.from(p.document.querySelector('.p1-body')!.children);
    expect(controls.indexOf(p.document.querySelector('.p1-status')!)).toBeLessThan(controls.indexOf(p.document.querySelector('.p1-file-list')!));
    await p.click("返回上次目录");
    expect(p.api.files).toHaveBeenLastCalledWith("t1", "/srv/app");
    expect(p.document.querySelector(".p1-status.bad")).toBeNull();
    expect(p.document.querySelector<HTMLInputElement>('.p1-upload')!.disabled).toBe(false);
    expect(p.errors).toEqual([]);
  });
  it("keeps directory navigation editable when even the initial read fails", async () => {
    const p = phone(); p.api.files.mockRejectedValueOnce(failure("directory-not-found", 404));
    await p.files();
    const input = p.document.querySelector<HTMLInputElement>('[aria-label="远端目录"]')!;
    input.value = "/valid"; await p.click("前往目录");
    expect(p.api.files).toHaveBeenLastCalledWith("t1", "/valid");
    expect(p.document.querySelector(".p1-status.bad")).toBeNull();
  });
  it("labels symbolic links and lets the user open a target as a directory without extra remote stats", async () => {
    const p = phone(); p.api.files.mockResolvedValueOnce({ path: "/srv/app", entries: [{ name: "linked-dir", isDir: false, isSymlink: true, size: 8 }], truncated: false });
    await p.files(); await p.click("链接：linked-dir");
    expect(p.document.body.textContent).toContain("符号链接");
    expect(p.api.previewFile).not.toHaveBeenCalled();
    await p.click("按目录打开");
    expect(p.api.files).toHaveBeenLastCalledWith("t1", "/srv/app/linked-dir");
    expect(p.errors).toEqual([]);
  });
  it("copies a file path through the real app clipboard feedback without requiring a span", async () => {
    const errors: string[] = [], virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error: Error) => errors.push(error.message));
    const dom = new JSDOM(read("src-tauri/mobile/web/index.html"), { url: "http://192.168.31.20:7825/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
    windows.push(dom);
    const win = dom.window as unknown as Window & typeof globalThis;
    win.localStorage.setItem("ccBridge.mobileToken", "mb_" + "a".repeat(64));
    win.scrollTo = () => {};
    const writeText = vi.fn(async () => {});
    Object.defineProperty(win.navigator, "clipboard", { value: { writeText } });
    Object.defineProperty(win, "matchMedia", { value: () => ({ matches: true, addEventListener() {} }) });
    win.fetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const path = String(input);
      if (path === "/api/state") return json({ computerName: "dev", device: { id: "d", name: "phone", permission: "approve", tail: "AAAA", expiresAtMs: Date.now() + 10000 }, entry: "lan", lan: null, sessions: [{ id: "t1", label: "服务日志", server: "dev", cwd: "/srv", connected: true, agent: null }] });
      if (path.includes("/files?")) return json({ path: "/srv", entries: [{ name: "log.txt", isDir: false, size: 5 }], truncated: false });
      if (path.includes("/transcript")) return json({ status: "unavailable", reason: "not-found" });
      if (path.includes("/terminal")) return json({ seq: 1, unchanged: true });
      return json({ error: "not-found" }, 404);
    });
    win.eval(CORE); win.eval(P1); win.eval(read("src-tauri/mobile/web/p2.js")); win.eval(read("src-tauri/mobile/web/app.js"));
    const click = async (selector: string) => {
      const node = win.document.querySelector<HTMLButtonElement>(selector);
      expect(node).not.toBeNull(); node!.click(); await flush();
    };
    await flush(); await click("button.session"); await click('[aria-label="更多会话操作"]');
    await click('[aria-label="查看文件"]'); await click('[aria-label="文件：log.txt"]');
    await click('[aria-label="复制文件路径"]');
    expect(writeText).toHaveBeenCalledWith("/srv/log.txt");
    expect(win.document.getElementById("copy-feedback")?.textContent).toBe("已复制"); expect(errors).toEqual([]);
  });
  it("filters saved connections and reuses the operation after an unknown result", async () => {
    const p = phone();
    const pending = deferred<unknown>();
    p.api.sessionAction.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ sessionId: "new-session" });
    p.tool.newSession(); await flush();
    const query = p.document.querySelector<HTMLInputElement>('input[type="search"]')!;
    query.value = "dev.example"; query.dispatchEvent(new p.win.Event("input"));
    expect(p.document.querySelectorAll(".p1-connection-list button")).toHaveLength(1);
    await p.click("新建：开发");
    expect(p.button("新建：开发").disabled).toBe(true); p.button("新建：开发").click();
    expect(p.api.sessionAction).toHaveBeenCalledTimes(1);
    pending.reject(failure("execution-unknown")); await flush();
    await p.click("新建：开发");
    expect(p.api.sessionAction.mock.calls[0][0]).toEqual(p.api.sessionAction.mock.calls[1][0]);
    expect(p.env.openSession).toHaveBeenCalledWith("new-session"); expect(p.errors).toEqual([]);
  });
  it("renames a session, rejects an empty name and sends a single explicit close", async () => {
    const p = phone(); p.tool.menu(); await p.click("重命名会话");
    const input = p.document.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!;
    input.value = "   "; await p.click("保存名称"); expect(p.api.sessionAction).not.toHaveBeenCalled();
    input.value = "  新名称  "; await p.click("保存名称");
    expect(p.api.sessionAction).toHaveBeenLastCalledWith({ action: "rename", sessionId: "t1", label: "新名称", operationId: "operation-1" });
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.env.render).toHaveBeenCalledTimes(1);
    p.tool.menu(); await p.click("关闭会话"); expect(p.api.sessionAction).toHaveBeenCalledTimes(1);
    await p.click("确认关闭会话"); expect(p.env.closeSession).toHaveBeenCalledTimes(1); expect(p.errors).toEqual([]);
  });
  it("reuses the same operation when the desktop reports the operation is still busy", async () => {
    const p = phone();
    p.api.sessionAction.mockRejectedValueOnce(failure("busy", 409)).mockResolvedValueOnce({ sessionId: "new-session" });
    p.tool.newSession(); await flush(); await p.click("新建：开发");
    expect(p.document.body.textContent).toContain("busy"); await p.click("新建：开发");
    expect(p.api.sessionAction.mock.calls[0][0]).toEqual(p.api.sessionAction.mock.calls[1][0]);
    expect(p.env.openSession).toHaveBeenCalledWith("new-session"); expect(p.errors).toEqual([]);
  });
  it("only reconciles an unknown operation on explicit request and uses a new id after recovery", async () => {
    const p = phone();
    p.api.sessionAction.mockRejectedValueOnce(failure("execution-unknown")).mockResolvedValueOnce({ status: "reconciled" }).mockResolvedValueOnce({ sessionId: "new-session" });
    p.tool.newSession(); await flush(); await p.click("新建：开发");
    expect(p.api.sessionAction).toHaveBeenCalledTimes(1);
    expect(p.button("已核对，恢复操作").disabled).toBe(false); await p.click("已核对，恢复操作");
    const original = p.api.sessionAction.mock.calls[0][0] as Record<string, unknown>;
    expect(p.api.sessionAction.mock.calls[1][0]).toEqual({ ...original, reconcile: true });
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.env.refreshSessions).not.toHaveBeenCalled();
    await p.click("新建：开发");
    expect(p.api.sessionAction.mock.calls[2][0]).toEqual({ action: "create", connectionId: "c2", operationId: "operation-2" });
    expect(p.errors).toEqual([]);
  });
  it("keeps the original operation after failed reconciliation", async () => {
    const p = phone();
    p.api.sessionAction.mockRejectedValueOnce(failure("execution-unknown")).mockRejectedValueOnce(failure("busy", 409)).mockResolvedValueOnce({ sessionId: "t1" });
    p.tool.newSession(); await flush(); await p.click("新建：开发"); await p.click("已核对，恢复操作");
    expect(p.button("已核对，恢复操作").disabled).toBe(false); await p.click("新建：开发");
    expect(p.api.sessionAction.mock.calls[2][0]).toEqual(p.api.sessionAction.mock.calls[0][0]); expect(p.errors).toEqual([]);
  });
  it("recovers a pre-refresh create using the server original operation instead of the empty local attempts", async () => {
    const p = phone(), recovery = { action: "create", connectionId: "c2", operationId: "before-refresh" };
    p.api.sessionAction.mockRejectedValueOnce(Object.assign(failure("busy", 409), { recovery }))
      .mockResolvedValueOnce({ status: "reconciled" }).mockResolvedValueOnce({ sessionId: "new-session" });
    p.tool.newSession(); await flush(); await p.click("新建：开发");
    expect(p.api.sessionAction).toHaveBeenCalledTimes(1); await p.click("已核对，恢复操作");
    expect(p.api.sessionAction.mock.calls[1][0]).toEqual({ ...recovery, reconcile: true });
    expect(p.env.openSession).not.toHaveBeenCalled(); await p.click("新建：开发");
    expect(p.api.sessionAction.mock.calls[2][0]).toEqual({ action: "create", connectionId: "c2", operationId: "operation-2" });
    expect(p.errors).toEqual([]);
  });
  it("reconciles the old rename label and operation returned by the server before submitting the new label", async () => {
    const p = phone(), recovery = { action: "rename", sessionId: "t1", label: "旧请求名称", operationId: "before-refresh" };
    p.api.sessionAction.mockRejectedValueOnce(Object.assign(failure("busy", 409), { recovery }))
      .mockResolvedValueOnce({ status: "reconciled" }).mockResolvedValueOnce({ sessionId: "t1" });
    p.tool.menu(); await p.click("重命名会话");
    p.document.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!.value = "本次新名称";
    await p.click("保存名称"); await p.click("已核对，恢复操作");
    expect(p.api.sessionAction.mock.calls[1][0]).toEqual({ ...recovery, reconcile: true });
    expect(p.env.openSession).not.toHaveBeenCalled(); await p.click("保存名称");
    expect(p.api.sessionAction.mock.calls[2][0]).toEqual({ action: "rename", sessionId: "t1", label: "本次新名称", operationId: "operation-2" });
    expect(p.errors).toEqual([]);
  });
  it("blocks reconciliation if permission becomes read-only after an unknown result", async () => {
    const p = phone(); p.api.sessionAction.mockRejectedValueOnce(failure("execution-unknown"));
    p.tool.newSession(); await flush(); await p.click("新建：开发");
    p.state.device.permission = "read"; await p.click("已核对，恢复操作");
    expect(p.api.sessionAction).toHaveBeenCalledTimes(1); expect(p.errors).toEqual([]);
  });
  it("reconnects a disconnected session without creating another session", async () => {
    const p = phone("approve", false); p.tool.menu();
    expect(p.button("查看文件").disabled).toBe(true); await p.click("重新连接会话");
    expect(p.api.sessionAction).toHaveBeenCalledWith({ action: "reconnect", sessionId: "t1", operationId: "operation-1" });
    expect(p.api.connections).not.toHaveBeenCalled();
  });
  it("returns to the session list when a newly created terminal has not published its state yet", async () => {
    const p = phone();
    p.api.sessionAction.mockResolvedValue({ sessionId: "pending-session", stateReady: false });
    p.tool.newSession(); await flush(); await p.click("新建：开发");
    expect(p.env.refreshSessions).toHaveBeenCalledTimes(1); expect(p.env.closeSession).toHaveBeenCalledTimes(1);
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("does not steal navigation when a session action completes after the user leaves", async () => {
    const p = phone(), pending = deferred<unknown>();
    p.api.sessionAction.mockReturnValue(pending.promise);
    p.tool.menu(); await p.click("重命名会话"); await p.click("保存名称");
    p.state.sessionId = "t2"; p.state.sessionEpoch++; p.tool.reset();
    pending.resolve({ sessionId: "t1" }); await flush();
    expect(p.env.refreshSessions).toHaveBeenCalledTimes(1);
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.env.closeSession).not.toHaveBeenCalled();
    expect(p.document.querySelector("dialog")).toBeNull(); expect(p.errors).toEqual([]);
  });
  it("rechecks live write permission when an already open connection picker is clicked", async () => {
    const p = phone(); p.tool.newSession(); await flush();
    p.state.device.permission = "read"; await p.click("新建：开发");
    expect(p.api.sessionAction).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("does not navigate back if the user leaves while the success refresh is pending", async () => {
    const p = phone(), refreshing = deferred<void>();
    p.env.refreshSessions.mockReturnValue(refreshing.promise);
    p.tool.menu(); await p.click("重命名会话"); await p.click("保存名称");
    expect(p.env.refreshSessions).toHaveBeenCalledTimes(1);
    p.state.sessionId = "t2"; p.state.sessionEpoch++; p.tool.reset();
    refreshing.resolve(); await flush();
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.env.closeSession).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("keeps read-only browsing available and blocks every write entry", async () => {
    const p = phone("read"); p.tool.menu();
    expect(p.button("重命名会话").disabled).toBe(true); expect(p.button("关闭会话").disabled).toBe(true);
    await p.click("查看文件"); expect(p.document.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(true);
    await p.click("文件：a' b.txt"); expect(p.button("填入输入框").disabled).toBe(true);
    expect(p.button("下载文件").disabled).toBe(false); await p.click("复制文件路径");
    expect(p.env.copy).toHaveBeenCalledWith("/srv/app/a' b.txt", expect.anything());
    p.tool.newSession(); await flush(); expect(p.button("新建：开发").disabled).toBe(true); expect(p.api.sessionAction).not.toHaveBeenCalled();
  });
  it("navigates directories and previews untrusted text without interpreting HTML", async () => {
    const p = phone(); await p.files(); await p.click("目录：logs");
    expect(p.api.files).toHaveBeenLastCalledWith("t1", "/srv/app/logs");
    await p.click("文件：a' b.txt"); await p.click("预览文本");
    expect(p.document.querySelector(".p1-preview")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(p.document.querySelector("img")).toBeNull(); await p.click("填入输入框");
    expect(p.env.fillPath).toHaveBeenCalledWith("/srv/app/a' b.txt"); expect(p.document.querySelector("dialog")).toBeNull(); expect(p.errors).toEqual([]);
  });
  it("keeps file actions open with feedback when the input is not ready", async () => {
    const p = phone(); p.env.fillPath.mockReturnValue(false);
    await p.files(); await p.click("文件：a' b.txt"); await p.click("填入输入框");
    expect(p.document.querySelector("dialog")).not.toBeNull();
    expect(p.document.body.textContent).toContain("输入尚未就绪"); expect(p.errors).toEqual([]);
  });
  it("ignores a late directory response after closing the panel or changing session epoch", async () => {
    const p = phone(), pending = deferred<{ path: string; entries: Entry[]; truncated: boolean }>();
    p.api.files.mockReturnValue(pending.promise); await p.files();
    p.state.sessionEpoch++; p.tool.reset(); pending.resolve({ path: "/late", entries: [], truncated: false }); await flush();
    expect(p.document.querySelector("dialog")).toBeNull(); expect(p.document.body.textContent).not.toContain("/late");
  });
  it("bounds uploads locally, sends the actual file and keeps an overwrite error recoverable", async () => {
    const p = phone(); await p.files();
    await p.pick(new p.win.File([], "empty.txt"));
    await p.pick(new p.win.File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.png"));
    expect(p.api.uploadFile).not.toHaveBeenCalled();
    p.api.uploadFile.mockRejectedValueOnce(failure("file-exists", 409));
    const file = new p.win.File(["hello"], "a.png", { type: "image/png" }); await p.pick(file);
    expect(p.api.uploadFile).toHaveBeenCalledWith("t1", "/srv/app/a.png", file);
    expect(p.document.body.textContent).toContain("file-exists"); expect(p.document.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(false);
    await p.pick(file); expect(p.api.uploadFile).toHaveBeenCalledTimes(2); expect(p.api.files).toHaveBeenCalledTimes(2); expect(p.errors).toEqual([]);
  });
  it("offers to fill the path of a just-uploaded file into the input", async () => {
    const p = phone(); p.api.uploadFile.mockResolvedValueOnce({ status: "uploaded", path: "/srv/app/shot.png" });
    await p.files(); await p.pick(new p.win.File(["png"], "shot.png", { type: "image/png" }));
    expect(p.document.body.textContent).toContain("已上传“shot.png”");
    await p.click("填入输入框：shot.png");
    expect(p.env.fillPath).toHaveBeenCalledWith("/srv/app/shot.png"); expect(p.document.querySelector("dialog")).toBeNull(); expect(p.errors).toEqual([]);
  });
  it("deletes a file only after a second explicit tap and can cancel", async () => {
    const p = phone(); await p.files(); await p.click("文件：a' b.txt");
    await p.click("删除文件"); expect(p.api.deleteEntry).not.toHaveBeenCalled();
    expect(p.document.body.textContent).toContain("删除后不能恢复");
    await p.click("取消删除"); expect(p.button("确认删除“a' b.txt”").closest("[hidden]")).not.toBeNull();
    await p.click("删除文件"); await p.click("确认删除“a' b.txt”");
    expect(p.api.deleteEntry).toHaveBeenCalledTimes(1); expect(p.api.deleteEntry).toHaveBeenCalledWith("t1", "/srv/app/a' b.txt");
    expect(p.api.files).toHaveBeenCalledTimes(2); expect(p.errors).toEqual([]);
  });
  it("renames within the same directory and rejects names with a slash before calling the desktop", async () => {
    const p = phone(); await p.files(); await p.click("文件：a' b.txt");
    const input = p.document.querySelector<HTMLInputElement>('input[aria-label="新名字"]')!;
    expect(input.value).toBe("a' b.txt");
    input.value = "../x"; await p.click("确认改名"); expect(p.api.renameEntry).not.toHaveBeenCalled();
    expect(p.document.body.textContent).toContain("不能含 /");
    input.value = "b.txt"; await p.click("确认改名");
    expect(p.api.renameEntry).toHaveBeenCalledWith("t1", "/srv/app/a' b.txt", "b.txt"); expect(p.errors).toEqual([]);
  });
  it("creates a folder, renames or deletes the current directory, and keeps a non-empty directory error visible", async () => {
    const p = phone(); await p.files();
    p.document.querySelector<HTMLInputElement>('input[aria-label="新文件夹名字"]')!.value = "build";
    await p.click("新建文件夹");
    expect(p.api.makeDir).toHaveBeenCalledWith("t1", "/srv/app/build"); expect(p.api.files).toHaveBeenLastCalledWith("t1", "/srv/app");
    p.api.deleteEntry.mockRejectedValueOnce(failure("只能删除空目录", 409));
    await p.click("删除此目录"); await p.click("确认删除“app”");
    expect(p.api.deleteEntry).toHaveBeenCalledWith("t1", "/srv/app"); expect(p.document.body.textContent).toContain("只能删除空目录");
    await p.click("确认删除“app”"); expect(p.api.files).toHaveBeenLastCalledWith("t1", "/srv");
    expect(p.errors).toEqual([]);
  });
  it("keeps folder, rename and delete controls disabled for a read-only device", async () => {
    const p = phone("read"); await p.files();
    expect(p.button("新建文件夹").disabled).toBe(true); expect(p.button("删除此目录").disabled).toBe(true); expect(p.button("确认改名").disabled).toBe(true);
    await p.click("文件：a' b.txt"); expect(p.button("删除文件").disabled).toBe(true);
    expect(p.api.makeDir).not.toHaveBeenCalled(); expect(p.api.deleteEntry).not.toHaveBeenCalled();
  });
  it("changes only local font size, bounds and persists it, and exits reading with Escape", async () => {
    const p = phone(); p.tool.menu(); await p.click("全屏阅读");
    expect(p.tool.reading()).toBe(true); expect(p.document.body.classList.contains("mobile-reading")).toBe(true);
    expect(p.env.syncCompose).toHaveBeenCalled(); await p.click("阅读显示");
    for (let i = 0; i < 20; i++) await p.click("增大字号");
    expect(p.win.localStorage.getItem("ccBridge.mobileFontSize")).toBe("30"); expect(p.button("增大字号").disabled).toBe(true);
    expect(p.document.documentElement.style.getPropertyValue("--mobile-terminal-font")).toBe("30px");
    for (let i = 0; i < 20; i++) await p.click("减小字号");
    expect(p.button("减小字号").disabled).toBe(true); await p.click("恢复默认字号");
    expect(p.win.localStorage.getItem("ccBridge.mobileFontSize")).toBe("12"); await p.click("关闭工具面板");
    p.document.dispatchEvent(new p.win.KeyboardEvent("keydown", { key: "Escape" }));
    expect(p.tool.reading()).toBe(false); expect(p.api.sessionAction).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("keeps long-line wrapping off by default and remembers turning it on", async () => {
    const p = phone();
    expect(p.document.body.classList.contains("mobile-wrap")).toBe(false);
    p.tool.menu(); await p.click("阅读显示");
    const wrap = p.button("长行折行");
    expect(wrap.getAttribute("aria-pressed")).toBe("false"); expect(wrap.textContent).toBe("长行折行：关");
    expect(p.button("适合宽度").disabled).toBe(false);
    await p.click("长行折行");
    expect(p.document.body.classList.contains("mobile-wrap")).toBe(true);
    expect(wrap.getAttribute("aria-pressed")).toBe("true"); expect(wrap.textContent).toBe("长行折行：开");
    expect(p.win.localStorage.getItem("ccBridge.mobileWrap")).toBe("on");
    expect(p.button("适合宽度").disabled).toBe(true);
    await p.click("长行折行");
    expect(p.win.localStorage.getItem("ccBridge.mobileWrap")).toBe("off");
    expect(p.errors).toEqual([]);
  });
  it("restores a remembered on choice and disables fit-to-width", async () => {
    const p = phone("approve", true, { "ccBridge.mobileWrap": "on" });
    expect(p.document.body.classList.contains("mobile-wrap")).toBe(true);
    p.tool.menu(); await p.click("阅读显示");
    expect(p.button("长行折行").getAttribute("aria-pressed")).toBe("true");
    expect(p.button("长行折行").textContent).toBe("长行折行：开");
    expect(p.button("适合宽度").disabled).toBe(true);
  });
  it("holding a stepper key repeats, and the synthetic click after release adds nothing", async () => {
    const p = phone();
    p.tool.menu(); await p.click("阅读显示");
    const more = p.button("增大字号");
    const size = () => Number(p.document.querySelector(".ss-stepper output")!.textContent!.replace(" px", ""));
    expect(size()).toBe(12);
    // jsdom 没有 PointerEvent 构造器：派发同名的 Event 即可，代码只读 pointerType，
    // 缺失时按「非鼠标」处理（正是触摸/触控笔的路径）。
    more.dispatchEvent(new p.win.Event("pointerdown"));
    await new Promise(done => setTimeout(done, 700));
    const held = size();
    expect(held).toBeGreaterThan(13); // 真的连发了；只走一步说明定时器没接上
    more.dispatchEvent(new p.win.Event("pointerup"));
    // 抬手后浏览器还会补一个 click：必须被吞掉，否则一次长按最后多跳一格。
    more.click();
    expect(size()).toBe(held);
    expect(p.errors).toEqual([]);
  });
  it("spells out why fit-to-width is off, and keeps its accessible name on the visible text", async () => {
    const p = phone();
    p.tool.menu(); await p.click("阅读显示");
    const hint = () => p.document.querySelector(".sheet-settings .ss-row[aria-label='适合宽度'] .ss-hint")!.textContent;
    const sheet = () => p.document.querySelector(".sheet-settings")!;
    expect(hint()).toBe("");
    expect(sheet().getAttribute("data-wrap")).toBe("off");
    // 可用时 aria-label 跟可见文字一致，否则读屏念的与屏幕上看到的不是一件事。
    await p.click("适合宽度");
    expect(p.button("恢复可读字号").textContent).toContain("恢复可读字号");
    await p.click("恢复可读字号");
    await p.click("长行折行");
    expect(hint()).toBe("折行时不需要");
    expect(sheet().getAttribute("data-wrap")).toBe("on");
    expect(p.button("适合宽度").classList.contains("ss-off")).toBe(true);
    await p.click("长行折行");
    expect(hint()).toBe("");
    expect(sheet().getAttribute("data-wrap")).toBe("off");
    expect(p.errors).toEqual([]);
  });
  it("draws the settings close entry as a × disc but keeps the original accessible name", async () => {
    const p = phone();
    p.tool.menu(); await p.click("阅读显示");
    const close = p.document.querySelector(".p1-close")!;
    expect(close.tagName).toBe("BUTTON");
    // 三处用例（mobileP1 / mobileWeb / check-mobile-sheets）都按 aria-label 找它，不能改。
    expect(close.getAttribute("aria-label")).toBe("关闭工具面板");
    expect(close.textContent).toBe("×");
    await p.click("关闭工具面板");
    expect(p.document.querySelector(".p1-dialog")).toBeNull();
    expect(p.errors).toEqual([]);
  });
});


it('entering fullscreen from commands renders the terminal after closing the command panel', async () => {
  const p=phone();p.state.commandsOpen=true;p.tool.menu();await p.click('全屏阅读');
  expect(p.state.commandsOpen).toBe(false);expect(p.env.render).toHaveBeenCalledOnce();
  expect(p.tool.reading()).toBe(true);expect(p.errors).toEqual([]);
});
