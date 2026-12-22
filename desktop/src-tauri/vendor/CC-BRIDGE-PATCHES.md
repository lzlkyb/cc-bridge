# cloudflare-quick-tunnel 0.3.1 —— CC Bridge 的本地补丁

`cloudflare-quick-tunnel/` 是 crates.io 上 [`cloudflare-quick-tunnel` 0.3.1](https://github.com/lordmacu/cloudflare-quick-tunnel-rs)
（MIT OR Apache-2.0）的源码副本，外加下面六处改动。它是「手机扫码连桥」外网入口的引擎：
直接讲 QUIC + Cap'n Proto RPC 连 Cloudflare 边缘，不带 `cloudflared` 子进程（方案 §十七）。

- **基线**：crates.io 原包原样，只去掉了 `Cargo.lock` 与 `.cargo_vcs_info.json`（锁文件由宿主工程统一管）。
- **完整改动**：[`cloudflare-quick-tunnel-0.3.1-cc-bridge.patch`](./cloudflare-quick-tunnel-0.3.1-cc-bridge.patch)，
  在解开的原包里 `patch -p1` 即可重放，结果与本目录逐字节一致。
- **为什么打补丁**：上游没有发包含这些修复的版本；补丁随库走，升级时逐条确认。

## 补丁一览

| # | 文件 | 改了什么 | 为什么 |
|---|---|---|---|
| 1 | `src/proxy.rs` | WebSocket 流量转发前补上逐跳头（`Connection: Upgrade`、`Upgrade: websocket`） | 边缘在开流前会剥掉 hop-by-hop 头，库原样转发，源站看到的是 `Connection: keep-alive`，拒绝升级。spike 实测（方案 §17.4） |
| 2 | `src/proxy.rs` | 池化路径记住请求是不是 `HEAD`，是就不等响应体 | `HEAD` 只有头没有体，等 `Content-Length` 个字节会一直挂到流超时。spike 实测 |
| 3 | `src/manager.rs` | 新增 `QuickTunnelHandle::live_connections()` 与一条库内单测 | 每条 HA 反应器把重连预算（10 次）用完就会退出，而句柄上没有任何字段记录这件事——宿主只看 `url` 的话，会一直对外广播一个边缘已经不再路由的域名。隧道监督每一秒问它一次，归零就撤下地址、另起一条 |
| 4 | `Cargo.toml`、`src/quic_dial.rs` | `reqwest` 0.12 → 0.13（特性 `rustls-tls` → `rustls`）；`rustls-native-certs` 0.7 → 0.8，调用处改用 0.8 的结果 API（`CertificateResult`） | 版本对齐：宿主工程已经链了 reqwest 0.13 与 rustls-native-certs 0.8。照上游的版本走，会为了库里的**一次** `POST /tunnel` 再链一整份 reqwest 0.12，外加另一份 rustls-webpki——工程明确不并存两份 reqwest（见宿主 `Cargo.toml` 正式依赖处的说明）。TLS 后端没换，仍是 ring，宿主里本来就启用着 |
| 5 | `src/error.rs`、`src/api.rs` | `TunnelError::ApiNonJson` 增加 `retry_after_secs: Option<u64>`，从 429 响应的 `Retry-After` 头读出并带上（含一条库内单测：`rate_limit_retry_after_header_is_carried_on_the_error`） | 2026-12-18 实测 `POST /tunnel` 限流时回 `429` + 纯文本 `error code: 1015` + `Retry-After` 头。宿主据此把「被限流」和普通建隧道失败分开说，并告诉用户大约多久后重试 |
| 6 | `src/error.rs`、`src/manager.rs` | `start()` 的总时限（30 秒）用完时，按卡住的那一步报错：`ApiTimeout`（新增）/ `Discovery` / `QuicDial`，不再一律 `Internal` | 2026-12-22 一台 mac 连续 477 次都是等满 30 秒失败，而一个接入点握手就要等 10 秒，UDP 不通时轮不到报 `QuicDial` 就超时了，界面只能说「没有建立」 |

第 4 条严格说不是 bug 修复，而是「不让宿主的二进制变大」。它只动了依赖声明和一处调用；
实际效果是在**宿主的构建**里拉起真实隧道、经公网域名访问本机入口验证过的
（`CCBRIDGE_LIVE_TUNNEL=1 cargo test --lib mobile::tunnel::live_tests -- --ignored --nocapture`）。

## 没动的地方

- `hickory-resolver` 的 `dns-over-rustls` 会带进一条旧的 rustls 0.21（库用它做 DNS-over-TLS 兜底发现）。
  那是库功能的一部分，去掉会改变行为，所以保留；对安装包体积的影响在打安装包时核对（规则 8）。
- 库自己的单元测试与 `wiremock` 那组开发依赖原样保留，但**不进本工程的门槛**：`cargo test` 不跑路径依赖的测试。
  要单独跑第 3 条那条用例：
  `cd vendor/cloudflare-quick-tunnel && cargo test --lib live_connections`，跑完删掉它生成的 `Cargo.lock` 与 `target/`。

## 升级库版本时

1. 用新版本的源码替换本目录（同样去掉 `Cargo.lock` 与 `.cargo_vcs_info.json`）。
2. `patch -p1 --dry-run < ../cloudflare-quick-tunnel-0.3.1-cc-bridge.patch`，六处逐条确认：上游可能已经修了其中几条，
   也可能改了周边代码让补丁打不上。
3. 在宿主构建里重跑上面那条真实隧道用例。
4. 更新本文件与补丁文件。
