import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const desktop = fileURLToPath(new URL('../', import.meta.url));
const dir = path.join(desktop, 'src/design-preview/mobile-bridge');
const local = name => path.join(desktop, 'src/design-preview/quick-connect', name).replaceAll('\\', '/');
// --live：构建「正式组件自检页」（production.tsx），而不是设计稿（main.tsx）。
const live = process.argv.includes('--live');
const outAt = process.argv.indexOf('--out');
const version = JSON.parse(await readFile(path.join(desktop, 'package.json'), 'utf8')).version;
const result = await build({ configFile: false, root: desktop, define: { __MOBILE_PREVIEW_VERSION__: JSON.stringify(version) }, plugins: [react(), tailwindcss(), {
  name: 'isolated-mobile-preview', enforce: 'pre', resolveId(source, importer) {
    // All native operations use the existing isolated fixture, never desktop IPC.
    // `lib/` 里的模块是从同目录引它的（'./tauri'），也要换掉：看导入方是不是 lib/ 目录下的文件。
    const fromLib = /[\\/]lib[\\/][^\\/]*$/.test(importer ?? '');
    if (source.endsWith('/lib/tauri') || (source === './tauri' && fromLib)) return live ? path.join(dir, 'ipc-mock.ts').replaceAll('\\', '/') : local('mock.ts');
    if (source.endsWith('/contexts/UpdateContext')) return local('mock-update.ts');
    if (source === '@tauri-apps/api/window') return path.join(dir, 'mock-window.ts');
  },
}], build: { write: false, target: 'esnext', modulePreload: false, cssCodeSplit: false,
  rollupOptions: { input: path.join(dir, live ? 'production.tsx' : 'main.tsx'), output: { inlineDynamicImports: true } } } });
const output = (Array.isArray(result) ? result[0] : result).output;
const icon = `data:image/png;base64,${(await readFile(path.join(desktop, 'public/icon.png'))).toString('base64')}`;
const js = output.find(x => x.type === 'chunk' && x.isEntry).code.replaceAll('/icon.png', icon).replaceAll('</script', '<\\/script');
const css = output.filter(x => x.type === 'asset' && x.fileName.endsWith('.css')).map(x => x.source).join('\n');
const defaultTarget = `../design/手机扫码连桥-${live ? '正式组件自检' : '1比1-交互稿'}-2026-12-05.html`;
const target = outAt > -1 ? path.resolve(process.argv[outAt + 1]) : path.resolve(desktop, defaultTarget);
const title = live ? 'CC Bridge · 手机连接 · 正式组件自检' : 'CC Bridge · 手机连接 · 最新 UI 一比一交互稿';
await writeFile(target, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="icon" href="${icon}"><link rel="apple-touch-icon" href="${icon}"><style>${css}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`, 'utf8');
console.log(target);
