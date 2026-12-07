// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";

const SRC = (() => {
  for (const rel of ["./appearance.css", "../appearance.css"]) {
    const url = new URL(rel, import.meta.url);
    if (existsSync(url)) return new URL("./", url);
  }
  throw new Error("找不到外观样式目录");
})();
const read = (path: string) => readFileSync(new URL(path, SRC), "utf8");
const classic = parse(read("classic-appearance.css"));
const boot = parse(read("../index.html").match(/<style>([\s\S]*?)<\/style>/)![1]);

function declarations(sheet: ReturnType<typeof parse>, selector: string) {
  const values: Record<string, string> = {};
  sheet.walkRules(selector, rule => {
    rule.walkDecls(decl => { values[decl.prop] = decl.value; });
  });
  return values;
}

describe("经典主题集成契约", () => {
  it("通过共享外观入口加载，页面懒加载时不遗漏", () => {
    expect(read("appearance.css")).toMatch(/^@import "\.\/classic-appearance\.css";/);
  });

  it("新面料只作用于经典主题或经典预览缩略图", () => {
    classic.walkRules(rule => {
      // Nested component rules inherit their outer theme boundary.
      if (rule.parent?.type === "rule") return;
      for (const selector of rule.selectors) {
        expect(selector.startsWith('html[data-ui-style="classic"]') ||
          selector.startsWith('html.dark[data-ui-style="classic"]') ||
          selector.startsWith(".appearance-specimen.classic")).toBe(true);
      }
    });
  });

  it.each([false, true])("首帧和正式侧栏、状态卡及卡片深度同步（深色 %s）", dark => {
    const suffix = (dark ? ".dark" : "") + '[data-ui-style="classic"]';
    const live = declarations(classic, "html" + suffix);
    const initial = declarations(boot, ":root" + suffix);
    for (const [first, loaded] of [
      ["--sk-classic-side", "--classic-shell"],
      ["--sk-classic-status", "--classic-status"],
      ["--sk-classic-depth", "--classic-depth"],
    ]) {
      expect(initial[first].replace(/\s/g, "")).toBe(live[loaded].replace(/\s/g, ""));
    }
  });
});
