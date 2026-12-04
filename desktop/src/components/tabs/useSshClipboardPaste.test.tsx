// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../../lib/types";
import { useSshClipboardPaste } from "./useSshClipboardPaste";
import { TerminalClipboardFiles, useTerminalUpload } from "./useTerminalUpload";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), send: vi.fn(), toast: vi.fn(), uploadMany: vi.fn(),
  imageSize: vi.fn(), rgba: vi.fn(), close: vi.fn(), createUrl: vi.fn(), revokeUrl: vi.fn(),
}));
vi.mock("../../lib/tauri", () => ({ invoke: mocks.invoke }));
vi.mock("../../lib/terminalUserInput", () => ({ sendTerminalUserInput: mocks.send }));
vi.mock("../ui/toast", () => ({ toast: mocks.toast }));
vi.mock("./useSshTransfer", () => ({
  useSshTransfer: () => ({ transfer: null, prompt: null, uploadMany: mocks.uploadMany }),
}));
vi.mock("@tauri-apps/api/image", () => ({
  Image: class {
    size = mocks.imageSize;
    rgba = mocks.rgba;
    close = mocks.close;
  },
}));

const a = { id: "host-a", host: "server-a" } as SshConnection;
const b = { id: "host-b", host: "server-b" } as SshConnection;
const termRef = { current: { options: {}, modes: { bracketedPasteMode: false }, focus: vi.fn() } as unknown as Terminal };
const closedRef = { current: false };
const png = { type: "image", value: 9 };
const files = [
  { path: "C:/tmp/报告 A.pdf", name: "报告 A.pdf", size: 3, exists: true, isDir: false },
  { path: "C:/tmp/report.txt", name: "report.txt", size: 7, exists: true, isDir: false },
];
let root: Root, host: HTMLDivElement;
let api: ReturnType<typeof useSshClipboardPaste>;
let upload: ReturnType<typeof useTerminalUpload>;

function Workspace({ children }: { children: ReactNode }) {
  upload = useTerminalUpload(a, "/a");
  return <TerminalClipboardFiles.Provider value={upload.pasteFiles}>{children}</TerminalClipboardFiles.Provider>;
}

function Pane({ visible, sessionId, cwd }: { visible: boolean; sessionId: string; cwd: string | null }) {
  api = useSshClipboardPaste({ sessionId, conn: b, cwd, visible, active: visible, termRef, closedRef });
  return null;
}

function render(visible = true, sessionId = "pane-b", cwd: string | null = "/b") {
  act(() => root.render(<Workspace><Pane visible={visible} sessionId={sessionId} cwd={cwd} /></Workspace>));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  mocks.invoke.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
  mocks.imageSize.mockResolvedValue({ width: 1, height: 1 });
  mocks.rgba.mockResolvedValue(new Uint8Array([0, 0, 0, 255]));
  mocks.close.mockResolvedValue(undefined);
  mocks.createUrl.mockReturnValue("blob:preview");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ putImageData: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => cb(new Blob(["png"])));
  vi.stubGlobal("ImageData", class {});
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: mocks.createUrl, revokeObjectURL: mocks.revokeUrl,
  }));
  termRef.current = { options: {}, modes: { bracketedPasteMode: false }, focus: vi.fn() } as unknown as Terminal;
  closedRef.current = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  render();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("文本直接粘贴，专用图片入口只请求图片", async () => {
  mocks.invoke.mockResolvedValueOnce({ type: "text", value: "git status" }).mockResolvedValueOnce(png);
  await act(async () => api.paste());
  expect(mocks.invoke).toHaveBeenNthCalledWith(1, "read_terminal_clipboard", { imageOnly: false });
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith("pane-b", "git status");
  await act(async () => api.pasteImage());
  expect(mocks.invoke).toHaveBeenNthCalledWith(2, "read_terminal_clipboard", { imageOnly: true });
  expect(api.image.pending?.url).toBe("blob:preview");
});

it("区分空剪贴板与读取失败，每次只提示一次", async () => {
  mocks.invoke.mockResolvedValueOnce({ type: "empty" }).mockRejectedValueOnce("剪贴板被占用");
  await act(async () => api.paste());
  await act(async () => api.paste());
  expect(mocks.toast.mock.calls).toEqual([
    ["剪贴板里没有可粘贴的内容", "info"],
    ["读取剪贴板失败：剪贴板被占用", "error"],
  ]);
  expect(mocks.send).not.toHaveBeenCalled();
});

it("截图预览可取消，确认和连按各只触发一次", async () => {
  mocks.invoke.mockResolvedValueOnce(png).mockResolvedValueOnce(png).mockResolvedValueOnce("C:/tmp/p.png");
  await act(async () => {
    api.paste();
    api.paste();
  });
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(api.image.pending?.remote).toMatch(/^\/b\/clipboard-.*\.png$/);
  act(() => api.image.cancelUpload());
  expect(mocks.revokeUrl).toHaveBeenCalledWith("blob:preview");
  expect(mocks.invoke).toHaveBeenCalledTimes(1);
  expect(mocks.send).not.toHaveBeenCalled();
  await act(async () => api.paste());
  const remote = api.image.pending!.remote;
  await act(async () => {
    await Promise.all([api.image.confirmUpload(), api.image.confirmUpload()]);
  });
  expect(mocks.invoke.mock.calls.filter(([name]) => name === "ssh_sftp_put")).toEqual([[
    "ssh_sftp_put", expect.objectContaining({ connectionId: "host-b", remote, overwrite: false }),
  ]]);
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith("pane-b", remote);
  expect(mocks.invoke).toHaveBeenLastCalledWith("temp_file_remove", { path: "C:/tmp/p.png" });
});

it("截图上传失败仍清理临时文件，也不填入路径", async () => {
  mocks.invoke.mockResolvedValueOnce(png).mockResolvedValueOnce("C:/tmp/p.png").mockRejectedValueOnce("offline");
  await act(async () => api.paste());
  await act(() => api.image.confirmUpload());
  expect(mocks.invoke).toHaveBeenLastCalledWith("temp_file_remove", { path: "C:/tmp/p.png" });
  expect(mocks.send).not.toHaveBeenCalled();
});

it("终端未报告当前目录时，截图预览使用远端登录目录的绝对路径", async () => {
  render(true, "pane-b", null);
  mocks.invoke.mockResolvedValueOnce(png).mockResolvedValueOnce("/home/remote");
  await act(async () => api.paste());
  expect(mocks.invoke).toHaveBeenLastCalledWith("ssh_clipboard_upload_home", { connectionId: "host-b" });
  expect(api.image.pending?.remote).toMatch(/^\/home\/remote\/clipboard-.*\.png$/);
});

it("多文件填入实际远端路径，切换标签后也不会写入别的会话或抢焦点", async () => {
  const paths = files.map(file => file.path);
  mocks.invoke.mockResolvedValueOnce({ type: "files", value: paths }).mockResolvedValueOnce(files);
  mocks.uploadMany.mockResolvedValue({ done: 2, paths: ["/b/报告 A.pdf", "/b/report.txt"] });
  await act(async () => api.paste());
  expect(upload.pending).toMatchObject({ conn: b, dir: "/b", files: expect.any(Array) });
  expect(mocks.uploadMany).not.toHaveBeenCalled();
  render(false);
  await act(() => upload.confirm("/b"));
  expect(mocks.uploadMany).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "host-b" }));
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith("pane-b", "'/b/报告 A.pdf' /b/report.txt");
  expect(termRef.current.focus).not.toHaveBeenCalled();
});

it("读取结果返回时已重连，释放原图片资源并不打开预览", async () => {
  let finish!: (value: typeof png) => void;
  mocks.invoke.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  act(() => api.paste());
  render(true, "replacement");
  await act(async () => finish(png));
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.rgba).not.toHaveBeenCalled();
  expect(api.image.pending).toBeNull();
});

it("拖选手势期间不读剪贴板，读取途中开始拖选也不向程序输入", async () => {
  termRef.current.options.disableStdin = true;
  await act(async () => api.paste());
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenLastCalledWith("正在拖选，请松开鼠标后再粘贴", "info");
  termRef.current.options.disableStdin = false;
  let resolve!: (value: unknown) => void;
  mocks.invoke.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  act(() => api.paste());
  termRef.current.options.disableStdin = true;
  await act(async () => { resolve({ type: "text", value: "git status" }); });
  expect(mocks.send).not.toHaveBeenCalled();
});
