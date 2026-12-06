# 手机连接：移动端 UI 实施与验收

## 实施范围

将已确认的紧凑、自适应手机设计接入正式手机网页。正式页面位于 desktop/src-tauri/mobile/web/，仍由 Rust 编译内嵌并一次返回，不增加手机端框架或运行时依赖。

- 顶栏、浏览器图标和添加到主屏幕图标统一使用 desktop/public/icon.png。功能图标沿用桌面 SVG 线条体系。
- 配对确认、会话首页、审批、当前连接和退出确认按可用视口排版；支持系统深浅色、短屏、横屏和安全区。
- 仅会话列表、消息列表和可能超长的审批详情列表滚动。顶栏、搜索筛选和审批操作固定在对应页面内。
- 会话首页支持按名称、服务器、目录搜索，以及全部、待审批、进行中筛选。轮询保留搜索输入节点、焦点和列表位置。
- 会话记录与审批分开展示。新记录到达时保留阅读位置，点击提示才滚到最新内容。
- 审批展示真实上报内容、服务器和工作目录，可复制操作内容；提交中、离线、只读时禁止重复或越权提交。长错误放入详情列表，操作按钮保持可见。
- 审批完成后保留本次操作内容。观察到电脑恢复工作、随后出现新请求，或上报内容发生变化后，允许处理新的请求；不虚构后端并未提供的审批请求编号。
- 连接管理展示真实电脑和设备信息，保留原有局域网交接接口。直连失败可重试或继续使用外网；退出前二次确认，支持焦点约束、Esc 取消和返回退出按钮。

保留原有配对、令牌、鉴权、状态轮询、增量转录、审批和交接 API。正式源文件没有加入示例会话、固定命令或模拟传输；core.js 未修改。

## 代码位置

| 文件 | 本次作用 |
| --- | --- |
| desktop/src-tauri/mobile/web/index.html | 引入真实 favicon 和主屏幕图标 |
| desktop/src-tauri/mobile/web/app.css | 紧凑视口布局、局部滚动、深浅色、横屏及短屏适配 |
| desktop/src-tauri/mobile/web/app.js | 正式页面结构、搜索筛选、审批视图、阅读位置和退出确认 |
| desktop/src-tauri/src/mobile/web.rs | 品牌图片内联与打包断言 |
| desktop/src/lib/mobileWeb.test.ts | 真正执行正式脚本的 DOM 与交互回归测试 |
| desktop/src/lib/jsdom.d.ts、desktop/src/vite-env.d.ts | 测试所需的 Event 和 base64 读取类型 |
| desktop/scripts/check-mobile-web.mjs | 加载正式资源的浏览器验收与隔离模拟接口预览 |

## 本轮验证

- 手机相关单测：3 个文件、77 项通过。其中正式页面脚本测试 34 项。
- 完整前端门禁 npm run check 通过：组件体量、ESLint、TypeScript 和 284 个测试文件中的 2837 项用例通过。
- 浏览器：11 组交互检查通过，没有页面脚本异常、意外外部请求或布局边界问题。
- 尺寸：320×568、360×640、375×667、390×844、430×932、667×375、844×390，均覆盖深浅色。
- 布局包含：配对、长名称会话、记录、长审批内容、长错误、连接管理、退出确认及离线管理；另检查键盘缩小视口、空会话、设备撤销、无法连接和配对过期。
- 首轮发现 320×568 离线连接页退出按钮被裁切，扩大紧凑布局适用高度后，确认轮通过。
- TypeScript 与 Vite 生产构建通过。Vite 仍提示现有大体积 chunk，本次没有扩大范围重构桌面打包。
- Rust 页面打包的两项定向测试通过。
- 完整 Rust 门禁 npm run check:rust 通过：格式检查、Clippy 严格检查通过；库测试 1723 项、主程序测试 4 项、集成测试 4 项通过，合计 1731 项通过，30 项按原有环境要求跳过。

浏览器报告与截图保存在 .impeccable/review/mobile-production/。该浏览器验收加载正式 index.html、app.css、core.js、app.js，并注入独立模拟 API；它不代表真实隧道、SSH 或手机硬件联调。

## 复现方式

在 desktop 目录执行：

    npx vitest run src/lib/mobileWeb.test.ts src/lib/mobileBridge.test.ts src/lib/mobileApproval.test.ts
    npm run vite:build
    node scripts/check-mobile-web.mjs

浏览器脚本使用已有 Playwright 模块和 Edge，可用 CCB_PLAYWRIGHT_MODULE、CCB_BROWSER 指定路径，不自动安装依赖。

交互预览：

    node scripts/check-mobile-web.mjs --serve

默认 http://127.0.0.1:59117/，仅绑定本机。可用 scenario=pair、connected、readonly、empty、long、messages、revoked、unreachable、expired、handofffail 查看相应场景。此服务是评审工具，不是实际手机连接入口。

## 生效与验收边界

手机资源由 include_str! / include_bytes! 在编译期嵌入。只刷新已安装旧版本提供的手机页面，不会自动装载工作区内的新源文件；需要使用重新编译的桌面程序。

本轮未生成安装包、未安装或发布版本，未操作真实手机连接，也未重做已有后端协议验收。正式程序的扫码、外网/直连切换和真实 SSH 审批仍需用新版程序真机联调。
