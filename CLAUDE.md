# cc-bridge 项目开发规则

> 本地 MCP 文件桥接桌面应用（纯 Rust + Tauri 2 后端 / React + TS 前端）。
> 规则对标 PastePanda，适配 cc-bridge 的真实技术栈与目录结构。

## 1. 先出方案再动手
修改代码前先出方案让用户确认，涉及取舍时提供 2-3 个方案对比（含优缺点），让用户选择。复杂任务先进 Plan Mode 规划再执行。

## 2. 版本号只有一个真源：Cargo.toml

- **真源**：`desktop/src-tauri/Cargo.toml` 的 `version`。
- `desktop/src-tauri/tauri.conf.json` 与 `desktop/package.json` 的 `version` 由 `desktop/scripts/sync-version.mjs` 在 `predev` / `prebuild` 自动同步，**禁止手改这两处**——手改会被脚本覆盖，还会造成"改了这两处就齐了"的错觉。
- `desktop/src-tauri/Cargo.lock` 里的 `cc-bridge-desktop` 版本由 cargo 自动更新，**不要手改**。
- **发版只走 `npm run release`**（见「发版流程」），它 bump 真源一处并触发同步。

**不要因为改了代码就跳版本号**（历史教训：2026-07-13 一次会话里因为一个 bug 修复加一个小功能就跳了两次版本号，两次都没打包、没发布，版本号变成了噪声）。

**日常改动（bug 修复、加小功能）的正确做法**：不动任何版本文件，只把变更条目追加到 `CHANGELOG.md` 顶部的 `## [Unreleased]` 分区（没有则新建，按 新增/变更/修复 分类）。

**什么时候才递增版本号**：仅当用户明确说 **"tag"** 或 **"打tag"** 时（见「发版流程」）。在这之前，无论经历多少次修复/新增功能，版本文件都保持原样不动。

## 3. 构建 exe / 安装包前要询问用户
用户确认后才在 `desktop/` 目录执行 `npm run build`（= `tauri build`，产出 `cc-bridge-desktop.exe` + NSIS 安装包）。构建前先 `taskkill //F //IM cc-bridge-desktop.exe` 结束占用进程。

## 4. 改动 UI 要先出 HTML 设计稿
涉及界面变更时，先生成 HTML 设计稿让用户确认效果，再改代码。设计稿放 `design/`（见规则 13）。

正式界面和设计稿都须遵守 [AGENTS.md](AGENTS.md) 的视觉规范，禁止使用单侧彩色强调线。

## 5. 等用户说「提交」再 commit
不要自动 `git commit`。等用户明确说"提交"或"commit"再操作。CI 分支为 `main`。

## 6. 预览测试用 Tauri dev 后台运行
在 `desktop/` 目录下启动，独立窗口后台运行，支持 Vite HMR 热更新，不阻塞主终端：
```powershell
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd desktop; npm run dev" -WindowStyle Minimized
```

🔴 **跑 dev 前必须先关掉安装版**（`D:\soft\cc-bridge\cc-bridge-desktop.exe`）：`tauri-plugin-single-instance` 无条件注册（`main.rs:372`），安装版持锁会让 dev 秒退。启动失败先查这个，不是配置问题。

## 7. 方案设计需考虑代码架构
模块化、可维护性、扩展性，遵循项目已有的分层架构。

**前端组件体量限制**（硬性规则，**已由机器执行**）：

门禁在 `desktop/scripts/check-component-size.mjs`，跑在 pre-push 钩子与 CI 的 frontend job 里。
两个指标，扫 `src/components/**` 与 `src/hooks/**`：

- **行数 ≤ 300**，且**同时管 `.tsx` 与 `.ts`**。只管 `.tsx` 的话复杂度会直接搬家到 hooks 里
  躲计数器——本仓库就出过：2026-09-02 把 621 行的 `SshTerminal.tsx` 拆成 115 行 +
  一个 513 行的 `useSshTerminalSession.ts`，当时声称“符合规则 7”，实际只是换了扩展名。
- **单文件里 `useState` + `useEffect` 总数 ≤ 8**。这个比行数准：100 行 JSX 与
  100 行异步状态逻辑的阅读成本差一个数量级。真实事故：`SshFileBrowser` 曾有 10 个 useState
  \+ 4 个 useEffect，新加的一个回写 effect 撞上“切连接时组件不重挂”，把 A 连接的目录
  存成了 B 的。300 行那条线拦不住它。

**存量超标清单不再写在本文件里**（旧名单只登了 1 个、行数还过期，实际有 10 个）。
唯一真相是脚本里的 `BASELINE`，采用**棘轮**：存量文件只允许变小不允许变大，
新文件必须直接合规；改小了脚本会提醒你把基线跟着调低。

- 拆分思路：复杂状态逻辑 → `hooks/useXxx.ts`，独立 UI 区块 → 子组件，纯计算 → `lib/`。
- 新增功能时，若目标文件接近上限，默认新建文件而非追加。

**ESLint**（`desktop/eslint.config.mjs`，同样进钩子与 CI）：上它的唯一理由是 `react-hooks`
那两条规则（`rules-of-hooks` / `exhaustive-deps`）——依赖数组不全导致的“闭包拿陈旧值”
**tsc 完全看不出来**。故意不开格式类规则（项目没用 Prettier，现在加会凭空改动整个仓库）。
存量违规记在 `eslint-suppressions.json`（ESLint 9 内置机制，同样是棘轮）；
修好后跑 `npm run lint:prune` 收紧基线。

**Rust 后端规则**：
- 提交前在 `desktop/src-tauri/` 下跑这三条，保持零警告：
  ```bash
  cargo fmt --check
  cargo clippy --all-targets --no-default-features -- -D warnings
  cargo test --no-default-features     # 裸跑 cargo test 会崩 0xc0000139
  ```
  `--no-default-features` 与 `--all-targets` 不是可选项：漏了会漏编译另一半代码路径。
  **三项都已进 pre-push 钩子，不再靠记性**（以前只在 tag 触发的 macOS job 里跑 clippy，
  于是可以连着 push 十次都不知道有警告）。
- 新增 MCP 工具（注册表数据驱动，2026-07-14 起，见 `proposals/handwritten_dispatch_refactor_rfc.md`，已落地）：在 `src/mcp/tools/xxx.rs` 写 `handle()` + 给 `XxxArgs` 加 `#[derive(ToolSchema)]`（schema 自动生成，不再手写）→ 在 `tools/mod.rs` 声明 `pub mod xxx;` → 在 `mcp/tools/registry.rs` 的 `all_tools()` 里加一行 `register_tool!(xxx, XxxArgs, "描述", is_write)`。`http.rs` 的 `dispatch_tool`/`get_tool_definitions` 已改为遍历注册表，**新增工具不再需要改这两个函数**。README 工具表同步更新；**数量以 `mcp/tools/registry.rs` 里 `register_tool!` 的条数为准**（现 24 个，不在此处维护清单）。
- **安全模块不得放松**：路径白名单校验（`security/path.rs` 的 `canonicalize` + 祖先遍历）、Bearer token 常量时间比较、限流，任何改动都不能削弱这些约束，且要保留被拒时附带白名单的错误提示。

## 8. 方案设计需考虑性能
内存占用、二进制体积（体积预算红线：安装包 ≤ 20MB；v2.10.0 实测 NSIS 6MB，仍是卖点，引依赖前先评估增量、不无谓膨胀）、前端加载速度、轮询频率（状态 5s / 审计 10s；窗口不可见时必须停轮询，统一用 `useAppHidden` + `refetchInterval: false`，不要自己起 `setInterval` 轮询）。

### 8.1 常驻循环 / 后台任务的硬性检查项（每新增一个就过一遍）

> 为何把这条写成检查项：本规则（“要考虑性能”）一直在，但同一类“热循环烧满一个核”
> 的缺陷**已经发生两次**：L1（Windows，ip_watch 把 WSAEFAULT 当成事件，实测 101.3% 单核）与
> 2026-08-05 的 mac 版（消费端 `let _ = rx.recv().await` 丢掉“通道已关闭”，mac 版自首发就在烧）。
> 笼统地写“考虑性能”拦不住它，必须逐条问。

新增或修改任何 `loop` / 周期任务 / 事件消费循环时，**逐条回答**：

1. **让出点在哪里？** 必须能指出 `sleep` / `interval().tick()` / 阻塞系统调用 / 有界的 IO
   其中一个。“循环里有 `.await`” **不算**——`await` 一个立即完成的 future 等于没让出。
2. **如果生产端异常，这个循环会变成什么？** 把“通道关闭 / 返回错误 / 立即返回”当成
   **必然会发生**的情形去推一遍，而不是当成异常。
3. **“流已结束”的信号有没有被处理？** 禁止 `let _ = rx.recv().await`。`None` / `Err` /
   `Ok(None)` 必须显式分支。特别注意：`timeout(d, fut).await.is_ok()` 对
   **已关闭的通道是 `Ok(None)` → `is_ok()` 为真**，这不是“还有事件”。
4. **每轮的单次成本是多少？** 系统调用、锁、子进程、网卡/目录枚举各几次？
   频率 × 单次成本要能口头算出来。
5. **有没有兜底上限？** 吸收/重试/合并类循环必须有 `MAX_*` 或退避，
   使“生产端发疯”时最坏退化成固定频率，而不是无上限。
6. **平台分支那一半怎么验？** 本机只有 Windows。写了 `cfg(not(windows))` 就必须回答：
   它在 mac 上的行为靠什么保证（CI 测试 / 代码契约注释 / 真机）——**不能靠“看着对”**。

### 8.2 空实现（no-op）必须写明对调用方的契约

“本平台不支持，空函数就行”是陷阱。**接过一个资源然后什么都不做的空实现，代价不在它自己
那一行，而在别的文件里**——`ip_watch::spawn(_tx)` 一进函数就 drop 掉 sender，而后果是
`main.rs` 里一个热循环，中间没有任何类型系统约束。

因此：空实现处**必须写注释说明调用方需要怎么处理**（而不只在调用方写），并优先
还回“同步返回值”而不是“默默吃掉资源”（对比：`firewall::query_firewall_state` 返回一个
值、`query_diagnosis` 返回 `None`——这两个空实现就不会出同类问题）。

### 8.3 “能用”不等于“建立起来了”

mac 上地址变化的托盘提示与通知曾经“能用”，**仅仅因为那个热循环在以 100% CPU 转**——
修掉空转后它立刻就露馅了。修性能问题时必须问：**此前靠这个浪费支撑的功能有哪些？**
否则修了 CPU 会默默弄丢功能。

### 8.4 MCP 工具的返回值也是性能指标（上下文消耗）

方案见 **`docs/上下文消耗优化方案-2026-10-22.md`**（该文档 §九 与本节的五条同源）。
⚠️ 本文件与那份文档都已入库，**改一处必须同步另一处**——两边说法不一致时，开发规则以本节为准。

背景量级：**1801 条带 `resultBytes` 的记录合计 9.05MB ≈ 264 万 tokens**，25 次调用（1.4%）
吃掉 53%。⚠️ 日志 3092 行里只有 1801 行带该字段，**次数/字节/平均值必须同源**（见第 5 条）。

1. **新增/修改任何返回列表、文件内容、命令输出的工具时，先问「最坏一次会返回多少字节」**，
   并给出上限（默认值 + 可调参数）。上限按**序列化后的结果文本**算，压在 **50,000 字符以内**
   （约 5 万字符是客户端**落盘**线：2026-10-23 同版本两次实测一致——49,823 字符原样内联；52,116B 文件
   只收到前 **2KB 预览**，落盘文件虽完整但模型当轮看不到，要它自己再 Read 一次；≥78,060 直接报错。
   所以不能算「内容不丢」。门槛算的是结果文本、不是 payload，JSON 转义会把 60KB stdout 撑到 71.9KB）。
   实践取值 **32KB（序列化后的 UTF-8 字节）**、封顶 45KB——**不是"原文 32KB 再估算转义膨胀"**。
   没有上限的返回值等于把成本外包给用户的上下文。
   上限管的是**整条返回**：有多路输出（stdout/stderr）时合计；`resultBytes` 是字节、客户端门槛是字符。
   反例（已修，2026-10-23 批A 落地）：`run_command` 的 `maxOutputBytes` 曾默认 **1MB、stdout/stderr 各算一份、
   保开头丢结尾**，而历史 833 次调用里**没有一次**超过 1MB——既没防住任何事，也省不出一个字节，
   真触发时还会丢掉末尾的错误行。现已是「保存 1MB（头 1/8+真尾 7/8）与返回 32KB 分离」，见 `output_clip.rs`。
2. **不要用 `to_string_pretty`**。实测膨胀 21–37%，AI 解析 JSON 不关心缩进。2026-10-23 批A
   已落地：`text_result` 默认就是 compact，17 个工具文件手写的 `"content":` 壳已全部收敛到
   `mod.rs`；pretty 只剩显式 `text_result_pretty`（人读场景）与 `notebook_edit` 落盘两处合法使用。
3. **返回值要能被「先定位再读」**。给大文件类工具优先提供结构/摘要/范围参数，
   不要靠硬截断——硬截断会让 AI 在没看完的情况下动手改代码，比多花 token 严重。
4. **禁止引导 AI 用 base64 走 `run_command` 传文件**（实测 `run_command` 且含 `base64`
   的 26 次调用占历史字节的 **24.3%**，单次平均 87KB）。文件进出必须走
   `prepare_upload` / `prepare_download`。该文档 §3.7 的三条硬规则已随批A（2026-10-23）
   写进 `http.rs` 的 `instructions` 最前段（专用工具优先 / 大文件先定位再 diff 比较 /
   禁 base64 走 shell），并有测试钉住 4096 字符上限与规则片段。**不得删掉**。
5. **统计审计日志必须同源分母**：`resultBytes` 只在部分记录里存在（冻结快照 3092 行里 1801 行有；活日志会被裁剪，先冻结再算），
   **次数/字节/平均值必须取自同一子集**，否则 avg 会算错一倍（`read_files` 真实 avg 15.3KB，
   混用分母算成 7.9KB）。宽窄口径都算一遍，报最严的那个。

**验收口径**：改完不是“感觉快了”，而是重跑 `audit.log` 同口径统计（脚本见该文档 §1.2），
对比 `resultBytes` 总量、>32KB 的调用次数、top25 占比三个数，并把实测结果写回文档。

## 9. 方案设计需考虑用户体验
交互流畅度、反馈及时性、边界状态（加载中 / 空状态 / 错误）。白名单为空、连接失败等场景要有明确引导，不让用户盲猜。

## 10. 前端改动不用重启 dev，Rust 改动必须重启
若 `tauri dev` 已运行，前端改动 Vite HMR 自动热更新，直接看效果。**注意**：改动 Rust 后端（`src-tauri/`）需重新编译，HMR 不生效，须重启 dev 或重新 build。

## 11. 公共纯函数统一放 lib/，按主题分文件
多个前端组件共用的纯函数（IP 提示、命令拼接、掩码、相对时间等）必须在 `desktop/src/lib/` 中 `export`，各组件 `import` 引用，禁止重复定义。`lib/` 已按主题拆成多个模块，**新增公共纯函数按主题新建文件，不要再往 `utils.ts` 堆**——它已 500+ 行，且不在体量门禁的扫描范围内（门禁只扫 `components/` 与 `hooks/`），没人会拦。

## 12. 改动 UI 前必须读取真实组件源码
生成 HTML 设计稿前，先读相关 `.tsx` 与样式（`index.css` / TailwindCSS 变量）源码，设计稿的样式、结构、图标、文案必须与真实代码一致，不得凭空自创。

## 13. 文件存放目录与命名规范
| 文件类型 | 存放目录 |
|---------|---------|
| `.md` 文档 | `docs/` |
| `.html` 设计稿 | `design/` |

（README.md 保留在项目根。）

**命名一律用中文（2026-10-22 定，`.md` 与 `.html` 都管）**

- 文件名主体用简体中文描述主题，**禁止**英文短语、拼音、蛇形（`token_saving_tools_rfc.md`）或串行（`cc-bridge-mcp-bridge-plan.md`）拼接。
- 日期后缀 `-YYYY-MM-DD` 放末尾：`上下文消耗优化方案-2026-10-22.md`。
- 同类多稿用 `-方案A` / `-方案B` / `-v2` / `-v3` 区分；取证图为 `-取证-<说明>`；按主题分组的目录用 `YYYY-MM-DD-中文主题`。
- 允许出现的 ASCII 仅限：日期数字、`vN` 版本后缀、已进入中文技术语境的缩写（`MCP` `SSH` `UI` `SSE` `HTTPS` `Token` `AI` `bug`）。
- 反例（别再这样起名）：`benchmark-vs-native-claude-code.md`、`client-compatibility.md`、`ui-redesign-preview.html`。
- **存量英文名不追溯重命名**：`docs/mcp-bridge-step1-plan.md`、`docs/token_saving_tools_rfc.md` 等已被源码注释（`mcp_bridge_cmds.rs:1`、`mcp/bridge/mod.rs:3`、`mcp/transfer.rs:6`）与多篇文档引用，改名会断链。新建文档一律中文。

## 14. 换行符统一为 LF
- 项目工作区以 **LF 为主**（实测核心源码文件 100% 为 LF），尽管 `core.autocrlf=true` 默认期望 CRLF。
- 根目录已新增 `.gitattributes`：`* text=auto eol=lf`（二进制显式 `binary` 保护），仓库内归一化 LF 存储、工作区检出 LF。
- 提交或新增文本文件保持 LF 写入；可消除 `git add` 的 "LF will be replaced by CRLF" 警告且不再复发（AI 工具写入的 LF 天然合法）。
- 不要改回 CRLF 方向：`autocrlf=true` 下 git 不会主动把工作区 LF 转成 CRLF（`git checkout -- .` / `renormalize` 都不转），且 AI 工具默认写 LF 会导致该警告复发。

## 15. Git push：先看 remote 协议，再按协议排查

**协议以 `git remote -v` 为准，不由本文件规定**（2026-10-22 实测为 SSH
`git@github.com:lzlkyb/cc-bridge.git`）。两种协议会被临时切换，排查前先看这一行，
不要照记忆或本文件选方向。

- **SSH**：`git push origin main`；连通性用 `ssh -T git@github.com`。`~/.ssh/config` 已有
  `Host github.com ssh.github.com` + `ServerAliveInterval 30` 保活。
- **HTTPS 兜底**：gh 在 `C:\Program Files\GitHub CLI\gh.exe`（不在 PATH），已认证 lzlkyb；
  `gh auth setup-git` 后用内联 URL 推送。
- **代理**：本机 Clash 在 `127.0.0.1:7897`，仓库级已配 `http.proxy` / `https.proxy`。
  ⚠️ 代理下 HTTPS 可能报 `curl 16 HTTP2 framing layer`，且**失败输出末尾仍会跟
  `Everything up-to-date`**（极具欺骗性）⇒ 必须 `PUSH_EXIT=$?` 定性，再用
  `-c http.version=HTTP/1.1 -c http.postBuffer=524288000` 重试。
- **判定是否真推上去，不看 push 输出**：`git ls-remote <url> refs/heads/main` 取远端真值，
  与本地 HEAD 比对。别信本地陈旧的 `origin/main`。
- `403 Bad credentials` / `Repository not found`：`gh auth status` 看账号与 scope（需 `repo`），
  或 `git remote -v` 校对 URL。
- push 前确认没有 `cc-bridge-desktop.exe` / `cargo.exe` 在跑（钩子要跑两次 cargo，抢锁会失败）。

---

## 16. 提交前必须审查一遍本次改动有无 bug

> 🔴 **为何把「审查视角」写成硬规则**：2026-11-23 russh 迁移文件面板时，两个
> **数据丢失级** bug（保存远端文件丢权限位、写临时名并发冲突）在「边写边自查」阶段
> **完全没发现**。原因不是粗心，是方法：自查的默认视角是「我写的代码应该是对的」，
> 而迁移引入的缺陷恰恰是「**旧路径碰巧有的性质、新路径没有**」——不逐条对比就看不见。
> 笼统地写「审查有无 bug」拦不住它，必须给出可执行的对抗动作。

用户说「提交 / commit」后，**先不要 `git add`**。按顺序执行：

1. **逐文件审 diff**（`git diff` + 新增文件通读），重点查：逻辑错误、边界条件（空值/越界/极端输入）、安全问题（凭据泄漏、路径/注入）、遗漏的接线点（改了 A 却没改调用方）、与既有约定的冲突。
2. **按 16.1 的攻击者视角 + 对抗视角再审一遍**，禁止用「边写边看」代替审查。
3. **有问题当场修复**，修复后重跑受影响的门禁（cargo fmt/clippy/test + eslint/tsc/vitest/体量棘轮），再进入提交流程。新修复必须带回归测试，且**变异验证要看到 `FAILED`**（改坏代码后测试确实红），别只看到"跑过了"。
4. **确认无问题才提交**；审查发现但「决定不修」的点，须在 commit message 或回复里向用户说明。
5. 工作区混有并行会话改动时，按批次归属分开处理，只审查并提交本批文件，绝不 `git add -A`。

### 16.1 攻击者视角 + 对抗视角（每条结论都要过一遍）

**结论分级**（写进回复，用于排优先级）：**数据丢失 > 属性丢失 > 安全降级 > 体验退化 > 卫生**。

**攻击者视角**——假设有人恶意或异常地使用，逐类问一遍：

- **输入**：超长 / 空 / 非 UTF-8 / `../` 与 `//` 路径遍历 / 同名目标并发写
- **时序**：两个操作同时打同一个目标、TOCTOU 窗口（检查与使用之间被改）、时钟回拨、进程重启、断网
- **状态**：半途失败后的残留——临时文件、半份内容、未释放的锁、缓存里过期的条目
- **资源**：内存峰值、磁盘被临时文件占满、连接数（sshd `MaxSessions` 默认 10）、深递归爆栈、`0`/空/`MAX`/整数溢出边界

**对抗视角**——假设代码是错的，主动去证明它错：

1. 🔴 **迁移 / 重写类改动必须与旧路径逐条对比语义**，包括**不会写在函数签名里的隐式行为**：权限位（`chmod`）、临时名唯一性、`umask`、错误分级、空实现契约。
   真实事故（2026-11-23）：旧路径远端 python 有 `os.chmod(tmp, st.st_mode & 0o7777)`，
   russh 新路径只写内容 ⇒ `0755` 脚本保存后变 `0644` 跑不起来、`0600` 私钥被放宽成 `0644`；
   旧路径临时名带的是**远端 shell 的 pid**（每次保存新起 ssh 会话，天然唯一），
   russh 用**本机 pid** ⇒ 同一文件在两个标签页同时保存会互相截断，rename 出去半份内容且无任何报错。
2. 🔴 **假设注释是错的**。注释说谎比没有注释更糟——后来人会以为两条路径一致而不去补。
   真实事故：`check_server_key` 曾写「已知指纹变更也不在此拦截（旧路径同样不拦）」，
   实际旧路径 `StrictHostKeyChecking=accept-new` **会**拦（防中间人），新实现等同 `=no`。
   **每条「与旧路径一致」的断言都要去旧路径的代码里核实，不能凭印象。**
3. **追查静默失败**：静默回退、静默截断、静默成功但什么都没做。要能回答
   「外表如何区分『这次做对了』和『从来没做对过、一直在走旧路』」——分不清就必须加可观测日志。
4. **变异验证必须看到 `FAILED`**：把相关代码改坏，确认测试真的变红；只看到"跑过了"等于没验。
   反例：某条路径校验的用例只喂了 `../etc/passwd`，而前面的 `rsplit('/')` 已经切掉正斜杠，
   删掉那行校验测试照样绿。
5. **每条「这不是 bug」的结论都要附一个能触发它的场景**，构造不出来才敢下结论，并写清理由——否则下次审查还要从头查一遍。

## 17. 任何功能都要先评估性能影响

> 性能不是「性能优化专项」才管的事。新功能、bug 修复、UI/文案调整、依赖引入、更新/轮询机制
> 都算——只要进入常驻路径，成本就会跟着用户的运行时长一直累积。

动手前必须逐条回答（能写数字就写数字）：

1. **常驻成本**：是否新增循环、定时器、轮询或事件监听？频率 × 单次成本是多少？窗口不可见时是否停止？
2. **请求成本**：是否新增网络、IPC、磁盘或子进程调用？每次多少字节/耗时、多久一次、最坏连续几次？
3. **渲染成本**：是否新增全局 state、频繁重渲染、大列表或大量 DOM 节点？
4. **资源成本**：内存、安装包体积、启动时间各增加多少？
5. **最坏情况**：断网、超时、对端异常、用户长期不操作时会怎样？有没有退避或上限？

方案或回复里写不出量化答案，就说明还没设计完；不确定时先测量再动手。详细检查项见第 8 节。

## 18. 允许出错，不允许同类错误再犯

> 🔴 **为何把「复盘」写成硬规则**：2026-12-09 发 v3.5.2 时，一个旧审批用例用 60ms
> 固定等待等终端首帧，本地和 pre-push 全绿，到了 Linux CI 满负载就红——tag 推了、
> Release 没出来。如果只把等待改长一点，下次就会换另一个固定 sleep 继续栽。错误本身
> 不可怕，可怕的是修完就翻篇，不留下任何让机器下次提前拦住它的东西。

出现任何错误（CI 红、线上故障、审查漏掉、用户指出）后，除了修当前问题，必须在回复
或 commit message 里回答：

1. **同类问题还有哪些**：按根因全仓搜一遍，而不是只修眼前这一处（例：还有哪些断言
   依赖固定 sleep，而不是条件等待）。
2. **为什么之前没发现**：门禁没覆盖？环境不同（本地 Windows vs CI Linux、满负载）？
   还是测试在赌时序？
3. **补哪道机器闸**：优先加测试/脚本/钩子/CI，让同类问题下次自动被挡住；闸要能被
   验证（改坏后确实变红）。只写「以后注意」不算复盘。
4. **最早在哪暴露**：确认失败会先在本地或 pre-push 出现；如果只有 tag CI 才能发现，
   就往前挪（例如发版前先等 main CI 绿再打 tag）。

**没有防复发动作的修复视为未完成。**

## 发版流程

当用户说 **"tag"** / **"打tag"** 时，走 `npm run release`，**不要手抄步骤**：

```bash
cd desktop && npm run release -- --patch      # 或 --minor / --major / version X.Y.Z
```

`desktop/scripts/release.mjs` 一条命令完成：bump `Cargo.toml` 真源 → 同步另两处版本 → 校验 `## [Unreleased]` 是用户向文案（不合规在改任何文件之前就中止）→ 原样搬成 `CHANGELOG.md` 顶部版本段 → `git add` 元数据文件 → commit → push main → tag → push tag。

**跑之前必读（这四件事脚本替你做不了，顺序错了要返工）：**

1. **功能代码先单独 commit**——`release` 只 `git add` 7 个元数据文件（版本三件套 + `Cargo.lock` + CHANGELOG + README + `changelog.generated.ts`，精确清单见 `release.mjs` 的 `const files`），**不含任何功能代码**。
2. **发版前停 dev**——钩子要跑两次 cargo，dev 占着 `target/` 锁会让门禁失败。
3. 🔴 **非 TTY（AI 执行）改不了摘要**：不交互时脚本只准备到 commit、不 push/tag（防误发）。要在 tag 前精修摘要，必须走：`release`（只 commit）→ 手改摘要 → `node scripts/gen-changelog.mjs` → `git commit --amend --no-edit` → push main → `git tag vX.Y.Z` → push tag。顺序反了摘要就冻在 tag 里。
4. `--skip-tests` 跳过 clippy + test（**不推荐**）：`Cargo.lock` 来不及随新版本刷新，后续门禁会中止（实测踩过，见 2026-10-21）。tag 构建**跳过前端门禁**，前端问题在 main 补 commit 即可，不必删 tag。
5. 拿不准时先 `npm run release -- --patch --dry-run`：只打印将要做什么，不动任何文件。

**CHANGELOG 结构（CI 与脚本都依赖）**：发版内容全部手写进 `## [Unreleased]`（顶部有模板注释），`npm run release` 原样搬成版本段——**不再有 `git log` 草稿、也不交互问摘要**。发版脚本会**连骨架一起重建**：消费旧段的同时写回空的 `## [Unreleased]` + 模板注释（常量 `UNRELEASED_TEMPLATE`），落盘前用 `checkReleaseShape` 断言骨架存在、唯一且排在新版本段之前——**发版后不要手工补或删骨架**（v3.2.2 曾因只删不建导致 `[Unreleased]` 整段消失且无报错）。硬规则由 `desktop/scripts/check-release-notes.mjs` 执行，三处会跑：release 第 0 步（`[Unreleased]`）、pre-push `[8/8]`（`--stage=latest`）、CI `frontend` job（`--stage=latest`）。

- `### 更新摘要`：一句话大白话（12~160 字），渲成更新弹框顶部高亮卡片。禁止占位文案、版本号、代码符号。
- 条目小节只认 `### 新增 / 变更 / 修复 / 优化 / 安全 / 改进`（外加 `### 亮点`）。写别的小节直接报错——以前是静默丢弃，内容会凭空消失。
- **每条必须是 `- **读者一眼能对上自己经历的变化**：以前怎样，现在怎样。`** 标题 ≤24 字、不能是「优化 / 修复 / 调整」这类空壳词，整条 ≤80 字。这三条是防回归的主力：黑名单永远追不上新黑话，但「没标题 / 超 80 字」几乎必然意味着塞了多件事或在写技术论证。
- 禁止 PowerShell / 主线程 / 阻塞 / 端口这类词、文件名函数名反引号代码、`feat:` 这类提交前缀。
- 棘轮：`MIN_STRICT_VERSION`（当前 3.1.6）之前的版本段是历史，豁免。

> CI 说明：main push 跑 `frontend`（体量/eslint/tsc/vitest/vite build）、Windows `test`、macOS `check`；**tag 时这些 job 都被 `if` 跳过**，由三个发版 job 接管：`build-macos` 与 `build-windows` **并行**构建（各自 `cargo test --release` 后打包），两者都完成后 `publish` 统一生成双平台清单、建 Release、推 Gitee（2026-11-28 起；此前是两个平台串行、Windows 侧顺带发布，约 49 分钟）。tag 前确认测试可过。

> ⚠️ **pre-push 钩子会自己跑全部门禁，push 前不要手动起独立 `cargo test`**。当前 **8 项**，顺序按“失败越快越靠前”排：组件体量 → `cargo fmt --check` → `eslint` → `tsc --noEmit` → `vitest` → `cargo clippy` → `cargo test` → 更新日志用户向。**清单以 `.githooks/pre-push` 的实际输出为准，本节不维护它**——这里曾抄过一份“五项”清单，钩子扩到七项后没人同步，漏掉的恰好是最新加的体量门禁与 eslint。
>
> 发版要推两次（main，再 tag）。第二次是**只推 tag 且 tag 指向 `origin/main` 历史里的提交**时，钩子跳过 `cargo clippy` 与 `cargo test`（省 5~6 分钟），其余六项照跑——那两条在几分钟前的 main push 里刚验过同一个提交。tag 指向未合并的提交（开发分支上打 tag）或本地没 fetch 过 main 时会退回全量，不会因此漏检。实现在钩子顶部，判定逻辑有注释。
>
> ⏭ **只改文档不用跑门禁**：`*.md` / `.gitignore` / `.gitattributes` / `LICENSE` 的 push 由钩子识别，跳过 1~7 项，只跑第 8 项更新日志校验；tag 发版、新分支找不到基线、或混入任何一个代码/配置改动时自动恢复全量。判断基于本次 push 的实际 diff，不靠 commit message。
>
> 🔴 改完 `.githooks/pre-push` 要确认生效：`git config core.hooksPath` 应输出 `.githooks`（实际生效的是它，不是 `.git/hooks/`）。仓库里那份 `.git/hooks/pre-push` 是早期残留，`core.hooksPath` 一旦被重置就会回落到它，届时两边内容会不一致——`cp .githooks/pre-push .git/hooks/pre-push` 一下最省事。
>
> 为什么从两项扩到七项（2026-09-02 起）：一条规则要么由机器把关，要么就会烂掉。当时的实情是——
> 规则 7 要求“提交前跑 fmt + clippy，保持零警告”，但**没有任何东西执行它**（clippy 只在 tag
> 触发的 macOS job 里跑，于是可以连着 push 十次都不知道有警告）；而钩子注释里还写着“cc-bridge
> 没有 Vitest”，实际已经有 12 个测试文件 147 条用例，**一条都没在 push 时跑过**。
> 那些用例盖的恰恰是真机难复现的纯计算（终端行高回退、高 DPI 拖放命中判定、远程路径归一化）。
>
> 代价：钩子会跑两次 cargo（clippy + test），push 变慢；但它们在同一个脚本里串行，不会自相争锁。若 push 前为了「提前验证」手动后台起了一个独立的 `cargo test`，两个进程会争抢同一个 `target/` 构建锁，导致钩子里的测试报 `Blocking waiting for file lock on build directory` 而失败、push 被拦截。**正确做法**：push 前不要手动起独立 `cargo test`，依赖 pre-push 钩子自身覆盖测试即可；若已因锁争用失败，先杀掉冗余后台 `cargo test` 释放锁，再重试 `git push`。

### Commit 前缀规范
| 前缀 | 分类 | 示例 |
|------|------|------|
| `feat:` | ✨ 新功能 | `feat: 新增 list_allowed_roots 工具` |
| `chg:` / `change:` | 🔄 变更 | `chg: 协议版本改为回显客户端` |
| `fix:` | 🐛 修复 | `fix: 修复多网卡 IP 选错` |
| `refactor:` | 🔧 重构 | `refactor: 拆分 ConnectTab` |
| `docs:` | 📖 文档 | `docs: 更新 README 工具表` |
