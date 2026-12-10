//! 有界挑战的纯策略；不依赖 Tauri 或网络。
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

#[derive(Clone, Copy)]
pub(super) struct Policy {
    pub window: Duration,
    pub slow_rate: f64,
    pub sample: Duration,
    pub probe_time: Duration,
    pub probe_bytes: u64,
    pub total_time: Duration,
    pub total_bytes: u64,
    pub min_saving: f64,
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            window: Duration::from_secs(6),
            slow_rate: 2_500_000.0 / 6.0,
            sample: Duration::from_secs(1),
            probe_time: Duration::from_secs(6),
            probe_bytes: 2 * 1024 * 1024,
            total_time: Duration::from_secs(12),
            total_bytes: 4 * 1024 * 1024,
            min_saving: 3.0,
        }
    }
}

#[derive(Default)]
pub(super) struct Meter(VecDeque<(Instant, u64)>);
impl Meter {
    pub fn observe(&mut self, now: Instant, received: u64, window: Duration) -> Option<f64> {
        self.0.push_back((now, received));
        while self.0.len() > 2 && now.saturating_duration_since(self.0[1].0) >= window {
            self.0.pop_front();
        }
        let (start, base) = *self.0.front()?;
        let elapsed = now.saturating_duration_since(start);
        (elapsed >= window && !elapsed.is_zero())
            .then(|| received.saturating_sub(base) as f64 / elapsed.as_secs_f64())
    }
}

/// 开连接/TTFB 已在并行采样期间支付，决策只比较「从现在起」的剩余耗时。
/// 200 清掉候选 prefix 后自然按整包剩余算；未知总长不猜，保留主连接。
pub(super) fn worth_switching(
    primary: (usize, Option<u64>, f64),
    candidate: (usize, Option<u64>, f64),
    min_saving: f64,
) -> bool {
    let ((p, Some(pt), pr), (c, Some(ct), cr)) = (primary, candidate) else {
        return false;
    };
    if pt != ct || pr <= 0.0 || cr <= 0.0 || !pr.is_finite() || !cr.is_finite() {
        return false;
    }
    let old = pt.saturating_sub(p as u64) as f64 / pr;
    let new = ct.saturating_sub(c as u64) as f64 / cr;
    new <= old * 0.7 && old - new >= min_saving
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn eta_accounts_for_restart_and_near_completion() {
        assert!(!worth_switching(
            (10_000_000, Some(12_000_000), 200_000.0),
            (500_000, Some(12_000_000), 500_000.0),
            3.0
        ));
        assert!(worth_switching(
            (2_000_000, Some(12_000_000), 200_000.0),
            (2_500_000, Some(12_000_000), 1_000_000.0),
            3.0
        ));
        assert!(!worth_switching(
            (11_800_000, Some(12_000_000), 200_000.0),
            (11_900_000, Some(12_000_000), 1_000_000.0),
            3.0
        ));
    }
    #[test]
    fn ambiguous_or_marginal_advantage_does_not_switch() {
        for candidate in [
            (0, None, 2_000_000.0),
            (0, Some(13_000_000), 2_000_000.0),
            (0, Some(12_000_000), f64::NAN),
            (0, Some(12_000_000), 250_000.0),
        ] {
            assert!(!worth_switching(
                (0, Some(12_000_000), 200_000.0),
                candidate,
                3.0
            ));
        }
    }
    #[test]
    fn rolling_meter_detects_a_later_slowdown_without_counting_old_bytes() {
        let start = Instant::now();
        let mut meter = Meter::default();
        assert_eq!(
            meter.observe(start, 5_000_000, Duration::from_secs(6)),
            None
        );
        assert_eq!(
            meter.observe(
                start + Duration::from_secs(6),
                11_000_000,
                Duration::from_secs(6)
            ),
            Some(1_000_000.0)
        );
        assert_eq!(
            meter.observe(
                start + Duration::from_secs(12),
                11_060_000,
                Duration::from_secs(6)
            ),
            Some(10_000.0)
        );
    }
}
