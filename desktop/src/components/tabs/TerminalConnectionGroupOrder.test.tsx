// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTerminalConnectionGroups, type SshGroupChange } from "./TerminalConnectionGroups";
import { emptySshConnection } from "../../lib/sshConnectionForm";
import { toast } from "../ui/toast";

vi.mock("../../hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => true }));
vi.mock("../ui/toast", () => ({ toast: vi.fn() }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const connections = [{ ...emptySshConnection(), id: "host", name: "生产主机", group: "生产" }];
const initialOrder = ["生产", "测试", "空组"];
let root: Root;
let host: HTMLDivElement;

function Fixture({ save, query = "" }: { save: (change: SshGroupChange) => Promise<void>; query?: string }) {
  const [names, setNames] = useState(initialOrder);
  const grouping = useTerminalConnectionGroups(names, async change => {
    await save(change);
    if (change.kind !== "reorder") return;
    setNames(previous => {
      const next = previous.filter(name => name !== change.name);
      next.splice(next.indexOf(change.anchor) + Number(change.position === "after"), 0, change.name);
      return next;
    });
  }, () => {}, !query);
  return grouping.render(connections, connections, query, () => {}, shown =>
    shown.map(connection => <span key={connection.id}>{connection.name}</span>));
}

const group = (name: string) => [...host.querySelectorAll("section")].find(element => element.getAttribute("aria-label") === name)!;
const order = () => [...host.querySelectorAll("section")].map(element => element.getAttribute("aria-label"));
const menuItem = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent === name);
const click = async (element: HTMLElement) => await act(async () => element.click());
const openMenu = (name: string) => click(group(name).querySelector<HTMLElement>('[aria-haspopup="menu"]')!);

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("moves named groups with the menu and preserves the ungrouped position and collapse state", async () => {
  const save = vi.fn(async () => {});
  await act(async () => root.render(<Fixture save={save}/>));
  await click(group("生产").querySelector<HTMLElement>(".terminal-group-toggle")!);
  await openMenu("生产");
  expect(menuItem("上移一位")!.disabled).toBe(true);
  menuItem("下移一位")!.focus();
  await click(menuItem("下移一位")!);
  expect(document.activeElement).toBe(group("生产").querySelector('[aria-haspopup="menu"]'));
  expect(save).toHaveBeenCalledWith({ kind: "reorder", name: "生产", anchor: "测试", position: "after" });
  expect(order()).toEqual(["未分组", "测试", "生产", "空组"]);
  expect(group("生产").querySelector(".terminal-group-toggle")?.getAttribute("aria-expanded")).toBe("false");
  expect(group("生产").textContent).toContain("生产主机");
});

it("keeps the previous order on save failure and hides order controls during search", async () => {
  const save = vi.fn(async () => { throw Error("磁盘写入失败"); });
  await act(async () => root.render(<Fixture save={save}/>));
  await openMenu("生产");
  await click(menuItem("下移一位")!);
  expect(order()).toEqual(["未分组", ...initialOrder]);
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("磁盘写入失败"), "error");
  await act(async () => root.render(<Fixture save={save} query="生产"/>));
  expect(order()).toEqual(["生产"]);
  expect(host.querySelector(".terminal-group-grip")).toBeNull();
  await openMenu("生产");
  expect(menuItem("下移一位")).toBeUndefined();
});
