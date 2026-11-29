// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SshTerminalContextMenu } from "./SshTerminalContextMenu";

it("沿用三项右键菜单，并复制打开时的那份选区", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const write = vi.fn();
  const noop = () => {};
  let text = "本次选区";
  try {
    await act(async () => root.render(<SshTerminalContextMenu containerRef={{ current: container }}
      getCopyAction={() => {
        const captured = text;
        return captured ? () => write(captured) : undefined;
      }} pasteDisabled={false} onPaste={noop} onSelectAll={noop}/>));
    await act(async () => container.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    const items = () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items().map(item => item.firstElementChild?.textContent)).toEqual(["复制", "粘贴", "全选"]);
    expect(items()[0].disabled).toBe(false);
    text = "";
    await act(async () => items()[0].click());
    expect(write).toHaveBeenCalledExactlyOnceWith("本次选区");
    await act(async () => container.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(items()[0].disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    container.remove();
    vi.unstubAllGlobals();
  }
});
