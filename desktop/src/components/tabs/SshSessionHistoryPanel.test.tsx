// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { SshSessionHistoryPanel } from "./SshSessionHistoryPanel";
import type { TerminalHistoryDocument, TerminalHistoryRow } from "../../lib/terminalHistory";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), copy: vi.fn(), save: vi.fn(), toast: vi.fn() }));
vi.mock("../../lib/tauri", () => ({ invoke: mocks.invoke }));
vi.mock("../../lib/exportFile", () => ({ saveTextExport: mocks.save, exportedToast: vi.fn() }));
vi.mock("../ui/toast", () => ({ toast: mocks.toast }));
vi.mock("./SshCommandBlocksPanel", () => ({ SshCommandBlocksPanel: () => <div>Shell 命令列表</div> }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
const close = vi.fn(), focus = vi.fn();
const termRef = { current: { focus } as unknown as Terminal };
const row = (id: string): TerminalHistoryRow => ({ sessionId: id, path: "/home/.claude/projects/" + id, cwd: "/work", title: "NC " + id, messageCount: 1, fileMtimeMs: 1 });
const document = (id: string): TerminalHistoryDocument => ({ sessionId: id, path: row(id).path, cwd: "/work", truncated: false, turns: [
  { id: "turn-1", prompt: "编译真实补丁", reply: "已生成 patch.zip", at: null, images: 0 },
  { id: "turn-2", prompt: "检查 SQL", reply: "通过检查", at: null, images: 0 },
] });
const render = async (connectionId = "conn") => { await act(async () => { root.render(<SshSessionHistoryPanel key={connectionId} termRef={termRef} connectionId={connectionId} cwd="/work" name="开发服务器" closed={false} onClose={close} />); }); };
const click = async (label: string) => { const button = [...host.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label)!; expect(button, label).toBeTruthy(); await act(async () => button.click()); };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.copy.mockResolvedValue(undefined);
  mocks.save.mockResolvedValue(null);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: mocks.copy } });
  host = globalThis.document.createElement("div"); globalThis.document.body.append(host); root = createRoot(host);
  mocks.invoke.mockImplementation((command: string) => Promise.resolve(command === "terminal_history_list" ? { rows: [row("a")], failed: 0, dirFound: true } : document("a")));
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("读取真实接口、复制整轮、原生导出，按钮之间没有嵌套", async () => {
  await render();
  expect(mocks.invoke).toHaveBeenCalledWith("terminal_history_read", { connectionId: "conn", historyId: "a" });
  expect(host.textContent).toContain("编译真实补丁");
  expect(host.querySelector("button button")).toBeNull();
  await click("复制整轮");
  expect(mocks.copy).toHaveBeenCalledWith(expect.stringContaining("已生成 patch.zip"));
  await click("导出 Markdown");
  expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ ext: "md", content: expect.stringContaining("检查 SQL") }));
  await click("展开回复");
  expect(host.querySelector(".sh-assistant-full")?.textContent).toBe("已生成 patch.zip");
  await click("命令历史");
  expect(host.textContent).toContain("Shell 命令列表");
});

it("转录目录不存在时说明原因（Claude Code 以另一个账号运行），目录存在但没有记录时保持原提示", async () => {
  mocks.invoke.mockResolvedValue({ rows: [], failed: 0, dirFound: false });
  await render();
  expect(host.textContent).toContain("没有可读取的对话记录");
  expect(host.textContent).toContain("另一个账号运行");
  mocks.invoke.mockResolvedValue({ rows: [], failed: 0, dirFound: true });
  await render("conn2");
  expect(host.textContent).not.toContain("另一个账号运行");
  expect(host.textContent).toContain("普通 Shell 命令请切换到命令历史");
});

it("多个同目录候选时等待明确选择", async () => {
  mocks.invoke.mockResolvedValue({ rows: [row("a"), row("b")], failed: 0, dirFound: true });
  await render();
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("请选择一个对话来源");
  mocks.invoke.mockResolvedValue(document("b"));
  const select = host.querySelector("select")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(mocks.invoke).toHaveBeenLastCalledWith("terminal_history_read", { connectionId: "conn", historyId: "b" });
});

it("切换终端时忽略旧请求；关闭后没有后台扫描", async () => {
  let resolveOld!: (value: unknown) => void;
  mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  await render("old");
  await render("new");
  await act(async () => resolveOld({ rows: [row("old")], failed: 0, dirFound: true }));
  expect(mocks.invoke).not.toHaveBeenCalledWith("terminal_history_read", { connectionId: "old", historyId: "old" });
  const calls = mocks.invoke.mock.calls.length;
  await click("关闭会话记录");
  expect(close).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalled();
  expect(mocks.invoke.mock.calls.length).toBe(calls);
});

it("读取失败可重试；Ctrl F 聚焦本面板搜索、Esc 关闭", async () => {
  mocks.invoke.mockRejectedValueOnce(new Error("SFTP 连接失败"));
  await render();
  expect(host.textContent).toContain("SFTP 连接失败");
  await click("重新读取");
  const panel = host.querySelector(".sh-dialogue")!;
  act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true })));
  expect(globalThis.document.activeElement).toBe(host.querySelector("input"));
  act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  expect(close).toHaveBeenCalledOnce();
});

it("打开后焦点移入面板，按住 H 的重复事件不能再次关闭；输入法 Esc 交给输入法", async () => {
  await render();
  const panel = host.querySelector(".sh-dialogue")!;
  act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "H", ctrlKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true })));
  act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })));
  expect(close).not.toHaveBeenCalled();
  act(() => panel.dispatchEvent(new KeyboardEvent("keydown", { key: "H", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })));
  expect(close).toHaveBeenCalledOnce();
});

it("长会话分批渲染，导出仍包含尚未展开的轮次", async () => {
  const many = document("a");
  many.turns = Array.from({ length: 150 }, (_, i) => ({ ...many.turns[0], id: String(i), prompt: "发言 " + i }));
  mocks.invoke.mockImplementation((command: string) => Promise.resolve(command === "terminal_history_list" ? { rows: [row("a")], failed: 0, dirFound: true } : many));
  await render();
  expect(host.querySelectorAll(".sh-record")).toHaveLength(100);
  await click("导出 Markdown");
  expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("发言 149") }));
  await click("已显示 100 / 150 轮 · 加载更多");
  expect(host.querySelectorAll(".sh-record")).toHaveLength(150);
});
