import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkToolchainPin, collectWorkflowRefs, parseToolchainChannel } from "./toolchain-pin.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), "utf8");

/** 造一段最小的 rust-toolchain.toml。 */
const toml = (channel) => `[toolchain]\nchannel = "${channel}"\ncomponents = ["rustfmt", "clippy"]\n`;
/** 造一段带 n 个工具链步骤的 workflow。 */
const workflow = (ref, count = 2) =>
  Array.from({ length: count }, () => `      - uses: dtolnay/rust-toolchain@${ref}`).join("\n");

/**
 * 所有含工具链步骤的 workflow。
 *
 * 🔴 新增 workflow 文件时必须加进来：`checkToolchainPin` 只看得见你喂给它的文本，
 * 漏登记的文件里 pin 漂了也没人拦（2026-12-03 加的 mac-window-geometry.yml 就是
 * 靠这条清单才被覆盖到的；该 workflow 已于 2026-12-18 随 window_guard 一起删除）。
 */
const WORKFLOWS = ["build.yml"];

describe("真实仓库：CI 与本地钉同一个具体版本", () => {
  const tomlText = read("desktop/rust-toolchain.toml");
  const results = WORKFLOWS.map((name) => ({
    name,
    ...checkToolchainPin({
      tomlText,
      workflowText: read(`.github/workflows/${name}`),
      workflowLabel: name,
    }),
  }));

  it("每个 workflow 都没有不一致", () => {
    for (const r of results) expect(r.errors, r.name).toEqual([]);
  });

  it("toml 是具体版本，不是 stable 这类滚动通道", () => {
    for (const r of results) expect(r.tomlChannel, r.name).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("每个 workflow 都真的有工具链步骤（零命中说明守卫失配或路径写错）", () => {
    for (const r of results) expect(r.refs.length, r.name).toBeGreaterThanOrEqual(1);
  });

  it("每个引用都钉在这个版本上", () => {
    for (const r of results) {
      for (const { ref } of r.refs) expect(ref, r.name).toBe(r.tomlChannel);
    }
  });

  it("build.yml 的工具链步骤不少于 5 处（防止正则只匹配到一条就绿）", () => {
    const build = results.find((r) => r.name === "build.yml");
    expect(build.refs.length).toBeGreaterThanOrEqual(5);
  });
});

describe("漂移场景必须被拦住", () => {
  it("build.yml 里混进 @stable → 报滚动通道", () => {
    const { errors } = checkToolchainPin({
      tomlText: toml("1.100.0"),
      workflowText: `      - uses: dtolnay/rust-toolchain@1.100.0\n      - uses: dtolnay/rust-toolchain@stable`,
    });
    expect(errors.join("\n")).toContain("滚动通道 @stable");
  });

  it("两边版本号不同 → 报不一致（并指出行号）", () => {
    const { errors } = checkToolchainPin({
      tomlText: toml("1.100.0"),
      workflowText: workflow("1.99.0"),
    });
    expect(errors.join("\n")).toContain(":1 钉的是 1.99.0");
    expect(errors.join("\n")).toContain("与 desktop/rust-toolchain.toml 的 1.100.0 不一致");
  });

  it("toml 还用 stable → 报滚动通道", () => {
    const { errors } = checkToolchainPin({
      tomlText: toml("stable"),
      workflowText: workflow("1.100.0"),
    });
    expect(errors.join("\n")).toContain('channel="stable" 是滚动通道');
  });

  it("toml 缺 channel → 报找不到（而不是静默通过）", () => {
    const { errors } = checkToolchainPin({
      tomlText: `[toolchain]\ncomponents = ["clippy"]\n`,
      workflowText: workflow("1.100.0"),
    });
    expect(errors.join("\n")).toContain("找不到 channel");
  });

  it("一个引用都没匹配到 → 报守卫失配（防正则在 action 改名后永远绿）", () => {
    const { errors } = checkToolchainPin({
      tomlText: toml("1.100.0"),
      workflowText: "      - uses: actions/checkout@v5\n",
    });
    expect(errors.join("\n")).toContain("一个 dtolnay/rust-toolchain@ 引用都没找到");
  });

  it("版本号缺补丁位（1.100）→ 也算不合法", () => {
    const { errors } = checkToolchainPin({
      tomlText: toml("1.100"),
      workflowText: workflow("1.100"),
    });
    expect(errors.join("\n")).toContain("不是 x.y.z 形式的具体版本");
  });
});

describe("解析细节", () => {
  it("只认 [toolchain] 段里的 channel，不会被注释或别的段骗到", () => {
    const text = [
      "# channel = \"9.9.9\" 这行是注释，不能算",
      "[profile]",
      'channel = "8.8.8"',
      "[toolchain]",
      'channel = "1.100.0"',
    ].join("\n");
    expect(parseToolchainChannel(text)).toBe("1.100.0");
  });

  it("行号按真实行数算，注释行不干扰", () => {
    const text = ["name: Build", "", "# 注释", "      - uses: dtolnay/rust-toolchain@1.100.0"].join(
      "\n",
    );
    expect(collectWorkflowRefs(text)).toEqual([{ line: 4, ref: "1.100.0" }]);
  });
});
