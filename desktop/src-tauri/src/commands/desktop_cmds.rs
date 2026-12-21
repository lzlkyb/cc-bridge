//! 「允许 AI 查看电脑上的应用」设置页用：添加「不允许的应用」时的候选、Java Access Bridge 启用状态与一键启用。

use crate::mcp::desktop;

/// 正在运行、有窗口的程序名（小写、去重），不含 cc-bridge 自己。
#[tauri::command]
pub async fn desktop_running_apps() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| {
        let mut v: Vec<String> = desktop::windows()?
            .into_iter()
            .map(|a| a.app.to_lowercase())
            .filter(|a| !desktop::blocked(&[], a))
            .collect();
        v.sort();
        v.dedup();
        Ok(v)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn desktop_java_bridge_enabled() -> bool {
    desktop::jab_enabled()
}

/// 只对之后启动的 Java 程序生效，已经开着的要重启。
#[tauri::command]
pub fn desktop_enable_java_bridge() -> Result<(), String> {
    desktop::enable_jab()
}
