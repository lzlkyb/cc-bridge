// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Select, SuggestionInput } from "./select";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
const change = vi.fn();
const blur = vi.fn();
const list = () => document.querySelector('[role="listbox"]');
const key = (key: string, composing = false) => act(() => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing: composing }));
});
function Targets({ disabled = false }) {
  const [value, set] = useState("");
  return <label>目标<Select disabled={disabled} value={value} onBlur={blur}
    onChange={e => { change(e.currentTarget.value); set(e.target.value); }}>
    <option value="">本机</option><option disabled value="old">已移除</option><option value="remote">公司</option>
  </Select></label>;
}

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("菜单展开时原生键盘导航不能绕过确认，Esc 保留原目标", () => {
  act(() => root.render(<Targets />));
  const select = host.querySelector("select")!;
  act(() => select.click());
  key("ArrowDown");
  for (const name of ["ArrowRight", "ArrowLeft", "PageUp", "PageDown"]) {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    act(() => { select.dispatchEvent(event); });
    expect(event.defaultPrevented, name).toBe(true);
  }
  key("Escape");
  expect(select.value).toBe("");
  expect(change).not.toHaveBeenCalled();
});

it("候选数量不变但弹层变宽变高时重新贴合窗口和输入框", () => {
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const render = (label: string) => act(() => root.render(
    <SuggestionInput value="" onValueChange={change} suggestions={[label]} />,
  ));
  render("短");
  const input = host.querySelector("input")!;
  input.getBoundingClientRect = () => new DOMRect(innerWidth - 180, innerHeight - 40, 160, 24);
  act(() => input.click());
  const menu = list() as HTMLElement;
  Object.defineProperties(menu, { offsetWidth: { value: 360 }, offsetHeight: { value: 90 }, scrollHeight: { value: 88 } });
  render("长".repeat(80));
  resize();
  expect(menu.style.left).toBe(innerWidth - 370 + "px");
  expect(menu.style.top).toBe(innerHeight - 134 + "px");
});

it("保留空值、跳过失效连接，选择只提交一次，失焦才保存", () => {
  act(() => root.render(<Targets />));
  const select = host.querySelector("select")!;
  act(() => select.click());
  expect(list()?.querySelector('[aria-selected="true"]')?.textContent).toBe("本机");
  act(() => list()!.querySelector<HTMLElement>('[aria-disabled="true"]')!.click());
  expect(change).not.toHaveBeenCalled();
  key("ArrowDown"); key("Enter");
  expect(select.value).toBe("remote");
  expect(change).toHaveBeenCalledTimes(1);
  expect(list()).toBeNull();
  key(" "); key("Home"); key("Enter");
  expect(change).toHaveBeenLastCalledWith("");
  expect(blur).not.toHaveBeenCalled();
  act(() => select.blur());
  expect(blur).toHaveBeenCalledOnce();
});

it("列表刷新后按值保留键盘焦点，移除高亮项后回车不会选中替代项", () => {
  const render = (ids: string[]) => act(() => root.render(
    <Select value="A" onChange={e => change(e.target.value)}>
      {ids.map(id => <option key={id} value={id}>{id}</option>)}
    </Select>,
  ));
  render(["A", "B"]);
  act(() => host.querySelector("select")!.click());
  key("ArrowDown");
  render(["B", "A"]);
  expect(list()?.querySelector("[data-active]")?.textContent).toBe("B");
  render(["C", "A"]);
  expect(list()?.textContent).toBe("CA");
  key("Enter");
  expect(change).not.toHaveBeenCalled();
  expect(host.querySelector("select")!.value).toBe("A");
});

it.each(["移除", "禁用"])("点击前目标已%s时忽略旧选项，不能提交空值切换到本机", action => {
  act(() => root.render(<Targets />));
  const select = host.querySelector("select")!;
  act(() => select.click());
  const remote = select.options[2];
  if (action === "移除") remote.remove();
  else remote.disabled = true;
  act(() => list()!.querySelectorAll<HTMLElement>('[role="option"]')[2].click());
  expect(change).not.toHaveBeenCalled();
  expect(select.selectedIndex).toBe(0);
});

it("Esc 先关闭菜单，禁用后不再打开", () => {
  act(() => root.render(<Targets />));
  const select = host.querySelector("select")!;
  act(() => select.click());
  const outer = vi.fn();
  host.addEventListener("keydown", outer);
  key("Escape");
  expect(list()).toBeNull();
  expect(outer).not.toHaveBeenCalled();
  key("Escape"); expect(outer).toHaveBeenCalledOnce();
  act(() => select.click());
  act(() => root.render(<Targets disabled />));
  act(() => select.click());
  expect(list()).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it("分组可筛选、选择和自由输入，输入法回车不触发选择或提交", () => {
  const enter = vi.fn();
  function Groups() {
    const [value, set] = useState("");
    return <SuggestionInput value={value} onValueChange={set} suggestions={["公司", "开发"]} onKeyDown={enter} />;
  }
  act(() => root.render(<Groups />));
  const input = host.querySelector("input")!;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  input.focus(); type("开");
  expect(list()?.textContent).toBe("开发");
  key("ArrowDown"); key("Enter", true);
  expect(enter).not.toHaveBeenCalled();
  expect(input.value).toBe("开");
  key("Enter");
  expect(input.value).toBe("开发");
  type("新的分组");
  expect(list()).toBeNull();
  expect(input.value).toBe("新的分组");
});
