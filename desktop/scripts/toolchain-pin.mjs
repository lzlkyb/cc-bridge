/**
 * 守住「Rust 工具链版本」在 CI 与本地是同一个具体版本。
 *
 * 起因（2026-11-30）：`build.yml` 里 7 处写 `dtolnay/rust-toolchain@stable`，
 * `desktop/rust-toolchain.toml` 写 `channel = "stable"` —— 两边都叫 stable，
 * 实际解析到两个不同快照（CI 当天 1.100.0 / 本地 1.96），于是 clippy 1.100 的
 * 新 lint 本地一条看不见，pre-push 八项全绿、推上去 CI 红（run 46392344063）。
 *
 * 这个模块只做一件事：给出两段文本，判断它们是否钉在同一个具体版本上。
 * 纯函数，不读文件（读文件的部分在测试里），便于逐条构造失败场景。
 */

/** 滚动通道：写上去永远「有效」，但每次解析到的版本可能不同 —— 正是要禁止的。 */
const ROLLING_CHANNELS = new Set(["stable", "beta", "nightly"]);

/** 具体版本：`1.100.0` / `1.9.3` 之类。`1.100` 这种缺补丁号的也按不合法处理。 */
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

/** 从 rust-toolchain.toml 里取 `[toolchain]` 段的 channel。只认该段，避免误匹配注释。 */
export function parseToolchainChannel(tomlText) {
  const lines = tomlText.split(/\r?\n/);
  let inToolchain = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inToolchain = trimmed === "[toolchain]";
      continue;
    }
    if (!inToolchain || trimmed.startsWith("#")) continue;
    const match = /^channel\s*=\s*"([^"]*)"/.exec(trimmed);
    if (match) return match[1];
  }
  return null;
}

/**
 * 取出 build.yml 里所有 `dtolnay/rust-toolchain@<ref>`，带行号（1 起）。
 *
 * 🔴 只认 `uses:` 那一行，**不认注释里的提及**：本文件的说明性注释里就写着
 * `dtolnay/rust-toolchain@stable` 作为反面教材，用宽松正则会把注释当成真实步骤，
 * 于是守卫自己把正确的仓库判红（第一次写就是这么翻车的）。
 */
export function collectWorkflowRefs(workflowText) {
  const refs = [];
  const lines = workflowText.split(/\r?\n/);
  const usesPattern = /^\s*(?:-\s*)?uses:\s*['"]?dtolnay\/rust-toolchain@([^\s'"#]+)/;
  lines.forEach((line, index) => {
    const match = usesPattern.exec(line);
    if (match) refs.push({ line: index + 1, ref: match[1] });
  });
  return refs;
}

/**
 * 判定两边是否一致。返回 `{ errors, tomlChannel, refs }`，errors 为空才算通过。
 *
 * `workflowLabel` 只用于错误信息里的文件名。存在多个 workflow 时要分别校验——
 * 把两段文本拼起来校验会让行号失去意义，而「哪一行漂了」正是这条守卫最有用的时候。
 * （2026-12-03 曾因此加入第二个 workflow `mac-window-geometry.yml`，2026-12-18 已删。）
 *
 * 🔴 特意加了「一个引用都没找到」也算错：否则一旦 action 被改名/换掉，
 * 正则失配会让守卫**永远绿**，那比没有守卫更糟。
 */
export function checkToolchainPin({ tomlText, workflowText, workflowLabel = "build.yml" }) {
  const errors = [];
  const tomlChannel = parseToolchainChannel(tomlText);
  const refs = collectWorkflowRefs(workflowText);

  if (!tomlChannel) {
    errors.push("desktop/rust-toolchain.toml 的 [toolchain] 段里找不到 channel");
  } else if (ROLLING_CHANNELS.has(tomlChannel)) {
    errors.push(
      `desktop/rust-toolchain.toml 的 channel="${tomlChannel}" 是滚动通道，` +
        "解析到的版本取决于本机上次 rustup update，必须改成具体版本（如 1.100.0）",
    );
  } else if (!EXACT_VERSION.test(tomlChannel)) {
    errors.push(
      `desktop/rust-toolchain.toml 的 channel="${tomlChannel}" 不是 x.y.z 形式的具体版本`,
    );
  }

  if (refs.length === 0) {
    errors.push(
      `${workflowLabel} 里一个 dtolnay/rust-toolchain@ 引用都没找到：` +
        "要么工具链步骤被换成了别的 action，要么这个守卫的正则已经失配（需要同步修改）",
    );
  }

  for (const { line, ref } of refs) {
    if (ROLLING_CHANNELS.has(ref)) {
      errors.push(
        `${workflowLabel}:${line} 用了滚动通道 @${ref}，必须写成具体版本，否则 CI 会悄悄换版本`,
      );
    } else if (!EXACT_VERSION.test(ref)) {
      errors.push(`${workflowLabel}:${line} 的 @${ref} 不是 x.y.z 形式的具体版本`);
    } else if (tomlChannel && ref !== tomlChannel) {
      errors.push(
        `${workflowLabel}:${line} 钉的是 ${ref}，与 desktop/rust-toolchain.toml 的 ${tomlChannel} 不一致`,
      );
    }
  }

  return { errors, tomlChannel, refs };
}
