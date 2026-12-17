// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RuntimeLogDialog } from "./RuntimeLogDialog";
import type { RuntimeLogFile } from "../../../../lib/runtimeLogs";

const { invoke, toast } = vi.hoisted(() => ({ invoke: vi.fn(), toast: vi.fn() }));
vi.mock("../../../../lib/tauri", () => ({ invoke }));
vi.mock("../../../ui/toast", () => ({ useToast: () => ({ toast }) }));

const sample: RuntimeLogFile[] = [
  { name: "ui.log", exists: true, bytes: 120, truncated: false, error: null,
    content: "[2026-12-17 09:40:26.066] INFO 正常\n[2026-12-17 09:40:26.066] BLANK 界面已 60 秒没有心跳\n" },
  { name: "app.log", exists: true, bytes: 200, truncated: true, error: null,
    content: "[2026-12-17T01:40:32Z INFO  mcp::probe] 客户端能力\n[2026-12-17T01:40:32Z ERROR cc_bridge_desktop::x] 失败了\n" },
  { name: "app.1.log", exists: false, bytes: 0, truncated: false, error: "文件不存在", content: "" },
];

let root: Root, host: HTMLDivElement;
const close = vi.fn();

async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
}

async function render() {
  await act(async () => root.render(<RuntimeLogDialog close={close} />));
  await settle();
}

function button(label: string) {
  const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === label);
  expect(match, `button ${label}`).toBeDefined();
  return match!;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  invoke.mockReset(); toast.mockReset();
  invoke.mockImplementation(async (name) => {
    if (name === "read_runtime_logs") return sample;
    if (name === "open_logs_dir") return "C:/logs";
    throw new Error(`Unexpected command: ${name}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
});

it("默认展示 ui.log 且仅看异常行", async () => {
  await render();
  expect(invoke).toHaveBeenCalledWith("read_runtime_logs");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("界面异常");
  expect(document.querySelector(".rl-lines")?.textContent).toContain("BLANK 界面已 60 秒没有心跳");
  expect(document.querySelector(".rl-lines")?.textContent).not.toContain("正常");
});

it("切到全部后展示 info 行，再切到缺失文件时给出说明而不是空面板", async () => {
  await render();
  await act(async () => { button("全部").click(); });
  expect(document.querySelector(".rl-lines")?.textContent).toContain("正常");
  const appChoice = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find(b => b.textContent?.trim() === "主日志")!;
  await act(async () => { appChoice.click(); });
  expect(document.querySelector(".rl-stats")?.textContent).toContain("仅保留文件尾部");
  const missing = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find(b => b.textContent?.trim() === "上一份主日志")!;
  await act(async () => { missing.click(); });
  expect(document.body.textContent).toContain("这份日志还没有内容");
});

it("复制只复制当前筛选后的可见行", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await render();
  await act(async () => { button("复制当前内容").click(); });
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText.mock.calls[0][0]).toContain("BLANK 界面已 60 秒没有心跳");
  expect(writeText.mock.calls[0][0]).not.toContain("正常");
});

it("在文件夹中显示调用后端命令，失败时给出错误提示", async () => {
  await render();
  await act(async () => { button("在文件夹中显示").click(); });
  expect(invoke).toHaveBeenCalledWith("open_logs_dir");
  invoke.mockRejectedValueOnce(new Error("没权限"));
  await act(async () => { button("在文件夹中显示").click(); });
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("打开日志目录失败"), "error");
});
