import { build } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const built = await build({ configFile: false, root: desktop, plugins: [react(), tailwindcss()],
  build: { write: false, target: "esnext", modulePreload: false, cssCodeSplit: false,
    rollupOptions: { input: path.join(desktop, "src/design-preview/terminal-history.tsx"), output: { inlineDynamicImports: true } } },
});
const output = (Array.isArray(built) ? built[0] : built).output;
const js = output.find(file => file.type === "chunk" && file.isEntry).code.replaceAll("</script", "<\\/script");
const css = output.filter(file => file.type === "asset" && file.fileName.endsWith(".css")).map(file => file.source).join("\n");
const target = path.resolve(desktop, "../design/终端会话记录-正式组件验收-2026-12-04.html");
await writeFile(target, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>终端会话记录 · 正式组件验收</title><style>' + css + '</style></head><body><div id="root"></div><script type="module">' + js + '</script></body></html>', "utf8");
console.log(target);
