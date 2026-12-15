// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SshConnection } from "../../lib/types";
import { TerminalPaneFrame } from "./TerminalPaneFrame";
import { TerminalDropLayer } from "./TerminalDropLayer";
import { useTerminalFileDrop } from "./useTerminalFileDrop";

type Listener = (payload: { position: { x: number; y: number }; paths: string[] }) => void;
const events = new Map<string, Listener>();
const uploadMany = vi.fn();
vi.mock("../../lib/tauri", () => ({ listen: async (name: string, fn: Listener) => {
  events.set(name, fn);
  return () => events.delete(name);
} }));
vi.mock("../../lib/sshTunnelStore", () => ({ forwardPanelOpen: () => false }));
vi.mock("../../lib/localFiles", () => ({ pickUploadableFiles: async () => [{ path: "C:/demo.txt", name: "demo.txt", size: 1 }] }));
vi.mock("./useSshTransfer", () => ({ useSshTransfer: () => ({ uploadMany }) }));

const sessions = ["a", "b"].map(id => ({ tabId: "tab-" + id, sessionId: id, splitOnly: id === "b", closedReason: null,
  conn: { id, name: id, username: "dev", host: id + ".example", port: 22 } as SshConnection }));
const noop = () => {};
function Harness({ zoom, offline }: { zoom?: string; offline?: boolean }) {
  const area = useRef<HTMLDivElement>(null);
  const data = sessions.map(s => offline && s.splitOnly ? { ...s, closedReason: "offline" } : s);
  const { up, fileDrop } = useTerminalFileDrop(area, data, { a: "/a", b: "/b" }, false);
  return <div ref={area}>
    <TerminalDropLayer up={up}/>
    {data.map(s => <TerminalPaneFrame key={s.tabId} session={s} label={s.sessionId} splitPane focused={!s.splitOnly}
      zoomed={zoom === s.sessionId} style={{ display: zoom && zoom !== s.sessionId ? "none" : "flex" }} onFocus={noop} onZoom={noop}>
      {() => fileDrop?.sessionId === s.sessionId && fileDrop.cwd}
    </TerminalPaneFrame>)}
  </div>;
}
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("devicePixelRatio", 2);
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  uploadMany.mockReset().mockResolvedValue({ done: 1, paths: ["/b/demo.txt"] });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); localStorage.clear(); });
const drag = (x: number, type = "drop") => act(async () => {
  events.get("tauri://drag-" + type)!({ position: { x: x * 2, y: 100 }, paths: ["C:/demo.txt"] });
});

it.each([undefined, "b"])("按松手窗格确定上传目标，切换标签不改目标（放大 %s）", async zoom => {
  await act(async () => root.render(<Harness zoom={zoom}/>));
  const [a, b] = container.querySelectorAll<HTMLElement>(".terminal-pane-frame");
  a.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  b.getBoundingClientRect = () => zoom ? new DOMRect(0, 0, 806, 300) : new DOMRect(406, 0, 400, 300);
  await drag(100, "enter");
  expect((zoom ? b : a).textContent).toContain(zoom ? "/b" : "/a");
  await drag(zoom ? 100 : 500);
  expect(document.body.textContent).toContain("dev@b.example:22");
  expect(document.querySelector("input")?.value).toBe("/b");
  expect(uploadMany).not.toHaveBeenCalled();
  await act(async () => root.render(<Harness zoom="a"/>));
  const confirm = Array.from(document.querySelectorAll("button")).find(el => el.textContent === "上传");
  await act(async () => confirm!.click());
  expect(uploadMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId: "b", dir: "/b" }));
});

it("落在断线窗格或分隔条上不会转传至宿主", async () => {
  await act(async () => root.render(<Harness offline/>));
  const [a, b] = container.querySelectorAll<HTMLElement>(".terminal-pane-frame");
  a.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  b.getBoundingClientRect = () => new DOMRect(406, 0, 400, 300);
  await drag(403); await drag(500);
  expect(document.body.textContent).not.toContain("上传到远端");
});
