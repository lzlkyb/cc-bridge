import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { Menu, MenuItem } from "../ui/Menu";
import { Modal } from "../ui/Modal";
import { toast } from "../ui/toast";
import type { SshConnection } from "../../lib/types";
import "./terminal-connection-groups.css";

export type SshGroupChange =
  | { kind: "create"; name: string }
  | { kind: "delete"; name: string }
  | { kind: "rename"; name: string; target: string }
  | { kind: "move"; id: string; target: string };

type Edit = { kind: "create" } | { kind: "rename"; name: string } | { kind: "delete"; name: string } | { kind: "move"; connection: SshConnection };
const ungrouped = "未分组";

export function useTerminalConnectionGroups(
  names: string[] | undefined,
  onChange: ((change: SshGroupChange) => Promise<void>) | undefined,
  clearSearch: () => void,
) {
  const [expanded, setExpanded] = useState(new Map<string, boolean>());
  const [edit, setEdit] = useState<Edit | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [moved, setMoved] = useState<{ id: string }>();
  const busy = useRef(false);
  const id = useId();

  useEffect(() => {
    if (!moved) return;
    const row = document.querySelector<HTMLElement>(`[data-ssh-group-row="${CSS.escape(moved.id)}"]`);
    row?.scrollIntoView({ block: "nearest" });
    row?.animate([{ backgroundColor: "hsl(var(--primary) / .18)" }, { backgroundColor: "transparent" }],
      { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 950 });
  }, [moved]);

  const open = (next: Edit, input = "") => { setEdit(next); setValue(input); setError(""); };
  const close = () => { if (!busy.current) setEdit(null); };
  const tools = onChange && <button className="terminal-group-new" type="button" title="新建分组" aria-label="新建分组"
    onClick={() => open({ kind: "create" })}><Icon name="folder" size={15}/><Icon name="plus" size={9}/></button>;

  function render(connections: SshConnection[], shown: SshConnection[], query: string, onNew: (group?: string) => void, rows: (items: SshConnection[]) => ReactNode) {
    if (!names) return rows(shown);
    const all = new Map<string, number>();
    const visible = new Map<string, SshConnection[]>();
    for (const connection of connections) {
      const group = connection.group ?? "";
      all.set(group, (all.get(group) ?? 0) + 1);
    }
    for (const connection of shown) {
      const group = connection.group ?? "";
      const items = visible.get(group) ?? [];
      items.push(connection);
      visible.set(group, items);
    }
    const groups = new Set(["", ...names, ...all.keys()]);
    return [...groups].map((name, index) => {
      const total = all.get(name) ?? 0;
      const items = visible.get(name) ?? [];
      if (query && !items.length) return null;
      if (!name && !connections.length && groups.size === 1) return null;
      const show = Boolean(query) || (expanded.get(name) ?? (!name || total <= 10));
      const bodyId = id + "-group-" + index;
      return <section className="terminal-group" key={name} aria-label={name || ungrouped}>
        <div className="terminal-group-heading">
          <button type="button" className="terminal-group-toggle" aria-expanded={show} aria-controls={bodyId}
            onClick={() => query ? clearSearch() : setExpanded(previous => new Map(previous).set(name, !show))}>
            <Icon name="chevronRight" size={14} className="terminal-group-chevron"/>
            <Icon name="folder" size={15} className={name ? undefined : "terminal-group-unfiled"}/>
            <span>{name || ungrouped}</span><small>{query ? items.length + "/" : ""}{total}</small>
          </button>
          {onChange && <div className="terminal-group-actions">
            <button className="terminal-group-action" type="button" aria-label={`在${name || ungrouped}新建连接`} title="在此新建连接" onClick={() => onNew(name)}>
              <Icon name="plus" size={15}/>
            </button>
            {!!name && <Menu portal trigger={(isOpen, toggle) => <button type="button" className="terminal-group-action" aria-label={name + "的分组操作"}
              aria-haspopup="menu" aria-expanded={isOpen} onClick={toggle}><Icon name="more" size={16}/></button>}>
              {dismiss => <>
                <MenuItem label="重命名" icon="settings" onClick={() => { dismiss(); open({ kind: "rename", name }, name); }}/>
                <MenuItem label="删除分组" icon="trash" onClick={() => { dismiss(); open({ kind: "delete", name }); }}/>
              </>}
            </Menu>}
          </div>}
        </div>
        <div className="terminal-group-body" id={bodyId} data-expanded={show} aria-hidden={!show}
          ref={element => { if (element) element.inert = !show; }}>
          <div><div className="terminal-group-stack">{items.length ? rows(items) : <p>暂无连接</p>}</div></div>
        </div>
      </section>;
    });
  }

  async function save() {
    if (!edit || !onChange || busy.current) return;
    const input = value.trim();
    const change: SshGroupChange = edit.kind === "create" ? { kind: "create", name: input }
      : edit.kind === "rename" ? { kind: "rename", name: edit.name, target: input }
      : edit.kind === "delete" ? edit
      : { kind: "move", id: edit.connection.id, target: value };
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      await onChange(change);
      if (change.kind === "move") {
        clearSearch();
        setExpanded(previous => new Map(previous).set(change.target, true));
        setMoved({ id: change.id });
        toast(`已移到 ${change.target || ungrouped}`, "success");
      } else if (change.kind === "delete") {
        setExpanded(previous => { const next = new Map(previous); next.delete(change.name); return next.set("", true); });
        toast("已删除分组，连接已移到未分组", "success");
      } else if (change.kind === "rename") {
        setExpanded(previous => {
          if (change.name === change.target || !previous.has(change.name)) return previous;
          const next = new Map(previous).set(change.target, previous.get(change.name)!);
          next.delete(change.name);
          return next;
        });
      } else {
        clearSearch();
        setExpanded(previous => new Map(previous).set(change.name, true));
      }
      setEdit(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const title = edit ? { create: "新建分组", rename: "重命名分组", delete: "删除分组", move: "移动到分组" }[edit.kind] : undefined;
  const dialog = edit && <Modal open ariaLabel={title} onClose={close} dismissible={!saving} zIndex={50}
    className="modal-surface mx-4 w-full max-w-md rounded-xl p-5">
    <h2 className="mb-4 text-base font-semibold">{title}</h2>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      {edit.kind === "delete" ? <p>「{edit.name}」里的连接会移到「{ungrouped}」。</p>
        : <label className="terminal-group-field">{edit.kind === "move" ? "目标分组" : "分组名称"}
          {edit.kind === "move"
            ? <select value={value} disabled={saving} onChange={event => setValue(event.target.value)}>
              <option value="">{ungrouped}</option>{names?.map(name => <option key={name}>{name}</option>)}
            </select>
            : <Input value={value} disabled={saving} onChange={event => setValue(event.target.value)}/>}
        </label>}
      {error && <p role="alert" className="mt-2 text-sm text-destructive-ink">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={saving} onClick={close}>取消</Button>
        <Button type="submit" variant={edit.kind === "delete" ? "destructive" : "default"}
          disabled={saving || (edit.kind === "move" && value === (edit.connection.group ?? ""))}>
          {saving ? "保存中…" : edit.kind === "delete" ? "确认删除" : edit.kind === "move" ? "移动" : "保存"}
        </Button>
      </div>
    </form>
  </Modal>;
  return { tools, dialog, render, move: onChange && names?.length ? (connection: SshConnection) => open({ kind: "move", connection }, connection.group) : undefined };
}
