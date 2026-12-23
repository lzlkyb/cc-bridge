//! 登记文件：哪些电脑、各用了多少流量、有没有被停用。
//!
//! 服务在跑的时候，维护者也会用命令行改它，所以每次都现读现改，并用锁文件排队。

use std::collections::BTreeMap;
use std::path::Path;

use chrono::{DateTime, FixedOffset, Utc};
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const DAY: i64 = 24 * 60 * 60;
/// 这么久没连过就清掉。
const UNUSED: i64 = 30 * DAY;
/// 登记完从没连过的，多半是有人在刷名额，早点让出来。
const NEVER_CONNECTED: i64 = DAY;

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Registry {
    /// 流量是哪个月的（北京时间，例如 `2026-12`）。
    pub month: String,
    /// 这个月全部电脑合计。单独记：电脑会被清掉，不能靠现加。
    pub total_bytes: u64,
    pub computers: BTreeMap<String, Computer>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Computer {
    pub secret_sha256: String,
    pub created: i64,
    pub last_seen: Option<i64>,
    /// 这个月用了多少。
    pub bytes: u64,
    pub disabled: bool,
}

pub fn now() -> i64 {
    Utc::now().timestamp()
}

pub fn beijing(at: i64) -> DateTime<FixedOffset> {
    DateTime::from_timestamp(at, 0)
        .unwrap_or_default()
        .with_timezone(&FixedOffset::east_opt(8 * 3600).expect("合法的时区"))
}

impl Registry {
    /// 换月就把流量清零。
    fn roll(&mut self, now: i64) {
        let month = beijing(now).format("%Y-%m").to_string();
        if self.month != month {
            self.month = month;
            self.total_bytes = 0;
            for computer in self.computers.values_mut() {
                computer.bytes = 0;
            }
        }
    }

    /// 登记一台，返回 `<编号>.<凭据>`。凭据只在这里出现一次，文件里只存哈希。
    pub fn register(&mut self, now: i64) -> String {
        let mut rng = rand::thread_rng();
        let id: String = (0..12)
            .map(|_| char::from(b"abcdefghijkmnpqrstuvwxyz23456789"[rng.gen_range(0..32)]))
            .collect();
        let secret = hex(&rng.gen::<[u8; 32]>());
        self.computers.insert(
            id.clone(),
            Computer {
                secret_sha256: hash(&secret),
                created: now,
                last_seen: None,
                bytes: 0,
                disabled: false,
            },
        );
        format!("{id}.{secret}")
    }

    /// 凭据对得上就返回编号与那台电脑。
    pub fn find(&self, credential: &str) -> Option<(&str, &Computer)> {
        let (id, secret) = credential.split_once('.')?;
        self.computers
            .get_key_value(id)
            .filter(|(_, computer)| computer.secret_sha256 == hash(secret))
            .map(|(id, computer)| (id.as_str(), computer))
    }

    /// 记下刚用掉的流量。
    pub fn record(&mut self, id: &str, bytes: u64, now: i64) {
        self.total_bytes += bytes;
        if let Some(computer) = self.computers.get_mut(id) {
            computer.bytes += bytes;
            computer.last_seen = Some(now);
        }
    }

    /// 被停用的不清：清掉之后它会当成新电脑重新登记。
    pub fn purge(&mut self, now: i64) {
        self.computers.retain(|_, computer| {
            computer.disabled
                || match computer.last_seen {
                    Some(seen) => now - seen < UNUSED,
                    None => now - computer.created < NEVER_CONNECTED,
                }
        });
    }
}

pub fn load(path: &Path) -> Result<Registry, String> {
    let mut registry: Registry = match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("登记文件内容不对：{e}"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Registry::default(),
        Err(e) => return Err(format!("读不了登记文件：{e}")),
    };
    registry.roll(now());
    Ok(registry)
}

/// 改登记文件。`change` 返回错误时什么都不写。
pub fn update<T>(
    path: &Path,
    change: impl FnOnce(&mut Registry) -> Result<T, String>,
) -> Result<T, String> {
    let failed = |e: std::io::Error| format!("写不了登记文件：{e}");
    let lock = std::fs::File::create(path.with_extension("lock")).map_err(failed)?;
    lock.lock().map_err(failed)?;
    let mut registry = load(path)?;
    let result = change(&mut registry)?;
    let text = serde_json::to_string_pretty(&registry).map_err(|e| e.to_string())?;
    // 先写旁边再改名：写到一半断电不会把已登记的电脑全丢掉。
    let temp = path.with_extension("tmp");
    std::fs::write(&temp, text)
        .and_then(|_| std::fs::rename(&temp, path))
        .map_err(failed)?;
    Ok(result)
}

fn hash(secret: &str) -> String {
    hex(&Sha256::digest(secret.as_bytes()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_hash_of_a_credential_is_stored() {
        let path = std::env::temp_dir().join(format!("ccb-registry-{}.json", std::process::id()));
        let first = update(&path, |r| Ok(r.register(now()))).unwrap();
        let second = update(&path, |r| Ok(r.register(now()))).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let registry = load(&path).unwrap();
        for path in [path.with_extension("lock"), path] {
            std::fs::remove_file(path).unwrap();
        }
        for credential in [first, second] {
            let (id, secret) = credential.split_once('.').unwrap();
            assert!(!text.contains(secret));
            assert_eq!(registry.find(&credential).unwrap().0, id);
            assert!(registry.find(&format!("{id}.wrong")).is_none());
        }
    }

    #[test]
    fn traffic_restarts_every_month_on_beijing_time() {
        // 2026-12-31 23:59:59 与一秒之后，北京时间。
        let last_second = 1_798_732_799;
        let mut registry = Registry::default();
        registry.roll(last_second);
        assert_eq!(registry.month, "2026-12");
        let credential = registry.register(last_second);
        let id = credential.split_once('.').unwrap().0;
        registry.record(id, 500, last_second);
        registry.roll(last_second);
        assert_eq!(
            (registry.total_bytes, registry.computers[id].bytes),
            (500, 500)
        );
        registry.roll(last_second + 1);
        assert_eq!(registry.month, "2027-01");
        assert_eq!((registry.total_bytes, registry.computers[id].bytes), (0, 0));
    }

    #[test]
    fn unused_computers_are_cleared_but_disabled_ones_stay() {
        let mut registry = Registry::default();
        let mut add = |seen: Option<i64>, disabled| {
            let id = registry.register(0).split_once('.').unwrap().0.to_string();
            let computer = registry.computers.get_mut(&id).unwrap();
            computer.last_seen = seen;
            computer.disabled = disabled;
            id
        };
        let used = add(Some(5 * DAY), false);
        let _old = add(Some(0), false);
        let _never = add(None, false);
        let disabled = add(Some(0), true);
        registry.purge(31 * DAY);
        let mut left: Vec<_> = registry.computers.into_keys().collect();
        let mut want = vec![used, disabled];
        left.sort();
        want.sort();
        assert_eq!(left, want);
    }
}
