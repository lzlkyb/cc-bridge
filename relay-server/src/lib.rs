//! 手机连接的自建中转：电脑主动连上服务器，手机的请求经这条长连接转给电脑。

pub mod mux;
#[cfg(feature = "server")]
pub mod server;

/// 电脑接入用的保留子域名：`hub.<域名>`。放在泛域名之内，泛解析与证书才覆盖得到。
pub const HUB: &str = "hub";
/// 电脑接入的路径与 Upgrade 协议名。
pub const CONNECT_PATH: &str = "/connect";
pub const PROTOCOL: &str = "cc-bridge-relay";
/// 接入成功时服务器告诉电脑：手机该访问哪个域名。
pub const HOST_HEADER: &str = "x-relay-host";
