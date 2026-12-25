// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useSshSessions } from "../components/tabs/useSshSessions";
import { useSessionRestore } from "./useSessionRestore";
import type { SshConnection } from "../lib/types";

const KEY = "cc-bridge.terminal-session-restore";
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function conn(id: string): SshConnection {
  return {
    id, name: id, host: `${id}.example.com`, port: 22, username: "u", authType: "password",
    rememberPassword: false, encryptedPassword: "", keyPath: "",
    rememberPassphrase: false, encryptedPassphrase: "", proxyJumpId: "",
  };
}

function Probe({ connections }: { connections: SshConnection[] }) {
  const ssh = useSshSessions();
  useSessionRestore({ ssh, connections, ready: true });
  return <div data-testid="probe">{ssh.sessions.map((s) => `${s.sessionId}|${s.closedReason}`).join(",")}</div>;
}

describe("useSessionRestore", () => {
  beforeEach(() => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, tabs: [{ connId: "a" }, { connId: "b" }], active: 0 }));
  });
  afterEach(() => localStorage.clear());

  it("StrictMode 双调 effect 时只恢复一份快照，不产生重复占位标签", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<StrictMode><Probe connections={[conn("a"), conn("b")]} /></StrictMode>));
    const items = (host.querySelector('[data-testid="probe"]')?.textContent ?? "").split(",").filter(Boolean);
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.endsWith("|restored"))).toBe(true);
    const tabIds = items.map((item) => item.split("|")[0]);
    expect(new Set(tabIds).size).toBe(2);
    act(() => root.unmount());
    host.remove();
  });
});
