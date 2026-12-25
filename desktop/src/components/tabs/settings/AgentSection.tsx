import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { isImeComposing } from "../../../lib/utils";
import { Icon, type IconName } from "../../ui/icon";
import { InfoPopover } from "../../ui/InfoPopover";
import { Menu } from "../../ui/Menu";
import { SavedHint } from "../../ui/SavedHint";
import { useToast } from "../../ui/toast";
import type { useSettingSave } from "./useSettingSave";
import "./agent-access.css";

/** 一类 AI 操作权限（浏览器 / 电脑上的应用）：左边图标和说明，右边开关；关闭时收起下面的设置。 */
export function AgentSection({ id, icon, title, sub, info, on, control, saved, error, children }: {
  id: string;
  icon: IconName;
  title: string;
  sub: string;
  info: ReactNode;
  on: boolean;
  control: ReactNode;
  saved: boolean;
  error?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} tabIndex={-1} aria-label={title} className="agent-sec">
      <div className="agent-head">
        <span className={`agent-ico ${on ? "" : "off"}`}><Icon name={icon} size={19} /></span>
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <span className="text-sm font-semibold">{title}</span>
            <InfoPopover label={title}>{info}</InfoPopover>
            {saved && <SavedHint>已保存</SavedHint>}
          </div>
          <p className="text-xs text-muted-foreground">{sub}</p>
        </div>
        <div className="agent-control">{control}</div>
      </div>
      {error && <p role="alert" className="agent-error text-xs text-destructive-ink">{error}</p>}
      {on && <div className="agent-body">{children}</div>}
    </section>
  );
}

const split = (text: string) => text.split(/[\s,，;；]+/).filter(Boolean);

/** 一份名单（网站或应用）：标签加输入框，增删立即保存，与安全页「排除规则」同一种交互。格式由后端校验和整理。 */
export function NameList({ id, label, info, placeholder, empty, value = [], candidates, setting, toPatch }: {
  id: string;
  label: string;
  info: string;
  placeholder: string;
  /** 名单为空时的说明 */
  empty: string;
  value?: string[];
  /** 可以直接选的项（正在运行的应用）；不传就不显示选择按钮 */
  candidates?: string[];
  setting: ReturnType<typeof useSettingSave>;
  toPatch: (list: string[]) => Record<string, unknown>;
}) {
  const { savedKey, save, isPending, errorFor } = setting;
  const { toast } = useToast();
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // 刚保存完、value 还没刷新时又改了一次，要在刚保存的名单上改，否则会丢掉前一项；
  // 「已保存」消失后再以 value 为准（后端会整理写法、去重）
  const latest = useRef(value);
  useEffect(() => { if (savedKey !== id) latest.current = value; }, [value, savedKey, id]);
  const error = errorFor(id);

  const commit = async (list: string[]) => {
    const ok = await save(toPatch(list), id);
    if (ok) latest.current = list;
    return ok;
  };
  const add = async (text: string) => {
    const items = split(text);
    if (!items.length) return;
    setDraft(items.join(" "));
    if (await commit([...latest.current, ...items])) setDraft("");
  };
  const remove = async (item: string) => {
    if (await commit(latest.current.filter(v => v !== item))) {
      toast(`已移除 ${item}`, "success", { label: "撤销", onClick: () => void commit([...latest.current, item]) });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // 输入法组词时的回车是上屏，不是提交
    if (isImeComposing(e.nativeEvent) || !["Enter", ",", "，"].includes(e.key)) return;
    e.preventDefault();
    void add(draft);
  };
  // 单行输入框会把换行删掉，多项会粘成一项，所以自己拆
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (split(text).length < 2) return;
    e.preventDefault();
    void add(text);
  };

  return (
    <div id={id} tabIndex={-1} role="group" aria-label={label} className="agent-names">
      <div className="mb-2 flex items-center gap-1">
        <span className="text-[13px] font-medium">{label}</span>
        <InfoPopover label={label}>{info}</InfoPopover>
        {value.length > 0 && <span className="text-[11px] text-muted-foreground">{value.length} 个</span>}
        {savedKey === id && <SavedHint>已保存</SavedHint>}
        {candidates && (
          <div className="ml-auto">
            <Menu
              portal
              width="w-60"
              trigger={(open, toggle) => (
                <button type="button" className="agent-pick" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
                  <Icon name="plus" size={13} />从运行中的选
                </button>
              )}
            >
              {close => candidates.length
                ? candidates.map(c => (
                  <button key={c} type="button" role="menuitem" className="w-full truncate rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent" onClick={() => { close(); void add(c); }}>{c}</button>
                ))
                : <p className="px-2 py-1.5 text-xs text-muted-foreground">没有可添加的应用</p>}
            </Menu>
          </div>
        )}
      </div>
      <div className={`agent-tags ${error ? "bad" : ""}`} aria-busy={isPending(id) || undefined} onClick={e => { if (e.target === e.currentTarget) input.current?.focus(); }}>
        {value.map(v => (
          <span key={v} className="agent-tag">
            <span className="truncate" title={v}>{v}</span>
            <button type="button" aria-label={`移除 ${v}`} onClick={() => void remove(v)}><Icon name="close" size={12} /></button>
          </span>
        ))}
        <input ref={input} aria-label={`添加${label}`} placeholder={placeholder} value={draft}
          onChange={e => setDraft(e.target.value)} onKeyDown={onKeyDown} onPaste={onPaste} />
      </div>
      {error
        ? <p role="alert" className="mt-1.5 text-xs text-destructive-ink">{error}</p>
        : (draft || !value.length) && <p className="mt-1.5 text-xs text-muted-foreground">{draft ? "按回车添加" : empty}</p>}
    </div>
  );
}
