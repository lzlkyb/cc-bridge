//! 手机连接的自建中转：电脑主动连上服务器，手机的请求经这条长连接转给电脑。

#[cfg(feature = "server")]
mod meter;
pub mod mux;
#[cfg(feature = "server")]
pub mod registry;
#[cfg(feature = "server")]
pub mod server;

/// 电脑登记与接入用的保留子域名：`hub.<域名>`。放在泛域名之内，泛解析与证书才覆盖得到。
pub const HUB: &str = "hub";
/// 第一次用时 `POST` 这里，正文回 `<编号>.<凭据>`。
pub const REGISTER_PATH: &str = "/register";
/// 电脑接入的路径与 Upgrade 协议名。
pub const CONNECT_PATH: &str = "/connect";
pub const PROTOCOL: &str = "cc-bridge-relay";
/// 接入成功时服务器告诉电脑：手机该访问哪个域名。
pub const HOST_HEADER: &str = "x-relay-host";
/// 服务器拒绝电脑时的原因。电脑只认这个头，不看状态码：路上的代理也会回 401、403。
pub const REFUSED_HEADER: &str = "x-relay-refused";
/// 没这台电脑（太久没用被清掉了）：重新登记即可。
pub const REFUSED_UNKNOWN: &str = "unknown";
pub const REFUSED_DISABLED: &str = "disabled";
pub const REFUSED_QUOTA: &str = "quota";
/// 不再接受新登记。
pub const REFUSED_FULL: &str = "full";
