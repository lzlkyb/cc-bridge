import { useEffect, useState } from "react";
import { invoke } from "../lib/tauri";
import { matchingHistories, type TerminalHistoryList, type TerminalHistoryDocument } from "../lib/terminalHistory";

/** 仅挂载中的面板读取，手动刷新；失效请求可完成网络读取，但不能覆盖新终端的数据。 */
export function useTerminalHistory(connectionId: string, cwd: string | null) {
  const context = JSON.stringify([connectionId, cwd]);
  const [revision, setRevision] = useState(0);
  const [choice, setChoice] = useState({ context: "", id: "" });
  const [listing, setListing] = useState<{ key: string; data?: TerminalHistoryList; error?: string }>({ key: "" });
  const [reading, setReading] = useState<{ key: string; data?: TerminalHistoryDocument; error?: string }>({ key: "" });
  const listKey = `${context}:${revision}`;
  const list = listing.key === listKey ? listing.data : undefined;
  const matches = matchingHistories(list?.rows ?? [], cwd);
  const chosen = choice.context === context ? list?.rows.find(row => row.sessionId === choice.id) : undefined;
  const selected = chosen ?? (matches.length === 1 ? matches[0] : undefined);
  const historyId = selected?.sessionId;
  const readKey = selected ? `${listKey}:${selected.sessionId}` : "";

  useEffect(() => {
    let live = true;
    void invoke<TerminalHistoryList>("terminal_history_list", { connectionId }).then(
      data => { if (live) setListing({ key: listKey, data }); },
      error => { if (live) setListing({ key: listKey, error: String(error) }); },
    );
    return () => { live = false; };
  }, [connectionId, listKey]);

  useEffect(() => {
    if (!historyId) return;
    let live = true;
    void invoke<TerminalHistoryDocument>("terminal_history_read", { connectionId, historyId }).then(
      data => { if (live) setReading({ key: readKey, data }); },
      error => { if (live) setReading({ key: readKey, error: String(error) }); },
    );
    return () => { live = false; };
  }, [connectionId, historyId, readKey]);

  const document = readKey && reading.key === readKey ? reading.data : undefined;
  const error = listing.key === listKey ? listing.error ?? (reading.key === readKey ? reading.error : undefined) : undefined;
  return { list, selected, document, error, loading: !error && (!list || !!selected && !document),
    choose: (id: string) => setChoice({ context, id }), refresh: () => setRevision(n => n + 1) };
}
