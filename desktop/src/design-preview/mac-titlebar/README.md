# macOS 顶栏交互设计稿

对应 `design/2026-12-15-mac顶栏-原生红绿灯-设计稿.html`，复用当前 Header、SideNav、ConnectTab、终端标签栏、窗格、分屏 hooks 和正式 CSS。

在 `desktop` 目录运行 `node scripts/build-mac-titlebar-preview.mjs`，生成 `design/2026-12-16-mac顶栏-真实UI-一比一交互稿.html`。文件内嵌脚本、样式、图标与字体，可以直接离线打开。

运行 `node scripts/check-mac-titlebar-preview.mjs` 使用本机 Edge 验证布局尺寸、红绿灯保留区、侧栏折叠、主题、终端标签、分屏以及两种全屏状态。截图保存在 design 目录。

预览覆盖连接页与终端。连接状态使用本地示例，服务开关只更改示例状态。终端支持本地输入回显和 pwd、whoami、clear、help，其余命令只返回预览提示。文件管理、设置、安全、日志与对话页均不在本稿交互范围。

原生红绿灯、最小化、关闭、缩放、窗口平铺和全屏使用浏览器模拟，未接入 AppKit。双击顶栏采用缩放示例，真实版本应遵循系统设置。终端侧栏保留当前生产 UI 的 300px，在窄窗口下为 280px，连接页为 200px，折叠后均为 56px。

设计稿使用独立构建入口和构建时 IPC 替换，不修改正式 UI 或 Rust。
