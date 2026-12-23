//! 真的中转服务器 + 真的长连接，全在回环上跑。公网 HTTPS 那一段（Nginx、证书、解析）不在这里。

use std::time::Instant;

use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use cc_bridge_relay::server::{add_computer, Server};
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

/// 起一个中转并登记一台电脑，返回给电脑用的连接码。
async fn relay(dir: &Path) -> (Relay, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let data = dir.join("computers.json");
    let code = add_computer(&data, "localhost", "测试").unwrap();
    let task = tokio::spawn(Server::new("localhost", data).serve(listener));
    let code = code.replace(
        "https://hub.localhost",
        &format!("http://hub.localhost:{port}"),
    );
    (Relay { port, task }, code)
}

async fn connect(code: &str, local_port: u16) -> Result<Arc<dyn Tunnel>, String> {
    let code = RelayCode::parse(code).unwrap();
    RelayEngine { code }.start(local_port).await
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
    let (relay, code) = relay(&state.data_dir).await;
    let tunnel = connect(&code, local_app().await).await.expect("接入");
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
    let (relay, code) = relay(&state.data_dir).await;
    let tunnel = connect(&code, local_app().await).await.expect("接入");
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
    let (relay, code) = relay(&state.data_dir).await;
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

    let old = connect(&code, app).await.expect("第一次接入");
    let host = old.host().to_string();
    wait_status(host.clone(), StatusCode::OK).await;
    let new = connect(&code, app).await.expect("同一台电脑再接入");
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

    let wrong = format!("{}0", &code[..code.len() - 1]);
    let wrong = if wrong == code {
        format!("{}1", &code[..code.len() - 1])
    } else {
        wrong
    };
    let error = connect(&wrong, app).await.err().expect("凭据不对");
    assert!(error.contains("重新登记"), "{error}");
    relay.task.abort();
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

/// 从保存连接码到手机配对，经过真的手机入口与守卫。备用引擎的剧本是空的：一旦去申请就会 panic。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_pairs_through_the_relay_on_a_fixed_address() {
    let dir = std::env::temp_dir().join(format!("ccb-relay-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (relay, code) = relay(&dir).await;
    let backup = super::super::engine::test_support::Scripted::new(vec![]);
    let state = state_with(
        "relay-e2e",
        Arc::new(MobileRuntime::with_engine_and_reach(
            backup.clone(),
            Arc::new(ThroughRelay(relay.port)),
        )),
    );
    save_code(&state.data_dir, Some(&code)).unwrap();
    let stored = std::fs::read_to_string(state.data_dir.join(CODE_FILE)).unwrap();
    assert!(!stored.contains("hub."), "落盘的必须是密文");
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
    let id = code.split_once('#').unwrap().1.split_once('.').unwrap().0;
    assert_eq!(host, format!("{id}.localhost"));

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

    // 打错配对码到封禁：封的是 Nginx 报的那个来源，不是全部手机共用的 127.0.0.1。
    for _ in 0..6 {
        let _ = post(format!("https://{host}")).await.unwrap();
    }
    assert!(!state.mobile.ban().check("198.51.100.20".parse().unwrap()));
    for innocent in ["127.0.0.1", "203.0.113.7"] {
        assert!(state.mobile.ban().check(innocent.parse().unwrap()));
    }
    assert_eq!(state.mobile.tunnel_ready_since_ms(), Some(0));

    // 中转没了：30 秒之内只重连，不去申请备用地址。
    state.mobile.stop().await;
    assert_eq!(state.mobile.tunnel_host_for(&host), None);
    assert_eq!(backup.starts(), 0);
    save_code(&state.data_dir, None).unwrap();
    assert!(RelayCode::load(&state.data_dir).is_none());
    relay.task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

/// 真服务器上的连接码，路径由环境变量给；没给就跳过。
fn live_code() -> Option<String> {
    let Some(path) = std::env::var_os("CCBRIDGE_RELAY_CODE_FILE") else {
        eprintln!("skip: set CCBRIDGE_RELAY_CODE_FILE to run");
        return None;
    };
    Some(std::fs::read_to_string(path).unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn real_server_carries_every_kind_of_traffic() {
    let Some(code) = live_code() else { return };
    let tunnel = connect(&code, local_app().await).await.expect("接入");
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
    let Some(code) = live_code() else { return };
    let state = state_with(
        "relay-live",
        Arc::new(MobileRuntime::with_engine_and_reach(
            Arc::new(super::super::engine::QuickTunnelEngine),
            Arc::new(super::super::reach::HttpReachability),
        )),
    );
    save_code(&state.data_dir, Some(&code)).unwrap();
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
    save_code(&state.data_dir, None).unwrap();
}

#[test]
fn only_a_complete_https_code_is_accepted() {
    assert!(RelayCode::parse(" https://hub.m.example.com/#pc.secret \n").is_ok());
    for bad in [
        "http://hub.m.example.com/#pc.secret",
        "https://hub.m.example.com/",
        "https://hub.m.example.com/#pc.",
        "pc.secret",
    ] {
        assert!(RelayCode::parse(bad).is_err(), "{bad}");
    }
}
