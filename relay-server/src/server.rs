//! 服务器端：收电脑的长连接，按子域名把手机的请求转过去。
//!
//! 只说明文 HTTP，HTTPS 由前面的 Nginx 解开。Nginx 必须用自己看到的来源**覆盖**写入
//! `X-Real-IP`：手机入口按来源 IP 限流与封禁，这个值错了，所有手机会共用一份额度。

use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode, Version};
use hyper_util::rt::TokioIo;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Semaphore};

use crate::mux::{self, Mode, OpenRequest};
use crate::{CONNECT_PATH, HOST_HEADER, HUB, PROTOCOL};

/// 一台电脑同时在转的请求数。低于多路复用的上限（256）：流的回收比请求结束晚一拍，
/// 顶到那个上限会让整条长连接断开。
const MAX_REQUESTS: usize = 128;

type Body = BoxBody<Bytes, hyper::Error>;

/// 登记过的电脑：编号 → 名字与凭据的哈希。
#[derive(Debug, Default, Serialize, Deserialize)]
struct Computers(BTreeMap<String, Computer>);

#[derive(Debug, Serialize, Deserialize)]
struct Computer {
    name: String,
    secret_sha256: String,
}

fn load(path: &PathBuf) -> Result<Computers, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("登记文件内容不对：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Computers::default()),
        Err(e) => Err(format!("读不了登记文件：{e}")),
    }
}

/// 登记一台电脑，返回要填到电脑上的连接码。凭据只在这里出现一次，文件里只存哈希。
pub fn add_computer(path: &PathBuf, domain: &str, name: &str) -> Result<String, String> {
    let mut computers = load(path)?;
    let mut rng = rand::thread_rng();
    let id: String = (0..12)
        .map(|_| char::from(b"abcdefghijkmnpqrstuvwxyz23456789"[rng.gen_range(0..32)]))
        .collect();
    let secret = hex(&rng.gen::<[u8; 32]>());
    computers.0.insert(
        id.clone(),
        Computer {
            name: name.to_string(),
            secret_sha256: hash(&secret),
        },
    );
    let text = serde_json::to_string_pretty(&computers).map_err(|e| e.to_string())?;
    // 先写旁边再改名：写到一半断电不会把已登记的电脑全丢掉。
    let temp = path.with_extension("tmp");
    std::fs::write(&temp, text)
        .and_then(|_| std::fs::rename(&temp, path))
        .map_err(|e| format!("写不了登记文件：{e}"))?;
    Ok(format!("https://{HUB}.{domain}/#{id}.{secret}"))
}

fn hash(secret: &str) -> String {
    hex(&Sha256::digest(secret.as_bytes()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 一台在线的电脑。
#[derive(Clone)]
struct Link {
    open: mpsc::Sender<OpenRequest>,
    requests: Arc<Semaphore>,
}

pub struct Server {
    domain: String,
    data: PathBuf,
    links: Mutex<HashMap<String, Link>>,
}

impl Server {
    pub fn new(domain: &str, data: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            domain: domain.to_ascii_lowercase(),
            data,
            links: Mutex::default(),
        })
    }

    pub async fn serve(self: Arc<Self>, listener: TcpListener) {
        loop {
            let (stream, peer) = match listener.accept().await {
                Ok(accepted) => accepted,
                Err(e) => {
                    // 多半是文件句柄用完，歇一下再收，不空转。
                    eprintln!("接受连接失败：{e}");
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    continue;
                }
            };
            let server = Arc::clone(&self);
            tokio::spawn(async move {
                let service = service_fn(move |req| {
                    let server = Arc::clone(&server);
                    async move { Ok::<_, Infallible>(server.handle(req, peer).await) }
                });
                // 出错只可能是对方断开或发来的不是 HTTP，没有要处理的。
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades()
                    .await;
            });
        }
    }

    async fn handle(self: Arc<Self>, req: Request<Incoming>, peer: SocketAddr) -> Response<Body> {
        let host = req
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let name = host
            .split(':')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let Some(id) = name
            .strip_suffix(&self.domain)
            .and_then(|rest| rest.strip_suffix('.'))
        else {
            return text(StatusCode::NOT_FOUND, "没有这个地址");
        };
        if id == HUB {
            return self.accept_computer(req);
        }
        // 没登记的编号与不在线的电脑回同一句话，不让人试出哪些编号存在。
        let link = self.links.lock().unwrap().get(id).cloned();
        let Some(link) = link else {
            return text(
                StatusCode::SERVICE_UNAVAILABLE,
                "电脑不在线，请确认电脑上的 CC Bridge 已打开",
            );
        };
        match forward(req, link, peer.ip()).await {
            Ok(res) => res,
            Err((status, message)) => text(status, message),
        }
    }

    /// 电脑接入。校验通过后把这条 HTTP 连接升级成长连接。
    fn accept_computer(self: Arc<Self>, mut req: Request<Incoming>) -> Response<Body> {
        let headers = req.headers();
        if req.uri().path() != CONNECT_PATH || upgrade_protocol(headers) != Some(PROTOCOL) {
            return text(StatusCode::NOT_FOUND, "没有这个地址");
        }
        let computers = match load(&self.data) {
            Ok(computers) => computers,
            Err(e) => {
                eprintln!("{e}");
                return text(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "中转服务器的登记文件有问题",
                );
            }
        };
        let id = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer ")?.split_once('.'))
            .filter(|(id, secret)| {
                computers
                    .0
                    .get(*id)
                    .is_some_and(|computer| computer.secret_sha256 == hash(secret))
            })
            .map(|(id, _)| id.to_string());
        let Some(id) = id else {
            return text(StatusCode::UNAUTHORIZED, "凭据不对");
        };

        let host = format!("{id}.{}", self.domain);
        let upgrade = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            match upgrade.await {
                Ok(io) => self.hold(id, TokioIo::new(io)).await,
                Err(e) => eprintln!("{id} 接入没有完成：{e}"),
            }
        });
        let mut res = text(StatusCode::SWITCHING_PROTOCOLS, "");
        let headers = res.headers_mut();
        headers.remove(header::CONTENT_TYPE);
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static(PROTOCOL));
        headers.insert(
            HOST_HEADER,
            HeaderValue::from_str(&host).expect("编号与域名都是 ASCII"),
        );
        res
    }

    /// 持有一台电脑的长连接直到断开。
    async fn hold(
        &self,
        id: String,
        io: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    ) {
        let (open, opens) = mpsc::channel(MAX_REQUESTS);
        let link = Link {
            open: open.clone(),
            requests: Arc::new(Semaphore::new(MAX_REQUESTS)),
        };
        // 同一台电脑重连时旧连接可能还没发现自己断了：直接顶掉，旧的随发送端放开而结束。
        self.links.lock().unwrap().insert(id.clone(), link);
        // 自己手里这份只用来认人，不能让连接因它而一直不结束。
        let mine = open.downgrade();
        drop(open);
        println!("{id} 已接入");
        let reason = mux::run(io, Mode::Client, mux::DEAD_AFTER, opens, drop).await;
        println!("{id} 已断开：{reason}");
        let mut links = self.links.lock().unwrap();
        let still_mine = links.get(&id).is_some_and(|link| {
            mine.upgrade()
                .is_some_and(|open| open.same_channel(&link.open))
        });
        if still_mine {
            links.remove(&id);
        }
    }
}

type ForwardError = (StatusCode, &'static str);

const LOST: ForwardError = (StatusCode::BAD_GATEWAY, "与电脑的连接断了，请稍后再试");

async fn forward(
    mut req: Request<Incoming>,
    link: Link,
    peer: IpAddr,
) -> Result<Response<Body>, ForwardError> {
    let permit = Arc::new(link.requests.try_acquire_owned().map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "同时访问这台电脑的请求太多，请稍后再试",
        )
    })?);
    let (tx, rx) = oneshot::channel();
    link.open.send(tx).await.map_err(|_| LOST)?;
    // 放开手里这份发送端：否则一次很长的请求会让被顶掉的旧连接迟迟不结束。
    drop(link.open);
    let stream = rx.await.map_err(|_| LOST)?;

    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| LOST)?;
    let held = Arc::clone(&permit);
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
        drop(held);
    });

    let phone = upgrade_protocol(req.headers())
        .is_some()
        .then(|| hyper::upgrade::on(&mut req));
    rewrite_headers(req.headers_mut(), peer, phone.is_some());
    // Nginx 可能用 HTTP/1.0 转过来，那样写不了分块正文。
    *req.version_mut() = Version::HTTP_11;
    let mut res = sender.send_request(req).await.map_err(|_| LOST)?;

    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        if let Some(phone) = phone {
            let computer = hyper::upgrade::on(&mut res);
            tokio::spawn(async move {
                if let (Ok(phone), Ok(computer)) = tokio::join!(phone, computer) {
                    let _ = tokio::io::copy_bidirectional(
                        &mut TokioIo::new(phone),
                        &mut TokioIo::new(computer),
                    )
                    .await;
                }
                // 升级后上面那个任务就结束了，流还占着：名额要留到 WebSocket 断开。
                drop(permit);
            });
        }
    } else {
        res.headers_mut().remove(header::CONNECTION);
    }
    Ok(res.map(|body| body.boxed()))
}

/// 来源信息一律由这里写，外部带来的全部删掉：手机入口在回环上信任 `CF-Connecting-IP` 与
/// `X-Forwarded-Proto`，放过一个伪造的，按来源的限流与封禁就形同虚设。
fn rewrite_headers(headers: &mut HeaderMap, peer: IpAddr, upgrade: bool) {
    // 只有本机的 Nginx 能替别人报来源；直接连上来的人只算他自己。
    let ip = headers
        .get("x-real-ip")
        .filter(|_| peer.is_loopback())
        .and_then(|v| v.to_str().ok()?.trim().parse::<IpAddr>().ok())
        .unwrap_or(peer);
    let forged: Vec<_> = headers
        .keys()
        .filter(|name| {
            let name = name.as_str();
            name.starts_with("x-forwarded-")
                || name.starts_with("cf-")
                || matches!(name, "forwarded" | "x-real-ip" | "true-client-ip")
        })
        .cloned()
        .collect();
    for name in forged {
        headers.remove(name);
    }
    if !upgrade {
        headers.remove(header::CONNECTION);
    }
    headers.insert(
        "cf-connecting-ip",
        HeaderValue::from_str(&ip.to_string()).expect("IP 都是 ASCII"),
    );
    headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
}

fn upgrade_protocol(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::UPGRADE)?.to_str().ok()
}

fn text(status: StatusCode, message: &'static str) -> Response<Body> {
    let mut res = Response::new(
        Full::new(Bytes::from_static(message.as_bytes()))
            .map_err(|never| match never {})
            .boxed(),
    );
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forged_origin_headers_never_reach_the_computer() {
        let forged = || {
            let mut headers = HeaderMap::new();
            for (name, value) in [
                ("cf-connecting-ip", "1.1.1.1"),
                ("cf-ray", "x"),
                ("x-forwarded-for", "1.1.1.1"),
                ("x-forwarded-host", "evil"),
                ("x-forwarded-proto", "http"),
                ("forwarded", "for=1.1.1.1"),
                ("x-real-ip", "203.0.113.9"),
                ("cookie", "keep=1"),
            ] {
                headers.insert(name, HeaderValue::from_static(value));
            }
            headers
        };

        // 经本机 Nginx 来：来源取它写的 X-Real-IP。
        let mut headers = forged();
        rewrite_headers(&mut headers, "127.0.0.1".parse().unwrap(), false);
        assert_eq!(headers["cf-connecting-ip"], "203.0.113.9");
        assert_eq!(headers["x-forwarded-proto"], "https");
        assert_eq!(headers["cookie"], "keep=1");
        assert_eq!(headers.len(), 3, "{headers:?}");

        // 绕过 Nginx 直接连上来：自称的来源不算数。
        let mut headers = forged();
        rewrite_headers(&mut headers, "198.51.100.7".parse().unwrap(), false);
        assert_eq!(headers["cf-connecting-ip"], "198.51.100.7");
    }

    #[test]
    fn only_the_hash_of_a_credential_is_stored() {
        let path = std::env::temp_dir().join(format!("ccb-relay-{}.json", std::process::id()));
        let code = add_computer(&path, "m.example.com", "甲").unwrap();
        let second = add_computer(&path, "m.example.com", "乙").unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        for code in [code, second] {
            let (id, secret) = code
                .strip_prefix("https://hub.m.example.com/#")
                .and_then(|rest| rest.split_once('.'))
                .expect(&code);
            assert!(text.contains(id), "两台都要在");
            assert!(!text.contains(secret));
            assert!(text.contains(&hash(secret)));
        }
    }
}
