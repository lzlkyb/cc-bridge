// @vitest-environment jsdom
import appSource from "../../App.tsx?raw";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Tabs, TabsContent } from "./tabs";
import { useViewActive } from "../../lib/viewActivity";
import { useSshSessions } from "../tabs/useSshSessions";
import { MOBILE_SESSION_ACTION_EVENT, useMobileSessionActions } from "../../hooks/useMobileSessionActions";
import type { SshConnection } from "../../lib/types";

const h = vi.hoisted(() => ({ invoke: vi.fn(), mounted: vi.fn(), unmounted: vi.fn(), handlers: {} as Record<string, (payload: { requestId: string }) => void> }));
vi.mock("../../lib/tauri", () => ({
  invoke: h.invoke,
  listen: async (event: string, handler: (payload: { requestId: string }) => void) => {
    h.handlers[event] = handler;
    return () => { delete h.handlers[event]; };
  }
}));
vi.mock("./toast", () => ({ toast: vi.fn() }));
const connection = { id: "server", name: "开发", host: "example.test", username: "dev", port: 22 } as SshConnection;
let host: HTMLDivElement, root: Root;
function TerminalService() {
  const ssh = useSshSessions();
  useMobileSessionActions(ssh, [connection], true);
  const active = useViewActive();
  useEffect(() => { h.mounted(); return () => { h.unmounted(); }; }, []);
  return <output data-active={active}>{ssh.sessions.map(s => s.sessionId).join(",")}</output>;
}
function Shell({ page, eager = true }: { page: string; eager?: boolean }) {
  return <Tabs value={page}>
    <TabsContent value="terminal" keepMounted eager={eager}><TerminalService /></TabsContent>
    <TabsContent value="settings" keepMounted><span>设置内容</span></TabsContent>
    <TabsContent value="log" keepMounted><span>日志内容</span></TabsContent>
  </Tabs>;
}
const render = (page: string, eager = true) => act(async () => { root.render(<Shell page={page} eager={eager} />); });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.invoke.mockReset(); h.mounted.mockReset(); h.unmounted.mockReset();
  h.invoke.mockImplementation(async (command: string) => {
    if (command === "mobile_session_action_claim") return { action: "create", connectionId: connection.id };
    if (command === "ssh_connect") return "ssh-from-phone";
    return true;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each(["connect", "settings", "log"])("桌面首次停留%s时手机仍能创建SSH，且不切换桌面页面", async page => {
  await render(page);
  expect(h.mounted).toHaveBeenCalledOnce();
  expect(host.querySelector("output")?.getAttribute("data-active")).toBe("false");
  expect(host.querySelector("output")?.closest("[hidden]")).not.toBeNull();
  expect(h.invoke.mock.calls.filter(([cmd]) => cmd === "ssh_connect")).toHaveLength(0);
  expect(h.handlers[MOBILE_SESSION_ACTION_EVENT]).toBeTypeOf("function");
  await act(async () => { h.handlers[MOBILE_SESSION_ACTION_EVENT]({ requestId: "phone-create" }); });
  expect(h.invoke).toHaveBeenCalledWith("ssh_connect", { args: { connectionId: "server", rows: 30, cols: 100 } });
  expect(h.invoke).toHaveBeenCalledWith("mobile_session_action_result", { requestId: "phone-create", ok: true, sessionId: expect.any(String) });
  expect(host.querySelector("output")?.textContent).toBe("ssh-from-phone");
  expect(host.querySelector("output")?.closest("[hidden]")).not.toBeNull();
  await render("terminal");
  expect(host.querySelector("output")?.getAttribute("data-active")).toBe("true");
  await render(page);
  expect(h.mounted).toHaveBeenCalledOnce(); expect(h.unmounted).not.toHaveBeenCalled();
  expect(host.querySelector("output")?.textContent).toBe("ssh-from-phone");
  expect(h.invoke.mock.calls.filter(([cmd]) => cmd === "ssh_connect")).toHaveLength(1);
});

it("普通保活页仍在首次访问时挂载，离开后保持原实例", async () => {
  await render("connect", false);
  expect(h.mounted).not.toHaveBeenCalled();
  expect(h.handlers[MOBILE_SESSION_ACTION_EVENT]).toBeUndefined();
  expect(host.textContent).not.toContain("设置内容");
  await render("terminal", false); expect(h.mounted).toHaveBeenCalledOnce();
  await render("settings", false);
  expect(host.textContent).toContain("设置内容");
  expect(h.unmounted).not.toHaveBeenCalled();
});

it("应用终端页明确选择启动挂载，避免只保活已访问页面", () => {
  expect(appSource).toMatch(/<TabsContent\s+value="terminal"\s+keepMounted\s+eager[\s>]/);
});
