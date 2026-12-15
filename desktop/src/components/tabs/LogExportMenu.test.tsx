// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { LogExportMenu } from "./LogExportMenu";

it("旧版 WebView 点击浮层中的导出范围后仍能选择格式，点击外部才关闭菜单", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const down = (target: HTMLElement) => act(() => {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  });
  try {
    act(() => root.render(<LogExportMenu filtered={[]} entriesCount={0} total={10} filter={{}} pending={false} />));
    act(() => host.querySelector("button")!.click());
    act(() => host.querySelector("select")!.click());
    const option = document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')[1];
    expect(host.contains(option)).toBe(false);
    down(option);
    act(() => option.click());
    expect(host.querySelector("select")?.value).toBe("results");
    expect(host.querySelector<HTMLButtonElement>('[role="menuitem"]')?.disabled).toBe(false);
    down(document.body);
    expect(host.querySelector('[role="menu"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
