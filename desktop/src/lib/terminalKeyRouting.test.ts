// @vitest-environment jsdom
import { expect, it } from "vitest";
import { shouldOpenCommandPalette } from "./terminalKeyRouting";

it("Ctrl+K 在 xterm 内交给程序，在应用焦点保留命令面板", () => {
  const term = document.body.appendChild(document.createElement("div"));
  term.className = "xterm";
  const input = term.appendChild(document.createElement("textarea"));
  const outcomes: boolean[] = [];
  const listener = (event: KeyboardEvent) => outcomes.push(shouldOpenCommandPalette(event));
  window.addEventListener("keydown", listener, true);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, isComposing: true, bubbles: true }));
  expect(outcomes).toEqual([false, true, false]);
  window.removeEventListener("keydown", listener, true); term.remove();
});
