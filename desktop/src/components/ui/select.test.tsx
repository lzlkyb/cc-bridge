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
afterEach(() => { act(() => root.unmount()); host.remove(); });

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
