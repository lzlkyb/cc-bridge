// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SshPersistentDialog, SshWorkspaceDialog } from "./SshWorkbenchPanels";
import type { SavedSshWorkspace } from "../../lib/sshWorkbench";

vi.mock("../../hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => true }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const saved: SavedSshWorkspace = { name: "开发", main: { connectionId: "c1", directory: "/srv/app" } };
let root: Root, host: HTMLDivElement;
const onClose = vi.fn(), onSave = vi.fn(), onRestore = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("工作区名还在输入框里时点遮罩不关闭，Esc 仍可关闭", async () => {
  await act(async () => root.render(<SshWorkspaceDialog saved={saved} canSave onClose={onClose} onSave={onSave} onRestore={onRestore} />));
  const name = document.querySelector<HTMLInputElement>(".ui-surface input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "改名中");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLElement>(".ui-overlay")!.click(); });
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLInputElement>(".ui-surface input")!.value).toBe("改名中");
  await act(async () => {
    document.querySelector<HTMLElement>('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it("tmux 会话名同理：点遮罩不关闭，已输入的会话名保留", async () => {
  const onOpen = vi.fn();
  await act(async () => root.render(<SshPersistentDialog connection="dev" onClose={onClose} onOpen={onOpen} />));
  const name = document.querySelector<HTMLInputElement>(".ui-surface input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "build");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLElement>(".ui-overlay")!.click(); });
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLInputElement>(".ui-surface input")!.value).toBe("build");
});
