// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupCleanupDialog } from "./BackupCleanupDialog";
import type { BackupCleanupPreview, BackupCleanupResult } from "../../lib/types";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../lib/tauri", () => ({ invoke }));
vi.mock("../../hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => true }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const preview: BackupCleanupPreview = {
  count: 2, freedBytes: 2048, totalBytesBefore: 4096, totalCountBefore: 3,
  filesLosingAll: [], victims: ["a.bak", "b.bak"],
};
const result: BackupCleanupResult = { removed: 2, freedBytes: 2048, healedIndexRows: 0, failed: 0 };
let root: Root, host: HTMLDivElement;
const onClose = vi.fn(), onDone = vi.fn();
/** 由 cleanup_backups 的挂起 Promise 填上，用来把「清理中」定格住。 */
let finishCleanup: () => void;
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text)!;
const closeButton = () => document.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!;

async function render(open = true) {
  await act(async () => root.render(<BackupCleanupDialog open={open} onClose={onClose} onDone={onDone} />));
}
/** 预览走去抖 300ms，跑完才有可点的「确认删除」。 */
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
}
const pressEscape = () => act(async () => {
  document.querySelector<HTMLElement>('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
});
const clickOverlay = () => act(async () => { document.querySelector<HTMLElement>(".ui-overlay")!.click(); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  invoke.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name === "preview_backup_cleanup") return preview;
    if (name === "cleanup_backups") {
      expect(args.victims).toEqual(preview.victims);
      return new Promise(resolve => { finishCleanup = () => resolve(result); });
    }
    throw new Error(`Unexpected command: ${name}`);
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });

it("清理进行中拦下遮罩、Esc、关闭按钮与取消，完成后才回调关闭", async () => {
  await render(); await settle();
  await act(async () => button("确认删除 2 个").click());
  expect(document.body.textContent).toContain("清理中");

  await clickOverlay();
  await pressEscape();
  await act(async () => button("取消").click());
  expect(closeButton().disabled).toBe(true);
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => { finishCleanup(); });
  expect(onDone).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});

it("清理完成后重新打开不会被上一轮的 running 锁死", async () => {
  await render(); await settle();
  await act(async () => button("确认删除 2 个").click());
  await act(async () => { finishCleanup(); });
  await render(false); await settle();
  await render(true); await settle();
  expect(closeButton().disabled).toBe(false);
  await clickOverlay();
  expect(onClose).toHaveBeenCalled();
});
