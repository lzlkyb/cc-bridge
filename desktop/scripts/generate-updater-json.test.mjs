import { describe, expect, it } from "vitest";
import { RAW_ANONYMOUS_LIMIT_BYTES, mirrorUrlTooLargeForRaw, resolveUpdaterNotes } from "./generate-updater-json.mjs";

/**
 * 钉的是 2026-11-15 回填 v3.1.5 时量出来的平台边界，不是拍脑袋的阈值：
 *   raw 上的 exe 8,086,364 B → 200
 *   raw 上的 mac tar.gz 10,729,915 B → 403 `large file require login for access`
 * 客户端没有登录态 ⇒ 清单指向 raw 上的大文件 = 那个平台永远装不上更新。
 */
describe("Gitee raw 匿名下载上限守卫", () => {
  const raw = (name) => `https://gitee.com/lzul/cc-bridge/raw/releases/latest/${name}`;
  const asset = (tag, name) => `https://gitee.com/lzul/cc-bridge/releases/download/${tag}/${name}`;
  const EXE_V315 = 8_086_364; // 实测 200
  const MAC_V315 = 10_729_915; // 实测 403

  it("实测通过的体积不误报", () => {
    expect(mirrorUrlTooLargeForRaw(raw("cc-bridge_3.1.5_x64-setup.exe"), EXE_V315)).toBe(false);
  });

  it("实测被 403 的体积必须报出来", () => {
    expect(mirrorUrlTooLargeForRaw(raw("cc-bridge.app.tar.gz"), MAC_V315)).toBe(true);
  });

  it("换到发行版附件后同样的体积不再受限（这才是正解）", () => {
    expect(mirrorUrlTooLargeForRaw(asset("v3.1.5", "cc-bridge.app.tar.gz"), MAC_V315)).toBe(false);
    expect(mirrorUrlTooLargeForRaw(asset("v3.1.5", "cc-bridge.app.tar.gz"), 300 * 1024 * 1024)).toBe(false);
  });

  it("GitHub / gh-proxy 路径不受这条限制影响", () => {
    expect(
      mirrorUrlTooLargeForRaw("https://gh-proxy.com/https://github.com/x/y/releases/download/v1/a.tar.gz", MAC_V315),
    ).toBe(false);
  });

  it("阈值落在实测区间内（8.08MB 通、10.23MB 不通）", () => {
    expect(RAW_ANONYMOUS_LIMIT_BYTES).toBeGreaterThan(EXE_V315);
    expect(RAW_ANONYMOUS_LIMIT_BYTES).toBeLessThan(MAC_V315);
  });
});

/**
 * 2026-12-01 v3.4.4 实测：Gitee 那份清单的 notes 正文只有兜底「cc-bridge v3.4.4」，
 * 完整内容只剩 history 注释。原因是 UPDATER_NOTES 由 publish job 用 $GITHUB_ENV 设置，
 * 而 gitee-mirror 是另一个 runner —— 跨 job 读不到。客户端更新源把 Gitee 排第一位，
 * 于是国内用户打开更新弹框只看到一行版本号。
 *
 * 守卫：**没有显式 notes 时必须从 CHANGELOG 抽本版正文**，不能退回兜底。
 */
describe("清单 notes 正文来源", () => {
  const CHANGELOG = [
    "## [Unreleased]",
    "",
    "### 修复",
    "- 还没发布的内容",
    "",
    "## [3.4.4] - 2026-11-30",
    "",
    "### 更新摘要",
    "SSH 连接现在可以分组收纳。",
    "",
    "### 新增",
    "- **SSH 连接可以分组收纳**：以前平铺一长列；现在能按分组摆放。",
    "",
    "## [3.4.3] - 2026-11-29",
    "",
    "### 修复",
    "- 上一版的旧条目",
    "",
  ].join("\n");

  // history 注释里本来就会带全部版本的完整正文，断言必须只看注释之前的正文段。
  const bodyOf = (notes) => notes.split("<!--")[0];

  it("没有显式 notes 时抽出本版正文，而不是兜底版本号", () => {
    const notes = resolveUpdaterNotes({ changelog: CHANGELOG, version: "3.4.4" });
    expect(bodyOf(notes).startsWith("### 更新摘要")).toBe(true);
    expect(bodyOf(notes)).toContain("SSH 连接可以分组收纳");
    // 兜底值出现在正文开头就是这次事故的形状
    expect(notes.startsWith("cc-bridge v3.4.4")).toBe(false);
  });

  it("只取本版正文，不混入其他版本或未发布内容", () => {
    const body = bodyOf(resolveUpdaterNotes({ changelog: CHANGELOG, version: "3.4.4" }));
    expect(body).not.toContain("上一版的旧条目");
    expect(body).not.toContain("还没发布的内容");
  });

  it("显式传入的正文仍然优先（publish job 的 UPDATER_NOTES 路径不变）", () => {
    const notes = resolveUpdaterNotes({
      explicitNotes: "### 修复\n- 服务端给的说明",
      changelog: CHANGELOG,
      version: "3.4.4",
    });
    expect(notes.startsWith("### 修复\n- 服务端给的说明")).toBe(true);
    expect(bodyOf(notes)).not.toContain("SSH 连接可以分组收纳");
  });

  it("CHANGELOG 里没有这个版本时才退回兜底", () => {
    const notes = resolveUpdaterNotes({ changelog: CHANGELOG, version: "9.9.9" });
    expect(notes.startsWith("cc-bridge v9.9.9")).toBe(true);
  });

  it("CHANGELOG 缺失（空串）不报错，退回兜底", () => {
    expect(resolveUpdaterNotes({ changelog: "", version: "3.4.4" }).startsWith("cc-bridge v3.4.4")).toBe(true);
  });
});
