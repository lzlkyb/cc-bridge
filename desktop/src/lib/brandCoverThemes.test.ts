// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const coverCss = readFileSync(new URL("../components/ui/brand-cover.css", import.meta.url), "utf8");
const updateCss = readFileSync(new URL("../components/update/update-dialog.css", import.meta.url), "utf8");

it.each([
  ["浅色经典", ":root", "--classic-inset"],
  ["浅色柔光玻璃", ':root[data-ui-style="glass"]', "linear-gradient"],
  ["深色经典", ":root.dark", "--classic-status"],
  ["深色柔光玻璃", ':root.dark[data-ui-style="glass"]', "linear-gradient"],
])("%s 为共用封面提供对应的背景", (_name, selector, surface) => {
  const rule = coverCss.split(selector + " {")[1]?.split("}")[0];
  const background = rule?.match(/--brand-cover-surface:\s*([^;]+);/)?.[1];
  expect(background).toContain(surface);
  expect(coverCss).toContain("background: var(--brand-cover-surface);");
  expect(coverCss).toContain("color: var(--brand-cover-ink);");
});

it("窄窗关闭按钮位于封面上，字色、悬停和焦点色都跟随封面", () => {
  const narrow = updateCss.split("@media(max-width:580px) {")[1];
  expect(narrow).toMatch(/\.update-close \{[^}]*color:var\(--brand-cover-muted\);/);
  expect(narrow).toMatch(/\.update-close:hover \{[^}]*color:var\(--brand-cover-ink\);/);
  expect(narrow).toMatch(/\.update-close:focus-visible \{[^}]*outline-color:var\(--brand-cover-accent\);/);
});
