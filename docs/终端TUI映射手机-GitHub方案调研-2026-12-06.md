# 把电脑端的终端 / TUI 映射到手机：GitHub 方案调研

> 2026-12-06。目的：给 cc-bridge 的「手机扫码连桥」找同类实现，确认我们的架构选择是否有先例、有没有漏掉的关键机制。
> 配套文档：`手机端共享服务账号环境最优形态-2026-12-06.md`（乙方案定义与 P0–P3 清单）。

---

## 一、一句话结论

我们走的「乙（屏幕镜像）」**不是自创，是一个成熟流派的第三四种实现**——`tui-bridge`、`relay-tty`、`sshx`、`hive` 都是「自己持有 PTY，桌面端与手机端共享同一个 PTY」。

但调研翻出两件我们之前没算到的事：

1. **DEC 2026 同步输出是这条路的第一道坎**，而我们（xterm.js 6.0.0）**只在渲染层遵守它，解析层不遵守** ⇒ 我们 500ms 的帧采样可能在「半帧」上取样。这条会直接造成手机端闪一下半屏。
2. **「看不到历史」不是我们实现得差，是整个流派的共同天花板**。所有终端镜像项目都拿不到 Claude Code 的历史，因为 `CSI 3J` 把 scrollback 擦了，而它们读的也是同一块缓冲区。想拿到历史，只能换数据源（读转录），这条已经被生态里另一派产品验证过。

---

## 二、分类法：四条路，只有一条能接续「已经在跑的会话」

| 路 | 代表 | 能否接管一个你没为它准备过的会话 |
|---|---|---|
| A. 自己持有 PTY，把它镜像出去 | tui-bridge、relay-tty、sshx、ttyd、gotty、wetty、termshare、Ternimal、Roam、Looklook | 不能。它必须**从自己手里起进程** |
| B. 复用多路复用器 | tmux + `-T sync`、tmate、muxile、Zellij web、wezterm mux | 能，但那个会话必须**本来就跑在它里面** |
| C. 偷别人已跑的 PTY | reptyr | 勉强能，代价是原终端废掉，且要同 uid + `ptrace_scope` |
| D. 不镜像终端，直接读 agent 自己的数据 | Happy、CloudCLI、官方 Remote Control、Looklook 的卡片视图 | 能拿到历史，但拿不到任意 TUI |

**结论：POSIX 没有「把别人已经打开的 PTY master 借过来用」这种机制。** `reptyr` 是唯一接近的，但它靠 `ptrace` 注入 + 改写进程的 fd，且要 `kernel.yama.ptrace_scope=0`（发行版默认 1）；`nelhage/reptyr#32`、`#154` 里一堆 `Operation not permitted` 就是这条路的真实成功率。而且它会**把 TTY 偷走**——原终端（我们的 cc-bridge 窗口）从此没响应。

**所以 A 类是唯一现实解。而 cc-bridge 天生就在 A 类**：SSH 通道是我们用 russh 建的，PTY master 在我们手里，桌面 xterm 只是它的一个消费者。这不叫「绕开限制」，这叫「我们本来就是那个该暴露的东西」。

---

## 三、逐个看：它们各自怎么做的

### 3.1 `Metee01/tui-bridge` —— 与我们最同构，值得逐条对照

MIT，v0.2.1，Node ≥22。README 一句话：**Bridge any TUI to your phone。**

架构：

```
your terminal ──► tui-bridge ──► node-pty ──► <any TUI>
                      │
                      └──► localhost HTTP/WS ──► cloudflared quick tunnel ──► mobile xterm.js
```

- 单 PTY，桌面 raw stdin 与手机 WSS **同时**接同一个 PTY，**没有输入锁**；
- 服务端跑一个 `@xterm/headless` 镜像，重连时 `serialize` 出一张整屏 snapshot，之后走 live 二进制帧；
- **桌面是 PTY 尺寸的唯一权威**，手机不 reflow：窄屏横向滚动，坐标型 TUI 不会错位；桌面改窗口尺寸时广播新网格，手机跟着重排；
- 手机工具栏**只放手机缺的键**：Ctrl / Alt / Esc / Tab / 方向 / Home / End / PgUp / PgDn / Del；
- 配对：一次性 token 放 URL **fragment**（`#pair=`，不进服务端也不进 Cloudflare），5 分钟过期，之后换轮换凭据存 `sessionStorage`；服务端只存哈希、常量时间比较；校验 `Origin`；默认绑 `127.0.0.1`，`--lan` 才 `0.0.0.0`；
- 明确不做：多会话 / daemon、命名隧道、SSO / PIN / 设备审批。

**对照我们**：架构同族；我们少了 headless 镜像这一层（直接在桌面 xterm 的 buffer 上取单元格），换来手机端不用加载 xterm。代价是保真度上限低一档（这个取舍在 `手机端共享服务账号环境最优形态` §二 已经定过，P3 出局）。

### 3.2 `ddrscott/relay-tty` —— 会话存活做到了进程级隔离

- 每个会话一个 **detached `pty-host` 进程**（Rust 版约 700KB / 2MB RSS，没有就回退 Node）**独占 PTY**；
- server 崩了、重启、升级都**不影响会话**；重启后扫 `~/.relay-tty/sessions/` 重连现存会话；
- **10MB 环形输出缓冲**，新客户端连上先回放最近输出；
- 协议里有 **delta resume**（连上时报「我已经收到第几个字节」）；
- `relay share` 生成**只读**链接，默认 1 小时。

对我们有用的是第一、三条：**会话不该死在 UI 进程里**。我们是 Tauri 单进程，窗口关掉就没了——这条我们现在没做，也不该现在做（用户要的是「电脑开着、手机看」，不是「关掉电脑还能看」）。

### 3.3 `ekzhang/sshx` —— 续传与输入手感的教科书

Rust，server 端起 pty，浏览器 xterm.js，多人「无限画布」。

- proto 里每条 shell 是一条**带字节偏移的流**：`TerminalData { id, data, seq /* 首字节序号 */ }` + `SequenceNumbers`;
- 加密用 **AES-128-CTR**，CTR 可随机访问 ⇒ 「我已收到前 4096 字节，把剩下的送我」，服务端直接从缓存切；
- **预测回显**（fork 自 VSCode 的 typeahead）：按下就淡色画出来，等真输出回来对账；**难点是判断什么时候不该预测**（密码提示里预测等于把密码打在屏幕上）；
- 端到端：链接 ID 经 Argon2id 派生 256 位密钥，中继只见密文。

它的「seq = 首字节偏移 + 可随机访问的加密」是**最干净的续传设计**。我们的 `seq` + `unchanged / 一帧增量 / 整屏` 三态语义等价，但**省带宽**（我们发的是单元格不是字节）——这条我们的更好，不用改。

预测回显不抄：我们的输入是整句 + `\r`，天然没有逐字符延迟问题，也就没有「预测错了要回滚」的风险。

### 3.4 `Zellij web`（0.43+）/ `wezterm mux` / `tmate` / `muxile` —— B 类

- **Zellij web**：内建 axum web server，**两条 WebSocket**（terminal 通道：STDIN 上行 / 渲染指令下行；control 通道：改窗口尺寸、配置、切会话）。URL 就是会话名，访问时**启动 / attach / resurrect 三态自动判定** ⇒ 可收藏。token 只显示一次、可吊销；非 `127.0.0.1` **强制 HTTPS**。
- **muxile**：tmux 插件，`prefix+T` 分享，Cloudflare Worker 做 WS 中继 + `websocat` 桥 UNIX socket，直接出二维码。151 star，但思路极省。
- **tmate**：tmux fork，内嵌 SSH 客户端连中继 ⇒ **中继侧有完整 shell 权限**，安全等级比 sshx 低一档。
- **wezterm mux**：client/server 分离，mux 协议可跑 unix socket 或 TLS。

B 类的共同前提：**那个会话得是先按它们的方式起的**。我们的远端不跑 tmux（也不该为这个去改远端配置），所以 B 类对我们不成立——但它解释了为什么「网上都说用 tmux」：那些人拥有会话的创建权。

`Zellij` 的「URL = 会话名，三态自动判定」和「token 只显示一次」这两条，是可以直接抄到我们手机页交互上的。

### 3.5 `ttyd` / `gotty` / `wetty` / `sshwifty` / Guacamole —— 最容易被误认为同类

它们全是 **「给浏览器起一个新的 shell 或新的 SSH 连接」**：

- `gotty`：默认**只读**，`-w` 才允许写；
- `ttyd`：单二进制，`ttyd ssh user@host` 就是「帮浏览器跑一个 ssh 客户端」；
- `wetty` / `WebSSH2`：Node + ssh2，自带登录页；
- `Guacamole`：无客户端网关，SSH/VNC/RDP 通吃。

共同点：**没有一个能接续你已经在终端里跑着的那个 claude**。它们解决的是「从零开一个会话」，不是「把正在跑的搬过来」。这也是一堆人误以为「有 web terminal 就够了」的原因。

`miguelmota` 那份对比表（gotty 14k★ / ttyd 2.7k / wetty 2.5k / tmate 3.6k / webtty 2.1k …）按「TLS / Basic Auth / 自托管 / replay / 从 web 写 / 双向 / 自定义分享 URL / WebRTC」逐项打勾，是目前最完整的一张功能矩阵，选型时可直接查。

### 3.6 `imythu/looklook`（看看）—— 踩过的坑比架构更有价值

AGPL，本地后台服务 + 网页 + 内置 tmux。它的四个坑几乎条条对我们有参考：

1. **ttyd 自带前端在 Claude Code 重绘时满屏闪**——因为 ttyd 上游钉在 xterm.js 5.5，**不支持 DEC 2026**。解法：把前端移植出来升到 xterm.js 6，开 WebGL（丢上下文退 DOM），并在 tmux 里开 `terminal-features xterm*:sync` 让同步标记穿过 tmux。
2. **tmux 吞 ZMODEM**（`\x18` 被过滤）⇒ 放弃 `rz/sz`，改前端识别提示 + HTTP 分片上传，或换 `trzsz`。
3. **WebRTC 的 libjuice 不支持 ICE restart** ⇒ 改**应用层续传**：断线后会话挂起 60 秒，浏览器带「已收到第几个字节」重连，客户端从该位置补发。
4. **把 TUI 读成对话卡片**：一开始用「底部横线下面不超过 4 行」这类规则判断状态，Claude Code 新版本把后台 agent 列在输入框下面，一开 3 个就判错。现在**只认输入框的形状**（上横线 + `❯` 开头 + 下横线），**读不懂就不猜**（画面 10 秒不变只给轻提示，不推送「等你选择」）。

第 4 条是这次调研里对我们最有价值的一条经验：**状态判定要「宁可不说，也不要猜错」**。我们比他强的一点是**有 OSC 7501**（Claude Code 自己报的程序状态），不用靠屏幕形状猜；但我们也会在拿不到 7501 时退回「状态未知」，处理口径应该和他一致：**不猜、只提示**。

### 3.7 其余值得记一笔的

- **`Roam`**：Cloudflare Worker（Durable Object）纯中继，本机 Node 服务**主动外连**（不暴露公网）；认证一通过就 `sendSnapshotTo(clientId)`。这套「本机主动外连 + 中继零存储」和我们用 cloudflared 等价。
- **`Ternimal`**：PTY 直通零拷贝（`ws.send(Uint8Array)` 直接吃 `pty.read()` 的 Buffer）；二维码里是 AES-256 加密的 `{sessionId, timestamp}`，**2 分钟过期**，防止「二维码被邻座拍到」。
- **`hive` / `termavox` 的 ADR**：给出了 `@xterm/headless` + `addon-serialize` 的真实成本——10,000 行 × 120 列，`serialize()` **288ms**（CPU 401ms），快照 **2.61MiB**（gzip 后 0.62MiB），恢复到新 headless 130ms。**这组数字足以否掉「手机端塞 xterm + 靠 serialize 回放」的方案**：不是不能做，是首屏要传两百多 KB 到 2MB。
- **AI agent 手机端那一派**（Happy / CloudCLI / VibeTunnel / CC Pocket / Moshi / Coucou）：全部**不镜像桌面终端**。Happy 是把 claude 包一层、走 E2E 加密中继 + daemon；CloudCLI 是直接读 `~/.claude` 里已有的会话；VibeTunnel 是 `vt claude` 起新会话。它们能拿到「历史 / 会话列表 / 卡片」，代价是**只能服务 agent，不能服务任意 TUI**。

---

## 四、技术共识：五条被反复验证过的做法

### 共识 1：DEC 2026 同步输出是 TUI 镜像的第一道坎

Claude Code 的无闪渲染器把整屏重绘包在 `ESC[?2026h … ESC[?2026l` 里，**并且把 `ESC[2J` / `ESC[3J` 也放在块内**（`xtermjs/xterm.js#5453` 的实测评论：`claude` 2.1.220 的标记用 `pipe-pane` 抓包确认；「Claude Code keeps its clears inside the block, which is why it flickers so much less」）。

这条同时解释了我们 12-06 的探针结果：**`length` 卡在 39，不是没产生历史，是每帧把 scrollback 擦了，而且擦除发生在同步块内部**，所以外部看起来「一屏 + 10 行」纹丝不动。

**我们这版 xterm.js 是 6.0.0，支持 DEC 2026。但读源码发现一件要紧的事：**

```
refreshRows(e,t,i){ … if (this._coreService.decPrivateModes.synchronizedOutput)
                     return void this._syncOutputHandler.bufferRows(e,t); … }
_renderRows(e,t){ … synchronizedOutput ? bufferRows(e,t) : renderRows(e,t) … }
```

**它只延后「画」，不延后「解析」**——`buffer.active` 在 `2J`/`3J` 已经生效、重绘还没写完时就已经是「擦干净了、还没画」的状态（另外还有一个 1 秒兜底超时强制清标志）。

我们的帧采样器每 500ms 直接读 `buffer.active`，**因此存在取到半帧的可能**：手机那一拍收到的是「清空但未重绘」的屏幕。表现就是偶发闪一下半屏/空白，而桌面看不到（桌面渲染被 xterm 挡住了）。

好在 xterm 6 暴露了公共读口：

```ts
term.modes.synchronizedOutputMode  // boolean
```

**采样的第一行判断它，为真就跳过这一拍**（下一拍 500ms 后自然会取到完整帧）。这是一条 3 行的加固，成本极低。

### 共识 2：连上先给整屏快照，再走增量

所有成熟项目都是这个形状：tui-bridge / hive / termavox 用 headless + `serialize` 生成 ANSI 快照；relay-tty 用环形缓冲回放；Zellij 用渲染指令重放。

我们已经是这个形状（`since == seq` → `unchanged`，落后一帧 → 增量，更多 → 整屏），并且**不需要在手机端跑终端模拟器**。这一条我们做得比他们省。

### 共识 3：续传必须有「我已经收到哪儿」的显式记号

- sshx：`seq` = 首字节偏移，配 CTR 可随机访问加密；
- relay-tty：delta resume；
- Looklook：字节偏移 + 会话挂起 60 秒；
- 我们：`seq` + 三态。

这条我们已经对齐。要注意的是**重连语义**：客户端带着旧 `since` 回来、而缓存已经过期（我们 10 秒清理）时，必须落到「整屏」而不是「什么都不发」——这一条已由 `frame.rs` 的三态分支保证。

### 共识 4：手机端不要 reflow，横向滚动

tui-bridge 写得很直白：**桌面是 PTY 尺寸的唯一权威，手机镜像网格**，窄屏横向滚动，坐标型 TUI 才不会错位。我们发的是固定 `cols`/`rows` 的单元格，方向一致。

反面例子是所有「按手机宽度重排」的 web terminal——Claude Code 的边框一重排就散架。

### 共识 5：安全的三条最小集

- 配对令牌放 **URL fragment**（不进服务器日志、不进 Referer、不进 Cloudflare）；
- **一次性 + 短 TTL + 只显示一次 + 可吊销**（Zellij 的 token 是「显示一次、只能吊销」；tui-bridge 是 5 分钟一次性）；
- **非回环必须 TLS，否则拒绝**（Zellij 有 `dangerously_allow_web_serving_without_a_certificate` 这个显式开关，名字就说明态度）。
- 附一条：**能只读就别给写**（gotty 默认只读、relay-tty 的 share 链接只读）。

我们现状：token 256 位随机 + 只存 SHA-256 + 7 天 TTL + 10 分钟续期；配对码 160 位 / 60 秒 / 单次 / 常量时间比较；有 Host 白名单与 Origin 校验。**对标下来没有短板**，唯一可加的是「只读分享链接」这种形态（现在没有，也不需要）。

---

## 五、最重要的一条：终端镜像派拿不到历史，这是生态级天花板

把所有项目按「能不能看到 Claude Code 的历史」排一遍，结论很干净：

| 项目 | 拿历史的方式 | Claude Code 下有效吗 |
|---|---|---|
| tui-bridge | headless 镜像 + serialize scrollback | **无效**——scrollback 被 `3J` 擦了 |
| sshx / relay-tty / ttyd / gotty | 环形字节缓冲回放 | **无效**——回放的是被擦除前后的字节流，重放出来还是同一屏 |
| tmux / tmate / muxile / Zellij | tmux 自己的 `history_size` | **无效**——`ink#935` 的最小复现里 tmux `history_size` 恒为 0 |
| Looklook 的卡片视图 | 解析 TUI 输出成对话 | 部分有效，但仍是屏幕内容，翻不了很早的 |
| Happy / CloudCLI / Remote Control | **读 agent 自己的会话数据** | **有效** |

也就是说：**我们为了「看历史」发愁，不是实现不够好，是这条路的物理上限**。所有终端镜像项目在 Claude Code 面前都只能看到「当前一屏 + 它自己留的十行」。

这反过来给了 P2 一个更硬的定位：

> P2 不是「乙方案的补丁」，而是**从「终端镜像派」跳到「读 agent 数据派」的唯一入口**。跳过它，我们永远只能做到 tui-bridge 那个水平。

而且它顺带解释了为什么官方 Remote Control 能做到历史共享：它不是镜像终端，它读的是会话转录，再自己渲染一遍——代价是需要 Pro/Max、禁第三方 `ANTHROPIC_BASE_URL`、转录上云（这条我们在 12-05 已经排除过）。

---

## 六、映射回 cc-bridge：三条该抄，两条不该抄

### 该抄（按性价比排序）

| # | 抄什么 | 出处 | 成本 | 收益 |
|---|---|---|---|---|
| 1 | 采样前判 `term.modes.synchronizedOutputMode`，为真跳过这一拍 | xterm 6 源码 + 共识 1 | ~3 行 + 1 测 | 消掉「手机偶发闪半屏」这一整类问题 |
| 2 | 状态判定「读不懂就不猜」：拿不到 OSC 7501 时只提示、不推断 | Looklook 坑 4 | 已有逻辑，改文案/口径 | 避免把「等输入」误报成「在干活」 |
| 3 | 令牌「只显示一次 + 可吊销」的措辞与入口 | Zellij web | 小 | 手机页文案更诚实 |

（第 2 条我们现在是「状态未知 → 放行 + 提示」，方向已经对了；要补的是**别在未知时推断成某个具体状态**。）

### 不该抄

| 不抄 | 为什么 |
|---|---|
| headless + `addon-serialize` 生成 ANSI 快照 | 手机端要跑 xterm.js（约 300KB），而我们的手机页是 `web.rs` 拼的单字符串、CSP 只有 `unsafe-inline`；serialize 一份 10k 行快照要 288ms / 2.6MiB。我们的 spans 差分在带宽和首屏上完胜 |
| 预测回显（逐字符） | 它的前提是逐字符上行。我们整句 + `\r`，没有这个延迟问题，也没有「密码提示里预测」的风险 |
| 独立 `pty-host` 守护进程 / daemon 模式 | relay-tty / Happy 做这个是为了「关掉终端会话还在」。我们的场景是「电脑开着、手机看」，现在做等于增加一个常驻进程和一套生命周期 |

### 我们已经做对、且有先例背书的

- 自己持有 PTY、桌面与手机共享（tui-bridge 同构）；
- 整屏快照 + 增量 + `seq`（与 sshx / relay-tty 同语义，但更省带宽）；
- 手机不 reflow、固定网格（tui-bridge 明确建议）；
- 配对码一次性 / 短 TTL / 常量时间比较（与 Zellij / tui-bridge 一致）；
- 用 OSC 7501 而不是屏幕形状判状态（**这一条比所有同类项目都硬**，Looklook 只能靠「上横线 + ❯ + 下横线」猜）。

---

## 七、如果还要继续往下做，三条线的真实位置

1. **P2（读转录）** —— 唯一的「历史」出口，且已被生态验证是另一派产品的核心。需要先上远端探一次 `--settings` + `Stop` hook 会不会被 policy 拦。
2. **P1（真机验收）** —— 上面第 1 条加固（sync 块闸门）应该并进这一轮，不然真机上「偶发闪」会被当成网络问题查很久。
3. **P3（甲 / 字节镜像）** —— 维持出局。有意思的是：调研里 `sshx`、`ttyd`、`hive` 都是字节派，它们必须让手机端跑完整 xterm；我们能在不跑 xterm 的前提下达到可用，这是**这条路线里少见的取巧**，没必要退回字节派。

---

## 八、参考清单（按可用性排序）

| 项目 | 地址 | 为什么值得看 |
|---|---|---|
| tui-bridge | github.com/Metee01/tui-bridge | 与我们同构，README 把输入模型/尺寸权威/安全模型写得很清楚 |
| sshx | github.com/ekzhang/sshx | 续传（seq + CTR）与预测回显的参考实现 |
| relay-tty | github.com/ddrscott/relay-tty | 会话与 UI 进程解耦、环形缓冲 + delta resume |
| Zellij web client | zellij.dev/documentation/web-client.html | 双 WS 通道、URL 即会话、token 只显示一次 |
| looklook | github.com/imythu/looklook | 四个真实坑：DEC 2026 / ZMODEM / ICE restart / 状态别猜 |
| muxile | github.com/bjesus/muxile | 最省的「tmux → 手机」实现（Cloudflare Worker + websocat + 二维码） |
| reptyr | github.com/nelhage/reptyr（issue #32 / #154） | 反证：接管别人已跑的 PTY 有多不可靠 |
| xterm.js #5453 / #5770 | github.com/xtermjs/xterm.js | DEC 2026 的实现与「viewport 在同步块内提前同步」的 bug |
| web terminal 功能矩阵 | gist.github.com/miguelmota/04245255f9dc9a862ac2bd682bdbab06 | 一张表看完 20+ 项目的 TLS/Auth/replay/双向/WebRTC |
