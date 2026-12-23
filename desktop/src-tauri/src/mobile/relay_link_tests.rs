//! 真的中转服务器 + 真的长连接，全在回环上跑。公网 HTTPS 那一段（Nginx、证书、解析）不在这里。

use std::path::Path;

use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use cc_bridge_relay::registry;
use cc_bridge_relay::server::{Limits, Server, LIMITS};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite;

use super::super::reach::Reachability;
use super::super::runtime::MobileRuntime;
use super::super::testing::{state, state_with};
use super::super::tunnel::TunnelState;
use super::*;

struct Relay {
    port: u16,
    task: tokio::task::JoinHandle<()>,
}

/// 不限速，免得大文件用例跑一分钟。
const FAST: Limits = Limits {
    bytes_per_sec: 1_000_000_000,
    settle_every: Duration::from_millis(100),
    ..LIMITS
};

/// 起一个中转，登记文件放在 `dir`。
async fn relay(dir: &Path, limits: Limits) -> Relay {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::new("localhost", dir.join("computers.json"), limits);
    let task = tokio::spawn(server.serve(listener));
    Relay { port, task }
}

impl Relay {
    fn hub(&self) -> Url {
        Url::parse(&format!("http://hub.localhost:{}", self.port)).unwrap()
    }

    /// 用 `dir` 里的凭据接入，没有就先登记。
    async fn connect(&self, dir: &Path, local_port: u16) -> Result<Arc<dyn Tunnel>, String> {
        RelayEngine::new(self.hub(), dir.to_path_buf())
            .start(local_port)
            .await
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

async fn echo(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        while let Some(Ok(message @ Message::Text(_))) = socket.recv().await {
            if socket.send(message).await.is_err() {
                break;
            }
        }
    })
}

const BIG: usize = 20 * 1024 * 1024;

async fn local_app() -> u16 {
    let app = Router::new()
        .route("/big", get(|| async { vec![7u8; BIG] }))
        .route(
            "/len",
            post(|body: axum::body::Bytes| async move { body.len().to_string() })
                .layer(axum::extract::DefaultBodyLimit::disable()),
        )
        .route(
            "/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                "ok"
            }),
        )
        .route(
            "/origin",
            get(|headers: axum::http::HeaderMap| async move {
                headers["cf-connecting-ip"].to_str().unwrap().to_string()
            }),
        )
        .route("/ws", get(echo));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_kind_of_traffic_gets_through() {
    let state = state("relay-traffic");
    let relay = relay(&state.data_dir, FAST).await;
    let tunnel = relay
        .connect(&state.data_dir, local_app().await)
        .await
        .expect("接入");
    let base = format!("http://127.0.0.1:{}", relay.port);
    let request = |method, path: &str| {
        client()
            .request(method, format!("{base}{path}"))
            .header("host", tunnel.host())
    };
    use reqwest::Method;

    let big = request(Method::GET, "/big").send().await.unwrap();
    assert_eq!(big.bytes().await.unwrap().len(), BIG);
    let sent = request(Method::POST, "/len")
        .body(vec![1u8; BIG])
        .send()
        .await
        .unwrap();
    assert_eq!(sent.text().await.unwrap(), BIG.to_string());

    // 100 个请求同时在路上：排队执行的话要 30 秒。
    let started = Instant::now();
    let all = (0..100).map(|_| request(Method::GET, "/slow").send());
    for res in futures_util::future::join_all(all).await {
        assert_eq!(res.unwrap().status(), StatusCode::OK);
    }
    assert!(started.elapsed() < Duration::from_secs(10), "没有并发");

    relay.task.abort();
}

async fn open_ws(
    port: u16,
    host: &str,
) -> Result<tokio_tungstenite::WebSocketStream<TcpStream>, tungstenite::Error> {
    let mut request = tungstenite::client::IntoClientRequest::into_client_request(format!(
        "ws://127.0.0.1:{port}/ws"
    ))?;
    request.headers_mut().insert("host", host.parse().unwrap());
    let tcp = TcpStream::connect(("127.0.0.1", port)).await?;
    Ok(tokio_tungstenite::client_async(request, tcp).await?.0)
}

/// 开着的 WebSocket 也占名额：不算进去的话，开多了会顶到多路复用的上限，整条长连接断开。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_websockets_count_towards_the_limit() {
    let state = state("relay-ws");
    let relay = relay(&state.data_dir, FAST).await;
    let tunnel = relay
        .connect(&state.data_dir, local_app().await)
        .await
        .expect("接入");
    let mut sockets = Vec::new();
    for _ in 0..128 {
        sockets.push(open_ws(relay.port, tunnel.host()).await.expect("握手"));
    }
    match open_ws(relay.port, tunnel.host()).await {
        Err(tungstenite::Error::Http(res)) => assert_eq!(res.status().as_u16(), 503),
        other => panic!("第 129 条应该被拒绝：{:?}", other.map(|_| ())),
    }
    for ws in &mut sockets {
        for text in ["一", "二"] {
            ws.send(tungstenite::Message::text(text)).await.unwrap();
            assert_eq!(ws.next().await.unwrap().unwrap().into_text().unwrap(), text);
        }
    }

    drop(sockets);
    let deadline = Instant::now() + Duration::from_secs(10);
    while open_ws(relay.port, tunnel.host()).await.is_err() {
        assert!(Instant::now() < deadline, "断开后名额没有还回来");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    relay.task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_newest_connection_wins_and_offline_is_said_plainly() {
    let state = state("relay-replace");
    let dir = &state.data_dir;
    let relay = relay(dir, FAST).await;
    let app = local_app().await;
    let get = |host: String| {
        client()
            .get(format!("http://127.0.0.1:{}/slow", relay.port))
            .header("host", host)
            .send()
    };
    let wait_status = |host: String, want: StatusCode| async move {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let status = get(host.clone()).await.unwrap().status();
            if status == want {
                return;
            }
            assert!(Instant::now() < deadline, "等不到 {want}，现在是 {status}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };

    let old = relay.connect(dir, app).await.expect("第一次接入");
    let host = old.host().to_string();
    wait_status(host.clone(), StatusCode::OK).await;
    let new = relay.connect(dir, app).await.expect("同一台电脑再接入");
    assert_eq!(new.host(), host, "地址不变");
    let deadline = Instant::now() + Duration::from_secs(10);
    while old.is_alive() {
        assert!(Instant::now() < deadline, "旧连接没有被顶掉");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(old);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        get(host.clone()).await.unwrap().status(),
        StatusCode::OK,
        "旧连接收尾不能把新连接也注销"
    );

    drop(new);
    wait_status(host, StatusCode::SERVICE_UNAVAILABLE).await;
    assert_eq!(
        get("nobody.localhost".into()).await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );

    relay.task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_forgotten_computer_registers_again_but_a_disabled_one_stays_out() {
    let state = state("relay-register");
    let dir = &state.data_dir;
    let data = dir.join("computers.json");
    let relay = relay(dir, FAST).await;
    let app = local_app().await;
    let id_of = |tunnel: &Arc<dyn Tunnel>| tunnel.host().split_once('.').unwrap().0.to_string();
    let gone = |tunnel: Arc<dyn Tunnel>| async move {
        let deadline = Instant::now() + Duration::from_secs(10);
        while tunnel.is_alive() {
            assert!(Instant::now() < deadline, "连接没有被断开");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };

    let first = relay.connect(dir, app).await.expect("自动登记");
    let first_id = id_of(&first);
    let stored = std::fs::read_to_string(dir.join(CREDENTIAL_FILE)).unwrap();
    assert!(!stored.contains(&first_id), "落盘的必须是密文");

    // 太久没用被服务器清掉：自动重新登记，用户什么都不用做。
    registry::update(&data, |r| {
        r.computers.clear();
        Ok(())
    })
    .unwrap();
    gone(first).await;
    let second = relay.connect(dir, app).await.expect("重新登记");
    let second_id = id_of(&second);
    assert_ne!(first_id, second_id);

    registry::update(&data, |r| {
        r.computers.get_mut(&second_id).unwrap().disabled = true;
        Ok(())
    })
    .unwrap();
    gone(second).await;
    let error = relay.connect(dir, app).await.err().expect("停用了");
    assert!(error.contains("停用"), "{error}");
    let left = registry::load(&data).unwrap().computers;
    assert_eq!(
        left.into_keys().collect::<Vec<_>>(),
        [second_id],
        "不能借重新登记绕过停用"
    );
    relay.task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_computer_over_its_monthly_traffic_is_cut_off() {
    let state = state("relay-quota");
    let dir = &state.data_dir;
    let limits = Limits {
        monthly_bytes: BIG as u64,
        registrations_per_day: 1,
        ..FAST
    };
    let relay = relay(dir, limits).await;
    let app = local_app().await;
    let engine = RelayEngine::new(relay.hub(), dir.clone());
    let tunnel = engine.start(app).await.expect("接入");
    let big = client()
        .get(format!("http://127.0.0.1:{}/big", relay.port))
        .header("host", tunnel.host())
        .send()
        .await
        .unwrap();
    // 内容刚好用完额度，断开可能赶在收完之前。
    let _ = big.bytes().await;
    let deadline = Instant::now() + Duration::from_secs(10);
    while tunnel.is_alive() {
        assert!(Instant::now() < deadline, "超额后没有断开");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let error = engine.start(app).await.err().expect("流量用完了");
    assert!(error.contains("流量"), "{error}");

    // 同一来源当天的名额只有 1 台，另一台登记不上。
    let other = std::env::temp_dir().join(format!("ccb-relay-other-{}", std::process::id()));
    std::fs::create_dir_all(&other).unwrap();
    let error = relay.connect(&other, app).await.err().expect("名额满了");
    assert!(error.contains("不接新电脑"), "{error}");

    // 被拒绝之后不再每次都去问：服务器关了也还是那句话。
    relay.task.abort();
    let error = engine.start(app).await.err().unwrap();
    assert!(error.contains("流量"), "{error}");
    let _ = std::fs::remove_dir_all(&other);
}

/// 经中转的明文端口校验。生产的校验走公网 HTTPS。
struct ThroughRelay(u16);

impl Reachability for ThroughRelay {
    fn verify(&self, host: String) -> BoxFuture<'static, Result<(), String>> {
        let url = format!("http://127.0.0.1:{}/health", self.0);
        Box::pin(async move {
            let res = client().get(url).header("host", host).send().await;
            match res {
                Ok(res) if res.status() == StatusCode::OK => Ok(()),
                other => Err(format!("{other:?}")),
            }
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn everyone_is_cut_off_once_the_shared_traffic_is_used_up() {
    let state = state("relay-total");
    let dir = &state.data_dir;
    let limits = Limits {
        total_bytes: 1_000,
        ..FAST
    };
    let relay = relay(dir, limits).await;
    let app = local_app().await;
    let tunnel = relay.connect(dir, app).await.expect("接入");
    // 用量记在别的电脑头上，这一台自己没超。
    registry::update(&dir.join("computers.json"), |r| {
        r.total_bytes = 1_000;
        Ok(())
    })
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while tunnel.is_alive() {
        assert!(Instant::now() < deadline, "合计用完后在线的没有断开");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let error = relay.connect(dir, app).await.err().expect("合计用完了");
    assert!(error.contains("流量"), "{error}");
    relay.task.abort();
}

/// 从自动登记到手机配对，经过真的手机入口与守卫。备用引擎的剧本是空的：一旦去申请就会 panic。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_pairs_through_the_relay_on_a_fixed_address() {
    let dir = std::env::temp_dir().join(format!("ccb-relay-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let relay = relay(&dir, FAST).await;
    let backup = super::super::engine::test_support::Scripted::new(vec![]);
    let state = state_with(
        "relay-e2e",
        Arc::new(
            MobileRuntime::with_engine_and_reach(
                backup.clone(),
                Arc::new(ThroughRelay(relay.port)),
            )
            .with_hub(relay.hub()),
        ),
    );
    state.config.write().await.mobile_enabled = true;
    state.mobile.start_on(&state, false, 0, 0).await.unwrap();

    let deadline = Instant::now() + Duration::from_secs(15);
    let host = loop {
        let status = state.mobile.snapshot(&state).await.tunnel;
        match status {
            Some(s) if s.state == TunnelState::Ready => break s.host.unwrap(),
            other => assert!(Instant::now() < deadline, "中转没有就绪：{other:?}"),
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let computers = registry::load(&dir.join("computers.json"))
        .unwrap()
        .computers;
    let ids: Vec<_> = computers.into_keys().collect();
    assert_eq!(vec![host.clone()], [format!("{}.localhost", ids[0])]);

    let qr = state.mobile.issue_code(&state, false, None).await.unwrap();
    let pair_code = qr
        .url
        .strip_prefix(&format!("https://{host}/pair/#code="))
        .expect(&qr.url);
    let post = |origin: String| {
        client()
            .post(format!("http://127.0.0.1:{}/api/pair", relay.port))
            .header("host", &host)
            .header("origin", origin)
            // 冲着按来源的封禁去的伪造来源。
            .header("cf-connecting-ip", "203.0.113.7")
            .header("x-real-ip", "198.51.100.20")
            .json(&serde_json::json!({ "code": pair_code }))
            .send()
    };
    assert_eq!(
        post("https://evil.com".into()).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let paired = post(format!("https://{host}")).await.unwrap();
    assert_eq!(paired.status(), StatusCode::OK);

    // 打错配对码到封禁：封的是 Caddy 报的那个来源，不是全部手机共用的 127.0.0.1。
    for _ in 0..6 {
        let _ = post(format!("https://{host}")).await.unwrap();
    }
    assert!(!state.mobile.ban().check("198.51.100.20".parse().unwrap()));
    for innocent in ["127.0.0.1", "203.0.113.7"] {
        assert!(state.mobile.ban().check(innocent.parse().unwrap()));
    }
    let status = state.mobile.snapshot(&state).await;
    assert_eq!(status.relay.unwrap().host.as_deref(), Some(host.as_str()));
    let phone = &status.devices[0];
    assert!(!phone.needs_rescan && !phone.waits_relay);
    let fixed: bool = state
        .db
        .lock()
        .await
        .query_row("SELECT fixed FROM mobile_tokens", (), |row| row.get(0))
        .unwrap();
    assert!(fixed, "要记下是在固定地址上配的对");

    // 中转没了：30 秒之内只重连，不去申请备用地址。
    state.mobile.stop().await;
    assert_eq!(state.mobile.tunnel_host_for(&host), None);
    assert_eq!(backup.starts(), 0);
    relay.task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

/// 电脑在真服务器上的凭据放在哪个目录，由环境变量给；没给就跳过。反复跑要用同一个，
/// 免得每次都占一个登记名额。
fn live_dir() -> Option<PathBuf> {
    let dir = std::env::var_os("CCBRIDGE_LIVE_RELAY_DIR");
    if dir.is_none() {
        eprintln!("skip: set CCBRIDGE_LIVE_RELAY_DIR to run");
    }
    dir.map(PathBuf::from)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn real_server_carries_every_kind_of_traffic() {
    let Some(dir) = live_dir() else { return };
    let engine = RelayEngine::new(official_hub(), dir);
    let tunnel = engine.start(local_app().await).await.expect("接入");
    let base = format!("https://{}", tunnel.host());
    let client = client();

    let started = Instant::now();
    let echoed = client
        .get(format!("{base}/origin"))
        .header("cf-connecting-ip", "203.0.113.7")
        .header("x-real-ip", "203.0.113.7")
        .send()
        .await
        .unwrap();
    let origin = echoed.text().await.unwrap();
    eprintln!("[live] 首次请求 {:?}", started.elapsed());
    let ip: std::net::IpAddr = origin.parse().expect(&origin);
    assert!(
        !ip.is_loopback() && origin != "203.0.113.7",
        "来源不对：{origin}"
    );

    let started = Instant::now();
    for _ in 0..10 {
        client.get(format!("{base}/origin")).send().await.unwrap();
    }
    eprintln!("[live] 小请求平均 {:?}", started.elapsed() / 10);

    let started = Instant::now();
    let big = client.get(format!("{base}/big")).send().await.unwrap();
    assert_eq!(big.bytes().await.unwrap().len(), BIG);
    eprintln!("[live] 下载 20 MB 用时 {:?}", started.elapsed());
    let started = Instant::now();
    let sent = client
        .post(format!("{base}/len"))
        .body(vec![1u8; BIG])
        .send()
        .await
        .unwrap();
    assert_eq!(sent.text().await.unwrap(), BIG.to_string());
    eprintln!("[live] 上传 20 MB 用时 {:?}", started.elapsed());

    let upgraded = reqwest::Client::builder()
        .no_proxy()
        .http1_only()
        .build()
        .unwrap()
        .get(format!("{base}/ws"))
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap()
        .upgrade()
        .await
        .expect("WebSocket 握手");
    let role = tungstenite::protocol::Role::Client;
    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(upgraded, role, None).await;
    // 空等 90 秒再收发：路上的入口不能把安静的连接掐掉。
    for (text, wait) in [("一", 0), ("二", 90)] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        ws.send(tungstenite::Message::text(text)).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap().into_text().unwrap(), text);
    }
    assert!(tunnel.is_alive());
}

/// 用生产的时限、真的备用入口走一遍中转 → 备用 → 中转。服务器由跑测试的人停和启。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn real_server_outage_switches_to_cloudflare_and_back() {
    let Some(dir) = live_dir() else { return };
    let state = state_with(
        "relay-live",
        Arc::new(
            MobileRuntime::with_engine_and_reach(
                Arc::new(super::super::engine::QuickTunnelEngine),
                Arc::new(super::super::reach::HttpReachability),
            )
            .with_hub(official_hub()),
        ),
    );
    // 沿用已有的登记：凭据与加密它的钥匙一起搬过来。
    for file in std::fs::read_dir(&dir).unwrap() {
        let file = file.unwrap();
        std::fs::copy(file.path(), state.data_dir.join(file.file_name())).unwrap();
    }
    state.config.write().await.mobile_enabled = true;
    state.mobile.start_on(&state, false, 0, 0).await.unwrap();

    let started = Instant::now();
    let mut seen = Vec::new();
    let mut last = None;
    while seen != ["中转", "备用", "中转"] {
        assert!(
            started.elapsed() < Duration::from_secs(480),
            "只走到 {seen:?}"
        );
        let status = state.mobile.snapshot(&state).await.tunnel;
        let now = status.map(|s| (s.state, s.host));
        if now != last {
            eprintln!("[live] {:>5.1}s {now:?}", started.elapsed().as_secs_f32());
            if let Some((TunnelState::Ready, Some(host))) = &now {
                let name = if host.ends_with(".trycloudflare.com") {
                    "备用"
                } else {
                    "中转"
                };
                if seen.last() != Some(&name) {
                    seen.push(name);
                }
            }
            last = now;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    state.mobile.stop().await;
}
