import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * 导入向导截图稿的专用构建配置。
 *
 * 🔴 必须专用、不能复用主 `vite.config.ts`：主配置带 Tauri 开发服务器与 IPC 适配，
 * 用它构建预览稿会把真实 IPC 通道打进去。这里只跑组件本身，不发任何后端调用。
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { host: "127.0.0.1", port: 1437, strictPort: true },
  build: {
    target: "esnext",
    modulePreload: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: "ssh-import-preview.html",
      output: { inlineDynamicImports: true },
    },
  },
});
