import type { Window } from "@tauri-apps/api/window";
import { invoke } from "./tauri";

export type MacWindowMode = "windowed" | "entering" | "fullscreen" | "exiting";
type MacWindowAction = "minimize" | "toggle-fullscreen" | "toggle-maximize";

export function requestMacWindowAction(action: MacWindowAction): Promise<void> {
  return invoke("mac_main_window_action", { action });
}

export function readMacWindowMode(): Promise<MacWindowMode> {
  return invoke("mac_main_window_mode");
}

export function watchMacWindowMode(win: Window, onMode: (mode: MacWindowMode) => void): () => void {
  let disposed = false;
  let receivedEvent = false;
  const unlisten = win.listen<MacWindowMode>("app:mac-window-mode", ({ payload }) => {
    receivedEvent = true;
    if (!disposed) onMode(payload);
  });
  void unlisten.then(async () => {
    const mode = await readMacWindowMode();
    // A newer AppKit notification can arrive while the initial snapshot is in flight.
    if (!disposed && !receivedEvent) onMode(mode);
  }).catch(() => {});
  return () => {
    disposed = true;
    void unlisten.then((stop) => stop()).catch(() => {});
  };
}
