//! 手机页：把 HTML、样式和两段脚本在启动时拼成一个字符串。
//!
//! 整站只需一次请求——经隧道时每个请求都要绕公网一圈（实测单次 0.5–1.2 秒），
//! 分成四个文件就是首屏多等两三秒。源文件在 `src-tauri/mobile/web/`，
//! 其中 `core.js` 不碰 DOM，由前端的 vitest 直接读文件求值来测。

use std::sync::OnceLock;

use base64::{engine::general_purpose::STANDARD, Engine as _};

const INDEX: &str = include_str!("../../mobile/web/index.html");
const CSS: &str = include_str!("../../mobile/web/app.css");
const CORE: &str = include_str!("../../mobile/web/core.js");
const APP: &str = include_str!("../../mobile/web/app.js");
const ICON: &[u8] = include_bytes!("../../../public/icon.png");

static PAGE: OnceLock<String> = OnceLock::new();

pub fn page() -> &'static str {
    PAGE.get_or_init(|| {
        INDEX
            .replace("/*__CCB_CSS__*/", CSS)
            .replace("/*__CCB_CORE__*/", CORE)
            .replace("/*__CCB_APP__*/", APP)
            .replace(
                "__CCB_ICON__",
                &format!("data:image/png;base64,{}", STANDARD.encode(ICON)),
            )
    })
}

/// 页面的内容安全策略。脚本是内联的，所以 `script-src` 只能放开 `'unsafe-inline'`；
/// 其余一律收紧：不连别的源、不许被套进 iframe、不提交到别处。
pub const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
     connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; \
     frame-ancestors 'none'";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inlined_assets_cannot_close_their_own_tag() {
        // 内联脚本里出现 `</script` 会把标签提前关掉，后面的代码变成页面文字。
        for js in [CORE, APP] {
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
        assert_eq!(html.matches("<script>").count(), 2);
        assert!(!html.contains("__CCB_ICON__"));
        assert!(html.contains(&format!("data:image/png;base64,{}", STANDARD.encode(ICON))));
        // 第二次取必须是同一份：OnceLock 只拼一次。
        assert!(std::ptr::eq(html, page()));
    }
}
