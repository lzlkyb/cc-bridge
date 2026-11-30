import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { toast } from "../ui/toast";

type Position = "before" | "after";
export type SshGroupReorder = { kind: "reorder"; name: string; anchor: string; position: Position };
type DropTarget = { anchor: string; position: Position };
type ActiveDrag = {
  name: string; groups: string[]; handle: HTMLElement; list: HTMLElement; pointerId: number;
  startX: number; startY: number; x: number; y: number; active: boolean; frame: number;
};

function targetAt(drag: ActiveDrag): DropTarget | undefined {
  const section = document.elementFromPoint(drag.x, drag.y)?.closest<HTMLElement>("[data-ssh-sort-group]");
  if (!section || !drag.list.contains(section)) return;
  const anchor = section.dataset.sshSortGroup!;
  if (anchor === drag.name) return;
  const bounds = section.getBoundingClientRect();
  const position = drag.y < bounds.top + bounds.height / 2 ? "before" : "after";
  if (drag.groups.indexOf(drag.name) === drag.groups.indexOf(anchor) + (position === "before" ? -1 : 1)) return;
  return { anchor, position };
}

function endDrag(drag: ActiveDrag | null) {
  if (!drag) return;
  cancelAnimationFrame(drag.frame);
  if (drag.handle.hasPointerCapture(drag.pointerId)) drag.handle.releasePointerCapture(drag.pointerId);
}

export function useSshGroupOrder(enabled: boolean, onChange?: (change: SshGroupReorder) => Promise<void>) {
  const [drag, setDrag] = useState<{ name: string; target?: DropTarget } | null>(null);
  const [saving, setSaving] = useState(false);
  const tracking = useRef<ActiveDrag | null>(null);
  const busy = useRef(false);

  const cancel = useCallback(() => {
    const current = tracking.current;
    tracking.current = null;
    endDrag(current);
    setDrag(null);
  }, []);

  const dragging = drag !== null;
  useEffect(() => {
    if (!enabled) {
      if (tracking.current) cancel();
      return;
    }
    if (!dragging) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !tracking.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
    };
  }, [cancel, dragging, enabled]);

  useEffect(() => () => {
    const current = tracking.current;
    tracking.current = null;
    endDrag(current);
  }, []);

  async function reorder(name: string, anchor: string, position: Position) {
    if (!onChange || busy.current || !anchor || name === anchor) return;
    busy.current = true;
    setSaving(true);
    try {
      // Keep the current order until the saved config has been read back.
      await onChange({ kind: "reorder", name, anchor, position });
      toast(`已移动分组「${name}」`, "success");
    } catch (reason) {
      toast(`保存分组顺序失败：${reason}`, "error");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  function start(event: PointerEvent<HTMLElement>, name: string, groups: string[]) {
    if (!enabled || event.button !== 0 || !event.isPrimary || busy.current || tracking.current) return;
    const handle = event.currentTarget;
    const list = handle.closest<HTMLElement>("[data-ssh-sort-list]");
    if (!list) return;
    event.preventDefault();
    tracking.current = { name, groups, handle, list, pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false, frame: 0 };
    handle.setPointerCapture(event.pointerId);
  }

  function update(current: ActiveDrag) {
    if (!current.handle.isConnected) { cancel(); return; }
    const target = targetAt(current);
    setDrag(previous => previous?.name === current.name && previous.target?.anchor === target?.anchor &&
      previous.target?.position === target?.position ? previous : { name: current.name, target });
    const bounds = current.list.getBoundingClientRect();
    if (current.x < bounds.left || current.x > bounds.right || current.y < bounds.top || current.y > bounds.bottom) return;
    const delta = current.y < bounds.top + 28 ? -12 : current.y > bounds.bottom - 28 ? 12 : 0;
    if (!delta) return;
    const scrollTop = current.list.scrollTop;
    current.list.scrollTop += delta;
    if (scrollTop !== current.list.scrollTop) current.frame = requestAnimationFrame(() => update(current));
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = tracking.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    if (!current.active && Math.hypot(current.x - current.startX, current.y - current.startY) < 4) return;
    current.active = true;
    cancelAnimationFrame(current.frame);
    update(current);
  }

  function drop(event: PointerEvent<HTMLElement>) {
    const current = tracking.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    const target = current.active ? targetAt(current) : undefined;
    cancel();
    if (target) void reorder(current.name, target.anchor, target.position);
  }

  return { drag, saving, reorder, start, move, drop, cancel };
}
