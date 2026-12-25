import { expect, it } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { registerTerminal } from "./terminalRegistry";
import type { SshConnection } from "./types";
import type { ProgramStatus, ProgramState } from "./terminalProgramStatus";
import { EMPTY_TAB_META, type TermTabMeta } from "./terminalTabMeta";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import { inputBlockedReason, inputNotice, resolveInput, SUBMIT_KEY } from "./mobileInput";

const conn = () => ({ id: "c1", name: "服务器", host: "10.0.0.8" }) as SshConnection;
const meta = (agent: ProgramStatus | null): TermTabMeta => ({
  ...EMPTY_TAB_META,
  title: null,
  progress: null,
  bellAt: null,
  agent,
  agentUnread: false,
});
const status = (state: ProgramState, kind: ProgramStatus["kind"] = null): ProgramStatus => ({
  state,
  kind,
  app: "claude-code",
  title: null,
  msg: null,
  progress: null,
});
const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({
  tabId: "t1",
  sessionId: "s1",
  conn: conn(),
  closedReason: null,
  ...extra,
});

const send = (text: string, agent: ProgramStatus | null, extra: Partial<SshSessionRef> = {}) =>
  resolveInput({ sessionId: "t1", text }, [tab(extra)], { s1: meta(agent) });

it("停在输入框时整句写进去，末尾补一个 CR", () => {
  expect(send("继续修一下编译错误", status("idle"))).toEqual({
    ok: true,
    sshSessionId: "s1",
    data: "继续修一下编译错误\r",
  });
  // 必须是 `\r` 而不是 `\r\n`：多一个 LF 会在 TUI 里多提交一次空行。
  expect(SUBMIT_KEY).toBe("\r");
});

it("一轮结束（done / error）也算在等输入", () => {
  for (const state of ["done", "error"] as const) {
    expect(send("好的", status(state)).ok, state).toBe(true);
  }
});

it("正在干活不发：字会落进工具执行流", () => {
  const out = send("等一下", status("working"));
  expect(out.ok).toBe(false);
  expect(out.ok === false && out.reason).toContain("干活");
});

it("卡在权限 / 提问 / 登录时不发：那时打字等于替它作答", () => {
  for (const kind of ["permission", "question", "auth"] as const) {
    const out = send("yes", status("blocked", kind));
    expect(out.ok, kind).toBe(false);
    expect(out.ok === false && out.reason.length > 0).toBe(true);
  }
});

/**
 * 没有状态上报时**放行**，但要有提示。
 *
 * 这条一开始写的是拒绝。改的原因是 Claude Code 不一定实现 OSC 7501（共享服务账号那台
 * 机器就没法确认），一律拒绝等于输入条永远置灰、功能等于不存在。而「整句 + 一个回车」
 * 一次性写入本身已经消掉了「半句话卡在输入框被回车送出去」那个真风险。
 */
it("没有状态上报也放行，靠提示让用户自己确认", () => {
  expect(send("hi", null).ok).toBe(true);
  // `clear` 是「删掉这条记录」的信号，不是状态；落到 meta 里等同于不知道。
  expect(send("hi", status("clear")).ok).toBe(true);
  expect(inputNotice(null)).toContain("没有上报状态");
  expect(inputNotice(status("clear"))).toContain("没有上报状态");
  // 知道状态的那些不该被这句提示打扰。
  for (const state of ["idle", "done", "error", "working"] as const) {
    expect(inputNotice(status(state)), state).toBe("");
  }
});

it("终端关掉了 / 断线了各自给不同的原因", () => {
  const missing = resolveInput({ sessionId: "t1", text: "hi" }, [], {});
  const closed = send("hi", status("idle"), { closedReason: "断网" });
  expect(missing.ok).toBe(false);
  expect(closed.ok).toBe(false);
  expect(missing.ok === false && missing.reason).not.toBe(closed.ok === false && closed.reason);
});

it("空白不发", () => {
  expect(send("   ", status("idle")).ok).toBe(false);
  expect(send("\t", status("idle")).ok).toBe(false);
});

/**
 * 纵深防线：Rust 已经清洗过正文，但这一层不能假设上游一定对。
 * 一个 `\x1b` 就能在 TUI 里当按键用，绕过上面所有闸门。
 */
it("控制字符在桌面端再拦一次（Esc / Ctrl-C / 方向键）", () => {
  for (const text of ["run\x1b[A", "\x03", "a\u0085b"]) {
    const out = send(text, status("idle"));
    expect(out.ok, JSON.stringify(text)).toBe(false);
    expect(out.ok === false && out.reason).toContain("控制字符");
  }
});

it("手机侧置灰文案与闸门同源：只有 working / blocked 会灰", () => {
  expect(inputBlockedReason(status("idle"))).toBeNull();
  expect(inputBlockedReason(status("done"))).toBeNull();
  expect(inputBlockedReason(status("error"))).toBeNull();
  expect(inputBlockedReason(status("working"))).not.toBeNull();
  for (const kind of ["permission", "question", "auth"] as const) {
    expect(inputBlockedReason(status("blocked", kind)), kind).not.toBeNull();
  }
  // 未知不灰：那道提示在 `inputNotice` 里，不该让按钮没法按。
  expect(inputBlockedReason(null)).toBeNull();
  expect(inputBlockedReason(undefined)).toBeNull();
  expect(inputBlockedReason(status("clear"))).toBeNull();
});

it("插入保留空格和缩进，不自动回车，也不受整句提交忙闲闸门影响", () => {
  for (const agent of [status("working"), status("blocked", "question"), null]) {
    expect(resolveInput({ sessionId: "t1", text: "  a  ", action: "insert" }, [tab()], { s1: meta(agent) })).toEqual({ ok: true, sshSessionId: "s1", data: "  a  " });
  }
  expect(resolveInput({ sessionId: "t1", text: " " , action: "insert" }, [tab()], {})).toEqual({ ok: true, sshSessionId: "s1", data: " " });
  expect(resolveInput({ sessionId: "t1", text: "" , action: "insert" }, [tab()], {}).ok).toBe(false);
});

it("多行和 Tab 需要实时 bracketed paste，保留缩进并正确区分插入和提交", () => {
  const request = { sessionId: "t1", text: "  a\r\n\tb\r", action: "insert" as const };
  expect(resolveInput(request, [tab()], {}).ok).toBe(false);
  const off = registerTerminal("s1", { modes: { bracketedPasteMode: true } } as Terminal);
  try {
    expect(resolveInput(request, [tab()], {})).toEqual({ ok: true, sshSessionId: "s1", data: "\x1b[200~  a\r\tb\r\x1b[201~" });
    expect(resolveInput({ ...request, action: "submit" }, [tab()], {})).toEqual({ ok: true, sshSessionId: "s1", data: "\x1b[200~  a\r\tb\r\x1b[201~\r" });
  } finally { off(); }
});

it("正文长度按 UTF-8 字节限制，避免桌面分支接收超长内容", () => {
  expect(send("汉".repeat(1365), null).ok).toBe(true);
  expect(send("汉".repeat(1366), null).ok).toBe(false);
});
