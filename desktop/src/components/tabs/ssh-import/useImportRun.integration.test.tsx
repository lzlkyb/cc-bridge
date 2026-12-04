// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { useImportRun } from "./useImportRun";
import { connectionOf } from "../../../lib/sshImport/common";
import type { ParsedHost } from "../../../lib/sshImport";
const mock = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../../lib/tauri", () => ({ invoke: mock.invoke }));
let host: HTMLDivElement, root: Root, runner: ReturnType<typeof useImportRun>;
function Harness() { runner = useImportRun(); return null; }
const record = (): ParsedHost => ({ connection: connectionOf({ name: "示例", host: "192.0.2.1", port: 22, username: "ops" }), origin: "SecureCRT", group: "生产/华东", jump: "", secret: { client: "securecrt", value: "02:fixture", sessionVersion: "v2" } });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); mock.invoke.mockReset();
  mock.invoke.mockImplementation((cmd: string, args?: { args?: { connection: unknown } }) => Promise.resolve(cmd === "ssh_list_connections" ? { connections: [] } : cmd === "ssh_decrypt_secret" ? "示例服务器密码" : args?.args?.connection));
  host = document.createElement("div"); root = createRoot(host); act(() => root.render(<Harness />));
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });
it("导入连接时默认解密并保存已有密码，无需另行开启", async () => {
  await act(async () => { await runner.run([record()]); });
  expect(mock.invoke).toHaveBeenCalledWith("ssh_decrypt_secret", expect.objectContaining({ client: "securecrt", configPassphrase: "" }));
  expect(runner.summary).toMatchObject({ ok: 1, withPassword: 1 });
});
it("混合来源各用自己的主密码，默认密码也会自动解密", async () => {
  const mremote = record(); mremote.secret = { client: "mremoteng", value: "fixture", sessionVersion: "gcm:1000" };
  await act(async () => { await runner.run([record(), mremote], "CRT", "  mRemote  " ); });
  expect(mock.invoke).toHaveBeenCalledWith("ssh_decrypt_secret", expect.objectContaining({ client: "securecrt", configPassphrase: "CRT" }));
  expect(mock.invoke).toHaveBeenCalledWith("ssh_decrypt_secret", expect.objectContaining({ client: "mremoteng", configPassphrase: "  mRemote  " }));
  await act(async () => { await runner.run([mremote]); });
  expect(mock.invoke).toHaveBeenLastCalledWith("ssh_save_connection", expect.objectContaining({ args: expect.objectContaining({ password: "示例服务器密码" }) }));
  expect(mock.invoke).toHaveBeenCalledWith("ssh_decrypt_secret", expect.objectContaining({ client: "mremoteng", configPassphrase: "" }));
});
it("口令保留空格，自动解密并以 rememberPassword 重新保存", async () => {
  await act(async () => { await runner.run([record()], "  配置口令  "); });
  expect(mock.invoke).toHaveBeenCalledWith("ssh_decrypt_secret", expect.objectContaining({ configPassphrase: "  配置口令  ", client: "securecrt", sessionVersion: "v2" }));
  expect(mock.invoke).toHaveBeenCalledWith("ssh_save_connection", { args: { connection: expect.objectContaining({ rememberPassword: true, group: "生产/华东", id: "" }), password: "示例服务器密码", passphrase: null } });
  expect(runner.summary).toMatchObject({ ok: 1, withPassword: 1, passwordFailed: [] });
});
it("口令错误仍保存连接，但不能显示为带密码成功", async () => {
  mock.invoke.mockImplementation((cmd: string, args?: { args?: { connection: unknown } }) => Promise.resolve(cmd === "ssh_list_connections" ? { connections: [] } : cmd === "ssh_decrypt_secret" ? null : args?.args?.connection));
  await act(async () => { await runner.run([record()], "错误口令"); });
  expect(runner.summary).toMatchObject({ ok: 1, withPassword: 0, failed: [], passwordFailed: [{ name: "示例", reason: expect.stringContaining("密码未解开") }] });
  expect(mock.invoke).toHaveBeenCalledWith("ssh_save_connection", { args: { connection: expect.objectContaining({ rememberPassword: false }), password: null, passphrase: null } });
});
it("来源没有密码时不解密，不把配置口令传入保存接口", async () => {
  const noPassword = record(); delete noPassword.secret;
  await act(async () => { await runner.run([noPassword], "配置口令"); });
  expect(mock.invoke.mock.calls.some(([cmd]) => cmd === "ssh_decrypt_secret")).toBe(false);
  expect(runner.summary?.passwordFailed).toEqual([]);
});
it("私钥认证即使残留密码字段也不解密或计入密码成功", async () => {
  const keyed = record(); keyed.connection.authType = "key"; keyed.connection.keyPath = "D:/keys/id_ed25519";
  await act(async () => { await runner.run([keyed], "配置口令"); });
  expect(mock.invoke.mock.calls.some(([cmd]) => cmd === "ssh_decrypt_secret")).toBe(false);
  expect(mock.invoke).toHaveBeenCalledWith("ssh_save_connection", { args: { connection: expect.objectContaining({ authType: "key", rememberPassword: false }), password: null, passphrase: null } });
  expect(runner.summary).toMatchObject({ ok: 1, withPassword: 0, passwordFailed: [] });
});
it("已阻止的非 SSH 会话不会触发保存；列表读取失败留在预览重试", async () => {
  await act(async () => { await runner.run([{ ...record(), blocked: true, issue: "非 SSH2" }]); });
  expect(mock.invoke).toHaveBeenCalledTimes(1);
  expect(runner.summary?.failed).toEqual([{ name: "示例", reason: "非 SSH2" }]);
  mock.invoke.mockRejectedValueOnce(new Error("读取失败"));
  let result: boolean | undefined;
  await act(async () => { result = await runner.run([record()]); });
  expect(result).toBe(false); expect(runner.error).toContain("读取失败");
});
