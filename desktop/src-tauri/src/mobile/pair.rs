//! 配对码：60 秒、一次性、只存哈希。
//!
//! 二维码内容是 `<入口>/pair/#code=<码>`：码放在片段里，不随页面请求上行，
//! 所以访问日志与隧道边缘都看不到它（方案 §十四）。真正的换取在手机页加载后，
//! 由页面脚本把码放进 `POST /api/pair` 的请求体——**那一步是会上行的**，
//! 所以它只靠「高熵 + 短时效 + 单次 + 限流」保护，别把片段当成凭证保护。
//!
//! ⚠️ 路径末尾那个 `/` 是有意义的：浏览器请求的是 `/pair/`，而 axum 路径精确匹配。
//! 改这段 URL 时要同步确认 `http.rs` 的路由两种形式都注册了，否则扫码打开只会得到 404。
//!
//! 过期不起定时器：每次读取时按时间判定，出下一张码时旧码直接作废。
//! 时钟由调用方传入（毫秒），状态机因此可以完整单测。

use std::sync::Mutex;

use base64::Engine as _;
use serde::Serialize;
use sha2::Digest as _;
use subtle::ConstantTimeEq;

/// 配对码有效期。
pub const CODE_TTL_MS: u64 = 60_000;

/// 二维码指向哪种入口。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QrKind {
    Lan,
    Tunnel,
}

/// 交给桌面端渲染二维码的全部信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrInfo {
    /// 二维码内容：`<入口>/pair/#code=<码>`。
    pub url: String,
    pub kind: QrKind,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairError {
    /// 当前没有配对码，或者码对不上。真实的那张码不受影响。
    Invalid,
    /// 码是对的，但已过 60 秒。
    Expired,
}

#[derive(Debug)]
struct Code {
    secret_hash: [u8; 32],
    url: String,
    kind: QrKind,
    expires_at_ms: u64,
}

#[derive(Debug, Default)]
pub struct Pairing {
    current: Mutex<Option<Code>>,
}

impl Pairing {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Code>> {
        // 锁里只有一次 Option 操作，毒化也只能是别处 panic 的余波；数据本身仍然完整。
        self.current.lock().unwrap_or_else(|err| err.into_inner())
    }

    /// 出一张新码。**同时作废上一张还没用的**——桌面只显示一张二维码，
    /// 留着旧的只会让「同一张码第二台设备还能配对」这种事有机会发生。
    pub fn issue(&self, base_url: &str, kind: QrKind, now_ms: u64) -> QrInfo {
        use rand::RngCore;
        // 160 位随机数。配对码不绑 IP，熵就是它对抗猜测的全部防线。
        let mut bytes = [0u8; 20];
        rand::thread_rng().fill_bytes(&mut bytes);
        let secret = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let info = QrInfo {
            url: format!("{}/pair/#code={secret}", base_url.trim_end_matches('/')),
            kind,
            expires_at_ms: now_ms + CODE_TTL_MS,
        };
        *self.lock() = Some(Code {
            secret_hash: hash_secret(&secret),
            url: info.url.clone(),
            kind,
            expires_at_ms: info.expires_at_ms,
        });
        info
    }

    /// 当前那张码；已过期则顺手清掉并返回 `None`。
    pub fn current(&self, now_ms: u64) -> Option<QrInfo> {
        let mut guard = self.lock();
        let code = guard.as_ref()?;
        if now_ms >= code.expires_at_ms {
            *guard = None;
            return None;
        }
        Some(QrInfo {
            url: code.url.clone(),
            kind: code.kind,
            expires_at_ms: code.expires_at_ms,
        })
    }

    /// 用码换配对资格。匹配即取走（单次）；码不对时真实的那张原样保留，
    /// 否则任何人乱提交一次就能把正在配对的那张码废掉。
    pub fn consume(&self, secret: &str, now_ms: u64) -> Result<(), PairError> {
        let mut guard = self.lock();
        let Some(code) = guard.as_ref() else {
            return Err(PairError::Invalid);
        };
        if now_ms >= code.expires_at_ms {
            *guard = None;
            return Err(PairError::Expired);
        }
        let matches: bool = code.secret_hash.ct_eq(&hash_secret(secret)).into();
        if !matches {
            return Err(PairError::Invalid);
        }
        *guard = None;
        Ok(())
    }

    /// 只校验、不消费：手上有这张码的人可以看一眼「要连的是哪台电脑」。
    ///
    /// 用在鉴权之前的 `/api/pair/info`：主机名不该给只有入口地址、没有码的人看。
    /// 与 [`consume`](Self::consume) 一样用常量时间比较，且**不清掉**那张码——
    /// 看一眼不该作废桌面正在显示的那张二维码。
    pub fn matches(&self, secret: &str, now_ms: u64) -> bool {
        if secret.is_empty() {
            return false;
        }
        let guard = self.lock();
        let Some(code) = guard.as_ref() else {
            return false;
        };
        if now_ms >= code.expires_at_ms {
            return false;
        }
        bool::from(code.secret_hash.ct_eq(&hash_secret(secret)))
    }

    /// 停止手机连接时调用：手里的码全部作废。
    pub fn clear(&self) {
        *self.lock() = None;
    }
}

fn hash_secret(secret: &str) -> [u8; 32] {
    let digest = sha2::Sha256::digest(secret.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secret_of(url: &str) -> &str {
        url.rsplit("#code=").next().unwrap()
    }

    #[test]
    fn code_is_single_use() {
        let p = Pairing::new();
        let info = p.issue("http://192.168.31.20:7825", QrKind::Lan, 1_000);
        assert_eq!(info.kind, QrKind::Lan);
        assert_eq!(info.expires_at_ms, 1_000 + CODE_TTL_MS);
        assert!(info
            .url
            .starts_with("http://192.168.31.20:7825/pair/#code="));
        let secret = secret_of(&info.url);
        assert_eq!(secret.len(), 27, "20 字节 base64url 无填充应为 27 字符");
        assert!(secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));

        assert_eq!(p.consume(secret, 2_000), Ok(()));
        assert_eq!(
            p.consume(secret, 2_001),
            Err(PairError::Invalid),
            "同一张码第二次必须失败"
        );
    }

    #[test]
    fn code_expires_after_sixty_seconds() {
        let p = Pairing::new();
        let info = p.issue("https://abc.trycloudflare.com", QrKind::Tunnel, 5_000);
        assert!(p.current(5_000 + CODE_TTL_MS - 1).is_some());
        assert_eq!(
            p.consume(secret_of(&info.url), 5_000 + CODE_TTL_MS),
            Err(PairError::Expired)
        );
        assert!(
            p.current(5_000 + CODE_TTL_MS + 1).is_none(),
            "过期后不再对外提供"
        );
    }

    #[test]
    fn wrong_guess_does_not_burn_the_real_code() {
        let p = Pairing::new();
        let info = p.issue("http://lan", QrKind::Lan, 0);
        assert_eq!(p.consume("", 1), Err(PairError::Invalid));
        assert_eq!(p.consume("not-the-code", 1), Err(PairError::Invalid));
        assert_eq!(p.consume(secret_of(&info.url), 2), Ok(()), "真码仍在");
        assert_eq!(p.consume("anything", 3), Err(PairError::Invalid));
    }

    /// 桌面只显示一张二维码：出下一张时，上一张立刻作废。
    #[test]
    fn issuing_a_new_code_invalidates_the_previous_one() {
        let p = Pairing::new();
        let first = p.issue("http://lan", QrKind::Lan, 0);
        let second = p.issue("http://lan", QrKind::Lan, 500);
        assert_ne!(first.url, second.url);
        assert_eq!(
            p.consume(secret_of(&first.url), 600),
            Err(PairError::Invalid)
        );
        assert_eq!(p.current(600).map(|q| q.url), Some(second.url.clone()));
        assert_eq!(p.consume(secret_of(&second.url), 700), Ok(()));
    }

    /// `/api/pair/info` 在鉴权之前，只对拿着当前码的人报主机名：看一眼**不能消费**那张码，
    /// 否则手机每次打开确认页都会把桌面正在显示的二维码废掉。
    #[test]
    fn matches_never_consumes_the_code() {
        let p = Pairing::new();
        let info = p.issue("http://lan", QrKind::Lan, 1_000);
        let secret = secret_of(&info.url);
        assert!(p.matches(secret, 2_000));
        assert!(p.matches(secret, 2_000), "再问一次还是同一张码");
        assert_eq!(p.consume(secret, 2_001), Ok(()), "看了两次之后码仍可用");
        assert!(!p.matches(secret, 2_002), "已消费的码不再匹配");
    }

    #[test]
    fn matches_rejects_empty_wrong_and_expired() {
        let p = Pairing::new();
        // 没有码时任何输入都不匹配：空串不能因为「两边都空」而被当成有效。
        assert!(!p.matches("", 0));
        assert!(!p.matches("anything", 0));
        let info = p.issue("http://lan", QrKind::Lan, 1_000);
        let secret = secret_of(&info.url);
        assert!(!p.matches("", 2_000));
        assert!(!p.matches("not-the-code", 2_000));
        assert!(p.matches(secret, 1_000 + CODE_TTL_MS - 1));
        assert!(
            !p.matches(secret, 1_000 + CODE_TTL_MS),
            "过期即不匹配（边界与 consume 一致）"
        );
    }

    #[test]
    fn clear_drops_the_code() {
        let p = Pairing::new();
        let info = p.issue("http://lan", QrKind::Lan, 0);
        p.clear();
        assert!(p.current(1).is_none());
        assert_eq!(p.consume(secret_of(&info.url), 1), Err(PairError::Invalid));
    }

    #[test]
    fn base_url_trailing_slash_is_normalized() {
        let p = Pairing::new();
        let info = p.issue("http://192.168.31.20:7825/", QrKind::Lan, 0);
        assert!(
            info.url
                .starts_with("http://192.168.31.20:7825/pair/#code="),
            "{}",
            info.url
        );
    }
}
