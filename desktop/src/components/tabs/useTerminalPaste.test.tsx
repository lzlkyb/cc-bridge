// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";

const clip = { text: "" };
const invokeMock = vi.hoisted(() =>
  vi.fn(async (_cmd: string, _args: { sessionId: string; data: string }) => undefined),
);
vi.mock("../../lib/tauri", () => ({ invoke: invokeMock }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("../ui/toast", () => ({ toast: toastMock }));

import { useTerminalPaste, PASTE_CONFIRM_WINDOW_MS } from "./useTerminalPaste";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, host: HTMLDivElement;
let api: { paste: () => Promise<void> };
const focusSpy = vi.fn();
const termRef: { current: Terminal | null } = { current: null };

function Harness() {
  const { pasteText } = useTerminalPaste({
    sessionId: "s1",
    closedRef: { current: false },
    termRef,
  });
  api = { paste: () => pasteText(clip.text, focusSpy) };
  return null;
}

const sentData = () => invokeMock.mock.calls.map((c) => c[1].data);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  termRef.current = {
    focus: focusSpy,
    options: {}, modes: { bracketedPasteMode: false },
  } as unknown as Terminal;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<Harness />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("useTerminalPaste 两段式确认", () => {
  it("🔴 拦下多行粘贴时把焦点还给终端（否则从工具栏触发后确认键到不了 xterm）", async () => {
    clip.text = "a\nb";
    await act(async () => {
      await api.paste();
    });
    expect(sentData()).toEqual([]); // 只提示，不执行
    expect(toastMock).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled(); // ← 改前这里从不调用，10 秒窗口就是死路
  });

  it("窗口内内容未变 → 第二次按键即确认发送", async () => {
    clip.text = "a\nb";
    await act(async () => {
      await api.paste();
    });
    await act(async () => {
      await api.paste();
    });
    expect(sentData()).toHaveLength(1);
    expect(sentData()[0]).toContain("a");
  });

  it("🔴 期间剪贴板换了内容 → 不拿旧内容执行，按新内容重新判定", async () => {
    clip.text = "rm -rf /tmp/x\necho done";
    await act(async () => {
      await api.paste();
    });
    expect(sentData()).toEqual([]);
    clip.text = "ls\necho hi"; // 用户又复制了别的
    await act(async () => {
      await api.paste();
    });
    // 既不能发旧的危险内容，也不能把新内容当「已确认」直接执行
    expect(sentData()).toEqual([]);
    expect(toastMock).toHaveBeenCalledTimes(2);
  });

  it("超出确认窗口 → 重新提示，不执行", async () => {
    clip.text = "a\nb";
    await act(async () => {
      await api.paste();
    });
    await act(async () => {
      vi.advanceTimersByTime(PASTE_CONFIRM_WINDOW_MS + 1);
    });
    await act(async () => {
      await api.paste();
    });
    expect(sentData()).toEqual([]);
  });

  it("单行内容直接发，不打扰", async () => {
    clip.text = "git status";
    await act(async () => {
      await api.paste();
    });
    expect(sentData()).toHaveLength(1);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("远端开了 bracketed paste → 多行也不确认（整块插入不执行）", async () => {
    (termRef.current as unknown as { modes: { bracketedPasteMode: boolean } }).modes.bracketedPasteMode = true;
    clip.text = "a\nb";
    await act(async () => {
      await api.paste();
    });
    expect(sentData()).toHaveLength(1);
  });
});

it("拖选手势期间拦住直接粘贴和已经确认的多行粘贴", async () => {
  clip.text = "a\nb";
  await act(async () => api.paste());
  termRef.current!.options.disableStdin = true;
  await act(async () => api.paste());
  clip.text = "git status";
  await act(async () => api.paste());
  expect(sentData()).toEqual([]);
  expect(toastMock).toHaveBeenLastCalledWith("正在拖选，请松开鼠标后再粘贴", "info");
});
