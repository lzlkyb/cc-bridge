//! 一台电脑的流量统计与限速。
//!
//! 限在单条流上、额度整台共用，而不是直接卡住长连接：那样大文件会堆在连接的缓冲里，
//! 后面的小请求要排队好几秒。

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{ready, Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::time::{Instant, Sleep};

/// 允许先付后限的量：打开页面这类小流量不该感觉到限速。
const BURST: Duration = Duration::from_secs(1);

pub struct Meter {
    bytes_per_sec: u64,
    bytes: AtomicU64,
    /// 已用掉的额度要到什么时候才还清。两个方向各算各的。
    read_until: Mutex<Instant>,
    write_until: Mutex<Instant>,
}

impl Meter {
    pub fn new(bytes_per_sec: u64) -> Self {
        let now = Instant::now();
        Self {
            bytes_per_sec,
            bytes: AtomicU64::new(0),
            read_until: Mutex::new(now),
            write_until: Mutex::new(now),
        }
    }

    /// 取走上次之后的字节数。
    pub fn take(&self) -> u64 {
        self.bytes.swap(0, Ordering::Relaxed)
    }

    fn charge(&self, until: &Mutex<Instant>, bytes: usize) {
        self.bytes.fetch_add(bytes as u64, Ordering::Relaxed);
        let cost = Duration::from_secs_f64(bytes as f64 / self.bytes_per_sec as f64);
        let mut until = until.lock().unwrap();
        *until = (*until).max(Instant::now()) + cost;
    }
}

fn poll_budget(
    until: &Mutex<Instant>,
    sleep: &mut Option<Pin<Box<Sleep>>>,
    cx: &mut Context<'_>,
) -> Poll<()> {
    loop {
        if let Some(waiting) = sleep {
            ready!(waiting.as_mut().poll(cx));
            *sleep = None;
        }
        let until = *until.lock().unwrap();
        if until <= Instant::now() + BURST {
            return Poll::Ready(());
        }
        *sleep = Some(Box::pin(tokio::time::sleep_until(until - BURST)));
    }
}

/// 把读写记到 [`Meter`] 上的一条流。
pub struct Metered<T> {
    io: T,
    meter: Arc<Meter>,
    read_sleep: Option<Pin<Box<Sleep>>>,
    write_sleep: Option<Pin<Box<Sleep>>>,
}

impl<T> Metered<T> {
    pub fn new(io: T, meter: Arc<Meter>) -> Self {
        Self {
            io,
            meter,
            read_sleep: None,
            write_sleep: None,
        }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Metered<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        ready!(poll_budget(
            &this.meter.read_until,
            &mut this.read_sleep,
            cx
        ));
        let before = buf.filled().len();
        ready!(Pin::new(&mut this.io).poll_read(cx, buf))?;
        this.meter
            .charge(&this.meter.read_until, buf.filled().len() - before);
        Poll::Ready(Ok(()))
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Metered<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        ready!(poll_budget(
            &this.meter.write_until,
            &mut this.write_sleep,
            cx
        ));
        let written = ready!(Pin::new(&mut this.io).poll_write(cx, buf))?;
        this.meter.charge(&this.meter.write_until, written);
        Poll::Ready(Ok(written))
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
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test(start_paused = true)]
    async fn streams_of_one_computer_share_the_speed_limit_and_the_count() {
        let meter = Arc::new(Meter::new(1000));
        let started = Instant::now();
        let copy = |meter: Arc<Meter>| async move {
            let (near, mut far) = tokio::io::duplex(100);
            let mut near = Metered::new(near, meter);
            let send = async {
                near.write_all(&[0; 3000]).await.unwrap();
                near.shutdown().await.unwrap();
            };
            let mut got = Vec::new();
            let (_, read) = tokio::join!(send, far.read_to_end(&mut got));
            read.unwrap();
        };
        tokio::join!(copy(Arc::clone(&meter)), copy(Arc::clone(&meter)));
        // 两条共 6000 字节、每秒 1000，其中 1 秒的量可以先付。
        let took = started.elapsed().as_secs_f32();
        assert!((4.5..6.0).contains(&took), "{took}");
        assert_eq!((meter.take(), meter.take()), (6000, 0));
    }
}
