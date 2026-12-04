//! Read-only SecureCRT password formats: legacy `Password`, `Password V2` 02/03.
//!
//! Format facts: HyperSine/how-does-SecureCRT-encrypt-password (documentation and
//! public known-answer examples, accessed 2026-12-04). This is an original Rust
//! implementation using RustCrypto primitives; no third-party application code
//! is included. Unknown versions fail closed. The 03 derivation follows OpenBSD
//! bcrypt_pbkdf, including the empty-passphrase case used by SecureCRT.
use aes::cipher::{Block, BlockCipherDecrypt, KeyInit};
use blowfish::Blowfish;
use sha2::{Digest, Sha256, Sha512};
use subtle::ConstantTimeEq;

const LEGACY_OUTER_KEY: [u8; 16] = [
    0x24, 0xa6, 0x3d, 0xde, 0x5b, 0xd3, 0xb3, 0x82, 0x9c, 0x7e, 0x06, 0xf4, 0x08, 0x16, 0xaa, 0x07,
];
const LEGACY_INNER_KEY: [u8; 16] = [
    0x5f, 0xb0, 0x45, 0xa2, 0x94, 0x17, 0xd9, 0x16, 0xc6, 0xc6, 0xa2, 0xff, 0x06, 0x41, 0x82, 0xb7,
];

pub(super) fn password(stored: &str, version: &str, passphrase: &str) -> Option<String> {
    if stored.len() > 8192 || passphrase.len() > 8192 {
        return None;
    }
    match version {
        "v1" => legacy(stored.trim()),
        "v2" => modern(stored.trim(), passphrase),
        _ => None,
    }
}

fn hex_bytes(text: &str) -> Option<Vec<u8>> {
    if text.is_empty() || !text.len().is_multiple_of(2) {
        return None;
    }
    text.as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            let high = char::from(pair[0]).to_digit(16)? as u8;
            let low = char::from(pair[1]).to_digit(16)? as u8;
            Some((high << 4) | low)
        })
        .collect()
}

/// CBC without a padding convention: SecureCRT wraps its own checked framing.
fn cbc<C: BlockCipherDecrypt>(cipher: &C, bytes: &[u8], iv: &[u8]) -> Option<Vec<u8>> {
    let size = C::block_size();
    if iv.len() != size || bytes.is_empty() || !bytes.len().is_multiple_of(size) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut previous = iv.to_vec();
    for encrypted in bytes.chunks_exact(size) {
        let mut block = Block::<C>::default();
        block.copy_from_slice(encrypted);
        cipher.decrypt_block(&mut block);
        out.extend(block.iter().zip(&previous).map(|(byte, old)| byte ^ old));
        previous.copy_from_slice(encrypted);
    }
    Some(out)
}

fn legacy(stored: &str) -> Option<String> {
    let bytes = hex_bytes(stored.strip_prefix('u').unwrap_or(stored))?;
    let outer: Blowfish = Blowfish::new_from_slice(&LEGACY_OUTER_KEY).ok()?;
    let frame = cbc(&outer, &bytes, &[0; 8])?;
    // Four random bytes surround an inner Blowfish-CBC frame.
    let inner = frame.get(4..frame.len().checked_sub(4)?)?;
    let cipher: Blowfish = Blowfish::new_from_slice(&LEGACY_INNER_KEY).ok()?;
    let clear = cbc(&cipher, inner, &[0; 8])?;
    let words: Vec<_> = clear
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    let end = words.iter().position(|word| *word == 0)?;
    let used = (end + 1) * 2;
    // Legacy padding is random, but its exact length is part of the format.
    if clear.len() - used != 8 - used % 8 {
        return None;
    }
    let text = String::from_utf16(&words[..end]).ok()?;
    (!text.is_empty() && !text.chars().any(|ch| ch.is_control() && ch != '\t')).then_some(text)
}

fn modern(stored: &str, passphrase: &str) -> Option<String> {
    let (prefix, encoded) = stored.split_once(':')?;
    let bytes = hex_bytes(encoded)?;
    let clear = match prefix {
        "02" => {
            let cipher =
                aes::Aes256::new_from_slice(&Sha256::digest(passphrase.as_bytes())).ok()?;
            cbc(&cipher, &bytes, &[0; 16])?
        }
        "03" => {
            let (salt, encrypted) = bytes.split_at_checked(16)?;
            // Validate the frame before the deliberately costly KDF.
            if encrypted.len() < 48 || !encrypted.len().is_multiple_of(16) {
                return None;
            }
            let key_iv = key_03(passphrase.as_bytes(), salt);
            let cipher = aes::Aes256::new_from_slice(&key_iv[..32]).ok()?;
            cbc(&cipher, encrypted, &key_iv[32..])?
        }
        _ => return None,
    };
    checked_modern_frame(&clear)
}

fn checked_modern_frame(clear: &[u8]) -> Option<String> {
    let count = u32::from_le_bytes(clear.get(..4)?.try_into().ok()?) as usize;
    let end = 4usize.checked_add(count)?;
    let hash_end = end.checked_add(32)?;
    let value = clear.get(4..end)?;
    let checksum = clear.get(end..hash_end)?;
    let mut padding = 16 - hash_end % 16;
    if padding < 8 {
        padding += 16;
    }
    if clear.len().checked_sub(hash_end)? != padding
        || !bool::from(Sha256::digest(value).as_slice().ct_eq(checksum))
    {
        return None;
    }
    let value = std::str::from_utf8(value).ok()?;
    (!value.is_empty()).then(|| value.to_owned())
}

/// Fixed SecureCRT 03 parameters: bcrypt_pbkdf, 16 rounds, 48 key/IV bytes.
/// The usual OpenSSH API rejects an empty passphrase; SecureCRT permits it, so
/// apply the standard PBKDF construction directly to the public block primitive.
fn key_03(passphrase: &[u8], salt: &[u8]) -> [u8; 48] {
    let pass_hash: [u8; 64] = Sha512::digest(passphrase).into();
    let mut columns = [[0; 32]; 2];
    for (column, accumulated) in columns.iter_mut().enumerate() {
        let mut first_salt = salt.to_vec();
        first_salt.extend_from_slice(&(column as u32 + 1).to_be_bytes());
        let mut current = bcrypt_hash(&pass_hash, &Sha512::digest(&first_salt).into());
        *accumulated = current;
        for _ in 1..16 {
            current = bcrypt_hash(&pass_hash, &Sha512::digest(current).into());
            for (sum, value) in accumulated.iter_mut().zip(current) {
                *sum ^= value;
            }
        }
    }
    let mut output = [0; 48];
    for (index, value) in output.iter_mut().enumerate() {
        *value = columns[index % 2][index / 2];
    }
    output
}

fn bcrypt_hash(pass_hash: &[u8; 64], salt_hash: &[u8; 64]) -> [u8; 32] {
    let mut cipher = Blowfish::bc_init_state();
    cipher.salted_expand_key(salt_hash, pass_hash);
    for _ in 0..64 {
        cipher.bc_expand_key(salt_hash);
        cipher.bc_expand_key(pass_hash);
    }
    let seed = b"OxychromaticBlowfishSwatDynamite";
    let mut state = [0; 8];
    for (word, bytes) in state.iter_mut().zip(seed.as_chunks::<4>().0) {
        *word = u32::from_be_bytes(*bytes);
    }
    for _ in 0..64 {
        for pair in state.as_chunks_mut::<2>().0 {
            *pair = cipher.bc_encrypt(*pair);
        }
    }
    let mut result = [0; 32];
    for (bytes, word) in result.as_chunks_mut::<4>().0.iter_mut().zip(state) {
        *bytes = word.to_le_bytes();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    // Public examples, not generated by the implementation under test.
    const LEGACY: &str = "uc71bd1c86f3b804e42432f53247c50d9287f410c7e59166969acab69daa6eaadbe15c0c54c0e076e945a6d82f9e13df2";
    const MODERN_03: &str = "03:7f59810d05b03f8e49b96e091dad49cb474c2e8435a5dbe53fc5d1e7aa228a8df8938cb01a7dd0c72cc361595ef5c2b675d8b2a64663776b95b065fec9b0fc36f168ffe3ae6fdedc3e1897389609536f";
    // Independently frozen with PyCryptodome AES and bcrypt primitives. The
    // encryption path is not part of this production module or its tests.
    const MODERN_02: &str = "02:9c4a5f8e74cd052183e95b58b4562cacacdc2166509d762d10aa42cf981ca37274148c843ed126ce9ececc7f9c236db21e641a660ae0c8ae2f0a4d85c85a13c9";
    const PHRASE_02: &str = "02:a223a13b5da43c818f042b7ab937e20f77fef2810d9a7f98b40d04d73dffa05526210f178b3989ff750a4a4a1163a520c36c6f863955e136f53f739ffcedae2c";
    const PHRASE_03: &str = "03:000102030405060708090a0b0c0d0e0fe61c23bbdcb306b1c78d9c6da849304a653c1066b5898ae3f5f862496c097b9e7cf4a6f29304ad608fb3f7b3d24ce916aeb6e7d62beb27d683d10c8beac96e93";

    #[test]
    fn public_legacy_known_answer() {
        assert_eq!(
            password(LEGACY, "v1", "").as_deref(),
            Some("DoubleLabyrinth")
        );
        assert_eq!(
            password(&LEGACY[1..], "v1", "").as_deref(),
            Some("DoubleLabyrinth")
        );
    }

    #[test]
    fn public_03_known_answer_handles_empty_configuration_passphrase() {
        assert_eq!(password(MODERN_03, "v2", "").as_deref(), Some("Hypersine"));
        assert!(password(MODERN_03, "v2", "wrong").is_none());
    }

    #[test]
    fn independent_02_vectors_validate_utf8_and_configuration_passphrase() {
        assert_eq!(
            password(MODERN_02, "v2", "").as_deref(),
            Some("fixture-password")
        );
        assert_eq!(
            password(PHRASE_02, "v2", "配置 口令").as_deref(),
            Some("测试 P@ss🔑")
        );
        assert!(password(PHRASE_02, "v2", "").is_none());
        assert!(password(PHRASE_02, "v2", "wrong").is_none());
    }

    #[test]
    fn independent_03_vector_validates_configured_passphrase_and_kdf() {
        assert_eq!(
            password(PHRASE_03, "v2", "配置 口令").as_deref(),
            Some("验证-03-password")
        );
        assert!(password(PHRASE_03, "v2", "").is_none());
        assert_eq!(key_03(b"", &(0..16).collect::<Vec<_>>()).to_vec(), hex_bytes("c0111d0030a3bb323af50f9f94aa95a674f70be5824b6270c46e1effad76e70433ec04d0db1593be150089c3d5c31fd7").unwrap());
    }

    #[test]
    fn altered_checksum_is_not_a_successful_password_import() {
        let cipher = aes::Aes256::new_from_slice(&Sha256::digest(b"")).unwrap();
        let mut clear = cbc(&cipher, &hex_bytes(&MODERN_02[3..]).unwrap(), &[0; 16]).unwrap();
        assert_eq!(
            checked_modern_frame(&clear).as_deref(),
            Some("fixture-password")
        );
        clear[20] ^= 1; // First digest byte; text and padding remain valid.
        assert!(checked_modern_frame(&clear).is_none());
    }

    #[test]
    fn rejects_unknown_or_malformed_frames_without_guessing() {
        for bad in [
            "",
            "00",
            "u00",
            "u0011",
            "02:",
            "02:abc",
            "03:00",
            "04:0011",
            "02:zz",
            "02:00000000000000000000000000000000",
        ] {
            assert!(password(bad, "v2", "").is_none());
            assert!(password(bad, "v1", "").is_none());
        }
        assert!(password(MODERN_03, "unknown", "").is_none());
        assert!(password(&"0".repeat(8194), "v1", "").is_none());
        assert!(password(MODERN_03, "v2", &"a".repeat(8193)).is_none());
        assert!(checked_modern_frame(&u32::MAX.to_le_bytes()).is_none());
    }
}
