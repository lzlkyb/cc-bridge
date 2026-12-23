//! 自建中转这条外网入口：电脑主动连上用户自己的服务器，手机访问服务器分给这台电脑的固定域名。
//!
//! 服务器程序在 `relay-server/`。与 Cloudflare 那条怎么主备切换见 `failover.rs`。

use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use cc_bridge_relay::mux::{self, Mode, OpenRequest};
use cc_bridge_relay::{CONNECT_PATH, HOST_HEADER, PROTOCOL};
use reqwest::{header, StatusCode};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

use super::engine::{BoxFuture, Engine, Tunnel};
use crate::ssh_crypto;

/// 连接码加密后放在这个文件里。不进配置表：配置会导出，也会整份交给界面。
const CODE_FILE: &str = "mobile_relay.key";
const DIAL_TIMEOUT: Duration = Duration::from_secs(15);

/// 服务器登记电脑时给出的连接码：`https://hub.<域名>/#<编号>.<凭据>`。
#[derive(Clone, PartialEq, Eq)]
pub struct RelayCode {
    url: reqwest::Url,
    credential: String,
}

impl RelayCode {
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut url = reqwest::Url::parse(text.trim()).map_err(|_| "连接码格式不对")?;
        // 明文只用于本机联调：凭据在公网上必须走 HTTPS。
        if url.scheme() != "https" && !is_localhost(&url) {
            return Err("连接码必须是 https 地址".into());
        }
        let credential = url
            .fragment()
            .filter(|f| {
                f.split_once('.')
                    .is_some_and(|(id, s)| !id.is_empty() && !s.is_empty())
            })
            .ok_or("连接码不完整，请重新复制")?
            .to_string();
        url.set_fragment(None);
        url.set_path(CONNECT_PATH);
        Ok(Self { url, credential })
    }

    /// 没配置过中转时为 `None`。
    pub fn load(data_dir: &Path) -> Option<Self> {
        let sealed = std::fs::read_to_string(data_dir.join(CODE_FILE)).ok()?;
        let code = ssh_crypto::load_or_create_key(data_dir)
            .and_then(|key| ssh_crypto::decrypt_password(&key, &sealed))
            .and_then(|text| Self::parse(&text));
        code.map_err(|e| log::warn!("[mobile] 读不出中转的连接码，只用 Cloudflare 入口：{e}"))
            .ok()
    }
}

/// 保存连接码；`None` = 不再用中转。
pub fn save_code(data_dir: &Path, text: Option<&str>) -> Result<(), String> {
    let path = data_dir.join(CODE_FILE);
    let Some(text) = text else {
        return match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("清除中转连接码失败：{e}"))
            }
            _ => Ok(()),
        };
    };
    RelayCode::parse(text)?;
    let key = ssh_crypto::load_or_create_key(data_dir)?;
    let sealed = ssh_crypto::encrypt_password(&key, text.trim())?;
    std::fs::write(&path, sealed).map_err(|e| format!("保存中转连接码失败：{e}"))
}

fn is_localhost(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|h| h.ends_with(".localhost"))
}

pub struct RelayEngine {
    pub code: RelayCode,
}

impl Engine for RelayEngine {
    fn start(&self, local_port: u16) -> BoxFuture<'static, Result<Arc<dyn Tunnel>, String>> {
        let code = self.code.clone();
        Box::pin(async move {
            // 先直连：系统代理经常把境内站点绕坏；直连不通再按系统代理试一次。
            let mut last = String::new();
            for proxy in [false, true] {
                match tokio::time::timeout(DIAL_TIMEOUT, dial(&code, proxy)).await {
                    Ok(Ok((io, host))) => return Ok(hold(io, host, local_port)),
                    Ok(Err(Refusal::Rejected(message))) => return Err(message),
                    Ok(Err(Refusal::Unreachable(message))) => last = message,
                    Err(_) => last = "连接中转服务器超时".into(),
                }
            }
            Err(last)
        })
    }
}

enum Refusal {
    /// 服务器答了话但不接受，换一条网络路径也一样。
    Rejected(String),
    Unreachable(String),
}

async fn dial(code: &RelayCode, proxy: bool) -> Result<(reqwest::Upgraded, String), Refusal> {
    let mut builder = reqwest::Client::builder().http1_only();
    if !proxy {
        builder = builder.no_proxy();
    }
    if let Some(host) = code.url.host_str().filter(|_| is_localhost(&code.url)) {
        // Windows 不解析 *.localhost；端口 0 表示沿用地址里的端口。
        builder = builder.resolve(host, SocketAddr::from((Ipv4Addr::LOCALHOST, 0)));
    }
    let unreachable = |e: reqwest::Error| {
        log::warn!("[mobile] 连不上中转服务器（走系统代理：{proxy}）：{e:?}");
        Refusal::Unreachable("连不上中转服务器，请检查网络".into())
    };
    let res = builder
        .build()
        .map_err(unreachable)?
        .get(code.url.clone())
        .header(header::CONNECTION, "upgrade")
        .header(header::UPGRADE, PROTOCOL)
        .bearer_auth(&code.credential)
        .send()
        .await
        .map_err(unreachable)?;
    match res.status() {
        StatusCode::SWITCHING_PROTOCOLS => {}
        StatusCode::UNAUTHORIZED => {
            return Err(Refusal::Rejected(
                "中转服务器不认这台电脑的连接码，请重新登记".into(),
            ))
        }
        // 路上的代理或网关也会回错误码，换一条路还有希望。
        status => {
            return Err(Refusal::Unreachable(format!(
                "中转服务器没有接受连接（HTTP {}）",
                status.as_u16()
            )))
        }
    }
    let host = res
        .headers()
        .get(HOST_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| Refusal::Rejected("中转服务器没有分配域名，请检查服务器版本".into()))?
        .to_string();
    let io = res.upgrade().await.map_err(unreachable)?;
    Ok((io, host))
}

fn hold(io: reqwest::Upgraded, host: String, local_port: u16) -> Arc<dyn Tunnel> {
    let (open, opens) = mpsc::channel(1);
    let task = tokio::spawn(async move {
        let reason = mux::run(io, Mode::Server, mux::DEAD_AFTER, opens, |mut stream| {
            // 只连本机的手机入口，往哪转不听服务器的。
            tokio::spawn(async move {
                if let Ok(mut local) = TcpStream::connect((Ipv4Addr::LOCALHOST, local_port)).await {
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut local).await;
                }
            });
        })
        .await;
        log::warn!("[mobile] 与中转服务器的连接断开：{reason}");
    });
    Arc::new(RelayTunnel {
        host,
        task,
        _open: open,
    })
}

struct RelayTunnel {
    host: String,
    task: tokio::task::JoinHandle<()>,
    /// 电脑端从不主动开流，但放开它会让长连接结束。
    _open: mpsc::Sender<OpenRequest>,
}

impl Tunnel for RelayTunnel {
    fn host(&self) -> &str {
        &self.host
    }

    fn is_alive(&self) -> bool {
        !self.task.is_finished()
    }
}

impl Drop for RelayTunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
#[path = "relay_link_tests.rs"]
mod tests;
