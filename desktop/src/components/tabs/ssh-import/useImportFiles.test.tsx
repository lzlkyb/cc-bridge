// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { useImportFiles } from "./useImportFiles";
const mock = vi.hoisted(() => ({ invoke: vi.fn(), onFiles: vi.fn() }));
vi.mock("../../../lib/tauri", () => ({ invoke: mock.invoke }));
let root: Root, files: ReturnType<typeof useImportFiles>;
function Harness() { files = useImportFiles(mock.onFiles); return null; }
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.clearAllMocks(); mock.onFiles.mockResolvedValue(undefined); root = createRoot(document.createElement("div")); act(() => root.render(<Harness />)); });
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });
it("原生选择取消不进入预览，空目录给出指引", async () => {
  mock.invoke.mockResolvedValueOnce(null); await act(async () => files.pickSecureCrt("folder"));
  expect(mock.onFiles).not.toHaveBeenCalled();
  mock.invoke.mockResolvedValueOnce({ files: [], rejected: [] }); await act(async () => files.pickSecureCrt("folder"));
  expect(files.error).toContain("没有可读取的会话");
});
it("手动文件复用后端编码解码，不按 UTF8 猜测", async () => {
  mock.invoke.mockResolvedValueOnce({ path: "中文.ini", content: "已解码", sourceId: "manual", encoding: "GBK", error: null });
  const input = { name: "中文.ini", size: 2, arrayBuffer: async () => new Uint8Array([0xd6, 0xd0]).buffer } as File;
  await act(async () => files.pickFiles([input]));
  expect(mock.invoke).toHaveBeenCalledWith("ssh_import_decode_file", { name: "中文.ini", bytes: [0xd6, 0xd0] });
  expect(mock.onFiles).toHaveBeenCalledWith([expect.objectContaining({ sourceId: "ini", encoding: "GBK", content: "已解码" })]);
});
it("手动入口指定来源，通用入口按已解码内容识别 XML", async () => {
  const content = '<Connections ConfVersion="2.6"/>';
  mock.invoke.mockResolvedValue({ path: "export.xml", content, encoding: "UTF-8", error: null });
  const input = { name: "export.xml", size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer } as File;
  await act(async () => files.pickFiles([input]));
  expect(mock.onFiles).toHaveBeenLastCalledWith([expect.objectContaining({ sourceId: "mremoteng" })]);
  await act(async () => files.pickFiles([input], "termius"));
  expect(mock.onFiles).toHaveBeenLastCalledWith([expect.objectContaining({ sourceId: "termius" })]);
});
it("批量超限在读取字节前拒绝，文件错误可见且不留下 busy", async () => {
  await act(async () => files.pickFiles([{ size: 9 * 1024 * 1024 } as File]));
  expect(files.error).toContain("8 MiB"); expect(mock.invoke).not.toHaveBeenCalled();
  mock.invoke.mockRejectedValueOnce(new Error("权限不足")); await act(async () => files.pickSecureCrt("files"));
  expect(files.error).toContain("权限不足"); expect(files.busy).toBe(false);
});
it("一个文件解码失败仍预览其余文件，并保留失败原因", async () => {
  mock.invoke.mockRejectedValueOnce(new Error("无法解码")).mockResolvedValueOnce({ path: "有效.ini", content: "有效", encoding: "UTF-8", error: null });
  const input = (name: string) => ({ name, size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }) as File;
  await act(async () => files.pickFiles([input("损坏.ini"), input("有效.ini")]));
  expect(mock.onFiles).toHaveBeenCalledWith([expect.objectContaining({ path: "损坏.ini", error: expect.stringContaining("无法解码") }), expect.objectContaining({ path: "有效.ini", content: "有效" })]);
  expect(files.busy).toBe(false);
});
it("拒绝目录访问后不会自动重试，重新选择只由用户触发", async () => {
  mock.invoke.mockRejectedValueOnce(new Error("没有文稿目录访问权限"));
  await act(async () => files.pickSecureCrt("folder"));
  act(() => root.render(<Harness />));
  expect(mock.invoke).toHaveBeenCalledTimes(1);
  expect(mock.onFiles).not.toHaveBeenCalled();
  expect(files.error).toContain("没有文稿目录访问权限");
  expect(files.busy).toBe(false);
  mock.invoke.mockResolvedValueOnce(null);
  await act(async () => files.pickSecureCrt("folder"));
  expect(mock.invoke).toHaveBeenCalledTimes(2);
  expect(mock.onFiles).not.toHaveBeenCalled();
  expect(files.error).toBe("");
});
