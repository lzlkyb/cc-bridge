import { useState, useEffect, useRef, useCallback, type CSSProperties } from "react";
import { Card } from "../ui/card";
import { Collapse } from "../ui/Collapse";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { useToast } from "../ui/toast";
import { StarPromptRow, StarPromptChip, readStarPromptDismissed, dismissStarPrompt } from "./StarPromptRow";
import { useUpdate, type UpdateStatus } from "../../contexts/UpdateContext";
import { UpdateStatusPill } from "../update/UpdateStatusPill";
import type { StaticStatus } from "../../lib/types";
import { formatVersion } from "../../lib/utils";
import { APP_INFO } from "../../lib/about";
import { scrollToAnchor } from "../../lib/scrollMotion";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChangelogView } from "./ChangelogView";
import { ReleaseNotes } from "../update/UpdateNotesDialog";
import { SponsorCard } from "./SponsorCard";
import { AboutInfoModal } from "./AboutInfoModal";
import { AboutBrandCover } from "./AboutBrandCover";

/** 技术栈数据 */
const TECH_STACK = [
  { icon: "⚙️", name: "Tauri 2", desc: "桌面框架", bg: "rgba(255,193,49,0.12)", color: "#FFC131" },
  { icon: "⚛️", name: "React", desc: "UI 框架", bg: "rgba(97,218,251,0.12)", color: "#61DAFB" },
  { icon: "TS", name: "TypeScript", desc: "类型安全", bg: "rgba(49,120,198,0.12)", color: "#3178C6" },
  { icon: "🦀", name: "Rust", desc: "后端核心", bg: "rgba(222,165,132,0.12)", color: "#DEA584" },
  { icon: "🔌", name: "MCP", desc: "模型上下文", bg: "rgba(99,102,241,0.12)", color: "#6366F1" },
  { icon: "⚡", name: "Vite", desc: "构建工具", bg: "rgba(100,108,255,0.12)", color: "#646CFF" },
];

/* 弹框统计数据、以及「极轻量」「安全沙箱」两条卖点，都收在
   lib/platform.ts 的 aboutCopy()——安装包体积、内存口径、进程隔离机制
   这三项在 Windows 与 macOS 上全都不一样。 */

// E-P2-7: 内联 style 提为模块级常量（约 15 处）。底色/投影走变量回退：glass 在 appearance.css 换成染色玻璃材质（内联优先级更高，只有变量能穿透；classic 读不到 ⇒ 逐像素不变）。
const STYLE_VERSION_BADGE: CSSProperties = { background: "var(--version-chip-bg, var(--version-gradient))", boxShadow: "var(--version-chip-shadow, 0 2px 6px var(--version-shadow))" };
const STYLE_ICON_INDIGO: CSSProperties = { background: "rgba(99,102,241,0.12)", color: "var(--color-primary)" };
const STYLE_ICON_GREEN: CSSProperties = { background: "rgba(22,163,74,0.12)", color: "#16A34A" };
const STYLE_ICON_ACCENT: CSSProperties = { background: "var(--color-accent)", color: "var(--color-primary)" };
const STYLE_INFO_KEY: CSSProperties = { minWidth: 52 };

export function AboutGroup({ status, unreadCount, onMarkSeen, changelogOpenToken }: {
  status?: StaticStatus;
  unreadCount?: number;
  /** 看完更新历史后标记已读（红点消失）。 */
  onMarkSeen?: () => void;
  /** 自增信号：变化时自动展开本卡片并滚动到更新历史。 */
  changelogOpenToken?: number;
}) {
  const { status: updateStatus, update, progress, progressIndeterminate, bytesPerSec, downloadedBytes, autoRestartIn, error, errorCode, manualCheckForUpdate, openUpdateNotes } = useUpdate();
  const { toast } = useToast();
  const [expanded, setExpanded] = useState(true); // 默认展开（2026-10-17）：收起态只有一行头部，默认折叠反而多一次点击
  const [showModal, setShowModal] = useState(false);
  const changelogRef = useRef<HTMLDivElement>(null);

  // 打开更新历史：展开本卡片并滚动到「更新历史」区
  const openChangelog = useCallback(() => {
    setExpanded(true);
    requestAnimationFrame(() => scrollToAnchor(changelogRef.current, "start"));
  }, []);

  // 外部信号（点设置 tab 红点 / 进设置页有未读）→ 自动展开更新历史。
  // 必须比对「上次处理过的 token」而不能只判 `> 0`：挂载时 effect 必然执行一次，
  // 而 token 会永久停在 >0（两个各自正确的修复叠加出的第三个 bug）——首次带红点
  // 进设置页 token+1，同时 App 的 markSeenOnEnter 写 lastSeen 令 unreadCount 归 0；
  // 负责归零的 markChangelogSeen 条件是 `expanded && unreadCount > 0`，从此不再被
  // 触发 ⇒ 每次从其它 tab 切回都会误展开。「值>0 当一次性信号」要求每条消费路径
  // 都记得归零，漏一条就复发（已漏两次）；比对 ref 后挂载天然 no-op，忘了归零也不复发。
  const handledTokenRef = useRef(changelogOpenToken);
  useEffect(() => {
    // 首次挂载（ref 初值 = 当前 token）或 token 未变 → 不动。
    if (changelogOpenToken === handledTokenRef.current) return;
    handledTokenRef.current = changelogOpenToken;
    if (changelogOpenToken && changelogOpenToken > 0) openChangelog();
  }, [changelogOpenToken, openChangelog]);

  // 看完才标记已读：展开且有未读时，停留 3 秒后标记（中途收起则取消）
  useEffect(() => {
    if (expanded && unreadCount && unreadCount > 0) {
      const t = setTimeout(() => onMarkSeen?.(), 3000);
      return () => clearTimeout(t);
    }
  }, [expanded, unreadCount, onMarkSeen]);

  const openRepo = async () => {
    try {
      await openUrl(APP_INFO.repoUrl);
    } catch (e) {
      toast(`无法打开浏览器：${String(e)}`, "error");
    }
  };

  // 邀 Star 的关闭状态在收起态胶囊与展开态信息行之间共享（× 在展开行，胶囊随关隐）
  const [starDismissed, setStarDismissed] = useState(readStarPromptDismissed);
  const dismissStar = useCallback(() => {
    setStarDismissed(true);
    dismissStarPrompt();
  }, []);

  return (
    <>
      <Card id="set-about" className="about-card overflow-hidden">
        <button
          type="button"
          className="about-collapsed flex w-full cursor-pointer items-center gap-3 px-[18px] py-3.5 text-left select-none"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {!expanded && <img src="/icon.png" alt="" className="h-10 w-10 shrink-0 rounded-lg object-contain" />}

          {/* 名称 + 版本 + 状态 */}
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="ui-h-section text-foreground">{expanded ? "关于" : `关于 ${APP_INFO.name}`}</span>
            <span
              className="version-chip inline-flex items-center rounded-md px-2 py-0.5 font-mono text-[11px] font-bold tracking-wide text-white"
              style={STYLE_VERSION_BADGE}
            >
              {formatVersion(status?.version)}
            </span>
            <UpdateStatusPill status={updateStatus} update={update} progress={progress} progressIndeterminate={progressIndeterminate} bytesPerSec={bytesPerSec} downloadedBytes={downloadedBytes} autoRestartIn={autoRestartIn} error={error} errorCode={errorCode} onOpenNotes={() => openUpdateNotes()} />
            {unreadCount !== undefined && unreadCount > 0 && (
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  openChangelog();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    openChangelog();
                  }
                }}
                title={`${unreadCount} 项新更新，点击查看更新历史`}
                className="changelog-dot flex h-4 min-w-[16px] cursor-pointer items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-bold leading-none text-white"
              >
                {unreadCount > 9 ? "9+" : unreadCount}
              </span>
            )}
          </div>

          {/* 操作按钮区（阻止冒泡，不触发展开）。邀 Star 未关闭时 GitHub 图标钮让位给胶囊 */}
          <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
            <UpdateActionBtn status={updateStatus} onCheck={manualCheckForUpdate} onDownload={openUpdateNotes} onRestart={openUpdateNotes} />
            {starDismissed ? (
              <button
                type="button"
                onClick={openRepo}
                className="github-btn flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
                title="GitHub 项目主页"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                  <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
                </svg>
              </button>
            ) : (
              <StarPromptChip onOpenRepo={openRepo} />
            )}
          </div>

          <div className={`expand-chevron flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}>
            <Icon name="chevronDown" size={16} />
          </div>
        </button>

        <Collapse open={expanded}>
          <div className="about-expanded">
            <AboutBrandCover />

            {/* ═══ 本次更新内容（有新版本时内联展示，可点开弹窗看完整说明） ═══ */}
            {updateStatus === "available" && update && (
              <div className="px-[22px] pt-3.5">
                <div
                  className="section-label mb-2 flex cursor-pointer items-center gap-1.5 ui-eyebrow transition-colors hover:text-primary"
                  onClick={() => openUpdateNotes()}
                  title="查看完整更新说明"
                >
                  <Icon name="sparkles" size={12} /> 本次更新内容
                  <span className="ml-auto text-[11px] font-normal normal-case tracking-normal text-primary opacity-80">查看详情 ›</span>
                </div>
                <div className="max-h-[180px] overflow-y-auto rounded-xl border border-border bg-muted px-3.5 py-1">
                  <ReleaseNotes body={update.body ?? null} />
                </div>
              </div>
            )}

            {/* 技术栈 + 项目信息 双列 */}
            <div className="grid grid-cols-2">
              {/* 左：技术栈 3×2 */}
              <div className="dual-left divider-y px-[22px] py-3.5">
                <div className="section-label mb-2.5 ui-eyebrow">技术栈</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {TECH_STACK.map((t) => (
                    <div
                      key={t.name}
                      className="flex flex-col items-center gap-1 rounded-lg border border-transparent bg-muted px-1.5 py-2.5 text-center transition-[color,background-color,border-color,transform,box-shadow,opacity] hover:translate-y-[-1px] hover:border-border"
                    >
                      <div
                        className="flex h-7 w-7 items-center justify-center rounded-md text-[13px] font-bold"
                        style={{ background: t.bg, color: t.color }}
                      >
                        {t.icon}
                      </div>
                      <div className="text-xs font-bold text-foreground">{t.name}</div>
                      <div className="text-xs text-muted-foreground">{t.desc}</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 右：项目信息 */}
              <div className="dual-right px-[22px] py-3.5">
                <div className="section-label mb-2.5 ui-eyebrow">项目信息</div>
                <div className="flex flex-col">
                  <div className="info-row flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-muted">
                    <div className="info-icon-wrap flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[13px]" style={STYLE_ICON_INDIGO}><Icon name="user" size={14} aria-hidden="true" /></div>
                    <span className="info-key shrink-0 text-xs font-medium text-muted-foreground" style={STYLE_INFO_KEY}>作者</span>
                    <span className="info-val ml-auto text-right"><span className="info-tag tag-purple inline-block rounded-md px-2 py-0.5 text-xs font-bold">lzlkyb</span></span>
                  </div>
                  <div className="info-row flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-muted">
                    <div className="info-icon-wrap flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[13px]" style={STYLE_ICON_GREEN}><Icon name="file" size={14} aria-hidden="true" /></div>
                    <span className="info-key shrink-0 text-xs font-medium text-muted-foreground" style={STYLE_INFO_KEY}>开源协议</span>
                    <span className="info-val ml-auto text-right"><span className="info-tag tag-green inline-block rounded-md px-2 py-0.5 text-xs font-bold">MIT</span></span>
                  </div>
                  {/* 邀 Star 行（学习 cc-switch）：关闭后退化为仓库地址 · GitHub ↗，入口不消失 */}
                  <StarPromptRow dismissed={starDismissed} onDismiss={dismissStar} onOpenRepo={openRepo} />
                  <div className="info-row flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-muted">
                    <div className="info-icon-wrap flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[13px]" style={STYLE_ICON_ACCENT}><Icon name="info" size={14} aria-hidden="true" /></div>
                    <span className="info-key shrink-0 text-xs font-medium text-muted-foreground" style={STYLE_INFO_KEY}>简介</span>
                    <span className="info-desc ml-auto max-w-[160px] truncate text-xs text-muted-foreground" title={APP_INFO.description}>
                      {APP_INFO.description}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setShowModal(true); }}
                      className="info-detail-btn flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md border-0 p-0 transition-colors"
                      style={STYLE_ICON_ACCENT}
                      title="了解更多"
                    >
                      <Icon name="info" size={16} />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* ═══ 赞助开发者（移植自 pastepanda 6ead67a） ═══ */}
            <SponsorCard />

            {/* ═══ 更新历史（内嵌：技术栈/项目信息 双列 与 版权行之间） ═══ */}
            <div ref={changelogRef} className="scroll-mt-[60px] px-[22px] pt-3.5">
              <div className="section-label mb-0 flex items-center gap-1.5 ui-eyebrow">
                <Icon name="history" size={12} /> 更新历史
              </div>
            </div>
            <ChangelogView />

            <div className="about-divider h-px bg-border" />

            {/* Footer */}
            <div className="about-footer flex items-center justify-between divider-x-top px-[22px] py-2.5">
              <span className="text-[11px] text-muted-foreground">© 2026 {APP_INFO.name} · MIT License · by {APP_INFO.author}</span>
            </div>
          </div></Collapse>
      </Card>

      {/* ═══ 弹框：关于 CC Bridge ═══ */}
      <AboutInfoModal
        open={showModal}
        onClose={() => setShowModal(false)}
        platform={status?.platform}
      />
    </>
  );
}

/* ── 更新操作按钮 ── */
function UpdateActionBtn({
  status,
  onCheck,
  onDownload,
  onRestart,
}: {
  status: UpdateStatus;
  onCheck: () => void;
  onDownload: () => void;
  onRestart: () => void;
}) {
  if (status === "checking") {
    return (
      <Button size="sm" disabled>
        <Icon name="spinner" size={13} className="animate-spin" />
        检查中…
      </Button>
    );
  }
  if (status === "available") {
    return (
      <Button size="sm" onClick={onDownload}>
        <Icon name="download" size={13} />
        查看更新
      </Button>
    );
  }
  if (status === "downloading" || status === "verifying" || status === "installing") {
    return (
      <Button size="sm" onClick={onDownload}>
        <Icon name="download" size={13} />
        查看进度
      </Button>
    );
  }
  if (status === "ready" || status === "staged") {
    return <Button size="sm" onClick={onRestart}>{status === "staged" ? "查看更新" : "重启更新"}</Button>;
  }
  if (status === "error") {
    return (
      <Button size="sm" variant="outline" onClick={onCheck}>
        重试
      </Button>
    );
  }
  return (
    <Button size="sm" variant="outline" onClick={onCheck}>
      检查更新
    </Button>
  );
}
