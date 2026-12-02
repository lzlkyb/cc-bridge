import { useId, useMemo, useState, type ReactNode } from "react";
import { AVAILABLE_PRESENTATION, canProceed, type UpdatePresentation } from "../../lib/updatePresentation";
import { countReleaseItems, createUpdateNotesModel, type ReleaseContent, type UpdateNotesInfo } from "../../lib/updateNotes";
import { Icon } from "../ui/icon";
import { UpdateBrand } from "./UpdateBrand";
import { ChangelogBadge } from "./ChangelogBadge";
import { UpdateActions, UpdateProcess } from "./UpdateProcess";
import "./update-dialog.css";

function formattedDate(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function textContent(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, index) =>
    part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : part,
  );
}

function ReleaseDetails({ content, summary = true }: { content: ReleaseContent; summary?: boolean }) {
  const itemContent = (text: string) => {
    const heading = !text.includes("**") && /^([^：]{1,40})：([\s\S]+)$/.exec(text);
    return heading ? <><strong>{heading[1]}：</strong>{heading[2]}</> : textContent(text);
  };
  return <div className="update-release-notes">
    {summary && content.summary.map((text, index) => <p key={`summary-${index}`}>{textContent(text)}</p>)}
    {content.paragraphs.map((text, index) => <p key={`paragraph-${index}`}>{textContent(text)}</p>)}
    {content.groups.length > 0 && <ul className="update-note-list">{content.groups.flatMap(group => group.items.map((text, index) =>
      <li className="update-note-row" key={`${group.label}-${index}`}><ChangelogBadge label={group.label}/><p>{itemContent(text)}</p></li>,
    ))}</ul>}
    {content.highlights.map((text, index) => <p key={`highlight-${index}`}>{textContent(text)}</p>)}
  </div>;
}

function Disclosure({ label, children, secondary = false, defaultOpen = false }: { label: string; children: ReactNode; secondary?: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return <section className={`update-disclosure${secondary ? " update-disclosure-history" : ""}`}>
    <button type="button" className="interactive update-disclosure-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      <span>{label}</span><span className="update-disclosure-action">{open ? "收起" : "展开"}<Icon name="chevronDown" size={12} aria-hidden="true" /></span>
    </button>
    {/* Long histories mount only when requested; no per-row animation or continuous work. */}
    <div id={id} hidden={!open} className="update-disclosure-body">{open ? children : null}</div>
  </section>;
}

export function UpdateDialogContent({ update, process = AVAILABLE_PRESENTATION, requirement, ...actions }: {
  update: UpdateNotesInfo;
  process?: UpdatePresentation;
  requirement?: { minimumVersion: string; reason: string };
} & import("./UpdateProcess").UpdateActionProps) {
  const force = Boolean(requirement);
  const model = useMemo(() => createUpdateNotesModel(update), [update]);
  const { latest, releases, highlights, total, counts } = model;
  const cross = releases.length > 1;
  const date = formattedDate(latest.date);
  const latestCount = countReleaseItems(latest);
  const hasNotes = latest.groups.length || latest.summary.length || latest.paragraphs.length || latest.highlights.length;
  return <>
    {!force && process.status !== "installing" && <button type="button" onClick={actions.onClose} className="interactive update-close" aria-label="关闭更新弹窗"><Icon name="close" size={17} aria-hidden="true" /></button>}
    <UpdateBrand currentVersion={update.currentVersion} version={latest.version} tagline={latest.tagline}/>
    <div className="update-dialog-main">
    <header className="update-dialog-header">
      <h2>{process.status === "installing" ? "正在安装更新" : force ? "需要更新后才能继续使用" : process.status === "staged" ? "更新已就绪" : process.status === "ready" ? "更新已安装" : process.status === "downloading" || process.status === "verifying" ? "正在准备更新" : process.status === "error" ? "更新暂未完成" : "发现新版本"}</h2>
      {process.status === "staged" && <p>{process.safety.state === "checking" ? "安装包已提前下载，正在确认任务状态…" : canProceed(process.safety) ? "安装包已提前下载，点击即可安装。" : "安装包已提前下载，仍有任务在运行。"}</p>}
      {requirement && <p>最低支持版本 v{requirement.minimumVersion.replace(/^v/i, "")}</p>}
      {(date || latestCount > 0) && <p>{[date ? `${date}发布` : "", latestCount > 0 ? `${latestCount}条更新` : ""].filter(Boolean).join(" · ")}</p>}
    </header>
    <div className="update-dialog-scroll" tabIndex={0} role="region" aria-label="更新内容">
      <UpdateProcess process={process} force={force} platform={actions.platform} />
      {requirement && <section className="update-release-summary" aria-label="更新原因"><p>{requirement.reason}</p></section>}
      {latest.summary.length > 0 && <section className="update-release-summary" aria-label="本次更新摘要">{latest.summary.map((text, index) => <p key={index}>{textContent(text)}</p>)}</section>}
      {cross && <section className="update-upgrade" aria-label="升级版本与更新范围">
        <p>从你当前的版本起，汇总已收录的 {releases.length} 个版本更新。</p>
        {total > 0 && <div className="update-stats"><span><strong>{total}</strong>条更新记录</span>{Object.entries(counts).map(([label, count]) => <span key={label}><ChangelogBadge label={label}/><strong>{count}</strong></span>)}</div>}
      </section>}
      {cross && highlights.length > 0 && <section aria-label="升级亮点" className="update-benefits-section">
        <div className="update-benefits-heading"><h3>{cross ? "这次升级，值得期待的变化" : "本次更新亮点"}</h3><span>精选 {Math.min(3, highlights.length)} 项变化</span></div>
        <ul className="update-benefits">{highlights.slice(0, 3).map(({ version, text }) => {
          const plain = text.replace(/\*\*/g, "");
          const split = plain.search(/：|:\s/);
          const title = split < 0 ? plain : plain.slice(0, split);
          const description = split < 0 ? "" : plain.slice(split + 1).trim();
          return <li key={`${version}-${text}`}>
            <div className="update-benefit-title"><Icon name="sparkles" size={16} aria-hidden="true" /><h4>{title}</h4></div>
            {description && <p>{description}</p>}
            <span className="update-source-version">来自 <strong>v{version.replace(/^v/, "")}</strong></span>
          </li>;
        })}</ul>
      </section>}
      {hasNotes ? <Disclosure defaultOpen label={`本次发布${latest.version ? ` · v${latest.version}` : ""}`}>
        <ReleaseDetails content={latest} summary={false}/>
      </Disclosure> : <p className="update-empty">此版本未提供详细说明。</p>}
      {cross && <Disclosure secondary label={`查看跨版本完整记录${total ? ` · ${total} 条` : ""}`}>
        {releases.map(release => <article className="update-history-release" key={release.version}>
          <h3>v{release.version}<time>{formattedDate(release.date)}</time></h3>
          <ReleaseDetails content={release} />
        </article>)}
      </Disclosure>}
    </div>
    <UpdateActions {...actions} version={update.version} process={process} force={force} />
    </div>
  </>;
}
