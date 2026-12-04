//! 解开第三方 SSH 客户端保存的密码。
//!
//! 三条约束，改这里之前先读：
//!
//! 1. **明文只出现在返回值里**。不写日志、不落临时文件、不进错误信息。调用方拿到后应立刻
//!    交给 `ssh_save_connection`（Rust 侧 aes-gcm 再加密落盘），不得再加一层中间文件。
//! 2. **解不开就返回 None，绝不猜**。错密码比没密码更糟：用户会以为导入成功，之后反复
//!    改配置却连不上。Xshell 5.1+ 用密文尾部的 SHA-256 自校验，FinalShell 用 DES 去填充 +
//!    UTF-8 严格校验，两条都不允许「凑」出一个结果。
//! 3. 不 import 任何第三方实现。用到的全是公开标准算法（RC4 / MD5 / SHA-256 / DES /
//!    Java `Random` 的 LCG 参数）与文件格式事实，实现为本项目自己的 Rust 代码。
//!
//! ## Xshell：key 的四个分支
//!
//! 会话里的 `Version` 决定 RC4 密钥怎么派生。**版本判错就整条解不开**——5.1 起的密文尾部
//! 带 SHA-256，对不上就说明 key 错了：
//!
//! | Version | RC4 key |
//! |---|---|
//! | 2 / 3 / 4 / 5.0 | `MD5("!X@s#h$e%l^l&")`，硬编码，与用户身份无关 |
//! | 5.1 / 5.2 / 5.3 | `SHA256(SID)`；5.2 另有「用户名 + SID」的记载，两种都试 |
//! | 6.x / 7.0 | `SHA256(登录名 + SID)` |
//! | 7.1+ | `SHA256(reverse(SID) + 登录名)` |
//!
//! 密文格式**按版本分两种**，这点很容易漏：
//!
//! - **5.1 及以上**：`Base64(RC4(明文) || SHA256(明文))`，尾部 32 字节不加密，只作校验。
//! - **5.0 及以下**：只有 `Base64(RC4(明文))`，**没有校验和**，只能靠「解出来像不像密码」判断。
//!
//! 同一档位内的候选 key 全部试一遍是安全的：有校验和的那档由 SHA-256 把关，多试几个
//! 候选只会提高命中率，不会解出错密码。
//!
//! ## FinalShell：两代格式
//!
//! 新版密文 = `Base64(head 8 字节 || DES-ECB 密文)`。DES key 不是直接存的，而是从 head
//! 里用 Java 的 `java.util.Random` 算出来的（见 `finalshell_key` 的分步注释）。老版本没有
//! head，用固定 key `Smart$S!`。两代在同一次导入里都可能出现（用户装过不同版本），所以
//! 按「逐条尝试、靠填充校验挑出对的那条」。

use base64::Engine;
use des::cipher::{Block, BlockCipherDecrypt, KeyInit, StreamCipher};
use sha2::{Digest, Sha256};

const BASE64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// Xshell 5.0 及以下的**口令常量**——注意它不是 RC4 key 本身，key 是它的 MD5。
/// 名字里带 `PASSPHRASE` 就是为了不再被误当成 key 直接喂进 RC4（那会让 5.0 用户
/// 一条都解不开，而往返测试因为用同一个常量造密文，仍然是绿的）。
const XSHELL_LEGACY_PASSPHRASE: &[u8] = b"!X@s#h$e%l^l&";
/// Xshell 5.1 起密文尾部固定 32 字节，是明文密码的 SHA-256。
const XSHELL_CHECKSUM_LEN: usize = 32;
/// FinalShell 老版本的 DES 密钥。
const FINALSHELL_LEGACY_KEY: &[u8] = b"Smart$S!";
/// FinalShell 派生 key 时用来除 `nextInt(127)` 结果的魔数，客户端里写死的常量。
const FINALSHELL_KEY_MAGIC: i64 = 3_680_984_568_597_093_857;

/// 解一条密码。仅分派已明确支持的客户端与格式，其余返回 `None`。
///
/// 返回 `None` 表示「这条没有可用密码」，不是错误——客户端本来就可能不存密码、
/// 版本不认识、或密钥不属于当前用户。
#[tauri::command]
pub async fn ssh_decrypt_secret(
    client: String,
    secret: String,
    session_version: Option<String>,
    login: Option<String>,
    config_passphrase: Option<String>,
) -> Option<String> {
    // SecureCRT 03 的 bcrypt 派生是 CPU 计算，不能在 GUI 线程中逐条执行。
    tauri::async_runtime::spawn_blocking(move || {
        decrypt_secret(
            &client,
            &secret,
            session_version.as_deref(),
            login.as_deref(),
            config_passphrase.as_deref(),
        )
    })
    .await
    .ok()
    .flatten()
}

fn decrypt_secret(
    client: &str,
    secret: &str,
    session_version: Option<&str>,
    login: Option<&str>,
    config_passphrase: Option<&str>,
) -> Option<String> {
    // 正常密文是几十到几百字节。设上限只为挡「前端被注入后传一个上百 MB 的串进来」，
    // 不是业务约束。
    const MAX_SECRET_LEN: usize = 8 * 1024;
    if secret.trim().is_empty() || secret.len() > MAX_SECRET_LEN {
        return None;
    }
    if config_passphrase.is_some_and(|value| value.len() > MAX_SECRET_LEN) {
        return None;
    }
    match client {
        "xshell" => {
            let sid = super::ssh_probe::current_sid()?;
            xshell_password(
                secret,
                session_version.unwrap_or_default(),
                &sid,
                login.unwrap_or_default(),
            )
        }
        "finalshell" => finalshell_password(secret),
        "mremoteng" => super::ssh_mremoteng::password(
            secret,
            session_version.unwrap_or_default(),
            config_passphrase,
        ),
        "securecrt" => super::ssh_securecrt::password(
            secret,
            session_version.unwrap_or_default(),
            config_passphrase.unwrap_or_default(),
        ),
        _ => None,
    }
}

/// Xshell 的密码解密。
///
/// `version` 是会话文件里的 `Version`，`sid` 是**当初保存密码的那个 Windows 用户**的 SID
/// ——换成别的账户登录，同一条密文就解不开了，这是设计使然，不是 bug。
pub(crate) fn xshell_password(
    stored: &str,
    version: &str,
    sid: &str,
    login: &str,
) -> Option<String> {
    let (major, minor) = parse_version(version)?;
    let blob = decode_base64(stored)?;
    if blob.is_empty() {
        return None;
    }
    let keys = xshell_keys(major, minor, sid, login);

    // 5.1 起：先按「尾部 32 字节是校验和」解。极少数 5.0 也会写校验和，所以这一路
    // 对所有版本都先试——判据是密码学意义上的，试错不会解出错误密码。
    if blob.len() > XSHELL_CHECKSUM_LEN {
        let split = blob.len() - XSHELL_CHECKSUM_LEN;
        let (cipher_text, checksum) = blob.split_at(split);
        for key in &keys {
            let mut plain = cipher_text.to_vec();
            rc4_apply(key, &mut plain);
            if sha256(&plain).as_slice() == checksum {
                return String::from_utf8(plain).ok();
            }
        }
    }

    // 5.0 及以下没有校验和，只能整体解密后判断「像不像密码」。
    // 这里只在老版本上开这个口子：新版本若有校验和却对不上，那一定是 key 不对，
    // 不能再用启发式捞一把，否则会把随机字节当成密码写进库。
    if (major, minor) < (5, 1) {
        for key in &keys {
            let mut plain = blob.clone();
            rc4_apply(key, &mut plain);
            if let Some(text) = plausible_password(&plain) {
                return Some(text);
            }
        }
    }
    None
}

/// 按 `Version` 列出候选 RC4 密钥（按可能性排序，去重）。
///
/// 为什么是「候选」而不是「一个」：5.2 的 key 在公开资料里有 `SHA256(SID)` 与
/// `SHA256(用户名 + SID)` 两种记载，7.1 的拼接顺序也有几种描述。带校验和的那档由
/// SHA-256 判定，多列几个只会提高命中率，不会解错——所以与其赌版本判断，不如全试。
fn xshell_keys(major: u32, minor: u32, sid: &str, login: &str) -> Vec<Vec<u8>> {
    let mut keys: Vec<Vec<u8>> = Vec::new();
    let mut push = |key: Vec<u8>| {
        if !keys.contains(&key) {
            keys.push(key);
        }
    };

    let version = (major, minor);
    if version < (5, 1) {
        push(md5(XSHELL_LEGACY_PASSPHRASE).to_vec());
        return keys;
    }

    let by_sid = sha256(sid.as_bytes()).to_vec();
    let by_login_then_sid = sha256(format!("{login}{sid}").as_bytes()).to_vec();

    if version < (7, 1) {
        push(by_login_then_sid);
        push(by_sid);
    } else {
        // 7.1 起改成「SID 反转 + 登录名」。源码是「用户名反序 + SID」再整体反序，
        // 两种写法等价。
        let reversed: String = sid.chars().rev().collect();
        push(sha256(format!("{reversed}{login}").as_bytes()).to_vec());
        push(by_login_then_sid);
    }
    keys
}

/// FinalShell 的密码解密。两代格式依次尝试，第一条通过校验的即为结果。
pub(crate) fn finalshell_password(stored: &str) -> Option<String> {
    let blob = decode_base64(stored)?;

    // 新版：`head(8 字节) ‖ DES-ECB 密文`
    if blob.len() > 8 {
        let head = [
            blob[0], blob[1], blob[2], blob[3], blob[4], blob[5], blob[6], blob[7],
        ];
        let derived = finalshell_key(&head).and_then(|key| finalshell_decrypt(&key, &blob[8..]));
        if derived.is_some() {
            return derived;
        }
    }
    // 老版本：整段就是密文，固定 key
    finalshell_decrypt(FINALSHELL_LEGACY_KEY, &blob)
}

/// 从 8 字节 head 派生 DES key。
///
/// FinalShell 用的是 `java.util.Random`，四步（每一步的字节序/符号都不能改）：
///
/// ```text
/// ks = 3680984568597093857 / new Random((long) head[5]).nextInt(127)
/// r1 = new Random(ks);  跳过 head[0] 次 nextLong();  n = r1.nextLong()
/// r2 = new Random(n)
/// ld = [ head[4], r2.nextLong(), head[7], head[3],
///        r2.nextLong(), head[1], r1.nextLong(), head[2] ]
/// key = MD5(大端写出 ld 的 8 个 long → 64 字节)[..8]
/// ```
///
/// 三个坑：`head[i]` 是 **Java byte（有符号）**，`0xFF` 要按 `-1` 算；`head[0]` 负数时
/// 循环一次都不跑；`nextLong()` 高低位是 **相加** 不是按位或，低位为负会向高位借位。
fn finalshell_key(head: &[u8; 8]) -> Option<[u8; 8]> {
    let signed = |b: u8| b as i8 as i64;

    let divisor = JavaRandom::new(signed(head[5])).next_int(127);
    if divisor == 0 {
        // Java 里这里是 ArithmeticException；真实数据不会出现（存密码时就崩了）
        return None;
    }
    let mut outer = JavaRandom::new(FINALSHELL_KEY_MAGIC / divisor as i64);
    // head[0] 为负时循环 0 次，与 Java 的 `for (i = 0; i < head[0]; i++)` 一致
    for _ in 0..(head[0] as i8) {
        outer.next_long();
    }
    let pivot = outer.next_long();
    let mut inner = JavaRandom::new(pivot);

    let longs = [
        signed(head[4]),
        inner.next_long(),
        signed(head[7]),
        signed(head[3]),
        inner.next_long(),
        signed(head[1]),
        outer.next_long(),
        signed(head[2]),
    ];
    let mut buf = [0u8; 64];
    for (index, value) in longs.iter().enumerate() {
        buf[index * 8..index * 8 + 8].copy_from_slice(&value.to_be_bytes());
    }

    let digest = md5(&buf);
    let mut key = [0u8; 8];
    key.copy_from_slice(&digest[..8]); // DES 只用前 8 字节
    Some(key)
}

/// Java `java.util.Random` 的最小复刻：48 位 LCG，参数是 Java 规范里的常量。
///
/// 只实现派生 key 需要的三个方法，语义严格照 Java：
/// - `next(32)` 返回**有符号** int（可能为负）；
/// - `nextInt(bound)` 走「取模 + 拒绝采样」，127 不是 2 的幂；
/// - `nextLong()` 是 `(next(32) << 32) + next(32)`，低位为负会借位到高位。
struct JavaRandom {
    seed: u64,
}

impl JavaRandom {
    const MULTIPLIER: u64 = 0x5DEECE66D;
    const ADDEND: u64 = 0xB;
    const MASK: u64 = (1 << 48) - 1;

    fn new(seed: i64) -> Self {
        Self {
            seed: ((seed as u64) ^ Self::MULTIPLIER) & Self::MASK,
        }
    }

    fn next(&mut self, bits: u32) -> i32 {
        self.seed = self
            .seed
            .wrapping_mul(Self::MULTIPLIER)
            .wrapping_add(Self::ADDEND)
            & Self::MASK;
        ((self.seed >> (48 - bits)) as u32) as i32
    }

    fn next_int(&mut self, bound: i32) -> i32 {
        let mut bits = self.next(31);
        let mut value = bits % bound;
        // Java 的溢出保护：结果落在 bound 的整数倍之外就重抽
        while bits.wrapping_sub(value).wrapping_add(bound - 1) < 0 {
            bits = self.next(31);
            value = bits % bound;
        }
        value
    }

    fn next_long(&mut self) -> i64 {
        let high = self.next(32) as i64;
        let low = self.next(32) as i64;
        (high << 32).wrapping_add(low)
    }
}

fn finalshell_decrypt(key: &[u8], data: &[u8]) -> Option<String> {
    let plain = des_ecb_decrypt(key, data)?;
    let unpadded = strip_pkcs5(&plain)?;
    plausible_password(unpadded)
}

/// DES-ECB 解密。`data` 长度必须是 8 的倍数。
fn des_ecb_decrypt(key: &[u8], data: &[u8]) -> Option<Vec<u8>> {
    if data.is_empty() || !data.len().is_multiple_of(8) {
        return None;
    }
    let cipher = des::Des::new_from_slice(key).ok()?;
    let mut out = data.to_vec();
    // 用 `as_chunks_mut::<8>().0` 而不是 `chunks_exact_mut(8)`：clippy 1.100 起
    // `chunks_exact_to_as_chunks` 会被 `-D warnings` 提升为错误。CI 只有 macOS 那条 job
    // 跑 clippy，所以是那里先红；本地工具链比 CI 旧（1.96 对 1.100），复现不出来。
    // 长度上面已校验是 8 的倍数，余数段必为空，取 `.0` 不会丢字节。
    for chunk in out.as_chunks_mut::<8>().0 {
        let block: &mut Block<des::Des> = chunk.into();
        cipher.decrypt_block(block);
    }
    Some(out)
}

/// 去 PKCS#5 填充：末字节是填充长度，必须 1..=8 且末尾几个字节都等于它。
fn strip_pkcs5(data: &[u8]) -> Option<&[u8]> {
    let pad = *data.last()? as usize;
    if pad == 0 || pad > 8 || pad > data.len() {
        return None;
    }
    if data[data.len() - pad..].iter().any(|&b| b as usize != pad) {
        return None;
    }
    Some(&data[..data.len() - pad])
}

/// 判断解出来的字节「像不像一个密码」。
///
/// 没有自校验的路径（Xshell 5.0 以下、FinalShell 老格式）只能靠这条兜底：必须是合法
/// UTF-8、非空、不含控制字符。用错 key 时输出是均匀随机字节，同时满足这三条的概率
/// 可以忽略。
fn plausible_password(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    if text.is_empty() || text.chars().any(|c| c.is_control() && c != '\t') {
        return None;
    }
    Some(text.to_string())
}

/// `Version` 形如 `7.0`、`7.0.0123`、`5.1`。取前两段做比较，缺 minor 视为 0。
fn parse_version(raw: &str) -> Option<(u32, u32)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split('.');
    let major: u32 = parts.next()?.trim().parse().ok()?;
    let minor: u32 = parts
        .next()
        .and_then(|part| part.trim().parse().ok())
        .unwrap_or(0);
    Some((major, minor))
}

/// base64 解码。会话文件里可能折行，先去空白再解。
fn decode_base64(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(bytes) = BASE64.decode(trimmed) {
        return Some(bytes);
    }
    let compact: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    BASE64.decode(compact).ok()
}

fn rc4_apply(key: &[u8], data: &mut [u8]) {
    // Rc4 只接受 1..=256 字节的 key；调用方给的候选都是 16/32 字节
    if let Ok(mut rc4) = rc4::Rc4::new_from_slice(key) {
        rc4.apply_keystream(data);
    }
}

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

fn md5(data: &[u8]) -> [u8; 16] {
    let mut hasher = md5::Md5::new();
    hasher.update(data);
    hasher.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: &str = "S-1-5-21-1111-2222-3333-1001";
    const LOGIN: &str = "alice";

    #[test]
    fn securecrt_dispatch_uses_the_explicit_format_without_windows_identity() {
        let stored = "02:9c4a5f8e74cd052183e95b58b4562cacacdc2166509d762d10aa42cf981ca37274148c843ed126ce9ececc7f9c236db21e641a660ae0c8ae2f0a4d85c85a13c9";
        assert_eq!(
            decrypt_secret("securecrt", stored, Some("v2"), None, None).as_deref(),
            Some("fixture-password")
        );
        assert!(decrypt_secret("securecrt", stored, None, None, None).is_none());
        assert!(decrypt_secret("securecrt", stored, Some("v2"), None, Some("wrong")).is_none());
        assert!(decrypt_secret("unknown", stored, Some("v2"), None, None).is_none());
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// 按 Xshell 5.1+ 的存储格式造一条密文：`Base64(RC4(明文) || SHA256(明文))`。
    ///
    /// 注意这只是「按我们理解的格式」构造，能验证链路自洽，**不能证明**我们的理解
    /// 与真实 Xshell 一致——那要靠真实样本回归（见方案文档 §9.5）。
    fn xshell_encode(plain: &str, key: &[u8]) -> String {
        let mut body = plain.as_bytes().to_vec();
        rc4_apply(key, &mut body);
        body.extend_from_slice(&sha256(plain.as_bytes()));
        BASE64.encode(body)
    }

    /// 5.0 及以下的格式：没有校验和。
    fn xshell_encode_legacy(plain: &str, key: &[u8]) -> String {
        let mut body = plain.as_bytes().to_vec();
        rc4_apply(key, &mut body);
        BASE64.encode(body)
    }

    /// 锁住硬编码口令的 MD5。
    ///
    /// 这条填的是真实盲区：其余测试都用同名常量造密文再解，常量被手滑改错、或忘了做
    /// MD5 就直接喂给 RC4，往返依然「成功」，测试全绿而线上所有 Xshell 5.0 用户都解不开
    /// （第一版就是这么错的）。期望值由 coreutils `md5sum` 独立算出，不经过本模块。
    #[test]
    fn legacy_passphrase_is_md5_hashed() {
        assert_eq!(
            hex(&md5(XSHELL_LEGACY_PASSPHRASE)),
            "ba2d9b7e9cca73d152b26772662df55e"
        );
        assert_eq!(hex(FINALSHELL_LEGACY_KEY), "536d617274245321");
    }

    #[test]
    fn xshell_5_0_roundtrip_has_no_checksum() {
        // 5.0 的密文里没有校验和，长度也对不上「cipher + 32」
        let key = md5(XSHELL_LEGACY_PASSPHRASE).to_vec();
        let encoded = xshell_encode_legacy("legacy-pass", &key);
        assert_eq!(
            xshell_password(&encoded, "5.0", SID, LOGIN).as_deref(),
            Some("legacy-pass")
        );
        // 旧版 key 与用户身份无关：换 SID、换登录名都能解开
        assert_eq!(
            xshell_password(&encoded, "4.0", "S-1-5-21-9-9-9-500", "bob").as_deref(),
            Some("legacy-pass")
        );
    }

    #[test]
    fn xshell_5_x_tolerates_both_documented_keys() {
        // 5.2 有「SID」与「用户名 + SID」两种记载，两种都必须能解
        for key in [
            sha256(SID.as_bytes()).to_vec(),
            sha256(format!("{LOGIN}{SID}").as_bytes()).to_vec(),
        ] {
            let encoded = xshell_encode("p@ss-5.x", &key);
            assert_eq!(
                xshell_password(&encoded, "5.2", SID, LOGIN).as_deref(),
                Some("p@ss-5.x")
            );
        }
    }

    #[test]
    fn xshell_71_roundtrip_uses_reversed_sid() {
        let reversed: String = SID.chars().rev().collect();
        let key = sha256(format!("{reversed}{LOGIN}").as_bytes()).to_vec();
        let encoded = xshell_encode("p@ss-7.1", &key);
        assert_eq!(
            xshell_password(&encoded, "7.1", SID, LOGIN).as_deref(),
            Some("p@ss-7.1")
        );
        // 用 6.x 的口径造密文，7.1 也必须能解开（候选表里都列了）
        let six = sha256(format!("{LOGIN}{SID}").as_bytes()).to_vec();
        let encoded = xshell_encode("p@ss-6", &six);
        assert_eq!(
            xshell_password(&encoded, "7.1", SID, LOGIN).as_deref(),
            Some("p@ss-6")
        );
    }

    #[test]
    fn xshell_candidate_keys_never_collide() {
        let legacy = xshell_keys(5, 0, SID, LOGIN);
        let v52 = xshell_keys(5, 2, SID, LOGIN);
        let v6 = xshell_keys(6, 0, SID, LOGIN);
        let v71 = xshell_keys(7, 1, SID, LOGIN);

        assert_eq!(legacy, vec![md5(XSHELL_LEGACY_PASSPHRASE).to_vec()]);
        assert!(v52.contains(&sha256(SID.as_bytes()).to_vec()));
        assert!(v52.contains(&sha256(format!("{LOGIN}{SID}").as_bytes()).to_vec()));
        assert!(v6.contains(&sha256(format!("{LOGIN}{SID}").as_bytes()).to_vec()));

        let reversed: String = SID.chars().rev().collect();
        assert!(v71.contains(&sha256(format!("{reversed}{LOGIN}").as_bytes()).to_vec()));

        // 候选之间确实互不相同——否则「多试几个」就没有意义
        for keys in [&v52, &v6, &v71] {
            for (i, a) in keys.iter().enumerate() {
                for b in keys.iter().skip(i + 1) {
                    assert_ne!(a, b);
                }
            }
        }
        // 同一组里不许出现重复（登录名为空时会与「仅 SID」重合）
        let deduped = xshell_keys(6, 0, SID, "");
        assert_eq!(deduped.len(), 1);
    }

    #[test]
    fn xshell_rejects_tampered_checksum() {
        let key = sha256(format!("{LOGIN}{SID}").as_bytes()).to_vec();
        let good = xshell_encode("secret", &key);
        let mut blob = BASE64.decode(&good).unwrap();
        let last = blob.len() - 1;
        blob[last] ^= 0xFF;
        assert_eq!(
            xshell_password(&BASE64.encode(&blob), "6.0", SID, LOGIN),
            None
        );
    }

    #[test]
    fn xshell_rejects_unknown_version_and_broken_base64() {
        let key = sha256(format!("{LOGIN}{SID}").as_bytes()).to_vec();
        let encoded = xshell_encode("secret", &key);
        // 版本为空：宁可不解，也不回退到某个默认分支
        assert_eq!(xshell_password(&encoded, "", SID, LOGIN), None);
        assert_eq!(xshell_password(&encoded, "abc", SID, LOGIN), None);
        assert_eq!(xshell_password("!!!not-base64!!!", "6.0", SID, LOGIN), None);
        // 短于 32 字节校验位，且版本 >= 5.1 不许走无校验的启发式
        assert_eq!(xshell_password("AAAA", "6.0", SID, LOGIN), None);
    }

    #[test]
    fn xshell_legacy_garbage_is_not_reported_as_password() {
        // 5.0 没有校验和，只能靠「像不像密码」；随机字节必须被挡住
        let garbage = BASE64.encode([0xFFu8; 16]);
        assert_eq!(xshell_password(&garbage, "5.0", SID, LOGIN), None);
        let control = BASE64.encode([0x01u8; 8]);
        assert_eq!(xshell_password(&control, "5.0", SID, LOGIN), None);
    }

    /// 造 FinalShell 的密文（测试专用）：PKCS#5 填充 + DES-ECB 加密。
    fn finalshell_encode(plain: &str, key: &[u8], head: Option<[u8; 8]>) -> String {
        use des::cipher::BlockCipherEncrypt;
        let cipher = des::Des::new_from_slice(key).unwrap();

        let mut buf = plain.as_bytes().to_vec();
        let pad = 8 - buf.len() % 8;
        buf.extend_from_slice(&vec![pad as u8; pad]);
        for chunk in buf.as_chunks_mut::<8>().0 {
            let block: &mut Block<des::Des> = chunk.into();
            cipher.encrypt_block(block);
        }
        match head {
            Some(head) => {
                let mut prefixed = head.to_vec();
                prefixed.extend_from_slice(&buf);
                BASE64.encode(prefixed)
            }
            None => BASE64.encode(buf),
        }
    }

    /// 真实样本回归：两条密文都来自 FinalShell 自己导出的 `*_connect_config.json`
    /// （公开技术博客里的实例，见方案文档 §9.5）。
    ///
    /// 它比自造密文的往返有意义得多——head、字节序、有符号 byte、`nextLong` 的借位，
    /// 任何一处抄错，这里都解不出可读的明文。第一版实现（`new Random(seed).nextBytes(8)`）
    /// 就是被这条挡下来的：往返测试全绿，真实样本一条也解不开。
    #[test]
    fn finalshell_decrypts_real_exports() {
        for (cipher, plain) in [
            ("PgpoZmsfN3j3rMA10bxQU4ehh9/EqGJB", "Gc3331355712"),
            ("YgxhbkVaLiQRT3dqxADSog==", "lhl123"),
        ] {
            assert_eq!(
                finalshell_password(cipher).as_deref(),
                Some(plain),
                "cipher={cipher}"
            );
        }
    }

    #[test]
    fn finalshell_new_format_roundtrip() {
        // 覆盖 head[0] 为负（循环 0 次）、head[5] 为负（种子按 -1 算）等边界
        for head in [
            [0u8, 1, 2, 3, 4, 5, 6, 7],
            [0xFF, 0x80, 0x7F, 0x00, 0xAA, 0x55, 0x01, 0xFE],
            [0x7F, 0x0F, 0xF0, 0x11, 0x22, 0x33, 0x44, 0x99],
        ] {
            let key = finalshell_key(&head).expect("head 能派生出 key");
            let encoded = finalshell_encode("new-pass", &key, Some(head));
            assert_eq!(
                finalshell_password(&encoded).as_deref(),
                Some("new-pass"),
                "head={head:?}"
            );
        }
    }

    #[test]
    fn finalshell_legacy_key_roundtrip() {
        let encoded = finalshell_encode("old-pass", FINALSHELL_LEGACY_KEY, None);
        assert_eq!(finalshell_password(&encoded).as_deref(), Some("old-pass"));
    }

    #[test]
    fn finalshell_rejects_garbage() {
        assert_eq!(finalshell_password(""), None);
        assert_eq!(finalshell_password("not base64 @@@"), None);
        // 长度不是 8 的倍数
        assert_eq!(finalshell_password(&BASE64.encode([1u8; 7])), None);
    }

    #[test]
    fn finalshell_key_is_deterministic_and_head_sensitive() {
        let base = [1u8, 2, 3, 4, 5, 6, 7, 8];
        let key = finalshell_key(&base).unwrap();
        assert_eq!(key, finalshell_key(&base).unwrap());

        // 参与派生的是 head[0..=5] 与 head[7]；head[6] 在客户端的算法里根本没用上，
        // 改它必须**不**影响 key（这条同时钉住了这个反直觉的事实）
        for index in [0, 1, 2, 3, 4, 5, 7] {
            let mut other = base;
            other[index] ^= 0x5A;
            assert_ne!(key, finalshell_key(&other).unwrap(), "index={index}");
        }
        let mut ignored = base;
        ignored[6] ^= 0xFF;
        assert_eq!(key, finalshell_key(&ignored).unwrap());
    }

    #[test]
    fn pkcs5_strips_only_valid_padding() {
        assert_eq!(strip_pkcs5(&[1, 2, 3, 3, 3]), Some(&[1u8, 2][..]));
        assert_eq!(strip_pkcs5(&[1, 2, 3, 4, 4]), None); // 末尾 2 字节不等
        assert_eq!(strip_pkcs5(&[1, 2, 3, 4, 0]), None); // 填充长度 0
        assert_eq!(strip_pkcs5(&[1, 9]), None); // 填充长度超过总长
        assert_eq!(strip_pkcs5(&[]), None);
    }

    /// 用公开的 Java 行为钉住 `java.util.Random` 的复刻。
    ///
    /// `Random(0)` / `Random(42)` 的首个 `nextLong` 是流传很广的两条值（Java LCG 的
    /// 示例里到处可见），另外用一份独立的 BigInt 实现交叉核对过。它一次盖住三件事：
    /// LCG 的两个常数、`next(32)` 的**有符号**语义、`nextLong` 的**借位**（用 `|` 拼
    /// 会差 2^32，这里立刻红）。`nextInt(127)` 走「取模 + 拒绝采样」，不是简单取模。
    #[test]
    fn java_random_matches_reference_vectors() {
        let mut zero = JavaRandom::new(0);
        assert_eq!(zero.next_long(), -4_962_768_465_676_381_896);

        let mut forty_two = JavaRandom::new(42);
        assert_eq!(forty_two.next_long(), -5_025_562_857_975_149_833);

        let mut zero_again = JavaRandom::new(0);
        assert_eq!(zero_again.next_int(127), 24);
    }

    #[test]
    fn version_parsing_handles_short_and_noisy_input() {
        assert_eq!(parse_version("7.0"), Some((7, 0)));
        assert_eq!(parse_version(" 5.1 "), Some((5, 1)));
        assert_eq!(parse_version("6.0.0123"), Some((6, 0)));
        assert_eq!(parse_version("7"), Some((7, 0)));
        assert_eq!(parse_version(""), None);
        assert_eq!(parse_version("v7"), None);
    }

    #[test]
    fn base64_decoding_tolerates_line_breaks() {
        let encoded = BASE64.encode(b"hello world");
        let wrapped = format!("{}\n{}", &encoded[..4], &encoded[4..]);
        assert_eq!(decode_base64(&wrapped), Some(b"hello world".to_vec()));
        assert_eq!(decode_base64("   "), None);
    }
}
