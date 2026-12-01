const HISTORY_MARKER = "cc-bridge-release-history:";

/** 列出 CHANGELOG 里的已发布版本段（保持原顺序），并剔除不进更新弹框的私有小节。 */
function parseReleases(changelog) {
  return [...changelog.matchAll(/^##\s+\[(\d+\.\d+\.\d+)\]\s*-\s*(\S+)[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/gm)]
    .map((match) => ({
      version: match[1], date: match[2],
      body: match[3].replace(/^###\s*(用户摘要|技术细节|实现说明|开发者)\s*\r?\n[\s\S]*?(?=^###\s|$(?![\s\S]))/gm, "").trim(),
    }));
}

/**
 * 取指定版本的正文，用来当 updater 清单的 notes。找不到返回空串。
 *
 * 🔴 为什么需要它（2026-12-01 v3.4.4 实测教训）：
 *   正文一直靠 publish job 的 `UPDATER_NOTES` 环境变量传进来，而 `gitee-mirror` 是
 *   **另一个 runner**，`$GITHUB_ENV` 跨 job 不生效 ⇒ 那份清单退化成兜底
 *   `cc-bridge v3.4.4`，完整内容只剩后面的 history 注释。客户端更新源把 Gitee
 *   排在第一位，国内用户打开弹框只看到一行版本号（v3.4.4 真实发生）。
 *   让脚本自己读 CHANGELOG，两个 job 不必靠环境变量传递，也就不会再走散。
 */
export function extractReleaseBody(changelog, version) {
  const found = parseReleases(changelog).find((release) => release.version === version);
  return found ? found.body : "";
}

/** Keep the legacy notes readable; one-line metadata also stays invisible to older clients. */
export function buildUpdateNotes(notes, version, changelog) {
  const releases = parseReleases(changelog);
  const parts = (value) => value.split(".").map(Number);
  const compare = (a, b) => {
    const left = parts(a), right = parts(b);
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
  };
  if (!releases.some((release) => release.version === version)) return notes;
  const entries = releases.filter((release) => compare(release.version, version) <= 0)
    .sort((a, b) => compare(b.version, a.version)).slice(0, 10);
  // A changelog item may itself contain an HTML comment terminator.
  const metadata = JSON.stringify(entries).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `${notes}\n\n<!-- ${HISTORY_MARKER}${metadata} -->`;
}
