//! 手机入口的请求守卫：主机名白名单 + 同源校验 + 真实来源 IP。
//!
//! 与 `relay/guard.rs` 的区别：那边的服务只给命令行客户端用，所以「像浏览器」本身就是
//! 拒绝理由；这边的用户恰恰是手机浏览器，不能照搬。要防的是同一批东西——
//! DNS rebinding（伪造 `Host`）、别的网页借用户的浏览器打这个入口（伪造 `Origin` /
//! `Sec-Fetch-Site`）、把隧道边缘的头当成事实（`CF-Connecting-IP` 只在回环入口上可信）。
//!
//! 纯函数、无 IO：规则都在这里判定并配单测；`http.rs` 只负责把请求头拆出来交给它。

use std::net::IpAddr;

use axum::http::{Method, StatusCode};

/// 哪个监听收到这次请求。决定信任哪些请求头、认哪些主机名。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Entry {
    /// 回环入口：隧道把公网流量送到这里，对端永远是 127.0.0.1。
    #[default]
    Loopback,
    /// 局域网入口：对端就是手机的局域网地址。
    Lan,
}

impl Entry {
    pub fn as_str(self) -> &'static str {
        match self {
            Entry::Loopback => "local",
            Entry::Lan => "lan",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    /// `Host` 不在白名单（DNS rebinding / 配置漂移）。
    BadHost,
    /// `Origin` 与自身源不符，或别的站点发起的请求。
    CrossSite,
    /// 带 `Upgrade` 头：首期不提供 WebSocket。
    Upgrade,
    /// 明文 LAN 监听（异常/旧版本/手工起出来的）没有 TLS；拒绝全部业务而非只挡写入、
    /// 继续明文发令牌。正常路径由 `listen_tls` 起监听，`policy.lan_tls` 为 `true`。
    TlsRequired,
}

impl Rejection {
    pub fn status(self) -> StatusCode {
        match self {
            Rejection::BadHost => StatusCode::MISDIRECTED_REQUEST,
            Rejection::CrossSite | Rejection::Upgrade | Rejection::TlsRequired => {
                StatusCode::FORBIDDEN
            }
        }
    }

    /// 回给调用方的机器可读错误码（文案由端上决定）。
    pub fn code(self) -> &'static str {
        match self {
            Rejection::BadHost => "misdirected",
            Rejection::CrossSite => "cross-site",
            Rejection::Upgrade => "upgrade-unsupported",
            Rejection::TlsRequired => "tls-required",
        }
    }
}

/// 一次请求里与守卫有关的部分。`http.rs` 从 `HeaderMap` 里拆出来，便于纯函数测试。
#[derive(Debug, Default)]
pub struct GuardInput<'a> {
    pub entry: Entry,
    pub method: Method,
    pub host: Option<&'a str>,
    pub origin: Option<&'a str>,
    pub fetch_site: Option<&'a str>,
    pub fetch_mode: Option<&'a str>,
    pub fetch_dest: Option<&'a str>,
    pub upgrade: bool,
    /// 隧道边缘给的 `X-Forwarded-Proto`。只有回环入口会读它。
    pub forwarded_proto: Option<&'a str>,
}

/// 判定时要对照的事实。
///
/// `I` 是地址的元素类型：线上是 `String`，单测直接传字面量——不必为了借出一个
/// `GuardPolicy` 先去拼一份 `Vec`。
#[derive(Debug)]
pub struct GuardPolicy<'a, I: AsRef<str>> {
    /// 这个监听自己的端口。
    pub port: u16,
    /// 本机当前可用的 IPv4（局域网入口把它们认作合法主机名）。
    pub lan_ips: &'a [I],
    /// 当前隧道域名。`None` = 隧道没建立，回环入口只认回环写法。
    pub tunnel_host: Option<&'a str>,
    /// 局域网入口此刻是不是 TLS（`listen_tls` 起的那种）。
    ///
    /// 明文监听一律拒绝全部业务：令牌、转录、输入都在正文里，明文等于把终端的控制权
    /// 交给同一个 Wi-Fi 上的任何人。所以这个开关不是「兼容选项」，而是入口的前置条件。
    pub lan_tls: bool,
}

/// 放行结论里后面还用得上的两样东西。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Accepted {
    /// 手机浏览器眼里这个入口的协议（隧道与局域网 TLS 是 https，回环明文是 http）。
    pub scheme: &'static str,
    /// 规整成小写的 `Host`，空串 = 请求没带。
    pub host: String,
}

pub fn check<I: AsRef<str>>(
    input: &GuardInput<'_>,
    policy: &GuardPolicy<'_, I>,
) -> Result<Accepted, Rejection> {
    if input.upgrade {
        return Err(Rejection::Upgrade);
    }

    let host = input.host.map(str::trim).unwrap_or("");
    // 没有 `Host` 时不拦（理由同 relay/guard.rs）：rebinding 的前提是浏览器把别人的域名
    // 塞进 Host；而它带来的另一个事实是——下面拼不出「自身源」，带 Origin 的请求必被拒。
    if !host.is_empty() && !host_allowed(input.entry, host, policy) {
        return Err(Rejection::BadHost);
    }

    let via_tls_proxy = input.entry == Entry::Loopback
        && input
            .forwarded_proto
            .is_some_and(|p| p.trim().eq_ignore_ascii_case("https"));
    // 局域网入口自己就带 TLS：手机眼里它是 `https://192.168.x.x:7825`，Origin 也这么写。
    // 拼错这一处，同源的 POST 会被当成跨站全部拒掉（表现为「页面上点什么都没反应」）。
    let lan_tls = input.entry == Entry::Lan && policy.lan_tls;
    let scheme = if via_tls_proxy || lan_tls {
        "https"
    } else {
        "http"
    };

    // 带 Origin 就必须等于自身源。同源的 POST 浏览器也会带 Origin，所以不能一见就拒。
    if let Some(origin) = input.origin {
        let expected = format!("{scheme}://{}", host.to_ascii_lowercase());
        if !origin.trim().eq_ignore_ascii_case(&expected) {
            return Err(Rejection::CrossSite);
        }
    }

    match input.fetch_site.map(str::trim) {
        None | Some("none") | Some("same-origin") => {}
        Some("same-site" | "cross-site") => {
            // 跨站只放行「整页跳转打开本页」：从外网入口切到局域网直连靠的就是它
            // （`/pair#ticket=…`）。接口调用一律不放——它们必须来自本页脚本。
            let document_nav = input.fetch_mode == Some("navigate")
                && input.fetch_dest == Some("document")
                && matches!(input.method, Method::GET | Method::HEAD);
            if !document_nav {
                return Err(Rejection::CrossSite);
            }
        }
        Some(_) => return Err(Rejection::CrossSite),
    }

    if input.entry == Entry::Lan && !policy.lan_tls {
        return Err(Rejection::TlsRequired);
    }
    Ok(Accepted {
        scheme,
        host: host.to_ascii_lowercase(),
    })
}

fn host_allowed<I: AsRef<str>>(entry: Entry, host: &str, policy: &GuardPolicy<'_, I>) -> bool {
    let (name, port) = split_host_port(host);
    let is_tunnel_host = entry == Entry::Loopback
        && policy
            .tunnel_host
            .is_some_and(|t| name.eq_ignore_ascii_case(t.trim()));
    // 端口要么是这个监听自己的，要么是隧道域名下的 443（隧道对外只走 443）。
    // 443 只跟着隧道域名走：`127.0.0.1:443` 不是任何一条入口的地址。
    let port_ok = match port {
        None => true,
        Some(p) => p == policy.port || (is_tunnel_host && p == 443),
    };
    if !port_ok {
        return false;
    }
    if is_loopback_name(name) {
        return true;
    }
    is_tunnel_host || (entry == Entry::Lan && policy.lan_ips.iter().any(|ip| ip.as_ref() == name))
}

/// 拆 `host[:port]`。IPv6 必须带方括号才算带端口；裸 IPv6 与解析不了的「端口」整体当主机名。
pub(super) fn split_host_port(host: &str) -> (&str, Option<u16>) {
    if let Some(rest) = host.strip_prefix('[') {
        return match rest.split_once(']') {
            Some((name, tail)) => (name, tail.strip_prefix(':').and_then(|p| p.parse().ok())),
            None => (host, None),
        };
    }
    match host.rsplit_once(':') {
        Some((name, port)) if !name.contains(':') => match port.parse() {
            Ok(p) => (name, Some(p)),
            Err(_) => (host, None),
        },
        _ => (host, None),
    }
}

fn is_loopback_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("localhost")
        || name.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// 这次请求真正的来源 IP。
///
/// 隧道边缘会带上 `CF-Connecting-IP`，但这个头任何人都能写。只有对端确实是回环
/// （也就是隧道进程在本机转交的）时它才是事实；局域网入口上无视它，一律用对端地址——
/// 否则局域网里的人随便填一个 IP 就能绕开按来源计的限流与封禁。
pub fn client_ip(entry: Entry, peer: IpAddr, cf_connecting_ip: Option<&str>) -> IpAddr {
    match entry {
        Entry::Loopback if peer.is_loopback() => cf_connecting_ip
            .and_then(|raw| raw.trim().parse::<IpAddr>().ok())
            .unwrap_or(peer),
        _ => peer,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOOP: Entry = Entry::Loopback;
    const LAN: Entry = Entry::Lan;

    fn policy(
        port: u16,
        lan: &'static [&'static str],
        tunnel: Option<&'static str>,
    ) -> GuardPolicy<'static, &'static str> {
        GuardPolicy {
            port,
            lan_ips: lan,
            tunnel_host: tunnel,
            // 这里测的是主机名 / Origin / Fetch Metadata 规则本身；TLS 闸门另有单测。
            lan_tls: true,
        }
    }

    fn input(entry: Entry) -> GuardInput<'static> {
        GuardInput {
            entry,
            method: Method::GET,
            ..Default::default()
        }
    }

    #[test]
    fn accepts_own_host_on_each_entry() {
        let lan = policy(7825, &["192.168.31.20", "10.0.7.191"], None);
        let p = &mut input(LAN);
        for host in [
            "192.168.31.20:7825",
            "10.0.7.191:7825",
            "127.0.0.1:7825",
            "localhost:7825",
            "[::1]:7825",
        ] {
            p.host = Some(host);
            assert!(check(p, &lan).is_ok(), "{host} 应放行");
        }
        let tunnel = policy(7824, &[], Some("abc-def.trycloudflare.com"));
        let p = &mut input(LOOP);
        for host in [
            "127.0.0.1:7824",
            "localhost:7824",
            "abc-def.trycloudflare.com",
            "ABC-DEF.trycloudflare.com:443",
        ] {
            p.host = Some(host);
            assert!(check(p, &tunnel).is_ok(), "{host} 应放行");
        }
    }

    /// DNS rebinding：别人的域名指到本机，浏览器仍按那个域名发 Host。
    #[test]
    fn rejects_foreign_host_and_wrong_port() {
        let lan = policy(7825, &["192.168.31.20"], None);
        let p = &mut input(LAN);
        for host in [
            "evil.com:7825",
            "evil.com",
            "192.168.31.99:7825",
            "192.168.31.20:7824",
        ] {
            p.host = Some(host);
            assert_eq!(check(p, &lan), Err(Rejection::BadHost), "{host} 应拒绝");
        }
        // 局域网入口不认隧道域名；回环入口不认局域网地址。
        let tunnel = policy(7824, &["192.168.31.20"], Some("abc-def.trycloudflare.com"));
        let p = &mut input(LAN);
        p.host = Some("abc-def.trycloudflare.com");
        assert_eq!(check(p, &tunnel), Err(Rejection::BadHost));
        let p = &mut input(LOOP);
        p.host = Some("192.168.31.20:7824");
        assert_eq!(check(p, &tunnel), Err(Rejection::BadHost));
    }

    /// 隧道没建立时，回环入口只认回环写法——旧域名不能再当入口用。
    #[test]
    fn tunnel_host_only_counts_while_tunnel_exists() {
        let p = &mut input(LOOP);
        p.host = Some("abc-def.trycloudflare.com");
        assert_eq!(check(p, &policy(7824, &[], None)), Err(Rejection::BadHost));
        // 443 只在隧道域名下被接受，不是任意主机名都能挂 443。
        p.host = Some("127.0.0.1:443");
        assert_eq!(
            check(p, &policy(7824, &[], Some("abc-def.trycloudflare.com"))),
            Err(Rejection::BadHost)
        );
    }

    #[test]
    fn missing_host_is_allowed_but_cannot_carry_an_origin() {
        let p = &input(LAN);
        assert!(check(p, &policy(7825, &[], None)).is_ok());
        let mut p = input(LAN);
        p.origin = Some("https://evil.com");
        assert_eq!(
            check(&p, &policy(7825, &[], None)),
            Err(Rejection::CrossSite)
        );
    }

    #[test]
    fn origin_must_equal_own_source() {
        let lan = policy(7825, &["192.168.31.20"], None);
        let mut p = input(LAN);
        p.method = Method::POST;
        p.host = Some("192.168.31.20:7825");
        p.origin = Some("https://192.168.31.20:7825");
        assert!(
            check(&p, &lan).is_ok(),
            "局域网入口现在是 TLS：同源 POST 带 https Origin 是常态"
        );
        // 明文 Origin 不能算同源——否则有人拿 http 页面就能对这个入口发 POST。
        p.origin = Some("http://192.168.31.20:7825");
        assert_eq!(check(&p, &lan), Err(Rejection::CrossSite));
        p.origin = Some("null");
        assert_eq!(check(&p, &lan), Err(Rejection::CrossSite));

        // 经隧道时页面是 https：Host 相同，但自身源要按边缘给的协议拼。
        let tunnel = policy(7824, &[], Some("abc-def.trycloudflare.com"));
        let mut p = input(LOOP);
        p.method = Method::POST;
        p.host = Some("abc-def.trycloudflare.com");
        p.forwarded_proto = Some("https");
        p.origin = Some("https://abc-def.trycloudflare.com");
        assert!(check(&p, &tunnel).is_ok());
        p.origin = Some("http://abc-def.trycloudflare.com");
        assert_eq!(check(&p, &tunnel), Err(Rejection::CrossSite));
    }

    /// 局域网入口无视 `X-Forwarded-Proto`：它不经过任何反向代理，这个头只会是伪造的。
    #[test]
    fn forwarded_proto_is_ignored_on_lan_entry() {
        let lan = policy(7825, &["192.168.31.20"], None);
        let mut p = input(LAN);
        p.host = Some("192.168.31.20:7825");
        p.forwarded_proto = Some("https");
        p.origin = Some("https://192.168.31.20:7825");
        assert!(
            check(&p, &lan).is_ok(),
            "局域网入口自己带 TLS，自身源恒为 https；伪造的转发头既升不了级也降不了级"
        );
        // 伪造的转发头改不了自身源：说自己是 http 也照样按 https 判（这条是
        // 「忽略 X-Forwarded-Proto」的真正守卫），说自己是 https 也不会让明文 Origin 通过。
        p.forwarded_proto = Some("http");
        assert!(
            check(&p, &lan).is_ok(),
            "局域网入口的 scheme 只由自己的 TLS 决定，不看转发头"
        );
        p.origin = Some("http://192.168.31.20:7825");
        assert_eq!(check(&p, &lan), Err(Rejection::CrossSite));
        p.forwarded_proto = Some("https");
        assert_eq!(check(&p, &lan), Err(Rejection::CrossSite));
    }

    #[test]
    fn cross_site_is_only_allowed_for_document_navigation() {
        let lan = policy(7825, &["192.168.31.20"], None);
        let mut p = input(LAN);
        p.host = Some("192.168.31.20:7825");
        p.fetch_site = Some("cross-site");
        p.fetch_mode = Some("navigate");
        p.fetch_dest = Some("document");
        assert!(
            check(&p, &lan).is_ok(),
            "整页跳转打开本页要放行（切直连靠它）"
        );

        p.fetch_dest = Some("iframe");
        assert_eq!(
            check(&p, &lan),
            Err(Rejection::CrossSite),
            "不许被别的页面套进 iframe"
        );
        p.fetch_dest = Some("document");
        p.method = Method::POST;
        assert_eq!(
            check(&p, &lan),
            Err(Rejection::CrossSite),
            "跨站 POST 一律不放"
        );
        p.method = Method::GET;
        p.fetch_mode = Some("cors");
        assert_eq!(
            check(&p, &lan),
            Err(Rejection::CrossSite),
            "跨站取数一律不放"
        );

        p.fetch_mode = Some("navigate");
        p.fetch_site = Some("same-site");
        assert!(check(&p, &lan).is_ok());
        p.fetch_site = Some("bogus");
        assert_eq!(
            check(&p, &lan),
            Err(Rejection::CrossSite),
            "未知取值按最严处理"
        );
    }

    #[test]
    fn plain_lan_is_rejected_when_tls_is_unavailable() {
        let mut p = input(LAN);
        p.host = Some("192.168.31.20:7825");
        let mut policy = policy(7825, &["192.168.31.20"], None);
        policy.lan_tls = false;
        assert_eq!(check(&p, &policy), Err(Rejection::TlsRequired));
        assert_eq!(Rejection::TlsRequired.status(), StatusCode::FORBIDDEN);
        assert_eq!(Rejection::TlsRequired.code(), "tls-required");
    }

    #[test]
    fn upgrade_is_rejected() {
        let mut p = input(LOOP);
        p.upgrade = true;
        assert_eq!(check(&p, &policy(7824, &[], None)), Err(Rejection::Upgrade));
    }

    #[test]
    fn cf_connecting_ip_is_trusted_only_from_loopback() {
        let cf = Some("2409:8a00:1:2::3");
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        assert_eq!(
            client_ip(LOOP, local, cf),
            "2409:8a00:1:2::3".parse::<IpAddr>().unwrap()
        );
        // 回环入口上对端不是回环（不该发生）→ 不信头。
        let remote: IpAddr = "192.168.31.50".parse().unwrap();
        assert_eq!(client_ip(LOOP, remote, cf), remote);
        // 局域网入口 → 一律用对端地址。
        assert_eq!(client_ip(LAN, remote, cf), remote);
        // 头是坏的 / 没带 → 回落对端地址。
        assert_eq!(client_ip(LOOP, local, Some("not-an-ip")), local);
        assert_eq!(client_ip(LOOP, local, None), local);
    }

    #[test]
    fn host_port_splitting() {
        assert_eq!(split_host_port("1.2.3.4:7825"), ("1.2.3.4", Some(7825)));
        assert_eq!(split_host_port("a.b.com"), ("a.b.com", None));
        assert_eq!(split_host_port("a.b.com:443"), ("a.b.com", Some(443)));
        assert_eq!(split_host_port("[::1]:7825"), ("::1", Some(7825)));
        assert_eq!(split_host_port("[::1]"), ("::1", None));
        assert_eq!(split_host_port("::1"), ("::1", None));
        assert_eq!(split_host_port("evil:abc"), ("evil:abc", None));
    }
}
