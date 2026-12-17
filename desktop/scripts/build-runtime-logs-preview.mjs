import { build, normalizePath } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * 把运行日志弹窗的真实组件打成单文件 HTML 稿（内联 JS/CSS，双击可看）。
 * 只在设计预览目录里把 `lib/tauri` 换成固定示例数据的 fixture，不触碰正式入口。
 */
const root = fileURLToPath(new URL('../', import.meta.url));
const preview = path.join(root, 'src/design-preview/runtime-logs');
const built = await build({ configFile: false, root, plugins: [react(), tailwindcss(), {
  name: 'runtime-logs-preview-fixture', enforce: 'pre',
  resolveId(source) {
    if (source.endsWith('/lib/tauri')) return normalizePath(path.join(preview, 'fixture.ts'));
  },
}], build: { write: false, target: 'esnext', modulePreload: false, cssCodeSplit: false,
  rollupOptions: { input: path.join(preview, 'main.tsx'), output: { inlineDynamicImports: true } } } });
const output = (Array.isArray(built) ? built[0] : built).output;
const icon = `data:image/png;base64,${(await readFile(path.join(root, 'public/icon.png'))).toString('base64')}`;
let js = output.find(file => file.type === 'chunk' && file.isEntry).code.replaceAll('/icon.png', icon).replaceAll('</script', '<' + String.fromCharCode(92) + '/script');
let css = output.filter(file => file.type === 'asset' && file.fileName.endsWith('.css')).map(file => file.source).join('\n');
for (const asset of output.filter(file => file.type === 'asset' && /\.(ttf|woff2?|png|svg)$/.test(file.fileName))) {
  const ext = path.extname(asset.fileName).slice(1);
  const mime = { ttf: 'font/ttf', woff: 'font/woff', woff2: 'font/woff2', png: 'image/png', svg: 'image/svg+xml' }[ext];
  const uri = `data:${mime};base64,${Buffer.from(asset.source).toString('base64')}`;
  css = css.replaceAll(`/${asset.fileName}`, uri); js = js.replaceAll(`/${asset.fileName}`, uri);
}
const target = path.resolve(root, '../design/2026-12-17-运行日志弹窗-设计稿.html');
await writeFile(target, `<!doctype html><html lang='zh-CN'><head><meta charset='UTF-8'><meta name='viewport' content='width=device-width,initial-scale=1'><meta name='description' content='CC Bridge 设置›存储与维护：运行日志弹窗真实组件预览'><title>CC Bridge · 运行日志弹窗</title><link rel='icon' href='${icon}'><style>${css}</style></head><body><div id='root'></div><script type='module'>${js}</script></body></html>`, 'utf8');
console.log(target);
