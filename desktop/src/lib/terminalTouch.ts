import type { Terminal } from "@xterm/xterm";
import type { FrameLine } from "./terminalFrame";

export interface MouseSnapshot {
  supported: boolean;
  /** 协议本身可用，只是正卡在同步输出块里；等它结束再采样，不能当成不支持。 */
  refreshing: boolean;
  tracking: string;
  encoding: "sgr" | "pixels" | "default" | "unknown";
  revision: number;
  viewport: number;
  buffer: "normal" | "alternate";
}
export interface MouseTarget {
  row: number; column: number; cols: number; rows: number;
  viewport: number; buffer: string; revision: number; rowToken: string;
}
/** Source-cell widths come from xterm, including combined/emoji/CJK characters. */
export type GridCell = [column: number, text: string, width: number];
type Observable = Partial<Pick<Terminal, "parser" | "modes">>;
interface Protocol { encoding: MouseSnapshot["encoding"]; tracking: number; revision: number }
const protocols = new WeakMap<object, Protocol>();
let revision = 0;

/** Install before feeding SSH bytes. Public parser observers always fall through to xterm. */
export function observeTerminalMouse(term: Observable): () => void {
  if (!term.parser) return () => {};
  const state: Protocol = { encoding: "default", tracking: 0, revision: ++revision };
  protocols.set(term, state);
  const set = (encoding: Protocol["encoding"], tracking: number) => {
    if (encoding !== state.encoding || tracking !== state.tracking) {
      state.encoding = encoding; state.tracking = tracking; state.revision = ++revision;
    }
  };
  const mode = (params: (number | number[])[], enabled: boolean) => {
    for (const param of params) {
      if (typeof param !== "number") continue;
      if ([9, 1000, 1002, 1003].includes(param)) set(state.encoding, enabled ? param : 0);
      // xterm 6 ignores removed encodings 1005/1015; resetting either active encoding selects DEFAULT.
      if (param === 1006 || param === 1016) set(enabled ? param === 1006 ? "sgr" : "pixels" : "default", state.tracking);
    }
    return false;
  };
  const handlers = [
    term.parser.registerCsiHandler({ prefix: "?", final: "h" }, p => mode(p, true)),
    term.parser.registerCsiHandler({ prefix: "?", final: "l" }, p => mode(p, false)),
    term.parser.registerEscHandler({ final: "c" }, () => { set("default", 0); return false; }),
    term.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => { set("unknown", 0); return false; }),
  ];
  return () => { handlers.forEach(handler => handler.dispose()); if (protocols.get(term) === state) protocols.delete(term); };
}

export function terminalMouseSnapshot(term: Terminal): MouseSnapshot {
  const state = protocols.get(term), buffer = term.buffer.active;
  const tracking = term.modes.mouseTrackingMode ?? "none";
  const encoding = state?.encoding ?? "unknown";
  const refreshing = !!term.modes.synchronizedOutputMode;
  return { supported: !!state && encoding === "sgr" && ["vt200", "drag", "any"].includes(tracking)
      && buffer.viewportY === buffer.baseY,
    refreshing, tracking, encoding, revision: state?.revision ?? 0, viewport: buffer.viewportY, buffer: buffer.type };
}

export function gridCells(line: FrameLine | undefined, cols: number): GridCell[] {
  const cells: GridCell[] = [];
  if (!line) return cells;
  let painted = 0;
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x); if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) continue;
    const text = cell.getChars() || " ";
    cells.push([x, text, width]);
    if (text !== " " || cell.isBgPalette() || cell.isBgRGB() || cell.isInverse()) painted = cells.length;
  }
  // Unpainted blank cells remain addressable through the row's fixed width.
  return cells.slice(0, painted);
}

/** Stale-target checksum, not authentication. Identities/permissions are checked separately. */
export function mouseRowToken(prints: readonly string[], row: number): string {
  const text = prints.slice(Math.max(0, row - 1), row + 2).join("\u0002");
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b ^ text.charCodeAt(i), 2246822519);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
