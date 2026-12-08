// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { JSDOM, VirtualConsole } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

const DESKTOP = existsSync(new URL("../package.json", import.meta.url)) ? new URL("../", import.meta.url) : new URL("../../", import.meta.url);
const windows: JSDOM[] = [];
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
type Kind = "approval" | "completed" | "disconnected";
interface ActivityEvent { id: number; sessionId: string; kind: Kind; label: string; at: number }
interface Activity { epoch: string; cursor: number; events: ActivityEvent[]; truncated: boolean }
interface ActivityTools {
  cursor(): { epoch: string; cursor: number } | null;
  receive(activity: Activity): void;
  trigger(): HTMLButtonElement;
  open(): void;
  close(): void;
  clear(): void;
}
const event = (id: number, kind: Kind = "completed", label = "任务结果 " + id): ActivityEvent => ({ id, sessionId: "t1", kind, label, at: Date.now() });
const activity = (cursor: number, events: ActivityEvent[] = [], epoch = "epoch-a"): Activity => ({ epoch, cursor, events, truncated: false });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function phone(options: { secure?: boolean; notifications?: boolean; worker?: boolean; permission?: NotificationPermission; deviceId?: string; journal?: string } = {}) {
  const errors: string[] = [], virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error: Error) => errors.push(error.message));
  const dom = new JSDOM("<!doctype html><body><main></main></body>", { url: "https://bridge.example/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
  windows.push(dom);
  const win = dom.window as unknown as Window & typeof globalThis & { CCBP2(env: unknown): ActivityTools };
  if (options.journal) win.localStorage.setItem("ccBridge.mobileActivity", options.journal);
  const document = win.document;
  const state = { token: "private-token", device: options.deviceId ? { id: options.deviceId } : null, offline: false, sessions: [{ id: "t1", connected: true, label: "secret-label", agent: { state: "blocked", kind: "permission", approvalId: "a1" } }] };
  const requestPermission = vi.fn<() => Promise<NotificationPermission>>(async () => "granted");
  const notification = { permission: options.permission ?? "default", requestPermission };
  Object.defineProperty(win, "isSecureContext", { configurable: true, value: options.secure !== false });
  Object.defineProperty(win, "Notification", { configurable: true, value: options.notifications === false ? undefined : notification });
  const showNotification = vi.fn(async (_title: string, _options?: NotificationOptions) => {});
  const registration = { showNotification, active: { scriptURL: "https://bridge.example/sw.js" }, scope: "https://bridge.example/" };
  const worker = new win.EventTarget() as EventTarget & { ready: Promise<unknown>; register: ReturnType<typeof vi.fn>; getRegistration: ReturnType<typeof vi.fn>; controller: { scriptURL: string } };
  worker.ready = Promise.resolve(registration); worker.register = vi.fn(async () => registration); worker.getRegistration = vi.fn(async () => registration); worker.controller = { scriptURL: "https://bridge.example/sw.js" };
  Object.defineProperty(win.navigator, "serviceWorker", { configurable: true, value: options.worker === false ? undefined : worker });
  function el(tag: string, attributes: Record<string, unknown> = {}, children: Array<Node | string | null> = []) {
    const node = document.createElement(tag);
    Object.entries(attributes).forEach(([key, value]) => {
      if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
      else if (key === "text") node.textContent = String(value);
      else if (key === "class") node.className = String(value);
      else if (key in node) Reflect.set(node, key, value);
      else if (value !== undefined && value !== null) node.setAttribute(key, String(value));
    });
    node.append(...children.filter((child): child is Node | string => child !== null)); return node;
  }
  const env = { state, el, icon: () => el("span"), openSession: vi.fn(), openApproval: vi.fn(), refreshSessions: vi.fn(async () => {}), disconnected: vi.fn() };
  win.eval(readFileSync(new URL("src-tauri/mobile/web/p2.js", DESKTOP), "utf8"));
  const tool = win.CCBP2(env); document.querySelector("main")!.append(tool.trigger());
  const button = (label: string) => {
    const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(node => node.getAttribute("aria-label") === label || node.textContent === label);
    if (!found) throw new Error("Missing button: " + label); return found;
  };
  const click = async (label: string) => { button(label).click(); await flush(); };
  const row = (label: string) => {
    const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(node => node.textContent?.includes(label));
    if (!found) throw new Error("Missing activity: " + label); return found;
  };
  const receive = async (value: Activity) => { tool.receive(value); await flush(); };
  const unread = (count: number) => expect(tool.trigger().getAttribute("aria-label")).toBe("任务提醒，" + count + "条未读");
  const message = async (sessionId: string, origin = "https://bridge.example") => {
    const message = new win.MessageEvent("message", { origin, data: { type: "ccb:activity", sessionId } });
    Object.defineProperty(message, "source", { value: { scriptURL: origin + "/mobile-notifications-sw.js" } });
    worker.dispatchEvent(message); await flush();
  };
  return { win, document, state, env, tool, receive, unread, button, row, click, requestPermission, notification, worker, showNotification, errors, message };
}
afterEach(() => { windows.splice(0).forEach(dom => dom.window.close()); vi.restoreAllMocks(); });

describe("P2 activity lifetime", () => {
  it("restores unread reminders and their cursor after reload for the same device", async () => {
    const first = phone({ deviceId: "device-a" });
    await first.receive(activity(0)); await first.receive(activity(1, [event(1)])); first.unread(1);
    const journal = first.win.localStorage.getItem("ccBridge.mobileActivity");
    expect(journal).not.toBeNull();
    const reloaded = phone({ deviceId: "device-a", journal: journal! });
    await reloaded.receive(activity(1)); reloaded.unread(1);
    await reloaded.receive(activity(2, [event(2)])); reloaded.unread(2);
    const otherDevice = phone({ deviceId: "device-b", journal: journal! });
    await otherDevice.receive(activity(1)); otherDevice.unread(0);
    reloaded.tool.clear();
    expect(reloaded.win.localStorage.getItem("ccBridge.mobileActivity")).toBeNull();
  });
  it("keeps the latest activity epoch when an older real-app state response arrives late", async () => {
    const errors: string[] = [], virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error: Error) => errors.push(error.message));
    const dom = new JSDOM(readFileSync(new URL("src-tauri/mobile/web/index.html", DESKTOP), "utf8"), { url: "https://bridge.example/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
    windows.push(dom);
    const win = dom.window as unknown as Window & typeof globalThis;
    win.localStorage.setItem("ccBridge.mobileToken", "mb_" + "a".repeat(64)); win.scrollTo = () => {};
    Object.defineProperty(win, "matchMedia", { value: () => ({ matches: true, addEventListener() {} }) });
    const stateRequests: string[] = [], oldResponse = deferred<Response>();
    const data = (epoch: string, cursor: number, events: ActivityEvent[] = []) => ({ computerName: "dev", device: { id: "d", name: "phone", permission: "approve", tail: "AAAA", expiresAtMs: Date.now() + 10000 }, entry: "lan", lan: null, sessions: [{ id: "t1", label: "会话", server: "dev", cwd: "/srv", connected: true, agent: { state: "blocked", kind: "permission", msg: "真实审批" } }], activity: { epoch, cursor, events, truncated: false } });
    const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    win.fetch = vi.fn<typeof fetch>().mockImplementation(async input => {
      const path = String(input);
      if (path.startsWith("/api/state")) {
        stateRequests.push(path);
        if (stateRequests.length === 1) return response(data("epoch-a", 0));
        if (stateRequests.length === 2) return response(data("epoch-a", 1, [event(1, "approval", "刷新审批")]));
        if (stateRequests.length === 3) return oldResponse.promise;
        return response(data("epoch-b", 7));
      }
      return response({ seq: 1, unchanged: true });
    });
    for (const name of ["core.js", "p1.js", "p2.js", "app.js"]) win.eval(readFileSync(new URL("src-tauri/mobile/web/" + name, DESKTOP), "utf8"));
    await flush();
    expect(stateRequests).toHaveLength(2); win.document.dispatchEvent(new win.Event("visibilitychange")); await flush();
    expect(stateRequests).toHaveLength(3); win.document.querySelector<HTMLButtonElement>(".p2-trigger")!.click();
    win.document.querySelector<HTMLButtonElement>(".p2-event")!.click(); await flush();
    expect(stateRequests).toHaveLength(4);
    oldResponse.resolve(response(data("epoch-a", 2, [event(2, "completed", "迟到旧事件")]))); await flush();
    win.document.dispatchEvent(new win.Event("visibilitychange")); await flush();
    expect(new URL(stateRequests[4], "https://bridge.example").searchParams.get("activityEpoch")).toBe("epoch-b");
    expect(win.document.body.textContent).not.toContain("迟到旧事件"); expect(errors).toEqual([]);
  });
  it("establishes a baseline without replaying previous activity or asking notification permission", async () => {
    const p = phone(); expect(p.tool.cursor()).toBeNull();
    await p.receive(activity(10, [event(9), event(10, "approval")]));
    expect(p.tool.cursor()).toEqual({ epoch: "epoch-a", cursor: 10 }); p.unread(0);
    expect(p.requestPermission).not.toHaveBeenCalled(); expect(p.worker.register).not.toHaveBeenCalled(); expect(p.showNotification).not.toHaveBeenCalled();
    p.tool.open(); expect(p.document.querySelector("dialog")?.textContent).toContain("任务提醒");
    expect(p.document.body.textContent).not.toContain("任务结果 9"); expect(p.errors).toEqual([]);
  });
  it("deduplicates repeated events and ignores older same-epoch cursors", async () => {
    const p = phone(); await p.receive(activity(10)); await p.receive(activity(12, [event(11), event(12)]));
    await p.receive(activity(12, [event(11), event(12)])); await p.receive(activity(11, [event(13)])); p.unread(2);
    expect(p.tool.cursor()).toEqual({ epoch: "epoch-a", cursor: 12 }); p.tool.open();
    expect(p.document.body.textContent).not.toContain("任务结果 13");
    await p.click("全部标为已读"); p.unread(0); expect(p.errors).toEqual([]);
  });
  it("retains only the latest fifty activity items", async () => {
    const p = phone(); await p.receive(activity(0));
    await p.receive(activity(60, Array.from({ length: 60 }, (_, index) => event(index + 1, "completed", "编号[" + (index + 1) + "]"))));
    p.unread(50); p.tool.open();
    expect(p.document.body.textContent).not.toContain("编号[10]"); expect(p.document.body.textContent).toContain("编号[11]"); expect(p.document.body.textContent).toContain("编号[60]");
  });
  it("rejects malformed event fields, deduplicates within one batch and renders labels as text", async () => {
    const p = phone(); await p.receive(activity(0));
    const valid = event(1, "completed", "<img src=x onerror=alert(1)>");
    await p.receive(activity(5, [valid, valid, { ...event(2), at: Infinity }, { ...event(3), sessionId: 5 } as unknown as ActivityEvent, { ...event(4), kind: "unexpected" as Kind }]));
    p.unread(1); p.tool.open(); expect(p.document.querySelector("img")).toBeNull(); expect(p.document.body.textContent).toContain(valid.label); expect(p.errors).toEqual([]);
  });
  it("shows a gap explanation when the event journal is truncated", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive({ ...activity(100, [event(100)]), truncated: true });
    p.tool.open(); expect(p.document.body.textContent).toMatch(/最近的提醒|离开时间较长/);
  });
  it("uses an epoch change as a new baseline and clears previous activity", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "completed", "旧事件")]));
    await p.receive(activity(5, [event(5, "approval", "新基线")], "epoch-b"));
    p.unread(0); expect(p.tool.cursor()).toEqual({ epoch: "epoch-b", cursor: 5 }); p.tool.open();
    expect(p.document.body.textContent).not.toContain("旧事件"); expect(p.document.body.textContent).not.toContain("新基线");
  });
  it("clears old activity when the pairing token changes", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "completed", "旧设备事件")]));
    p.state.token = "new-token"; await p.receive(activity(2, [event(2, "completed", "新设备基线")])); p.unread(0); p.tool.open();
    expect(p.document.body.textContent).not.toContain("旧设备事件"); expect(p.document.body.textContent).not.toContain("新设备基线"); expect(p.showNotification).not.toHaveBeenCalled();
  });
  it("clear removes dialogs, current toast, data and cursor", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "待清理提醒")]));
    p.tool.open(); p.tool.clear();
    expect(p.document.querySelector("dialog")).toBeNull(); expect(p.document.body.textContent).not.toContain("待清理提醒"); expect(p.tool.cursor()).toBeNull(); p.unread(0);
  });
});

describe("P2 activity navigation", () => {
  it("refreshes before opening an approval and checks the latest permission state", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "审批测试")]));
    p.tool.open(); p.row("审批测试").click(); await flush();
    expect(p.env.refreshSessions).toHaveBeenCalledTimes(1); expect(p.env.openApproval).toHaveBeenCalledWith("t1");
    expect(p.env.openSession).not.toHaveBeenCalled();
  });
  it("opens the current session if an approval was resolved during refresh", async () => {
    const p = phone(); p.env.refreshSessions.mockImplementation(async () => { p.state.sessions[0].agent.state = "working"; p.state.sessions[0].agent.kind = ""; });
    await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "已处理审批")])); p.tool.open(); p.row("已处理审批").click(); await flush();
    expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.env.openSession).toHaveBeenCalledWith("t1");
  });
  it("waits for overlay dismissal before navigating and rechecks the target", async () => {
    const p = phone(); let enter!: () => void;
    Object.assign(p.env, { dismissOverlay: vi.fn((_all: boolean, after: () => void) => { enter = after; }) });
    await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "延后导航")]));
    p.tool.open(); p.row("延后导航").click(); await flush();
    expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")).toBeNull();
    p.state.sessions[0].agent.state = "working"; enter();
    expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.env.openSession).toHaveBeenCalledWith("t1");
    p.env.openSession.mockClear(); p.state.token = ""; enter();
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("does not navigate offline or to a deleted session", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "completed", "会话入口")]));
    p.tool.open(); p.state.offline = true; p.row("会话入口").click(); await flush();
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")?.textContent).toMatch(/离线|连接/);
    p.state.offline = false; p.state.sessions = []; p.row("会话入口").click(); await flush();
    expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")?.textContent).toMatch(/已关闭|不存在|删除|找不到/);
  });
  it("does not navigate after clear while the session refresh is pending", async () => {
    const p = phone(), pending = deferred<void>(); p.env.refreshSessions.mockReturnValue(pending.promise);
    await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "迟到审批")])); p.tool.open(); p.row("迟到审批").click(); await flush();
    p.tool.clear(); pending.resolve(); await flush(); expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.env.openSession).not.toHaveBeenCalled();
  });
  it("does not navigate after the user closes reminders during session refresh", async () => {
    const p = phone(), pending = deferred<void>(); p.env.refreshSessions.mockReturnValue(pending.promise);
    await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "等待刷新审批")])); p.tool.open(); p.row("等待刷新审批").click(); await flush();
    p.tool.close(); pending.resolve(); await flush();
    expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")).toBeNull();
  });
  it("only navigates to the last clicked reminder when refresh responses return out of order", async () => {
    const p = phone(), first = deferred<void>(), second = deferred<void>();
    p.state.sessions.push({ ...p.state.sessions[0], id: "t2" });
    p.env.refreshSessions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await p.receive(activity(0)); await p.receive(activity(2, [event(1, "completed", "第一条任务"), { ...event(2, "completed", "第二条任务"), sessionId: "t2" }]));
    p.tool.open(); p.row("第一条任务").click(); await flush(); p.row("第二条任务").click(); await flush();
    second.resolve(); await flush(); first.resolve(); await flush();
    expect(p.env.openSession).toHaveBeenCalledTimes(1); expect(p.env.openSession).toHaveBeenCalledWith("t2"); expect(p.env.openApproval).not.toHaveBeenCalled();
  });
  it("does not navigate if the connection goes offline while refreshing the reminder", async () => {
    const p = phone(), pending = deferred<void>(); p.env.refreshSessions.mockReturnValue(pending.promise);
    await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "刷新中断线")])); p.tool.open(); p.row("刷新中断线").click(); await flush();
    p.state.offline = true; pending.resolve(); await flush();
    expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")).not.toBeNull();
  });
  it("clears activity and reports pairing loss if refreshing a reminder returns unauthorized", async () => {
    const p = phone(); p.env.refreshSessions.mockRejectedValue(Object.assign(new Error("unauthorized"), { status: 401 }));
    await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval", "已撤销设备")]));
    p.tool.open(); p.row("已撤销设备").click(); await flush();
    expect(p.env.disconnected).toHaveBeenCalledTimes(1); expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.tool.cursor()).toBeNull(); expect(p.document.querySelector("dialog")).toBeNull(); expect(p.errors).toEqual([]);
  });
  it("accepts only same-origin service-worker messages for currently existing sessions", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval")]));
    await p.message("t1", "https://attacker.example"); expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.env.openApproval).not.toHaveBeenCalled();
    await p.message("missing"); expect(p.env.openSession).not.toHaveBeenCalled(); expect(p.env.openApproval).not.toHaveBeenCalled();
    await p.message("t1"); expect(p.env.openApproval.mock.calls.length + p.env.openSession.mock.calls.length).toBe(1);
  });
  it("ignores messages from a different worker even when it belongs to the same origin", async () => {
    const p = phone(); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "approval")]));
    const message = new p.win.MessageEvent("message", { data: { type: "ccb:activity", sessionId: "t1" } });
    Object.defineProperty(message, "source", { value: { scriptURL: "https://bridge.example/unrelated-sw.js" } }); p.worker.dispatchEvent(message); await flush();
    expect(p.env.openApproval).not.toHaveBeenCalled(); expect(p.env.openSession).not.toHaveBeenCalled();
  });
});

describe("P2 explicit system notifications", () => {
  it("requests permission only on user action and keeps notification content private", async () => {
    const p = phone(); await p.receive(activity(0)); p.tool.open(); await p.click("开启系统通知");
    expect(p.requestPermission).toHaveBeenCalledTimes(1); expect(p.worker.register).toHaveBeenCalledTimes(1);
    p.notification.permission = "granted"; await p.receive(activity(1, [event(1, "approval", "secret command --password private-token")]));
    expect(p.showNotification).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(p.showNotification.mock.calls);
    expect(serialized).not.toContain("secret"); expect(serialized).not.toContain("private-token"); expect(serialized).not.toContain("password");
    expect(serialized).toContain("t1"); expect(p.errors).toEqual([]);
  });
  it("honestly falls back when notification permission is denied", async () => {
    const p = phone(); p.requestPermission.mockResolvedValue("denied"); p.tool.open(); await p.click("开启系统通知");
    expect(p.showNotification).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")?.textContent).toMatch(/拒绝|未允许|未开启|未授权/); expect(p.errors).toEqual([]);
  });
  it.each([{ secure: false }, { notifications: false }, { worker: false }])("falls back without permission prompts when unsupported: %j", async options => {
    const p = phone(options); p.tool.open(); const enable = p.button("开启系统通知"); enable.click(); await flush();
    expect(p.requestPermission).not.toHaveBeenCalled(); expect(p.worker.register).not.toHaveBeenCalled(); expect(p.showNotification).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("keeps page reminders working if service-worker notification delivery fails", async () => {
    const p = phone(); p.tool.open(); await p.click("开启系统通知"); p.notification.permission = "granted";
    p.showNotification.mockRejectedValue(new Error("delivery unavailable")); await p.receive(activity(0)); await p.receive(activity(1, [event(1, "completed", "仍有页内提醒")]));
    expect(p.document.body.textContent).toContain("仍有页内提醒"); expect(p.errors).toEqual([]);
  });
  it("falls back without a script error when permission request throws synchronously", async () => {
    const p = phone(); p.requestPermission.mockImplementation(() => { throw new Error("permission unavailable"); });
    p.tool.open(); await p.click("开启系统通知");
    expect(p.document.querySelector("dialog")?.textContent).toMatch(/暂不可用|页内提醒/); expect(p.worker.register).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("falls back without a script error if service-worker registration fails", async () => {
    const p = phone(); p.worker.register.mockRejectedValue(new Error("registration unavailable"));
    p.tool.open(); await p.click("开启系统通知");
    expect(p.document.querySelector("dialog")?.textContent).toMatch(/暂不可用|页内提醒/); expect(p.showNotification).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("does not revive notification registration after clear while permission is pending", async () => {
    const p = phone(), pending = deferred<NotificationPermission>(); p.requestPermission.mockReturnValue(pending.promise);
    p.tool.open(); await p.click("开启系统通知"); p.tool.clear(); pending.resolve("granted"); await flush();
    expect(p.worker.register).not.toHaveBeenCalled(); expect(p.document.querySelector("dialog")).toBeNull(); expect(p.showNotification).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("does not enable notifications for a replaced pairing token after a late permission response", async () => {
    const p = phone(), pending = deferred<NotificationPermission>(); p.requestPermission.mockReturnValue(pending.promise);
    p.tool.open(); await p.click("开启系统通知"); p.state.token = "replacement-token"; pending.resolve("granted"); await flush();
    expect(p.worker.register).not.toHaveBeenCalled(); expect(p.showNotification).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
  it("does not enable notifications after clear while worker activation is pending", async () => {
    const p = phone(), activation = deferred<unknown>(); p.worker.ready = activation.promise;
    p.tool.open(); await p.click("开启系统通知"); expect(p.worker.register).toHaveBeenCalledTimes(1);
    p.tool.clear(); activation.resolve({ showNotification: p.showNotification }); await flush();
    expect(p.document.querySelector("dialog")).toBeNull(); expect(p.win.localStorage.getItem("ccBridge.mobileNotifications")).toBeNull(); expect(p.showNotification).not.toHaveBeenCalled(); expect(p.errors).toEqual([]);
  });
});

describe("P2 notification worker contract", () => {
  function worker() {
    type Client = { url: string; focus: ReturnType<typeof vi.fn>; postMessage: ReturnType<typeof vi.fn> };
    type Click = { notification: { data: unknown; close(): void }; waitUntil(promise: Promise<unknown>): void };
    const handlers: Record<string, (event: Click) => void> = {};
    const clients = { matchAll: vi.fn<() => Promise<Client[]>>(async () => []), openWindow: vi.fn(async (_url: string) => {}) };
    const scope = { location: { origin: "https://bridge.example" }, clients, skipWaiting: vi.fn(async () => {}), addEventListener: (name: string, handler: (event: Click) => void) => { handlers[name] = handler; } };
    new Function("self", readFileSync(new URL("src-tauri/mobile/web/notifications-sw.js", DESKTOP), "utf8"))(scope);
    const client = (url: string): Client => ({ url, focus: vi.fn(async () => {}), postMessage: vi.fn() });
    async function click(data: unknown) {
      let work: Promise<unknown> | undefined; const close = vi.fn();
      handlers.notificationclick({ notification: { data, close }, waitUntil: promise => { work = promise; } });
      await work; return close;
    }
    return { handlers, clients, client, click };
  }
  it("focuses only a same-origin phone page and sends only the session id", async () => {
    const w = worker(), foreign = w.client("https://attacker.example/"), unrelated = w.client("https://bridge.example/admin"), phone = w.client("https://bridge.example/pair/?private-token=secret");
    w.clients.matchAll.mockResolvedValue([foreign, unrelated, phone]);
    const close = await w.click({ sessionId: "t1", token: "secret", label: "private command" });
    expect(close).toHaveBeenCalledTimes(1); expect(phone.focus).toHaveBeenCalledTimes(1);
    expect(phone.postMessage).toHaveBeenCalledWith({ type: "ccb:activity", sessionId: "t1" });
    expect(foreign.focus).not.toHaveBeenCalled(); expect(unrelated.focus).not.toHaveBeenCalled(); expect(w.clients.openWindow).not.toHaveBeenCalled();
    expect(JSON.stringify(phone.postMessage.mock.calls)).not.toContain("secret");
  });
  it("preserves only the destination when no paired page exists", async () => {
    const w = worker(); w.clients.matchAll.mockResolvedValue([w.client("https://attacker.example/"), w.client("https://bridge.example/settings")]);
    await w.click({ sessionId: "t1", token: "secret" }); expect(w.clients.openWindow).toHaveBeenCalledWith("/#session=t1");
    expect(JSON.stringify(w.clients.openWindow.mock.calls)).not.toContain("secret");
  });
  it.each([undefined, {}, { sessionId: 12 }])("ignores notification navigation without a string session id: %j", async data => {
    const w = worker(), close = await w.click(data); expect(close).toHaveBeenCalledTimes(1);
    expect(w.clients.matchAll).not.toHaveBeenCalled(); expect(w.clients.openWindow).not.toHaveBeenCalled();
  });
  it("has no fetch interception or push handler", () => {
    const w = worker(); expect(Object.keys(w.handlers).sort()).toEqual(["activate", "install", "notificationclick"]);
  });
});
