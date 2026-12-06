// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useEscapeToClose } from "./useEscapeToClose";

let root: Root;
let host: HTMLDivElement;
let panel: HTMLDivElement | null;
const close = vi.fn();

function Pane({ open }: { open: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEscapeToClose(open, ref, close);
  return (
    <div ref={ref}>
      <button type="button">里面的按钮</button>
      {open && <button type="button">点完会消失</button>}
    </div>
  );
}
const render = (open: boolean) =>
  act(async () => {
    root.render(<Pane open={open} />);
  });
const pressEscape = (target: EventTarget) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  close.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("焦点在面板里、或者落在页面主体上时，Esc 都能关", async () => {
  await render(true);
  panel = host.firstElementChild as HTMLDivElement;
  await pressEscape(panel.querySelector("button")!);
  expect(close).toHaveBeenCalledTimes(1);
  // 点过的按钮消失后，焦点回到 body：这时按 Esc 也该关。
  document.body.focus();
  await pressEscape(document.body);
  expect(close).toHaveBeenCalledTimes(2);
});

it("焦点在别的控件上时不拦——终端里的 Esc 要发给远端", async () => {
  await render(true);
  const terminal = document.createElement("textarea");
  document.body.append(terminal);
  await pressEscape(terminal);
  expect(close).not.toHaveBeenCalled();
  terminal.remove();
});

it("面板没开时不监听；其它按键不关", async () => {
  await render(false);
  await pressEscape(document.body);
  expect(close).not.toHaveBeenCalled();
  await render(true);
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  });
  expect(close).not.toHaveBeenCalled();
});
