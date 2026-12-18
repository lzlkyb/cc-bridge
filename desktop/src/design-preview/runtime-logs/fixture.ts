/** 运行日志预览用 IPC 替身：只回示例数据，不触达任何真实命令。 */
export async function invoke<T>(cmd: string): Promise<T> {
  if (cmd === "read_runtime_logs") return SAMPLE as T;
  if (cmd === "open_logs_dir") return "C:\\Users\\demo\\AppData\\Roaming\\com.ccbridge.desktop\\logs" as T;
  throw new Error(`预览未实现：${cmd}`);
}

export async function invokeOrToast<T>(cmd: string): Promise<T | undefined> {
  return invoke<T>(cmd);
}

export async function listen(): Promise<() => void> {
  return () => undefined;
}

export const SAMPLE = [
  {
    name: "ui.log",
    exists: true,
    bytes: 5720,
    truncated: false,
    error: null,
    content: [
      "[2026-12-16 14:09:08.842] HIJACK 启动时检测到 WEBVIEW2_USER_DATA_FOLDER 被第三方软件写入，已在本进程内清除",
      "[2026-12-16 18:13:57.515] HIJACK 启动时检测到 WEBVIEW2_USER_DATA_FOLDER 被第三方软件写入，已在本进程内清除",
      "[2026-12-17 09:40:26.066] BLANK 界面已 60 秒没有心跳，窗口可见但前端未响应，疑似白屏",
      "[2026-12-17 09:41:02.101] PANIC 线程 main 在 src-tauri/src/main.rs:812:17 崩溃：called `Option::unwrap()` on a `None` value",
      "[2026-12-17 09:41:05.400] ERROR [ui] 渲染异常：TypeError: Cannot read properties of undefined",
    ].join("\n"),
  },
  {
    name: "app.log",
    exists: true,
    bytes: 1_392_673,
    truncated: true,
    error: null,
    content: [
      "[2026-12-17T01:40:32Z INFO  cc_bridge_desktop::logging] 日志文件：C:\\Users\\demo\\AppData\\Roaming\\com.ccbridge.desktop\\logs\\app.log",
      "[2026-12-17T01:40:33Z INFO  mcp::probe] 客户端能力 method=tools/list protocol=2026-07-28 client=claude-code/2.1.332",
      "[2026-12-17T01:44:23Z INFO  cc_bridge_desktop::mobile::tunnel] [mobile] 外网入口已建立：demo.trycloudflare.com",
      "[2026-12-17T01:44:24Z WARN  cc_bridge_desktop::mac_window::appkit] macOS main window fullscreen transition did not complete",
      "[2026-12-17T01:44:25Z ERROR cc_bridge_desktop::ssh_cmds] SSH 通道中断：connection reset by peer",
    ].join("\n"),
  },
  { name: "app.1.log", exists: false, bytes: 0, truncated: false, error: "文件不存在", content: "" },
];
