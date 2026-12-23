//! 服务器端：收电脑的长连接，按子域名把手机的请求转过去。
//!
//! 只说明文 HTTP，HTTPS 由前面的 Caddy 解开。Caddy 必须用自己看到的来源**覆盖**写入
//! `X-Real-IP`：手机入口按来源 IP 限流与封禁，这个值错了，所有手机会共用一份额度。

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode, Version};
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Semaphore};

use crate::meter::{Meter, Metered};
use crate::mux::{self, Mode, OpenRequest};
use crate::registry::{self, Computer, Registry};
use crate::{
    CONNECT_PATH, HOST_HEADER, HUB, PROTOCOL, REFUSED_DISABLED, REFUSED_FULL, REFUSED_HEADER,
    REFUSED_QUOTA, REFUSED_UNKNOWN, REGISTER_PATH,
};

/// 一台电脑同时在转的请求数。低于多路复用的上限（256）：流的回收比请求结束晚一拍，
/// 顶到那个上限会让整条长连接断开。
const MAX_REQUESTS: usize = 128;

type Body = BoxBody<Bytes, hyper::Error>;

/// 给所有人共用的一台小服务器定的限制。
#[derive(Clone, Copy)]
pub struct Limits {
    /// 每台电脑每个方向的速度。
    pub bytes_per_sec: u64,
    /// 每台电脑每月的流量。
    pub monthly_bytes: u64,
    /// 全部电脑每月合计：到了就全部断开，下月再接。
    pub total_bytes: u64,
    pub computers: usize,
    /// 同一来源每天最多登记几台。一个办公室共用一个出口，不能太小。
    pub registrations_per_day: u32,
    /// 多久把流量记进文件、并断开超额与被停用的电脑。
    pub settle_every: Duration,
}

pub const LIMITS: Limits = Limits {
    bytes_per_sec: 3_000_000 / 8,
    monthly_bytes: 5_000_000_000,
    total_bytes: 400_000_000_000,
    computers: 200,
    registrations_per_day: 20,
    settle_every: Duration::from_secs(30),
};

/// 一台在线的电脑。
#[derive(Clone)]
struct Link {
    open: mpsc::Sender<OpenRequest>,
    requests: Arc<Semaphore>,
    meter: Arc<Meter>,
}

pub struct Server {
    domain: String,
    data: PathBuf,
    limits: Limits,
    links: Mutex<HashMap<String, Link>>,
    /// 今天（第几天）各来源登记了几台。
    registrations: Mutex<(i64, HashMap<IpAddr, u32>)>,
}

impl Server {
    pub fn new(domain: &str, data: PathBuf, limits: Limits) -> Arc<Self> {
        Arc::new(Self {
            domain: domain.to_ascii_lowercase(),
            data,
            limits,
            links: Mutex::default(),
            registrations: Mutex::default(),
        })
    }

    pub async fn serve(self: Arc<Self>, listener: TcpListener) {
        let mut settle = tokio::time::interval(self.limits.settle_every);
        loop {
            let accepted = tokio::select! {
                accepted = listener.accept() => accepted,
                _ = settle.tick() => {
                    self.settle();
                    continue;
                }
            };
            let (stream, peer) = match accepted {
                Ok(accepted) => accepted,
                Err(e) => {
                    // 多半是文件句柄用完，歇一下再收，不空转。
                    eprintln!("接受连接失败：{e}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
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
            return match (req.method(), req.uri().path()) {
                (&Method::POST, REGISTER_PATH) => {
                    self.register(source_ip(req.headers(), peer.ip()))
                }
                (_, CONNECT_PATH) => self.accept_computer(req),
                _ => text(StatusCode::NOT_FOUND, "没有这个地址"),
            };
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

    fn register(&self, source: IpAddr) -> Response<Body> {
        let now = registry::now();
        let mut registrations = self.registrations.lock().unwrap();
        let today = now / (24 * 60 * 60);
        if registrations.0 != today {
            *registrations = (today, HashMap::new());
        }
        let count = registrations.1.entry(source).or_default();
        if *count >= self.limits.registrations_per_day {
            return refuse(StatusCode::TOO_MANY_REQUESTS, REFUSED_FULL);
        }
        let registered = registry::update(&self.data, |registry| {
            registry.purge(now);
            Ok((registry.computers.len() < self.limits.computers).then(|| registry.register(now)))
        });
        match registered {
            Ok(Some(credential)) => {
                *count += 1;
                text(StatusCode::OK, credential)
            }
            Ok(None) => refuse(StatusCode::TOO_MANY_REQUESTS, REFUSED_FULL),
            Err(e) => broken(e),
        }
    }

    fn within_quota(&self, registry: &Registry, computer: &Computer) -> bool {
        computer.bytes < self.limits.monthly_bytes && registry.total_bytes < self.limits.total_bytes
    }

    /// 把各台刚用掉的流量记进文件，并断开超额、被停用的电脑。
    fn settle(&self) {
        let mut links = self.links.lock().unwrap();
        if links.is_empty() {
            return;
        }
        let now = registry::now();
        let kept = registry::update(&self.data, |registry| {
            for (id, link) in links.iter() {
                registry.record(id, link.meter.take(), now);
            }
            registry.purge(now);
            let keep = |(id, computer): (&String, &Computer)| {
                (!computer.disabled && self.within_quota(registry, computer)).then(|| id.clone())
            };
            Ok(registry
                .computers
                .iter()
                .filter_map(keep)
                .collect::<HashSet<_>>())
        });
        match kept {
            // 放开发送端，那条长连接随之结束。
            Ok(kept) => links.retain(|id, _| kept.contains(id)),
            Err(e) => eprintln!("{e}"),
        }
    }

    /// 电脑接入。校验通过后把这条 HTTP 连接升级成长连接。
    fn accept_computer(self: Arc<Self>, mut req: Request<Incoming>) -> Response<Body> {
        let headers = req.headers();
        if upgrade_protocol(headers) != Some(PROTOCOL) {
            return text(StatusCode::NOT_FOUND, "没有这个地址");
        }
        let registry = match registry::load(&self.data) {
            Ok(registry) => registry,
            Err(e) => return broken(e),
        };
        let found = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| registry.find(v.to_str().ok()?.strip_prefix("Bearer ")?));
        let Some((id, computer)) = found else {
            return refuse(StatusCode::UNAUTHORIZED, REFUSED_UNKNOWN);
        };
        if computer.disabled {
            return refuse(StatusCode::FORBIDDEN, REFUSED_DISABLED);
        }
        if !self.within_quota(&registry, computer) {
            return refuse(StatusCode::TOO_MANY_REQUESTS, REFUSED_QUOTA);
        }
        let id = id.to_string();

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
        let meter = Arc::new(Meter::new(self.limits.bytes_per_sec));
        let link = Link {
            open: open.clone(),
            requests: Arc::new(Semaphore::new(MAX_REQUESTS)),
            meter: Arc::clone(&meter),
        };
        // 同一台电脑重连时旧连接可能还没发现自己断了：直接顶掉，旧的随发送端放开而结束。
        self.links.lock().unwrap().insert(id.clone(), link);
        // 自己手里这份只用来认人，不能让连接因它而一直不结束。
        let mine = open.downgrade();
        drop(open);
        println!("{id} 已接入");
        let reason = mux::run(io, Mode::Client, mux::DEAD_AFTER, opens, drop).await;
        println!("{id} 已断开：{reason}");
        let recorded = registry::update(&self.data, |registry| {
            registry.record(&id, meter.take(), registry::now());
            Ok(())
        });
        if let Err(e) = recorded {
            eprintln!("{e}");
        }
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

    let stream = Metered::new(stream, link.meter);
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
    // 前面的代理可能用 HTTP/1.0 转过来，那样写不了分块正文。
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
    let ip = source_ip(headers, peer);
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

/// 只有本机的 Caddy 能替别人报来源；直接连上来的人只算他自己。
fn source_ip(headers: &HeaderMap, peer: IpAddr) -> IpAddr {
    headers
        .get("x-real-ip")
        .filter(|_| peer.is_loopback())
        .and_then(|v| v.to_str().ok()?.trim().parse().ok())
        .unwrap_or(peer)
}

fn upgrade_protocol(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::UPGRADE)?.to_str().ok()
}

fn refuse(status: StatusCode, reason: &'static str) -> Response<Body> {
    let mut res = text(status, reason);
    res.headers_mut()
        .insert(REFUSED_HEADER, HeaderValue::from_static(reason));
    res
}

fn broken(reason: String) -> Response<Body> {
    eprintln!("{reason}");
    text(
        StatusCode::INTERNAL_SERVER_ERROR,
        "中转服务器的登记文件有问题",
    )
}

fn text(status: StatusCode, message: impl Into<Bytes>) -> Response<Body> {
    let mut res = Response::new(
        Full::new(message.into())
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

        // 经本机 Caddy 来：来源取它写的 X-Real-IP。
        let mut headers = forged();
        rewrite_headers(&mut headers, "127.0.0.1".parse().unwrap(), false);
        assert_eq!(headers["cf-connecting-ip"], "203.0.113.9");
        assert_eq!(headers["x-forwarded-proto"], "https");
        assert_eq!(headers["cookie"], "keep=1");
        assert_eq!(headers.len(), 3, "{headers:?}");

        // 绕过 Caddy 直接连上来：自称的来源不算数。
        let mut headers = forged();
        rewrite_headers(&mut headers, "198.51.100.7".parse().unwrap(), false);
        assert_eq!(headers["cf-connecting-ip"], "198.51.100.7");
    }
}
