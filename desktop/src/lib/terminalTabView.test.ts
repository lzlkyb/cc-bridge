import { describe, expect, it } from "vitest";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { EMPTY_TAB_META, type TermTabMeta } from "./terminalTabMeta";
import { programTitle, terminalTabView } from "./terminalTabView";
import type { SshConnection } from "./types";

const conn = { id: "c1", name: "生产", host: "192.0.2.10", username: "dev", port: 22 } as SshConnection;
const session = (id: string, extra: Partial<SshSessionRef> = {}): SshSessionRef => ({ sessionId: id, tabId: `t-${id}`, conn, closedReason: null, ...extra });
const meta = (extra: Partial<TermTabMeta>): TermTabMeta => ({ ...EMPTY_TAB_META, ...extra });
const view = (m: Partial<TermTabMeta>, extra: Partial<SshSessionRef> = {}) => terminalTabView([session("a", extra)], { a: meta(m) }, session("a", extra));

describe("标签显示什么", () => {
  it("依次是：用户起的名字、任务名、目录、服务器名", () => {
    expect(view({ title: "修复登录", cwd: "/srv/shop" }, { label: "排查" })).toEqual({ server: null, main: "排查", seq: null });
    expect(view({ title: "修复登录", cwd: "/srv/shop" })).toEqual({ server: "生产", main: "修复登录", seq: null });
    expect(view({ cwd: "/srv/shop" })).toEqual({ server: "生产", main: "shop", seq: null });
    expect(view({})).toEqual({ server: null, main: "生产", seq: null });
  });

  it("在家目录或根目录时不写目录，直接用服务器名", () => {
    for (const cwd of ["/home/dev", "/root", "/"]) expect(view({ cwd }).main, cwd).toBe("生产");
    expect(view({ cwd: "/home/dev/api" }).main).toBe("api");
  });

  it("标题恰好等于服务器名时不写两遍", () => {
    expect(view({ title: "生产" })).toEqual({ server: null, main: "生产", seq: null });
  });

  it("只有显示得一模一样的会话才带序号", () => {
    const all = [session("a"), session("b"), session("c")];
    const metas = { a: meta({ title: "Claude Code" }), b: meta({ title: "修复登录" }), c: meta({ title: "Claude Code" }) };
    expect(all.map((s) => terminalTabView(all, metas, s).seq)).toEqual([1, null, 3]);
  });
});

describe("programTitle：shell 自己报的 用户@主机: 目录", () => {
  const at = { cwd: "/srv/shop", host: "web01.example.com" };
  it("就是登录的那台：省略，改显示目录", () => {
    expect(programTitle(meta({ ...at, title: "dev@web01: /srv/shop" }))).toBeNull();
    expect(programTitle(meta({ ...at, title: "dev@WEB01:~" }))).toBeNull();
  });
  it("🔴 在终端里又 ssh 到了别的机器：必须原样显示，否则会认错机器", () => {
    expect(view({ ...at, title: "root@db01: /data" })).toEqual({ server: "生产", main: "root@db01: /data", seq: null });
  });
  it("不知道登录的是哪台，或没有目录可以替代时，不省略", () => {
    expect(programTitle(meta({ cwd: "/srv", title: "dev@web01: ~" }))).toBe("dev@web01: ~");
    expect(programTitle(meta({ host: "web01", title: "dev@web01: ~" }))).toBe("dev@web01: ~");
  });
  it("任务名里带 @ 不会被误判", () => {
    expect(programTitle(meta({ ...at, title: "给 a@web01 发邮件" }))).toBe("给 a@web01 发邮件");
  });
});
