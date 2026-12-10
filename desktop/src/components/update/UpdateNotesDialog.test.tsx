// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateNotesDialog } from "./UpdateNotesDialog";
import { AVAILABLE_PRESENTATION, type UpdatePresentation } from "../../lib/updatePresentation";
import type { UpdateNotesInfo } from "../../lib/updateNotes";

vi.mock("../../hooks/usePrefersReducedMotion", () => ({ usePrefersReducedMotion: () => true }));
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const close = vi.fn(), download = vi.fn(), dismiss = vi.fn(), restart = vi.fn(), retry = vi.fn(), refresh = vi.fn(), install = vi.fn();
const props = { open: true, update: { version: "99.0.0", currentVersion: "2.9.1", body: "### 亮点\n- **更稳定**：可靠复制\n### 修复\n- <img src=x onerror=alert(1)>" }, onClose: close, onDownload: download, onDismiss: dismiss, onInstall: install };
const button = (text: string) => [...document.querySelectorAll("button")].find(node => node.textContent?.includes(text))!;

beforeEach(() => { vi.clearAllMocks(); root = createRoot(document.createElement("div")); });
afterEach(async () => { await act(async () => root.unmount()); });
async function mount(update: UpdateNotesInfo = props.update, process?: UpdatePresentation) { await act(async () => root.render(<UpdateNotesDialog {...props} update={update} process={process} onRestart={restart} onRetry={retry} onRefreshSafety={refresh} />)); }

describe("update dialog behavior", () => {
  it("本次发布默认展开，单版本亮点完整显示且不重复精选", async () => {
    await mount({ version: "99.0.0", body: "### 亮点\n- 一\n- 二\n- 三\n- 第四项完整内容\n### 修复\n- 修复细节" });
    expect(document.querySelectorAll('.update-benefits>li')).toHaveLength(0);
    expect(button("本次发布").getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("第四项完整内容");
  });
  it("忽略此版本单独记忆并关闭", async () => {
    await mount(); await act(async () => button("忽略此版本").click());
    expect(dismiss).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
  });
  it("下载显示真实字节与进度，后台下载仅关闭弹框", async () => {
    await mount(props.update, { ...AVAILABLE_PRESENTATION, status: "downloading", progress: 42, indeterminate: false, downloadedBytes: 420, totalBytes: 1000, bytesPerSec: 100 });
    expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('42');
    expect(button("正在下载").disabled).toBe(true);
    expect(document.body.textContent).toContain("关闭弹框后，下载仍会继续。");
    await act(async () => button("在后台继续").click());
    expect(close).toHaveBeenCalledOnce(); expect(download).not.toHaveBeenCalled();
    await mount(props.update, { ...AVAILABLE_PRESENTATION, status: "downloading", indeterminate: true });
    expect(document.querySelector('[role="progressbar"]')?.hasAttribute('aria-valuenow')).toBe(false);
  });
  it("有任务在跑时改成「仍要重启」并说明原因，无法确认时只给重新检查", async () => {
    const ready = { ...AVAILABLE_PRESENTATION, status: "ready" as const };
    await mount(props.update, { ...ready, safety: { state: "known", activity: { conversations: 1, agents: 2, commands: 0, transfers: 0 } } });
    expect(document.body.textContent).toContain("1 个对话、2 个后台成员仍在运行");
    // 以前这里干脆没有重启按钮，用户只能一直「重新检查任务」——那正是「点了没反应」。
    await act(async () => button("仍要重启").click());
    expect(restart).toHaveBeenCalledWith(true);
    restart.mockClear();
    await mount(props.update, { ...ready, safety: { state: "unknown" } });
    await act(async () => button("重新检查任务").click()); expect(refresh).toHaveBeenCalledOnce();
    await mount(props.update, { ...ready, safety: { state: "known", activity: { conversations: 0, agents: 0, commands: 0, transfers: 0 } } });
    await act(async () => button("重启并体验").click()); expect(restart).toHaveBeenCalledWith(false);
  });
  it("只开着终端或还有中转请求时仍然可以重启（macOS 反馈回归）", async () => {
    // 「开着空 shell」不等于在跑任务。以前终端的计数也算忙，mac 用户被永久卡在
    // 「重新检查任务」上，只能自己退出再打开。
    await mount(props.update, {
      ...AVAILABLE_PRESENTATION, status: "ready",
      safety: { state: "known", activity: { conversations: 0, agents: 0, commands: 0, transfers: 0, terminals: 2, terminalNames: ["prod", "test"], relayRequests: 1 } },
    });
    expect(document.body.textContent).toContain("2 个 SSH 终端（prod、test）");
    expect(document.body.textContent).toContain("可以重启");
    await act(async () => button("重启并体验").click());
    expect(restart).toHaveBeenCalledWith(false);
  });
  it("点击后被后端判定仍有任务时，按钮变成需确认的「仍要重启」", async () => {
    await mount(props.update, {
      ...AVAILABLE_PRESENTATION, status: "ready", restartBlocked: "1 个对话",
      safety: { state: "known", activity: { conversations: 0, agents: 0, commands: 0, transfers: 0 } },
    });
    expect(document.body.textContent).toContain("1 个对话仍在运行");
    await act(async () => button("仍要重启").click());
    expect(restart).toHaveBeenCalledWith(true);
  });
  it("失败通过统一入口重试更新", async () => {
    await mount(props.update, { ...AVAILABLE_PRESENTATION, status: "error", error: "无法连接更新服务器" });
    expect(document.body.textContent).toContain("无法连接更新服务器");
    await act(async () => button("重试更新").click());
    expect(retry).toHaveBeenCalledOnce(); expect(download).not.toHaveBeenCalled();
  });

  it("只开着终端或有中转请求时不再阻断安装，直接给「立即更新」", async () => {
    // 2026-12-02 的回归点：以前这两类算「忙」⇒ 按钮只能是「重新检查任务」，
    // 点多少次结论都不变。现在与重启同档：只作为提示，不拦人。
    await mount(props.update, {
      ...AVAILABLE_PRESENTATION, status: "staged",
      safety: { state: "known", activity: { conversations: 0, agents: 0, commands: 0, transfers: 0, terminals: 2, terminalNames: ["prod", "test"], relayRequests: 1 } },
    });
    expect(document.body.textContent).toContain("2 个 SSH 终端（prod、test）");
    expect(document.body.textContent).toContain("1 个中转请求");
    expect(button("重新检查任务")).toBeUndefined();
    await act(async () => button("立即更新").click());
    expect(install).toHaveBeenCalledWith(false);
  });

  it("仍有会话在跑时改给「仍要更新」，点一次即明确同意", async () => {
    await mount(props.update, {
      ...AVAILABLE_PRESENTATION, status: "staged",
      safety: { state: "known", activity: { conversations: 1, agents: 0, commands: 0, transfers: 0 } },
    });
    expect(document.body.textContent).toContain("1 个对话仍在运行");
    expect(button("立即更新")).toBeUndefined();
    await act(async () => button("仍要更新").click());
    expect(install).toHaveBeenCalledWith(true);
  });

  it("读不到任务状态时也给「仍要更新」，不退回死循环按钮", async () => {
    // 探测挂掉时若只给「重新检查任务」，在强制更新遮罩上就是死锁：
    // 点多少次结论都是「读不到状态」。所以这一档的出口必须是能走下去的按钮。
    await mount(props.update, { ...AVAILABLE_PRESENTATION, status: "staged", safety: { state: "unknown" } });
    expect(document.body.textContent).toContain("暂时无法确认任务状态");
    expect(button("重新检查任务")).toBeUndefined();
    await act(async () => button("仍要更新").click());
    expect(install).toHaveBeenCalledWith(true);
  });

  it("关闭不抑制当前版本，也不会触发下载", async () => {
    await mount();
    await act(async () => (document.querySelector('[aria-label="关闭更新弹窗"]') as HTMLButtonElement).click());
    expect(close).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });
  it("稍后提醒只关闭，不抑制版本", async () => {
    await mount(); await act(async () => button("稍后").click());
    expect(dismiss).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
    expect(download).not.toHaveBeenCalled();
  });
  it("点击下载更新后保留弹框，让用户看到进度或主动放到后台", async () => {
    await mount(); await act(async () => button("下载更新").click());
    expect(download).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });
  it("本次默认展开，远端内容以安全文本呈现，切换版本重新展开", async () => {
    await mount();
    expect(document.querySelector('.update-release-notes')?.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(document.querySelectorAll('img')).toHaveLength(1);
    await act(async () => button("本次发布").click());
    expect(button("本次发布").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('.update-release-notes')).toBeNull();
    await mount({ ...props.update, version: "100.0.0" });
    expect(button("本次发布").getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('.update-release-notes')).not.toBeNull();
  });
  it("纯文字说明原样保留，无从汇总时不伪造统计与亮点", async () => {
    await mount({ ...props.update, body: "plain note" });
    expect(document.querySelector('.update-release-notes')?.textContent).toContain('plain note');
    // 🔴 必须显式去掉 currentVersion：只要给了它，模型就会按 2.9.1 → 99.0.0 汇总**随包的** CHANGELOG，
    // 记录数与亮点条目随每次发版变化 —— 原断言（指望 .update-stats 为空）因此成了时间炸弹，
    // 2026-10-20 发版后实际渲染出「55 条更新记录 / 28 改进」而变红。
    // 拿不到当前版本 = 无从判断升级范围 ⇒ 不做跨版本汇总，这才是「没有说明就没有统计」的真实前提。
    await mount({ ...props.update, body: "", currentVersion: undefined });
    expect(document.body.textContent).toContain("此版本未提供详细说明");
    expect(document.querySelector('.update-stats')).toBeNull();
    expect(document.querySelector('.update-benefits')).toBeNull();
  });

  it("有当前版本时按区间汇总随包记录（stats 与亮点反映累计，不是本次发布的伪统计）", async () => {
    // 与上一条互补：证明 stats 的出现条件是「存在可汇总的区间」，而不是 body 里有没有字。
    await mount({ ...props.update, body: "", currentVersion: "2.9.1" });
    expect(document.body.textContent).toContain("汇总已收录的");
    expect(document.querySelector('.update-stats')).not.toBeNull();
    // 本次发布没有说明 ⇒ 详情区仍要诚实地说没有，不能用汇总内容冒充。
    expect(document.body.textContent).toContain("此版本未提供详细说明");
  });

  it("标语和摘要来自目标版本，标签沿用设置样式，历史按需挂载", async () => {
    await mount({ version: "99.0.0", currentVersion: "2.9.1", body: "### 更新标语\n本版专属标语\n### 更新摘要\n本版摘要只出现一次\n### 新增\n- **新功能**：说明\n### 修复\n- 修复内容\n### 兼容性\n- 未知标签保留" });
    expect(document.querySelector('.update-brand.brand-cover img')?.getAttribute("src")).toBe("/icon.png");
    expect(document.querySelector('.update-brand-caption')?.textContent).toBe("本版专属标语");
    expect(document.body.textContent?.split("本版摘要只出现一次")).toHaveLength(2);
    expect(document.querySelector('.update-note-row .cl-badge-feat')?.textContent).toBe("新增");
    expect(document.querySelector('.update-note-row .cl-badge-fix')?.textContent).toBe("修复");
    expect(document.querySelector('.update-dialog-header p')?.textContent).toContain("3条更新");
    expect(document.querySelector('.update-history-release')).toBeNull();
    await act(async () => button("查看跨版本完整记录").click());
    expect(document.querySelector('.update-history-release')).not.toBeNull();
    await mount({ version: "100.0.0", body: "### 修复\n- 下一版" });
    expect(document.querySelector('.update-brand-caption')?.textContent).toBe("连接有桥，访问有界");
  });
});
