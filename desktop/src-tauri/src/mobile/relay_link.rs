//! 中转这条外网入口：电脑主动连上中转服务器，手机访问服务器分给这台电脑的固定域名。
//!
//! 第一次用时自动登记，用户不用配置。服务器程序在 `relay-server/`；与 Cloudflare 那条怎么
//! 主备切换见 `failover.rs`。

use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cc_bridge_relay::mux::{self, Mode, OpenRequest};
use cc_bridge_relay::{
    CONNECT_PATH, HOST_HEADER, PROTOCOL, REFUSED_DISABLED, REFUSED_FULL, REFUSED_HEADER,
    REFUSED_QUOTA, REFUSED_UNKNOWN, REGISTER_PATH,
};
use reqwest::{header, StatusCode, Url};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

use super::engine::{BoxFuture, Engine, Tunnel};
use crate::ssh_crypto;

/// 软件自带的中转服务器。
const OFFICIAL_HUB: &str = "https://hub.m.ccbridges.xyz";
/// 登记得到的 `<编号>.<凭据>`，加密后放在这个文件里。不进配置表：配置会导出。
const CREDENTIAL_FILE: &str = "mobile_relay.key";
const DIAL_TIMEOUT: Duration = Duration::from_secs(15);
/// 服务器明确拒绝（流量用完、被停用）之后，这么久内不再去问。
const REFUSED_PAUSE: Duration = Duration::from_secs(60 * 60);

pub fn official_hub() -> Url {
    Url::parse(OFFICIAL_HUB).expect("内置地址是合法的 URL")
}

pub struct RelayEngine(Arc<Client>);

struct Client {
    hub: Url,
    data_dir: PathBuf,
    refused: Mutex<Option<(Instant, String)>>,
}

impl RelayEngine {
    pub fn new(hub: Url, data_dir: PathBuf) -> Self {
        Self(Arc::new(Client {
            hub,
            data_dir,
            refused: Mutex::new(None),
        }))
    }
}

impl Engine for RelayEngine {
    fn start(&self, local_port: u16) -> BoxFuture<'static, Result<Arc<dyn Tunnel>, String>> {
        let client = Arc::clone(&self.0);
        Box::pin(async move {
            let (io, host) = client.connect().await?;
            Ok(hold(io, host, local_port))
        })
    }
}

enum Refusal {
    /// 服务器没有这台电脑的登记。
    Unknown,
    /// 服务器明确拒绝，换一条网络路径也一样。
    Refused(String),
    Unreachable(String),
}

fn unreachable(e: reqwest::Error) -> Refusal {
    log::warn!("[mobile] 连不上中转服务器：{e:?}");
    Refusal::Unreachable("连不上中转服务器".into())
}

/// 没成功的回答是什么意思。不带原因头的是路上的代理或网关回的，换一条路还有希望。
fn refusal(res: &reqwest::Response) -> Refusal {
    let reason = res
        .headers()
        .get(REFUSED_HEADER)
        .and_then(|v| v.to_str().ok());
    match reason {
        Some(REFUSED_UNKNOWN) => Refusal::Unknown,
        Some(REFUSED_QUOTA) => Refusal::Refused("本月中转流量已用完（下月恢复）".into()),
        Some(REFUSED_DISABLED) => Refusal::Refused("这台电脑的中转已被停用".into()),
        Some(REFUSED_FULL) => Refusal::Refused("中转服务器暂时不接新电脑".into()),
        _ => Refusal::Unreachable(format!(
            "中转服务器没有接受连接（HTTP {}）",
            res.status().as_u16()
        )),
    }
}

impl Client {
    async fn connect(&self) -> Result<(reqwest::Upgraded, String), String> {
        if let Some((until, message)) = &*self.refused.lock().unwrap() {
            if Instant::now() < *until {
                return Err(message.clone());
            }
        }
        // 先直连：系统代理经常把境内站点绕坏；直连不通再按系统代理试一次。
        let mut last = String::new();
        for proxy in [false, true] {
            match tokio::time::timeout(DIAL_TIMEOUT, self.attempt(proxy)).await {
                Ok(Ok(connected)) => return Ok(connected),
                Ok(Err(Refusal::Refused(message))) => {
                    let until = Instant::now() + REFUSED_PAUSE;
                    *self.refused.lock().unwrap() = Some((until, message.clone()));
                    return Err(message);
                }
                Ok(Err(Refusal::Unreachable(message))) => last = message,
                Ok(Err(Refusal::Unknown)) => last = "中转服务器不认刚登记的凭据".into(),
                Err(_) => last = "连接中转服务器超时".into(),
            }
        }
        Err(last)
    }

    async fn attempt(&self, proxy: bool) -> Result<(reqwest::Upgraded, String), Refusal> {
        let http = self.http(proxy).map_err(unreachable)?;
        if let Some(credential) = self.load() {
            match self.dial(&http, &credential).await {
                // 太久没用被服务器清掉了。
                Err(Refusal::Unknown) => log::info!("[mobile] 中转登记已失效，重新登记"),
                other => return other,
            }
        }
        let credential = self.register(&http).await?;
        self.save(&credential).map_err(Refusal::Unreachable)?;
        self.dial(&http, &credential).await
    }

    fn http(&self, proxy: bool) -> reqwest::Result<reqwest::Client> {
        let mut builder = reqwest::Client::builder().http1_only();
        if !proxy {
            builder = builder.no_proxy();
        }
        // 只有本机联调用 *.localhost，Windows 不解析它；端口 0 表示沿用地址里的端口。
        if let Some(host) = self.hub.host_str().filter(|h| h.ends_with(".localhost")) {
            builder = builder.resolve(host, SocketAddr::from((Ipv4Addr::LOCALHOST, 0)));
        }
        builder.build()
    }

    fn url(&self, path: &str) -> Url {
        let mut url = self.hub.clone();
        url.set_path(path);
        url
    }

    async fn register(&self, http: &reqwest::Client) -> Result<String, Refusal> {
        let res = http
            .post(self.url(REGISTER_PATH))
            .send()
            .await
            .map_err(unreachable)?;
        if res.status() != StatusCode::OK {
            return Err(refusal(&res));
        }
        let credential = res.text().await.map_err(unreachable)?;
        // 需要网页登录的 Wi‑Fi 会用自己的页面回 200。
        let looks_right = credential
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.')
            && credential.contains('.');
        if !looks_right {
            return Err(Refusal::Unreachable("连不上中转服务器".into()));
        }
        Ok(credential)
    }

    async fn dial(
        &self,
        http: &reqwest::Client,
        credential: &str,
    ) -> Result<(reqwest::Upgraded, String), Refusal> {
        let res = http
            .get(self.url(CONNECT_PATH))
            .header(header::CONNECTION, "upgrade")
            .header(header::UPGRADE, PROTOCOL)
            .bearer_auth(credential)
            .send()
            .await
            .map_err(unreachable)?;
        if res.status() != StatusCode::SWITCHING_PROTOCOLS {
            return Err(refusal(&res));
        }
        let host = res
            .headers()
            .get(HOST_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| Refusal::Unreachable("中转服务器没有分配域名".into()))?
            .to_string();
        let io = res.upgrade().await.map_err(unreachable)?;
        Ok((io, host))
    }

    /// 没登记过、或文件解不开时为 `None`。
    fn load(&self) -> Option<String> {
        let sealed = std::fs::read_to_string(self.data_dir.join(CREDENTIAL_FILE)).ok()?;
        ssh_crypto::load_or_create_key(&self.data_dir)
            .and_then(|key| ssh_crypto::decrypt_password(&key, &sealed))
            .map_err(|e| log::warn!("[mobile] 读不出中转凭据，重新登记：{e}"))
            .ok()
    }

    fn save(&self, credential: &str) -> Result<(), String> {
        let key = ssh_crypto::load_or_create_key(&self.data_dir)?;
        let sealed = ssh_crypto::encrypt_password(&key, credential)?;
        std::fs::write(self.data_dir.join(CREDENTIAL_FILE), sealed)
            .map_err(|e| format!("保存中转凭据失败：{e}"))
    }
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
