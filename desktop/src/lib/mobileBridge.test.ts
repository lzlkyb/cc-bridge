// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  deviceActivity,
  entranceBlock,
  entranceNote,
  firewallLabel,
  hasEntrance,
  hostOf,
  onBackup,
  onRelay,
  permissionLabel,
  qrSecondsLeft,
  qrTarget,
  relativeTime,
  relayLine,
  sortDevices,
  summarizeMobile,
  tunnelLabel,
  type MobileDevice,
  type MobileStatus,
  type MobileTunnelStatus,
} from "./mobileBridge";

/* 手机页的纯逻辑在 src-tauri/mobile/web/core.js：它是嵌进 exe 的普通脚本，不走 vite，
   没有别的入口能 import 到它。这里直接读源文件求值，测的就是线上内联的那一份；
   同时拿它对照 Rust 侧的错误码——那是两边唯一的约定，没有类型帮着守。 */

/** desktop/ 的目录（import.meta.url 的基座在 vitest 版本间变过，两种都认）。 */
const DESKTOP = existsSync(new URL("../package.json", import.meta.url))
  ? new URL("../", import.meta.url)
  : new URL("../../", import.meta.url);
const readDesktop = (rel: string) => readFileSync(new URL(rel, DESKTOP), "utf8");

const CORE_SOURCE = readDesktop("src-tauri/mobile/web/core.js");
const TOKEN = "mb_" + "a".repeat(64);

interface Api {
  pairInfo(): Promise<unknown>;
  pair(code: string): Promise<unknown>;
  state(): Promise<unknown>;
  logout(): Promise<unknown>;
  handoff(): Promise<unknown>;
  lanHandoff(ticket: string): Promise<unknown>;
  transcript(id: string, known?: string): Promise<unknown>;
}

interface Ccb {
  STORAGE_KEY: string;
  parseHash(hash?: string | null): { code?: string; handoff?: string };
  createApi(opts: { fetchFn: typeof fetch; getToken: () => string }): Api;
  permissionLabel(permission: string): string;
  handoffUrl(lanUrl: unknown, ticket: string): string;
  relativeTime(ms: unknown, now: number): string;
  sessionState(session: unknown): { tone: string; text: string };
  pathTail(path: unknown): string;
  sessionKeyOf(rev: unknown): string;
  mergeTurns<T>(current: T[], incoming: T[]): { turns: T[]; changed: boolean };
  errorText(err?: { code?: string; message?: string } | null): string;
}

interface ApiError extends Error {
  code: string;
  status: number;
}

/** core.js 末尾把自己挂到 `window` 上：给它一个干净的对象，顺带证明它不碰别的全局。 */
function loadCcb(): Ccb {
  const win: Record<string, unknown> = {};
  new Function("window", CORE_SOURCE)(win);
  return win.CCB as Ccb;
}

const CCB = loadCcb();

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/** 入口自己超时、或隧道边缘回的错误页：没有 JSON 错误体。 */
function bodylessResponse(status: number, body: string | null): Response {
  return new Response(body, { status });
}

/** 建一个带令牌的接口客户端，`fetch` 按调用顺序出预设响应；没预设到的调用直接报错。 */
function apiWith(...responses: Array<Response | (() => Promise<Response>)>) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const next of responses) {
    if (typeof next === "function") fetchFn.mockImplementationOnce(next);
    else fetchFn.mockResolvedValueOnce(next);
  }
  const api = CCB.createApi({ fetchFn, getToken: () => TOKEN });
  return { fetchFn, api };
}

function firstCall(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>) {
  const [path, init = {}] = fetchFn.mock.calls[0];
  return {
    path: String(path),
    init,
    headers: init.headers as Record<string, string>
  };
}

async function failure(p: Promise<unknown>): Promise<ApiError> {
  return p.then(
    () => {
      throw new Error("这个调用应当失败");
    },
    (err: ApiError) => err
  );
}

describe("手机页纯逻辑 core.js", () => {
  describe("parseHash", () => {
    it("只认 code 与 handoff，其余键忽略", () => {
      expect(CCB.parseHash("#code=abc-123_x&from=camera")).toEqual({ code: "abc-123_x" });
      expect(CCB.parseHash("#handoff=ho_abc-123")).toEqual({ handoff: "ho_abc-123" });
      expect(CCB.parseHash("#ticket=abc&x=1")).toEqual({});
    });

    it("百分号编码要解码，加号按空格", () => {
      expect(CCB.parseHash("#code=a%2Bb%3Dc+d")).toEqual({ code: "a+b=c d" });
    });

    it("坏掉的百分号编码整对丢弃，不拖累别的键", () => {
      expect(CCB.parseHash("#bad=%E0%A4%A&code=ok")).toEqual({ code: "ok" });
    });

    it("空片段、没有等号、重复的键", () => {
      expect(CCB.parseHash("")).toEqual({});
      expect(CCB.parseHash("#")).toEqual({});
      expect(CCB.parseHash(null)).toEqual({});
      expect(CCB.parseHash("#code")).toEqual({});
      expect(CCB.parseHash("#code=one&code=two")).toEqual({ code: "two" });
    });
  });

  describe("createApi", () => {
    it("查配对信息：GET、不带令牌、不带 cookie、不读缓存", async () => {
      const { fetchFn, api } = apiWith(
        jsonResponse(200, { computerName: "dev-pc", defaultPermission: "approve" })
      );
      await expect(api.pairInfo()).resolves.toEqual({
        computerName: "dev-pc",
        defaultPermission: "approve"
      });
      const { path, init, headers } = firstCall(fetchFn);
      expect(path).toBe("/api/pair/info");
      expect(init.method).toBe("GET");
      expect(init.credentials).toBe("omit");
      expect(init.cache).toBe("no-store");
      expect(headers.Authorization).toBeUndefined();
    });

    it("提交配对：POST，请求体里只有配对码", async () => {
      const { fetchFn, api } = apiWith(jsonResponse(200, { token: TOKEN }));
      await api.pair("the-code");
      const { path, init, headers } = firstCall(fetchFn);
      expect(path).toBe("/api/pair");
      expect(init.method).toBe("POST");
      expect(headers["Content-Type"]).toBe("application/json");
      expect(JSON.parse(init.body as string)).toEqual({ code: "the-code" });
      expect(init.credentials).toBe("omit");
    });

    it("没有令牌时要鉴权的接口直接拒绝，一个请求都不发", async () => {
      const fetchFn = vi.fn<typeof fetch>();
      const api = CCB.createApi({ fetchFn, getToken: () => "" });
      const err = await failure(api.state());
      expect(err).toMatchObject({ code: "no-token", status: 401 });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it("令牌只进 Authorization 头，不进 URL 和请求体", async () => {
      const { fetchFn, api } = apiWith(jsonResponse(200, { ok: true }));
      await api.logout();
      const { path, init, headers } = firstCall(fetchFn);
      expect(path).toBe("/api/device/logout");
      expect(path).not.toContain(TOKEN);
      expect(String(init.body)).not.toContain(TOKEN);
      expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(headers["Content-Type"]).toBe("application/json");
    });

    it("服务端给的错误码、状态、文案原样带出", async () => {
      const { api } = apiWith(
        jsonResponse(410, { error: "expired", message: "二维码已过期，请重新扫码" })
      );
      const err = await failure(api.pair("x"));
      expect(err).toMatchObject({ code: "expired", status: 410, message: "二维码已过期，请重新扫码" });
      expect(err).toBeInstanceOf(Error);
    });

    it("没有错误体时按状态码判断：503 是电脑超时，530 是联系不上，其余保持 http", async () => {
      const timeout = await failure(apiWith(bodylessResponse(503, null)).api.state());
      expect(timeout).toMatchObject({ code: "timeout", status: 503 });

      // 隧道没起来时，Cloudflare 边缘回的就是这样一张 HTML 错误页。
      const edge = await failure(
        apiWith(bodylessResponse(530, "<html><h1>error code: 1033</h1></html>")).api.state()
      );
      expect(edge).toMatchObject({ code: "unreachable", status: 530 });

      const other = await failure(apiWith(bodylessResponse(404, null)).api.state());
      expect(other).toMatchObject({ code: "http", status: 404, message: "请求失败（404）" });
    });

    it("网络失败只说一句人话，不透传底层错误", async () => {
      const { api } = apiWith(() =>
        Promise.reject(new TypeError("NetworkError for http://10.0.7.191:7825/api/state"))
      );
      const err = await failure(api.state());
      expect(err).toMatchObject({ code: "network", status: 0, message: "联系不上电脑" });
      expect(err.message).not.toContain("10.0.7.191");
    });

    it("切换到直连：申请交接票要带令牌；凭票领令牌不带令牌，票在请求体里", async () => {
      const { fetchFn, api } = apiWith(jsonResponse(200, { ticket: "ho_t", lanUrl: "http://192.168.31.20:7825" }));
      await api.handoff();
      expect(firstCall(fetchFn)).toMatchObject({ path: "/api/handoff", headers: { Authorization: `Bearer ${TOKEN}` } });

      const lan = apiWith(jsonResponse(200, { token: TOKEN, entry: "lan" }));
      await lan.api.lanHandoff("ho_t");
      const { path, init } = firstCall(lan.fetchFn);
      expect(path).toBe("/api/lan-handoff");
      expect(path).not.toContain("ho_t");
      expect(JSON.parse(init.body as string)).toEqual({ ticket: "ho_t" });
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    });

    it("读会话记录：带令牌；手里的版本号放进查询串并转义，没有就不带", async () => {
      const unchanged = () => jsonResponse(200, { status: "unchanged" });
      const { fetchFn, api } = apiWith(unchanged(), unchanged());
      await api.transcript("tab-1");
      expect(firstCall(fetchFn)).toMatchObject({
        path: "/api/sessions/tab-1/transcript",
        headers: { Authorization: `Bearer ${TOKEN}` }
      });

      await api.transcript("tab/1", "a:12:34");
      expect(fetchFn.mock.calls[1][0]).toBe("/api/sessions/tab%2F1/transcript?known=a%3A12%3A34");
    });

    it("服务端随错误带来的补充说明要带给界面", async () => {
      const { api } = apiWith(
        jsonResponse(502, {
          error: "remote-unavailable",
          message: "暂时读不到这台服务器上的会话记录",
          detail: "未找到 SSH 连接"
        })
      );
      const err = (await failure(api.transcript("t1"))) as ApiError & { detail?: string };
      expect(err).toMatchObject({ code: "remote-unavailable", status: 502, detail: "未找到 SSH 连接" });
    });
  });

  describe("会话的状态与目录", () => {
    const session = (extra: Record<string, unknown>) => ({ connected: true, agent: null, ...extra });

    it("只转述 Claude Code 自报的状态：断开、没上报、等人、在干活、做完、出错", () => {
      expect(CCB.sessionState(session({ connected: false, agent: { state: "working" } }))).toEqual({
        tone: "neutral",
        text: "连接已断开"
      });
      expect(CCB.sessionState(session({}))).toEqual({ tone: "neutral", text: "程序状态未知" });
      expect(
        CCB.sessionState(session({ agent: { state: "blocked", kind: "permission" } }))
      ).toEqual({ tone: "warn", text: "等你确认权限" });
      expect(CCB.sessionState(session({ agent: { state: "blocked", kind: "question" } }))).toEqual({
        tone: "warn",
        text: "等你回答"
      });
      expect(CCB.sessionState(session({ agent: { state: "blocked", kind: "auth" } }))).toEqual({
        tone: "warn",
        text: "等你重新登录"
      });
      expect(CCB.sessionState(session({ agent: { state: "blocked", kind: null } }))).toEqual({
        tone: "warn",
        text: "已暂停，等你处理"
      });
      expect(CCB.sessionState(session({ agent: { state: "working", progress: 40.4 } }))).toEqual({
        tone: "ok",
        text: "处理中 40%"
      });
      expect(CCB.sessionState(session({ agent: { state: "working", progress: null } }))).toEqual({
        tone: "ok",
        text: "处理中"
      });
      expect(CCB.sessionState(session({ agent: { state: "done" } }))).toEqual({ tone: "ok", text: "已完成" });
      expect(CCB.sessionState(session({ agent: { state: "error" } }))).toEqual({ tone: "bad", text: "出错了" });
      expect(CCB.sessionState(session({ agent: { state: "idle" } }))).toEqual({ tone: "neutral", text: "空闲" });
      // 认不出的状态不编一句话出来。
      expect(CCB.sessionState(session({ agent: { state: "someday-new" } }))).toEqual({ tone: "neutral", text: "" });
    });

    it("目录只留最后两段，Windows 与 Unix 的写法都认", () => {
      expect(CCB.pathTail("/home/dev/work/nc")).toBe("work/nc");
      expect(CCB.pathTail("/workspace/nc/")).toBe("workspace/nc");
      expect(CCB.pathTail("/srv")).toBe("srv");
      expect(CCB.pathTail("D:\\work\\nc")).toBe("work/nc");
      expect(CCB.pathTail("C:\\")).toBe("C:");
      expect(CCB.pathTail("")).toBe("");
      expect(CCB.pathTail(null)).toBe("");
    });

    it("版本号里的会话编号：换了就是远端开了新会话", () => {
      expect(CCB.sessionKeyOf("6ba7b810-9dad:300:1000")).toBe("6ba7b810-9dad");
      expect(CCB.sessionKeyOf("")).toBe("");
      expect(CCB.sessionKeyOf(undefined)).toBe("");
    });
  });

  describe("把新拿来的几轮并进手里那份", () => {
    const turn = (prompt: string, reply = "", at: string | null = null, extra: Record<string, unknown> = {}) => ({
      prompt,
      reply,
      at,
      images: 0,
      clipped: false,
      ...extra
    });
    const prompts = (turns: Array<{ prompt: string }>) => turns.map((item) => item.prompt);

    it("手里是空的：整份接住", () => {
      const merged = CCB.mergeTurns([], [turn("一"), turn("二")]);
      expect(prompts(merged.turns)).toEqual(["一", "二"]);
      expect(merged.changed).toBe(true);
      // 新一批是空的：什么都不动，也不算变过（界面不重画）。
      expect(CCB.mergeTurns([turn("一")], [])).toEqual({ turns: [turn("一")], changed: false });
    });

    it("长了一轮就往后接，看过的不挪位；内容没变就不算变过", () => {
      const kept = [turn("一", "答一", "2026-01-01T10:00:00Z"), turn("二", "", "2026-01-01T10:05:00Z")];
      const same = CCB.mergeTurns(kept, kept);
      expect(same).toEqual({ turns: kept, changed: false });

      const grown = CCB.mergeTurns(kept, [kept[0], kept[1], turn("三", "", "2026-01-01T10:09:00Z")]);
      expect(prompts(grown.turns)).toEqual(["一", "二", "三"]);
      expect(grown.changed).toBe(true);
    });

    it("最后一轮的回复边做边长：只换那一轮；电脑只给最近几轮时，更早的留在手里", () => {
      const kept = [turn("一", "答一"), turn("二", ""), turn("三", "")];
      const merged = CCB.mergeTurns(kept, [turn("二", "答二"), turn("三", "答三（前半）")]);
      expect(prompts(merged.turns)).toEqual(["一", "二", "三"]);
      expect(merged.turns.map((item) => item.reply)).toEqual(["答一", "答二", "答三（前半）"]);
      expect(merged.changed).toBe(true);

      const longer = CCB.mergeTurns(merged.turns, [turn("三", "答三（前半）答三（后半）")]);
      expect(longer.turns.map((item) => item.reply)).toEqual(["答一", "答二", "答三（前半）答三（后半）"]);
    });

    it("没有提问时间就只认发言（回复会变，不能拿来认）；接不上就直接往后接", () => {
      const kept = [turn("一"), turn("二")];
      const merged = CCB.mergeTurns(kept, [turn("二", "答二"), turn("三")]);
      expect(prompts(merged.turns)).toEqual(["一", "二", "三"]);

      // 中间隔了十几轮：新一批的第一轮手里没有。
      const gap = CCB.mergeTurns(kept, [turn("十五"), turn("十六")]);
      expect(prompts(gap.turns)).toEqual(["一", "二", "十五", "十六"]);
      expect(gap.changed).toBe(true);
    });

    it("图片数、截短标记变了也算变过", () => {
      const kept = [turn("一", "答", null, { images: 0 })];
      expect(CCB.mergeTurns(kept, [turn("一", "答", null, { images: 2 })]).changed).toBe(true);
      expect(CCB.mergeTurns(kept, [turn("一", "答", null, { clipped: true })]).changed).toBe(true);
    });
  });

  describe("切换到直连的地址", () => {
    it("票放在片段里；地址末尾的斜杠不重复；票里的特殊字符要转义", () => {
      expect(CCB.handoffUrl("http://192.168.31.20:7825", "ho_a-b_c")).toBe(
        "http://192.168.31.20:7825/pair/#handoff=ho_a-b_c"
      );
      expect(CCB.handoffUrl("http://192.168.31.20:7825/", "t")).toBe("http://192.168.31.20:7825/pair/#handoff=t");
      expect(CCB.handoffUrl("http://192.168.31.20:7825//", "a&b=c")).toBe(
        "http://192.168.31.20:7825/pair/#handoff=a%26b%3Dc"
      );
    });
  });

  describe("给用户看的文字", () => {
    it("权限名", () => {
      expect(CCB.permissionLabel("approve")).toBe("终端控制与文件上传");
      expect(CCB.permissionLabel("read")).toBe("只读：终端、记录与文件");
    });

    it("相对时间：刚刚 / 分钟 / 小时 / 天；读不懂的时间返回空串", () => {
      const now = 1_700_000_000_000;
      expect(CCB.relativeTime(now - 30_000, now)).toBe("刚刚");
      expect(CCB.relativeTime(now - 5 * 60_000, now)).toBe("5 分钟前");
      expect(CCB.relativeTime(now - 3 * 3_600_000, now)).toBe("3 小时前");
      expect(CCB.relativeTime(now - 2 * 86_400_000, now)).toBe("2 天前");
      // 手机时钟比电脑快一点是常事，不能显示成负数。
      expect(CCB.relativeTime(now + 60_000, now)).toBe("刚刚");
      for (const bad of [0, -1, NaN, Infinity, undefined, null, "123"]) {
        expect(CCB.relativeTime(bad, now)).toBe("");
      }
    });

    it("几个最容易撞到的错误码，文案要各说各的事", () => {
      expect(CCB.errorText({ code: "timeout" })).toContain("超时");
      expect(CCB.errorText({ code: "expired" })).toContain("过期");
      expect(CCB.errorText({ code: "invalid" })).toContain("重新扫码");
      expect(CCB.errorText({ code: "unauthorized" })).toContain("重新扫码");
      expect(CCB.errorText({ code: "misdirected" })).toContain("扫码");
      expect(CCB.errorText({ code: "cross-site" })).toContain("扫码");
      expect(CCB.errorText({ code: "http", message: "请求失败（404）" })).toBe("请求失败（404）");
      expect(CCB.errorText(null)).toBe("出了点问题，请稍后重试。");
    });

    it("Rust 侧会回的每个错误码，手机页都有一句专门的话（不把英文码甩给用户）", () => {
      // 写入处理器已拆到 http_write.rs，两个文件都要扫；
      // json_error(StatusCode::X, "code", "文案") 会被 cargo fmt 拆成多行。
      const httpSources = [
        "src-tauri/src/mobile/http.rs",
        "src-tauri/src/mobile/http_write.rs"
      ];
      const httpCodes = httpSources.flatMap((file) =>
        [...readDesktop(file).matchAll(/StatusCode::[A-Z_]+,\s*"([a-z]+(?:-[a-z]+)*)"/g)].map(
          (m) => m[1]
        )
      );
      // guard.rs：Rejection::X => "code"。
      const guardCodes = [
        ...readDesktop("src-tauri/src/mobile/guard.rs").matchAll(/Rejection::\w+ => "([a-z-]+)"/g)
      ].map((m) => m[1]);
      // desktop-unavailable 由 http_write.rs 的超时分支按条件选中，不在 json_error 的第二个参数位。
      const codes = [...new Set([...httpCodes, ...guardCodes, "desktop-unavailable"])].sort();
      expect(codes).toEqual([
        "bad-request",
        "banned",
        "busy",
        "cross-site",
        "desktop-unavailable",
        "entry-closed",
        "execution-unknown",
        "expired",
        "handoff-expired",
        "handoff-invalid",
        "history-unavailable",
        "internal",
        "invalid",
        "invalid-query",
        "invalid-target",
        "keys-busy",
        "lan-offline",
        "misdirected",
        "mouse-busy",
        "no-lan-address",
        "no-token",
        "not-found",
        "not-now",
        "not-waiting",
        "operation-conflict",
        "rate-limited",
        "read-only",
        "remote-unavailable",
        "screen-unavailable",
        "session-disconnected",
        "session-not-found",
        "tls-required",
        "unauthorized",
        "unknown-key",
        "upgrade-unsupported"
      ]);
      for (const code of codes) {
        // 这三个要把电脑端的具体原因原样带给用户（下面单独钉），其余必须是固定文案。
        if (
          code === "not-waiting" ||
          code === "not-now" ||
          code === "execution-unknown"
        ) {
          continue;
        }
        const own = CCB.errorText({ code });
        const echoed = CCB.errorText({ code, message: "<服务端原话>" });
        expect(own, code).not.toContain("<服务端原话>");
        expect(echoed, code).toBe(own);
      }
      expect(CCB.errorText({ code: "session-not-found" })).toContain("回到列表");
      // 审批相关：电脑端给的驳回原因（终端关了 / 断线了 / 已经处理过了）比固定文案有用得多。
      expect(CCB.errorText({ code: "not-waiting", message: "这个终端已经断开" })).toBe(
        "这个终端已经断开"
      );
      // 发消息相关：电脑端会说自己为什么不发（还在干活 / 在等你确认），这比「请稍后再试」有用。
      expect(CCB.errorText({ code: "not-now", message: "它还在干活，等它回到输入框再发" })).toBe(
        "它还在干活，等它回到输入框再发"
      );
      expect(CCB.errorText({ code: "not-now" })).toContain("稍后");
      // 正文清洗的三个码是 `TextError::code()` 给的（不是字面量），上面那个扫描够不着，
      // 所以在这里显式登记：改名字会让手机上只剩一句兜底，必须有人拦。
      expect(CCB.errorText({ code: "control-chars" })).toContain("控制字符");
      expect(CCB.errorText({ code: "control-chars" })).toContain("按键板");
      expect(CCB.errorText({ code: "empty-input" })).toContain("没有内容");
      expect(CCB.errorText({ code: "input-too-long" })).toContain("太长了");
      expect(CCB.errorText({ code: "not-waiting" })).toContain("电脑");
      expect(CCB.errorText({ code: "read-only" })).toContain("电脑上处理");
      expect(CCB.errorText({ code: "desktop-unavailable" })).toContain("电脑");
      expect(CCB.errorText({ code: "busy" })).toContain("稍后再试");
      // 键与正文不共用登记表：键被拒不能说「上一条还在处理」——它根本没有上一条。
      expect(CCB.errorText({ code: "keys-busy" })).toContain("按键");
      expect(CCB.errorText({ code: "keys-busy" })).not.toContain("上一条");
      expect(CCB.errorText({ code: "tls-required" })).toContain("TLS");
      expect(CCB.errorText({ code: "operation-conflict" })).toContain("重复");
      expect(CCB.errorText({ code: "execution-unknown" })).toContain("无法确认");
      expect(CCB.errorText({ code: "execution-unknown", message: "电脑已开始写入，结果未知" })).toBe(
        "电脑已开始写入，结果未知"
      );
      // 这一个写在 json! 宏里（回包还要带 detail），上面的扫描够不着，单独钉住。
      expect(CCB.errorText({ code: "remote-unavailable", message: "<服务端原话>" })).toBe(
        "暂时读不到这台服务器上的会话记录，稍后会自动重试。"
      );
    });
  });
});

describe("手机连接的状态文案", () => {
  const ready: MobileStatus = {
    enabled: true,
    running: true,
    lan: { port: 7825, urls: ["http://192.168.31.20:7825"], firewall: "allowed" },
    tunnel: null,
    relay: null,
    qr: null,
    devices: [],
    defaultPermission: "approve",
    lanEnabled: true,
    lastError: null,
  };
  const phone = (patch: Partial<MobileDevice> = {}): MobileDevice => ({
    id: "d1",
    name: "iPhone · Safari",
    permission: "approve",
    createdAtMs: 1,
    lastSeenMs: null,
    lastEntry: "lan",
    needsRescan: false,
    waitsRelay: false,
    connected: false,
    ...patch,
  });
  const tunnelUp = (patch: Partial<MobileTunnelStatus> = {}): MobileTunnelStatus => ({
    state: "ready",
    host: "abc-123.trycloudflare.com",
    readyAtMs: 1,
    retryAtMs: null,
    attempt: 0,
    lastError: null,
    ...patch,
  });
  const noHost = { host: null, readyAtMs: null };
  const verifying = (patch: Partial<MobileTunnelStatus> = {}): MobileTunnelStatus =>
    tunnelUp({
      state: "verifying",
      host: "pending-001.trycloudflare.com",
      readyAtMs: null,
      attempt: 0,
      lastError: null,
      ...patch,
    });

  it("先说有没有手机连着，再说入口能不能用，最后才是等人扫码", () => {
    expect(summarizeMobile(null)).toEqual({ text: "读取状态中", tone: "", connected: 0 });
    // 读不到快照时照实说读失败，不能停在「读取状态中」。
    expect(summarizeMobile(null, "IPC 断了")).toEqual({ text: "读取失败", tone: "bad", connected: 0 });
    expect(summarizeMobile({ ...ready, enabled: false })).toMatchObject({ text: "未开启", tone: "" });
    expect(summarizeMobile({ ...ready, running: false })).toMatchObject({
      text: "入口没有启动",
      tone: "bad",
    });
    expect(summarizeMobile(ready)).toMatchObject({ text: "等待扫码", tone: "" });
    expect(summarizeMobile({ ...ready, devices: [phone({ connected: true })] })).toEqual({
      text: "1 台手机已连接",
      tone: "ok",
      connected: 1,
    });
    // 已经连着的那台优先：直连被防火墙挡住，也不该把它说成「没连上」。
    const blocked = { ...ready.lan!, firewall: "blocked" as const };
    const live = { ...ready, lan: blocked, devices: [phone({ connected: true })] };
    expect(summarizeMobile(live).text).toBe("1 台手机已连接");
  });

  it("入口不能用时，把原因直接说在标题上", () => {
    expect(summarizeMobile({ ...ready, lan: null, lanEnabled: false })).toMatchObject({
      text: "没有可用的入口",
      tone: "warn",
    });
    expect(summarizeMobile({ ...ready, lan: null })).toMatchObject({
      text: "局域网直连没有启动",
      tone: "bad",
    });
    expect(
      summarizeMobile({ ...ready, lan: { ...ready.lan!, firewall: "blocked" } })
    ).toMatchObject({ text: "防火墙未放行", tone: "warn" });
    expect(summarizeMobile({ ...ready, devices: [phone({ needsRescan: true })] })).toMatchObject({
      text: "手机需重新扫码",
      tone: "warn",
    });
  });

  it("设备列表：在线的最前，其次是要重扫的，其余按上次活动倒序", () => {
    const offline = phone({ id: "off", lastSeenMs: 900 });
    const idle = phone({ id: "idle", lastSeenMs: 100 });
    const rescan = phone({ id: "rescan", needsRescan: true, lastSeenMs: 50 });
    const live = phone({ id: "live", connected: true, lastSeenMs: 10 });
    expect(sortDevices([offline, idle, rescan, live]).map((device) => device.id)).toEqual([
      "live",
      "rescan",
      "off",
      "idle",
    ]);
  });

  it("只有开着、在跑、且有够得着的入口时才出得了二维码", () => {
    expect(hasEntrance(ready)).toBe(true);
    expect(hasEntrance({ ...ready, enabled: false })).toBe(false);
    expect(hasEntrance({ ...ready, running: false })).toBe(false);
    expect(hasEntrance({ ...ready, lan: null })).toBe(false);
    expect(hasEntrance({ ...ready, lan: null, tunnel: tunnelUp() })).toBe(true);
  });

  it("有外网入口时，没开局域网直连也能扫；二维码优先走外网，哪个网络都扫得开", () => {
    const up = { ...ready, lan: null, lanEnabled: false, tunnel: tunnelUp() };
    expect(qrTarget(up)).toBe("tunnel");
    expect(summarizeMobile(up)).toMatchObject({ text: "等待扫码", tone: "" });
    expect(entranceNote(up)).toContain("任何网络");

    // 直连被防火墙挡住不影响外网扫码，但同网直连坏了仍要提醒。
    const blocked = { ...ready, lan: { ...ready.lan!, firewall: "blocked" as const }, tunnel: tunnelUp() };
    expect(qrTarget(blocked)).toBe("tunnel");
    expect(summarizeMobile(blocked)).toMatchObject({ text: "防火墙未放行", tone: "warn" });
  });

  it("外网入口还在建立、或起不来：二维码退回局域网，并且说清楚现在只有同一网络能用", () => {
    const connecting = { ...ready, tunnel: tunnelUp({ state: "connecting", ...noHost }) };
    expect(qrTarget(connecting)).toBe("lan");
    expect(entranceNote(connecting)).toContain("正在建立");
    expect(summarizeMobile(connecting)).toMatchObject({ text: "等待扫码" });

    const retry = {
      ...ready,
      tunnel: tunnelUp({ state: "retry", ...noHost, retryAtMs: 5_000, attempt: 2, lastError: "被限流" }),
    };
    expect(qrTarget(retry)).toBe("lan");
    expect(entranceNote(retry)).toContain("暂时连不上");
    expect(summarizeMobile(retry)).toMatchObject({ text: "等待扫码" });
    // 连外网的入口都没有时，标题不能还写着「等待扫码」。
    expect(entranceNote({ ...ready, lan: null })).toContain("没有可用的入口");
  });

  it("外网地址还没确认可访问：不出二维码，即使局域网直连开着，也不把可能解析不了的地址当可用", () => {
    const pending = { ...ready, tunnel: verifying() };
    expect(qrTarget(pending)).toBeNull();
    expect(hasEntrance(pending)).toBe(false);
    expect(entranceNote(pending)).toContain("还在生效");
    // 局域网入口在跑也不能拿它顶替：正在确认外网地址时，用户不该扫到一张可能打不开的码。
    expect(qrTarget({ ...ready, lan: null, tunnel: verifying() })).toBeNull();
    expect(summarizeMobile(pending)).toMatchObject({ text: "外网地址还在生效", tone: "" });
    // 有手机连着的时候，「N 台手机已连接」优先，不报地址生效中。
    expect(summarizeMobile({ ...pending, devices: [phone({ connected: true })] })).toMatchObject({
      text: "1 台手机已连接",
      tone: "ok",
    });
    // 外网地址确认可用之后才回到等待扫码。
    expect(qrTarget({ ...ready, tunnel: tunnelUp() })).toBe("tunnel");
  });

  it("外网地址还在生效的说明：初次确认与再次确认的文案不同，带域名与剩余秒数", () => {
    const now = 1_000_000;
    expect(tunnelLabel(verifying(), now)).toBe("地址生效中 · pending-001.trycloudflare.com · 正在确认能否访问…");
    expect(
      tunnelLabel(
        verifying({ attempt: 1, retryAtMs: now + 9_000, lastError: "域名解析失败（DNS 查不到这个地址）" }),
        now
      )
    ).toBe("地址还没生效 · pending-001.trycloudflare.com · 约 9 秒后再次确认");
    expect(tunnelLabel(verifying({ attempt: 1, retryAtMs: now + 9_000 }), now)).toBe(
      "正在确认外网地址能否访问…"
    );
    // 出不了码时的说明块也要说清原因，且不把 null 甩给用户。
    const block = entranceBlock({ ...ready, lan: null, lanEnabled: false, tunnel: verifying() });
    expect(block.title).toBe("外网地址还在生效");
    expect(block.text).not.toContain("null");
    const failed = entranceBlock({
      ...ready,
      lan: null,
      lanEnabled: false,
      tunnel: verifying({ attempt: 1, retryAtMs: now + 9_000, lastError: "域名解析失败（DNS 查不到这个地址）" }),
    });
    expect(failed.text).toContain("域名解析失败");
    expect(failed.tone).toBe("");
  });

  it("出不了二维码时，入口按钮、浮层、抽屉说的是同一句话", () => {
    const noLan = { ...ready, lan: null, lanEnabled: false };
    expect(entranceBlock({ ...ready, enabled: false })).toMatchObject({ title: "未开启", tone: "" });
    expect(entranceBlock({ ...ready, running: false })).toMatchObject({ title: "入口没有启动", tone: "bad" });
    expect(entranceBlock({ ...ready, lan: null })).toMatchObject({ title: "局域网直连没有启动", tone: "bad" });
    expect(entranceBlock(noLan)).toMatchObject({ title: "没有可用的入口", tone: "warn" });
    expect(entranceBlock({ ...noLan, tunnel: tunnelUp({ state: "connecting", ...noHost }) })).toMatchObject({
      title: "外网入口正在建立",
      tone: "",
    });
    expect(
      entranceBlock({ ...noLan, tunnel: tunnelUp({ state: "retry", ...noHost, retryAtMs: 1, attempt: 1, lastError: "被限流" }) })
    ).toMatchObject({ title: "外网入口稍后再试", tone: "bad" });
    expect(entranceBlock({ ...noLan, tunnel: tunnelUp({ state: "retry", ...noHost, retryAtMs: 1, attempt: 1 }) }).text).not.toContain("null");
    // 标题就是摘要：三处看到的必须是同一句。
    for (const status of [noLan, { ...noLan, tunnel: tunnelUp({ state: "connecting", ...noHost }) }]) {
      expect(summarizeMobile(status).text).toBe(entranceBlock(status).title);
    }
  });

  it("诊断页的外网入口一行：连上写域名，重试中写大约多久后再试", () => {
    const now = 1_000_000;
    expect(tunnelLabel(tunnelUp(), now)).toBe("已连接 · abc-123.trycloudflare.com");
    expect(tunnelLabel(tunnelUp({ state: "connecting", ...noHost }), now)).toBe("正在连接…");
    expect(tunnelLabel(tunnelUp({ state: "connecting", ...noHost, attempt: 2 }), now)).toBe("正在重试（第 3 次）…");
    expect(tunnelLabel(tunnelUp({ state: "retry", ...noHost, retryAtMs: now + 44_000 }), now)).toBe(
      "稍后再试 · 约 44 秒后自动重试"
    );
    expect(tunnelLabel(tunnelUp({ state: "retry", ...noHost, retryAtMs: now - 1 }), now)).toBe(
      "稍后再试 · 约 0 秒后自动重试"
    );
    expect(tunnelLabel(tunnelUp({ state: "retry", ...noHost, retryAtMs: null }), now)).toBe("连不上 · 已停止自动重试");
    expect(tunnelLabel(tunnelUp({ state: "retry", ...noHost, retryAtMs: now + 300_000 }), now)).toBe(
      "稍后再试 · 约 5 分钟后自动重试"
    );
    expect(tunnelLabel(null, now)).toBe("未开启");
  });

  it("固定地址与备用地址：说清此刻用的是哪个、为什么、要不要重扫", () => {
    const fixed = tunnelUp({ host: "abc.m.example.com" });
    const down = tunnelUp({ ...noHost, state: "connecting", attempt: 2, lastError: "本月中转流量已用完（下月恢复）" });

    const main: MobileStatus = { ...ready, tunnel: fixed, relay: fixed };
    expect([onRelay(main), onBackup(main)]).toEqual([true, false]);
    expect(relayLine(main)).toMatchObject({ text: "已连接", tone: "ok" });
    expect(summarizeMobile(main).text).toBe("等待扫码");

    const backup: MobileStatus = { ...ready, tunnel: tunnelUp(), relay: down };
    expect([onRelay(backup), onBackup(backup)]).toEqual([false, true]);
    expect(summarizeMobile(backup)).toMatchObject({ text: "正在用备用地址", tone: "warn" });
    expect(entranceNote(backup)).toBe(
      "本月中转流量已用完（下月恢复），正在用备用地址，恢复后自动切回。之前配对的手机到时自动可用，急用就扫这个码。"
    );
    // 中转刚恢复、还没切回去的那一分钟。
    expect(relayLine({ ...backup, relay: fixed })).toMatchObject({ text: "已恢复", tone: "ok" });
    // 第一次连，还没有结果：不能说成出了问题。
    expect(relayLine({ ...ready, relay: { ...down, attempt: 0, lastError: null } })).toMatchObject({
      text: "正在连接…",
      tone: "",
    });
    expect(relayLine({ ...ready, relay: down })?.note).toContain("正在自动重试");
    expect(relayLine(ready)).toBeNull();

    const waiting = phone({ waitsRelay: true });
    expect(deviceActivity(waiting, 0)).toBe("切回固定地址后自动可用 · 急用可重新扫码");
    expect(deviceActivity({ ...waiting, connected: true }, 0)).toBe("刚刚活跃");
  });

  it("倒计时向上取整，过期或没有码都是 0", () => {
    const qr = { url: "http://lan/pair/#code=x", kind: "lan" as const, expiresAtMs: 60_000 };
    expect(qrSecondsLeft(qr, 0)).toBe(60);
    expect(qrSecondsLeft(qr, 59_001)).toBe(1);
    expect(qrSecondsLeft(qr, 60_000)).toBe(0);
    expect(qrSecondsLeft(qr, 61_000)).toBe(0);
    expect(qrSecondsLeft(null, 0)).toBe(0);
  });

  it("设备行说明：要重扫的排最前，其次是在线，再是上次活动", () => {
    const now = 1_700_000_000_000;
    expect(deviceActivity(phone({ needsRescan: true, connected: true }), now)).toBe(
      "入口已更换 · 需重新扫码"
    );
    expect(deviceActivity(phone({ connected: true }), now)).toBe("刚刚活跃");
    expect(deviceActivity(phone({ lastSeenMs: now - 5 * 60_000 }), now)).toBe("5 分钟前活跃");
    expect(deviceActivity(phone({ lastSeenMs: null }), now)).toBe("配对后还没有打开过");
  });

  it("相对时间与权限、防火墙、地址的写法", () => {
    const now = 1_700_000_000_000;
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 小时前活跃");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2 天前活跃");
    expect(relativeTime(null, now)).toBe("从未使用");
    expect(relativeTime(NaN, now)).toBe("从未使用");
    expect(permissionLabel("approve")).toBe("终端控制与文件上传");
    expect(permissionLabel("read")).toBe("只读：终端、记录与文件");
    expect(permissionLabel("other")).toBe("other");
    expect(firewallLabel("blocked")).toContain("未放行");
    expect(firewallLabel("unknown")).toBe("无法确认");
    expect(hostOf("http://10.0.7.191:7825")).toBe("10.0.7.191:7825");
    expect(hostOf("不是地址")).toBe("不是地址");
  });
});
