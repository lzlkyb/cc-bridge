import { useEffect, useState } from "react";
import { canProceed, rescanSummary, restartBlockers, restartWarnings, type RestartSafety, type UpdatePresentation } from "../../lib/updatePresentation";
import { installHint } from "../../lib/platform";
import { formatBytes, formatBytesPerSec } from "../../lib/utils";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { ManualUpdateButton } from "./ManualUpdateButton";

/** 回执显示时长：够看清一句结论，又不至于一直占着 footer。 */
const RESCAN_RECEIPT_MS = 6000;

/**
 * 「重启」段落的一句话说明。
 *
 * 三档而不是两档：blocked（重启会中断工作）/ warn（只是会断开终端）/
 * 直接可以重启。中间的 warn 是这次 macOS 反馈的修复点 —— 以前「开着终端」
 * 被算成 blocked，文案说「完成后即可重启」，但实际上那头根本没有「完成」这一刻。
 */
function readyHint(safety: RestartSafety, blockedByClick?: string | null): string {
  if (safety.state === "checking") return "正在检查运行中的任务…";
  if (safety.state === "unknown") return "暂时无法确认任务状态，点「重新检查任务」确认后再重启。";
  const blockers = restartBlockers(safety.activity) || blockedByClick || "";
  if (blockers) return `${blockers}仍在运行，重启会中断它们。`;
  const warnings = restartWarnings(safety.activity);
  return warnings ? `可以重启。重启会断开 ${warnings}。` : "可以重启应用。";
}

export function UpdateProcess({ process, force = false, platform }: { process: UpdatePresentation; force?: boolean; platform?: string }) {
  if (process.status === "available" && !process.downloadPaused) return null;
  const { status, safety } = process;
  const activity = safety.state === "known" ? safety.activity : null;
  const blockers = activity ? restartBlockers(activity) : "";
  const warnings = activity ? restartWarnings(activity) : "";
  const pct = Math.min(100, Math.max(0, process.progress));
  return <section className="update-process" data-status={status} aria-label="更新状态">
    <div role="status" aria-live="polite" aria-atomic="true">
      {status === "checking" && <h3>正在重新检查更新…</h3>}
      {status === "available" && process.downloadPaused && <p>已取消下载。再次下载时会尝试接着下载。</p>}
      {status === "downloading" && <>
        <div className="update-process-heading"><h3>正在下载更新</h3><strong>{process.indeterminate ? "下载中" : pct + "%"}</strong></div>
        <p>{force ? "安装包就绪后，可立即更新。" : "关闭弹框后，下载仍会继续。"}</p>
      </>}
      {(status === "downloading" || status === "verifying") && process.error && <p role="alert" className="update-restart-error">{process.error}</p>}
      {status === "verifying" && <h3><Icon name="spinner" size={16} className="animate-spin" />正在验证安装包签名</h3>}
      {status === "installing" && <><h3><Icon name="spinner" size={16} className="animate-spin" />正在应用更新</h3><p>正在使用已下载的安装包。</p></>}
      {status === "staged" && <>
        <div className="update-process-heading"><h3><Icon name="shield" size={16} aria-hidden="true" />已下载并验证签名</h3>{process.totalBytes ? <span>{formatBytes(process.totalBytes)}</span> : null}</div>
        {blockers && <p>{blockers}仍在运行。安装会中断它们，请先保存工作。</p>}
        {!blockers && warnings && <p>{installHint(platform, warnings)}</p>}
        {safety.state === "unknown" && <p>暂时无法确认任务状态。确认没有正在运行的任务后可以继续安装。</p>}
        {process.error && <p role="alert" className="update-restart-error">{process.error}</p>}
      </>}
      {status === "ready" && <>
        <h3><Icon name="check" size={18} aria-hidden="true" />更新已安装，重启后生效</h3>
        <p>{readyHint(safety, process.restartBlocked)}</p>
      </>}
      {status === "error" && <><h3><Icon name="alertTriangle" size={18} aria-hidden="true" />更新暂未完成</h3><p>{process.error || "请稍后重试。"}</p></>}
    </div>
    {status === "downloading" && <>
      <div className="update-progress-track" role="progressbar" aria-label="更新下载进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={process.indeterminate ? undefined : pct} aria-valuetext={process.indeterminate ? "总大小未知" : undefined}>
        <span className={process.indeterminate ? "update-progress-unknown" : ""} style={process.indeterminate ? undefined : { transform: "scaleX(" + pct / 100 + ")" }} />
      </div>
      <div className="update-download-metrics"><span>{formatBytes(process.downloadedBytes)}{process.totalBytes ? " / " + formatBytes(process.totalBytes) : " · 总大小未知"}</span><span>{process.bytesPerSec > 0 ? formatBytesPerSec(process.bytesPerSec) : "正在连接…"}</span></div>
    </>}
    {status === "ready" && process.error && <p role="alert" className="update-restart-error">重启没有生效。可以再试一次；仍然不行就点「退出软件」重新打开，那时已经是新版本。</p>}
  </section>;
}

export interface UpdateActionProps {
  onClose: () => void;
  onDownload: () => void;
  onDismiss: () => void;
  /** `force=true` = 用户在「仍有任务在运行」的提示下确认过。 */
  onInstall?: (force?: boolean) => void;
  /** `force` = 用户已在「仍有任务在运行」的提示下确认过。 */
  onRestart?: (force?: boolean) => void;
  onRetry?: () => void;
  /** 返回「查到的结论」比返回 void 有用：回执要立刻说清现在是什么状态。 */
  onRefreshSafety?: () => void | Promise<unknown>;
  onQuit?: () => void;
  onRefreshPolicy?: () => void;
  checkingPolicy?: boolean;
  onFinishWork?: () => void;
  onCancelDownload?: () => void;
  cancelling?: boolean;
  portable?: boolean;
  version?: string;
  /** 平台值（`get_status` 的 `platform`）。安装提示文案按平台分叉，见 `installHint`。 */
  platform?: string;
}

export function UpdateActions({ process, onClose, onDownload, onDismiss, onInstall, onRestart, onRetry, onRefreshSafety, force = false, onQuit, onRefreshPolicy, checkingPolicy, onFinishWork, onCancelDownload, cancelling, portable, version, platform }: UpdateActionProps & { process: UpdatePresentation; force?: boolean }) {
  const { status, safety } = process;
  // 安装与重启共用一个口径：只拦会丢工作的活动（终端/中转只算提示）。
  const proceed = canProceed(safety);
  const preparing = status === "downloading" || status === "verifying";
  const blockers = safety.state === "known" ? restartBlockers(safety.activity) : "";
  const warnings = safety.state === "known" ? restartWarnings(safety.activity) : "";
  // 两个来源都可能为空：轮询快照（safety）和点击那一刻的后端判定（restartBlocked）。
  const blockedReason = blockers || process.restartBlocked || "";

  // 「重新检查任务」的回执。按钮本身只是「再查一次」，而多数时候结论不变 ⇒ 没有 diff ⇒
  // 界面完全不动，用户看到的就是「点了没反应」。这里给一次明确的回执，6 秒后自动收起。
  // 用本地 state 而不是把时间戳塞进 context：它只影响这一行字，没必要让整棵树重渲染。
  const [rescanning, setRescanning] = useState(false);
  const [rescannedAt, setRescannedAt] = useState<number | null>(null);
  useEffect(() => {
    if (rescannedAt == null) return;
    const timer = window.setTimeout(() => setRescannedAt(null), RESCAN_RECEIPT_MS);
    return () => window.clearTimeout(timer);
  }, [rescannedAt]);
  const rescan = async () => {
    if (!onRefreshSafety || rescanning) return;
    setRescanning(true);
    try {
      await onRefreshSafety();
    } catch {
      // 探测失败也要给回执：`safety` 会落到 unknown，回执会说「读不到任务状态」。
      // 在这里吞掉异常，是为了不让一次 IPC 抖动变成「按钮永久卡在检查中」。
    } finally {
      setRescanning(false);
      setRescannedAt(Date.now());
    }
  };
  const rescanBusy = rescanning || safety.state === "checking";

  return <footer className="update-dialog-footer">
    <p className="update-restart-note"><Icon name="info" size={14} aria-hidden="true" /><span>{portable ? "下载 ZIP 后，退出应用并解压替换程序。" : status === "ready" ? (process.error ? "重启没生效时点「退出软件」，重新打开就是新版本。" : "重启会关闭终端连接，请先保存终端中的工作。") : installHint(platform, warnings)}</span></p>
    {rescannedAt != null && <p className="update-rescan-receipt" role="status"><Icon name="check" size={13} aria-hidden="true" /><span>{rescanSummary(safety)}</span></p>}
    <div className="update-dialog-actions">
      {(status === "available" || status === "staged") && !force && <button type="button" className="interactive update-ignore" onClick={() => { onDismiss(); onClose(); }}>忽略此版本</button>}
      {status !== "installing" && (force || status === "error" || status === "staged" || portable) && <ManualUpdateButton portable={portable} version={version} />}
      {force && status === "error" && <Button variant="ghost" onClick={onRefreshPolicy} disabled={checkingPolicy}>{checkingPolicy ? "检查策略中…" : "重新检查策略"}</Button>}
      {force && onFinishWork && status !== "installing" && <Button variant="outline" onClick={onFinishWork}>保存当前工作</Button>}
      {status !== "installing" && (force
        ? <Button variant="outline" onClick={onQuit}>退出软件</Button>
        : <Button variant="outline" disabled={process.restarting} onClick={onClose}>{preparing ? "在后台继续" : status === "ready" ? "稍后重启" : "稍后提醒"}</Button>)}
      {status === "ready" && !force && process.error && onQuit && <Button variant="outline" onClick={onQuit}>退出软件</Button>}
      {status === "available" && !portable && <Button data-update-primary onClick={onDownload}><Icon name="download" size={15} aria-hidden="true" />{process.downloadPaused ? "继续下载" : "下载更新"}</Button>}
      {preparing && onCancelDownload && <Button data-update-primary variant="outline" disabled={cancelling} onClick={onCancelDownload}>{cancelling ? "正在取消…" : "取消下载"}</Button>}
      {preparing && !onCancelDownload && <Button disabled>{status === "verifying" ? "正在校验" : "正在下载"}</Button>}
      {status === "installing" && <Button disabled>正在安装</Button>}
      {status === "checking" && <Button disabled>检查中…</Button>}
      {status === "error" && !portable && <Button data-update-primary onClick={onRetry}><Icon name="refresh" size={15} aria-hidden="true" />重试更新</Button>}
      {status === "staged" && (
        /* 与 `ready` 同构：检查中先不给可点按钮；有阻断项 / 状态未知给「仍要更新」，
           一次点击就是一次明确同意（`force`）；否则一次「立即更新」。
           这里**不再**提供「重新检查任务」——它的结论恒定，用户点了只看到界面不动。 */
        safety.state === "checking"
          ? <Button disabled>检查任务中…</Button>
          : <Button data-update-primary
              disabled={process.restarting || !onInstall || checkingPolicy}
              title={blockers ? `${blockers}仍在运行，安装会中断它们` : safety.state === "unknown" ? "读不到当前任务状态" : undefined}
              onClick={() => onInstall?.(!proceed)}>
              {checkingPolicy ? "正在确认版本…" : proceed ? "立即更新" : "仍要更新"}
            </Button>
      )}
      {status === "ready" && (
        /* 阻断优先于轮询状态：后端刚刚当场判定「有任务」，就不该因为轮询还没回来
           而退回一个不可点的「检查任务中…」。 */
        blockedReason
          ? <Button data-update-primary
              disabled={process.restarting || !onRestart}
              title={`${blockedReason}仍在运行，重启会中断它们`}
              onClick={() => onRestart?.(true)}>{process.restarting ? "正在重启…" : "仍要重启"}</Button>
          : safety.state === "checking"
            // 轮询还没回来且没被判定阻断：此刻分不清「能重启」还是「有活」，先不给可点的按钮。
            ? <Button disabled>检查任务中…</Button>
            : safety.state === "unknown"
              /* 判不了不等于「有任务」：以前这里直接让按钮消失/失效，用户看到的就是点了没反应。 */
              ? <Button data-update-primary disabled={rescanBusy || !onRefreshSafety} onClick={() => void rescan()}>{rescanBusy ? "检查任务中…" : "重新检查任务"}</Button>
              : <Button data-update-primary disabled={process.restarting || !onRestart} onClick={() => onRestart?.(false)}>{process.restarting ? "正在重启…" : "重启并体验"}</Button>
      )}
    </div>
  </footer>;
}
