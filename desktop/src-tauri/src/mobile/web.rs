//! 手机页：把 HTML、样式和三段脚本拼成一个字符串。
//!
//! 整站只需一次请求——经隧道时每个请求都要绕公网一圈（实测单次 0.5–1.2 秒），
//! 分成四个文件就是首屏多等两三秒。源文件在 `src-tauri/mobile/web/`，
//! 其中 `core.js` 不碰 DOM，由前端的 vitest 直接读文件求值来测。
//!
//! # 为什么 debug 构建从磁盘读
//!
//! `include_str!` 把页面编进二进制，改一行 CSS 就要重编译 + 重启应用 —— 而重启会换掉
//! 隧道域名，手机得重新扫码。调手感（动画时长、领先行数、轮询间隔）时一轮五到十分钟，
//! 根本没法迭代。所以 `cfg!(debug_assertions)` 下改成每次请求现读磁盘：改完刷新手机就
//! 生效，不重编、不换域名、不重扫。发布构建仍走 `include_str!`，一个字节都不差。

use std::borrow::Cow;
use std::sync::OnceLock;

use base64::{engine::general_purpose::STANDARD, Engine as _};

const INDEX: &str = include_str!("../../mobile/web/index.html");
const CSS: &str = include_str!("../../mobile/web/app.css");
const CORE: &str = include_str!("../../mobile/web/core.js");
const APP: &str = include_str!("../../mobile/web/app.js");
const P1: &str = include_str!("../../mobile/web/p1.js");
const P2: &str = include_str!("../../mobile/web/p2.js");
const NOTIFICATION_WORKER: &str = include_str!("../../mobile/web/notifications-sw.js");
const ICON: &[u8] = include_bytes!("../../../public/icon.png");

/// 源文件目录。`CARGO_MANIFEST_DIR` 是编译期常量，运行时不必猜工作目录。
const ASSET_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/mobile/web");

static PAGE: OnceLock<String> = OnceLock::new();
static ICON_URI: OnceLock<String> = OnceLock::new();

fn icon_uri() -> &'static str {
    ICON_URI.get_or_init(|| format!("data:image/png;base64,{}", STANDARD.encode(ICON)))
}

fn render(index: &str, css: &str, core: &str, app: &str, p1: &str, p2: &str) -> String {
    index
        .replace("/*__CCB_CSS__*/", css)
        .replace("/*__CCB_CORE__*/", core)
        .replace("/*__CCB_APP__*/", app)
        .replace("/*__CCB_P1__*/", p1)
        .replace("/*__CCB_P2__*/", p2)
        .replace("__CCB_ICON__", icon_uri())
}

/// 打包进二进制的页面。发布构建就用这一份；单测也拿它验占位符。
pub fn page() -> &'static str {
    PAGE.get_or_init(|| render(INDEX, CSS, CORE, APP, P1, P2))
}

/// 响应体。debug 构建现读磁盘（改完刷新手机即生效），读失败或发布构建回落内嵌那份。
pub fn page_live() -> Cow<'static, str> {
    if !cfg!(debug_assertions) {
        return Cow::Borrowed(page());
    }
    let dir = std::path::Path::new(ASSET_DIR);
    let read = |name: &str| std::fs::read_to_string(dir.join(name));
    match (
        read("index.html"),
        read("app.css"),
        read("core.js"),
        read("app.js"),
        read("p1.js"),
        read("p2.js"),
    ) {
        (Ok(index), Ok(css), Ok(core), Ok(app), Ok(p1), Ok(p2)) => {
            Cow::Owned(render(&index, &css, &core, &app, &p1, &p2))
        }
        // 某个文件读不到（打包机、被 IDE 锁住）：宁可给旧页面，也不能 500。
        _ => Cow::Borrowed(page()),
    }
}

/// Only notification presentation and click handling; never caches paired responses or credentials.
pub fn notification_worker_live() -> Cow<'static, str> {
    if cfg!(debug_assertions) {
        if let Ok(source) =
            std::fs::read_to_string(std::path::Path::new(ASSET_DIR).join("notifications-sw.js"))
        {
            return Cow::Owned(source);
        }
    }
    Cow::Borrowed(NOTIFICATION_WORKER)
}

/// 页面的内容安全策略。脚本是内联的，所以 `script-src` 只能放开 `'unsafe-inline'`；
/// 其余一律收紧：不连别的源、不许被套进 iframe、不提交到别处。
///
/// `connect-src` 只写 `'self'`：同源 WebSocket 在 CSP3 下由 `'self'` 覆盖（Chrome/Safari
/// 都按 origin 匹配 ws/wss），不需要 `ws:` 这种**协议白名单**——那个写法等于允许连任意
/// 主机，而这个页面手里握着设备令牌，一旦被注入就等于把转录内容递出去。
pub const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; worker-src 'self'; style-src 'unsafe-inline'; \
     connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; \
     frame-ancestors 'none'";

#[cfg(test)]
mod tests {
    use super::*;

    /// CSP 不能出现「协议白名单」这种宽泛来源。
    ///
    /// `connect-src ws: wss:` 曾经出现在这里：它允许连**任意主机**，而这个页面握着设备令牌，
    /// 一旦有注入，转录内容就能被推到外面。同源 WebSocket 用 `'self'` 就够。
    #[test]
    fn csp_does_not_allow_reaching_arbitrary_hosts() {
        assert!(
            CSP.contains("connect-src 'self'"),
            "连接源必须收敛到同源：{CSP}"
        );
        for broad in ["ws:", "wss:", "*"] {
            assert!(!CSP.contains(broad), "CSP 不能出现宽泛来源 {broad}：{CSP}");
        }
    }

    #[test]
    fn inlined_assets_cannot_close_their_own_tag() {
        // 内联脚本里出现 `</script` 会把标签提前关掉，后面的代码变成页面文字。
        for js in [CORE, APP, P1, P2] {
            let lower = js.to_ascii_lowercase();
            assert!(!lower.contains("</script"), "脚本里不能出现 </script");
            // `<!--` 会触发 HTML 旧式脚本注释解析，吞掉下一行。
            assert!(!js.contains("<!--"), "脚本里不能出现 <!--");
        }
        assert!(!CSS.to_ascii_lowercase().contains("</style"));
    }

    #[test]
    fn page_is_fully_rendered() {
        let html = page();
        assert!(!html.contains("/*__CCB_"), "占位符必须全部替换");
        assert!(html.contains("<style>") && html.contains("window.CCB"));
        assert_eq!(html.matches("<script>").count(), 4);
        assert!(!html.contains("__CCB_ICON__"));
        assert!(html.contains(&format!("data:image/png;base64,{}", STANDARD.encode(ICON))));
        // 第二次取必须是同一份：OnceLock 只拼一次。
        assert!(std::ptr::eq(html, page()));
    }

    /// debug 构建下响应体来自磁盘：磁盘上的改动必须出现在这份里，而不是内嵌那份。
    ///
    /// 这条守的是「改了页面却还是旧内容」那类无声失败——它只在 debug 下有意义，
    /// 发布构建里 `page_live` 就是内嵌那份，判据恒真。
    #[test]
    fn debug_build_serves_the_file_on_disk() {
        if !cfg!(debug_assertions) {
            return;
        }
        let live = page_live();
        assert_eq!(live.as_ref(), page(), "磁盘与内嵌不一致（文件刚改过？）");
        assert!(!live.contains("/*__CCB_"));
    }
}
