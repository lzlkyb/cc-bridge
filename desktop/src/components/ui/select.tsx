import { useEffect, useId, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type KeyboardEvent, type SelectHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { useViewActive } from "../../lib/viewActivity";
import { isImeComposing } from "../../lib/utils";
import { Icon } from "./icon";
import { Input } from "./input";
import "./select.css";

type Field = HTMLSelectElement | HTMLInputElement;
type Choice = { value: string; label: string; disabled?: boolean };

function ChoiceList({ anchor, items, active, id, pick, close }: {
  anchor: Field; items: Choice[]; active: number; id: string;
  pick: (value: string) => void; close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const topLayer = typeof HTMLElement.prototype.showPopover === "function";
  useLayoutEffect(() => {
    const list = ref.current!;
    // 顶层浮层可越过滚动容器，同时保留菜单内的 DOM 归属和外部点击判断。
    if (topLayer) {
      list.popover = "manual";
      list.showPopover();
    }
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const below = window.innerHeight - r.bottom - 14;
      const above = r.top - 14;
      list.style.minWidth = Math.min(window.innerWidth - 20, Math.max(164, r.width)) + "px";
      const flip = below < Math.min(300, list.scrollHeight + 2) && above > below;
      list.style.maxHeight = Math.max(0, Math.min(300, flip ? above : below)) + "px";
      list.style.left = Math.max(10, Math.min(r.left, window.innerWidth - 10 - list.offsetWidth)) + "px";
      list.style.top = (flip ? r.top - list.offsetHeight - 4 : r.bottom + 4) + "px";
    };
    const scroll = (e: Event) => { if (e.target !== list) place(); };
    place();
    // 筛选后条数相同，长标签仍会改变弹层尺寸。
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(list);
    observer?.observe(anchor);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", scroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [anchor, topLayer, items.length]);

  useLayoutEffect(() => {
    const list = ref.current!;
    const row = list.children[active] as HTMLElement | undefined;
    if (!row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop - 4;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight + 4;
    }
  }, [active]);

  useEffect(() => {
    // 弹窗本身也捕获 Escape，第一下只关闭选择列表。
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.target !== anchor || e.key !== "Escape" || isImeComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    const outside = (e: PointerEvent) => {
      if (e.target !== anchor && !ref.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", close);
    };
  }, [anchor, close]);

  const list = <div ref={ref} role="listbox" id={id} className="ui-choice-list"
    aria-label={anchor.getAttribute("aria-label") ?? undefined}
    onMouseDown={e => e.preventDefault()} onClick={e => { e.preventDefault(); e.stopPropagation(); }}>
    {items.map((item, index) => <div role="option" id={id + index} key={item.value}
      aria-selected={item.value === anchor.value} aria-disabled={item.disabled || undefined}
      data-active={index === active || undefined} onClick={() => { if (!item.disabled) pick(item.value); }}>
      <Icon name="check" size={14} />{item.label}
    </div>)}
  </div>;
  return topLayer ? list : createPortal(list, document.body);
}

function useChoices(disabled: boolean | undefined, items: Choice[], onPick?: (value: string) => void) {
  const id = useId();
  const visible = useViewActive() && !disabled;
  // 刷新列表时同一位置可能换成另一台服务器，键盘焦点必须跟着值走。
  const [menu, setMenu] = useState<{ anchor: Field; activeValue?: string } | null>(null);
  const anchor = menu?.anchor;
  const active = items.findIndex(item => item.value === menu?.activeValue && !item.disabled);
  const search = useRef({ time: 0, text: "" });
  const close = () => setMenu(null);
  useEffect(() => { if (!visible) setMenu(null); }, [visible]);
  const open = visible && !!anchor && !!items.length;
  const show = (el: Field, value?: string) => {
    if (el.matches(":disabled")) return;
    search.current.text = "";
    setMenu({ anchor: el, activeValue: value });
  };
  const pick = (value: string) => {
    close();
    if (!anchor || anchor.matches(":disabled") || anchor.value === value) return;
    if (anchor instanceof HTMLSelectElement) {
      // 给 select 写入已移除的值会将其变为空串，而空串在执行目标中代表本机。
      const option = Array.from(anchor.options).find(item => item.value === value);
      if (!option || option.matches(":disabled")) return;
      // 保留表单值和现有的 React change / blur 保存逻辑。
      anchor.value = value;
      anchor.dispatchEvent(new Event("change", { bubbles: true }));
    } else onPick?.(value);
  };
  const keyDown = (e: KeyboardEvent<Field>) => {
    if (isImeComposing(e.nativeEvent)) return;
    const el = e.currentTarget;
    const select = el instanceof HTMLSelectElement;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    const confirm = e.key === "Enter" || (select && e.key === " ");
    if (!open) {
      if (select && (step || confirm || e.key === "F4")) show(el, el.value);
      else if (!select && step && items.length) show(el, items[step > 0 ? 0 : items.length - 1].value);
      else return;
    } else if (confirm) {
      if (items[active] && !items[active].disabled) pick(items[active].value);
      else if (!select) return;
    } else if (step || (select && ["Home", "End"].includes(e.key))) {
      const dir = step || (e.key === "Home" ? 1 : -1);
      const start = step && active >= 0 ? active : dir > 0 ? -1 : items.length;
      for (let i = start + dir; i >= 0 && i < items.length; i += dir) {
        if (!items[i].disabled) { setMenu({ anchor: el, activeValue: items[i].value }); break; }
      }
    } else if (select && (e.key === "F4" || e.key === "Tab")) {
      close();
      if (e.key === "Tab") return;
    } else if (select && e.key.length === 1 && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const now = Date.now();
      const text = (now - search.current.time < 600 ? search.current.text : "") + e.key.toLowerCase();
      search.current = { time: now, text };
      const match = items.find(item => !item.disabled && item.label.toLowerCase().startsWith(text));
      if (match) setMenu({ anchor: el, activeValue: match.value });
    } else if (!select || !["ArrowLeft", "ArrowRight", "PageUp", "PageDown"].includes(e.key)) return;
    // 拦截原生 select 的导航，避免左右键和翻页键绕过确认直接提交。
    e.preventDefault();
    e.stopPropagation();
  };
  return { anchor, open, show, close, keyDown, aria: {
    "aria-expanded": open, "aria-controls": open ? id : undefined,
    "aria-activedescendant": open && items[active] ? id + active : undefined,
  }, list: open && anchor && <ChoiceList {...{ anchor, items, active, id, pick, close }} /> };
}

export function Select({ onBlur, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  const [items, setItems] = useState<Choice[]>([]);
  const menu = useChoices(props.disabled, items);
  const { anchor } = menu;
  // React 提交 children 后才能从原生控件读到本轮选项和隐式 value。
  useLayoutEffect(() => {
    if (!(anchor instanceof HTMLSelectElement)) return;
    setItems(Array.from(anchor.options, option => ({
      value: option.value, label: option.label, disabled: option.matches(":disabled"),
    })));
  }, [anchor, props.children]);
  return <><select {...props} {...menu.aria} data-ui-select="" onKeyDown={menu.keyDown}
    onMouseDown={e => { if (e.button === 0) { e.preventDefault(); e.currentTarget.focus(); } }}
    onClick={e => {
      e.preventDefault();
      const el = e.currentTarget;
      el.focus();
      if (menu.open) menu.close(); else menu.show(el, el.value);
    }}
    onBlur={e => { menu.close(); onBlur?.(e); }} />{menu.list}</>;
}

type SuggestionProps = InputHTMLAttributes<HTMLInputElement> & {
  value: string; suggestions: string[]; onValueChange: (value: string) => void; styled?: boolean;
};
export function SuggestionInput({ styled, suggestions, value, onValueChange, onBlur, onKeyDown, ...props }: SuggestionProps) {
  const [filter, setFilter] = useState("");
  const matches = suggestions.filter(s => s.toLowerCase().includes(filter.toLowerCase()))
    .map(value => ({ value, label: value }));
  const menu = useChoices(props.disabled, matches, onValueChange);
  const Control = styled ? Input : "input";
  return <><Control {...props} {...menu.aria} role="combobox" aria-autocomplete="list" value={value}
    onClick={e => { setFilter(""); menu.show(e.currentTarget); }}
    onChange={e => {
      const el = e.currentTarget;
      onValueChange(el.value);
      setFilter(el.value);
      menu.show(el);
    }}
    onBlur={e => { menu.close(); onBlur?.(e); }}
    onKeyDown={e => {
      if (isImeComposing(e.nativeEvent)) return;
      menu.keyDown(e);
      if (!e.defaultPrevented) onKeyDown?.(e);
    }} />{menu.list}</>;
}
