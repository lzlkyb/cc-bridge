import { build } from "vite";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const result = await build({
  root: desktop,
  configFile: path.join(desktop, "ssh-import-preview.config.ts"),
  build: { write: false },
});
const output = (Array.isArray(result) ? result[0] : result).output;
const icon = `data:image/png;base64,${(await readFile(path.join(desktop, "public/icon.png"))).toString("base64")}`;
const js = output
  .find(item => item.type === "chunk" && item.isEntry)
  .code.replaceAll("/icon.png", icon)
  .replaceAll("</script", "<\\/script");
const css = output
  .filter(item => item.type === "asset" && item.fileName.endsWith(".css"))
  .map(item => item.source)
  .join("\n");

const target = path.resolve(desktop, process.argv[2] || "../.impeccable/review/ssh-import/preview.html");
await mkdir(path.dirname(target), { recursive: true });
await writeFile(
  target,
  `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CC Bridge · 导入向导</title><link rel="icon" href="${icon}"><style>${css}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`,
  "utf8",
);
console.log(target);
