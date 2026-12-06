//! 设备令牌的生成与派生值。
//!
//! 明文只在配对成功那一次响应里出现，之后桥只认它的 SHA-256（方案 §12.3）。
//! 所以「把同一个设备切到另一个入口」做不到「把原令牌再发一遍」——
//! 桥手里没有原文，只能另发一枚属于同一设备的令牌。

use sha2::Digest as _;

/// 令牌前缀：日志、抓包里一眼认得出这是什么，也避免与 MCP / 中转的令牌混淆。
pub const TOKEN_PREFIX: &str = "mb_";

/// 新令牌：256 位随机数，十六进制。与 `security::auth::generate_token` 不同，
/// 那个只有 36^32 ≈ 165 位且走 MCP 的常量时间比较；这里的存量令牌按哈希查库，
/// 长一点没有成本。
pub fn new_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("{TOKEN_PREFIX}{}", to_hex(&bytes))
}

pub fn hash(token: &str) -> String {
    to_hex(&sha2::Sha256::digest(token.as_bytes()))
}

/// 设备尾号：令牌哈希的末 4 位，给人认设备用。哈希不可逆，拿尾号推不出令牌。
pub fn tail(token_hash: &str) -> String {
    token_hash
        .get(token_hash.len().saturating_sub(4)..)
        .unwrap_or("")
        .to_ascii_uppercase()
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_shape_and_uniqueness() {
        let a = new_token();
        let b = new_token();
        assert!(a.starts_with(TOKEN_PREFIX));
        assert_eq!(a.len(), TOKEN_PREFIX.len() + 64);
        assert!(a[TOKEN_PREFIX.len()..]
            .bytes()
            .all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn hash_is_stable_and_tail_is_readable() {
        let h = hash("mb_abc");
        assert_eq!(h, hash("mb_abc"));
        assert_eq!(h.len(), 64);
        assert!(h.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(tail(&h), h[60..].to_ascii_uppercase());
        assert_eq!(tail("ab"), "AB");
        assert_eq!(tail(""), "");
    }
}
