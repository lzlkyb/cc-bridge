// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { MacWindowMode } from "./macWindow";
import { watchMacWindowChrome } from "./macWindowChrome";

const mock = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock("./macWindow", () => ({ watchMacWindowMode: mock.watch }));

afterEach(() => { vi.clearAllMocks(); document.documentElement.removeAttribute("data-mac-window-mode"); });

it("publishes native window mode to the document and clears it on cleanup", () => {
  let publish = (_mode: MacWindowMode) => {};
  const stop = vi.fn();
  mock.watch.mockImplementation((_win, callback) => { publish = callback; return stop; });
  const win = {} as never;
  const cleanup = watchMacWindowChrome(win);
  expect(document.documentElement.dataset.macWindowMode).toBe("windowed");
  publish("entering");
  expect(document.documentElement.dataset.macWindowMode).toBe("entering");
  publish("fullscreen");
  expect(document.documentElement.dataset.macWindowMode).toBe("fullscreen");
  cleanup();
  expect(stop).toHaveBeenCalledOnce();
  expect(document.documentElement.hasAttribute("data-mac-window-mode")).toBe(false);
});
