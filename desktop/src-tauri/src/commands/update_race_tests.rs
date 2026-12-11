//! 真 HTTP 多源探针：运行与生产相同的调度和 Range 传输，不靠源码字符串冒充行为。
use super::*;
use axum::{
    body::{Body, Bytes},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::stream;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use tokio::io::AsyncWriteExt;

#[derive(Clone)]
struct Spec {
    size: usize,
    chunk: usize,
    delay: Duration,
    range: bool,
    bad: bool,
    stall: bool,
    stall_at: Option<usize>,
}
fn spec(delay: u64) -> Spec {
    Spec {
        size: 256 * 1024,
        chunk: 4096,
        delay: Duration::from_millis(delay),
        range: true,
        bad: false,
        stall: false,
        stall_at: None,
    }
}
struct Server {
    url: String,
    calls: Vec<Arc<AtomicUsize>>,
    live: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}
struct Guard(Arc<AtomicUsize>);
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}
impl Server {
    async fn new(specs: Vec<Spec>) -> Self {
        let mut router = axum::Router::new();
        let live = Arc::new(AtomicUsize::new(0));
        let calls: Vec<_> = specs
            .iter()
            .map(|_| Arc::new(AtomicUsize::new(0)))
            .collect();
        for (i, spec) in specs.into_iter().enumerate() {
            let call = calls[i].clone();
            let live = live.clone();
            router = router.route(
                &format!("/{i}"),
                axum::routing::get(move |headers: HeaderMap| {
                    let spec = spec.clone();
                    let call = call.clone();
                    let live = live.clone();
                    async move {
                        call.fetch_add(1, Ordering::SeqCst);
                        live.fetch_add(1, Ordering::SeqCst);
                        let guard = Guard(live);
                        if spec.stall {
                            std::future::pending::<()>().await;
                        }
                        let offset = if spec.range {
                            headers
                                .get(header::RANGE)
                                .and_then(|v| v.to_str().ok())
                                .and_then(|v| v.strip_prefix("bytes="))
                                .and_then(|v| v.strip_suffix('-'))
                                .and_then(|v| v.parse::<usize>().ok())
                                .unwrap_or(0)
                        } else {
                            0
                        };
                        if offset >= spec.size {
                            return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                        }
                        let size = spec.size;
                        let body = Body::from_stream(stream::unfold(
                            (offset, spec, guard),
                            |(at, spec, guard)| async move {
                                if at >= spec.size {
                                    return None;
                                }
                                if spec.stall_at.is_some_and(|limit| at >= limit) {
                                    std::future::pending::<()>().await;
                                }
                                tokio::time::sleep(spec.delay).await;
                                let end = (at + spec.chunk).min(spec.size);
                                let bytes =
                                    Bytes::from(vec![if spec.bad { 9 } else { 7 }; end - at]);
                                Some((Ok::<_, std::io::Error>(bytes), (end, spec, guard)))
                            },
                        ));
                        let mut response = Response::new(body);
                        response.headers_mut().insert(
                            header::CONTENT_LENGTH,
                            (size - offset).to_string().parse().unwrap(),
                        );
                        if offset > 0 {
                            *response.status_mut() = StatusCode::PARTIAL_CONTENT;
                            response.headers_mut().insert(
                                header::CONTENT_RANGE,
                                format!("bytes {offset}-{}/{size}", size - 1)
                                    .parse()
                                    .unwrap(),
                            );
                        }
                        response
                    }
                }),
            );
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            url,
            calls,
            live,
            task,
        }
    }
    fn sources(&self) -> Vec<Source> {
        self.sources_with_read_timeout(Duration::from_millis(800))
    }
    /// 读超时可调：用来区分「主动挑战」与「等 read_timeout 兜底」两条路径。
    fn sources_with_read_timeout(&self, timeout: Duration) -> Vec<Source> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .read_timeout(timeout)
            .build()
            .unwrap();
        self.calls
            .iter()
            .enumerate()
            .map(|(i, _)| Source {
                request: client.get(format!("{}/{i}", self.url)),
                id: [1; 32],
            })
            .collect()
    }
    fn count(&self, index: usize) -> usize {
        self.calls[index].load(Ordering::SeqCst)
    }
}
fn policy() -> Policy {
    Policy {
        window: Duration::from_millis(250),
        slow_rate: 300_000.0,
        sample: Duration::from_millis(150),
        probe_time: Duration::from_millis(750),
        probe_bytes: 32 * 1024,
        total_time: Duration::from_millis(1500),
        total_bytes: 64 * 1024,
        min_saving: 0.1,
        silent_grace: Duration::from_millis(300),
    }
}
async fn verify(_: usize, bytes: Vec<u8>) -> Result<Vec<u8>, PackageDownloadError> {
    if bytes.iter().any(|&byte| byte != 7) {
        Err(PackageDownloadError::InvalidRange)
    } else {
        Ok(bytes)
    }
}
async fn run(server: &Server, path: &Path, policy: Policy) -> (usize, Vec<u8>) {
    tokio::time::timeout(
        Duration::from_secs(15),
        download(&server.sources(), path, policy, |_, _, _, _| {}, verify),
    )
    .await
    .unwrap()
    .unwrap()
}

#[tokio::test]
async fn default_policy_does_not_probe_an_already_fast_download() {
    let server = Server::new(vec![spec(1), spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let result = run(&server, &dir.path().join("p"), Policy::default()).await;
    assert_eq!(result.0, 0);
    assert_eq!(server.count(1), 0);
}

#[tokio::test]
async fn slower_challenger_never_replaces_a_working_download() {
    let server = Server::new(vec![spec(15), spec(40)]).await;
    let dir = tempfile::tempdir().unwrap();
    let result = run(&server, &dir.path().join("p"), policy()).await;
    assert_eq!(result.0, 0);
    assert_eq!(result.1.len(), 256 * 1024);
    assert_eq!(server.count(1), 1, "候选只能挑战一次");
}
#[tokio::test]
async fn rejected_second_mirror_does_not_hide_a_faster_third() {
    let server = Server::new(vec![spec(35), spec(50), spec(2)]).await;
    let dir = tempfile::tempdir().unwrap();
    let result = run(&server, &dir.path().join("p"), policy()).await;
    assert_eq!(result.0, 2);
    assert!(result.1.iter().all(|&b| b == 7));
    assert_eq!(server.count(0), 1);
    assert_eq!(server.count(1), 1);
    assert_eq!(server.count(2), 1);
}
#[tokio::test]
async fn fast_challenger_survives_probe_cap_and_keeps_the_same_connection() {
    let server = Server::new(vec![spec(35), spec(2)]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut selected = Vec::new();
    let sources = server.sources();
    let result = download(
        &sources,
        &dir.path().join("p"),
        policy(),
        |i, _, _, _| selected.push(i),
        verify,
    )
    .await
    .unwrap();
    assert_eq!(result.0, 1);
    assert_eq!(result.1.len(), 256 * 1024);
    assert!(
        selected.contains(&1),
        "未完成候选必须发生接管，不能仅测试抢先下完"
    );
    assert_eq!(server.count(1), 1, "接管不能重建候选请求");
}
#[tokio::test]
async fn ignoring_range_and_nearly_complete_primary_does_not_waste_progress() {
    let mut slow = spec(30);
    slow.size = 512 * 1024;
    let mut restart = slow.clone();
    restart.range = false;
    restart.delay = Duration::from_millis(8);
    let server = Server::new(vec![slow, restart]).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("p");
    let mut file = tokio::fs::File::create(&path).await.unwrap();
    file.write_all(&[1; 32]).await.unwrap();
    file.write_all(&vec![7; 400 * 1024]).await.unwrap();
    file.flush().await.unwrap();
    drop(file);
    let result = run(&server, &path, policy()).await;
    assert_eq!(result.0, 0);
    assert_eq!(result.1.len(), 512 * 1024);
    assert_eq!(server.count(1), 1, "必须实际挑战过忽略Range的候选");
}
#[tokio::test]
async fn corrupt_fast_candidate_cannot_kill_a_valid_primary() {
    let mut bad = spec(1);
    bad.bad = true;
    let server = Server::new(vec![spec(20), bad]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut config = policy();
    config.probe_bytes = 512 * 1024;
    config.sample = Duration::from_secs(1);
    let result = run(&server, &dir.path().join("p"), config).await;
    assert_eq!(result.0, 0);
    assert_eq!(result.1.len(), 256 * 1024);
}
#[tokio::test]
async fn unwritable_cache_and_multiple_stalls_still_reach_the_last_source() {
    let mut stall = spec(1);
    stall.stall = true;
    let server = Server::new(vec![stall.clone(), stall, spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let result = run(&server, &dir.path().join("missing/partial"), policy()).await;
    assert_eq!(result.0, 2);
    assert_eq!(server.count(0), 1);
    assert_eq!(server.count(1), 1);
}
#[tokio::test]
async fn corrupt_promoted_candidate_falls_back_to_previous_healthy_source() {
    let mut bad = spec(2);
    bad.bad = true;
    let server = Server::new(vec![spec(35), bad]).await;
    let dir = tempfile::tempdir().unwrap();
    let result = run(&server, &dir.path().join("p"), policy()).await;
    assert_eq!(result.0, 0);
    assert_eq!(server.count(0), 2, "接管后验签失败必须能回到原健康源");
    assert_eq!(server.count(1), 1);
}

#[tokio::test]
async fn exhausted_soft_budget_keeps_main_and_does_not_probe_every_mirror() {
    let server = Server::new(vec![spec(20), spec(50), spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut config = policy();
    config.total_time = Duration::from_millis(350);
    let result = run(&server, &dir.path().join("p"), config).await;
    assert_eq!(result.0, 0);
    assert_eq!(server.count(1), 1);
    assert_eq!(server.count(2), 0);
}

#[tokio::test]
async fn read_only_cache_still_supports_soft_takeover() {
    let server = Server::new(vec![spec(35), spec(2)]).await;
    let dir = tempfile::tempdir().unwrap();
    let result = run(&server, &dir.path().join("missing/p"), policy()).await;
    assert_eq!(result.0, 1);
    assert_eq!(result.1.len(), 256 * 1024);
}

#[tokio::test]
async fn different_package_identity_is_never_probed_with_main_prefix() {
    let server = Server::new(vec![spec(15), spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut sources = server.sources();
    sources[1].id = [2; 32];
    let result = download(
        &sources,
        &dir.path().join("p"),
        policy(),
        |_, _, _, _| {},
        verify,
    )
    .await
    .unwrap();
    assert_eq!(result.0, 0);
    assert_eq!(server.count(1), 0);
}

#[tokio::test]
async fn primary_that_connects_but_sends_nothing_is_challenged_before_read_timeout() {
    // 真实场景：gh-proxy 偶尔连得上、响应头也回，但 body 一个字节都不来。
    // 此时速度样本恒为 0，软切的前置条件（primary_rate > 0）不成立，候选永远不会被
    // 挑战，只能干等 read_timeout 再按硬故障换源。这里把读超时拉到 6 秒，
    // 断言「必须在 2 秒内开始用别的源」——靠 read_timeout 兜底一定超时。
    let mut silent = spec(1);
    silent.stall_at = Some(0);
    let server = Server::new(vec![silent, spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("p");
    let sources = server.sources_with_read_timeout(Duration::from_secs(6));
    let started = Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(4),
        download(&sources, &path, policy(), |_, _, _, _| {}, verify),
    )
    .await
    .expect("必须在读超时之前自行挑战其他源，而不是干等")
    .unwrap();
    assert_eq!(result.0, 1, "零字节的主源要被换掉");
    assert_eq!(result.1.len(), 256 * 1024);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "换源不能等到 read_timeout 兜底，实际耗时 {:?}",
        started.elapsed()
    );
    assert_eq!(server.count(1), 1);
}

#[tokio::test]
async fn a_primary_still_sending_bytes_is_not_treated_as_silent() {
    // 反向守卫：已经出过首字节的源，无论之后多慢或断流，都不能被判成零字节。
    // 端到端测不出来（硬故障回退会让最终结果看起来一样，见 is_silent 的注释），
    // 所以直接对判定函数断言；这里保留端到端的一层，只锁「最终仍能下完」。
    let mut dripped = spec(20);
    dripped.stall_at = Some(4 * 1024);
    let server = Server::new(vec![dripped, spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("p");
    let mut config = policy();
    config.silent_grace = Duration::from_millis(100);
    let outcome = tokio::time::timeout(
        Duration::from_secs(3),
        download(&server.sources(), &path, config, |_, _, _, _| {}, verify),
    )
    .await
    .expect("硬故障回退会结束这次下载");
    assert!(outcome.is_ok(), "断流后由既有回退换源，最终仍应下完");
    assert_eq!(outcome.unwrap().1.len(), 256 * 1024);
}

#[tokio::test]
async fn hard_stall_after_soft_takeover_ignores_exhausted_probe_budget() {
    let mut promoted = spec(2);
    promoted.stall_at = Some(160 * 1024);
    let server = Server::new(vec![spec(35), promoted, spec(1)]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut config = policy();
    config.total_bytes = 32 * 1024;
    let result = run(&server, &dir.path().join("p"), config).await;
    assert_eq!(result.0, 2);
    assert_eq!(result.1.len(), 256 * 1024);
    assert_eq!(server.count(1), 1, "卡死后不重复等待同一个源");
    assert_eq!(server.count(2), 1);
}

#[tokio::test]
async fn drop_cancels_both_streams_and_preserves_only_the_main_prefix() {
    let server = Server::new(vec![spec(80), spec(80)]).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("p");
    let sources = server.sources();
    let mut future = Box::pin(download(&sources, &path, policy(), |_, _, _, _| {}, verify));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            tokio::select! {
                result = &mut future => panic!("unexpected completion: {result:?}"),
                _ = tokio::time::sleep(Duration::from_millis(20)) => if server.count(1)>0 { break; },
            }
        }
    }).await.unwrap();
    drop(future);
    tokio::time::timeout(Duration::from_secs(5), async {
        while server.live.load(Ordering::SeqCst) != 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("取消后两条流都必须关闭");
    let saved = tokio::fs::read(&path).await.unwrap();
    assert_eq!(&saved[..32], &[1; 32]);
    assert!(saved[32..].iter().all(|&b| b == 7));
    assert!(saved.len() > 32 && saved.len() < 256 * 1024 + 32);
}
