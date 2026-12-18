import { Select } from "../ui/select";
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import type { Terminal } from "@xterm/xterm";
import { Icon } from "../ui/icon";
import { toast } from "../ui/toast";
import { useTerminalHistory } from "../../hooks/useTerminalHistory";
import { filterHistory, historyMarkdown, locateHistoryPrompt, type TerminalHistoryTurn } from "../../lib/terminalHistory";
import { saveTextExport, exportedToast } from "../../lib/exportFile";
import { SshCommandBlocksPanel } from "./SshCommandBlocksPanel";
import { TerminalHistoryTurnRow } from "./TerminalHistoryTurns";
import "../../terminal-history.css";

interface Props {
  termRef: MutableRefObject<Terminal | null>;
  connectionId: string; cwd: string | null; name: string; closed: boolean; onClose: () => void;
}

/** 覆盖层不参与 fit 的尺寸计算，打开记录不能改变远端 PTY 的 rows/cols。 */
export function SshSessionHistoryPanel({ termRef, connectionId, cwd, name, closed, onClose }: Props) {
  const [tab, setTab] = useState("dialogue");
  const tabs = <div className="sh-mode" aria-label="记录类型">
    <button aria-pressed={tab === "dialogue"} onClick={() => setTab("dialogue")}>对话记录</button>
    <button aria-pressed={tab === "commands"} onClick={() => setTab("commands")}>命令历史</button>
  </div>;
  return <section className="sh-panel" data-terminal-history tabIndex={-1} aria-label="会话记录"
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.key === "Escape" || (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "h") {
        e.preventDefault(); e.stopPropagation();
        if (!e.repeat) { onClose(); termRef.current?.focus(); }
      }
    }}>
    <header className="sh-head"><Icon name="history" size={17} /><h2>会话记录</h2>
      <button className="sh-icon" title="关闭会话记录（Esc）" aria-label="关闭会话记录" onClick={() => { onClose(); termRef.current?.focus(); }}><Icon name="close" size={15} /></button>
    </header>
    {tab === "commands" ? <>{tabs}<SshCommandBlocksPanel embedded termRef={termRef} name={name} closed={closed} onClose={onClose} /></>
      : <DialogueHistory key={connectionId} tabs={tabs} connectionId={connectionId} cwd={cwd} name={name} termRef={termRef} />}
  </section>;
}

function DialogueHistory({ connectionId, cwd, name, termRef, tabs }: Omit<Props, "closed" | "onClose"> & { tabs: ReactNode }) {
  const history = useTerminalHistory(connectionId, cwd);
  const [view, setView] = useState({ query: "", mine: false, newest: false, limit: 100 });
  const [selectedId, setSelectedId] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => { root.current?.focus(); }, []);
  const turns = history.document?.turns ?? [];
  const filtered = filterHistory(turns, view.query, view.mine, view.newest);
  // 尾窗可包含数千轮，先挂载一批；搜索和导出仍覆盖全部已载入记录。
  const shown = filtered.slice(0, view.limit);
  const selected = shown.find(t => t.id === selectedId) ?? shown[0];
  const index = selected ? shown.indexOf(selected) : -1;
  const copy = (text: string) => {
    void navigator.clipboard.writeText(text).then(() => toast("已复制", "success"), () => toast("复制失败，请重试", "error"));
  };
  const locate = (turn: TerminalHistoryTurn) => {
    const result = termRef.current ? locateHistoryPrompt(termRef.current, turn.prompt) : "missing";
    toast(result === "found" ? "已定位到终端中的文字" : result === "ambiguous" ? "终端中有多处相同文字，无法唯一定位" : "终端缓冲区中未找到完整文字，可能已被重绘或清除", result === "found" ? "success" : "info");
  };
  const navigate = (next: number) => {
    const turn = shown[next];
    if (!turn) return;
    setSelectedId(turn.id);
    const el = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-turn]") ?? []).find(el => el.dataset.turn === turn.id);
    el?.scrollIntoView({ block: "nearest" });
  };
  const exportAll = async () => {
    try {
      const path = await saveTextExport({ title: "导出对话记录", defaultName: name.replace(/[<>:"/\\|?*]/g, "_") + "-对话记录.md", ext: "md", filterName: "Markdown", content: historyMarkdown(turns, name + " · 对话记录") });
      if (path) exportedToast(toast, "对话记录已导出到", path);
    } catch (e) { toast("导出失败：" + e, "error"); }
  };
  return <div ref={root} className="sh-dialogue" tabIndex={-1} onKeyDown={e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") { e.preventDefault(); e.stopPropagation(); search.current?.focus(); }
  }}>
    <details className="sh-source" open={!history.selected || undefined}>
      <summary><Icon name="folder" size={16} /><span><strong>{name}</strong><small>{history.selected ? history.selected.cwd || "未记录工作目录" : cwd || "选择对话来源"}</small></span><Icon name="chevronDown" size={13} /></summary>
      <div className="sh-source-detail">
        <label>Claude Code 转录来源
          <Select aria-label="对话来源" value={history.selected?.sessionId ?? ""} onChange={e => history.choose(e.target.value)}>
            <option value="" disabled>请选择会话（{history.list?.rows.length ?? 0} 个）</option>
            {history.list?.rows.map(row => <option key={row.sessionId} value={row.sessionId}>{row.cwd === cwd ? "当前目录 · " : ""}{row.title || row.sessionId} · {new Date(row.fileMtimeMs).toLocaleString()}</option>)}
          </Select>
        </label>
        {history.selected && <p>{history.selected.path}<br />按目录匹配来源，请核对会话。记录为只读，不会恢复或接管会话。</p>}
      </div>
    </details>
    {tabs}
    <div className="sh-tools">
      <label className="sh-search"><Icon name="search" size={13} /><input ref={search} aria-label="搜索对话记录" placeholder="搜索我的发言或回复…" value={view.query} onChange={e => setView({ ...view, query: e.target.value })} /><kbd>Ctrl F</kbd></label>
      <div className="sh-filters"><div><button aria-pressed={!view.mine} onClick={() => setView({ ...view, mine: false })}>全部</button><button aria-pressed={view.mine} onClick={() => setView({ ...view, mine: true })}>只看我</button></div>
        <button className="sh-sort" onClick={() => setView({ ...view, newest: !view.newest })}><Icon name={view.newest ? "arrowUp" : "arrowDown"} size={11} />{view.newest ? "从新到旧" : "从旧到新"}</button>
        <button className="sh-icon" title="刷新对话来源与记录" aria-label="刷新对话记录" disabled={history.loading} onClick={history.refresh}><Icon name="refresh" size={12} /></button>
      </div>
    </div>
    <div className="sh-record-list" aria-busy={history.loading}>
      {history.error ? <HistoryState title="读取记录失败" detail={history.error} retry={history.refresh} />
        : history.loading ? <HistoryState title="正在读取会话记录…" detail="首次读取需要扫描远端 Claude Code 转录目录。" />
        : !history.selected ? <HistoryState title={history.list?.rows.length ? "请选择一个对话来源" : "没有可读取的对话记录"} detail={history.list?.rows.length ? "当前目录未唯一对应一个会话，请在上方选择来源。" : history.list?.dirFound === false ? "读取的是终端登录账号下的 ~/.claude/projects，该目录不存在。Claude Code 可能以另一个账号运行，转录文件在那个账号下，需要管理员授权读取。" : "对话记录读取 Claude Code 的本机或远端转录文件。普通 Shell 命令请切换到命令历史。"} />
        : !shown.length ? <HistoryState title={turns.length ? "没有匹配的记录" : "这份转录暂无对话"} detail={turns.length ? "试试其他关键词，或切换到全部内容。" : "完成一轮对话后，点击刷新重新读取。"} />
        : shown.map(turn => <TerminalHistoryTurnRow key={(history.document?.sessionId ?? "") + ":" + turn.id} turn={turn} round={turns.indexOf(turn) + 1} selected={selected === turn} query={view.query} mine={view.mine} onSelect={() => setSelectedId(turn.id)} onCopy={copy} onLocate={() => locate(turn)} />)}
      {filtered.length > shown.length && <button className="sh-load-more" onClick={() => setView({ ...view, limit: view.limit + 100 })}>已显示 {shown.length} / {filtered.length} 轮 · 加载更多</button>}
    </div>
    <footer className="sh-bottom">
      {history.document?.truncated && <p className="sh-notice">文件较大，仅载入末尾记录；导出也仅包含已载入部分。</p>}
      {!!history.list?.failed && <p className="sh-notice">部分来源未能读取，刷新可重试。</p>}
      <div className="sh-navigation"><span>{shown.length ? (index + 1) + " / " + shown.length + " 轮" : "0 轮"}</span><button className="sh-icon" aria-label="上一轮" disabled={index <= 0} onClick={() => navigate(index - 1)}><Icon name="chevronLeft" size={13} /></button><button className="sh-icon" aria-label="下一轮" disabled={index < 0 || index >= shown.length - 1} onClick={() => navigate(index + 1)}><Icon name="chevronRight" size={13} /></button><button className="sh-locate" disabled={!selected?.prompt} onClick={() => selected && locate(selected)}><Icon name="search" size={11} />定位选中</button></div>
      <div className="sh-export"><button disabled={!selected} onClick={() => selected && copy(historyMarkdown([selected]))}><Icon name="copy" size={12} />复制整轮</button><button disabled={!turns.length} onClick={() => void exportAll()}><Icon name="download" size={12} />导出 Markdown</button></div>
    </footer>
  </div>;
}

function HistoryState({ title, detail, retry }: { title: string; detail: string; retry?: () => void }) {
  return <div className="sh-empty" role="status"><Icon name="history" size={23} /><strong>{title}</strong><p>{detail}</p>{retry && <button onClick={retry}>重新读取</button>}</div>;
}
