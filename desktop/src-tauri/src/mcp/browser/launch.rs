//! 找到并启动浏览器，拿到它的调试地址。
//!
//! 用独立的配置目录（`--user-data-dir`）：与用户日常浏览器隔离，登录状态又能长期保留。
//! Chrome 136 起本来就不允许对默认配置目录开调试端口。
//! 端口传 0 让系统分配，浏览器把实际端口写进配置目录的 `DevToolsActivePort`，不会和别的程序抢端口；
//! 调试端口默认只监听 127.0.0.1。

use std::path::{Path, PathBuf};
use std::time::Duration;

pub fn label(kind: &str) -> &'static str {
    if kind == "chrome" {
        "Chrome"
    } else {
        "Edge"
    }
}

/// 端口文件是残留的（端口已被别的程序占用）时删掉它，下次 [`ws_url`] 会重新启动浏览器。
pub fn forget(profile: &Path) {
    let _ = std::fs::remove_file(profile.join("DevToolsActivePort"));
}

/// 返回 `ws://127.0.0.1:<端口>/devtools/browser/<id>`。
///
/// 先看配置目录里的浏览器是不是还开着（上次启动的、或 cc-bridge 重启前留下的），开着就直接连；
/// 同一配置目录再启动一次只会把命令交给已有实例后退出，不会开出第二个调试端口。
pub async fn ws_url(kind: &str, profile: &Path) -> Result<String, String> {
    let port_file = profile.join("DevToolsActivePort");
    if let Some(url) = probe(&port_file).await {
        return Ok(url);
    }
    let _ = std::fs::remove_file(&port_file);
    std::fs::create_dir_all(profile).map_err(|e| format!("创建浏览器配置目录失败：{e}"))?;
    let exe = candidates(kind)
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| {
            format!(
                "没找到 {}，请确认已安装，或在设置里换一个浏览器",
                label(kind)
            )
        })?;
    std::process::Command::new(&exe)
        .arg("--remote-debugging-port=0")
        .arg(format!("--user-data-dir={}", profile.display()))
        .args([
            "--no-first-run",
            "--no-default-browser-check",
            "about:blank",
        ])
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", label(kind)))?;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if let Some(url) = probe(&port_file).await {
            return Ok(url);
        }
    }
    Err(format!(
        "{} 启动后 20 秒内没有打开调试端口（可能被公司组策略禁用）",
        label(kind)
    ))
}

async fn probe(port_file: &Path) -> Option<String> {
    let text = tokio::fs::read_to_string(port_file).await.ok()?;
    let mut lines = text.lines();
    let port: u16 = lines.next()?.trim().parse().ok()?;
    let path = lines.next()?.trim().to_string();
    // 文件可能是上次运行残留的：端口真能连上才算数。
    tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .ok()?;
    Some(format!("ws://127.0.0.1:{port}{path}"))
}

fn candidates(kind: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if cfg!(windows) {
        // Chrome 常装在用户目录（LOCALAPPDATA），只查 Program Files 会漏掉（第零期实测）。
        let rel = if kind == "chrome" {
            r"Google\Chrome\Application\chrome.exe"
        } else {
            r"Microsoft\Edge\Application\msedge.exe"
        };
        for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(var) {
                out.push(PathBuf::from(base).join(rel));
            }
        }
    } else if cfg!(target_os = "macos") {
        let app = if kind == "chrome" {
            "Google Chrome.app/Contents/MacOS/Google Chrome"
        } else {
            "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
        };
        out.push(PathBuf::from("/Applications").join(app));
        if let Some(home) = std::env::var_os("HOME") {
            out.push(PathBuf::from(home).join("Applications").join(app));
        }
    }
    out
}
