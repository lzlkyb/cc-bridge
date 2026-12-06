import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { SshConnection } from "./types";
import { MOBILE_KEYS, isMobileKey, resolveKey } from "./mobileKeys";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/*
 * 键通道的桌面端契约。这里最要紧的一条是**两端清单必须逐字一致**——
 * 不一致时手机按下去只会得到一句「电脑端不认这个按键」，而那种症状
 * 完全看不出是漏改，所以让测试直接读 Rust 源文件来比对，而不是两边各写一遍。
 */

const DESKTOP = existsSync(new URL("../package.json", import.meta.url))
  ? new URL("../", import.meta.url)
  : new URL("../../", import.meta.url);
const INPUT_RS = readFileSync(new URL("src-tauri/src/mobile/input.rs", DESKTOP), "utf8");

const conn = (extra: Partial<SshConnection> = {}) =>
  ({ id: "c1", name: "公司开发服务器", host: "10.0.0.8", ...extra }) as SshConnection;
const tab = (extra: Partial<SshSessionRef> = {}): SshSessionRef => ({
  tabId: "t1",
  sessionId: "s1",
  conn: conn(),
  closedReason: null,
  ...extra,
});

it("白名单与 Rust 的 KEY_NAMES 逐字一致", () => {
  const block = /pub const KEY_NAMES[^=]*=\s*\[([^\]]*)\]/.exec(INPUT_RS)?.[1] ?? "";
  const names = Array.from(block.matchAll(/"([^"]+)"/g)).map((match) => match[1]);
  expect(names, "读不到 Rust 的清单说明正则与源码脱节，这条守卫已经失效").not.toHaveLength(0);
  expect(names, "任一端加了键、另一端没加，手机按下去只会得到「不认这个按键」").toEqual([
    ...MOBILE_KEYS,
  ]);
});

it("Rust 的 key_bytes 覆盖清单里的每一个名字", () => {
  // 清单里有、映射表里漏了的键，Rust 会返回 None → 手机 400。这条不读 Rust 编译结果，
  // 只查源码，但足以发现「加了清单忘了加分支」这个最常见的漏改。
  const match = /pub fn key_bytes[\s\S]*?\n}/.exec(INPUT_RS)?.[0] ?? "";
  expect(match, "找不到 key_bytes，正则与源码脱节").not.toBe("");
  for (const name of MOBILE_KEYS) {
    expect(match, `key_bytes 里没有 "${name}" 这个分支`).toContain(`"${name}"`);
  }
});

it("符号名之外的东西一律不算键", () => {
  for (const raw of ["", "ESC", "\u001b", "\u001b[A", "shift_tab", "ctrl+z", "5"]) {
    expect(isMobileKey(raw), `${JSON.stringify(raw)} 不该被当成键`).toBe(false);
  }
  // 数字 1–4 在名单里：多选提问时它们就是答案。
  for (const raw of ["1", "4"]) expect(isMobileKey(raw)).toBe(true);
});

it("会话还在就放行——**不认识程序状态**", () => {
  // `resolveKey` 的入参里根本没有 `agent`，这是设计而不是遗漏：`working` 时
  // Esc / Ctrl+C 的用途就是打断，`blocked:question` 时方向键就是答案。
  // 哪天有人给它加上状态判定，这里会因为「入参多了一个字段」而立刻被注意到。
  expect(resolveKey({ sessionId: "t1", key: "esc" }, [tab()])).toEqual({
    ok: true,
    sshSessionId: "s1",
    key: "esc",
  });
});

it("会话没了 / 断开了就拒绝，而且说清楚是哪一种", () => {
  expect(resolveKey({ sessionId: "ghost", key: "esc" }, [tab()])).toEqual({
    ok: false,
    reason: "这个终端已经在电脑上关掉了",
  });
  expect(
    resolveKey({ sessionId: "t1", key: "esc" }, [tab({ closedReason: "连接已断开" })])
  ).toEqual({ ok: false, reason: "这个终端已经断开，请在电脑上看看" });
});

it("上游被改坏、传了字节进来：这一层也挡住", () => {
  // Rust 已经白名单过一次，但这一层不假设上游一定对——一个 `\x1b` 就能在 TUI 里当按键。
  expect(resolveKey({ sessionId: "t1", key: "\u001b[A" }, [tab()])).toEqual({
    ok: false,
    reason: "这个按键不在允许的列表里",
  });
});
