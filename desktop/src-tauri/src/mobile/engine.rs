//! 隧道引擎的边界：起一条、问它还在不在。停止单独不在接口里——放开句柄就是停。
//!
//! 首期只有库引擎一个实现（`cloudflare-quick-tunnel`：QUIC + Cap'n Proto RPC 直连 Cloudflare 边缘，
//! 不带 cloudflared 子进程）。还要抽成 trait 是为了两件事：隧道监督能用一个照剧本演的假引擎
//! 完整单测（见 `tunnel.rs`）；日后接 cloudflared 兜底时只加一个实现，监督与运行时都不动。
//!
//! 库源码在 `vendor/cloudflare-quick-tunnel/`，相对 crates.io 0.3.1 的改动逐条记在
//! `vendor/CC-BRIDGE-PATCHES.md`。

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use cloudflare_quick_tunnel::manager::{
    QuickTunnelHandle, QuickTunnelManager, DEFAULT_HA_CONNECTIONS,
};
use cloudflare_quick_tunnel::TunnelError;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 一条已经建立的外网入口。
pub trait Tunnel: Send + Sync {
    /// 外网地址的主机名，例如 `abc-123.trycloudflare.com`。
    fn host(&self) -> &str;
    /// 底下还有活着的连接吗。库内部的重连预算用完之后为 `false`——那时主机名只是个没人路由的名字。
    fn is_alive(&self) -> bool;
}

pub trait Engine: Send + Sync + 'static {
    /// 起一条指向 `127.0.0.1:<local_port>` 的外网入口。
    /// 失败原因会原样进诊断页与日志，所以要写成给人看的一句话。
    fn start(&self, local_port: u16) -> BoxFuture<'static, Result<Arc<dyn Tunnel>, String>>;
}

/// 库引擎：Cloudflare Quick Tunnel。HA 取库默认的 2 条——单个接入点掉线时另一条顶上，地址不变。
pub struct QuickTunnelEngine;

impl Engine for QuickTunnelEngine {
    fn start(&self, local_port: u16) -> BoxFuture<'static, Result<Arc<dyn Tunnel>, String>> {
        Box::pin(async move {
            let manager =
                QuickTunnelManager::new(local_port).with_ha_connections(DEFAULT_HA_CONNECTIONS);
            let handle = manager.start().await.map_err(describe)?;
            Ok(Arc::new(LibraryTunnel {
                host: handle.url.trim_start_matches("https://").to_string(),
                handle,
            }) as Arc<dyn Tunnel>)
        })
    }
}

struct LibraryTunnel {
    host: String,
    handle: QuickTunnelHandle,
}

impl Tunnel for LibraryTunnel {
    fn host(&self) -> &str {
        &self.host
    }

    fn is_alive(&self) -> bool {
        self.handle.live_connections() > 0
    }
}

/// 把库的错误翻成诊断页上的一句话。库的原文是英文技术描述，原始错误由调用方另行写进日志。
fn describe(err: TunnelError) -> String {
    match &err {
        TunnelError::ApiNonJson {
            status: 429,
            retry_after_secs,
            ..
        } => match retry_after_secs {
            Some(secs) if *secs > 0 => {
                format!("Cloudflare 限制了我们申请外网地址的频率，约 {secs} 秒后会自动重试")
            }
            _ => "Cloudflare 限制了我们申请外网地址的频率，稍后会自动重试".into(),
        },
        TunnelError::ApiNonJson { .. } | TunnelError::ApiBusiness(_) => {
            "Cloudflare 没有答应建立外网入口，稍后会自动重试".into()
        }
        TunnelError::Discovery(_) => "找不到 Cloudflare 的接入点，请检查网络是否能访问外网".into(),
        TunnelError::QuicDial { .. } => {
            "连不上 Cloudflare 的接入点（需要放行 UDP 7844），请检查网络".into()
        }
        TunnelError::Api(_) => "联系不上 Cloudflare 的接口，请检查网络或代理设置".into(),
        _ => "外网入口没有建立，稍后会自动重试".into(),
    }
}

/// 单测共用的假引擎：照剧本演出，不出网。监督、运行时与接口的线上测试都用它，
/// 免得每处各写一个。
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex as StdMutex;

    pub struct FakeTunnel {
        pub host: String,
        pub alive: AtomicBool,
    }

    impl Tunnel for FakeTunnel {
        fn host(&self) -> &str {
            &self.host
        }
        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }
    }

    /// 每次 `start` 弹出一个结果；剧本里的 `None` = 这次建立永远挂着不回。
    pub struct Scripted {
        script: StdMutex<VecDeque<Outcome>>,
        starts: StdMutex<u32>,
    }

    type Outcome = Option<Result<Arc<FakeTunnel>, String>>;

    impl Scripted {
        pub fn new(script: Vec<Outcome>) -> Arc<Self> {
            Arc::new(Self {
                script: StdMutex::new(script.into()),
                starts: StdMutex::new(0),
            })
        }

        /// 一条名叫 `host` 的活隧道；要事后把它弄死时用 [`Self::tunnel`] + [`Self::ok`]。
        pub fn up(host: &str) -> Outcome {
            Self::ok(&Self::tunnel(host))
        }

        pub fn tunnel(host: &str) -> Arc<FakeTunnel> {
            Arc::new(FakeTunnel {
                host: host.into(),
                alive: AtomicBool::new(true),
            })
        }

        pub fn ok(tunnel: &Arc<FakeTunnel>) -> Outcome {
            Some(Ok(Arc::clone(tunnel)))
        }

        pub fn down(message: &str) -> Outcome {
            Some(Err(message.into()))
        }

        pub fn starts(&self) -> u32 {
            *self.starts.lock().unwrap()
        }
    }

    impl Engine for Scripted {
        fn start(&self, _port: u16) -> BoxFuture<'static, Result<Arc<dyn Tunnel>, String>> {
            *self.starts.lock().unwrap() += 1;
            let next = self.script.lock().unwrap().pop_front();
            Box::pin(async move {
                match next {
                    Some(Some(result)) => result.map(|tunnel| tunnel as Arc<dyn Tunnel>),
                    Some(None) => std::future::pending().await,
                    None => panic!("剧本演完了，却又发起了一次建立"),
                }
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_are_described_in_terms_the_user_can_act_on() {
        let text = |err: TunnelError| describe(err);
        assert!(text(TunnelError::ApiNonJson {
            status: 429,
            body_snippet: String::new(),
            retry_after_secs: None,
        })
        .contains("限制了我们申请"));
        assert!(text(TunnelError::ApiNonJson {
            status: 429,
            body_snippet: String::new(),
            retry_after_secs: Some(30),
        })
        .contains("约 30 秒后"));
        assert!(text(TunnelError::QuicDial {
            attempts: 3,
            last: "handshake timed out".into(),
        })
        .contains("UDP 7844"));
        assert!(text(TunnelError::Discovery("no edges".into())).contains("找不到 Cloudflare"));
        assert!(text(TunnelError::Shutdown).contains("稍后会自动重试"));
    }
}
