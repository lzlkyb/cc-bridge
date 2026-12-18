import type { Window } from "@tauri-apps/api/window";
import { watchMacWindowMode } from "./macWindow";

export function watchMacWindowChrome(win: Window, root: HTMLElement = document.documentElement): () => void {
  root.dataset.macWindowMode = "windowed";
  const stop = watchMacWindowMode(win, mode => { root.dataset.macWindowMode = mode; });
  return () => {
    stop();
    delete root.dataset.macWindowMode;
  };
}
