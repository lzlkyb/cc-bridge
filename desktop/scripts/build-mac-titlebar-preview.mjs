import { build, normalizePath } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const preview = path.join(root, 'src/design-preview/mac-titlebar');
const built = await build({ configFile: false, root, plugins: [react(), tailwindcss(), {
  name: 'isolated-mac-titlebar-preview', enforce: 'pre',
  resolveId(source, importer) {
    if (source.endsWith('/lib/tauri') || source === './tauri' && importer?.replaceAll('\\', '/').includes('/src/lib/')) return normalizePath(path.join(preview, 'fixture.ts'));
    if (source.endsWith('/contexts/UpdateContext')) return normalizePath(path.join(root, 'src/design-preview/quick-connect/mock-update.ts'));
    if (source === '@tauri-apps/api/window') return normalizePath(path.join(root, 'src/design-preview/quick-connect/mock-window.ts'));
    if (source.endsWith('/TitleBarControls')) return normalizePath(path.join(preview, 'WindowControls.tsx'));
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
const target = path.resolve(root, '../design/2026-12-16-mac顶栏-真实UI-一比一交互稿.html');
await writeFile(target, `<!doctype html><html lang='zh-CN'><head><meta charset='UTF-8'><meta name='viewport' content='width=device-width,initial-scale=1'><meta name='description' content='CC Bridge 当前组件与 macOS 原生红绿灯方案的等比例交互预览'><title>CC Bridge · macOS 顶栏交互设计稿</title><link rel='icon' href='${icon}'><style>${css}</style></head><body><div id='root'></div><script type='module'>${js}</script></body></html>`, 'utf8');
console.log(target);
