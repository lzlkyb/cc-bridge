import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MIN_STRICT_VERSION,
  UNRELEASED_TEMPLATE,
  applyRelease,
  checkReleaseShape,
  collectItemSections,
  compareVersion,
  parseNotes,
  removeUnreleased,
  renderVersionBlock,
  validate,
} from "./check-release-notes.mjs";

/**
 * 一段合格的小白向文案，作为「正常情况」的基准。
 * 条目一律是 `- **用户结果**：一句话`，单条不超过 80 字——这是 3.2.0 起的标准写法。
 */
const GOOD = `## [Unreleased]

### 亮点
- **断网时打开软件不再卡住**：以前开机要先等一项系统检查做完，窗口才出现；断网时这一步可能一直等不到结果。现在窗口会先打开。
- **检查更新不再一直转圈**：断网时顶栏的小圆圈以前会转好几分钟，现在最多等一分钟就告诉你没连上，可以再点一次重试。

### 更新摘要
断网时打开软件、检查更新和连接页面都不再长时间卡住；从别的窗口点一下顶栏，窗口也不会跟着鼠标跑。

### 修复
- **断网时打开软件不再卡住**：以前要等一项系统检查做完窗口才出现，断网时可能一直等不到结果，电脑会问你要不要关掉软件；现在窗口先打开。
- **连接页的「防火墙」不再长期显示无法检测**：慢一次不代表这台电脑不支持，现在会自动再试一次。
- **断网时检查更新最多等一分钟**：以前顶栏的小圆圈能转好几分钟，现在到点就提示没连上，可以马上重试。
- **备份文件夹在网络硬盘上不再拖累别的操作**：以前翻这个文件夹可能一直等，连别的按钮都点不动。
- **从别的窗口点顶栏不再拖走窗口**：现在这一下只把软件切到前台，第二下才开始拖；正常拖动和双击最大化都不受影响。
`;

const errorsOf = (md, stage = "unreleased") =>
  validate(parseNotes(md, { stage })).errors;
const codesOf = (md, stage = "unreleased") =>
  errorsOf(md, stage).map((e) => e.code);

/** 把 GOOD 的某一段替换掉，专门验证一条规则。 */
const replace = (from, to) => {
  expect(GOOD).toContain(from);
  return GOOD.replace(from, to);
};

const WALL = "- **连接页的「防火墙」不再长期显示无法检测**：慢一次不代表这台电脑不支持，现在会自动再试一次。";
const UPDATE = "- **断网时检查更新最多等一分钟**：以前顶栏的小圆圈能转好几分钟，现在到点就提示没连上，可以马上重试。";

describe("用户向更新日志 · 正常路径", () => {
  it("大白话文案零错误，摘要/亮点/条目都被解析出来", () => {
    const parsed = parseNotes(GOOD);
    expect(parsed.found).toBe(true);
    expect(parsed.summary).toContain("断网时打开软件");
    expect(parsed.highlights).toHaveLength(2);
    expect(Object.keys(collectItemSections(parsed))).toEqual(["修复"]);
    expect(collectItemSections(parsed)["修复"]).toHaveLength(5);
    expect(errorsOf(GOOD)).toEqual([]);
  });

  it("从下一版起，最新发布段也按同样规则校验（历史版本按棘轮豁免）", () => {
    const legacy = GOOD.replace("## [Unreleased]", "## [3.1.5] - 2026-11-10");
    const next = GOOD.replace("## [Unreleased]", `## [${MIN_STRICT_VERSION}] - 2026-11-11`);
    expect(validate(parseNotes(legacy, { stage: "latest" })).skipped).toContain("v3.1.5");
    expect(errorsOf(legacy, "latest")).toEqual([]);
    expect(errorsOf(next, "latest")).toEqual([]);
    expect(compareVersion("3.1.6", "3.1.5")).toBeGreaterThan(0);
    expect(compareVersion("3.1.5", "3.1.6")).toBeLessThan(0);
  });

  it("消费 [Unreleased] 后，后续版本段完整保留、没有残留", () => {
    const rest = removeUnreleased(`${GOOD}\n## [3.1.5] - 2026-11-10\n\n### 修复\n- 旧版本条目\n`);
    expect(rest).not.toContain("[Unreleased]");
    expect(rest).not.toContain("断网时打开软件不再卡住");
    expect(rest).toContain("## [3.1.5] - 2026-11-10");
    expect(rest).toContain("旧版本条目");
  });
});

describe("用户向更新日志 · 形状硬闸（防回归的核心）", () => {
  it("条目写成纯文本长句、没有 `**标题**：` → UNTITLED_ITEM", () => {
    const md = replace(
      WALL,
      "- 连接页的「防火墙」不再长期显示无法检测，慢一次不代表这台电脑不支持，现在会自动再试一次。",
    );
    expect(codesOf(md)).toContain("UNTITLED_ITEM");
    expect(errorsOf(md).find((e) => e.code === "UNTITLED_ITEM").hint).toContain("断网后旧隧道占着地址");
  });

  it("标题只写「优化」「修复」这类空壳词 → HOLLOW_TITLE", () => {
    const md = replace(
      WALL,
      "- **优化**：连接页的「防火墙」慢一次不再长期显示无法检测，现在会自动再试一次。",
    );
    const err = errorsOf(md).find((e) => e.code === "HOLLOW_TITLE");
    expect(err).toBeDefined();
    expect(err.hint).toContain("接入卡更紧凑");
  });

  it("标题长到变成第二句正文 → TITLE_TOO_LONG", () => {
    const md = replace(
      WALL,
      "- **连接页上的防火墙状态不再因为一次没检查出来就长期显示无法检测**：慢一次不代表不支持，现在会自动再试一次。",
    );
    expect(codesOf(md)).toContain("TITLE_TOO_LONG");
  });

  it("一条塞进多件事、写到上百字 → TOO_LONG", () => {
    const long = "- **防火墙与更新检查**："
      + "以前要等一项系统检查做完窗口才出现，断网时可能一直等不到结果，电脑会问你要不要关掉软件；".repeat(2)
      + "现在窗口先打开。";
    expect([...long].length).toBeGreaterThan(80);
    const md = replace(WALL, long);
    expect(codesOf(md)).toContain("TOO_LONG");
  });

  it("恰好 80 字的条目不算超长（边界不误伤）", () => {
    const head = "- **边界**：";
    const body = "啊".repeat(80 - [...head].length);
    const md = replace(WALL, `${head}${body}`);
    expect(codesOf(md)).not.toContain("TOO_LONG");
  });

  it("git 提交标题不会被再叠一条「没标题」，只报 COMMIT_TITLE", () => {
    const md = replace(UPDATE, "- fix: 给更新检查加上总时限");
    const codes = codesOf(md);
    expect(codes).toContain("COMMIT_TITLE");
    expect(codes).not.toContain("UNTITLED_ITEM");
  });
});

describe("用户向更新日志 · 每条硬闸都能精确变红", () => {
  it("缺 [Unreleased] 段 → MISSING_SECTION", () => {
    expect(codesOf("# Changelog\n\n## [3.1.5] - 2026-11-10\n")).toContain("MISSING_SECTION");
  });

  it("摘要是「v3.1.6 版本更新」占位 → PLACEHOLDER_SUMMARY", () => {
    const md = replace(
      "断网时打开软件、检查更新和连接页面都不再长时间卡住；从别的窗口点一下顶栏，窗口也不会跟着鼠标跑。",
      "v3.1.6 版本更新",
    );
    expect(codesOf(md)).toContain("PLACEHOLDER_SUMMARY");
  });

  it("完全没有 ### 更新摘要 → MISSING_SUMMARY", () => {
    const md = GOOD.replace(/### 更新摘要\n[\s\S]*?\n\n/, "");
    expect(codesOf(md)).toContain("MISSING_SUMMARY");
  });

  it("摘要写成两行 → MULTILINE_SUMMARY", () => {
    const md = replace(
      "断网时打开软件、检查更新和连接页面都不再长时间卡住；从别的窗口点一下顶栏，窗口也不会跟着鼠标跑。",
      "断网时打开软件不再卡住。\n检查更新也不会一直转圈。",
    );
    expect(codesOf(md)).toContain("MULTILINE_SUMMARY");
  });

  it("git 提交标题混进条目 → COMMIT_TITLE", () => {
    const md = replace(UPDATE, "- fix: 给更新检查加上总时限");
    expect(codesOf(md)).toContain("COMMIT_TITLE");
  });

  it("同一件事写两遍 → DUPLICATE_ITEM，并报出重复行号", () => {
    const md = GOOD.replace(UPDATE, `${UPDATE}\n${UPDATE}`);
    expect(codesOf(md)).toContain("DUPLICATE_ITEM");
    expect(errorsOf(md).find((e) => e.code === "DUPLICATE_ITEM").message).toMatch(/第 \d+ 行/);
  });

  it("只有几个字的敷衍条目 → TOO_SHORT", () => {
    const md = replace(UPDATE, "- 修复若干问题");
    const codes = codesOf(md);
    expect(codes).toContain("PLACEHOLDER_ITEM");
    expect(codes).toContain("TOO_SHORT");
  });

  it("出现 PowerShell / 主线程 / tokio → TECH_TERM", () => {
    const md = GOOD.replace(
      "以前要等一项系统检查做完窗口才出现",
      "以前主线程上要同步跑一个 PowerShell，tokio 还要轮询",
    );
    const err = errorsOf(md).find((e) => e.code === "TECH_TERM");
    expect(err).toBeDefined();
    expect(err.message).toContain("PowerShell");
    expect(err.hint).toContain("系统检查");
  });

  it("条目换行后，第二行里的黑话也跑不掉", () => {
    const md = replace(
      "- **断网时打开软件不再卡住**：以前要等一项系统检查做完窗口才出现，断网时可能一直等不到结果，电脑会问你要不要关掉软件；现在窗口先打开。",
      "- **断网时打开软件不再卡住**：以前要等一项系统检查做完窗口才出现，\n  这一步其实是在主线程上跑 PowerShell，断网时可能一直等不到结果。",
    );
    const parsed = parseNotes(md);
    const first = parsed.sections.find((s) => s.name === "修复").items[0];
    expect(first.text).toContain("PowerShell");
    expect(first.raw).toContain("PowerShell");
    expect(codesOf(md)).toContain("TECH_TERM");
  });

  it("出现反引号 / 函数名 / 文件名 / 源码路径 → CODE_SYMBOL", () => {
    const md = GOOD.replace(
      "以前要等一项系统检查做完窗口才出现",
      "以前 probe_available() 要读 src/main.rs，那个 `probe` 很慢",
    );
    expect(codesOf(md)).toContain("CODE_SYMBOL");
  });

  it("写了 ### 技术细节 这类小节 → UNKNOWN_SECTION（不再静默丢弃）", () => {
    const md = `${GOOD}\n### 技术细节\n- 这里写的内容以前会被跳过\n`;
    expect(codesOf(md)).toContain("UNKNOWN_SECTION");
  });

  it("只留空标题没有任何条目 → NO_ITEMS + EMPTY_SECTION", () => {
    const md = "## [Unreleased]\n\n### 更新摘要\n断网时打开软件不再卡住，检查更新也不会一直转圈。\n\n### 修复\n";
    const codes = codesOf(md);
    expect(codes).toContain("NO_ITEMS");
    expect(codes).toContain("EMPTY_SECTION");
  });

  it("亮点写了正文完全没有的结论 → 给警告（不拦）", () => {
    const md = replace(
      "- **检查更新不再一直转圈**：断网时顶栏的小圆圈以前会转好几分钟，现在最多等一分钟就告诉你没连上，可以再点一次重试。",
      "- **拖动窗口时光标不再停止闪烁**：透明主题下拖窗也不再闪动，这个结论还没验证过。",
    );
    const result = validate(parseNotes(md));
    expect(result.errors).toEqual([]);
    expect(result.warnings.map((w) => w.code)).toContain("UNBACKED_HIGHLIGHT");
  });
});

describe("CHANGELOG 里的说明注释不能变成条目", () => {
  const commented = `${GOOD}\n<!-- 写法（发版前会硬查）：\n     每条 = 短标题 + 冒号 + 一句话，不写 PowerShell、主线程。 -->\n`;

  it("条目后面的整段注释不会被并进最后一条（真实行号并进过一次 319 字的脏数据）", () => {
    const parsed = parseNotes(commented);
    const last = parsed.sections.at(-1).items.at(-1);
    expect(last.text).toBe("从别的窗口点顶栏不再拖走窗口：现在这一下只把软件切到前台，第二下才开始拖；正常拖动和双击最大化都不受影响。");
    expect(validate(parsed).errors).toEqual([]);
    expect(validate(parsed).warnings.map((w) => w.code)).not.toContain("TECH_TERM");
  });

  it("行尾的行内注释被剥掉，注释前后的正文都保留", () => {
    const md = GOOD.replace("### 修复", "<!-- 这是一句说明 -->\n### 修复").replace(
      "- **连接页的「防火墙」不再长期显示无法检测**：慢一次不代表这台电脑不支持，现在会自动再试一次。",
      "- **连接页的「防火墙」不再长期显示无法检测**：慢一次不代表这台电脑不支持，现在会自动再试一次。<!-- 待核对 -->",
    );
    const item = parseNotes(md).sections.at(-1).items.find((i) => i.text.startsWith("连接页的「防火墙」"));
    expect(item.text).toBe("连接页的「防火墙」不再长期显示无法检测：慢一次不代表这台电脑不支持，现在会自动再试一次。");
  });

  it("剥注释不删行：报错行号仍指向文件里的真实行", () => {
    const md = GOOD.replace(
      "- **断网时检查更新最多等一分钟**：以前顶栏的小圆圈能转好几分钟，现在到点就提示没连上，可以马上重试。",
      "- 这条没有标题，会被判成 UNTITLED_ITEM。",
    ).replace("\n### 修复", "\n<!-- 注释占两行\n     第二行 -->\n### 修复");
    const error = errorsOf(md).find((e) => e.code === "UNTITLED_ITEM");
    expect(md.split("\n")[error.line - 1]).toContain("这条没有标题");
  });
});

describe("发版渲染（renderVersionBlock，release.mjs 走的就是这一步）", () => {
  it("可选更新标语在发版后原样保留，不变成更新条目", () => {
    const source = GOOD.replace("### 更新摘要", "### 更新标语\n连接状态更清楚，更新内容看得见。\n\n### 更新摘要");
    expect(validate(parseNotes(source)).errors).toEqual([]);
    const block = renderVersionBlock(parseNotes(source), "3.1.6", "2026-11-11");
    expect(block).toContain("### 更新标语\n连接状态更清楚，更新内容看得见。");
    expect(validate(parseNotes(block, { stage: "latest" })).errors).toEqual([]);
  });
  it("标题式条目的粗体原样搬进新版本段，不会被剥成纯文本", () => {
    const block = renderVersionBlock(parseNotes(GOOD), "3.1.6", "2026-11-11");
    expect(block).toContain("- **断网时打开软件不再卡住**：");
    expect(block).toContain("- **连接页的「防火墙」不再长期显示无法检测**：");
    expect(block).not.toMatch(/^- 断网时打开软件不再卡住：/m);
    // 渲染出来的段自己也得过同一套规则，否则发版当天就把 main 卡红。
    expect(validate(parseNotes(block, { stage: "latest" })).errors).toEqual([]);
  });

  it("产出新版本段时保留亮点与摘要，且不夹带 git 提交标题", () => {
    const block = renderVersionBlock(parseNotes(GOOD), "3.1.6", "2026-11-11");
    expect(block).toContain("### 亮点");
    expect(block).toContain("### 更新摘要");
    expect(block).toContain("断网时打开软件、检查更新");
    expect(block).not.toMatch(/^- (feat|fix|chg|docs|chore):/m);
    expect(block).not.toContain("版本更新");
    expect(validate(parseNotes(block, { stage: "latest" })).errors).toEqual([]);

    // 完整模拟 release.mjs 的第 4 步：消费旧 Unreleased，同时补回空骨架
    const finalMd = applyRelease(`${GOOD}\n## [3.1.5] - 2026-11-10\n\n### 修复\n- 旧版条目\n`, block);
    expect(finalMd).toContain("## [Unreleased]");
    expect(finalMd.indexOf("## [3.1.6]")).toBeLessThan(finalMd.indexOf("## [3.1.5]"));
    expect(finalMd).toContain("旧版条目");
    expect(validate(parseNotes(finalMd, { stage: "latest" })).errors).toEqual([]);
  });
});

describe("发版后 [Unreleased] 骨架必须自动重建（v3.2.2 踩过的坑）", () => {
  const blockFor = (version) => renderVersionBlock(parseNotes(GOOD), version, "2026-11-11");
  const BASE = `# Changelog\n\n格式参考 Keep a Changelog。\n\n${GOOD}\n## [3.1.5] - 2026-11-10\n\n### 修复\n- 旧版条目\n`;

  it("旧条目搬进新版本段后，文件里重新长出一个空的 [Unreleased] 且排在新版本段之前", () => {
    const md = applyRelease(BASE, blockFor("3.1.6"));
    expect(md.match(/^##\s+\[Unreleased\]/gm)).toHaveLength(1);
    // 骨架必须是空的：旧条目一条都不许留在 Unreleased 段里
    const unreleased = md.slice(
      md.indexOf("## [Unreleased]"),
      md.indexOf("## [3.1.6]"),
    );
    expect(unreleased).not.toContain("断网时打开软件不再卡住");
    expect(unreleased).toContain("<!--");
  });

  it("历史版本段与文件头原样保留，不被骨架顶掉", () => {
    const md = applyRelease(BASE, blockFor("3.1.6"));
    expect(md.startsWith("# Changelog\n")).toBe(true);
    expect(md).toContain("## [3.1.5] - 2026-11-10");
    expect(md).toContain("旧版条目");
    expect(md.indexOf("## [Unreleased]")).toBeLessThan(md.indexOf("## [3.1.6]"));
    expect(md.indexOf("## [3.1.6]")).toBeLessThan(md.indexOf("## [3.1.5]"));
  });

  it("连着发两版不会叠出两个 [Unreleased] 或两份写法注释", () => {
    const first = applyRelease(BASE, blockFor("3.1.6"));
    // 第二次发版时，上一轮重建的骨架已经在文件里，必须被消费掉再重建
    const second = applyRelease(first, blockFor("3.1.7"));
    expect(second.match(/^##\s+\[Unreleased\]/gm)).toHaveLength(1);
    expect(second.match(/<!-- 写法/g)).toHaveLength(1);
    expect(second.indexOf("## [3.1.7]")).toBeLessThan(second.indexOf("## [3.1.6]"));
    expect(checkReleaseShape(second, "3.1.7")).toBeNull();
  });

  it("骨架缺失 / 重复 / 顺序颠倒都会被 checkReleaseShape 拦下（这三条是上面几条的牙齿）", () => {
    const ok = applyRelease(BASE, blockFor("3.1.6"));
    expect(checkReleaseShape(ok, "3.1.6")).toBeNull();
    expect(checkReleaseShape(ok.replace(/## \[Unreleased\]/, ""), "3.1.6")).toMatch(/恰好有 1 个/);
    expect(checkReleaseShape(`${ok}\n## [Unreleased]\n`, "3.1.6")).toMatch(/恰好有 1 个/);
    expect(checkReleaseShape("## [Unreleased]\n\n## [9.9.9] - 2026-01-01\n", "3.1.6")).toMatch(
      /找不到 ## \[3\.1\.6\]/,
    );
    expect(
      checkReleaseShape("## [3.1.6] - 2026-11-11\n\n## [Unreleased]\n", "3.1.6"),
    ).toMatch(/必须排在新版本段/);
  });

  it("真实 CHANGELOG.md 里的骨架与脚本常量逐字一致（防止只改一处）", () => {
    const real = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf-8")
      .replace(/\r\n/g, "\n");
    expect(real.match(/^##\s+\[Unreleased\]/gm)).toHaveLength(1);
    const realComment = real.match(/<!--[\s\S]*?-->/)?.[0];
    const templateComment = UNRELEASED_TEMPLATE.match(/<!--[\s\S]*?-->/)?.[0];
    expect(realComment).toBe(templateComment);
  });
});

describe("CLI 退出码", () => {
  it("坏文案让进程退出码非 0，并在输出里给行号和改写建议", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ccb-notes-"));
    const file = path.join(dir, "CHANGELOG.md");
    const bad = GOOD.replace(
      "断网时打开软件、检查更新和连接页面都不再长时间卡住；从别的窗口点一下顶栏，窗口也不会跟着鼠标跑。",
      "v3.1.6 版本更新",
    );
    writeFileSync(file, bad, "utf-8");
    const script = fileURLToPath(new URL("./check-release-notes.mjs", import.meta.url));
    let output = "";
    let failed = false;
    try {
      execFileSync(process.execPath, [script, "--file", file], {
        encoding: "utf-8", stdio: "pipe",
      });
    } catch (e) {
      failed = true;
      output = `${e.stdout || ""}${e.stderr || ""}`;
    }
    rmSync(dir, { recursive: true, force: true });
    expect(failed).toBe(true);
    expect(output).toContain("PLACEHOLDER_SUMMARY");
    expect(output).toContain("CHANGELOG.md:");
    expect(output).toContain("→");
    // 这条要 spawn 一个 node 子进程（冷启动几百毫秒），5 秒默认值在并行高负载下不够稳；
    // 与 stablePermission / release 的 e2e 统一按 60 秒算。
  }, 60000);
});

describe("发版日志强化门禁（只对 [Unreleased] 生效，不回溯判红历史段）", () => {
  const NO_USER = "- **防火墙规则匹配精度提升**：规则匹配更贴合实际配置。";

  it("修复类条目缺「以前/现在」→ NO_COMPARISON；同样的话放进「新增」就豁免", () => {
    const fixMd = replace(WALL, NO_USER);
    expect(codesOf(fixMd)).toContain("NO_COMPARISON");
    const addMd = GOOD.replace("### 修复", "### 新增").replace(WALL, NO_USER);
    expect(codesOf(addMd)).not.toContain("NO_COMPARISON");
  });

  it("已发布段不按新规则回溯判红（strict 只认 [Unreleased]）", () => {
    const latest = GOOD.replace("## [Unreleased]", "## [3.5.0] - 2026-12-07").replace(WALL, NO_USER);
    expect(codesOf(latest, "latest")).not.toContain("NO_COMPARISON");
  });

  it("单节超过 15 条硬拦，超过 12 条只提醒", () => {
    const many = (n) => Array.from({ length: n }, (_, i) =>
      `- **修复第 ${i + 1} 项**：以前会出问题，现在都好了`).join("\n");
    const r13 = validate(parseNotes(GOOD.replace(/### 修复[\s\S]*$/, `### 修复\n${many(13)}\n`)));
    expect(r13.errors.map((e) => e.code)).not.toContain("TOO_MANY_ITEMS");
    expect(r13.warnings.map((w) => w.code)).toContain("MANY_ITEMS");
    const r16 = validate(parseNotes(GOOD.replace(/### 修复[\s\S]*$/, `### 修复\n${many(16)}\n`)));
    expect(r16.errors.map((e) => e.code)).toContain("TOO_MANY_ITEMS");
  });

  it("分号 / 多项列举的长条目 → POSSIBLY_MULTI_EVENT 提醒（不拦）", () => {
    const multi = replace(WALL,
      "- **防火墙和更新的老毛病都好了**：以前防火墙判定很慢、更新检查一直转圈、关闭窗口还卡住、重连也要等很久；现在这些都快了。");
    const r = validate(parseNotes(multi));
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toContain("POSSIBLY_MULTI_EVENT");
  });
});
