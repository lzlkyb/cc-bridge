//! 已配对设备与令牌的落盘。
//!
//! 只存令牌的 SHA-256（方案 §12.3）。有效期是「7 天滑动」：每次用都续，
//! 但 `last_seen` 最多 10 分钟写一次盘——手机 5 秒一轮询，逐次写就是每秒写库。
//!
//! 一个设备可以有多枚令牌：外网入口与局域网直连是两个源，浏览器存储按源隔离，
//! 各存各的（见 `pair.rs` 头注释与方案 §十四）。撤销设备 = 整个设备连同全部令牌删除，
//! 不留「已撤销」的中间态——撤销这件事本身记在 `audit.log` 里。

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

pub use super::token;

/// 设备权限：查看记录 + 审批。
pub const PERMISSION_APPROVE: &str = "approve";
/// 设备权限：仅查看记录。
pub const PERMISSION_READ: &str = "read";

/// 令牌多久没活动就失效（7 天滑动）。
pub const SESSION_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// `last_seen` 的写盘节流间隔。
pub const TOUCH_INTERVAL_MS: i64 = 10 * 60 * 1000;

/// 入口种类在库里的写法（与 `guard::Entry::as_str` 不同：这里要的是手机眼里的叫法）。
pub const ENTRY_LAN: &str = "lan";
pub const ENTRY_TUNNEL: &str = "tunnel";

pub fn ensure_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS mobile_devices (
            id            TEXT PRIMARY KEY NOT NULL,
            name          TEXT NOT NULL,
            permission    TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mobile_tokens (
            token_hash    TEXT PRIMARY KEY NOT NULL,
            device_id     TEXT NOT NULL,
            entry         TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            last_seen_ms  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mobile_tokens_device ON mobile_tokens(device_id);",
    )
    .map_err(|e| format!("Failed to create mobile tables: {e}"))?;
    let has_fixed = conn
        .prepare("SELECT fixed FROM mobile_tokens LIMIT 0")
        .is_ok();
    if !has_fixed {
        // 1 = 在中转的固定地址上配的对，那个地址不会变。
        conn.execute(
            "ALTER TABLE mobile_tokens ADD COLUMN fixed INTEGER NOT NULL DEFAULT 0",
            (),
        )
        .map_err(|e| format!("Failed to upgrade mobile tables: {e}"))?;
    }
    Ok(())
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn permission_valid(permission: &str) -> bool {
    matches!(permission, PERMISSION_APPROVE | PERMISSION_READ)
}

/// 通过鉴权后关于这次调用者的事实。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authed {
    pub device_id: String,
    pub name: String,
    pub permission: String,
    /// 这枚令牌是为哪个入口发的。
    pub entry: String,
    pub last_seen_ms: i64,
}

/// 桌面端设备列表的一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub permission: String,
    pub created_at_ms: i64,
    /// 最近一次活动；None = 发了令牌但从没用过。
    pub last_seen_ms: Option<i64>,
    /// 最近一次活动走的入口。
    pub last_entry: Option<String>,
    /// 隧道域名变过之后没再出现过：那个域名下已经没有它的令牌，要重扫。
    pub needs_rescan: bool,
    /// 在固定地址上配的对，此刻正用备用地址：切回后自动可用，不必重扫。
    pub waits_relay: bool,
    /// 此刻在线（最近半分钟内带着有效令牌来过）。存储层不知道谁在线，这里恒为 `false`，
    /// 由运行时出快照时盖章——`last_seen` 十分钟才落一次盘，当不了在线依据。
    pub connected: bool,
}

/// 手机此刻用的外网地址。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicAddress {
    /// 现在没有。
    None,
    /// 中转的固定地址。
    Fixed,
    /// 会变的临时地址，从这个时刻起用。
    Temporary(i64),
}

pub fn create_device(
    conn: &Connection,
    id: &str,
    name: &str,
    permission: &str,
    now_ms: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO mobile_devices (id, name, permission, created_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, permission, now_ms],
    )
    .map(|_| ())
    .map_err(|e| format!("写入手机设备失败：{e}"))
}

pub fn create_token(
    conn: &Connection,
    token_hash: &str,
    device_id: &str,
    entry: &str,
    now_ms: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO mobile_tokens (token_hash, device_id, entry, created_at_ms, last_seen_ms)
         VALUES (?1, ?2, ?3, ?4, ?4)",
        params![token_hash, device_id, entry, now_ms],
    )
    .map(|_| ())
    .map_err(|e| format!("写入手机令牌失败：{e}"))
}

/// 这枚令牌是在固定地址上发的。
pub fn mark_fixed(conn: &Connection, token_hash: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE mobile_tokens SET fixed = 1 WHERE token_hash = ?1",
        params![token_hash],
    )
    .map(|_| ())
    .map_err(|e| format!("更新手机令牌失败：{e}"))
}

/// 按令牌哈希找出设备。超过 7 天没活动、或设备已不存在 → `None`。
pub fn authenticate(
    conn: &Connection,
    token_hash: &str,
    now: i64,
) -> Result<Option<Authed>, String> {
    conn.query_row(
        "SELECT d.id, d.name, d.permission, t.entry, t.last_seen_ms
         FROM mobile_tokens t JOIN mobile_devices d ON d.id = t.device_id
         WHERE t.token_hash = ?1 AND t.last_seen_ms > ?2",
        params![token_hash, now - SESSION_TTL_MS],
        |row| {
            Ok(Authed {
                device_id: row.get(0)?,
                name: row.get(1)?,
                permission: row.get(2)?,
                entry: row.get(3)?,
                last_seen_ms: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询手机令牌失败：{e}"))
}

/// 续期。距上次写盘不足 `TOUCH_INTERVAL_MS` 时什么都不做。
pub fn touch(
    conn: &Connection,
    token_hash: &str,
    last_seen_ms: i64,
    now: i64,
) -> Result<bool, String> {
    if now - last_seen_ms < TOUCH_INTERVAL_MS {
        return Ok(false);
    }
    conn.execute(
        "UPDATE mobile_tokens SET last_seen_ms = ?2 WHERE token_hash = ?1",
        params![token_hash, now],
    )
    .map(|n| n > 0)
    .map_err(|e| format!("更新手机令牌活动时间失败：{e}"))
}

/// 「退出此设备」：只注销手里这一枚令牌。
pub fn revoke_token(conn: &Connection, token_hash: &str) -> Result<bool, String> {
    conn.execute(
        "DELETE FROM mobile_tokens WHERE token_hash = ?1",
        params![token_hash],
    )
    .map(|n| n > 0)
    .map_err(|e| format!("注销手机令牌失败：{e}"))
}

/// 撤销整台设备（它的全部令牌一起失效）。
pub fn revoke_device(conn: &Connection, device_id: &str) -> Result<bool, String> {
    conn.execute(
        "DELETE FROM mobile_tokens WHERE device_id = ?1",
        params![device_id],
    )
    .map_err(|e| format!("删除手机令牌失败：{e}"))?;
    conn.execute(
        "DELETE FROM mobile_devices WHERE id = ?1",
        params![device_id],
    )
    .map(|n| n > 0)
    .map_err(|e| format!("删除手机设备失败：{e}"))
}

/// 改一台设备的权限。返回 `false` = 设备不存在。
pub fn set_permission(
    conn: &Connection,
    device_id: &str,
    permission: &str,
) -> Result<bool, String> {
    conn.execute(
        "UPDATE mobile_devices SET permission = ?2 WHERE id = ?1",
        params![device_id, permission],
    )
    .map(|n| n > 0)
    .map_err(|e| format!("更新手机设备权限失败：{e}"))
}

/// 一台设备此刻的名字与权限。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceBrief {
    pub name: String,
    pub permission: String,
}

/// 局域网交接时用：这台设备还在吗，现在叫什么、什么权限。`None` = 已被撤销。
/// 交接票只认设备，权限以**此刻**的记录为准——出票之后被降成只读的，领到的也是只读令牌。
pub fn device_brief(conn: &Connection, device_id: &str) -> Result<Option<DeviceBrief>, String> {
    conn.query_row(
        "SELECT name, permission FROM mobile_devices WHERE id = ?1",
        params![device_id],
        |row| {
            Ok(DeviceBrief {
                name: row.get(0)?,
                permission: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询手机设备失败：{e}"))
}

/// 设备列表，最近活跃的在前。过期令牌不算活动，也不决定 `last_entry`。
pub fn list_devices(
    conn: &Connection,
    now: i64,
    address: PublicAddress,
) -> Result<Vec<DeviceView>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT d.id, d.name, d.permission, d.created_at_ms,
                    MAX(t.last_seen_ms) AS last_seen,
                    (SELECT t2.entry FROM mobile_tokens t2
                      WHERE t2.device_id = d.id AND t2.last_seen_ms > ?1
                      ORDER BY t2.last_seen_ms DESC LIMIT 1) AS last_entry,
                    (SELECT t3.fixed FROM mobile_tokens t3
                      WHERE t3.device_id = d.id AND t3.last_seen_ms > ?1
                      ORDER BY t3.last_seen_ms DESC LIMIT 1) AS last_fixed
             FROM mobile_devices d
             LEFT JOIN mobile_tokens t
                    ON t.device_id = d.id AND t.last_seen_ms > ?1
             GROUP BY d.id
             ORDER BY last_seen DESC, d.created_at_ms DESC",
        )
        .map_err(|e| format!("读取手机设备列表失败：{e}"))?;
    let rows = stmt
        .query_map(params![now - SESSION_TTL_MS], |row| {
            let last_seen: Option<i64> = row.get(4)?;
            let last_entry: Option<String> = row.get(5)?;
            let tunnel = last_entry.as_deref() == Some(ENTRY_TUNNEL);
            let fixed = row.get::<_, Option<bool>>(6)?.unwrap_or(false);
            let outdated = match address {
                PublicAddress::Temporary(since) => last_seen.is_some_and(|t| t < since),
                PublicAddress::Fixed | PublicAddress::None => true,
            };
            Ok(DeviceView {
                id: row.get(0)?,
                name: row.get(1)?,
                permission: row.get(2)?,
                created_at_ms: row.get(3)?,
                needs_rescan: tunnel && !fixed && outdated,
                waits_relay: tunnel && fixed && matches!(address, PublicAddress::Temporary(_)),
                last_seen_ms: last_seen,
                last_entry,
                connected: false,
            })
        })
        .map_err(|e| format!("读取手机设备列表失败：{e}"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("读取手机设备列表失败：{e}"))
}

/// 清掉全部令牌都已过期的设备，返回删掉的设备数。
pub fn purge_expired(conn: &Connection, now: i64) -> Result<usize, String> {
    let devices = conn
        .execute(
            "DELETE FROM mobile_devices
             WHERE NOT EXISTS (
                 SELECT 1 FROM mobile_tokens t
                 WHERE t.device_id = mobile_devices.id AND t.last_seen_ms > ?1)",
            params![now - SESSION_TTL_MS],
        )
        .map_err(|e| format!("清理手机设备失败：{e}"))?;
    conn.execute(
        "DELETE FROM mobile_tokens WHERE device_id NOT IN (SELECT id FROM mobile_devices)",
        (),
    )
    .map_err(|e| format!("清理手机令牌失败：{e}"))?;
    Ok(devices)
}

/// 从 `User-Agent` 里认出手机，只给人看（设备列表里区分「哪台」）。
/// 认不出来就老实说未知，不猜。
pub fn device_name(user_agent: &str) -> String {
    let ua = user_agent.trim();
    let os = if ua.contains("iPhone") {
        "iPhone"
    } else if ua.contains("iPad") {
        "iPad"
    } else if ua.contains("Android") {
        "Android"
    } else if ua.contains("Mac OS X") || ua.contains("Macintosh") {
        "Mac"
    } else if ua.contains("Windows") {
        "Windows"
    } else if ua.contains("CrOS") {
        "ChromeOS"
    } else if ua.contains("Linux") {
        "Linux"
    } else {
        return "未知设备".into();
    };
    // 顺序有讲究：Chrome / Edge 的 UA 里都带 Safari 字样，微信、QQ 浏览器里都带 Chrome 字样。
    let browser = if ua.contains("MicroMessenger") {
        "微信"
    } else if ua.contains("QQBrowser") {
        "QQ浏览器"
    } else if ua.contains("UCBrowser") {
        "UC浏览器"
    } else if ua.contains("Edg/") {
        "Edge"
    } else if ua.contains("CriOS/") || ua.contains("Chrome/") {
        "Chrome"
    } else if ua.contains("FxiOS/") || ua.contains("Firefox/") {
        "Firefox"
    } else if ua.contains("Safari/") {
        "Safari"
    } else {
        return os.to_string();
    };
    let name = format!("{os} · {browser}");
    name.chars().take(40).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_table(&conn).unwrap();
        conn
    }

    fn seed(conn: &Connection, device: &str, token: &str, entry: &str, seen: i64) {
        create_device(conn, device, "iPhone · Safari", PERMISSION_APPROVE, 1_000).unwrap();
        create_token(conn, token, device, entry, seen).unwrap();
    }

    #[test]
    fn token_authenticates_until_idle_for_seven_days() {
        let conn = db();
        seed(&conn, "d1", "h1", ENTRY_LAN, 10_000);
        assert!(authenticate(&conn, "h1", 10_000 + SESSION_TTL_MS - 1)
            .unwrap()
            .is_some());
        assert!(
            authenticate(&conn, "h1", 10_000 + SESSION_TTL_MS)
                .unwrap()
                .is_none(),
            "满 7 天应失效"
        );
        assert!(authenticate(&conn, "nope", 10_000).unwrap().is_none());
    }

    #[test]
    fn touch_is_throttled_and_extends_the_session() {
        let conn = db();
        seed(&conn, "d1", "h1", ENTRY_LAN, 10_000);
        assert!(
            !touch(&conn, "h1", 10_000, 10_000 + TOUCH_INTERVAL_MS - 1).unwrap(),
            "不到 10 分钟不写盘"
        );
        assert!(touch(&conn, "h1", 10_000, 10_000 + TOUCH_INTERVAL_MS).unwrap());
        assert!(
            authenticate(&conn, "h1", 10_000 + TOUCH_INTERVAL_MS + SESSION_TTL_MS - 1)
                .unwrap()
                .is_some()
        );
        assert!(
            !touch(&conn, "missing", 0, 10_000).unwrap(),
            "令牌不存在时如实返回 false"
        );
    }

    #[test]
    fn revoking_one_token_leaves_the_device_and_its_other_token() {
        let conn = db();
        seed(&conn, "d1", "h-lan", ENTRY_LAN, 10_000);
        create_token(&conn, "h-tunnel", "d1", ENTRY_TUNNEL, 10_000).unwrap();
        assert!(revoke_token(&conn, "h-lan").unwrap());
        assert!(
            !revoke_token(&conn, "h-lan").unwrap(),
            "重复注销如实返回 false"
        );
        assert!(authenticate(&conn, "h-lan", 10_001).unwrap().is_none());
        let other = authenticate(&conn, "h-tunnel", 10_001).unwrap().unwrap();
        assert_eq!(other.device_id, "d1");
        assert_eq!(other.entry, ENTRY_TUNNEL);
    }

    #[test]
    fn revoking_the_device_kills_every_token() {
        let conn = db();
        seed(&conn, "d1", "h-lan", ENTRY_LAN, 10_000);
        create_token(&conn, "h-tunnel", "d1", ENTRY_TUNNEL, 10_000).unwrap();
        seed(&conn, "d2", "h2", ENTRY_LAN, 10_000);
        assert!(revoke_device(&conn, "d1").unwrap());
        assert!(
            !revoke_device(&conn, "d1").unwrap(),
            "重复撤销如实返回 false"
        );
        assert!(authenticate(&conn, "h-lan", 10_001).unwrap().is_none());
        assert!(authenticate(&conn, "h-tunnel", 10_001).unwrap().is_none());
        assert!(
            authenticate(&conn, "h2", 10_001).unwrap().is_some(),
            "别的设备不受影响"
        );
        assert_eq!(
            list_devices(&conn, 10_001, PublicAddress::None)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn permission_can_be_changed_but_unknown_devices_report_false() {
        let conn = db();
        seed(&conn, "d1", "h1", ENTRY_LAN, 10_000);
        assert!(set_permission(&conn, "d1", PERMISSION_READ).unwrap());
        assert_eq!(
            authenticate(&conn, "h1", 10_001)
                .unwrap()
                .unwrap()
                .permission,
            PERMISSION_READ
        );
        assert!(!set_permission(&conn, "ghost", PERMISSION_READ).unwrap());
        assert!(permission_valid(PERMISSION_READ) && permission_valid(PERMISSION_APPROVE));
        assert!(!permission_valid("admin"));
    }

    #[test]
    fn handoff_reads_the_device_as_it_is_now() {
        let conn = db();
        seed(&conn, "d1", "h1", ENTRY_LAN, 10_000);
        let brief = |id: &str| device_brief(&conn, id).unwrap();
        assert_eq!(
            brief("d1").as_ref().map(|b| b.permission.as_str()),
            Some(PERMISSION_APPROVE)
        );
        set_permission(&conn, "d1", PERMISSION_READ).unwrap();
        assert_eq!(
            brief("d1").as_ref().map(|b| b.permission.as_str()),
            Some(PERMISSION_READ),
            "出票之后被降级的设备，交接时按降级后的权限发令牌"
        );
        assert_eq!(
            brief("d1").as_ref().map(|b| b.name.as_str()),
            Some("iPhone · Safari"),
            "名字沿用设备记录：手机页的「当前连接」显示它"
        );
        revoke_device(&conn, "d1").unwrap();
        assert_eq!(brief("d1"), None, "出票之后被撤销的设备，交接时领不到令牌");
    }

    #[test]
    fn list_orders_by_activity_and_flags_tunnel_devices_after_a_domain_change() {
        let conn = db();
        // 时间一律写成相对 now 的偏移：过期线是 last_seen <= now - 7 天。
        let now = 1_700_000_000_000;
        let live = |offset: i64| now - offset;
        seed(&conn, "old", "h-old", ENTRY_TUNNEL, live(3_000));
        seed(&conn, "lan", "h-lan", ENTRY_LAN, live(2_000));
        seed(&conn, "fresh", "h-fresh", ENTRY_TUNNEL, live(1_000));
        seed(&conn, "idle", "h-idle", ENTRY_LAN, live(SESSION_TTL_MS + 1));
        // 当前隧道域名是 now - 1_500 起用的。
        let views = list_devices(&conn, now, PublicAddress::Temporary(live(1_500))).unwrap();
        let ids: Vec<&str> = views.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["fresh", "lan", "old", "idle"],
            "最近活跃的在前，令牌已过期的沉底"
        );

        let by = |id: &str| views.iter().find(|v| v.id == id).unwrap().clone();
        assert!(!by("fresh").needs_rescan, "换了域名之后又出现过，不用重扫");
        assert_eq!(by("fresh").last_seen_ms, Some(live(1_000)));
        assert!(by("old").needs_rescan, "隧道域名变了之后再没来过");
        assert!(!by("lan").needs_rescan, "局域网地址不变，与隧道换域名无关");
        let idle = by("idle");
        assert!(!idle.needs_rescan);
        assert_eq!(
            (idle.last_seen_ms, idle.last_entry.as_deref()),
            (None, None),
            "过期令牌不算活动"
        );

        // 现在没有隧道：所有最近走隧道的设备都得重扫。
        let none = list_devices(&conn, now, PublicAddress::None).unwrap();
        assert!(none.iter().find(|v| v.id == "fresh").unwrap().needs_rescan);
        assert!(!none.iter().find(|v| v.id == "lan").unwrap().needs_rescan);
    }

    #[test]
    fn a_phone_on_the_fixed_address_never_has_to_rescan() {
        let conn = db();
        let now = 1_700_000_000_000;
        seed(&conn, "fixed", "h-fixed", ENTRY_TUNNEL, now - 9_000);
        mark_fixed(&conn, "h-fixed").unwrap();
        seed(&conn, "temp", "h-temp", ENTRY_TUNNEL, now - 1_000);
        // 每台（要重扫，等中转恢复）。
        let flags = |address| {
            let views = list_devices(&conn, now, address).unwrap();
            ["fixed", "temp"].map(|id| {
                let view = views.iter().find(|v| v.id == id).unwrap();
                (view.needs_rescan, view.waits_relay)
            })
        };
        assert_eq!(flags(PublicAddress::Fixed), [(false, false), (true, false)]);
        assert_eq!(
            flags(PublicAddress::Temporary(now - 5_000)),
            [(false, true), (false, false)],
            "备用地址上配的那台此刻能用"
        );
        assert_eq!(flags(PublicAddress::None), [(false, false), (true, false)]);
    }

    #[test]
    fn tables_from_before_the_relay_are_upgraded_in_place() {
        let conn = db();
        conn.execute("ALTER TABLE mobile_tokens DROP COLUMN fixed", ())
            .unwrap();
        seed(&conn, "old", "h-old", ENTRY_TUNNEL, 1_000);
        ensure_table(&conn).unwrap();
        ensure_table(&conn).unwrap();
        mark_fixed(&conn, "h-old").unwrap();
        assert!(authenticate(&conn, "h-old", 1_001).unwrap().is_some());
    }

    #[test]
    fn purge_removes_only_devices_with_no_live_token() {
        let conn = db();
        let now = 1_700_000_000_000;
        let dead = now - SESSION_TTL_MS - 1;
        seed(&conn, "dead-lan", "h-dead-lan", ENTRY_LAN, dead);
        seed(&conn, "dead-tunnel", "h-dead-tunnel", ENTRY_TUNNEL, dead);
        seed(&conn, "half", "h-half-old", ENTRY_LAN, dead);
        create_token(&conn, "h-half-live", "half", ENTRY_TUNNEL, now - 1_000).unwrap();
        assert_eq!(purge_expired(&conn, now).unwrap(), 2);
        let ids: Vec<String> = list_devices(&conn, now, PublicAddress::None)
            .unwrap()
            .into_iter()
            .map(|v| v.id)
            .collect();
        assert_eq!(ids, vec!["half"]);
        assert!(
            authenticate(&conn, "h-half-old", now).unwrap().is_none(),
            "过期令牌随清理一并删除"
        );
        assert!(authenticate(&conn, "h-half-live", now).unwrap().is_some());
        assert_eq!(
            purge_expired(&conn, now).unwrap(),
            0,
            "再清一次没有东西可删"
        );
    }

    #[test]
    fn device_name_from_user_agent() {
        let ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
        assert_eq!(device_name(ios), "iPhone · Safari");
        let chrome = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
        assert_eq!(device_name(chrome), "Android · Chrome");
        let edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0";
        assert_eq!(device_name(edge), "Windows · Edge");
        let mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
        assert_eq!(device_name(mac), "Mac · Safari");
        let wechat = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50(0x18003233) NetType/WIFI Language/zh_CN";
        assert_eq!(
            device_name(wechat),
            "iPhone · 微信",
            "微信内置浏览器带 Safari 字样，要先认微信"
        );
        assert_eq!(device_name("curl/8.5.0"), "未知设备");
        assert_eq!(device_name(""), "未知设备");
        assert_eq!(
            device_name("Foo Android Bar"),
            "Android",
            "认不出浏览器就只写系统"
        );
    }
}
