//! 一条长连接里的多路复用，两端共用。

use std::future::poll_fn;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{mpsc, oneshot};
use tokio_util::compat::{Compat, FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};
pub use yamux::Mode;
use yamux::{Config, Connection};

pub type Stream = Compat<yamux::Stream>;
/// 请求向对端开一条流；流从这个 `oneshot` 回来。
pub type OpenRequest = oneshot::Sender<Stream>;

/// 这么久没收到对端任何字节就当连接已死。yamux 每 10 秒探测一次、对端必回，
/// 活着的连接不会安静这么久；但它自己不判超时，要在这里判。
pub const DEAD_AFTER: Duration = Duration::from_secs(30);
const TICK: Duration = Duration::from_secs(5);

const MAX_STREAMS: usize = 256;
/// yamux 给每条流的起始窗口。总窗口按「条数 × 它」封顶，一条长连接最多占 64 MB 内存。
const STREAM_WINDOW: usize = 256 * 1024;

/// 驱动一条长连接直到断开，返回断开的原因。
///
/// 对端开过来的流交给 `on_inbound`；`opens` 里的请求用来向对端开流，发送端全部放开时结束。
pub async fn run<T>(
    io: T,
    mode: Mode,
    dead_after: Duration,
    mut opens: mpsc::Receiver<OpenRequest>,
    mut on_inbound: impl FnMut(Stream),
) -> String
where
    T: AsyncRead + AsyncWrite + Unpin,
{
    let mut config = Config::default();
    config
        .set_max_num_streams(MAX_STREAMS)
        .set_max_connection_receive_window(Some(MAX_STREAMS * STREAM_WINDOW));
    let last_read = Arc::new(Mutex::new(Instant::now()));
    let io = Watched {
        io,
        last_read: Arc::clone(&last_read),
    };
    let mut conn = Connection::new(io.compat(), config, mode);
    let mut tick = tokio::time::interval(TICK.min(dead_after / 4));
    let mut waiting: Option<OpenRequest> = None;

    poll_fn(|cx| loop {
        // 定时醒来有两个用处：让 yamux 有机会发探测（它只在被轮询时发），以及判超时。
        while tick.poll_tick(cx).is_ready() {}
        loop {
            match conn.poll_next_inbound(cx) {
                Poll::Ready(Some(Ok(stream))) => on_inbound(stream.compat()),
                Poll::Ready(Some(Err(e))) => return Poll::Ready(format!("连接出错：{e}")),
                Poll::Ready(None) => return Poll::Ready("对端关闭了连接".to_string()),
                Poll::Pending => break,
            }
        }
        if last_read.lock().unwrap().elapsed() >= dead_after {
            return Poll::Ready("对端太久没有回应".to_string());
        }
        if waiting.is_none() {
            match opens.poll_recv(cx) {
                Poll::Ready(Some(request)) => waiting = Some(request),
                Poll::Ready(None) => return Poll::Ready("本端结束了连接".to_string()),
                Poll::Pending => return Poll::Pending,
            }
        }
        match conn.poll_new_outbound(cx) {
            Poll::Ready(Ok(stream)) => {
                if let Some(request) = waiting.take() {
                    // 请求方可能已经走了（手机断开），流随之放开即可。
                    let _ = request.send(stream.compat());
                }
                // 回到开头再轮询一次：新开的流要被轮询过，它写数据时才叫得醒这里。
            }
            Poll::Ready(Err(e)) => return Poll::Ready(format!("连接出错：{e}")),
            Poll::Pending => return Poll::Pending,
        }
    })
    .await
}

/// 记下最近一次真正读到字节的时刻。
struct Watched<T> {
    io: T,
    last_read: Arc<Mutex<Instant>>,
}

impl<T: AsyncRead + Unpin> AsyncRead for Watched<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let result = Pin::new(&mut self.io).poll_read(cx, buf);
        if buf.filled().len() > before {
            *self.last_read.lock().unwrap() = Instant::now();
        }
        result
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Watched<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_silent_peer_is_declared_dead_but_an_idle_live_one_is_not() {
        // 对端收得下字节却从不回话：网线拔了、NAT 表项丢了就是这个样子。
        let (near, _far) = tokio::io::duplex(64 * 1024);
        let (_open, opens) = mpsc::channel(1);
        let reason = tokio::time::timeout(
            Duration::from_secs(5),
            run(
                near,
                Mode::Server,
                Duration::from_millis(400),
                opens,
                |_| {},
            ),
        )
        .await
        .expect("没有判死");
        assert!(reason.contains("没有回应"), "{reason}");

        // 两端都活着、只是没有请求：时限要长于 10 秒的探测间隔，并等到它过去。
        let (near, far) = tokio::io::duplex(64 * 1024);
        let (_open_a, opens_a) = mpsc::channel(1);
        let (_open_b, opens_b) = mpsc::channel(1);
        let limit = Duration::from_secs(14);
        tokio::select! {
            reason = run(near, Mode::Server, limit, opens_a, |_| {}) => panic!("误判：{reason}"),
            reason = run(far, Mode::Client, limit, opens_b, |_| {}) => panic!("误判：{reason}"),
            _ = tokio::time::sleep(Duration::from_secs(18)) => {}
        }
    }
}
