// @vitest-environment jsdom
import { Text } from "@codemirror/state";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../../lib/types";
import { SshFileEditor } from "./SshFileEditor";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../../lib/tauri", () => ({ invoke }));
vi.mock("../ui/toast", () => ({ toast: vi.fn() }));
vi.mock("../../hooks/useThemeMode", () => ({ useThemeMode: () => "light" }));
vi.mock("../../hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => true }));

const conn = { id: "c1", username: "user", host: "host" } as SshConnection;
const file = { mtime: 1, size: 12, lineEnding: "crlf", encoding: "gbk", truncated: false };
let root: Root;
let host: HTMLDivElement;
let view: EditorView;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom 没有布局，跳过 CodeMirror 的延迟测量。
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  invoke.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(content: string, onBack = vi.fn()) {
  invoke.mockResolvedValueOnce({ ...file, content });
  await act(async () => root.render(<SshFileEditor conn={conn} path="/a.txt" onBack={onBack} />));
  view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-content")!)!;
}

async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.trim() === label);
  expect(button?.disabled, label).toBe(false);
  await act(async () => button!.click());
}

it("大文档输入和撤销不构造全文，行数和修改标记随撤销恢复", async () => {
  await open("远程文件\n".repeat(20000));
  const original = view.state.doc;
  const stringify = vi.spyOn(Text.prototype, "toString");
  await act(async () => view.dispatch({ changes: { from: 0, to: 1, insert: "本" } }));
  expect(host.textContent).toContain("● 未保存");
  await act(async () => view.dispatch({ changes: { from: 1, insert: "\n" } }));
  expect(host.textContent).toContain("20002 行");
  await act(async () => { undo(view); undo(view); });
  expect(view.state.doc.eq(original)).toBe(true);
  expect(host.textContent).toContain("20001 行");
  expect(host.textContent).toContain("✓ 已保存");
  expect(stringify).not.toHaveBeenCalled();
});

async function shortcut() {
  await act(async () => {
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }));
  });
}

it("未修改时跳过写入，编辑后保留孤立回车", async () => {
  await open("a\rb\rc");
  await shortcut();
  expect(invoke).toHaveBeenCalledTimes(1);
  // 浏览器键入会经过 CodeMirror 的 DOM 文本解析，直接 dispatch 不能覆盖这条路径。
  expect(view.state.toText("a\rb\rc").eq(view.state.doc)).toBe(true);
  await act(async () => view.dispatch({ changes: { from: 0, insert: "x" } }));
  invoke.mockResolvedValueOnce({ mtime: 2, size: 6 });
  await shortcut();
  expect(invoke).toHaveBeenLastCalledWith("ssh_file_write", expect.objectContaining({ content: "xa\rb\rc" }));
});

it("连续保存合并到最后一次快捷键的快照，沿用新 mtime，后续输入继续标记未保存", async () => {
  const back = vi.fn();
  await open("", back);
  let finish!: () => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ mtime: 2, size: 1 });
  })).mockResolvedValueOnce({ mtime: 3, size: 3 });
  for (const char of "abc") {
    await act(async () => view.dispatch({ changes: { from: view.state.doc.length, insert: char } }));
    await shortcut();
  }
  expect(invoke).toHaveBeenCalledTimes(2);
  const leave = host.querySelector<HTMLButtonElement>('[title="返回文件列表"]')!;
  expect(leave.disabled).toBe(true);
  await act(async () => view.dispatch({ changes: { from: 3, insert: "d" } }));
  await act(async () => finish());
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(invoke).toHaveBeenLastCalledWith("ssh_file_write", expect.objectContaining({ content: "abc", expectedMtime: 2, force: false }));
  expect(host.textContent).toContain("● 未保存");
  await act(async () => leave.click());
  expect(back).not.toHaveBeenCalled();
  const discard = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === "放弃修改");
  await act(async () => discard!.click());
  expect(back).toHaveBeenCalledOnce();
});

it("写入冲突时终止排队，不自动覆盖远端", async () => {
  await open("");
  let fail!: () => void;
  invoke.mockImplementationOnce(() => new Promise((_, reject) => {
    fail = () => reject(new Error("CCB_FILE_CONFLICT"));
  }));
  await act(async () => view.dispatch({ changes: { from: 0, insert: "a" } }));
  await shortcut();
  await act(async () => view.dispatch({ changes: { from: 1, insert: "b" } }));
  await shortcut();
  await act(async () => fail());
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("仍然覆盖保存");
  expect(view.state.doc.toString()).toBe("ab");
});

it("保存请求使用发起时快照，保存期间的新输入仍可编辑且保持未保存", async () => {
  await open("");
  expect(host.textContent).toContain("0 行");
  await act(async () => view.dispatch({ changes: { from: 0, insert: "a" } }));
  await act(async () => view.dispatch({ changes: { from: 1, insert: "b" } }));
  let finish!: () => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ mtime: 2, size: 2 });
  }));
  await shortcut();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith("ssh_file_write", expect.objectContaining({ content: "ab", encoding: "gbk", lineEnding: "crlf" }));
  await act(async () => view.dispatch({ changes: { from: 2, insert: "c" } }));
  await act(async () => finish());
  expect(host.textContent).toContain("● 未保存");
  invoke.mockResolvedValueOnce({ mtime: 3, size: 3 });
  await click("保存");
  expect(invoke).toHaveBeenLastCalledWith("ssh_file_write", expect.objectContaining({ content: "abc", expectedMtime: 2 }));
  expect(host.textContent).toContain("✓ 已保存");
});

it("冲突对照与草稿读取最新输入，重新加载后恢复草稿并覆盖保存", async () => {
  await open("old");
  await act(async () => view.dispatch({ changes: { from: 0, to: 3, insert: "mine" } }));
  invoke.mockRejectedValueOnce(new Error("CCB_FILE_CONFLICT"));
  await click("保存");
  await act(async () => view.dispatch({ changes: { from: 4, insert: "!" } }));
  invoke.mockResolvedValueOnce({ ...file, content: "server" });
  await click("对照服务器版本");
  expect(Array.from(document.querySelectorAll("pre"), p => p.textContent)).toEqual(["server", "mine!"]);
  await click("保留我的草稿");
  invoke.mockResolvedValueOnce({ ...file, content: "server\n", mtime: 9 });
  await click("重新加载（放弃我的修改）");
  expect(view.state.doc.toString()).toBe("server\n");
  expect(host.textContent).toContain("2 行");
  expect(host.textContent).toContain("✓ 已保存");
  await click("恢复草稿");
  expect(view.state.doc.toString()).toBe("mine!");
  expect(host.textContent).toContain("● 未保存");
  invoke.mockRejectedValueOnce(new Error("CCB_FILE_CONFLICT"));
  await click("保存");
  invoke.mockResolvedValueOnce({ mtime: 10, size: 5 });
  await click("仍然覆盖保存");
  expect(invoke).toHaveBeenLastCalledWith("ssh_file_write", expect.objectContaining({ content: "mine!", expectedMtime: 9, force: true }));
  expect(host.textContent).toContain("✓ 已保存");
  await click("丢弃草稿");
});

it("本机回传后外部载入同长度文本，更新只读状态和基线", async () => {
  await open("abc");
  invoke.mockResolvedValueOnce({ localPath: "a.txt", mtime: 1 });
  await click("用本机编辑器打开");
  invoke.mockResolvedValueOnce({}).mockResolvedValueOnce({ ...file, content: "xyz", truncated: true });
  await click("回传");
  expect(view.state.doc.toString()).toBe("xyz");
  expect(view.state.readOnly).toBe(true);
  expect(host.querySelector('[title="有未保存的修改"]')).toBeNull();
});
