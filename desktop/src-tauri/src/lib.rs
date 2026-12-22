pub mod audit;
pub mod backup;
pub mod branding;
pub mod browse;
/// 历史对话：扫 CLI 自己的 `~/.claude/projects/*.jsonl`，把任意旧会话读回来。
pub mod cc_history;
/// CC 对话（Claude Code 图形客户端）。协议解析 / 进程 / 事件流水 / 会话管理。
pub mod cc_session;
/// 带超时的子进程输出采集（powershell / netsh 这类可能久不返回的调用必须走它）。
pub mod child_proc;
pub mod commands;
pub mod config;
pub mod connection_access;
pub mod connection_tray;
pub mod db;
pub mod diagnostics;
pub mod diff_utils;
pub mod encoding;
pub mod firewall;
pub mod firewall_diag;
pub mod forward_ownership;
/// 主线程卡住时在做什么、上次是否正常退出，给诊断用。
pub mod health;
pub mod ip_watch;
/// 变更日志（开放能力）：写类工具每改一个文件追加一条 JSONL 记录。
pub mod journal;
/// 主程序日志落盘（release 下没有控制台，日志必须自己写文件）。
pub mod logging;
#[cfg(any(target_os = "macos", test))]
pub mod mac_window;
pub mod mcp;
/// 手机扫码连桥：手机专用入口、配对码、设备令牌、隧道引擎。
pub mod mobile;
pub mod network;
/// macOS GUI 启动时的 `PATH` 补全（launchd 给的 PATH 里没有 Homebrew / nvm 目录）。
pub mod path_env;
/// 进程与机器的资源快照（内存、系统版本、已运行时长），给诊断用。
pub mod proc_stats;
/// 模型中转：上游 Anthropic 请求透传（P0 阶段只有探测骨架）。
pub mod relay;
/// 统一搜索核心：Phase 0 先提供与 `search_files` 行为一致的扫描门面，
/// 后续索引/规划/验证都从这里接入（见 docs/统一搜索索引整体方案-2026-12-02.md）。
pub mod search_core;
pub mod security;
/// SSH 终端密码加密（S1 凭据加密落盘）。
pub mod ssh_crypto;
pub mod ssh_helper;
pub mod ssh_output;
/// 跳板机（ProxyJump）参数拼接与两段登录的凭据派发。
pub mod ssh_proxy;
/// 端口转发：规则校验、`-L/-R/-D` 参数、`ssh -v` 输出解析。
pub mod ssh_tunnel;
mod ssh_tunnel_guard;
pub mod stable_connect;
pub mod stable_discovery;
pub mod state;
pub mod storage_maintenance;
pub mod timing;
/// macOS 菜单栏状态图标的形状绘制（模板图标只取 alpha，颜色传不了状态）。
pub mod tray_shape;
/// 托管隧道的本地转发中继：统计双向字节，供接入卡片展示实时流量。
mod tunnel_traffic;
pub mod utf8_stream;
