//! 运行日志：给前端「运行日志」弹窗提供只读的日志尾部，并能定位到日志目录。
//!
//! ## 为什么只读尾部
//!
//! `app.log` 轮转上限 2MB 一份、共三份；全量读进 IPC 既没必要也会卡界面 ——
//! 排障要看的是「出事前那几十行」，所以与诊断包同口径，每份最多取尾部
//! [`crate::diagnostics::MAX_LOG_TAIL`] 字节，截断由 `diagnostics::read_log_tail`
//! 统一处理（含中文 UTF-8 边界与半截行，避免两边各写一份再各修一次）。
//!
//! ## 为什么不做写入
//!
//! 这里只有读和「在文件夹中显示」——没有任何清空、删除、改写能力，
//! 弹窗自己也只展示，不轮询。

use std::path::PathBuf;

use serde::Serialize;
use tauri::Manager;

use crate::diagnostics::read_log_tail;
use crate::logging::{logs_dir, FILE_NAME, UI_FILE_NAME};

/// 弹窗可查看的三份日志（顺序即界面标签顺序：异常单独一份优先）。
const RUNTIME_LOGS: [&str; 3] = [UI_FILE_NAME, FILE_NAME, "app.1.log"];

/// 单份日志的只读快照。
#[derive(Debug, Serialize)]
pub struct RuntimeLogFile {
    /// 文件名（`ui.log` / `app.log` / `app.1.log`），前端按它映射展示名。
    pub name: String,
    /// 文件是否存在；不存在时 `content` 为空、`error` 说明原因。
    pub exists: bool,
    /// 文件总字节数（截断前的规模）。
    pub bytes: u64,
    /// 是否只带回尾部（前面还有内容被截掉）。
    pub truncated: bool,
    /// 缺失或读取失败的原因；正常为 `None`。
    pub error: Option<String>,
    /// 日志尾部文本。
    pub content: String,
}

fn collect_logs(dir: &std::path::Path) -> Vec<RuntimeLogFile> {
    RUNTIME_LOGS
        .iter()
        .map(|name| {
            let tail = read_log_tail(&dir.join(name));
            RuntimeLogFile {
                name: (*name).to_string(),
                exists: tail.error.is_none(),
                bytes: tail.bytes,
                truncated: tail.truncated,
                error: tail.error,
                content: tail.text,
            }
        })
        .collect()
}

fn resolve_logs_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法解析应用数据目录：{e}"))?;
    Ok(logs_dir(&data_dir))
}

/// 读取三份运行日志的尾部，供「运行日志」弹窗展示。
#[tauri::command]
pub async fn read_runtime_logs(app: tauri::AppHandle) -> Result<Vec<RuntimeLogFile>, String> {
    let dir = resolve_logs_dir(&app)?;
    Ok(collect_logs(&dir))
}

/// 在系统文件管理器中定位日志目录（优先选中 `ui.log`，不存在则打开目录本身）。
// `async`：同 `reveal_install_dir`，资源管理器忙时会卡住主线程。
#[tauri::command(async)]
pub fn open_logs_dir(app: tauri::AppHandle) -> Result<String, String> {
    let dir = resolve_logs_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建日志目录：{e}"))?;
    let target = dir.join(UI_FILE_NAME);
    let target = if target.exists() { target } else { dir.clone() };
    tauri_plugin_opener::reveal_item_in_dir(&target)
        .map_err(|e| format!("打开日志目录失败：{e}"))?;
    Ok(dir.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccb-rlog-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    /// 三份日志按固定顺序返回；缺失的文件要标 `exists=false` 并给出原因，而不是静默空串。
    #[test]
    fn missing_logs_are_flagged_not_silently_empty() {
        let dir = temp_dir("missing");
        let logs = collect_logs(&dir);
        assert_eq!(logs.len(), 3);
        assert_eq!(logs[0].name, UI_FILE_NAME);
        assert_eq!(logs[1].name, FILE_NAME);
        assert_eq!(logs[2].name, "app.1.log");
        for log in &logs {
            assert!(!log.exists, "{} 不应被判为存在", log.name);
            assert_eq!(log.content, "");
            assert_eq!(log.error.as_deref(), Some("文件不存在"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 短文件全量返回、不标截断；内容与字节数以磁盘为准。
    #[test]
    fn short_log_returns_full_content_without_truncation() {
        let dir = temp_dir("short");
        let body = "[2026-12-17 10:00:00.000] BLANK 界面已 60 秒没有心跳\n";
        std::fs::write(dir.join(UI_FILE_NAME), body).expect("write");
        let logs = collect_logs(&dir);
        let ui = &logs[0];
        assert!(ui.exists);
        assert!(!ui.truncated);
        assert_eq!(ui.content, body);
        assert_eq!(ui.bytes, body.len() as u64);
        assert!(ui.error.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 超长文件只回尾部且不出现乱码（复用 diagnostics 的中文边界处理，这里守命令层）。
    #[test]
    fn long_log_is_truncated_losslessly() {
        let dir = temp_dir("long");
        let line = "错误：WebView2 环境创建失败，正在重试。\n";
        let mut body = String::from("OLD-START\n");
        while body.len() < 600 * 1024 {
            body.push_str(line);
        }
        body.push_str("NEW-END\n");
        std::fs::write(dir.join(FILE_NAME), &body).expect("write");
        let logs = collect_logs(&dir);
        let app = &logs[1];
        assert!(app.exists && app.truncated);
        assert!(app.content.contains("NEW-END"), "尾部必须保留");
        assert!(!app.content.contains("OLD-START"), "头部应被截掉");
        assert!(!app.content.contains('\u{FFFD}'), "截断后不能有乱码");
        assert_eq!(app.bytes, body.len() as u64);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
