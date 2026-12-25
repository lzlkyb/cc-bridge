// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachOscHandlers } from "../lib/terminalOscAttach";
import { EMPTY_TAB_META, mergeTabMeta, type TermTabMeta } from "../lib/terminalTabMeta";
import { useTerminalTabMeta, type TermTabMetaPatch } from "./useTerminalTabMeta";

/** 跑真 xterm：要验的就是两组 OSC 处理器的先后，假终端测不出来。 */
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let term: Terminal, root: Root, off: () => void, meta: TermTabMeta;
const onCwd = vi.fn(), onCommandStart = vi.fn();
const onMeta = (p: TermTabMetaPatch) => { meta = mergeTabMeta(meta, p); };

function Probe({ cwd = null, branch = null }: { cwd?: string | null; branch?: string | null }) {
  useTerminalTabMeta({ termRef: { current: term }, onMeta, cwd, branch, closed: false });
  return null;
}
const write = (data: string) => act(async () => { await new Promise<void>((done) => term.write(data, done)); });

beforeEach(async () => {
  vi.clearAllMocks();
  meta = EMPTY_TAB_META;
  term = new Terminal({ allowProposedApi: true });
  // 与正式组件同序：状态探测先挂，标签 meta 后挂
  off = attachOscHandlers(term, { enabled: () => true, onCwd, onCommandStart, onCommandEnd: () => {}, onBranch: () => {}, onProbeOk: () => {}, onProbeUnsupported: () => {}, onUserInput: () => {} });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
});
afterEach(async () => { await act(async () => root.unmount()); off(); term.dispose(); });

it("🔴 程序被强杀、没来得及清标题：回到提示符就清掉，提示符事件照常交给状态探测", async () => {
  await write("\x1b]0;✳ 修复登录\x07");
  expect(meta.title).toBe("修复登录");
  await write("\x1b]133;D;137\x07\x1b]133;A\x07");
  expect(meta.title).toBeNull();
  expect(onCommandStart).toHaveBeenCalledOnce();
});

it("shell 写在提示符里的标题比提示符事件晚到，不会被清掉", async () => {
  await write("\x1b]133;A\x07\x1b]7;file://web01/srv/shop\x07\x1b]0;root@web01: /srv/shop\x07$ ");
  expect(meta.title).toBe("root@web01: /srv/shop");
});

it("记下登录主机名，目录事件照常交给状态探测", async () => {
  await write("\x1b]7;file://web01/srv/shop\x07");
  expect(meta.host).toBe("web01");
  expect(onCwd).toHaveBeenCalledExactlyOnceWith("/srv/shop");
});

it("目录和分支变化时上报", async () => {
  await act(async () => root.render(<Probe cwd="/srv/shop" branch="main" />));
  expect(meta).toMatchObject({ cwd: "/srv/shop", branch: "main" });
});
