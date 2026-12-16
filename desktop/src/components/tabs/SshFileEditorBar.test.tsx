// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SshFileEditorBar } from "./SshFileEditorBar";

let root: Root;
let host: HTMLDivElement;
const noop = () => {};

function render(props: Partial<Parameters<typeof SshFileEditorBar>[0]> = {}) {
  return act(async () => {
    root.render(
      <SshFileEditorBar
        path="/home/user/app.conf"
        fileName="app.conf"
        dirty
        busy={false}
        saving={false}
        canSave
        onBack={noop}
        onSave={noop}
        onOpenExternal={noop}
        {...props}
      />,
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it("保存刚开始时不显示耗时，正常情况下保持「保存中…」", async () => {
  await render({ saving: true });
  expect(host.textContent).toContain("保存中…");
  expect(host.textContent).not.toContain("连接无响应");
  await act(async () => {
    vi.advanceTimersByTime(2000);
  });
  expect(host.textContent).not.toContain("连接无响应");
});

it("保存超过 5 秒后显示已等待秒数和「正在切换备用通道」", async () => {
  await render({ saving: true });
  await act(async () => {
    vi.advanceTimersByTime(6000);
  });
  expect(host.textContent).toContain("连接无响应，正在切换备用通道…");
  expect(host.textContent).toMatch(/保存中…\s*[56]s/);
});

it("保存结束后计时与慢保存提示一起消失", async () => {
  await render({ saving: true });
  await act(async () => {
    vi.advanceTimersByTime(6000);
  });
  expect(host.textContent).toContain("连接无响应");
  await render({ saving: true });
  await render({ saving: false });
  expect(host.textContent).not.toContain("连接无响应");
  expect(host.textContent).toContain("保存");
  expect(host.textContent).not.toMatch(/保存中…\s*\d+s/);
});
