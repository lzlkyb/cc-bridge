// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { JSDOM, VirtualConsole } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";

/*
 * 手机页（app.js）是不走构建、没有类型的普通脚本，tsc 帮不上忙。
 * 这里把它真正跑起来：按 Rust 侧 `web::page()` 的拼法把源文件拼成页面，
 * 放进一个独立的 jsdom 窗口（有自己的地址栏、存储、定时器），fetch 换成假的，
 * 然后像用户一样点按钮、看页面文字。页面脚本的任何一处异常都会让界面停在半路，
 * 所以每条用例最后都断言「没有脚本报错」。
 */

const DESKTOP = existsSync(new URL("../package.json", import.meta.url))
  ? new URL("../", import.meta.url)
  : new URL("../../", import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, DESKTOP), "utf8");
const CORE = read("src-tauri/mobile/web/core.js");
const APP = read("src-tauri/mobile/web/app.js");
const P1 = read("src-tauri/mobile/web/p1.js");
const P2 = read("src-tauri/mobile/web/p2.js");
/** 页面骨架：与 Rust 侧一致，`index.html` 的占位符换成样式与三段脚本。 */
const PAGE = read("src-tauri/mobile/web/index.html")
  .replace("/*__CCB_CSS__*/", read("src-tauri/mobile/web/app.css"))
  .replace("/*__CCB_CORE__*/", CORE)
  .replace("/*__CCB_APP__*/", APP)
  .replace("/*__CCB_P1__*/", P1)
  .replace("/*__CCB_P2__*/", P2)
  .replace(/__CCB_ICON__/g, 'data:image/png;base64,' + readFileSync(new URL('public/icon.png', DESKTOP), 'base64'));
const BODY = /<body>([\s\S]*?)<script>/.exec(PAGE)?.[1] ?? "";

const TOKEN = "mb_" + "a".repeat(64);
const KEY = "ccBridge.mobileToken";
const LAN = "http://192.168.31.20:7825/";
/** 外网入口的源：手机经隧道配对后，页面开在这儿。 */
const TUNNEL = "https://abc-123.trycloudflare.com/";
const TICKET = "ho_" + "t".repeat(27);
const errors: string[] = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (error: Error) => errors.push(String(error.stack || error.message)));
virtualConsole.on("error", (...args: unknown[]) => errors.push(args.map(String).join(" ")));
/** jsdom 不实现页面跳转，会把它当「未实现」报出来——正好拿来确认页面确实导航了。 */
const navigated = () => errors.some((line) => line.includes("navigation"));
/** 排除掉上面那条「跳转未实现」之后的报错：页面脚本自己的异常一条都不该有。 */
const scriptErrors = () => errors.filter((line) => !line.includes("navigation"));

interface Call {
  path: string;
  method: string;
  auth?: string;
  body?: unknown;
}

interface Bridge {
  calls: Call[];
  stateStatus: number;
  offline: boolean;
  permission: "approve" | "read";
  /**
   * `/api/pair/info` 报出来的主机名。电脑只对**拿着当前那张码**的人报它，
   * 所以码不对或过期时是空串——`""` 用来模拟那种回包。
   */
  pairInfoName?: string;
  pairInfoResponse?: unknown;
  /** 这枚令牌是为哪个入口发的。 */
  entry: "tunnel" | "lan";
  /** 电脑报出来的局域网地址；`null` = 电脑没开直连。 */
  lanUrls: string[] | null;
  /** 申请交接票的结果：200，或 409（电脑没开直连）。 */
  handoffStatus: number;
  /** 凭票领令牌的结果：200，或 410（票过期）。 */
  redeemStatus: number;
  /** `/api/state` 报出来的会话（电脑上开着的终端）。 */
  sessions: Session[];
  /** 会话记录接口的回答：按会话 id 与手机手里那份的版本号给。 */
  transcript: (id: string, known?: string) => { status: number; body: unknown };
  /** 审批接口的回答。 */
  approval: { status: number; body: unknown };
  /** 画面接口的回答：按会话 id 与手机手里那份的 `seq` 给。 */
  terminal: (id: string, since?: string) => { status: number; body: unknown };
  /** 发消息接口的回答。 */
  input: { status: number; body: unknown };
  /** 按键接口的回答。 */
  key: { status: number; body: unknown };
  mouse: { status: number; body: unknown };
  /** `/api/state` 里最近一步电脑操作，以及「电脑操作」页的内容。 */
  desktop?: { app: string; title: string; active: boolean; running: boolean };
  desk: { control: boolean; steps: unknown[] };
  /** 翻页接口的回答。 */
  wheel: { status: number; body: unknown };
  /** 历史接口的回答：按会话 id 与 `before`（手机手里那一屏的编号）给。 */
  history: (id: string, before?: string) => { status: number; body: unknown };
  /** 历史画面搜索接口的回答：按会话 id 与查询串给。 */
  search: (id: string, query: string) => { status: number; body: unknown };
}

interface Session {
  id: string;
  label: string;
  server: string;
  /** 终端进程上报的 OSC 标题（电脑端标签页「▸」后面那段）。`null`/缺省 = 没有。 */
  title?: string | null;
  cwd: string | null;
  connected: boolean;
  agent: {
    state: string;
    kind: string | null;
    app: string | null;
    title: string | null;
    msg: string | null;
    progress: number | null;
    approvalId?: string;
  } | null;
}

const REV = "6ba7b810-9dad-11d1-80b4-00c04fd430c8:300:1000";
const SESSIONS: Session[] = [
  {
    id: "t1",
    label: "编译 NC 补丁",
    server: "公司开发服务器",
    cwd: "/workspace/nc",
    connected: true,
    agent: { state: "blocked", kind: "permission", app: "claude-code", title: null, msg: "查看本次变更的文件摘要", progress: null, approvalId: "approval-A" }
  },
  {
    id: "t2",
    label: "检查服务日志",
    server: "预发布环境",
    cwd: "/srv/app",
    connected: true,
    agent: { state: "working", kind: null, app: "claude-code", title: null, msg: null, progress: 40 }
  }
];
const FIRST_TURN = {
  prompt: "帮我核对这次补丁的改动，确认没有漏掉 SQL。",
  reply: "已读取本次改动。我会先查看文件摘要，再逐项核对补丁与 SQL 清单。",
  at: new Date(Date.now() - 60_000).toISOString(),
  images: 0,
  clipped: false
};
const SECOND_TURN = {
  prompt: "顺便看一下迁移脚本。",
  reply: "",
  at: new Date(Date.now() - 30_000).toISOString(),
  images: 2,
  clipped: false
};
const ready = (rev: string, turns: unknown[], truncated = false) => ({
  status: 200,
  body: { status: "ready", rev, truncated, turns }
});

/**
 * 一帧终端画面（与电脑端 `lib/terminalFrame.ts` 的 `FrameUpdate` 同构，Rust 侧原样透传）。
 * 第一行普通文本；第二行开头是一个反色 span（Claude Code 的输入框/选中行就用它），
 * 用来确认页面真的处理了反色，而不是只把字画出来。
 */
const SCREEN = {
  seq: 7,
  full: true,
  cols: 40,
  rows: 2,
  changed: [0, 1],
  lines: {
    0: [[0, "$ claude", -1, -1, 0]],
    1: [
      [0, "> ", "#ff5555", -1, 16],
      [2, "正在读取文件", "#ff5555", -1, 0]
    ]
  },
  defaultFg: "#c0caf5",
  defaultBg: "#1a1b26",
  cursor: { x: 2, y: 1, visible: true }
};

const reply = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body)
});

const open: JSDOM[] = [];
afterEach(() => {
  for (const dom of open.splice(0)) dom.window.close();
  vi.restoreAllMocks();
});

/** 打开手机页。每个用例一个全新的窗口：地址栏、存储、定时器互不干扰。 */
function openPhone(options: { url?: string; token?: string; width?: number; panMode?: "swipe" | "bar"; reduceMotion?: boolean; viewTransition?: boolean | 'deferred'; setup?: (bridge: Bridge) => void; beforeBoot?: (win: JSDOM["window"]) => void } = {}): {
  dom: JSDOM;
  bridge: Bridge;
  viewTransitionCalls: string[];
  finishViewTransitions: Array<() => void>;
} {
  errors.length = 0;
  const dom = new JSDOM(PAGE, {
    url: options.url ?? LAN,
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole
  });
  open.push(dom);
  const bridge: Bridge = {
    calls: [],
    stateStatus: 200,
    offline: false,
    permission: "approve",
    entry: "lan",
    lanUrls: [LAN.slice(0, -1)],
    handoffStatus: 200,
    redeemStatus: 200,
    sessions: [],
    transcript: () => ready(REV, [FIRST_TURN]),
    approval: { status: 200, body: { status: "submitted" } },
    terminal: () => ({ status: 200, body: SCREEN }),
    input: { status: 200, body: { status: "sent" } },
    key: { status: 200, body: { status: "keyed" } },
    mouse: { status: 200, body: { status: "clicked" } },
    desk: { control: true, steps: [] },
    wheel: { status: 200, body: { status: "forwarded" } },
    // 默认没有历史：既覆盖「刚进会话还没攒」的真实状态，也让不关心历史的用例不受影响。
    history: () => ({ status: 404, body: { error: "history-unavailable", message: "没有历史" } }),
    search: () => ({ status: 200, body: { matches: [], truncated: false } })
  };
  // 页面脚本一执行就会发第一个请求：场景要先于它配好。
  options.setup?.(bridge);
  const win = dom.window;
  if (options.width) Object.defineProperty(win.document.documentElement, 'clientWidth', { configurable: true, value: options.width });
  const viewTransitionCalls: string[] = [];
  const finishViewTransitions: Array<() => void> = [];
  if (options.viewTransition) {
    const transitionDocument = win.document as unknown as {
      startViewTransition: (update: () => void) => { finished: Promise<void>; skipTransition: () => void };
    };
    transitionDocument.startViewTransition = (update: () => void) => {
      viewTransitionCalls.push(win.document.documentElement.getAttribute("data-mobile-motion-direction") ?? "");
      // 浏览器先捕获旧视图，再异步执行更新；同步 stub 会掩盖提交前更新列表的竞争。
      const ready = options.viewTransition === 'deferred' ? Promise.resolve().then(update) : Promise.resolve(update());
      let finish = () => {};
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      finishViewTransitions.push(finish);
      return { finished, ready, skipTransition: finish };
    };
  }
  if (options.reduceMotion) {
    Object.defineProperty(win, "matchMedia", { configurable: true, value: (media: string) => ({
      matches: media === "(prefers-reduced-motion: reduce)", media, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {},
      removeEventListener: () => {}, dispatchEvent: () => false
    }) });
  }
  win.fetch = vi.fn(async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    bridge.calls.push({
      path,
      method: init?.method ?? "GET",
      auth: init?.headers?.Authorization,
      body: init?.body ? JSON.parse(init.body) : undefined
    });
    if (bridge.offline) throw new TypeError("Failed to fetch");
    const device = { id: "d1", name: "iPhone · Safari", permission: bridge.permission, tail: "A7F2", expiresAtMs: 1 };
    // 路由只看路径；查询串（配对码、`known`、`since`）由各分支自己解析。
    const [, route = path] = /^([^?]*)/.exec(path) ?? [];
    switch (route) {
      case "/api/pair/info":
        return reply(200, bridge.pairInfoResponse === undefined ? {
          computerName: bridge.pairInfoName ?? "DESKTOP-7F3K2",
          defaultPermission: bridge.permission
        } : bridge.pairInfoResponse);
      case "/api/pair":
        return reply(200, { token: TOKEN, computerName: "DESKTOP-7F3K2", entry: bridge.entry, device });
      case "/api/state":
        return bridge.stateStatus === 200
          ? reply(200, {
              computerName: "DESKTOP-7F3K2",
              device,
              entry: bridge.entry,
              // 只有经外网入口连着时，电脑才需要报局域网地址。
              lan: bridge.entry === "tunnel" ? bridge.lanUrls : null,
              sessions: bridge.sessions,
              desktop: bridge.desktop ?? null
            })
          : reply(bridge.stateStatus, { error: "unauthorized", message: "连接已失效，请重新扫码配对" });
      case "/api/desktop":
        return reply(200, bridge.desk);
      case "/api/desktop/2/image":
        return reply(200, { image: "data:image/jpeg;base64,AQID" });
      case "/api/desktop/stop":
        bridge.desk = { ...bridge.desk, control: false };
        return reply(200, { ok: true });
      case "/api/device/logout":
        return reply(200, { ok: true });
      case "/api/handoff":
        return bridge.handoffStatus === 200
          ? reply(200, { ticket: TICKET, lanUrl: bridge.lanUrls?.[0], expiresAtMs: Date.now() + 60_000 })
          : reply(bridge.handoffStatus, {
              error: bridge.handoffStatus === 401 ? "unauthorized" : "lan-offline",
              message: "电脑没有开启「允许同一网络直连」，无法切换"
            });
      case "/api/lan-handoff":
        return bridge.redeemStatus === 200
          ? reply(200, { token: TOKEN, computerName: "DESKTOP-7F3K2", entry: "lan", device })
          : reply(bridge.redeemStatus, { error: "handoff-expired", message: "交接票已过期" });
      default: {
        const approval = /^\/api\/sessions\/([^/?]+)\/approval$/.exec(path);
        if (approval) return reply(bridge.approval.status, bridge.approval.body);
        const terminal = /^\/api\/sessions\/([^/?]+)\/terminal$/.exec(route);
        if (terminal) {
          const answer = bridge.terminal(decodeURIComponent(terminal[1]), new URL(path, LAN).searchParams.get("since") ?? undefined);
          return reply(answer.status, answer.body);
        }
        const input = /^\/api\/sessions\/([^/?]+)\/input$/.exec(path);
        if (input) return reply(bridge.input.status, bridge.input.body);
        const key = /^\/api\/sessions\/([^/?]+)\/key$/.exec(path);
        if (key) return reply(bridge.key.status, bridge.key.body);
        if (/^\/api\/sessions\/[^/?]+\/mouse$/.test(path)) return reply(bridge.mouse.status, bridge.mouse.body);
        const wheel = /^\/api\/sessions\/([^/?]+)\/wheel$/.exec(path);
        if (wheel) return reply(bridge.wheel.status, bridge.wheel.body);
        const history = /^\/api\/sessions\/([^/?]+)\/history(?:\?(?:before|n)=(.*))?$/.exec(path);
        if (history) {
          const answer = bridge.history(decodeURIComponent(history[1]), history[2]);
          return reply(answer.status, answer.body);
        }
        const search = /^\/api\/sessions\/([^/?]+)\/search\?q=(.*)$/.exec(path);
        if (search) {
          const answer = bridge.search(decodeURIComponent(search[1]), decodeURIComponent(search[2]));
          return reply(answer.status, answer.body);
        }
        const match = /^\/api\/sessions\/([^/?]+)\/transcript(?:\?known=(.*))?$/.exec(path);
        if (!match) return reply(404, { error: "not-found", message: "not found" });
        const answer = bridge.transcript(
          decodeURIComponent(match[1]),
          match[2] === undefined ? undefined : decodeURIComponent(match[2])
        );
        return reply(answer.status, answer.body);
      }
    }
  });
  // 状态轮询 5 秒一轮：缩短成 20 毫秒，好用例能在几十毫秒内看到好几轮。
  const realSetTimeout = win.setTimeout.bind(win);
  win.setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => realSetTimeout(fn, ms === 5000 ? 20 : (ms ?? 0), ...rest);
  // jsdom 没有布局，scrollTo 是「未实现」：页面换页时会调它回到顶部，这里给个空实现。
  win.scrollTo = () => {};
  if (options.token) win.localStorage.setItem(KEY, options.token);
  if (options.panMode) win.localStorage.setItem("ccBridge.mobilePanMode", options.panMode);
  options.beforeBoot?.(win);
  win.eval(CORE);
  win.eval(P1);
  win.eval(P2);
  win.eval(APP);
  return { dom, bridge, viewTransitionCalls, finishViewTransitions };
}

const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
function resizeTablet(dom: JSDOM, width: number) {
  Object.defineProperty(dom.window.document.documentElement, 'clientWidth', { configurable: true, value: width });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
}
const transcriptCalls = (bridge: Bridge) => bridge.calls.filter((call) => call.path.includes("/transcript"));
/** 点会话列表里的某一行（按它的名字找）。 */
async function openSession(dom: JSDOM, label: string) {
  const row = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>("button.session")).find(
    (candidate) => candidate.querySelector("b")?.textContent === label
  );
  if (!row) throw new Error(`找不到会话「${label}」`);
  row.click();
  await wait();
  // 终端首帧是进入「画面」后异步拉的。固定 60ms 在 CI 满负载下不够，之后所有断言
  // （请求体带 since、行内容、轮询次数）都会假红。这里统一等首帧落下来再交还；
  // 等不到也不报错——有的会话本来就没有画面（断开/未连接），交给用例自己判定。
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !dom.window.document.querySelector(".terminal-frame .term-line")) await wait(20);
}
const text = (dom: JSDOM) => dom.window.document.getElementById("app")?.textContent ?? "";
const buttons = (dom: JSDOM) => Array.from(dom.window.document.querySelectorAll("button"));
/** 等条件成立：满负载并行跑时固定 60ms 的 `wait()` 可能还没等完一次渲染，会造成假红。 */
async function until(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return; await wait(25); }
  throw new Error("等待超时：" + String(check));
}
async function clickLabel(dom: JSDOM, label: string) {
  const button = buttons(dom).find(candidate => candidate.getAttribute('aria-label') === label);
  if (!button) throw new Error('找不到入口：' + label);
  button.click();
  await wait();
}
async function click(dom: JSDOM, label: string) {
  const button = buttons(dom).find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`找不到按钮「${label}」，页面上有：${buttons(dom).map((b) => b.textContent).join(" / ")}`);
  button.click();
  await wait();
}

const TOUCH_SCREEN = {
  ...SCREEN, epoch: "mouse-epoch", rows: 6, changed: [0, 1, 2, 3, 4, 5],
  lines: { 0: [[0, "中😀e\u0301menu", -1, -1, 0]], 1: [[0, "target", -1, -1, 0]], 2: [], 3: [], 4: [], 5: [] },
  grid: { 0: [[0, "中", 2], [2, "😀", 2], [4, "e\u0301", 1], [5, "menu", 4]], 1: [[0, "target", 6]], 2: [], 3: [], 4: [], 5: [] },
  rowTokens: { 0: "0000000000000000", 1: "1111111111111111", 2: "2222222222222222", 3: "3333333333333333", 4: "4444444444444444", 5: "5555555555555555" },
  mouse: { supported: true, tracking: "vt200", encoding: "sgr", revision: 4, viewport: 2, buffer: "normal" },
};
const mouseCalls = (bridge: Bridge) => bridge.calls.filter(call => call.path.endsWith("/mouse"));
async function touchPhone() {
  let frame: unknown = TOUCH_SCREEN;
  const phone = openPhone({ token: TOKEN, reduceMotion: true, setup: b => { b.sessions = SESSIONS; b.terminal = () => ({ status: 200, body: frame }); } });
  await wait(); await openSession(phone.dom, "检查服务日志");
  return { ...phone, setFrame(value: unknown) { frame = value; } };
}
function stubRow(row: HTMLElement) {
  row.getBoundingClientRect = () => ({ left: 20, top: 100, x: 20, y: 100, right: 420, bottom: 121, width: 400, height: 21, toJSON: () => ({}) });
  return row;
}
async function enableTouch(dom: JSDOM) {
  await clickLabel(dom, "更多会话操作"); await click(dom, "触控点按");
  const row = () => dom.window.document.querySelector<HTMLElement>('.touch-grid-row[data-row="1"]');
  await until(() => !!row());
  return stubRow(row()!);
}
function pointer(dom: JSDOM, target: Pick<EventTarget, "dispatchEvent">, type: string, id = 1, x = 65, y = 110) {
  const win = dom.window as unknown as Window & typeof globalThis;
  const event = new win.MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperty(event, "pointerId", { value: id }); target.dispatchEvent(event);
}

it("触控默认关闭，更多中开启精确网格，轻点只发一次目标而不拉起输入框", async () => {
  const { dom, bridge } = await touchPhone(), doc = dom.window.document;
  expect(doc.querySelector(".terminal-touch-grid")).toBeNull();
  expect(mouseCalls(bridge)).toHaveLength(0);
  const input = doc.querySelector<HTMLTextAreaElement>(".compose-input")!;
  input.value = "保留草稿"; input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const row = await enableTouch(dom);
  expect(doc.querySelector<HTMLElement>(".terminal-touch-grid")?.style.width).toBe("40ch");
  expect(doc.querySelector(".touch-grid-cell")?.textContent).toBe("中");
  pointer(dom, row, "pointerdown"); pointer(dom, row, "pointerup"); await wait();
  expect(mouseCalls(bridge)).toHaveLength(1);
  expect(mouseCalls(bridge)[0].body).toMatchObject({ operationId: expect.any(String), target: {
    row: 1, column: 4, cols: 40, rows: 6, viewport: 2, buffer: "normal", revision: 4, rowToken: "1111111111111111"
  } });
  expect(doc.querySelector(".touch-message")?.textContent).toBe("已发送到终端");
  expect(doc.activeElement).not.toBe(input); expect(input.value).toBe("保留草稿");
  await clickLabel(dom, "关闭触控点按");
  expect(doc.querySelector(".terminal-touch-grid")).toBeNull();
  expect(doc.querySelector(".term-prose,.term-wide")).not.toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("触控点按打开时竖滑只滚本地画面，不发送远端滚轮；关闭后恢复远端翻页", async () => {
  const { dom, bridge } = await touchPhone(); await enableTouch(dom); await wait(200);
  const doc = dom.window.document, frame = doc.querySelector<HTMLElement>(".terminal-frame")!;
  expect(frame.classList.contains("terminal-remote-swipe")).toBe(false);
  frame.dispatchEvent(touchEvent(dom, "touchstart", 100, 300));
  frame.dispatchEvent(touchEvent(dom, "touchmove", 100, 240));
  frame.dispatchEvent(touchEvent(dom, "touchend", 100, 240));
  await wait(150);
  expect(wheelCalls(bridge)).toHaveLength(0);
  await clickLabel(dom, "关闭触控点按");
  expect(doc.querySelector(".terminal-frame")!.classList.contains("terminal-remote-swipe")).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it("支持鼠标时工具栏一键开启，关闭后入口重新出现", async () => {
  const { dom } = await touchPhone(); await wait(200);
  const doc = dom.window.document;
  const quick = () => doc.querySelector<HTMLButtonElement>(".screen-touch");
  expect(quick()?.hidden).toBe(false);
  quick()!.click(); await wait();
  expect(doc.querySelector(".terminal-touch-grid")).not.toBeNull();
  expect(quick()?.hidden).toBe(true);
  await clickLabel(dom, "关闭触控点按"); await wait(200);
  expect(quick()?.hidden).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

it("触控模式可把竖滑切换为远端滚轮，再切回本地滚动", async () => {
  const { dom, bridge } = await touchPhone(); await enableTouch(dom); await wait(200);
  const doc = dom.window.document, frame = doc.querySelector<HTMLElement>(".terminal-frame")!;
  const wheelButton = () => buttons(dom).find(button => button.getAttribute("aria-label") === "滑动发送远端滚轮");
  wheelButton()!.click(); await wait();
  expect(frame.classList.contains("terminal-remote-swipe")).toBe(true);
  frame.dispatchEvent(touchEvent(dom, "touchstart", 100, 300));
  frame.dispatchEvent(touchEvent(dom, "touchmove", 100, 240));
  frame.dispatchEvent(touchEvent(dom, "touchend", 100, 240));
  await wait(150);
  expect(wheelCalls(bridge)).toHaveLength(1);
  buttons(dom).find(button => button.getAttribute("aria-label") === "滑动改为本地滚动")!.click(); await wait();
  expect(frame.classList.contains("terminal-remote-swipe")).toBe(false);
  frame.dispatchEvent(touchEvent(dom, "touchstart", 100, 300));
  frame.dispatchEvent(touchEvent(dom, "touchmove", 100, 240));
  frame.dispatchEvent(touchEvent(dom, "touchend", 100, 240));
  await wait(150);
  expect(wheelCalls(bridge)).toHaveLength(1);
  expect(scriptErrors()).toEqual([]);
});

it.each(["drag", "hold", "multi", "cancel", "resize", "scroll", "selection", "outside"])("触控手势 %s 不发送远端点击", async gesture => {
  const { dom, bridge } = await touchPhone(), row = await enableTouch(dom), win = dom.window as unknown as Window & typeof globalThis;
  pointer(dom, row, "pointerdown");
  if (gesture === "drag") pointer(dom, row, "pointermove", 1, 80, 110);
  if (gesture === "hold") { const now = win.Date.now(); vi.spyOn(win.Date, "now").mockReturnValue(now + 500); }
  if (gesture === "multi") pointer(dom, win.document.body, "pointerdown", 2);
  if (gesture === "cancel") pointer(dom, row, "pointercancel");
  if (gesture === "resize") win.dispatchEvent(new win.Event("resize"));
  if (gesture === "scroll") row.closest(".terminal-frame")!.dispatchEvent(new win.Event("scroll"));
  if (gesture === "selection") { const selection = selectContents(dom, row); expect(selection.isCollapsed).toBe(false); expect(row.isConnected).toBe(true); }
  if (gesture === "outside") pointer(dom, win, "pointermove", 1, 500, 110);
  pointer(dom, row, "pointerup"); pointer(dom, win, "pointerup", 2); await wait();
  expect(mouseCalls(bridge)).toHaveLength(0);
  win.getSelection()?.removeAllRanges(); vi.restoreAllMocks();
  // Releasing outside the root must leave the next genuine tap usable.
  pointer(dom, row, "pointerdown", 3); pointer(dom, row, "pointerup", 3); await wait();
  expect(mouseCalls(bridge)).toHaveLength(1); expect(scriptErrors()).toEqual([]);
});

it.each(["reading", "history", "tab", "permission", "protocol", "reconnect"])("触控在 %s 后自动关闭，返回时不自行启用", async reason => {
  const { dom, bridge, setFrame } = await touchPhone(); await enableTouch(dom);
  if (reason === "reading") { await clickLabel(dom, "更多会话操作"); await click(dom, "全屏阅读"); }
  if (reason === "history") await clickLabel(dom, "读取更早画面");
  if (reason === "tab") await click(dom, "记录");
  if (reason === "permission") { bridge.permission = "read"; await wait(150); }
  if (reason === "protocol") { setFrame({ ...TOUCH_SCREEN, seq: 8, mouse: { ...TOUCH_SCREEN.mouse, supported: false, encoding: "pixels", revision: 5 } }); await wait(900); }
  if (reason === "reconnect") { setFrame({ ...TOUCH_SCREEN, seq: 1, epoch: "new-connection" }); await wait(900); }
  expect(dom.window.document.body.classList.contains("has-terminal-touch")).toBe(false);
  expect(mouseCalls(bridge)).toHaveLength(0); expect(scriptErrors()).toEqual([]);
});

it("目标行重绘取消点按，无关行刷新保留目标与本地横向位置", async () => {
  const { dom, bridge, setFrame } = await touchPhone();
  await enableTouch(dom);
  // 关闭底部面板走 history.go → popstate 重建整页；等它落定再拿手指下的那个节点。
  await wait(200);
  const row = stubRow(dom.window.document.querySelector<HTMLElement>('.touch-grid-row[data-row="1"]')!);
  const frame = row.closest<HTMLElement>(".terminal-frame")!; frame.scrollLeft = 70; frame.scrollTop = 20;
  // 冻结元数据轮询和时钟：只让「画面增量」发生，隔离出「刷新是否卸载手指下的行」这一件事。
  const heldFetch = dom.window.fetch as (path: string, init?: unknown) => Promise<unknown>;
  dom.window.fetch = ((path: string, init?: unknown) =>
    String(path).split("?")[0] === "/api/state" ? new Promise(() => {}) : heldFetch(path, init)) as typeof fetch;
  const win = dom.window as unknown as Window & typeof globalThis, clock = win.Date.now();
  vi.spyOn(win.Date, "now").mockReturnValue(clock);
  pointer(dom, row, "pointerdown");
  setFrame({ ...TOUCH_SCREEN, seq: 8, changed: [5], full: false, lines: { 5: [[0, "spinner", -1, -1, 0]] },
    grid: { 5: [[0, "spinner", 7]] }, rowTokens: { 5: "9999999999999999" } });
  await wait(900);
  // 🔴 这条断言就是回归本身：行被换掉时 pointerup 的 isConnected 一定为假，点按会被静默吞掉。
  expect(dom.window.document.querySelector('.touch-grid-row[data-row="1"]')).toBe(row);
  expect(row.isConnected).toBe(true); expect(frame.contains(row)).toBe(true);
  expect(frame.scrollLeft).toBe(70); expect(frame.scrollTop).toBe(20);
  pointer(dom, row, "pointerup"); await wait(); expect(mouseCalls(bridge)).toHaveLength(1);
  vi.restoreAllMocks();
  // 目标行内容变化才替换节点，旧位置随之取消。
  vi.spyOn(win.Date, "now").mockReturnValue(clock);
  pointer(dom, row, "pointerdown");
  setFrame({ ...TOUCH_SCREEN, seq: 9, changed: [1], full: false, lines: { 1: [[0, "changed", -1, -1, 0]] },
    grid: { 1: [[0, "changed", 7]] }, rowTokens: { 1: "aaaaaaaaaaaaaaaa" } });
  await wait(900);
  // 按住期间画面更新先攒着：目标行不能被提前换掉，否则这一次点按就没了。
  expect(row.isConnected).toBe(true);
  pointer(dom, row, "pointerup"); await wait(200);
  expect(row.isConnected).toBe(false);
  expect(mouseCalls(bridge)).toHaveLength(1);
  expect(dom.window.document.querySelector(".touch-message")?.textContent).toContain("内容已变化");
  expect(scriptErrors()).toEqual([]);
});

it("按住期间整屏重绘推迟到抬手之后，并按新协议版本补发一次", async () => {
  const { dom, bridge, setFrame } = await touchPhone(); await enableTouch(dom); await wait(200);
  const row = stubRow(dom.window.document.querySelector<HTMLElement>('.touch-grid-row[data-row="1"]')!);
  const win = dom.window as unknown as Window & typeof globalThis;
  vi.spyOn(win.Date, "now").mockReturnValue(win.Date.now());
  pointer(dom, row, "pointerdown");
  // 鼠标 revision 变化会让整块网格重建；按住时它必须等抬手，目标行才不会被摘掉。
  setFrame({ ...TOUCH_SCREEN, seq: 12, mouse: { ...TOUCH_SCREEN.mouse, revision: 5 } });
  await wait(900);
  expect(row.isConnected).toBe(true);
  pointer(dom, row, "pointerup"); await wait(200);
  expect(mouseCalls(bridge)).toHaveLength(1);
  expect(mouseCalls(bridge)[0].body).toMatchObject({ target: { revision: 5, rowToken: "1111111111111111" } });
  expect(dom.window.document.querySelector('.touch-grid-row[data-row="1"]')).not.toBe(row);
  expect(scriptErrors()).toEqual([]);
});

it("点按被电脑以「画面已变化」拒绝时，等新一帧且文字未变才自动重试一次", async () => {
  const { dom, bridge, setFrame } = await touchPhone(); await enableTouch(dom);
  const row = dom.window.document.querySelector<HTMLElement>('.touch-grid-row[data-row="1"]')!;
  bridge.mouse = { status: 409, body: { error: "not-now", message: "画面或鼠标模式已变化，点按未发送，请刷新后重试" } };
  pointer(dom, row, "pointerdown"); pointer(dom, row, "pointerup");
  await wait(100);
  expect(mouseCalls(bridge)).toHaveLength(1);
  // 新帧：同一坐标仍是 target，但行 token 和协议版本已经前进。
  setFrame({ ...TOUCH_SCREEN, seq: 8, changed: [1], full: false, lines: { 1: [[0, "target", -1, -1, 0]] },
    grid: { 1: [[0, "target", 6]] }, rowTokens: { 1: "abababababababab" }, mouse: { ...TOUCH_SCREEN.mouse, revision: 5 } });
  bridge.mouse = { status: 200, body: { status: "clicked" } };
  await wait(1100);
  expect(mouseCalls(bridge)).toHaveLength(2);
  expect(mouseCalls(bridge)[1].body).toMatchObject({ target: {
    row: 1, column: 4, revision: 5, rowToken: "abababababababab"
  } });
  expect(dom.window.document.querySelector(".touch-message")?.textContent).toBe("已发送到终端");
  expect(scriptErrors()).toEqual([]);
});

it("重试前内容已变时不补点第二次，并说明已取消", async () => {
  const { dom, bridge, setFrame } = await touchPhone(); await enableTouch(dom);
  const row = dom.window.document.querySelector<HTMLElement>('.touch-grid-row[data-row="1"]')!;
  bridge.mouse = { status: 409, body: { error: "not-now", message: "画面或鼠标模式已变化，点按未发送，请刷新后重试" } };
  pointer(dom, row, "pointerdown"); pointer(dom, row, "pointerup");
  await wait(100);
  setFrame({ ...TOUCH_SCREEN, seq: 8, changed: [1], full: false, lines: { 1: [[0, "changed", -1, -1, 0]] },
    grid: { 1: [[0, "changed", 7]] }, rowTokens: { 1: "cccccccccccccccc" } });
  await wait(1100);
  expect(mouseCalls(bridge)).toHaveLength(1);
  expect(dom.window.document.querySelector(".touch-message")?.textContent).toContain("内容已变化");
  expect(scriptErrors()).toEqual([]);
});

it("键盘在精确网格上移动并按回车点按，不拉起输入框", async () => {
  const { dom, bridge, setFrame } = await touchPhone(); await enableTouch(dom);
  const win = dom.window as unknown as Window & typeof globalThis, doc = dom.window.document;
  const grid = doc.querySelector<HTMLElement>(".terminal-touch-grid")!;
  const press = (key: string) => doc.querySelector(".terminal-touch-grid")!.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  grid.focus(); press("ArrowRight"); press("Enter"); await wait();
  expect(mouseCalls(bridge)).toHaveLength(1);
  expect(mouseCalls(bridge)[0].body).toMatchObject({ target: { row: 0, column: 0 } });
  // 重绘换掉焦点单元格后，键盘位置要按行列找回来，不能掉到页面根部。
  setFrame({ ...TOUCH_SCREEN, seq: 8, changed: [0], full: false, lines: { 0: [[0, "中😀e\u0301menu", -1, -1, 0]] },
    grid: { 0: [[0, "中", 2], [2, "😀", 2], [4, "e\u0301", 1], [5, "menu", 4]] }, rowTokens: { 0: "dddddddddddddddd" } });
  await wait(900);
  const active = doc.activeElement as HTMLElement;
  expect(active.classList.contains("touch-grid-cell")).toBe(true);
  expect(active.closest(".touch-grid-row")?.getAttribute("data-row")).toBe("0");
  // 整页因状态轮询重建时也要把键盘焦点接回同一格。
  bridge.sessions = SESSIONS.map(session => ({ ...session, agent: session.agent ? { ...session.agent, progress: 41 } : session.agent }));
  await wait(150);
  expect((doc.activeElement as HTMLElement).closest(".touch-grid-cell")).not.toBeNull();
  press("ArrowDown"); press("Enter"); await wait();
  expect(mouseCalls(bridge)).toHaveLength(2);
  expect(mouseCalls(bridge)[1].body).toMatchObject({ target: { row: 1, column: 0, rowToken: "1111111111111111" } });
  expect(doc.activeElement).not.toBe(doc.querySelector(".compose-input"));
  expect(scriptErrors()).toEqual([]);
});

it("同步输出只暂时提示，不关闭触控；刷新结束后继续可用", async () => {
  const { dom, setFrame } = await touchPhone(); await enableTouch(dom);
  setFrame({ ...TOUCH_SCREEN, seq: 8, full: false, changed: [], mouse: { ...TOUCH_SCREEN.mouse, refreshing: true } });
  await wait(900);
  expect(dom.window.document.body.classList.contains("has-terminal-touch")).toBe(true);
  expect(dom.window.document.querySelector(".touch-message")?.textContent).toContain("刷新");
  setFrame({ ...TOUCH_SCREEN, seq: 9, full: false, changed: [], mouse: { ...TOUCH_SCREEN.mouse, refreshing: false } });
  await wait(900);
  expect(dom.window.document.body.classList.contains("has-terminal-touch")).toBe(true);
  expect(dom.window.document.querySelector(".touch-message")?.textContent).toBe("轻点操作 · 长按选字");
  expect(scriptErrors()).toEqual([]);
});

it("Claude Code 未开启鼠标时入口给出 /tui fullscreen 的开启路径", async () => {
  const { dom, setFrame } = await touchPhone();
  setFrame({ ...TOUCH_SCREEN, seq: 8, full: false, changed: [],
    mouse: { supported: false, encoding: "sgr", tracking: "none", revision: 5, viewport: 2, buffer: "normal" } });
  await wait(900);
  expect(scriptErrors()).toEqual([]);
  expect(buttons(dom).find(button => button.getAttribute("aria-label") === "开启触控点按")?.hidden).toBe(true);
  await clickLabel(dom, "更多会话操作");
  expect(scriptErrors()).toEqual([]);
  const body = dom.window.document.body.textContent ?? "";
  expect(body).toContain("/tui fullscreen");
  expect(body).toContain("set -g mouse on");
  expect(scriptErrors()).toEqual([]);
});

it("同一终端的鼠标协议版本变化不关闭触控，下一次点按带新版本", async () => {
  const { dom, bridge, setFrame } = await touchPhone(); await enableTouch(dom);
  setFrame({ ...TOUCH_SCREEN, seq: 8, mouse: { ...TOUCH_SCREEN.mouse, tracking: "drag", revision: 5 } });
  await wait(900);
  expect(dom.window.document.body.classList.contains("has-terminal-touch")).toBe(true);
  const row = stubRow(dom.window.document.querySelector<HTMLElement>('.touch-grid-row[data-row="1"]')!);
  pointer(dom, row, "pointerdown"); pointer(dom, row, "pointerup"); await wait();
  expect(mouseCalls(bridge)).toHaveLength(1);
  expect(mouseCalls(bridge)[0].body).toMatchObject({ target: { revision: 5, rowToken: "1111111111111111" } });
  expect(scriptErrors()).toEqual([]);
});

it("未开放鼠标支持时入口解释原因，点按失败显示真实错误", async () => {
  const { dom, bridge } = await touchPhone();
  await enableTouch(dom);
  bridge.mouse = { status: 409, body: { error: "mouse-stale", message: "画面已变化，点按未发送" } };
  const row = dom.window.document.querySelector('.touch-grid-row[data-row="1"]')!;
  pointer(dom, row, "pointerdown"); pointer(dom, row, "pointerup"); await wait();
  expect(dom.window.document.querySelector(".touch-message")?.textContent).toContain("画面已变化");
  expect(mouseCalls(bridge)).toHaveLength(1);
  await clickLabel(dom, "关闭触控点按");
  bridge.permission = "read"; await wait(100); await clickLabel(dom, "更多会话操作");
  const entry = buttons(dom).find(button => button.textContent === "触控点按")!;
  expect(entry.disabled).toBe(true); expect(scriptErrors()).toEqual([]);
});

it("拼出来的页面与 Rust 侧一致：样式和四段脚本都内联，没有残留占位符", () => {
  expect(PAGE).not.toContain("/*__CCB_");
  expect(PAGE.match(/<script>/g)).toHaveLength(4);
  expect(BODY).toContain('id="app"');
});

it('单屏升级：顶栏使用原品牌图标，正式页面没有 B 占位或演示数据', async () => {
  const { dom } = openPhone({ token: TOKEN });
  await wait();
  const logo = dom.window.document.querySelector<HTMLImageElement>('.brand');
  expect(logo?.alt).toBe('CC Bridge');
  expect(text(dom)).not.toContain('示例数据');
  expect(dom.window.document.querySelector('.mark')).toBeNull();
  expect(dom.window.document.querySelector('.session-list')).not.toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it('平板首次进入双栏等待选择，不自动读取任何终端；窄分屏恢复原列表', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, width: 1180, setup: b => { b.sessions = SESSIONS; } });
  await wait();
  const doc = dom.window.document;
  expect(doc.querySelector('#tablet-sessions .session-list')).not.toBeNull();
  expect(doc.querySelector('.tablet-welcome')?.textContent).toContain('选择一个会话');
  expect(doc.querySelectorAll('.session-list')).toHaveLength(1);
  expect(bridge.calls.filter(c => c.path.includes('/terminal'))).toHaveLength(0);
  const search = doc.querySelector<HTMLInputElement>('[aria-label="搜索手机会话"]')!;
  search.focus();
  resizeTablet(dom, 767);
  expect(doc.querySelector('#tablet-sessions')).toBeNull();
  expect(doc.querySelector('#app .session-list')).not.toBeNull();
  expect(doc.querySelector('[aria-label="搜索手机会话"]')).toBe(search);
  expect(doc.activeElement).toBe(search);
  resizeTablet(dom, 1024);
  expect(doc.querySelector('#tablet-sessions [aria-label="搜索手机会话"]')).toBe(search);
  expect(doc.activeElement).toBe(search);
  expect(doc.querySelectorAll('.session-list')).toHaveLength(1);
  resizeTablet(dom, 507);
  Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: 400 });
  resizeTablet(dom, 820);
  expect(doc.body.classList.contains('tablet-layout')).toBe(true);
  expect(doc.body.classList.contains('tablet-workspace')).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

it('平板侧栏搜索在其他会话轮询更新与主栏刷新时保留输入节点和焦点', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, width: 1180, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, '编译 NC 补丁');
  const doc = dom.window.document;
  const input = doc.querySelector<HTMLInputElement>('#tablet-sessions input')!;
  input.focus(); input.value = '/srv/app';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  bridge.sessions = [...SESSIONS, { ...SESSIONS[1], id: 't3', label: '另一个日志会话' }];
  await wait(100);
  expect(doc.querySelector('#tablet-sessions input')).toBe(input);
  expect(doc.activeElement).toBe(input);
  expect(doc.querySelectorAll('#tablet-sessions button.session')).toHaveLength(2);
  expect(bridge.calls.some(c => c.path.includes('/sessions/t2/terminal') || c.path.includes('/sessions/t3/terminal'))).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

it('平板旋转、分屏与收起侧栏只调整布局，不重开会话或丢失草稿和当前标签', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, width: 1180, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, '编译 NC 补丁'); await click(dom, '记录');
  const doc = dom.window.document;
  const input = doc.querySelector<HTMLTextAreaElement>('.compose-input')!;
  input.value = '保留平板草稿'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const frame = doc.querySelector('.message-list');
  const before = bridge.calls.filter(c => c.path.includes('/terminal')).length;
  for (const width of [820, 507, 1023, 1024, 1366]) resizeTablet(dom, width);
  expect(doc.querySelector('.message-list')).toBe(frame);
  expect(doc.querySelector('.compose-input')).toBe(input);
  expect(input.value).toBe('保留平板草稿');
  expect(bridge.calls.filter(c => c.path.includes('/terminal'))).toHaveLength(before);
  await clickLabel(dom, '切换会话侧栏');
  expect(doc.querySelector<HTMLElement>('#tablet-sessions')?.hidden).toBe(true);
  expect(doc.querySelector('.tablet-toggle')?.getAttribute('aria-expanded')).toBe('false');
  expect(doc.querySelector('.message-list')).toBe(frame);
  expect(bridge.calls.some(c => /resize|\/input$/.test(c.path))).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

it('平板侧栏切换会话复用独立草稿并标出当前项，撤权时同时清理侧栏和输入', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, width: 1180, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, '编译 NC 补丁');
  const doc = dom.window.document;
  const input = doc.querySelector<HTMLTextAreaElement>('.compose-input')!;
  input.value = '会话一'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await openSession(dom, '检查服务日志');
  expect(input.value).toBe('');
  input.value = '会话二'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await openSession(dom, '编译 NC 补丁');
  expect(input.value).toBe('会话一');
  expect(doc.querySelector('#tablet-sessions [aria-current=true] b')?.textContent).toBe('编译 NC 补丁');
  bridge.stateStatus = 401; await wait(120);
  expect(doc.querySelector('#tablet-sessions')).toBeNull();
  expect(doc.body.classList.contains('tablet-workspace')).toBe(false);
  expect(doc.querySelector<HTMLElement>('#compose')?.hidden).toBe(true);
  expect(input.value).toBe('');
  expect(scriptErrors()).toEqual([]);
});

it('搜索与筛选在轮询更新时保留输入节点、焦点和目录查询', async () => {
  const { dom, bridge } = openPhone({token:TOKEN,setup:b=>{b.sessions=SESSIONS;}});
  await wait();
  const input = dom.window.document.querySelector<HTMLInputElement>('[aria-label="搜索手机会话"]');
  expect(input).not.toBeNull();
  input!.focus(); input!.value='/srv/app';
  input!.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  expect(dom.window.document.querySelectorAll('button.session')).toHaveLength(1);
  bridge.sessions = [...SESSIONS,{...SESSIONS[1],id:'t3',label:'另一个日志会话'}];
  await wait(100);
  expect(dom.window.document.querySelector('[aria-label="搜索手机会话"]')).toBe(input);
  expect(dom.window.document.activeElement).toBe(input);
  expect(input!.value).toBe('/srv/app');
  expect(dom.window.document.querySelectorAll('button.session')).toHaveLength(2);
  input!.value='';input!.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  await clickLabel(dom,'筛选待审批会话');
  expect(dom.window.document.querySelectorAll('button.session')).toHaveLength(1);
  expect(scriptErrors()).toEqual([]);
});

it('列表把机器名收进胶囊、对话名当主；没有标题时退回标签名', async () => {
  // 标签名就是连接名（没自定义过）：胶囊写机器名，机器名不再单独占一行。
  const titled: Session = { ...SESSIONS[0], label: '公司开发服务器', title: '✳ 重构导出模块' };
  // 自定义过标签名、且没有 OSC 标题：标签名当主标题，不画胶囊，机器名保留在下面一行。
  const untitled: Session = { ...SESSIONS[1], title: null };
  const { dom } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [titled, untitled]; } });
  await wait();
  const rows = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('button.session'));
  expect(rows).toHaveLength(2);
  expect(rows[0].querySelector('.session-tag')?.textContent).toBe('公司开发服务器');
  expect(rows[0].querySelector('b')?.textContent).toBe('✳ 重构导出模块');
  expect(rows[0].querySelector('small'), '标签名就是机器名，不该再单独占一行').toBeNull();
  expect(rows[1].querySelector('.session-tag'), '没有标题就不画那个空胶囊').toBeNull();
  expect(rows[1].querySelector('b')?.textContent).toBe('检查服务日志');
  expect(rows[1].querySelector('small')?.textContent, '自定义标签时机器名还要留着').toBe('预发布环境');

  // 顶栏只放对话名：那里横向放不下两段，排两段两边都会被截断。
  await openSession(dom, '✳ 重构导出模块');
  expect(dom.window.document.querySelector('.who b')?.textContent).toBe('✳ 重构导出模块');
  expect(scriptErrors()).toEqual([]);
});

it('按对话名能搜到会话', async () => {
  const { dom } = openPhone({
    token: TOKEN,
    setup: (b) => { b.sessions = [{ ...SESSIONS[0], title: '✳ 重构导出模块' }, SESSIONS[1]]; }
  });
  await wait();
  const input = dom.window.document.querySelector<HTMLInputElement>('[aria-label="搜索手机会话"]')!;
  input.value = '重构';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const rows = dom.window.document.querySelectorAll('button.session');
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain('✳ 重构导出模块');
  expect(scriptErrors()).toEqual([]);
});

/** 输入条在 `#app` 之外，`text(dom)` 取不到，单独查。 */
const composeInput = (dom: JSDOM) =>
  dom.window.document.querySelector<HTMLTextAreaElement>('.compose-input');
const hintOf = (dom: JSDOM) =>
  dom.window.document.querySelector('.compose-hint')?.textContent ?? '';
/** 一个程序空闲、可以正常打字的会话。 */
const idle: Session = {
  ...SESSIONS[1],
  agent: { state: 'idle', kind: null, app: 'claude-code', title: null, msg: null, progress: null }
};
/** 一个正在干活（`working`）的会话——正文该被挡住、Esc 该能按。 */
const working: Session = {
  ...SESSIONS[1],
  agent: { state: 'working', kind: null, app: 'claude-code', title: null, msg: null, progress: 40 }
};
/** 一个等着回答多选提问的会话。 */
const asking: Session = {
  ...SESSIONS[1],
  agent: { state: 'blocked', kind: 'question', app: 'claude-code', title: null, msg: '要拆分还是新建？', progress: null }
};
const keyButton = (dom: JSDOM, key: string) =>
  dom.window.document.querySelector<HTMLButtonElement>(`[data-key="${key}"]`);

it('常用命令可搜索别名；选择只填入草稿，不自动发送', async () => {
  // 🔴 这条守的是「整句缓冲、点发送才写」：`/clear` 误触的代价太高，
  // 而且用户得先看见即将执行的东西。把 onClick 改成直接 sendInput 就会红。
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [idle]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  const terminal = dom.window.document.querySelector('.terminal-frame');
  const depthBefore = dom.window.history.state.depth;
  await clickLabel(dom, '常用命令');
  const sheet = dom.window.document.querySelector<HTMLDialogElement>('.command-sheet')!;
  expect(sheet.open, '命令应该在模态底部弹层中打开').toBe(true);
  expect(dom.window.document.querySelector('.terminal-frame'), '终端作为弹层后方上下文保留').not.toBeNull();
  expect(dom.window.history.state.depth).toBe(depthBefore + 1);
  expect(dom.window.document.querySelectorAll('.command-option')).toHaveLength(16);
  const search = dom.window.document.querySelector<HTMLInputElement>('.command-search')!;
  expect(dom.window.document.activeElement?.id, '浏览命令不自动弹出软键盘').toBe('commands-title');
  search.focus();
  expect(dom.window.document.activeElement).toBe(search);
  search.value = '/cost';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const option = dom.window.document.querySelector<HTMLButtonElement>('.command-option')!;
  expect(dom.window.document.querySelectorAll('.command-option')).toHaveLength(1);
  expect(option.textContent).toContain('/usage');
  expect(option.textContent).toContain('/cost');
  expect(option.classList.contains('command-hit-alias'), '紧凑模式仍能显示命中的别名').toBe(true);
  expect(option.getAttribute('aria-label')).toContain('别名');
  option.click();
  await wait();
  expect(dom.window.document.querySelector('.command-sheet'), '选择后关闭命令弹层').toBeNull();
  expect(dom.window.document.querySelector('.terminal-frame'), '弹层开合不重建终端').toBe(terminal);
  expect(composeInput(dom)?.value, '命令草稿不带回车').toBe('/usage');
  expect(dom.window.document.activeElement).toBe(composeInput(dom));
  expect(
    bridge.calls.filter((c) => c.path.includes('/input')),
    '填入不是发送'
  ).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it('常用命令底部弹层支持浏览器返回关闭与前进恢复，不退出当前会话', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [idle]; } });
  await wait(); await openSession(dom, '检查服务日志');
  const depth = dom.window.history.state.depth;
  await clickLabel(dom, '常用命令');
  expect(dom.window.document.querySelector('.command-sheet')).not.toBeNull();
  dom.window.history.back(); await wait(80);
  expect(dom.window.document.querySelector('.command-sheet')).toBeNull();
  expect(dom.window.document.querySelector('.terminal-frame')).not.toBeNull();
  expect(dom.window.history.state.depth).toBe(depth);
  dom.window.history.forward(); await wait(80);
  expect(dom.window.document.querySelector('.command-sheet')).not.toBeNull();
  expect(dom.window.document.querySelector('.terminal-frame')).not.toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it('常用命令搜索框聚焦时 Escape 关闭弹层，不清空查询', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [idle]; } });
  await wait(); await openSession(dom, '检查服务日志');
  const terminal = dom.window.document.querySelector('.terminal-frame');
  const depth = dom.window.history.state.depth;
  await clickLabel(dom, '常用命令');
  const search = dom.window.document.querySelector<HTMLInputElement>('.command-search')!;
  search.focus(); search.value = '/cost';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const escape = keyboard(dom, search, 'Escape');
  expect(escape.defaultPrevented).toBe(true);
  await wait(80);
  expect(search.value).toBe('/cost');
  expect(dom.window.document.querySelector('.command-sheet')).toBeNull();
  expect(dom.window.document.querySelector('.terminal-frame')).toBe(terminal);
  expect(dom.window.history.state.depth).toBe(depth);
  expect(scriptErrors()).toEqual([]);
});

it('命令替换草稿前先确认；取消保留原文，确认后仍不自动发送', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [idle]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  await type(dom, '先保留这句草稿');
  await clickLabel(dom, '常用命令');
  dom.window.document.querySelector<HTMLButtonElement>('.command-option')!.click();
  await wait();
  expect(dom.window.document.querySelector('[role="alertdialog"]')).not.toBeNull();
  await click(dom, '保留草稿');
  expect(composeInput(dom)?.value).toBe('先保留这句草稿');
  dom.window.document.querySelector<HTMLButtonElement>('.command-option')!.click();
  await wait();
  await click(dom, '替换草稿');
  expect(composeInput(dom)?.value).toMatch(/^\//);
  expect(bridge.calls.filter((call) => call.path.endsWith('/input'))).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it('按键板展开时胶囊行让位，按 Esc 发出的是符号名而不是字节', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [idle]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  await clickLabel(dom, '按键板');
  expect(dom.window.document.querySelector<HTMLElement>('.keypad')?.hidden, '展开后键区要显示').toBe(false);
  expect(
    dom.window.document.querySelector<HTMLElement>('.compose-quick')?.hidden,
    '两行都留着会把画面吃到只剩十几行'
  ).toBe(true);

  keyButton(dom, 'esc')?.click();
  await wait();
  const sent = bridge.calls.filter((c) => c.path.includes('/key'));
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ key: 'esc' });
  // 🔴 手机端只能传符号名：字节由电脑端的白名单决定，这里是那条不变量的第一道证据。
  expect(JSON.stringify(sent[0].body)).not.toContain('\\u001b');
  expect(scriptErrors()).toEqual([]);
});

it('在干活时 Esc 照样能按，而且它就是被高亮的那个', async () => {
  // 键的闸门只看会话在不在，不看程序状态——`working` 时 Esc 的用途就是打断。
  // 把 `resolveKey` 的判定抄成 `resolveInput` 那套（working 拒绝）就会红。
  const { dom } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [working]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  expect(composeInput(dom)?.disabled, '工作中仍可编辑供显式插入使用的草稿').toBe(false);
  expect(composeSend(dom).disabled, '整句提交仍受状态闸门约束').toBe(true);
  await clickLabel(dom, '按键板');
  expect(keyButton(dom, 'esc')?.disabled, '键不受正文闸门影响').toBe(false);
  expect(keyButton(dom, 'esc')?.classList.contains('hot'), 'working 时 Esc 该高亮').toBe(true);
  expect(keyButton(dom, 'ctrl-c')?.classList.contains('hot'), 'Ctrl+C 也是打断').toBe(true);
  expect(keyButton(dom, 'tab')?.classList.contains('hot'), 'Tab 此刻不该抢注意力').toBe(false);
  expect(hintOf(dom)).toContain('Esc');
  expect(scriptErrors()).toEqual([]);
});

it('等你回答时，方向键、数字与回车高亮，提示行说明怎么选', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [asking]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  await clickLabel(dom, '按键板');
  const hot = Array.from(dom.window.document.querySelectorAll<HTMLElement>('.keypad .hot'))
    .map((node) => node.dataset.key)
    .sort();
  expect(hot).toEqual(['1', '2', '3', '4', 'down', 'enter', 'left', 'right', 'up']);
  expect(keyButton(dom, 'esc')?.classList.contains('hot'), '这时候不该提示 Esc').toBe(false);
  expect(hintOf(dom)).toContain('方向键');
  expect(hintOf(dom), '高亮只是提示，不是禁用').not.toContain('不能');

  // 按 2 就是回答这个问题：走键通道，不是正文通道。
  keyButton(dom, '2')?.click();
  await wait();
  const keys = bridge.calls.filter((c) => c.path.includes('/key'));
  expect(keys).toHaveLength(1);
  expect(keys[0].body).toMatchObject({ key: '2' });
  expect(bridge.calls.filter((c) => c.path.includes('/input'))).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it('按键被拒时把电脑给的原因写在提示行', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => {
    b.sessions = [idle];
    b.key = { status: 409, body: { error: 'not-now', message: '终端已断开' } };
  } });
  await wait();
  await openSession(dom, '检查服务日志');
  await clickLabel(dom, '按键板');
  keyButton(dom, 'esc')?.click();
  await wait();
  expect(bridge.calls.filter((c) => c.path.includes('/key')), '被拒也要真的发出去过').toHaveLength(1);
  expect(hintOf(dom)).toContain('终端已断开');
  expect(dom.window.document.querySelector('.compose-hint')?.className).toContain('bad');
  expect(scriptErrors()).toEqual([]);
});

it('工作中可以浏览命令但不能填入；按键板的收起按钮始终可见', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [working]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  await clickLabel(dom, '常用命令');
  const options = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('.command-option'));
  expect(options.length).toBeGreaterThan(0);
  expect(options.every((option) => option.disabled)).toBe(true);
  await clickLabel(dom, '关闭常用命令');

  await clickLabel(dom, '按键板');
  expect(dom.window.document.querySelector<HTMLButtonElement>('[aria-label="收起按键板"]')).not.toBeNull();
  await clickLabel(dom, '收起按键板');
  const keypad = dom.window.document.querySelector<HTMLElement>('.keypad')!;
  expect(keypad.dataset.motionState, '先进入离场状态').toBe('leaving');
  await wait(240);
  expect(keypad.hidden, '离场动画结束后收起').toBe(true);
  expect(dom.window.document.querySelector<HTMLElement>('.compose-quick')?.hidden).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it('系统开启减少动态效果时，按键板立即收起', async () => {
  const { dom } = openPhone({ token: TOKEN, reduceMotion: true, setup: (b) => { b.sessions = [idle]; } });
  await wait();
  await openSession(dom, '检查服务日志');
  await clickLabel(dom, '按键板');
  await clickLabel(dom, '收起按键板');
  expect(dom.window.document.querySelector<HTMLElement>('.keypad')?.hidden).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it.each(['animationend', 'timeout', 'reduced-motion'])('按键板收起后立即回收底部占位：%s', async finish => {
  const { dom } = openPhone({ token: TOKEN, reduceMotion: finish === 'reduced-motion', setup: b => { b.sessions = [idle]; } });
  await wait(); await openSession(dom, '检查服务日志');
  const doc = dom.window.document;
  const keypad = doc.querySelector<HTMLElement>('.keypad')!;
  const composer = doc.querySelector<HTMLElement>('#compose')!;
  // jsdom 没有布局：这里只模拟隐藏前后的尺寸，真实几何由浏览器用例验证。
  Object.defineProperty(composer, 'offsetHeight', { get: () => keypad.hidden ? 64 : 280 });
  doc.querySelector<HTMLButtonElement>('.keytoggle')!.click();
  expect(doc.documentElement.style.getPropertyValue('--compose-h')).toBe('280px');
  const timers = vi.spyOn(dom.window, 'setTimeout');
  doc.querySelector<HTMLButtonElement>('.keypad-close')!.click();
  if (finish === 'animationend') {
    const event = new dom.window.Event('animationend', { bubbles: true });
    Object.defineProperty(event, 'animationName', { value: 'key-hide' });
    keypad.dispatchEvent(event);
  } else if (finish === 'timeout') {
    const callback = timers.mock.calls.find(([, ms]) => ms === 220)?.[0];
    expect(callback).toBeTypeOf('function');
    (callback as () => void)();
  }
  // 同步断言，不让下一轮状态刷新替关闭逻辑修正占位。
  expect(keypad.hidden).toBe(true);
  expect(keypad.dataset.motionState).toBeUndefined();
  expect(doc.documentElement.style.getPropertyValue('--compose-h')).toBe('64px');
  expect(scriptErrors()).toEqual([]);
});

it('快速重新打开按键板时，旧动画和关闭回调不会误关新面板或丢草稿', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = [idle]; } });
  await wait(); await openSession(dom, '检查服务日志');
  const doc = dom.window.document;
  const field = composeInput(dom)!;
  field.focus(); field.value = '保留这份草稿'; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const keypad = doc.querySelector<HTMLElement>('.keypad')!;
  const toggle = doc.querySelector<HTMLButtonElement>('.keytoggle')!;
  const close = doc.querySelector<HTMLButtonElement>('.keypad-close')!;
  const animation = (name: string) => {
    const event = new dom.window.Event('animationend', { bubbles: true });
    Object.defineProperty(event, 'animationName', { value: name }); keypad.dispatchEvent(event);
  };
  toggle.click();
  const timers = vi.spyOn(dom.window, 'setTimeout');
  close.click();
  const oldClose = timers.mock.calls.find(([, ms]) => ms === 220)![0] as () => void;
  animation('key-reveal');
  expect(keypad.hidden, '迟到的展开事件不能结束收起动画').toBe(false);
  toggle.click(); oldClose(); animation('key-hide');
  expect(keypad.hidden).toBe(false);
  expect(keypad.dataset.motionState).toBe('entering');
  close.click(); oldClose();
  expect(keypad.hidden, '上一轮兜底回调不能提前结束本轮关闭').toBe(false);
  animation('key-hide');
  expect(keypad.hidden).toBe(true);
  expect(field.value).toBe('保留这份草稿');
  expect(doc.activeElement).not.toBe(field);
  expect(scriptErrors()).toEqual([]);
});

it('审批是独立视图，离线时无法提交，恢复后仍停在审批视图', async () => {
  const {dom,bridge}=openPhone({token:TOKEN,setup:b=>{b.sessions=SESSIONS;}});
  await wait();await openSession(dom,'编译 NC 补丁');
  expect(dom.window.document.querySelector('.terminal-frame')).not.toBeNull();
  expect(dom.window.document.querySelector('.approval')).toBeNull();
  await clickLabel(dom,'查看待审批操作');
  expect(dom.window.document.querySelector('.approval')).not.toBeNull();
  bridge.offline=true;await wait(100);
  expect(buttons(dom).find(b=>b.textContent==='确认当前选项')?.disabled).toBe(true);
  expect(buttons(dom).find(b=>b.textContent==='拒绝')?.disabled).toBe(true);
  expect(bridge.calls.filter(c=>c.path.endsWith('/approval'))).toHaveLength(0);
  bridge.offline=false;await wait(100);
  expect(dom.window.document.querySelector('.approval')).not.toBeNull();
  expect(dom.window.document.querySelector('.connection-status')?.classList.contains('motion-state-enter'), '恢复连接应有一次明确反馈').toBe(true);
  expect(buttons(dom).find(b=>b.textContent==='确认当前选项')?.disabled).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

it('退出需要确认；取消不请求接口并把焦点还给退出按钮', async () => {
  const {dom,bridge}=openPhone({token:TOKEN});await wait();
  await clickLabel(dom,'查看当前连接');await click(dom,'退出此设备');
  expect(dom.window.document.querySelector('[role="alertdialog"]')).not.toBeNull();
  expect(bridge.calls.some(c=>c.path==='/api/device/logout')).toBe(false);
  await click(dom,'保留连接');
  expect(dom.window.document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(dom.window.document.activeElement?.textContent).toContain('退出此设备');
  await click(dom,'退出此设备');await click(dom,'确认退出');
  expect(bridge.calls.filter(c=>c.path==='/api/device/logout')).toHaveLength(1);
  expect(dom.window.localStorage.getItem(KEY)).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("扫码进入：核对电脑与权限 → 确认连接 → 进入会话页，地址栏里的配对码被抹掉", async () => {
  const { dom, bridge } = openPhone({ url: `${LAN}pair/#code=the-code` });
  await wait();
  expect(text(dom)).toContain("连接到这台电脑");
  expect(text(dom)).toContain("DESKTOP-7F3K2");
  expect(text(dom)).toContain("输入、按键、审批、管理会话与上传文件");

  await click(dom, "确认连接");
  const pair = bridge.calls.find((call) => call.path === "/api/pair");
  expect(pair).toMatchObject({ method: "POST", body: { code: "the-code" } });
  // 配对请求不带令牌：那时还没有令牌，身份全在码里。
  expect(pair?.auth).toBeUndefined();
  expect(text(dom)).toContain("会话");
  expect(text(dom)).toContain("暂无会话");
  expect(dom.window.localStorage.getItem(KEY)).toBe(TOKEN);
  expect(dom.window.location.hash).toBe("");
  // 之后的状态请求带着令牌。
  expect(bridge.calls.filter((call) => call.path === "/api/state").every((call) => call.auth === `Bearer ${TOKEN}`)).toBe(true);
  expect(errors).toEqual([]);
});

it("只读权限的配对页如实说明仅可查看", async () => {
  const { dom } = openPhone({ url: `${LAN}pair/#code=c`, setup: (bridge) => { bridge.permission = "read"; } });
  await wait();
  expect(text(dom)).toContain("只读，不允许写入或管理会话");
  expect(errors).toEqual([]);
});

it("微信内置浏览器收到异常配对响应时显示重试，不会留在加载页", async () => {
  const { dom } = openPhone({
    url: LAN + "pair/#code=the-code",
    setup: (bridge) => { bridge.pairInfoResponse = null; },
    beforeBoot: (win) => {
      Object.defineProperty(win.navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) MicroMessenger/8.0.50"
      });
    }
  });
  await wait();
  expect(text(dom)).toContain("联系不上电脑");
  expect(text(dom)).toContain("重试");
  expect(text(dom)).not.toContain("正在连接电脑");
  expect(scriptErrors()).toEqual([]);
});

it("iPhone 微信里打开配对页时说明如何切换到 Safari", async () => {
  const { dom } = openPhone({
    url: LAN + "pair/#code=the-code",
    beforeBoot: (win) => {
      Object.defineProperty(win.navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) MicroMessenger/8.0.50"
      });
    }
  });
  await wait();
  expect(text(dom)).toContain("在 Safari 中打开");
  expect(scriptErrors()).toEqual([]);
});

it("没有配对码也没有令牌：请用户从电脑扫码，一个请求都不发", async () => {
  const { dom, bridge } = openPhone();
  await wait();
  expect(text(dom)).toContain("请从电脑扫码打开");
  expect(bridge.calls).toEqual([]);
  expect(errors).toEqual([]);
});

it("已配对的手机直接打开就是会话页；进「当前连接」再返回，轮询不会把页面顶回去", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN });
  await wait();
  expect(text(dom)).toContain("会话");
  await clickLabel(dom, "查看当前连接");
  expect(text(dom)).toContain("当前连接");
  expect(text(dom)).toContain("iPhone · Safari");
  // 在这一页停一会儿：状态轮询跑了好几轮，页面应当原地不动。
  await wait(150);
  expect(text(dom)).toContain("当前连接");
  expect(bridge.calls.filter((call) => call.path === "/api/state").length).toBeGreaterThan(2);
  await clickLabel(dom, "返回会话列表");
  expect(text(dom)).toContain("会话");
  expect(errors).toEqual([]);
});

const DESK_STEPS = [
  { id: 2, timeMs: 1_797_000_000_000, app: "EXCEL.EXE", title: "点击「保存」", note: "画面变了", ok: true, hasImage: true },
  { id: 1, timeMs: 1_796_999_990_000, app: "EXCEL.EXE", title: "按 ctrl+s", note: "画面没变，可能没生效", ok: false, hasImage: false }
];
const DESK_NOW = { app: "EXCEL.EXE", title: "点击「保存」", active: true, running: false };

it("电脑操作：列表上有提示，点进去看步骤和截图，确认后才停止", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.desktop = DESK_NOW; b.desk.steps = DESK_STEPS; } });
  await wait();
  const strip = dom.window.document.querySelector<HTMLButtonElement>(".desk-strip")!;
  expect(strip.hidden).toBe(false);
  expect(strip.textContent).toBe("AI 正在操作电脑EXCEL：点击「保存」");
  strip.click();
  await wait();
  expect(text(dom)).toContain("按 ctrl+s");
  expect(dom.window.document.querySelectorAll(".desk-list small.bad")).toHaveLength(1);
  expect(dom.window.document.querySelector(".desk-shot img")?.getAttribute("src")).toBe("data:image/jpeg;base64,AQID");
  await clickLabel(dom, "放大截图：点击「保存」");
  const zoom = dom.window.document.querySelector<HTMLElement>(".desk-zoom")!;
  zoom.click();
  await wait();
  expect(dom.window.document.querySelector(".desk-zoom")).toBeNull();
  await click(dom, "停止 AI 操作电脑");
  expect(bridge.calls.some((call) => call.path === "/api/desktop/stop")).toBe(false);
  await click(dom, "停止");
  await wait();
  expect(bridge.calls.find((call) => call.path === "/api/desktop/stop")).toMatchObject({ method: "POST", auth: `Bearer ${TOKEN}` });
  expect(dom.window.document.querySelector(".exit-dialog")).toBeNull();
  expect(text(dom)).toContain("AI 已停止操作电脑");
  await clickLabel(dom, "返回会话列表");
  await wait();
  expect(dom.window.document.querySelector(".session-list")).not.toBeNull();
  expect(errors).toEqual([]);
});

it("电脑操作：没有操作时不提示；只有查看权限的手机没有停止按钮", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.permission = "read"; b.desk.steps = DESK_STEPS; } });
  await wait();
  const strip = dom.window.document.querySelector<HTMLButtonElement>(".desk-strip")!;
  expect(strip.hidden).toBe(true);
  bridge.desktop = { ...DESK_NOW, active: false };
  await wait(150);
  expect(strip.hidden).toBe(false);
  expect(strip.textContent).toContain("AI 刚才操作过电脑");
  strip.click();
  await wait();
  expect(text(dom)).toContain("请在电脑上停止");
  expect(dom.window.document.querySelector(".desk-foot button")).toBeNull();
  expect(errors).toEqual([]);
});

it("退出：带上令牌请求注销，清掉本机令牌，停在「已退出此设备」", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN });
  await wait();
  await clickLabel(dom, "查看当前连接");
  await click(dom, "退出此设备");
  await click(dom, "确认退出");
  const logout = bridge.calls.find((call) => call.path === "/api/device/logout");
  expect(logout).toMatchObject({ method: "POST", auth: `Bearer ${TOKEN}` });
  expect(dom.window.localStorage.getItem(KEY)).toBeNull();
  expect(text(dom)).toContain("已退出此设备");
  expect(errors).toEqual([]);
});

it("联系不上电脑：说明情况并给出重试；恢复后重试能进会话页", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.offline = true; } });
  await wait();
  expect(text(dom)).toContain("联系不上电脑");
  bridge.offline = false;
  await click(dom, "重试");
  expect(text(dom)).toContain("会话");
  expect(errors).toEqual([]);
});

it("打开时令牌已失效（被撤销或过期）：清掉令牌、说明是设备被断开，不再反复请求", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.stateStatus = 401; } });
  await wait();
  expect(text(dom)).toContain("此设备已断开");
  expect(text(dom)).toContain("已在电脑端被撤销");
  expect(dom.window.localStorage.getItem(KEY)).toBeNull();
  const seen = bridge.calls.length;
  await wait(120);
  expect(bridge.calls.length).toBe(seen);
  expect(errors).toEqual([]);
});

it("页面开着的时候被撤销：下一轮状态就说明断开，并停止轮询", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN });
  await wait();
  expect(text(dom)).toContain("会话");
  bridge.stateStatus = 401;
  await wait(150);
  expect(text(dom)).toContain("此设备已断开");
  expect(dom.window.localStorage.getItem(KEY)).toBeNull();
  const seen = bridge.calls.length;
  await wait(120);
  expect(bridge.calls.length).toBe(seen);
  expect(errors).toEqual([]);
});

it("令牌失效但地址栏里带着新码：直接接着配对，不用先看到断开页", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, url: `${LAN}pair/#code=fresh`, setup: (b) => { b.stateStatus = 401; } });
  await wait();
  expect(text(dom)).toContain("连接到这台电脑");
  expect(dom.window.localStorage.getItem(KEY)).toBeNull();
  expect(bridge.calls.some((call) => call.path.startsWith("/api/pair/info"))).toBe(true);
  expect(errors).toEqual([]);
});

it("配对页问「这是哪台电脑」时把码带上：电脑只对拿着当前码的人报主机名", async () => {
  const { dom, bridge } = openPhone({ url: `${LAN}pair/#code=fresh` });
  await wait();
  expect(text(dom)).toContain("DESKTOP-7F3K2");
  const asked = bridge.calls.find((call) => call.path.startsWith("/api/pair/info"));
  expect(asked?.path).toBe("/api/pair/info?code=fresh");
  expect(scriptErrors()).toEqual([]);
});

it("码不对或已过期（电脑回空主机名）：确认页不出现空白，写「这台电脑」", async () => {
  const { dom } = openPhone({
    url: `${LAN}pair/#code=stale`,
    setup: (bridge) => {
      bridge.pairInfoName = "";
    }
  });
  await wait();
  const name = dom.window.document.querySelector(".computer b");
  expect(name?.textContent).toBe("这台电脑");
  expect(scriptErrors()).toEqual([]);
});

it("已经配对过的手机又扫了一次：令牌有效就直接进会话页，并抹掉地址栏里的码", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, url: `${LAN}pair/#code=another` });
  await wait();
  expect(text(dom)).toContain("会话");
  expect(dom.window.location.hash).toBe("");
  expect(bridge.calls.some((call) => call.path === "/api/pair")).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

// ── 外网入口 → 局域网直连的切换（方案 §十四）──────────────────────

it("经外网入口连着、电脑开了直连：给出「切换到直连」；点切换就申请交接票并跳去局域网地址", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
    }
  });
  await wait();
  await clickLabel(dom,"查看当前连接");
  expect(text(dom)).toContain("手机与电脑需在同一 Wi-Fi");
  expect(text(dom)).toContain("已连接");
  expect(dom.window.document.querySelector('.connection-label')?.textContent).toMatch(/^已连接(?: · \d+ms)?$/);
  expect(navigated()).toBe(false);

  await click(dom, "切换为同一网络直连");
  const handoff = bridge.calls.find((call) => call.path === "/api/handoff");
  expect(handoff).toMatchObject({ method: "POST", auth: `Bearer ${TOKEN}` });
  // 跳去哪个地址由 core.js 的 handoffUrl 拼（那边单测）；这里只确认页面确实导航了。
  expect(navigated()).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it("点了「切换为同一网络直连」但导航没发生：按钮不能就此永久卡在「正在切换」", async () => {
  // jsdom 不实现页面跳转，点完之后页面留在原地——这正是真机上「assign 被浏览器拦掉」的等价现场
  // （HTTPS 外网页跳 HTTP 直连地址、PWA 独立窗口、或直连地址根本打不开时按了返回）。
  const { dom, bridge } = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
    }
  });
  await wait();
  await clickLabel(dom, "查看当前连接");
  const handoff = () => dom.window.document.querySelector<HTMLButtonElement>('[data-focus="handoff"]')!;
  const requests = () => bridge.calls.filter((call) => call.path === "/api/handoff").length;
  expect(handoff().disabled).toBe(false);

  await click(dom, "切换为同一网络直连");
  expect(navigated()).toBe(true);
  expect(requests()).toBe(1);
  await wait(1600);

  // 跳转没发生就必须自己收尾：留着一个永不清空的 pending，按钮会永久 disabled，
  // 之后每次点击都在 `startHandoff` 开头静默 return——用户只能刷新页面才好。
  expect(handoff().disabled).toBe(false);
  await click(dom, "重试直连");
  expect(requests()).toBe(2);
  expect(scriptErrors()).toEqual([]);
});

it("从 bfcache 回到页面时，跳转前留下的「正在切换」不能把按钮锁死", async () => {
  // 真机最常见的一种：跳到直连地址打不开（不在同一 Wi-Fi / 网卡挑错），用户按返回，
  // 浏览器从 bfcache 恢复这一页——不重跑 boot、不重跑 show，pending 还挂在原处。
  const { dom, bridge } = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
    }
  });
  await wait();
  await clickLabel(dom, "查看当前连接");
  const handoff = () => dom.window.document.querySelector<HTMLButtonElement>('[data-focus="handoff"]')!;
  await click(dom, "切换为同一网络直连");
  expect(handoff().disabled).toBe(true);

  const pageShow = new dom.window.Event("pageshow");
  Object.defineProperty(pageShow, "persisted", { value: true });
  dom.window.dispatchEvent(pageShow);
  await wait();

  expect(handoff().disabled).toBe(false);
  await click(dom, "切换为同一网络直连");
  expect(bridge.calls.filter((call) => call.path === "/api/handoff").length).toBe(2);
  expect(scriptErrors()).toEqual([]);
});

it("电脑没开直连、或手机本来就在直连上：不画切换卡片", async () => {
  const off = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
      b.lanUrls = null;
    }
  });
  await wait();
  await clickLabel(off.dom,"查看当前连接");
  expect(text(off.dom)).toContain("外网连接");
  expect(text(off.dom)).not.toContain("切换为同一网络直连");
  expect(off.bridge.calls.some((call) => call.path === "/api/handoff")).toBe(false);

  const lan = openPhone({ token: TOKEN });
  await wait();
  await clickLabel(lan.dom, "查看当前连接");
  expect(text(lan.dom)).not.toContain("切换为同一网络直连");
  expect(text(lan.dom)).toContain("直连");
  expect(scriptErrors()).toEqual([]);
});

it("电脑中途关掉直连：下一轮状态之后卡片消失", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
    }
  });
  await wait();
  await clickLabel(dom,"查看当前连接");
  expect(text(dom)).toContain("切换为同一网络直连");
  bridge.lanUrls = null;
  await wait(150);
  expect(text(dom)).not.toContain("切换为同一网络直连");
  expect(scriptErrors()).toEqual([]);
});

it("带着交接票打开局域网地址：凭票领令牌，直接进会话页，地址栏里的票被抹掉", async () => {
  const { dom, bridge } = openPhone({ url: `${LAN}pair/#handoff=${TICKET}` });
  await wait();
  const redeem = bridge.calls.find((call) => call.path === "/api/lan-handoff");
  expect(redeem).toMatchObject({ method: "POST", body: { ticket: TICKET } });
  // 票本身就是凭证：这个请求不带令牌。
  expect(redeem?.auth).toBeUndefined();
  expect(text(dom)).toContain("会话");
  expect(text(dom)).toContain("直连");
  expect(dom.window.localStorage.getItem(KEY)).toBe(TOKEN);
  expect(dom.window.location.hash).toBe("");
  await clickLabel(dom, "查看当前连接");
  expect(text(dom)).toContain("同一网络直连");
  expect(scriptErrors()).toEqual([]);
});

it("交接票过期：说清楚原因，不提供「重试」（再交同一张票没有意义）；网络抖动才给重试", async () => {
  const expired = openPhone({ url: `${LAN}pair/#handoff=${TICKET}`, setup: (b) => { b.redeemStatus = 410; } });
  await wait();
  expect(text(expired.dom)).toContain("无法切换到直连");
  expect(text(expired.dom)).toContain("已过期");
  expect(buttons(expired.dom).map((button) => button.textContent)).not.toContain("重试");
  expect(expired.dom.window.localStorage.getItem(KEY)).toBeNull();
  expect(expired.bridge.calls.filter((call) => call.path === "/api/lan-handoff")).toHaveLength(1);

  const flaky = openPhone({ url: `${LAN}pair/#handoff=${TICKET}`, setup: (b) => { b.offline = true; } });
  await wait();
  expect(text(flaky.dom)).toContain("无法切换到直连");
  flaky.bridge.offline = false;
  await click(flaky.dom, "重试");
  expect(text(flaky.dom)).toContain("会话");
  expect(scriptErrors()).toEqual([]);
});

it("切换没成功：原因写在卡片下面，按钮恢复、还能再试", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
      b.handoffStatus = 409;
    }
  });
  await wait();
  await clickLabel(dom,"查看当前连接");
  await click(dom, "切换为同一网络直连");
  expect(text(dom)).toContain("没有开启「允许同一网络直连」");
  expect(navigated()).toBe(false);
  expect(buttons(dom).map((button) => button.textContent)).toContain("重试直连");

  bridge.handoffStatus = 200;
  await click(dom, "重试直连");
  expect(navigated()).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it("点切换时外网那侧的令牌已失效：显示「此设备已断开」，不跳转", async () => {
  const { dom } = openPhone({
    token: TOKEN,
    url: TUNNEL,
    setup: (b) => {
      b.entry = "tunnel";
      b.handoffStatus = 401;
    }
  });
  await wait();
  await clickLabel(dom,"查看当前连接");
  await click(dom, "切换为同一网络直连");
  expect(text(dom)).toContain("此设备已断开");
  expect(dom.window.localStorage.getItem(KEY)).toBeNull();
  expect(navigated()).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

// ── 会话列表与会话页（只读的会话记录）──────────────────────────────

it("会话列表：电脑上开着的每个终端一行——名字、服务器与目录、它此刻的状态", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = [
        ...SESSIONS,
        { id: "t3", label: "断了的标签", server: "跳板机", cwd: null, connected: false, agent: null },
        { id: "t4", label: "普通 shell", server: "本机", cwd: "/home/dev", connected: true, agent: null }
      ];
    }
  });
  await wait();
  const page = text(dom);
  expect(page).toContain("4 个");
  expect(page).toContain("编译 NC 补丁");
  expect(page).toContain("公司开发服务器");
  expect(page).toContain("/workspace/nc");
  expect(page).toContain("等你确认权限");
  expect(page).toContain("检查服务日志");
  expect(page).toContain("处理中 40%");
  expect(page).toContain("连接已断开");
  expect(page).toContain("程序状态未知");
  expect(page).not.toContain("暂无会话");
  // 列表页只问状态，不读任何记录。
  expect(bridge.calls.some((call) => call.path === "/api/state")).toBe(true);
  expect(transcriptCalls(bridge)).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it("点开一个会话：带着令牌读记录，画出目录、发言、回复与状态卡；之后每轮带着版本号来问", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = SESSIONS;
      b.transcript = (_id, known) =>
        known === REV ? { status: 200, body: { status: "unchanged" } } : ready(REV, [FIRST_TURN]);
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await click(dom, "记录");

  const first = transcriptCalls(bridge)[0];
  expect(first).toMatchObject({ method: "GET", auth: `Bearer ${TOKEN}` });
  expect(first.path).toBe("/api/sessions/t1/transcript");
  const page = text(dom);
  expect(page).toContain("/workspace/nc");
  expect(page).toContain(FIRST_TURN.prompt);
  expect(page).toContain(FIRST_TURN.reply);
  expect(buttons(dom).find(button => button.getAttribute('aria-label') === '查看待审批操作')?.textContent).toContain("待审批 1");
  await clickLabel(dom,"查看待审批操作");
  expect(text(dom)).toContain("查看本次变更的文件摘要");
  await clickLabel(dom,"查看会话记录");
  // 权限确认现在由审批卡承接（不再只是一句「请到电脑前确认」）。
  expect(dom.window.document.querySelector('[aria-label="查看待审批操作"]')).not.toBeNull();
  expect(page).toContain("提问于 ");
  expect(page).not.toContain("正在读取会话记录");

  await wait(120);
  const calls = transcriptCalls(bridge);
  expect(calls[calls.length - 1]?.path).toBe(`/api/sessions/t1/transcript?known=${encodeURIComponent(REV)}`);
  // 没变就不重画：用户选中的文字、滚动位置都还在。
  const bubble = dom.window.document.querySelector(".bubble");
  await wait(120);
  expect(dom.window.document.querySelector(".bubble")).toBe(bubble);
  expect(scriptErrors()).toEqual([]);
});

it("记录长了就往后接：新的一轮接在后面，看过的不挪位；最后一轮的回复边做边长就跟着更新", async () => {
  let rev = REV;
  let answer = ready(REV, [FIRST_TURN]);
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = SESSIONS;
      b.transcript = (_id, known) =>
        known === rev ? { status: 200, body: { status: "unchanged" } } : answer;
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await click(dom, "记录");
  expect(text(dom)).toContain(FIRST_TURN.reply);

  // 远端多了一轮：这一轮还没有文字回复、带着两张图片。
  rev = "6ba7b810-9dad-11d1-80b4-00c04fd430c8:900:4000";
  answer = ready(rev, [FIRST_TURN, SECOND_TURN]);
  await wait(120);
  let page = text(dom);
  expect(page.indexOf(FIRST_TURN.prompt)).toBeLessThan(page.indexOf(SECOND_TURN.prompt));
  expect(page).toContain("2 张图片");
  expect(page).toContain("这一轮还没有文字回复");
  const calls = transcriptCalls(bridge);
  // 增量拉取：手里那份（旧的 `rev`）被原样带回去要过一次。这里**不锁「最后一条」**——
  // 记录的轮询在用例里被压到 20 毫秒一轮，等 120 毫秒会跑好几轮，最后一条是哪一轮
  // 取决于事件循环怎么排，锁死了就是一条随机红的断言。
  expect(calls.map((call) => call.path)).toContain(
    `/api/sessions/t1/transcript?known=${encodeURIComponent(REV)}`
  );

  // 最后一轮的回复长出来了：换掉那一轮，前面的原样。
  rev = "6ba7b810-9dad-11d1-80b4-00c04fd430c8:1500:4000";
  answer = ready(rev, [FIRST_TURN, { ...SECOND_TURN, reply: "迁移脚本没有问题。", clipped: true }], true);
  await wait(120);
  page = text(dom);
  expect(page).toContain("迁移脚本没有问题。");
  expect(page).not.toContain("这一轮还没有文字回复");
  expect(page).toContain("内容较长");
  expect(page).toContain("仅显示最近记录");
  expect(page.split(FIRST_TURN.prompt)).toHaveLength(2);
  expect(scriptErrors()).toEqual([]);
});

it("远端换了新会话（比如在终端里 /clear 过）：不接着旧的，整份换成新的", async () => {
  let rev = REV;
  let answer = ready(REV, [FIRST_TURN]);
  const { dom } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = SESSIONS;
      b.transcript = (_id, known) =>
        known === rev ? { status: 200, body: { status: "unchanged" } } : answer;
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await click(dom, "记录");
  expect(text(dom)).toContain(FIRST_TURN.prompt);

  rev = "11111111-2222-3333-4444-555555555555:120:9000";
  answer = ready(rev, [SECOND_TURN]);
  await wait(120);
  expect(text(dom)).not.toContain(FIRST_TURN.prompt);
  expect(text(dom)).toContain(SECOND_TURN.prompt);
  expect(scriptErrors()).toEqual([]);
});

it("读不到记录时各说各的：还不知道目录、目录下没有记录、记录目录不让读、服务器连不上", async () => {
  const noCwd = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = [{ id: "t9", label: "新开的终端", server: "开发机", cwd: null, connected: true, agent: null }];
      b.transcript = () => ({ status: 200, body: { status: "unavailable", reason: "no-cwd" } });
    }
  });
  await wait();
  await openSession(noCwd.dom, "新开的终端");
  await click(noCwd.dom, "记录");
  expect(text(noCwd.dom)).toContain("还不知道这个终端的工作目录");
  expect(text(noCwd.dom)).not.toContain("正在读取会话记录");

  const notFound = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = [{ id: "t8", label: "普通 shell", server: "开发机", cwd: "/home/dev", connected: true, agent: null }];
      b.transcript = () => ({ status: 200, body: { status: "unavailable", reason: "not-found" } });
    }
  });
  await wait();
  await openSession(notFound.dom, "普通 shell");
  await click(notFound.dom, "记录");
  expect(text(notFound.dom)).toContain("这个目录下还没有 Claude Code 的会话记录");
  // 没有状态可转述时不出状态卡。
  expect(notFound.dom.window.document.querySelector(".status")).toBeNull();

  // 这台机器上 Claude Code 以另一个账号运行、projects 700：重试不会好，不能承诺自动重试。
  const denied = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = [{ id: "t7", label: "服务账号终端", server: "开发机", cwd: null, connected: true, agent: null }];
      b.transcript = () => ({ status: 200, body: { status: "unavailable", reason: "denied" } });
    }
  });
  await wait();
  await openSession(denied.dom, "服务账号终端");
  await click(denied.dom, "记录");
  const deniedPage = text(denied.dom);
  expect(deniedPage).toContain("不允许读取");
  expect(deniedPage).not.toContain("稍后会自动重试");

  const unreachable = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = SESSIONS;
      b.transcript = () => ({
        status: 502,
        body: { error: "remote-unavailable", message: "暂时读不到这台服务器上的会话记录" }
      });
    }
  });
  await wait();
  await openSession(unreachable.dom, "编译 NC 补丁");
  await click(unreachable.dom, "记录");
  const page = text(unreachable.dom);
  expect(page).toContain("暂时读不到这台服务器上的会话记录");
  // 🔴 SFTP 错误原文不再回手机（可能含远端路径与用户名），页面上不该出现它。
  expect(page).not.toContain("未找到 SSH 连接");
  expect(scriptErrors()).toEqual([]);
});

it("返回列表后不再读记录；终端在电脑上被关掉后，会话页自己回到列表", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = SESSIONS; } });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await click(dom, "记录");
  expect(transcriptCalls(bridge).length).toBeGreaterThan(0);
  await clickLabel(dom, "返回会话列表");
  expect(text(dom)).toContain("会话");
  const seen = transcriptCalls(bridge).length;
  await wait(120);
  expect(transcriptCalls(bridge).length).toBe(seen);

  await openSession(dom, "编译 NC 补丁");
  await click(dom, "记录");
  expect(text(dom)).toContain(FIRST_TURN.prompt);
  bridge.sessions = [SESSIONS[1]];
  bridge.transcript = () => ({ status: 404, body: { error: "session-not-found", message: "这个会话已经不在了" } });
  await wait(150);
  const page = text(dom);
  expect(page).toContain("会话");
  expect(page).not.toContain(FIRST_TURN.prompt);
  expect(page).toContain("检查服务日志");
  expect(scriptErrors()).toEqual([]);
});

it("支持视图过渡时只保留一份可交互页面，并按方向播放进出场快照", async () => {
  const { dom, viewTransitionCalls, finishViewTransitions } = openPhone({
    token: TOKEN,
    viewTransition: true,
    setup: (bridge) => { bridge.sessions = SESSIONS; }
  });
  await wait();
  viewTransitionCalls.length = 0;
  await openSession(dom, "编译 NC 补丁");
  expect(viewTransitionCalls).toEqual(["forward"]);
  expect(dom.window.document.querySelectorAll("#app > .screen")).toHaveLength(1);
  expect(dom.window.document.querySelector(".session-list")).toBeNull();

  await clickLabel(dom, "返回会话列表");
  expect(viewTransitionCalls).toEqual(["forward", "back"]);
  expect(dom.window.document.querySelectorAll("#app > .screen")).toHaveLength(1);
  expect(dom.window.document.querySelector(".message-list")).toBeNull();
  expect(text(dom)).not.toContain(FIRST_TURN.prompt);
  expect(scriptErrors()).toEqual([]);

  finishViewTransitions[finishViewTransitions.length - 1]?.();
  await wait(0);
  expect(dom.window.document.getElementById("app")?.classList.contains("view-transition-active")).toBe(false);
});

it('异步视图过渡提交后填充初次会话列表，同指纹轮询和返回列表都不会留下空容器', async () => {
  const { dom, bridge, viewTransitionCalls } = openPhone({
    token: TOKEN, viewTransition: 'deferred', setup: b => { b.sessions = SESSIONS; }
  });
  await wait();
  expect(viewTransitionCalls.length, '必须经过异步视图更新回调').toBeGreaterThan(0);
  const list = dom.window.document.querySelector('.session-list');
  expect(list?.querySelectorAll('button.session')).toHaveLength(2);
  const polls = bridge.calls.filter(call => call.path === '/api/state').length;
  await wait(100);
  expect(bridge.calls.filter(call => call.path === '/api/state').length).toBeGreaterThan(polls);
  expect(dom.window.document.querySelector('.session-list')?.querySelectorAll('button.session')).toHaveLength(2);
  await openSession(dom, '编译 NC 补丁');await clickLabel(dom, '返回会话列表');
  expect(dom.window.document.querySelector('.session-list')?.querySelectorAll('button.session')).toHaveLength(2);
  expect(scriptErrors()).toEqual([]);
});

it("会话在等权限确认：显示要确认的事与两个按钮，点「允许一次」提交 allow", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = SESSIONS;
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await clickLabel(dom,"查看待审批操作");

  expect(text(dom)).toContain("操作确认");
  expect(text(dom)).toContain(SESSIONS[0].agent!.msg!);
  // 只是打开页面不该提交任何东西。
  expect(bridge.calls.filter((call) => call.path.includes("/approval"))).toHaveLength(0);

  await click(dom, "确认当前选项");
  const sent = bridge.calls.filter((call) => call.path === "/api/sessions/t1/approval");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    method: "POST",
    auth: `Bearer ${TOKEN}`,
    body: { action: "allow", approvalId: "approval-A" }
  });
  expect(text(dom)).toContain("已确认当前选项");
  expect(scriptErrors()).toEqual([]);
});

it("审批页能核对当前画面再返回，核对过程不提交审批", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "编译 NC 补丁");
  await clickLabel(dom, "查看待审批操作");
  const confirm = buttons(dom).find(button => button.textContent === "确认当前选项")!;
  const scope = dom.window.document.getElementById(confirm.getAttribute("aria-describedby") ?? "");
  expect(scope?.textContent).toContain("高亮选项");
  await click(dom, "查看当前画面");
  expect(dom.window.document.querySelector(".terminal-frame")).not.toBeNull();
  await clickLabel(dom, "查看待审批操作");
  expect(dom.window.document.querySelector("#approval-title")?.textContent).toContain("操作确认");
  expect(bridge.calls.filter(call => call.path.endsWith("/approval"))).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it("点「拒绝」提交 deny", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = SESSIONS;
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await clickLabel(dom,"查看待审批操作");
  await click(dom, "拒绝");

  const sent = bridge.calls.filter((call) => call.path === "/api/sessions/t1/approval");
  expect(sent[0]).toMatchObject({ body: { action: "deny", approvalId: "approval-A" } });
  expect(text(dom)).toContain("已拒绝本次操作");
  expect(scriptErrors()).toEqual([]);
});

it("只读权限：两个按钮都不可用，并说明要在电脑上处理", async () => {
  const { dom } = openPhone({
    token: TOKEN,
    setup: (bridge) => {
      bridge.permission = "read";
      bridge.sessions = SESSIONS;
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await clickLabel(dom,"查看待审批操作");

  expect(text(dom)).toContain("只读设备，请在电脑上审批");
  const allow = buttons(dom).find((button) => button.textContent === "确认当前选项") as
    | HTMLButtonElement
    | undefined;
  const deny = buttons(dom).find((button) => button.textContent === "拒绝") as
    | HTMLButtonElement
    | undefined;
  expect(allow?.disabled).toBe(true);
  expect(deny?.disabled).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it("提交时电脑说「已经结束了」：把电脑给的原因显示在审批卡上", async () => {
  const { dom } = openPhone({
    token: TOKEN,
    setup: (bridge) => {
      bridge.sessions = SESSIONS;
      bridge.approval = {
        status: 409,
        body: { error: "not-waiting", message: "这个终端已经断开，请在电脑上确认" }
      };
    }
  });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await clickLabel(dom,"查看待审批操作");
  await click(dom, "确认当前选项");

  expect(text(dom)).toContain("这个终端已经断开，请在电脑上确认");
  expect(scriptErrors()).toEqual([]);
});

it('审批结果保留原操作，电脑恢复工作后出现的新请求可以继续审批', async () => {
  const {dom,bridge}=openPhone({token:TOKEN,setup:b=>{b.sessions=SESSIONS;}});
  await wait();await openSession(dom,'编译 NC 补丁');
  // 审批提交会带「手里那一帧」的编号。切到审批页后终端就不再加载，所以必须等首帧
  // 真的画出来再切——CI 满负载时固定 60ms 不够，`since` 会一路缺失（真机只是回整帧）。
  await until(()=>!!dom.window.document.querySelector('.reader-current .term-line'));
  await clickLabel(dom,'查看待审批操作');
  await click(dom,'确认当前选项');
  bridge.sessions=SESSIONS.map(session=>session.id==='t1' ? {...session,agent:{...session.agent!,state:'working',kind:null,msg:null}} : session);
  await wait(100);
  expect(text(dom)).toContain('已确认当前选项');
  expect(dom.window.document.querySelector('.operation pre')?.textContent).toBe(SESSIONS[0].agent!.msg);
  bridge.sessions=SESSIONS.map(session=>session.id==='t1' ? {...session,agent:{...session.agent!,msg:'请确认另一项真实操作',approvalId:'approval-B'}} : session);
  await wait(100);
  expect(text(dom)).not.toContain('已确认当前选项');
  expect(dom.window.document.querySelector('.operation pre')?.textContent).toBe('请确认另一项真实操作');
  await click(dom,'拒绝');
  expect(bridge.calls.filter(call=>call.path.endsWith('/approval')).map(call=>call.body)).toEqual([
    {action:'allow',approvalId:'approval-A',since:SCREEN.seq},
    {action:'deny',approvalId:'approval-B',since:SCREEN.seq}
  ]);
  expect(scriptErrors()).toEqual([]);
});

it('停留在审批页时权限被改成只读，下一轮立即禁用提交', async () => {
  const {dom,bridge}=openPhone({token:TOKEN,setup:b=>{b.sessions=SESSIONS;}});
  await wait();await openSession(dom,'编译 NC 补丁');await clickLabel(dom,'查看待审批操作');
  bridge.permission='read';await wait(100);
  expect(buttons(dom).find(button=>button.textContent==='确认当前选项')?.disabled).toBe(true);
  expect(buttons(dom).find(button=>button.textContent==='拒绝')?.disabled).toBe(true);
  expect(text(dom)).toContain('只读设备，请在电脑上审批');
  expect(bridge.calls.filter(call=>call.path.endsWith('/approval'))).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

/** 页面里的纯逻辑（`core.js` 挂在 `window.CCB`，这里只取画面要用到的那几个）。 */
interface TerminalView {
  seq: number;
  cols: number;
  rows: number;
  lines: Record<number, unknown[]>;
  defaultFg: string;
  defaultBg: string;
  cursor: { x: number; y: number; visible: boolean };
  /** 待重画的行；`null` = 整屏（画面页靠它决定换哪几行）。 */
  dirty: number[] | null;
  error: string;
}
interface MobileCore {
  emptyTerminal(): TerminalView;
  applyFrame(view: TerminalView, frame: unknown): boolean;
  lineText(spans: unknown[]): string;
  normalizePanMode(value: string | null): "swipe" | "bar";
  swipeIntent(down: boolean, atTop: boolean, atBottom: boolean, canScroll: boolean): -1 | 0 | 1;
}
const coreOf = (dom: JSDOM) => (dom.window as unknown as { CCB: MobileCore }).CCB;

it('画面：按 spans 画出终端一屏，反色与光标都落在正确的位置', async () => {
  // 光标条只在「一行一格」时画得准；折行默认开着，这屏的定位断言先关掉折行再量。
  const { dom } = openPhone({ token: TOKEN, beforeBoot: w => w.localStorage.setItem('ccBridge.mobileWrap', 'off'), setup: (bridge) => { bridge.sessions = SESSIONS; } });
  await wait();
  await openSession(dom, '编译 NC 补丁');
  await click(dom, '画面');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame');
  expect(frame).not.toBeNull();
  // 底色跟电脑端的终端主题走：主题是浅色的人不该看到一块黑底。
  expect(frame!.style.backgroundColor).toBe('rgb(26, 27, 38)');
  const lines = frame!.querySelectorAll('.term-line');
  expect(lines).toHaveLength(2);
  expect(lines[0].textContent).toBe('$ claude');
  // 反色 span 要把前景背景真的换过来，否则看着只是「换了字色」。
  const inverted = lines[1].querySelector<HTMLElement>('span');
  expect(inverted!.style.color).toBe('rgb(26, 27, 38)');
  expect(inverted!.style.backgroundColor).toBe('rgb(255, 85, 85)');
  // 光标画在它所在那一行，按列定位（等宽字体下一格就是一个 ch）。
  expect(lines[0].querySelector('.term-caret')).toBeNull();
  const caret = lines[1].querySelector<HTMLElement>('.term-caret');
  expect(caret).not.toBeNull();
  expect(caret!.style.left).toBe('2ch');
  expect(scriptErrors()).toEqual([]);
});

it('画面还没推上来时只说正在获取，不当成故障', async () => {
  const { dom } = openPhone({
    token: TOKEN,
    setup: (bridge) => {
      bridge.sessions = SESSIONS;
      bridge.terminal = () => ({ status: 404, body: { error: 'screen-unavailable', message: '还没画面' } });
    }
  });
  await wait();
  await openSession(dom, '编译 NC 补丁');
  await click(dom, '画面');
  expect(text(dom)).toContain('正在获取画面…');
  // 刚打开标签时电脑端还没推第一帧：这不是错误，不该弹红字。
  expect(dom.window.document.querySelector('.msg.bad')).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it('applyFrame：unchanged 一个字段都不动，整屏替换会清掉旧行', () => {
  const { dom } = openPhone({ token: TOKEN });
  const core = coreOf(dom);
  const view = core.emptyTerminal();
  expect(core.applyFrame(view, SCREEN)).toBe(true);
  expect(view.rows).toBe(2);
  expect(core.lineText(view.lines[1])).toBe('> 正在读取文件');
  // 整屏帧要标成「全部重画」：`null` 是画面页「别按行挑，全建」的信号。
  expect(view.dirty).toBeNull();

  // 增量帧只标变化的行——画面页靠它决定换哪几行，否则每帧都重建一屏 DOM。
  expect(core.applyFrame(view, {
    seq: 8, cols: 40, rows: 2, changed: [1], lines: { 1: [[0, "> 已读取", -1, -1, 0]] },
    defaultFg: '#fff', defaultBg: '#000', cursor: { x: 0, y: 1, visible: true }
  })).toBe(true);
  expect(view.dirty).toEqual([1]);

  // 服务端回 unchanged 时页面不该重画：30 行 DOM 重建不该在静止时发生。
  expect(core.applyFrame(view, { seq: 7, unchanged: true })).toBe(false);
  expect(core.applyFrame(view, undefined)).toBe(false);

  // 尺寸变小：整屏替换后旧的第二行必须消失，否则缩窄后还挂着一条长行。
  expect(core.applyFrame(view, {
    seq: 8, full: true, cols: 30, rows: 1, changed: [0],
    lines: { 0: [['y']] }, defaultFg: '#fff', defaultBg: '#000',
    cursor: { x: 0, y: 0, visible: true }
  })).toBe(true);
  expect(view.rows).toBe(1);
  expect(view.lines[1]).toBeUndefined();
});

it('画面：轮询只在「画面」这一页上跑', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = SESSIONS; } });
  await wait();
  await openSession(dom, '编译 NC 补丁');
  // 进入会话直接看终端；首帧请求是异步发出的，先等它出现再量基线。
  await until(() => bridge.calls.some((call) => call.path.includes('/terminal')));
  await click(dom, '记录');
  const before = bridge.calls.filter((call) => call.path.includes('/terminal')).length;
  await wait(120);
  expect(bridge.calls.filter((call) => call.path.includes('/terminal')).length).toBe(before);
  expect(scriptErrors()).toEqual([]);
});

/* ── 底部输入条（批 B：手机往终端发一句话）──────────────────────── */

/** 空闲的会话：输入条该能按。 */
const IDLE_SESSIONS: Session[] = [
  {
    id: "t3",
    label: "重构导出模块",
    server: "公司开发服务器",
    cwd: "/workspace/nc",
    connected: true,
    agent: { state: "idle", kind: null, app: "claude-code", title: null, msg: null, progress: null }
  }
];
/** 从没上报过 OSC 7501 的会话（Claude Code 不一定实现）。 */
const SILENT_SESSIONS: Session[] = [{ ...IDLE_SESSIONS[0], label: "静默终端", agent: null }];

/** 输入条在 `#app` 之外（页面每 2 秒重画都不会碰它），所以要单独取。 */
const composeOf = (dom: JSDOM) => {
  const node = dom.window.document.getElementById("compose");
  if (!node) throw new Error("页面上没有 #compose");
  return node;
};
const composeField = (dom: JSDOM) =>
  composeOf(dom).querySelector<HTMLTextAreaElement>(".compose-input")!;
// 按类名取，不按「第一个 button」：`#compose` 里的按钮已经有（并且还会继续有）好几个，
// 位置一变就会点到旁边那个，而失败信息只会说「没发出请求」，很难看出来是选错了元素。
const composeSend = (dom: JSDOM) =>
  composeOf(dom).querySelector<HTMLButtonElement>(".compose-send")!;
/** 在输入框里打字。 */
async function type(dom: JSDOM, value: string) {
  const field = composeField(dom);
  field.value = value;
  field.dispatchEvent(new dom.window.Event("input"));
  await wait();
}

/** jsdom 不模拟键盘默认编辑；用可取消事件核对转发与默认行为，正文通过 type 写入。 */
function keyboard(dom: JSDOM, target: Element, key: string, modifiers: Record<string, boolean | number> = {}) {
  const event = new dom.window.Event('keydown', { bubbles: true, cancelable: true });
  Object.defineProperties(event, Object.fromEntries(Object.entries({ key, ...modifiers }).map(([name, value]) => [name, { value }])));
  target.dispatchEvent(event);
  return event;
}

it('多行草稿保留缩进；Enter 留给编辑，Ctrl+Enter 才提交，输入法确认不会误发', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait();await openSession(dom, '重构导出模块');
  const field = composeField(dom);
  expect(field.tagName).toBe('TEXTAREA');
  await type(dom, '  第一行\n    第二行\n');
  expect(keyboard(dom, field, 'Enter').defaultPrevented).toBe(false);
  await wait();
  expect(bridge.calls.filter(call => call.path.endsWith('/input'))).toHaveLength(0);
  expect(keyboard(dom, field, 'Enter', { ctrlKey: true, isComposing: true }).defaultPrevented, '候选确认留给系统输入法').toBe(false);
  await wait();
  expect(bridge.calls.filter(call => call.path.endsWith('/input'))).toHaveLength(0);
  expect(composeField(dom).value).toBe('  第一行\n    第二行\n');
  keyboard(dom, field, 'Enter', { ctrlKey: true });
  await wait();
  expect(bridge.calls.filter(call => call.path.endsWith('/input'))).toHaveLength(1);
  expect(bridge.calls.find(call => call.path.endsWith('/input'))?.body).toMatchObject({ text: '  第一行\n    第二行\n' });
  expect(scriptErrors()).toEqual([]);
});

it('显式插入文字保留空格且不请求提交；工作中仍可插入，收到拒绝保留草稿', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = [working]; } });
  await wait();await openSession(dom, working.label);
  await type(dom, '  ihello ');
  expect(composeSend(dom).disabled).toBe(true);
  await clickLabel(dom, '插入文字，不按回车');
  const inserted = bridge.calls.filter(call => call.path.endsWith('/input'));
  expect(inserted).toHaveLength(1);
  expect(inserted[0].body).toMatchObject({ text: '  ihello ', action: 'insert' });
  expect(bridge.calls.filter(call => call.path.endsWith('/key'))).toHaveLength(0);
  expect(composeField(dom).value).toBe('');
  bridge.input = { status: 409, body: { error: 'paste-unavailable', message: '当前程序没有开启多行粘贴，请改为单行输入' } };
  await type(dom, '第一行\n  第二行');
  await clickLabel(dom, '插入文字，不按回车');
  expect(composeField(dom).value).toBe('第一行\n  第二行');
  expect(hintOf(dom)).toContain('当前程序没有开启多行粘贴');
  expect(scriptErrors()).toEqual([]);
});

it('画面聚焦时外接键盘按顺序转发，输入法和输入框编辑不泄漏为远端按键', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SILENT_SESSIONS; } });
  await wait();await openSession(dom, '静默终端');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  frame.focus();
  keyboard(dom, frame, 'i');
  keyboard(dom, frame, 'Backspace');
  keyboard(dom, frame, 'r', { ctrlKey: true });
  keyboard(dom, frame, 'Process', { isComposing: true, keyCode: 229 });
  const commit = new dom.window.Event('compositionend', { bubbles: true });
  Object.defineProperty(commit, 'data', { value: '中文提交' });frame.dispatchEvent(commit);
  await wait(100);
  const writes = bridge.calls.filter(call => /\/(input|key)$/.test(call.path));
  expect(writes.map(call => call.body)).toMatchObject([
    { text: 'i', action: 'insert' }, { key: 'backspace' }, { key: 'ctrl-r' }, { text: '中文提交', action: 'insert' }
  ]);
  const before = writes.length;
  composeField(dom).focus();
  keyboard(dom, composeField(dom), 'x');
  await wait();
  expect(bridge.calls.filter(call => /\/(input|key)$/.test(call.path))).toHaveLength(before);
  expect(scriptErrors()).toEqual([]);
});

it('终端聚焦后会话元数据更新仍保持键盘目标，后续按键不会静默丢失', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SILENT_SESSIONS; } });
  await wait();await openSession(dom, '静默终端');
  const doc = dom.window.document;doc.querySelector<HTMLElement>('.terminal-frame')!.focus();
  bridge.sessions = [{ ...SILENT_SESSIONS[0], title: '命令更新后的标题', cwd: '/workspace/new' }];
  await wait(100);
  expect(doc.querySelector('.who b')?.textContent).toBe('命令更新后的标题');
  expect(doc.activeElement).toBe(doc.querySelector('.terminal-frame'));
  keyboard(dom, doc.activeElement!, 'x');await wait();
  expect(bridge.calls.filter(call => call.path.endsWith('/input')).map(call => call.body)).toMatchObject([{ text: 'x', action: 'insert' }]);
  expect(scriptErrors()).toEqual([]);
});

it('连续外接键盘输入合并画面请求，不按字符消耗读取预算', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = SILENT_SESSIONS;
    // 正式写入回执可携带画面；此处验证复用回执而非缺帧时的兜底读取。
    b.input = { status: 200, body: { status: 'sent', frame: SCREEN } };
  } });
  await wait();await openSession(dom, '静默终端');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;frame.focus();
  const before = bridge.calls.filter(call => call.path.includes('/terminal')).length;
  for (let i = 0; i < 40; i++) keyboard(dom, frame, 'x');
  await wait(150);
  // 连续字符可合并传输，验收实际正文完整而不是每字符一条 HTTP 请求。
  expect(bridge.calls.filter(call => call.path.endsWith('/input')).map(call => (call.body as { text: string }).text)).toEqual(['x'.repeat(40)]);
  expect(bridge.calls.filter(call => call.path.includes('/terminal')).length - before).toBeLessThanOrEqual(1);
  await wait(800);
  expect(bridge.calls.filter(call => call.path.includes('/terminal')).length - before).toBeGreaterThanOrEqual(1);
  expect(bridge.calls.filter(call => call.path.includes('/terminal')).length - before).toBeLessThanOrEqual(2);
  expect(scriptErrors()).toEqual([]);
});

it('终端行数变化保留滚动容器与焦点，外接键盘能继续写入新画面', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SILENT_SESSIONS; } });
  await wait();await openSession(dom, '静默终端');
  const doc = dom.window.document;
  const oldFrame = doc.querySelector<HTMLElement>('.terminal-frame')!;oldFrame.focus();
  bridge.terminal = () => ({ status: 200, body: {
    ...SCREEN, seq: 8, full: true, rows: 3, changed: [0, 1, 2],
    lines: { ...SCREEN.lines, 2: [[0, '改变行数后的第三行', -1, -1, 0]] }
  } });
  keyboard(dom, oldFrame, 'x');await wait(850);
  const newFrame = doc.querySelector<HTMLElement>('.terminal-frame')!;
  expect(newFrame).toBe(oldFrame);
  expect(newFrame.querySelectorAll('.term-line')).toHaveLength(3);
  expect(newFrame.textContent).toContain('改变行数后的第三行');
  expect(doc.activeElement).toBe(newFrame);
  keyboard(dom, newFrame, 'y');await wait();
  expect(bridge.calls.filter(call => call.path.endsWith('/input')).map(call => call.body)).toMatchObject([
    { text: 'x', action: 'insert' }, { text: 'y', action: 'insert' }
  ]);
  expect(scriptErrors()).toEqual([]);
});

it('扩展按键可发送翻页、编辑和功能键；只读设备不能通过键盘或插入写入', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait();await openSession(dom, '重构导出模块');await clickLabel(dom, '按键板');
  const extra = dom.window.document.querySelector<HTMLDetailsElement>('.keypad-extra')!;
  expect(extra.querySelector('summary')?.textContent).toContain('更多按键');
  extra.open = true;
  for (const key of ['home', 'page-down', 'delete', 'ctrl-u', 'f10']) {
    expect(keyButton(dom, key), key).not.toBeNull();
    keyButton(dom, key)!.click();
  }
  await wait(100);
  expect(bridge.calls.filter(call => call.path.endsWith('/key')).map(call => (call.body as {key: string}).key))
    .toEqual(['home', 'page-down', 'delete', 'ctrl-u', 'f10']);
  bridge.permission = 'read';await wait(100);
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  frame.focus();keyboard(dom, frame, 'x');keyboard(dom, frame, 'Enter');
  expect(keyButton(dom, 'home')?.disabled).toBe(true);
  await clickLabel(dom, '收起按键板');await type(dom, '不能发出');
  expect(dom.window.document.querySelector<HTMLButtonElement>('[aria-label="插入文字，不按回车"]')?.disabled).toBe(true);
  await wait();
  expect(bridge.calls.filter(call => call.path.endsWith('/input'))).toHaveLength(0);
  expect(bridge.calls.filter(call => call.path.endsWith('/key'))).toHaveLength(5);
  expect(scriptErrors()).toEqual([]);
});

/** 用真正 DOM Range 验证刷新不会把系统选区正在引用的节点卸载。 */
function selectContents(dom: JSDOM, node: Node) {
  const doc = dom.window.document;
  const range = doc.createRange();range.selectNodeContents(node);
  const selection = doc.getSelection()!;selection.removeAllRanges();selection.addRange(range);
  doc.dispatchEvent(new dom.window.Event('selectionchange'));
  return selection;
}

it('终端选字期间延迟行更新和外层重建，结束选字后显示最新画面', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait();await openSession(dom, '重构导出模块');
  const doc = dom.window.document;
  const frame = doc.querySelector<HTMLElement>('.terminal-frame')!;
  const line = frame.querySelectorAll('.term-line')[1];
  const selection = selectContents(dom, line);
  bridge.sessions = [{ ...IDLE_SESSIONS[0], title: '选字时到达的新标题' }];
  bridge.terminal = () => ({ status: 200, body: { ...SCREEN, seq: 8, full: false, changed: [1], lines: { 1: [[0, '最新终端内容', -1, -1, 0]] } } });
  await type(dom, '触发读帧');composeSend(dom).click();await wait(120);
  expect(doc.querySelector('.terminal-frame')).toBe(frame);
  expect(frame.querySelectorAll('.term-line')[1]).toBe(line);
  expect(selection.toString()).toContain('正在读取文件');
  expect(line.textContent).not.toContain('最新终端内容');
  selection.removeAllRanges();doc.dispatchEvent(new dom.window.Event('selectionchange'));await wait(100);
  expect(doc.querySelector('.terminal-frame')?.textContent).toContain('最新终端内容');
  expect(doc.querySelector('.who b')?.textContent).toBe('选字时到达的新标题');
  expect(scriptErrors()).toEqual([]);
});

it('记录选字期间轮询保留被选节点，清除选区后补上新回复', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait();await openSession(dom, '重构导出模块');await clickLabel(dom, '查看会话记录');
  const doc = dom.window.document;
  const paragraph = doc.querySelector('.reply p')!;
  const selection = selectContents(dom, paragraph);
  bridge.transcript = () => ready(REV.replace(':300:', ':301:'), [{ ...FIRST_TURN, reply: '新版完整回复' }]);
  await wait(120);
  expect(doc.querySelector('.reply p')).toBe(paragraph);
  expect(selection.toString()).toBe(FIRST_TURN.reply);
  selection.removeAllRanges();doc.dispatchEvent(new dom.window.Event('selectionchange'));await wait(100);
  expect(doc.querySelector('.reply p')?.textContent).toBe('新版完整回复');
  expect(scriptErrors()).toEqual([]);
});

it('只读设备也能复制完整当前画面与单条记录，复制失败保留可长按的正文', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS;b.permission = 'read'; } });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(dom.window.document.defaultView!.navigator, 'clipboard', { configurable: true, value: { writeText } });
  await wait();await openSession(dom, '重构导出模块');
  await clickLabel(dom, '复制当前画面');
  expect(writeText).toHaveBeenLastCalledWith('$ claude\n> 正在读取文件');
  await clickLabel(dom, '查看会话记录');
  await clickLabel(dom, '复制这条记录');
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining(FIRST_TURN.prompt));
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining(FIRST_TURN.reply));
  writeText.mockRejectedValueOnce(new Error('permission denied'));
  await clickLabel(dom, '复制这条记录');
  expect(text(dom)).toContain('请长按文字选择复制');
  expect(text(dom)).toContain(FIRST_TURN.reply);
  expect(scriptErrors()).toEqual([]);
});

it("空闲时能发一句话：整句提交、拿到回话后清空，并立刻拉一帧", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = IDLE_SESSIONS; } });
  await wait();
  await openSession(dom, "重构导出模块");
  expect(composeOf(dom).hidden).toBe(false);
  expect(composeField(dom).disabled).toBe(false);

  // 切到「画面」再发：那一页才会在发送后立刻补一帧（记录页不需要画面）。
  await click(dom, "画面");
  await type(dom, "看下 lint 报错");
  const frames = bridge.calls.filter((call) => call.path.includes("/terminal")).length;
  composeSend(dom).click();
  await wait();

  const call = bridge.calls.find((entry) => entry.path.endsWith("/input"));
  expect(call?.method).toBe("POST");
  // 整句一次性提交：中间不做逐字符写入（那会让半句话卡在 TUI 输入框里）。
  expect(call?.body).toMatchObject({ text: "看下 lint 报错" });
  const operationId = (call?.body as { operationId?: unknown } | undefined)?.operationId;
  expect(typeof operationId).toBe("string");
  expect((operationId as string).length).toBeGreaterThanOrEqual(16);
  expect(composeOf(dom).textContent).toContain("已发送");
  expect(composeField(dom).value).toBe("");
  // HTTP 回退没有推帧时，会在短间隔内补拉一帧。
  await wait(800);
  expect(bridge.calls.filter((entry) => entry.path.includes("/terminal")).length).toBeGreaterThan(frames);
  expect(scriptErrors()).toEqual([]);
});

/**
 * 帧更新不重建外层 DOM。
 *
 * 滑动里记着的是 `.terminal-frame` **这个节点**：`show()` 一 `replaceChildren`，
 * 手指底下就换成了一个离树的新节点，`scrollTop / scrollHeight` 全读到 0，
 * 「本地还能不能滚」判错 —— 手感上就是滑到一半忽然卡住。
 */
it("🔴 帧更新只换行，画面节点与外层都不重建", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = IDLE_SESSIONS; } });
  await wait();
  await openSession(dom, "重构导出模块");
  await click(dom, "画面");
  const doc = dom.window.document;
  const frame = doc.querySelector<HTMLElement>(".terminal-frame");
  const top = doc.querySelector(".top");
  expect(frame?.querySelectorAll(".term-line")).toHaveLength(2);

  // 电脑端只重绘了一行：下一次拉帧应该只换那一行。
  bridge.terminal = () => ({
    status: 200,
    body: { ...SCREEN, seq: 8, full: false, changed: [1], lines: { 1: [[0, "> 已读取三个文件", -1, -1, 0]] } }
  });
  await type(dom, "看下 lint 报错");
  composeSend(dom).click();
  await wait(800);

  // 节点身份不变——这是「滑动中 DOM 不能换」最直接的断言。
  expect(doc.querySelector(".terminal-frame")).toBe(frame);
  expect(doc.querySelector(".top")).toBe(top);
  const lines = frame!.querySelectorAll(".term-line");
  expect(lines).toHaveLength(2);
  expect(lines[1].textContent).toBe("> 已读取三个文件");
  expect(scriptErrors()).toEqual([]);
});

it("正在干活或卡在确认时可以编辑草稿，但提交置灰，点了也不会发请求", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = SESSIONS; } });
  await wait();
  // t2 = working
  await openSession(dom, "检查服务日志");
  expect(composeField(dom).disabled).toBe(false);
  expect(composeSend(dom).disabled).toBe(true);
  expect(composeOf(dom).textContent).toContain("还在干活");
  composeSend(dom).click();
  await wait();
  expect(bridge.calls.filter((entry) => entry.path.endsWith("/input"))).toHaveLength(0);

  // t1 = blocked:permission
  await clickLabel(dom, "返回会话列表");
  await openSession(dom, "编译 NC 补丁");
  expect(composeField(dom).disabled).toBe(false);
  expect(composeSend(dom).disabled).toBe(true);
  expect(composeOf(dom).textContent).toContain("确认权限");
  expect(scriptErrors()).toEqual([]);
});

/**
 * 没有状态上报时**不置灰**，只提示。
 *
 * 这条一度写成置灰。真机上想清楚后改了：Claude Code 不一定上报 OSC 7501，
 * 一律禁止等于这个功能在这类机器上不存在；而「整句 + 回车」一次性写入
 * 本身已经消掉了「半句话被回车送出去」那个真风险。
 */
it("没有状态上报时仍能发，但先说清「发送后自己去电脑上确认」", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = SILENT_SESSIONS; } });
  await wait();
  await openSession(dom, "静默终端");
  expect(composeField(dom).disabled).toBe(false);
  expect(composeOf(dom).textContent).toContain("没有上报状态");
  await type(dom, "在吗");
  composeSend(dom).click();
  await wait();
  expect(bridge.calls.some((entry) => entry.path.endsWith("/input"))).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it("明确没执行时可以换号重试；改字后也生成新操作号", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = IDLE_SESSIONS;
      b.input = { status: 503, body: { error: "desktop-unavailable", message: "电脑端没有响应" } };
    }
  });
  await wait();
  await openSession(dom, "重构导出模块");
  await type(dom, "确认一下导出");
  composeSend(dom).click();
  await wait();
  const first = bridge.calls.filter((entry) => entry.path.endsWith("/input"));
  expect(first).toHaveLength(1);
  const firstId = (first[0].body as { operationId?: string }).operationId;
  expect(firstId).toBeTruthy();

  // desktop-unavailable 是后端明确取消：原样重试要换个号，不能拿回旧号那条拒绝回执。
  composeSend(dom).click();
  await wait();
  const again = bridge.calls.filter((entry) => entry.path.endsWith("/input"));
  expect(again).toHaveLength(2);
  expect((again[1].body as { operationId?: string }).operationId).not.toBe(firstId);

  // 改过正文更是新一次操作。
  const secondId = (again[1].body as { operationId?: string }).operationId;
  await type(dom, "确认一下导出脚本");
  composeSend(dom).click();
  await wait();
  const edited = bridge.calls.filter((entry) => entry.path.endsWith("/input"));
  expect(edited).toHaveLength(3);
  expect((edited[2].body as { operationId?: string }).operationId).not.toBe(secondId);
  expect(scriptErrors()).toEqual([]);
});

it("写入结果未知时先核对再恢复，重试沿用操作号避免重复执行", async () => {
  const { dom, bridge } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = IDLE_SESSIONS;
      b.input = {
        status: 409,
        body: { error: "execution-unknown", message: "电脑已开始写入，请先查看电脑终端" }
      };
    }
  });
  await wait();
  await openSession(dom, "重构导出模块");
  await type(dom, "跑一下检查");
  composeSend(dom).click();
  await wait();
  const first = bridge.calls.filter((entry) => entry.path.endsWith("/input"));
  const firstId = (first[0].body as { operationId?: string }).operationId;

  expect(composeOf(dom).querySelector<HTMLButtonElement>(".compose-reconcile")?.hidden).toBe(false);
  await click(dom, "核对画面并恢复操作");
  expect(dom.window.document.querySelector('[role="alertdialog"]')).not.toBeNull();
  expect(bridge.calls.filter((entry) => entry.path.endsWith("/input"))).toHaveLength(1);
  await click(dom, "已核对，恢复操作");
  composeSend(dom).click();
  await wait();
  const again = bridge.calls.filter((entry) => entry.path.endsWith("/input"));
  expect(again).toHaveLength(2);
  expect((again[1].body as { operationId?: string }).operationId).toBe(firstId);
  expect(scriptErrors()).toEqual([]);
});

it("发不出去时把电脑端给的原因原样显示，并保留用户打的那句话", async () => {
  const { dom } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = IDLE_SESSIONS;
      // 手机这边的快照说空闲，电脑端的实时状态说还在跑——这一层只有电脑端知道。
      b.input = { status: 409, body: { error: "not-now", message: "它还在干活，等它回到输入框再发" } };
    }
  });
  await wait();
  await openSession(dom, "重构导出模块");
  await type(dom, "顺便跑一下测试");
  composeSend(dom).click();
  await wait();
  expect(composeOf(dom).textContent).toContain("它还在干活");
  // 不能把用户打的字吞掉：他要改一下再发，重打一遍很烦。
  expect(composeField(dom).value).toBe("顺便跑一下测试");
  expect(composeOf(dom).querySelector(".compose-hint.bad")).not.toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("只读设备：输入条置灰并说明只有查看权限", async () => {
  const { dom } = openPhone({
    token: TOKEN,
    setup: (b) => {
      b.sessions = IDLE_SESSIONS;
      b.permission = "read";
    }
  });
  await wait();
  await openSession(dom, "重构导出模块");
  expect(composeField(dom).disabled).toBe(true);
  expect(composeOf(dom).textContent).toContain("查看权限");
  expect(scriptErrors()).toEqual([]);
});

it("离开会话页收起输入条，返回同一会话恢复草稿，其他会话各自独立", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: (b) => { b.sessions = [...IDLE_SESSIONS, idle]; } });
  await wait();
  await openSession(dom, "重构导出模块");
  await type(dom, "打了一半");
  await clickLabel(dom, "返回会话列表");
  expect(composeOf(dom).hidden).toBe(true);
  expect(dom.window.document.body.classList.contains("has-compose")).toBe(false);
  await openSession(dom, "检查服务日志");
  expect(composeField(dom).value).toBe("");
  await type(dom, "另一份草稿");
  await clickLabel(dom, "返回会话列表");
  await openSession(dom, "重构导出模块");
  expect(composeField(dom).value).toBe("打了一半");
  await clickLabel(dom, "返回会话列表");
  await openSession(dom, "检查服务日志");
  expect(composeField(dom).value).toBe("另一份草稿");
  expect(bridge.calls.filter(call => call.path.endsWith('/input'))).toHaveLength(0);
  expect(Array.from({ length: dom.window.localStorage.length }, (_, i) => dom.window.localStorage.getItem(dom.window.localStorage.key(i)!)).join('')).not.toContain('草稿');
  expect(scriptErrors()).toEqual([]);
});

it.each([200, 503])('发送回执 %i 在切走后返回时只结算原会话，切回来不会再次发送', async status => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = [...IDLE_SESSIONS, idle];
    if (status !== 200) b.input = { status, body: { error: 'desktop-unavailable', message: '电脑端没有响应' } };
  } });
  await wait();await openSession(dom, '重构导出模块');await type(dom, '正在发送的草稿');
  const fetch = dom.window.fetch as (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<unknown>;
  let release!: () => void;
  dom.window.fetch = async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (String(args[0]).endsWith('/input')) await new Promise<void>(resolve => { release = resolve; });
    return response;
  };
  composeSend(dom).click();await wait();
  await clickLabel(dom, '返回会话列表');await openSession(dom, '检查服务日志');await type(dom, '另一个终端');
  await clickLabel(dom, '返回会话列表');await openSession(dom, '重构导出模块');
  expect(composeField(dom).disabled).toBe(true);
  expect(composeField(dom).value).toBe('正在发送的草稿');
  composeSend(dom).click();
  await clickLabel(dom, '返回会话列表');await openSession(dom, '检查服务日志');
  release();await wait();
  expect(composeField(dom).value).toBe('另一个终端');
  await clickLabel(dom, '返回会话列表');await openSession(dom, '重构导出模块');
  expect(composeField(dom).value).toBe(status === 200 ? '' : '正在发送的草稿');
  if (status !== 200) expect(hintOf(dom)).toContain('电脑端没有响应');
  expect(composeField(dom).disabled).toBe(false);
  expect(bridge.calls.filter(call => call.path.endsWith('/input'))).toHaveLength(1);
  expect(scriptErrors()).toEqual([]);
});

it('未知结果的草稿切走再回来仍保留操作号，核对后重试不会生成第二次执行', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = [...IDLE_SESSIONS, idle];
    b.input = { status: 409, body: { error: 'execution-unknown', message: '请核对画面' } };
  } });
  await wait();await openSession(dom, '重构导出模块');await type(dom, '执行一次');
  composeSend(dom).click();await wait();
  const first = bridge.calls.find(call => call.path.endsWith('/input'))!;
  await clickLabel(dom, '返回会话列表');await openSession(dom, '检查服务日志');
  await clickLabel(dom, '返回会话列表');await openSession(dom, '重构导出模块');
  expect(composeField(dom).value).toBe('执行一次');
  expect(composeSend(dom).disabled).toBe(true);
  await click(dom, '核对画面并恢复操作');await click(dom, '已核对，恢复操作');
  bridge.input = { status: 200, body: { status: 'sent' } };
  composeSend(dom).click();await wait();
  const calls = bridge.calls.filter(call => call.path.endsWith('/input'));
  expect(calls).toHaveLength(2);
  expect(calls[1].body).toEqual(first.body);
  expect(composeField(dom).value).toBe('');
  expect(scriptErrors()).toEqual([]);
});

it.each(['logout', 'revoked'])('%s 后清除草稿，浏览器后退也不能恢复', async mode => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait();await openSession(dom, '重构导出模块');await type(dom, '连接私有草稿');
  if (mode === 'logout') {
    await clickLabel(dom, '查看当前连接');await click(dom, '退出此设备');await click(dom, '确认退出');
  } else { bridge.stateStatus = 401;await wait(); }
  expect(composeField(dom).value).toBe('');
  dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate', { state: { ccBridgeMobile: true, view: 'session', sessionId: 't3', pane: 'screen' } }));
  await wait();
  expect(composeField(dom).value).toBe('');
  expect(composeOf(dom).hidden).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it('待审批筛选直达审批，普通列表仍进实时；审批页仅保留可用按键入口', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait();await openSession(dom, '编译 NC 补丁');
  expect(dom.window.document.querySelector('.terminal-frame')).not.toBeNull();
  await clickLabel(dom, '返回会话列表');await clickLabel(dom, '筛选待审批会话');
  await openSession(dom, '编译 NC 补丁');
  expect(dom.window.document.activeElement?.id).toBe('approval-title');
  expect(dom.window.document.querySelector<HTMLElement>('.compose-inner')?.hidden).toBe(true);
  expect(dom.window.document.querySelector<HTMLElement>('.commands-trigger')?.hidden).toBe(true);
  expect(dom.window.document.querySelector<HTMLElement>('.compose-hint')?.hidden).toBe(true);
  await clickLabel(dom, '按键板');
  keyButton(dom, 'up')!.click();await wait();
  expect(bridge.calls.some(call => call.path.endsWith('/key') && (call.body as {key?: string}).key === 'up')).toBe(true);
  await clickLabel(dom, '收起按键板');
  expect(dom.window.document.querySelector<HTMLElement>('.compose-inner')?.hidden).toBe(true);
  await clickLabel(dom, '查看终端画面');
  expect(dom.window.document.querySelector<HTMLElement>('.compose-inner')?.hidden).toBe(false);
  expect(dom.window.document.querySelector<HTMLElement>('.commands-trigger')?.hidden).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

/** `swipeIntent` 的四种组合：本地还能滚就让本地滚，到边才转给远端。 */
it("竖滑判定：本地能滚时先滚本地，到边才转成远端滚轮", () => {
  const { dom } = openPhone({ token: TOKEN });
  const core = coreOf(dom);
  // 手指下滑 = 看更早的内容 = 滚轮向上（-1）。
  expect(core.swipeIntent(true, false, false, false)).toBe(-1);
  expect(core.swipeIntent(false, false, false, false)).toBe(1);
  // 本地可滚、且没到边：这一下留给本地。
  expect(core.swipeIntent(true, false, false, true)).toBe(0);
  expect(core.swipeIntent(false, false, false, true)).toBe(0);
  // 已经在顶部还继续下滑 / 已经在底部还继续上滑：交给远端。
  expect(core.swipeIntent(true, true, false, true)).toBe(-1);
  expect(core.swipeIntent(false, false, true, true)).toBe(1);
  expect(scriptErrors()).toEqual([]);
});

it("翻页偏好：认不得的值一律回落到手势", () => {
  const { dom } = openPhone({ token: TOKEN });
  const core = coreOf(dom);
  expect(core.normalizePanMode("bar")).toBe("bar");
  expect(core.normalizePanMode("swipe")).toBe("swipe");
  expect(core.normalizePanMode(null)).toBe("swipe");
  expect(core.normalizePanMode("")).toBe("swipe");
  expect(core.normalizePanMode("toolbar")).toBe("swipe");
  expect(scriptErrors()).toEqual([]);
});

/** 点设置页里的翻页选项（按钮里是 `b` + `small`，不是纯文字）。返回那个按钮供断言。 */
async function remoteTools(dom: JSDOM) {
  await clickLabel(dom, '更多会话操作'); await clickLabel(dom, '远端翻页');
}

it('默认只保留一行输入；输入时展开工具，主动收起保留草稿，发送成功后收起', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(dom, '重构导出模块');
  const doc = dom.window.document, quick = doc.querySelector<HTMLElement>('.compose-quick')!;
  expect(quick.hidden).toBe(true);
  expect(doc.querySelector('.terminal-top')).toBeNull();
  expect(doc.querySelector('.terminal-pan-note')).toBeNull();
  composeField(dom).focus(); await type(dom, '保留这段草稿');
  expect(quick.hidden).toBe(false);
  await clickLabel(dom, '收起输入');
  expect(quick.hidden).toBe(true); expect(composeField(dom).value).toBe('保留这段草稿');
  composeSend(dom).click(); await wait();
  expect(quick.hidden).toBe(true); expect(composeField(dom).value).toBe('');
  expect(doc.activeElement).not.toBe(composeField(dom));
  expect(bridge.calls.filter(c => c.path.endsWith('/input'))).toHaveLength(1);
  expect(scriptErrors()).toEqual([]);
});

it('旧工具条偏好不隐藏默认远端手势，连接设置无需选择翻页模式', async () => {
  const { dom } = openPhone({ token: TOKEN, panMode: 'bar', setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, '编译 NC 补丁');
  expect(dom.window.document.querySelector('.term-bar')).toBeNull();
  expect(dom.window.document.querySelector('.terminal-frame')?.classList.contains('terminal-remote-swipe')).toBe(true);
  await clickLabel(dom, '查看当前连接');
  expect(dom.window.document.querySelector('.pan-setting')).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

/** 构造一个带单指坐标的触摸事件：jsdom 没有 Touch 构造器，自己挂 `touches`。 */
function touchEvent(dom: JSDOM, type: string, x: number, y: number): Event {
  const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: [{ clientX: x, clientY: y }] });
  return event;
}

const wheelCalls = (bridge: Bridge) =>
  bridge.calls.filter((call) => call.path.endsWith("/wheel")).map((call) => call.body);
const lastWheel = (bridge: Bridge) => wheelCalls(bridge).slice(-1)[0] as { direction: number; steps: number } | undefined;

it("显式远端翻页：点上翻/下翻各发一次滚轮，方向与格数都对", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, panMode: "bar", setup: (b) => { b.sessions = SESSIONS; } });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await click(dom, "画面");
  await remoteTools(dom);
  await clickLabel(dom, "向远端画面上翻");
  await wait(200);
  expect(lastWheel(bridge)).toMatchObject({ direction: -1 });
  await clickLabel(dom, "向远端画面下翻");
  await wait(200);
  expect(lastWheel(bridge)).toMatchObject({ direction: 1 });
  // 合并后的格数只能在 1..8 之间（与 Rust 的 `clamp(1, 8)` 一致）。
  for (const body of wheelCalls(bridge)) {
    const steps = (body as { steps: number }).steps;
    expect(steps).toBeGreaterThanOrEqual(1);
    expect(steps).toBeLessThanOrEqual(8);
  }
  expect(scriptErrors()).toEqual([]);
});

it("远端翻页面板后退关闭、前进恢复，不抛异常", async () => {
  const { dom } = openPhone({ token: TOKEN, panMode: "bar", setup: (b) => { b.sessions = SESSIONS; } });
  await wait();
  await openSession(dom, "编译 NC 补丁");
  await click(dom, "画面");
  const depth = dom.window.history.state.depth;
  await remoteTools(dom);
  expect(dom.window.document.querySelector(".p1-dialog h2")?.textContent).toBe("远端翻页");
  dom.window.history.back(); await wait(80);
  // 退一层回到上一层工具面板；再前进要能复原「远端翻页」本身。
  expect(dom.window.document.querySelector(".p1-dialog h2")?.textContent).toBe("会话工具");
  expect(dom.window.history.state.depth).not.toBe(depth);
  dom.window.history.forward(); await wait(80);
  // 之前这里没有恢复回调，`overlay.reopen()` 抛异常，面板再也回不来。
  expect(dom.window.document.querySelector(".p1-dialog h2")?.textContent).toBe("远端翻页");
  expect(dom.window.document.querySelector(".terminal-frame")).not.toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("通知指向的会话已关闭：退回列表并说清原因", async () => {
  const { dom } = openPhone({ url: `${LAN}#session=gone`, token: TOKEN, setup: (b) => { b.sessions = SESSIONS; } });
  await wait(150);
  const doc = dom.window.document;
  expect(doc.querySelector(".terminal-frame")).toBeNull();
  expect(doc.querySelector(".notice.notification-notice")?.textContent).toContain("已关闭");
  expect(scriptErrors()).toEqual([]);
});

it("通知点开时如果它正等审批，直接进审批页而不是画面", async () => {
  const { dom } = openPhone({ url: `${LAN}#session=t1`, token: TOKEN, setup: (b) => { b.sessions = SESSIONS; } });
  await wait(150);
  expect(dom.window.document.querySelector(".approval")).not.toBeNull();
  expect(dom.window.document.querySelector(".terminal-frame")).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("🔴 滚轮的响应就是画面：请求带 since，回来直接画，不再为这一滚另发一条 /terminal", async () => {
  // 一滚之后的一屏：只换第 1 行。这才是服务端真实会回的东西（等到有新帧才回）。
  const after = { ...SCREEN, seq: 8, full: false, changed: [1], lines: { 1: [[0, "> 已滚动三行", -1, -1, 0]] } };
  const { dom, bridge } = openPhone({
    token: TOKEN,
    panMode: "bar",
    setup: (b) => { b.sessions = IDLE_SESSIONS; b.wheel = { status: 200, body: after }; }
  });
  await wait();
  await openSession(dom, "重构导出模块");
  await click(dom, "画面");
  await remoteTools(dom);
  await clickLabel(dom, "向远端画面下翻");
  await wait(80);

  // 请求体带上手里那一帧的编号：服务端据此只回增量，手机也能把响应直接当帧用。
  expect(lastWheel(bridge)).toMatchObject({ direction: 1, since: SCREEN.seq });
  // 那一行已经落到画面上了。
  const rows = dom.window.document.querySelectorAll(".term-line");
  expect(rows[1]?.textContent).toContain("已滚动三行");
  expect(scriptErrors()).toEqual([]);
});

it('实时画面竖滑直接发送电脑滚轮，不因手机内容可滚动而变成历史阅读', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, '编译 NC 补丁');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  Object.defineProperties(frame, { clientHeight: { value: 300 }, scrollHeight: { value: 1000 } });
  frame.scrollTop = 200;
  for (const [y, direction] of [[380, -1], [200, 1]]) {
    frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
    const event = touchEvent(dom, 'touchmove', 100, y); frame.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    frame.dispatchEvent(touchEvent(dom, 'touchend', 100, y));
    await wait(80);
    expect(lastWheel(bridge)).toMatchObject({ direction });
  }
  expect(historyCalls(bridge)).toHaveLength(0);
  expect(dom.window.document.querySelector<HTMLElement>('.reader-latest')?.hidden).toBe(true);
  expect(frame.querySelector<HTMLElement>('.term-shift')?.style.transform).toBe('');
  expect(scriptErrors()).toEqual([]);
});

it('横滑、轻触、双指及取消后的移动不会触发远端滚轮，下一次竖滑正常', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(dom, '重构导出模块');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  for (const [x,y] of [[100,305],[220,305]]) {
    frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
    const event = touchEvent(dom, 'touchmove', x, y); frame.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    frame.dispatchEvent(touchEvent(dom, 'touchend', x, y));
  }
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  const pinch = new dom.window.Event('touchmove', { bubbles: true, cancelable: true });
  Object.defineProperty(pinch, 'touches', { value: [{ clientX: 100, clientY: 250 }, { clientX: 160, clientY: 350 }] });
  frame.dispatchEvent(pinch);
  expect(pinch.defaultPrevented).toBe(false);
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 180));
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  frame.dispatchEvent(touchEvent(dom, 'touchcancel', 100, 300));
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 180));
  await wait(80);
  expect(wheelCalls(bridge)).toHaveLength(0);
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 240));
  frame.dispatchEvent(touchEvent(dom, 'touchend', 100, 240));
  await wait(80);
  expect(lastWheel(bridge)).toMatchObject({ direction: 1 });
  expect(scriptErrors()).toEqual([]);
});

it('实时本地滚动不打开历史；显式读取历史后竖滑不写远端，返回实时恢复滚轮', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS;
    b.history = () => ({ status: 200, body: { snaps: [historySnap(3, 'retained')], more: false } });
  } });
  await wait(); await openSession(dom, '重构导出模块');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  Object.defineProperties(frame, { clientHeight: { value: 300 }, scrollHeight: { value: 1000 } });
  frame.scrollTop = 100; frame.dispatchEvent(new dom.window.Event('scroll'));
  frame.scrollTop = 10; frame.dispatchEvent(new dom.window.Event('scroll'));
  await wait(40);
  expect(historyCalls(bridge)).toHaveLength(0);
  expect(dom.window.document.querySelector<HTMLElement>('.reader-latest')?.hidden).toBe(true);
  await clickLabel(dom, '读取更早画面');
  expect(frame.classList.contains('terminal-remote-swipe')).toBe(false);
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  const event = touchEvent(dom, 'touchmove', 100, 200); frame.dispatchEvent(event);
  frame.dispatchEvent(touchEvent(dom, 'touchend', 100, 200));
  expect(event.defaultPrevented).toBe(false);
  expect(wheelCalls(bridge)).toHaveLength(0);
  await clickLabel(dom, '返回实时画面');
  expect(frame.classList.contains('terminal-remote-swipe')).toBe(true);
  expect(frame.querySelector<HTMLElement>('.reader-snapshot')?.hidden).toBe(true);
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 240)); await wait(60);
  expect(lastWheel(bridge)).toMatchObject({ direction: 1 });
  // 同一手势反向，按本次位移而非手势起点计算滚轮方向。
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 320));
  frame.dispatchEvent(touchEvent(dom, 'touchend', 100, 320)); await wait(60);
  expect(lastWheel(bridge)).toMatchObject({ direction: -1 });
  expect(scriptErrors()).toEqual([]);
});

it.each(['read', 'disconnected'] as const)('只读或断开的终端滑动不发送电脑滚轮 %s', async reason => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS.map(session => ({ ...session, connected: reason !== 'disconnected' }));
    if (reason === 'read') b.permission = 'read';
  } });
  await wait(); await openSession(dom, '重构导出模块');
  const frame = dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  expect(frame.classList.contains('terminal-remote-swipe')).toBe(false);
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  const event = touchEvent(dom, 'touchmove', 100, 200); frame.dispatchEvent(event);
  frame.dispatchEvent(touchEvent(dom, 'touchend', 100, 200)); await wait(50);
  expect(event.defaultPrevented).toBe(false);
  expect(wheelCalls(bridge)).toHaveLength(0);
  expect(historyCalls(bridge)).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it('未结束的旧手势在切换会话后不发送滚轮，新会话必须重新起手', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, '编译 NC 补丁');
  dom.window.document.querySelector('.terminal-frame')!.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  await clickLabel(dom, '返回会话列表'); await openSession(dom, '检查服务日志');
  const frame = dom.window.document.querySelector('.terminal-frame')!;
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 180)); await wait(50);
  expect(wheelCalls(bridge)).toHaveLength(0);
  frame.dispatchEvent(touchEvent(dom, 'touchstart', 100, 300));
  frame.dispatchEvent(touchEvent(dom, 'touchmove', 100, 240));
  frame.dispatchEvent(touchEvent(dom, 'touchend', 100, 240)); await wait(50);
  expect(lastWheel(bridge)).toMatchObject({ direction: 1 });
  expect(bridge.calls.filter(call => call.path.endsWith('/wheel')).every(call => call.path.includes('/t2/'))).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it('显式历史回看冻结内容和位置，后台新帧只提示；状态重画也不替换为新内容，返回实时才显示', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SILENT_SESSIONS; } });
  await wait(); await openSession(dom, '静默终端');
  await clickLabel(dom, '读取更早画面');
  const doc = dom.window.document, frame = doc.querySelector<HTMLElement>('.terminal-frame')!;
  frame.focus(); keyboard(dom, frame, 'x');
  Object.defineProperties(frame, { clientHeight: { value: 300 }, scrollHeight: { value: 1000 } });
  frame.scrollTop = 200; frame.dispatchEvent(new dom.window.Event('scroll')); await wait(30);
  const before = frame.textContent;
  bridge.terminal = () => ({ status: 200, body: { ...SCREEN, seq: 8, full: true, changed: [0,1], lines: {0:[[0,'新的实时内容',-1,-1,0]],1:[]} } });
  await wait(850);
  expect(frame.textContent).toBe(before); expect(frame.scrollTop).toBe(200);
  expect(doc.querySelector('.reader-latest')?.textContent).toContain('有新画面');
  bridge.sessions = [{ ...SILENT_SESSIONS[0], title: '回看中的新标题' }]; await wait(100);
  expect(doc.querySelector('.who b')?.textContent).toBe('回看中的新标题');
  expect(doc.querySelector('.reader-current')?.textContent).not.toContain('新的实时内容');
  await clickLabel(dom, '返回实时画面');
  expect(doc.querySelector('.reader-current')?.textContent).toContain('新的实时内容');
  expect(doc.querySelector<HTMLButtonElement>('.reader-latest')?.hidden).toBe(true);
  expect(scriptErrors()).toEqual([]);
});

it('普通正文可按手机宽度折行；表格、代码缩进与光标行保留列结构，冻结副本不受后续增量影响', () => {
  const { dom } = openPhone();
  const c = coreOf(dom) as MobileCore & { copyTerminal(v: TerminalView): TerminalView; isWideTerminalRow(t: string, cursor?: boolean): boolean; isRuleRow(t: string): boolean };
  expect(c.isWideTerminalRow('普通的终端说明文字')).toBe(false);
  for (const text of ['│ 位置 │ 用途 │','NAME    STATUS','    return value;','+------+-----+']) expect(c.isWideTerminalRow(text)).toBe(true);
  expect(c.isWideTerminalRow('输入',true)).toBe(true);
  // 只有纯画线行算「装饰线」。含角/竖线的框、带文字的分割线、ASCII 横线都不算——
  // 换掉它们等于改写原文，而 ASCII `---` 常出现在用户代码里。
  expect(c.isRuleRow('────────────────────────────────────')).toBe(true);
  expect(c.isRuleRow('  ━━━━━━━━━━━  ')).toBe(true);
  expect(c.isRuleRow('┌──────────────────────────────────┐')).toBe(false);
  expect(c.isRuleRow('────────── 已完成 3 项 ──────────')).toBe(false);
  expect(c.isRuleRow('------------------------------------')).toBe(false);
  expect(c.isRuleRow('─────')).toBe(false);
  const live = c.emptyTerminal(); c.applyFrame(live, SCREEN); const frozen = c.copyTerminal(live);
  c.applyFrame(live, { ...SCREEN, seq: 8, changed: [0], lines: {0:[[0,'已变化',-1,-1,0]]} });
  expect(c.lineText(frozen.lines[0])).toBe('$ claude'); expect(c.lineText(live.lines[0])).toBe('已变化');
});

/** 一屏历史：`n` 号，两行内容，行文本带 `tag` 便于断言翻到的是哪一屏。 */
function historySnap(n: number, tag: string) {
  return {
    n,
    cols: 10,
    rows: 2,
    lines: { "0": [[0, tag + "0", -1, -1, 0]], "1": [[0, tag + "1", -1, -1, 0]] },
    defaultFg: "#ffffff",
    defaultBg: "#000000"
  };
}

const historyCalls = (bridge: Bridge) =>
  bridge.calls.filter((call) => call.path.includes("/history")).map((call) => call.path);

async function searchPhone(dom: JSDOM, query: string, scope?: 'screen' | 'record') {
  const doc = dom.window.document;
  if (!doc.querySelector('.terminal-search')) await clickLabel(dom, '搜索终端与记录');
  const range = doc.querySelector<HTMLSelectElement>('[aria-label="搜索范围"]')!;
  if (scope) { range.value = scope;range.dispatchEvent(new dom.window.Event('change', { bubbles: true })); }
  const input = doc.querySelector<HTMLInputElement>('[aria-label="搜索内容"]')!;
  input.value = query;input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  doc.querySelector('.terminal-search')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(100);
}

it('统一搜索可以查当前画面和已载入记录，切换范围与上下个结果不会发送远端输入', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS;b.permission = 'read';
    b.transcript = () => ready(REV, [FIRST_TURN, { ...SECOND_TURN, prompt: '再核对一次补丁', reply: '第二处命中' }]);
  } });
  await wait();await openSession(dom, '重构导出模块');
  await searchPhone(dom, '读取文件', 'screen');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toMatch(/1\s*[/／]\s*1/);
  await searchPhone(dom, '补丁', 'record');
  expect(dom.window.document.querySelector('.message-list')).not.toBeNull();
  expect(dom.window.document.querySelector('.search-status')?.textContent).toMatch(/1\s*[/／]\s*2/);
  await clickLabel(dom, '下一个搜索结果');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toMatch(/2\s*[/／]\s*2/);
  await clickLabel(dom, '上一个搜索结果');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toMatch(/1\s*[/／]\s*2/);
  expect(bridge.calls.filter(call => /\/(input|key|approval|wheel)$/.test(call.path))).toHaveLength(0);
  await clickLabel(dom, '关闭搜索');
  expect(dom.window.document.querySelector('.terminal-search')).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it('历史搜索命中精确打开那一屏，已淘汰画面显示原因而不打开相邻屏', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS;
    b.search = () => ({ status: 200, body: { matches: [{ n: 9, row: 0, text: '独有错误' }], truncated: false } });
    b.history = (_id, number) => ({ status: 200, body: { snaps: [historySnap(Number(number), '独有错误')], more: true } });
  } });
  await wait();await openSession(dom, '重构导出模块');
  await searchPhone(dom, '独有错误', 'screen');
  expect(historyCalls(bridge)).toContain('/api/sessions/t3/history?n=9');
  expect(dom.window.document.querySelector('[data-snap="9"]')).not.toBeNull();
  expect(dom.window.document.querySelector('.terminal-frame')?.textContent).toContain('独有错误');
  expect(dom.window.document.querySelector('.terminal-search')).not.toBeNull();
  bridge.history = () => ({ status: 404, body: { error: 'history-unavailable', message: '这屏历史已经淘汰' } });
  await searchPhone(dom, '另一处错误', 'screen');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toContain('这屏历史');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toContain('重新搜索');
  expect(scriptErrors()).toEqual([]);
});

it('旧查询迟到不能覆盖新查询的错误，关闭搜索后也不能重新打开历史', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS;
    b.search = (_id, query) => query === '新查询'
      ? { status: 503, body: { error: 'unreachable', message: '电脑暂时不可用' } }
      : { status: 200, body: { matches: [{ n: 9, row: 0, text: '旧查询' }], truncated: false } };
  } });
  await wait();await openSession(dom, '重构导出模块');
  const fetch = dom.window.fetch as (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<unknown>;
  let release!: () => void;
  dom.window.fetch = async (...args: Parameters<typeof fetch>) => {
    const answer = await fetch(...args);
    if (String(args[0]).includes('/search?q=' + encodeURIComponent('旧查询'))) await new Promise<void>(resolve => { release = resolve; });
    return answer;
  };
  await searchPhone(dom, '旧查询', 'screen');
  await searchPhone(dom, '新查询', 'screen');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toContain('历史搜索失败');
  expect(dom.window.document.querySelector('.search-status')?.textContent).toContain('联系不上电脑');
  await clickLabel(dom, '关闭搜索');release();await wait(100);
  expect(dom.window.document.querySelector('.terminal-search')).toBeNull();
  expect(historyCalls(bridge)).toEqual([]);
  expect(scriptErrors()).toEqual([]);
});

/** 最后一次历史请求的路径。`Array.prototype.at` 不在本仓的 target lib 里。 */
const lastHistory = (bridge: Bridge) => {
  const calls = historyCalls(bridge);
  return calls[calls.length - 1] ?? "";
};

it('历史快照接在同一滚动容器中，带最早编号读取并保持边界；返回实时不丢缓存', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = SESSIONS;
    b.history = (_id,before) => ({status:200,body:{snaps:[historySnap(before ? 2 : 3,before ? 'older' : 'newer')],more:!before}});
  } });
  await wait(); await openSession(dom,'编译 NC 补丁');
  const frame = dom.window.document.querySelector('.terminal-frame');
  await clickLabel(dom,'读取更早画面');
  expect(lastHistory(bridge)).not.toContain('before='); expect(frame?.textContent).toContain('newer0');
  await clickLabel(dom,'读取更早画面'); expect(lastHistory(bridge)).toContain('before=3');
  expect(dom.window.document.querySelector('.terminal-frame')).toBe(frame);
  expect(frame?.querySelectorAll('.reader-snapshot')).toHaveLength(2);
  expect(frame?.textContent).toContain('older0'); expect(frame?.textContent).toContain('newer0');
  expect(frame?.querySelector('.reader-current')?.textContent).toContain('$ claude');
  const calls=historyCalls(bridge).length; await clickLabel(dom,'返回实时画面');
  expect(historyCalls(bridge)).toHaveLength(calls); expect(frame?.querySelectorAll('.reader-snapshot')).toHaveLength(2);
  expect(scriptErrors()).toEqual([]);
});

it('历史开头与暂无历史不当成错误，不再重复请求；历史内容不泄漏到另一会话', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions=IDLE_SESSIONS; b.history=()=>({status:200,body:{snaps:[historySnap(1,'only')],more:false}});
  } });
  await wait(); await openSession(dom,'重构导出模块'); await clickLabel(dom,'读取更早画面');
  expect(dom.window.document.querySelector<HTMLButtonElement>('.reader-older')?.disabled).toBe(true);
  const count=historyCalls(bridge).length; await clickLabel(dom,'读取更早画面'); expect(historyCalls(bridge)).toHaveLength(count);
  await clickLabel(dom,'返回会话列表'); bridge.history=()=>({status:404,body:{error:'history-unavailable'}});
  await openSession(dom,'重构导出模块'); await clickLabel(dom,'读取更早画面');
  expect(dom.window.document.querySelector('.reader-older')?.textContent).toContain('还没有可回翻的历史');
  expect(dom.window.document.querySelector('.reader-snapshot')).toBeNull(); expect(dom.window.document.querySelector('.reader-error')).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it('历史读取失败保留当前内容并能重试；加载快照不停止后台实时请求', async () => {
  const { dom, bridge } = openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;b.history=()=>({status:500,body:{error:'failed'}})} });
  await wait(); await openSession(dom,'重构导出模块'); await clickLabel(dom,'读取更早画面');
  expect(dom.window.document.querySelector('.reader-error')).not.toBeNull();
  expect(dom.window.document.querySelector('.reader-current')?.textContent).toContain('$ claude');
  bridge.history=()=>({status:200,body:{snaps:[historySnap(3,'retry')],more:false}});
  await clickLabel(dom,'读取更早画面'); expect(dom.window.document.querySelector('.reader-error')).toBeNull();
  const before=bridge.calls.filter(c=>c.path.includes('/terminal')).length;
  await wait(2200); expect(bridge.calls.filter(c=>c.path.includes('/terminal')).length).toBeGreaterThan(before);
  expect(scriptErrors()).toEqual([]);
});

it('往上读取历史保留原可见内容的像素锚点，不改变当前画面节点', async () => {
  const { dom } = openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;b.history=(_id,before)=>({status:200,body:{snaps:[historySnap(before?3:4,'prepend')],more:!before}})} });
  await wait(); await openSession(dom,'重构导出模块');
  await clickLabel(dom,'读取更早画面');
  const frame=dom.window.document.querySelector<HTMLElement>('.terminal-frame')!, current=frame.querySelector('.reader-current');
  Object.defineProperties(frame,{clientHeight:{value:300},scrollHeight:{get:()=>1000+(frame.querySelectorAll('.reader-snapshot').length*200)}});
  frame.scrollTop=100;frame.dispatchEvent(new dom.window.Event('scroll'));await wait(20);
  frame.dispatchEvent(new dom.window.WheelEvent('wheel', { deltaY: -60 }));
  frame.scrollTop=10;frame.dispatchEvent(new dom.window.Event('scroll'));await wait(80);
  expect(frame.scrollTop).toBe(210);expect(frame.querySelector('.reader-current')).toBe(current);
  expect(scriptErrors()).toEqual([]);
});


it('返回实时使在途历史失效，迟到回包不再跳回顶部且可重新读取', async () => {
  const {dom,bridge}=openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;b.history=()=>({status:200,body:{snaps:[historySnap(3,'late')],more:true}})}});
  await wait();await openSession(dom,'重构导出模块');
  const fetch=dom.window.fetch as (path: string, init?: { method?: string; headers?: Record<string,string>; body?: string }) => Promise<unknown>;
  let release!:()=>void;
  dom.window.fetch=async (...args:Parameters<typeof fetch>)=>{
    const answer=await fetch(...args);
    if(String(args[0]).includes('/history')) await new Promise<void>(resolve=>{release=resolve;});
    return answer;
  };
  await clickLabel(dom,'读取更早画面');
  const frame=dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  Object.defineProperties(frame,{clientHeight:{value:300},scrollHeight:{value:900}});
  await clickLabel(dom,'返回实时画面');const top=frame.scrollTop;
  release();await wait(80);
  expect(frame.scrollTop).toBe(top);expect(frame.querySelector('.reader-snapshot')).toBeNull();
  expect(dom.window.document.querySelector<HTMLButtonElement>('.reader-older')?.disabled).toBe(false);
  expect(dom.window.document.querySelector<HTMLElement>('.reader-latest')?.hidden).toBe(true);
  dom.window.fetch=fetch;await clickLabel(dom,'读取更早画面');
  expect(historyCalls(bridge)).toHaveLength(2);expect(frame.textContent).toContain('late0');
  expect(scriptErrors()).toEqual([]);
});

it.each(['tab','popstate'])('显式回到画面取消已命中但仍在加载的历史搜索 %s', async navigation => {
  const {dom}=openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;b.search=()=>({status:200,body:{matches:[{n:3,row:0,text:'late0'}]}});b.history=()=>({status:200,body:{snaps:[historySnap(3,'late')],more:true}})}});
  await wait();await openSession(dom,'重构导出模块');
  const fetch=dom.window.fetch as (path: string, init?: { method?: string; headers?: Record<string,string>; body?: string }) => Promise<unknown>;let release!:()=>void;
  dom.window.fetch=async (...args:Parameters<typeof fetch>)=>{
    const answer=await fetch(...args);
    if(String(args[0]).includes('/history?n=')) await new Promise<void>(resolve=>{release=resolve;});
    return answer;
  };
  await searchPhone(dom,'late','screen');
  if(navigation==='tab') await clickLabel(dom,'查看终端画面');
  else {dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate',{state:{ccBridgeMobile:true,view:'session',sessionId:'t3',pane:'screen',panel:''}}));await wait(30);}
  release();await wait(80);
  expect(dom.window.document.querySelector('.reader-snapshot')).toBeNull();
  expect(dom.window.document.querySelector<HTMLElement>('.reader-latest')?.hidden).toBe(true);
  expect(dom.window.document.querySelector('.search-status')?.textContent).not.toContain('正在查找');
  expect(scriptErrors()).toEqual([]);
});

it.each([false,true])('实时有新帧后刷新历史入口与最新快照，回看期间保持已有历史 empty=%s', async empty => {
  const {dom,bridge}=openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;b.history=()=>empty?{status:404,body:{error:'history-unavailable'}}:{status:200,body:{snaps:[historySnap(3,'old')],more:false}}}});
  await wait();await openSession(dom,'重构导出模块');await clickLabel(dom,'读取更早画面');
  bridge.terminal=()=>({status:200,body:{...SCREEN,seq:8,full:true,changed:[0,1],lines:{0:[[0,'new live',-1,-1,0]],1:[]}}});
  bridge.history=()=>({status:200,body:{snaps:[historySnap(9,'newest')],more:true}});
  await wait(2200);
  expect(dom.window.document.querySelectorAll('.reader-snapshot')).toHaveLength(empty?0:1);
  await clickLabel(dom,'返回实时画面');
  expect(dom.window.document.querySelector<HTMLButtonElement>('.reader-older')?.disabled).toBe(false);
  await clickLabel(dom,'读取更早画面');
  expect(lastHistory(bridge)).not.toContain('before=');
  expect(dom.window.document.querySelector('.reader-history')?.textContent).toContain('newest0');
  expect(dom.window.document.querySelector('.reader-history')?.textContent).not.toContain('old0');
  expect(scriptErrors()).toEqual([]);
});


it('历史满20屏淘汰尾部时仍按保留快照的位置锚定', async () => {
  const {dom}=openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;b.history=(_id,before)=>({status:200,body:{snaps:[historySnap(before?Number(before)-1:100,'snapshot')],more:true}})}});
  await wait();await openSession(dom,'重构导出模块');
  for(let i=0;i<20;i++) await clickLabel(dom,'读取更早画面');
  const frame=dom.window.document.querySelector<HTMLElement>('.terminal-frame')!;
  const proto=(dom.window as unknown as Window & typeof globalThis).HTMLElement.prototype;
  const original=proto.getBoundingClientRect;
  const metric=Object.getOwnPropertyDescriptor(proto,'offsetHeight');
  Object.defineProperty(proto,'offsetHeight',{configurable:true,get(){return this.classList.contains('reader-snapshot')?200:0;}});
  proto.getBoundingClientRect=function(){
    if(!this.classList.contains('reader-snapshot'))return original.call(this);
    const index=Array.from(frame.querySelectorAll('.reader-snapshot')).indexOf(this);
    return {top:index*200-frame.scrollTop,bottom:(index+1)*200-frame.scrollTop,left:0,right:100,width:100,height:200,x:0,y:0,toJSON:()=>({})};
  };
  Object.defineProperties(frame,{clientHeight:{value:300},scrollHeight:{get:()=>1000+frame.querySelectorAll('.reader-snapshot').length*200}});
  frame.scrollTop=100;frame.dispatchEvent(new dom.window.Event('scroll'));await wait(20);
  frame.dispatchEvent(new dom.window.WheelEvent('wheel', { deltaY: -60 }));
  frame.scrollTop=10;frame.dispatchEvent(new dom.window.Event('scroll'));await wait(80);
  expect(frame.querySelectorAll('.reader-snapshot')).toHaveLength(20);
  expect(frame.querySelector('.reader-snapshot')?.getAttribute('data-snap')).toBe('80');
  expect(frame.scrollTop).toBe(210);
  proto.getBoundingClientRect=original;
  if(metric)Object.defineProperty(proto,'offsetHeight',metric);else Reflect.deleteProperty(proto,'offsetHeight');
  expect(scriptErrors()).toEqual([]);
});


it('取消旧翻页偏好后外观仍能持久保存材质与明暗', async () => {
  const {dom}=openPhone({token:TOKEN,setup:b=>{b.sessions=IDLE_SESSIONS;}});
  await wait();await clickLabel(dom,'查看当前连接');
  await click(dom,'经典');await click(dom,'深色');
  expect(JSON.parse(dom.window.localStorage.getItem('ccBridge.mobileAppearance')||'null')).toEqual({material:'classic',mode:'dark'});
  expect(dom.window.document.documentElement.getAttribute('data-mobile-mode')).toBe('dark');
  await click(dom,'柔光玻璃');await click(dom,'浅色');
  expect(JSON.parse(dom.window.localStorage.getItem('ccBridge.mobileAppearance')||'null')).toEqual({material:'glass',mode:'light'});
  expect(scriptErrors()).toEqual([]);
});


it("记录说明真实来源，歧义响应清除旧记录而不是继续冒充当前终端", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "检查服务日志"); await clickLabel(dom, "查看会话记录");
  expect(text(dom)).toContain("项目参考记录");
  expect(text(dom)).toContain("可能属于其他终端");
  bridge.transcript = () => ({ status: 200, body: { status: "unavailable", reason: "ambiguous" } });
  await wait(100);
  expect(text(dom)).toContain("无法确认记录属于哪个终端");
  expect(dom.window.document.querySelectorAll(".turn")).toHaveLength(0);
  expect(scriptErrors()).toEqual([]);
});

it("搜索与轮询合并记录请求，等待同一回包后再搜索，不会被旧请求覆盖", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "检查服务日志");
  const original = dom.window.fetch as (path: string, init?: unknown) => Promise<ReturnType<typeof reply>>;
  let release!: (value: ReturnType<typeof reply>) => void, requests = 0;
  dom.window.fetch = (async (...args: Parameters<typeof original>) => {
    if (String(args[0]).includes("/transcript")) {
      requests++;
      return new Promise(resolve => { release = resolve; });
    }
    return original(...args);
  }) as typeof original;
  await clickLabel(dom, "查看会话记录");
  await searchPhone(dom, "NEW_SESSION", "record");
  await wait(80);
  expect(requests).toBe(1);
  bridge.transcript = () => ready("new-session:1:1", [{ ...FIRST_TURN, reply: "NEW_SESSION" }]);
  dom.window.fetch = original;
  release(reply(200, { status: "ready", rev: "new-session:1:1", source: "live-candidate", turns: [{ ...FIRST_TURN, reply: "NEW_SESSION" }] }));
  await wait(100);
  expect(text(dom)).toContain("NEW_SESSION");
  expect(dom.window.document.querySelector(".search-status")?.textContent).toContain("1 / 1");
  expect(text(dom)).not.toContain("正在查找");
  expect(scriptErrors()).toEqual([]);
});

it("记录请求恢复但内容未变时清除旧错误与详情", async () => {
  let mode = "ready";
  const { dom } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = SESSIONS;
    b.transcript = () => mode === "ready" ? ready(REV, [FIRST_TURN]) : mode === "error"
      ? { status: 503, body: { error: "unreachable", message: "旧连接错误", detail: "旧详情" } }
      : { status: 200, body: { status: "unchanged" } };
  } });
  await wait(); await openSession(dom, "检查服务日志"); await clickLabel(dom, "查看会话记录");
  mode = "error"; await wait(100);
  expect(dom.window.document.querySelector(".record-panel .msg.bad")).not.toBeNull();
  mode = "unchanged"; await wait(100);
  expect(dom.window.document.querySelector(".record-panel .msg.bad")).toBeNull();
  expect(text(dom)).toContain(FIRST_TURN.reply);
  expect(scriptErrors()).toEqual([]);
});

it("画面请求恢复但帧未变时清除错误提示，保留原有画面", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "检查服务日志");
  bridge.terminal = () => ({ status: 503, body: { error: "unreachable", message: "旧画面错误" } });
  dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange")); await wait();
  expect(text(dom)).toContain("联系不上电脑，请检查网络后重试。");
  bridge.terminal = () => ({ status: 200, body: { seq: SCREEN.seq, unchanged: true } });
  dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange")); await wait();
  expect(text(dom)).not.toContain("联系不上电脑，请检查网络后重试。");
  expect(dom.window.document.querySelector(".terminal-frame")?.textContent).toContain("claude");
  expect(scriptErrors()).toEqual([]);
});

it("列表、会话和工具的浏览器前进后退保持层级，重开不会增加重复记录", async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); const initialLength = dom.window.history.length;
  await openSession(dom, "检查服务日志");
  expect(dom.window.history.length).toBe(initialLength + 1);
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector(".conversation")).toBeNull();
  dom.window.history.forward(); await wait();
  expect(dom.window.document.querySelector(".conversation")).not.toBeNull();
  await clickLabel(dom, "更多会话操作"); await clickLabel(dom, "阅读显示");
  expect(dom.window.document.querySelector("dialog h2")?.textContent).toBe("阅读显示");
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector("dialog h2")?.textContent).toBe("会话工具");
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector("dialog")).toBeNull();
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector(".conversation")).toBeNull();
  dom.window.history.forward(); await wait(); dom.window.history.forward(); await wait();
  expect(dom.window.document.querySelector("dialog h2")?.textContent).toBe("会话工具");
  await clickLabel(dom, "关闭工具面板");
  expect(dom.window.document.querySelector("dialog")).toBeNull();
  await clickLabel(dom, "返回会话列表");
  expect(dom.window.document.querySelector(".conversation")).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("连接设置和退出确认使用同一返回层级，撤销令牌后前进不会恢复界面", async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "检查服务日志");
  dom.window.document.querySelector<HTMLButtonElement>(".connection-status")!.click(); await wait();
  expect(dom.window.document.querySelector(".device-page")).not.toBeNull();
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector(".conversation")).not.toBeNull();
  dom.window.history.forward(); await wait();
  dom.window.document.querySelector<HTMLButtonElement>(".logout")!.click(); await wait();
  expect(dom.window.document.querySelector(".exit-dialog")).not.toBeNull();
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector("dialog")).toBeNull();
  dom.window.history.forward(); await wait();
  await click(dom, "确认退出");
  dom.window.history.back(); await wait(); dom.window.history.forward(); await wait();
  expect(text(dom)).toContain("已退出此设备");
  expect(dom.window.document.querySelector(".conversation")).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("全屏阅读关闭字号后仍可阅读，填入文件路径后返回直接到列表", async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "检查服务日志");
  await clickLabel(dom, "更多会话操作"); await clickLabel(dom, "全屏阅读");
  expect(dom.window.document.body.classList.contains("mobile-reading")).toBe(true);
  expect(dom.window.history.state.depth).toBe(1);
  await clickLabel(dom, "阅读显示"); await clickLabel(dom, "关闭工具面板");
  expect(dom.window.document.body.classList.contains("mobile-reading")).toBe(true);
  await clickLabel(dom, "退出全屏阅读");
  const original = dom.window.fetch as (path: string, init?: unknown) => Promise<ReturnType<typeof reply>>;
  dom.window.fetch = async (...args: Parameters<typeof original>) => String(args[0]).includes("/files?")
    ? reply(200, { path: "/srv/app", entries: [{ name: "test.txt", isDir: false, size: 5 }], truncated: false }) : original(...args);
  await clickLabel(dom, "更多会话操作"); await clickLabel(dom, "查看文件");
  await clickLabel(dom, "文件：test.txt"); await clickLabel(dom, "填入输入框");
  expect(dom.window.document.querySelector("dialog")).toBeNull();
  const input = dom.window.document.querySelector<HTMLTextAreaElement>(".compose-input")!;
  expect(input.value).toBe("'/srv/app/test.txt'"); expect(dom.window.document.activeElement).toBe(input);
  expect(dom.window.history.state.depth).toBe(1);
  dom.window.history.back(); await wait();
  expect(dom.window.document.querySelector(".conversation")).toBeNull();
  expect(dom.window.document.querySelector("dialog")).toBeNull(); expect(scriptErrors()).toEqual([]);
});

it.each(["返回目录按钮", "浏览器返回"])("文件操作通过%s回到目录时恢复原位置和焦点", async route => {
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(); await openSession(dom, "检查服务日志");
  const original = dom.window.fetch as (path: string, init?: unknown) => Promise<ReturnType<typeof reply>>;
  dom.window.fetch = async (...args: Parameters<typeof original>) => String(args[0]).includes("/files?")
    ? reply(200, { path: "/srv/app", entries: [{ name: "service.log", isDir: false, size: 5 }], truncated: false }) : original(...args);
  await clickLabel(dom, "更多会话操作"); await clickLabel(dom, "查看文件");
  dom.window.document.querySelector<HTMLElement>(".p1-body")!.scrollTop = 240;
  await clickLabel(dom, "文件：service.log");
  if (route === "返回目录按钮") await clickLabel(dom, "返回目录");
  else { dom.window.history.back(); await wait(); }
  const directory = dom.window.document.querySelector<HTMLElement>(".p1-body")!;
  expect(directory.scrollTop).toBe(240);
  expect(dom.window.document.activeElement?.getAttribute("aria-label")).toBe("文件：service.log");
  expect(scriptErrors()).toEqual([]);
});

it("平板轮询保留未变化的会话按钮，实际状态变化仍更新列表", async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, width: 1180, setup: b => { b.sessions = SESSIONS.map(s => ({ ...s })); } });
  await wait(); const row = dom.window.document.querySelector<HTMLButtonElement>('button.session')!;
  await wait(100); expect(dom.window.document.querySelector('button.session')).toBe(row);
  bridge.sessions[0].label = "状态已变化"; await wait(100);
  expect(dom.window.document.querySelector('button.session')!.textContent).toContain("状态已变化");
  expect(scriptErrors()).toEqual([]);
});

it("页面缩放与平移不会改变键盘布局，恢复正常缩放后仍能避开键盘", async () => {
  let viewport!: EventTarget & { height: number; offsetTop: number; scale: number };
  const { dom } = openPhone({ token: TOKEN, beforeBoot: win => {
    viewport = Object.assign(new win.EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(win, "visualViewport", { value: viewport });
    Object.defineProperty(win.document.documentElement, "clientHeight", { value: 844 });
  } });
  await wait(); const style = dom.window.document.documentElement.style;
  const fit = (height: number, scale: number, offsetTop = 0) => { Object.assign(viewport, { height, scale, offsetTop }); viewport.dispatchEvent(new dom.window.Event("resize")); };
  expect(style.getPropertyValue("--app-height")).toBe("844px");
  fit(422, 2); fit(422, 2, 150);
  expect(style.getPropertyValue("--app-height")).toBe("844px");
  expect(style.getPropertyValue("--compose-bottom")).toBe("0px");
  fit(500, 1);
  expect(style.getPropertyValue("--app-height")).toBe("500px");
  expect(style.getPropertyValue("--compose-bottom")).toBe("344px");
  fit(250, 2);
  expect(style.getPropertyValue("--app-height")).toBe("500px");
  expect(style.getPropertyValue("--compose-bottom")).toBe("344px");
  fit(844, 1);
  expect(style.getPropertyValue("--compose-bottom")).toBe("0px");
  expect(scriptErrors()).toEqual([]);
});

it.each(["blur", "resize"])("键盘收起晚于失焦补测且不再发事件时仍恢复布局：%s", async trigger => {
  let viewport!: EventTarget & { height: number; offsetTop: number; scale: number };
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = SESSIONS; }, beforeBoot: win => {
    viewport = Object.assign(new win.EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(win, "visualViewport", { value: viewport });
    Object.defineProperty(win.document.documentElement, "clientHeight", { value: 844 });
  } });
  await wait(); await openSession(dom, "检查服务日志");
  const field = composeField(dom); field.focus();
  viewport.height = 500; viewport.dispatchEvent(new dom.window.Event("resize"));
  const style = dom.window.document.documentElement.style;
  expect(style.getPropertyValue("--compose-bottom")).toBe("344px");
  if (trigger === "blur") field.blur();
  else viewport.dispatchEvent(new dom.window.Event("resize")); // 系统收起键盘也可能保留焦点。
  await wait(450);
  viewport.height = 844; // 部分浏览器先发事件，动画结束更新数值时不再发事件。
  await wait(450);
  expect(style.getPropertyValue("--app-height")).toBe("844px");
  expect(style.getPropertyValue("--compose-bottom")).toBe("0px");
  if (trigger === "resize") expect(dom.window.document.activeElement).toBe(field);
  expect(scriptErrors()).toEqual([]);
});

it("通知冷启动鉴权后进入目标终端，只携带会话编号；失效目标有说明", async () => {
  const { dom } = openPhone({ url: LAN + "#session=t2", token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(120);
  expect(dom.window.history.state.sessionId).toBe("t2");
  expect(dom.window.document.querySelector(".conversation")).not.toBeNull();
  expect(dom.window.location.hash).toBe("");
  const missing = openPhone({ url: LAN + "#session=closed", token: TOKEN, setup: b => { b.sessions = SESSIONS; } });
  await wait(120);
  expect(text(missing.dom)).toContain("通知关联的会话已关闭或不可访问");
  expect(missing.dom.window.document.querySelector(".conversation")).toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it("通知目标保留到配对和首次状态返回之后，不用空的预加载列表判定目标失效", async () => {
  const { dom } = openPhone({ url: LAN + "pair/#code=valid&session=t2", setup: b => { b.sessions = SESSIONS; } });
  await wait(); await click(dom, "确认连接"); await wait(100);
  expect(dom.window.history.state.sessionId).toBe("t2");
  expect(dom.window.document.querySelector(".conversation")).not.toBeNull();
  expect(text(dom)).not.toContain("通知关联的会话已关闭");
  expect(scriptErrors()).toEqual([]);
});

it('折行开启时不画光标条，默认不折行时光标条按列定位', async () => {
  // 折行把源行拆成多个视觉行，`left: <列>ch` 不再对应真实光标位置（列数超一屏时直接出界被裁）。
  const wrapOn = openPhone({ token: TOKEN, beforeBoot: w => w.localStorage.setItem('ccBridge.mobileWrap', 'on'), setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(wrapOn.dom, '重构导出模块');
  expect(wrapOn.dom.window.document.body.classList.contains('mobile-wrap')).toBe(true);
  expect(wrapOn.dom.window.document.querySelectorAll('.reader-current .term-caret').length).toBe(0);

  // 默认不折行：一行一格，光标条必须还在原来那列上。
  const wrapOff = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(wrapOff.dom, '重构导出模块');
  expect(wrapOff.dom.window.document.body.classList.contains('mobile-wrap')).toBe(false);
  const carets = wrapOff.dom.window.document.querySelectorAll<HTMLElement>('.reader-current .term-caret');
  expect(carets.length).toBe(1);
  expect(carets[0].style.left).toBe('2ch');
});

it('折行打开时纯画线行画成一条边，不再折成多行横线', async () => {
  // TUI 的横线按终端列数铺满，折行会把一条线拆成两三行（带标题的那种还会把中间的字
  // 挤成单独一行）。判定只在折行模式下生效，所以两种状态各看一次。
  const rule = '─'.repeat(80);
  const frame = {
    seq: 9, full: true, cols: 80, rows: 3, changed: [0, 1, 2],
    lines: { 0: [[0, rule, -1, -1, 0]], 1: [[0, '说明文字', -1, -1, 0]], 2: [[0, rule, -1, -1, 0]] },
    defaultFg: '#c0caf5', defaultBg: '#1a1b26', cursor: { x: 9, y: 1, visible: true }
  };
  const boot = (wrap: boolean) => openPhone({
    token: TOKEN,
    beforeBoot: w => w.localStorage.setItem('ccBridge.mobileWrap', wrap ? 'on' : 'off'),
    setup: b => { b.sessions = IDLE_SESSIONS; b.terminal = () => ({ status: 200, body: frame }); }
  });

  const off = boot(false);
  await wait(); await openSession(off.dom, '重构导出模块');
  const offDoc = off.dom.window.document;
  await until(() => !!offDoc.querySelector('.reader-current .term-line'));
  expect(offDoc.querySelectorAll('.reader-current .term-rule').length).toBe(0);
  // 不折行时画线行仍是可横滑的宽行，原文一字不改。
  expect(offDoc.querySelectorAll('.reader-current .term-wide').length).toBe(1);

  const on = boot(true);
  await wait(); await openSession(on.dom, '重构导出模块');
  const onDoc = on.dom.window.document;
  // 折行渲染要多一次重排，满负载并行时 60ms 固定等待不够。
  await until(() => onDoc.querySelectorAll('.reader-current .term-rule').length === 2);
  const rules = onDoc.querySelectorAll('.reader-current .term-rule');
  expect(rules.length).toBe(2);
  expect(onDoc.querySelectorAll('.reader-current .term-rule .term-line').length).toBe(0);
  expect(rules[0].textContent).toBe('');
  // 中间那行正文照旧，没被误判成画线。
  expect(onDoc.querySelector('.reader-current')!.textContent).toContain('说明文字');
  expect(scriptErrors()).toEqual([]);
});

it('折行开关切换会重绘：关掉后画线行恢复原文，不再留下空壳', async () => {
  // 画线行是按「渲染那一刻」的折行状态决定画成原文还是一条边；只切 body class 时，
  // 已经生成的 `.term-rule` 会一直留着（高度 0、没有文字），原文再也回不来。
  const rule = '─'.repeat(80);
  const frame = {
    seq: 19, full: true, cols: 80, rows: 3, changed: [0, 1, 2],
    lines: { 0: [[0, rule, -1, -1, 0]], 1: [[0, '说明文字', -1, -1, 0]], 2: [[0, rule, -1, -1, 0]] },
    defaultFg: '#c0caf5', defaultBg: '#1a1b26', cursor: { x: 9, y: 1, visible: true }
  };
  const { dom } = openPhone({
    token: TOKEN,
    setup: b => { b.sessions = IDLE_SESSIONS; b.terminal = () => ({ status: 200, body: frame }); }
  });
  await wait(); await openSession(dom, '重构导出模块');
  const doc = dom.window.document;
  await until(() => !!doc.querySelector('.reader-current .term-line'));
  expect(doc.querySelectorAll('.reader-current .term-rule').length).toBe(0);
  await clickLabel(dom, '更多会话操作'); await clickLabel(dom, '阅读显示');
  await clickLabel(dom, '长行折行');
  await until(() => doc.querySelectorAll('.reader-current .term-rule').length === 2);
  await clickLabel(dom, '长行折行');
  await until(() => doc.querySelectorAll('.reader-current .term-rule').length === 0);
  // 原文回来了，不是留下一个 0 高的空壳。
  expect(doc.querySelector('.reader-current')!.textContent).toContain(rule.slice(0, 8));
  expect(doc.querySelectorAll('.reader-current .term-line').length).toBe(3);
  await clickLabel(dom, '关闭工具面板');
  expect(scriptErrors()).toEqual([]);
});

it('双指放大只改阅读字号，手势中不落盘、抬手落盘一次', async () => {
  // 布局宽度 jsdom 量不到，所以「按中心补偿滚动」交给真浏览器脚本（check-mobile-pan.mjs）；
  // 这里守的是更容易回归的一半：字号换算、落盘时机，以及「轻触不算缩放」。
  const { dom } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(dom, '重构导出模块');
  const doc = dom.window.document;
  const frame = doc.querySelector<HTMLElement>('.terminal-frame')!;
  const read = () => parseFloat(doc.documentElement.style.getPropertyValue('--mobile-terminal-font'));
  const touch = (type: string, points: Array<[number, number]>) => {
    const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY], i) => ({ identifier: i + 1, clientX, clientY })) });
    frame.dispatchEvent(event);
  };
  expect(read()).toBe(12);
  // 两根手指只是轻触、没有缩放：不能取消「适合宽度」，也不能落盘。
  doc.body.classList.add('mobile-fit');
  touch('touchstart', [[120, 400], [240, 400]]);
  touch('touchend', []);
  expect(doc.body.classList.contains('mobile-fit')).toBe(true);
  expect(dom.window.localStorage.getItem('ccBridge.mobileFontSize')).toBeNull();
  // 真正捏合后才接管显示方式并改字号。
  touch('touchstart', [[120, 400], [240, 400]]);
  touch('touchmove', [[60, 400], [300, 400]]);
  expect(doc.body.classList.contains('mobile-fit')).toBe(false);
  expect(read()).toBe(24);
  expect(dom.window.localStorage.getItem('ccBridge.mobileFontSize')).toBeNull();
  touch('touchend', []);
  expect(dom.window.localStorage.getItem('ccBridge.mobileFontSize')).toBe('24');
  expect(scriptErrors()).toEqual([]);
});

it('宽行键盘支持粘贴与中文提交，重绘后保留焦点，Tab 可离开终端', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(dom, '重构导出模块');
  const doc = dom.window.document;
  let wide = doc.querySelector<HTMLElement>('.reader-current .term-wide')!; wide.focus();
  const paste = new dom.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => '粘贴文字' } }); wide.dispatchEvent(paste);
  const commit = new dom.window.Event('compositionend', { bubbles: true });
  Object.defineProperty(commit, 'data', { value: '中文提交' }); wide.dispatchEvent(commit); await wait(80);
  expect(bridge.calls.filter(c => c.path.endsWith('/input')).map(c => (c.body as {text: string}).text).join('')).toBe('粘贴文字中文提交');
  bridge.terminal = () => ({ status: 200, body: { ...SCREEN, seq: 8, full: true } });
  keyboard(dom, wide, 'x'); await wait(1000);
  wide = doc.querySelector<HTMLElement>('.reader-current .term-wide')!;
  expect(doc.activeElement).toBe(wide);
  expect(keyboard(dom, wide, 'm', { ctrlKey: true }).defaultPrevented).toBe(true);
  expect(keyboard(dom, wide, 'Tab').defaultPrevented).toBe(false);
  expect(scriptErrors()).toEqual([]);
});

it('宽行聚焦时整页重绘（状态变化）后焦点仍回到同一个宽行块', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(dom, '重构导出模块');
  const doc = dom.window.document;
  doc.querySelector<HTMLElement>('.reader-current .term-wide')!.focus();
  // 会话列表变了 ⇒ 页面指纹变化 ⇒ 整页 replaceChildren（不是只重画终端那一块）。
  bridge.sessions = IDLE_SESSIONS.map(s => ({ ...s, label: s.label + " " }));
  await wait(1200);
  expect(doc.activeElement).toBe(doc.querySelector('.reader-current .term-wide'));
  expect(scriptErrors()).toEqual([]);
});

it('历史快照可按编号单独复制，更晚导航与最新历史仍保留20屏上限', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS; b.history = (_id, before) => ({ status: 200, body: { snaps: [historySnap(before ? Number(before)-1 : 100, 'snapshot')], more: true } });
  } });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText } });
  await wait(); await openSession(dom, '重构导出模块');
  for (let i=0;i<21;i++) await clickLabel(dom, '读取更早画面');
  const doc = dom.window.document;
  expect(doc.querySelectorAll('.reader-snapshot')).toHaveLength(20);
  expect(dom.window.history.state.depth).toBe(2);
  const next = doc.querySelector<HTMLElement>('[data-snap="81"]')!;
  next.scrollIntoView = vi.fn();
  await clickLabel(dom, '更晚的一屏');
  expect(next.scrollIntoView).toHaveBeenCalled();
  await clickLabel(dom, '复制历史画面 #81');
  expect(writeText).toHaveBeenLastCalledWith(['snapshot0', 'snapshot1'].join(String.fromCharCode(10)));
  await clickLabel(dom, '查看最新历史画面');
  expect(lastHistory(bridge)).toBe('/api/sessions/t3/history');
  expect(doc.querySelector('[data-snap="100"]')).not.toBeNull();
  expect(dom.window.history.state.depth).toBe(2);
  dom.window.history.back(); await wait(100);
  expect(doc.querySelector('.conversation')).not.toBeNull();
  dom.window.history.forward(); await wait(100);
  expect(doc.querySelector<HTMLElement>('.reader-latest')?.hidden).toBe(false);
  expect(doc.querySelector('[data-snap="100"]')).not.toBeNull();
  expect(scriptErrors()).toEqual([]);
});

it('回归修复：点击终端光标所在宽行后仍能用外接键盘输入', async () => {
  const { dom, bridge } = openPhone({ token: TOKEN, setup: b => { b.sessions = IDLE_SESSIONS; } });
  await wait(); await openSession(dom, '重构导出模块');
  const wide = dom.window.document.querySelector<HTMLElement>('.reader-current .term-wide')!;
  expect(wide).not.toBeNull(); wide.focus(); keyboard(dom, wide, 'x'); keyboard(dom, wide, 'Enter'); await wait(80);
  expect(bridge.calls.some(call => call.path.endsWith('/input') && (call.body as { text?: string }).text === 'x')).toBe(true);
  expect(bridge.calls.some(call => call.path.endsWith('/key') && (call.body as { key?: string }).key === 'enter')).toBe(true);
});

it('回归修复：查看历史快照时复制得到正在看的历史文字', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS; b.history = () => ({ status: 200, body: { snaps: [historySnap(3, '历史独有文字')], more: false } });
  } });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(dom.window.navigator, 'clipboard', { configurable: true, value: { writeText } });
  await wait(); await openSession(dom, '重构导出模块'); await clickLabel(dom, '读取更早画面');
  expect(dom.window.document.querySelector('.reader-snapshot')?.textContent).toContain('历史独有文字');
  await clickLabel(dom, '复制当前画面');
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('历史独有文字'));
});

it('回归修复：翻过20屏后可以无关键词回到最新历史', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS; b.history = (_id,before) => ({ status: 200, body: { snaps: [historySnap(before ? Number(before)-1 : 100, 'snapshot')], more: true } });
  } });
  await wait(); await openSession(dom, '重构导出模块');
  for (let i=0;i<21;i++) await clickLabel(dom,'读取更早画面');
  expect(dom.window.document.querySelector('[data-snap="100"]')).toBeNull();
  await clickLabel(dom,'返回实时画面');
  await clickLabel(dom,'读取更早画面');
  expect(dom.window.document.querySelector('[data-snap="100"]')).not.toBeNull();
});

it('回归修复：在历史中按浏览器返回应先回实时画面而非退出会话', async () => {
  const { dom } = openPhone({ token: TOKEN, setup: b => {
    b.sessions = IDLE_SESSIONS; b.history = () => ({ status: 200, body: { snaps: [historySnap(3, 'older')], more: false } });
  } });
  await wait(); await openSession(dom, '重构导出模块'); await clickLabel(dom,'读取更早画面');
  dom.window.history.back(); await wait(100);
  expect(dom.window.document.querySelector('.conversation')).not.toBeNull();
  expect(dom.window.document.querySelector<HTMLElement>('.reader-latest')?.hidden).toBe(true);
});
