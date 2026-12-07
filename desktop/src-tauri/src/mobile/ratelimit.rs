//! 手机入口的限流：按来源 IP 的滑动窗口。
//!
//! 与封禁（`security::ban::BanRegistry`）正交：限流管「合法来源的请求速率」，
//! 封禁管「连续猜错的来源」。与 MCP 那份 `state.rate_limiter` 分开存放——
//! 两边 key 的命名与上限都不同，混在一张表里会互相误伤，也说不清谁占了多少。
//!
//! 表有硬上限：换源扫描时（每次一个新 IP）没上限就会无界增长。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use dashmap::DashMap;

/// 追踪的来源 key 上限。手机入口的真实规模是个位数，再大只可能是扫描。
const MAX_KEYS: usize = 4096;

#[derive(Debug, Default)]
pub struct RateLimiter {
    hits: DashMap<String, Vec<(Instant, u64)>>,
    next_ticket: AtomicU64,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// 记一次命中并判定：窗口内已满 `limit` 次 → `false`（调用方回 429，这次不计数）。
    pub fn allow(&self, key: &str, limit: usize, window: Duration) -> bool {
        self.reserve(key, limit, window).is_some()
    }

    /// 鉴权先占位再查库；有效的高频写入可退还自己这张票，失败尝试不能退款。
    pub fn reserve(&self, key: &str, limit: usize, window: Duration) -> Option<u64> {
        let now = Instant::now();
        self.sweep_if_crowded(now, window);
        // entry API 持有的是分片锁：同一 key 的并发请求在这里串行化，
        // 「清理过期 → 计数 → 追加」是原子的，两个并发请求不会都看到 len == limit-1。
        let mut entry = self.hits.entry(key.to_owned()).or_default();
        entry.retain(|(t, _)| now.duration_since(*t) < window);
        if entry.len() >= limit {
            return None;
        }
        let ticket = self.next_ticket.fetch_add(1, Ordering::Relaxed);
        entry.push((now, ticket));
        Some(ticket)
    }

    pub fn refund(&self, key: &str, ticket: u64) {
        if let Some(mut entry) = self.hits.get_mut(key) {
            entry.retain(|(_, id)| *id != ticket);
        }
    }

    /// 两级清扫（写法同 `BanRegistry::gc`）：先丢本次窗口之外的过期条目——那是真垃圾；
    /// 若清完仍超上限，说明是真的广源扫描，整表清空。代价是各来源的计数从头再来
    /// （ momentarily 更宽松），而限流是滥用缓冲不是安全边界——鉴权才是；拿它换一个
    /// 被钉死上限的内存占用是划算的。
    fn sweep_if_crowded(&self, now: Instant, window: Duration) {
        if self.hits.len() <= MAX_KEYS {
            return;
        }
        self.hits.retain(|_, v| {
            v.last()
                .is_some_and(|(t, _)| now.duration_since(*t) < window)
        });
        if self.hits.len() > MAX_KEYS {
            log::warn!("[mobile] 限流表超过 {MAX_KEYS} 个来源且都仍在窗口内，已整表清空");
            self.hits.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_up_to_limit_then_rejects() {
        let l = RateLimiter::new();
        let w = Duration::from_secs(60);
        for i in 0..5 {
            assert!(l.allow("pair:1.1.1.1", 5, w), "第 {} 次应放行", i + 1);
        }
        assert!(!l.allow("pair:1.1.1.1", 5, w), "超限应拒绝");
        // 拒绝不计数：再来还是拒绝，不会越拒越多。
        assert!(!l.allow("pair:1.1.1.1", 5, w));
    }

    #[test]
    fn keys_are_isolated() {
        let l = RateLimiter::new();
        let w = Duration::from_secs(60);
        assert!(l.allow("api:a", 1, w));
        assert!(!l.allow("api:a", 1, w));
        assert!(l.allow("api:b", 1, w), "另一个来源不受影响");
        assert!(l.allow("pair:a", 1, w), "同一来源的另一个用途不受影响");
    }

    #[test]
    fn refund_only_removes_the_exact_reserved_request() {
        let limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        let valid = limiter.reserve("auth:ip", 2, window).unwrap();
        let invalid = limiter.reserve("auth:ip", 2, window).unwrap();
        limiter.refund("auth:ip", valid);
        assert_eq!(limiter.hits.get("auth:ip").unwrap()[0].1, invalid);
        limiter.refund("auth:ip", valid);
        assert_eq!(limiter.hits.get("auth:ip").unwrap().len(), 1);
        assert!(limiter.allow("auth:ip", 2, window));
        assert!(!limiter.allow("auth:ip", 2, window));
    }

    #[test]
    fn entries_do_not_grow_past_their_limit() {
        let l = RateLimiter::new();
        let w = Duration::from_secs(60);
        for _ in 0..50 {
            l.allow("api:a", 3, w);
        }
        assert_eq!(
            l.hits.get("api:a").unwrap().len(),
            3,
            "被拒的请求不该留下时间戳"
        );
    }

    /// 表大小被钉在上限内：换源扫描不能让它无界增长。
    #[test]
    fn table_stays_bounded_under_wide_scan() {
        let l = RateLimiter::new();
        let w = Duration::from_secs(60);
        let scan = |from: u32| {
            for i in from..(from + MAX_KEYS as u32 * 3) {
                l.allow(
                    &format!("api:10.{}.{}.{}", i >> 16 & 255, i >> 8 & 255, i & 255),
                    5,
                    w,
                );
            }
        };
        scan(0);
        assert!(l.hits.len() <= MAX_KEYS, "实际 {}", l.hits.len());
        scan(MAX_KEYS as u32 * 3);
        assert!(
            l.hits.len() <= MAX_KEYS,
            "第二轮后仍须在上限内，实际 {}",
            l.hits.len()
        );
        // 清空之后表照常工作。
        assert!(l.allow("api:fresh", 1, w));
        assert!(!l.allow("api:fresh", 1, w));
    }
}
