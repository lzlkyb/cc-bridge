//! 局域网交接票：经外网入口配对过的手机，切到局域网直连时用它领同一台设备的第二个令牌。
//!
//! 浏览器存储按源隔离：`https://xxx.trycloudflare.com` 下存的令牌，到了 `http://192.168.x.x`
//! 那边拿不出来。手机在外网页面点「切换到直连」时带一张票跳过来，局域网入口凭票给**同一台设备**
//! 再发一枚令牌——长期令牌从不进 URL（方案 §十四）。
//!
//! 票的规格与配对码一致：160 位随机、60 秒、单次、只存哈希、不绑 IP。过期不起定时器，用时判定；
//! 时钟由调用方传入（毫秒），状态机因此可以完整单测。

use std::collections::HashMap;
use std::sync::Mutex;

use base64::Engine as _;
use rand::RngCore;
use sha2::Digest as _;

/// 交接票有效期。手机点一下就跳转，用不着配对码那么久——留到 60 秒是为了容忍慢网下整页加载。
pub const TICKET_TTL_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffError {
    /// 没有这张票，或者票对不上。
    Invalid,
    /// 票是对的，但已过 60 秒。
    Expired,
}

struct Pending {
    device_id: String,
    expires_at_ms: u64,
}

/// 同时切换的手机可以有好几台，所以是一张表而不是一个槽位。
#[derive(Default)]
pub struct Handoffs {
    pending: Mutex<HashMap<[u8; 32], Pending>>,
}

impl Handoffs {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<[u8; 32], Pending>> {
        // 锁里只有几次哈希表操作，毒化也只能是别处 panic 的余波；数据本身仍然完整。
        self.pending.lock().unwrap_or_else(|err| err.into_inner())
    }

    /// 给一台设备发票。顺手清掉过期的，表的大小因此不会超过「一分钟内切过的设备数」。
    pub fn issue(&self, device_id: &str, now_ms: u64) -> String {
        // 160 位随机数。票会出现在地址栏片段与局域网上，熵就是它对抗猜测的全部防线。
        let mut bytes = [0u8; 20];
        rand::thread_rng().fill_bytes(&mut bytes);
        let ticket = format!(
            "ho_{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        );
        let mut pending = self.lock();
        pending.retain(|_, entry| entry.expires_at_ms > now_ms);
        pending.insert(
            hash_ticket(&ticket),
            Pending {
                device_id: device_id.to_string(),
                expires_at_ms: now_ms + TICKET_TTL_MS,
            },
        );
        ticket
    }

    /// 用票换设备 ID。匹配即取走（单次）；票不对时别人的票原样保留——
    /// 否则任何人乱提交一次就能把正在切换的那台手机的票废掉。
    pub fn redeem(&self, ticket: &str, now_ms: u64) -> Result<String, HandoffError> {
        let mut pending = self.lock();
        let key = hash_ticket(ticket);
        let Some(entry) = pending.get(&key) else {
            return Err(HandoffError::Invalid);
        };
        if now_ms >= entry.expires_at_ms {
            pending.remove(&key);
            return Err(HandoffError::Expired);
        }
        let device_id = entry.device_id.clone();
        pending.remove(&key);
        Ok(device_id)
    }

    /// 停止手机连接时调用：手里的票全部作废。
    pub fn clear(&self) {
        self.lock().clear();
    }
}

fn hash_ticket(ticket: &str) -> [u8; 32] {
    let digest = sha2::Sha256::digest(ticket.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticket_is_single_use_and_names_the_device() {
        let handoffs = Handoffs::new();
        let ticket = handoffs.issue("phone-a", 1_000);
        assert!(ticket.starts_with("ho_"));
        let secret = &ticket["ho_".len()..];
        assert_eq!(secret.len(), 27, "20 字节 base64url 无填充应为 27 字符");
        assert!(secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));

        assert_eq!(handoffs.redeem(&ticket, 2_000), Ok("phone-a".into()));
        assert_eq!(
            handoffs.redeem(&ticket, 2_001),
            Err(HandoffError::Invalid),
            "同一张票第二次必须失败"
        );
    }

    #[test]
    fn ticket_expires_after_sixty_seconds() {
        let handoffs = Handoffs::new();
        let ticket = handoffs.issue("phone-a", 5_000);
        assert_eq!(
            handoffs.redeem(&ticket, 5_000 + TICKET_TTL_MS - 1),
            Ok("phone-a".into())
        );
        let ticket = handoffs.issue("phone-a", 5_000);
        assert_eq!(
            handoffs.redeem(&ticket, 5_000 + TICKET_TTL_MS),
            Err(HandoffError::Expired),
            "码是对的但过了 60 秒：说「过期」而不是「无效」"
        );
        assert_eq!(
            handoffs.redeem(&ticket, 5_000 + TICKET_TTL_MS + 1),
            Err(HandoffError::Invalid),
            "过期票被取走后不再占位"
        );
    }

    #[test]
    fn wrong_ticket_does_not_burn_the_real_one() {
        let handoffs = Handoffs::new();
        let ticket = handoffs.issue("phone-a", 0);
        assert_eq!(handoffs.redeem("", 1), Err(HandoffError::Invalid));
        assert_eq!(
            handoffs.redeem("ho_not-the-ticket", 1),
            Err(HandoffError::Invalid)
        );
        assert_eq!(
            handoffs.redeem(&ticket, 2),
            Ok("phone-a".into()),
            "真票仍在"
        );
    }

    #[test]
    fn several_phones_can_hand_off_at_once_and_expired_tickets_are_swept() {
        let handoffs = Handoffs::new();
        let slow = handoffs.issue("slow-phone", 0);
        let quick = handoffs.issue("quick-phone", 0);
        assert_eq!(handoffs.redeem(&quick, 10), Ok("quick-phone".into()));

        // 慢的那台没赶上：一分钟后它那票已被后一次发票顺手清掉。
        let late = handoffs.issue("late-phone", TICKET_TTL_MS);
        assert_eq!(
            handoffs.redeem(&slow, TICKET_TTL_MS + 1),
            Err(HandoffError::Invalid),
            "过期的票在别处发票时就被扫掉了"
        );
        assert_eq!(
            handoffs.redeem(&late, TICKET_TTL_MS + 2),
            Ok("late-phone".into())
        );
    }

    #[test]
    fn clear_drops_every_ticket() {
        let handoffs = Handoffs::new();
        let ticket = handoffs.issue("phone-a", 0);
        handoffs.clear();
        assert_eq!(handoffs.redeem(&ticket, 1), Err(HandoffError::Invalid));
    }
}
