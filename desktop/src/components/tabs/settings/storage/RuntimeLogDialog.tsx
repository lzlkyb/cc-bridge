import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "../../../../lib/tauri";
import { useToast } from "../../../ui/toast";
import { Button } from "../../../ui/button";
import { Icon } from "../../../ui/icon";
import { SettingsChoice } from "../../../ui/SettingsChoice";
import { StorageDialog } from "./StorageDialogs";
import { copyText } from "../../../../lib/utils";
import {
  RUNTIME_LOG_META,
  capLines,
  formatLogBytes,
  logLabel,
  splitLogLines,
  type RuntimeLogFile,
} from "../../../../lib/runtimeLogs";
import "../../../../storage-maintenance.css";

/** 默认看异常日志：白屏与崩溃都在这份里，比主日志更短更对题。 */
const DEFAULT_FILE = "ui.log";
const LEVEL_OPTIONS = [
  { value: "all", label: "全部" },
  { value: "abnormal", label: "仅异常" },
];

/**
 * 运行日志弹窗：只读查看 `ui.log` / `app.log` / `app.1.log` 的尾部。
 *
 * 打开时拉一次，不轮询；没有任何写入能力。「复制」只复制当前筛选后的可见内容，
 * 避免用户以为复制了全部而实际只拿到一部分。
 */
export function RuntimeLogDialog({ close }: { close: () => void }) {
  const { toast } = useToast();
  const [files, setFiles] = useState<RuntimeLogFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(DEFAULT_FILE);
  const [filter, setFilter] = useState("abnormal");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await invoke<RuntimeLogFile[]>("read_runtime_logs");
      setFiles(list);
      // 默认选中的 ui.log 可能不存在（新安装还没出过界面异常），此时落到第一份存在的。
      setSelected(prev => {
        const planned = list.find(item => item.name === prev) ?? list.find(item => item.name === DEFAULT_FILE);
        if (planned?.exists) return planned.name;
        return list.find(item => item.exists)?.name ?? prev;
      });
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const current = files?.find(item => item.name === selected) ?? null;
  const onlyAbnormal = filter === "abnormal";
  const allLines = useMemo(() => (current ? splitLogLines(current.content, onlyAbnormal) : []), [current, onlyAbnormal]);
  const { lines, omitted } = useMemo(() => capLines(allLines), [allLines]);
  const abnormalCount = useMemo(
    () => (current ? splitLogLines(current.content, true).length : 0),
    [current],
  );

  const copyCurrent = async () => {
    if (!current || lines.length === 0) {
      toast("当前没有可复制的日志", "info");
      return;
    }
    await copyText(lines.map(line => line.text).join("\n"),
      () => toast(`已复制 ${lines.length} 行${omitted ? "（不含更早的 " + omitted + " 行）" : ""}`, "success"),
      e => toast(`复制失败：${String(e)}`, "error"));
  };

  const revealDir = async () => {
    try {
      await invoke<string>("open_logs_dir");
    } catch (e) {
      toast(`打开日志目录失败：${String(e)}`, "error");
    }
  };

  const fileChoices = (files ?? []).map(item => ({
    value: item.name,
    label: (
      <span className="rl-file-choice" data-missing={!item.exists || undefined}>
        {logLabel(item.name)}
      </span>
    ),
  }));

  const footer = <>
    <Button variant="outline" size="sm" onClick={() => void revealDir()}><Icon name="folder" size={14} />在文件夹中显示</Button>
    <Button variant="outline" size="sm" onClick={() => void copyCurrent()} disabled={!current || lines.length === 0}>
      <Icon name="copy" size={14} />复制当前内容
    </Button>
    <Button size="sm" onClick={() => void load()} isLoading={loading} loadingText="刷新中…">
      <Icon name="refresh" size={14} />刷新
    </Button>
  </>;

  return <StorageDialog
    title="运行日志"
    description="出问题时应用在本机留下的运行记录，只读查看。"
    close={close}
    footer={footer}
  >
    <div className="rl-toolbar">
      {files && files.length > 0
        ? <SettingsChoice label="日志文件" value={selected} onChange={setSelected} options={fileChoices} />
        : <span className="sm-meta">正在读取日志…</span>}
      <SettingsChoice label="日志筛选" value={filter} onChange={setFilter} options={LEVEL_OPTIONS} />
    </div>

    {current && <div className="rl-file-meta">
      <div>
        <b>{RUNTIME_LOG_META[current.name]?.label ?? current.name}</b>
        <span>{RUNTIME_LOG_META[current.name]?.hint}</span>
      </div>
      <div className="rl-stats">
        <span>{formatLogBytes(current.bytes)}</span>
        <span>异常 {abnormalCount} 行</span>
        <span>显示 {lines.length} 行</span>
        {current.truncated && <span className="rl-truncated">仅保留文件尾部（新增内容在末尾）</span>}
        {omitted > 0 && <span className="rl-truncated">另省略更早的 {omitted} 行</span>}
      </div>
    </div>}

    {error ? <div className="rl-status" role="alert"><Icon name="alertTriangle" size={16} />读取失败：{error}
      <Button variant="outline" size="sm" onClick={() => void load()}>重试</Button></div>
      : loading && !files ? <div className="rl-status" role="status"><Icon name="spinner" size={16} />正在读取运行日志…</div>
      : current && !current.exists ? <div className="rl-status" role="status"><Icon name="file" size={16} />
        <div><b>这份日志还没有内容</b><p>{current.error ?? "文件不存在"}。应用正常运行一段时间或出现界面异常后再来看。</p></div>
      </div>
      : current && lines.length === 0 ? <div className="rl-status" role="status"><Icon name="check" size={16} />
        <div><b>{onlyAbnormal ? "没有异常记录" : "日志为空"}</b><p>{onlyAbnormal ? "这份日志里没有 BLANK、PANIC、ERROR、WARN 或 HIJACK 级别的行。" : "文件目前是空的。"}</p></div>
      </div>
      : <div className="rl-lines" role="log" aria-label={`${logLabel(selected)} 日志内容`} tabIndex={0}>
        {lines.map((line, index) => <div key={index} className="rl-line" data-level={line.level} data-abnormal={line.abnormal || undefined}>
          <span className="rl-tag">{line.tag}</span>
          <code>{line.text}</code>
        </div>)}
      </div>}
    <p className="rl-note"><Icon name="info" size={13} />日志可能含主机名、本地路径和文件名，发送前请确认。</p>
  </StorageDialog>;
}
