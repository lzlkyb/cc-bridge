//! 安装包身份、已验证缓存与元数据；HTTP 传输和镜像调度分别见 update_transfer/update_race。
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri_plugin_updater::{Error as UpdaterError, Update};

const PACKAGE_FILE: &str = "update-package.bin";
pub(super) const MAX_PACKAGE_BYTES: u64 = 128 * 1024 * 1024;
pub(super) const ID_BYTES: u64 = 32;

#[derive(Debug)]
pub(super) enum PackageDownloadError {
    TooLarge,
    Updater(UpdaterError),
    InvalidRange,
}
impl From<reqwest::Error> for PackageDownloadError {
    fn from(error: reqwest::Error) -> Self {
        Self::Updater(UpdaterError::Reqwest(error.without_url()))
    }
}
impl From<std::io::Error> for PackageDownloadError {
    fn from(error: std::io::Error) -> Self {
        Self::Updater(UpdaterError::Io(error))
    }
}
impl std::fmt::Display for PackageDownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooLarge => write!(f, "更新包超过 {} MB", MAX_PACKAGE_BYTES / 1024 / 1024),
            Self::Updater(error) => error.fmt(f),
            Self::InvalidRange => write!(f, "更新源返回的续传范围不完整"),
        }
    }
}

pub(crate) fn package_path(data_dir: &Path) -> PathBuf {
    data_dir.join(PACKAGE_FILE)
}

pub(super) fn save_metadata(path: &Path, update: &Update) -> std::io::Result<()> {
    let tmp = path.with_extension("manifest.tmp");
    std::fs::write(&tmp, serde_json::to_vec(&update.raw_json)?)?;
    std::fs::rename(&tmp, path.with_extension("manifest.json"))
}
pub(super) fn read_metadata(path: &Path) -> Option<serde_json::Value> {
    let file = std::fs::File::open(path.with_extension("manifest.json")).ok()?;
    serde_json::from_reader(file.take(1024 * 1024)).ok()
}

/// 元数据必须对应当前缓存字节，失败写入留下的旧 sidecar 不得误删新包。
pub(crate) fn obsolete_package(path: &Path, current: &semver::Version) -> bool {
    let Some(raw) = read_metadata(path) else {
        return false;
    };
    let Some(version) = raw.get("version").and_then(serde_json::Value::as_str) else {
        return false;
    };
    let Ok(release) = semver::Version::parse(version.trim_start_matches('v')) else {
        return false;
    };
    if release.cmp_precedence(current).is_gt() {
        return false;
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; ID_BYTES as usize];
    if file.read_exact(&mut header).is_err() {
        return false;
    }
    let matches = |value: &serde_json::Value| {
        value
            .get("signature")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|signature| {
                header == package_id(version.trim_start_matches('v'), signature)
            })
    };
    matches(&raw)
        || raw
            .get("platforms")
            .and_then(serde_json::Value::as_object)
            .is_some_and(|platforms| platforms.values().any(matches))
}

pub(super) struct PreparedUpdate {
    pub update: Update,
    pub size: usize,
    // 缓存不可写时保留本轮内存包，安装不需要再下载。
    pub memory: Option<Arc<[u8]>>,
    pub path: PathBuf,
}
pub(super) fn package_id(version: &str, signature: &str) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(version.as_bytes());
    hash.update([0]);
    hash.update(signature.as_bytes());
    hash.finalize().into()
}
pub(super) fn cached_package(
    path: &Path,
    version: &str,
    signature: &str,
    verify: impl FnOnce(&[u8]) -> bool,
) -> Option<Vec<u8>> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut id = [0; 32];
    file.read_exact(&mut id).ok()?;
    if id != package_id(version, signature) {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_PACKAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_PACKAGE_BYTES {
        return None;
    }
    verify(&bytes).then_some(bytes)
}
pub(crate) fn persist_package(
    path: &Path,
    version: &str,
    signature: &str,
    bytes: &[u8],
) -> std::io::Result<()> {
    if bytes.len() as u64 > MAX_PACKAGE_BYTES {
        return Err(std::io::Error::other("更新包超出缓存上限"));
    }
    let temp = path.with_extension("tmp");
    let result = (|| {
        let mut file = std::fs::File::create(&temp)?;
        file.write_all(&package_id(version, signature))?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn package_identity_includes_version_and_signature() {
        assert_ne!(package_id("3.4.1", "a"), package_id("3.4.2", "a"));
        assert_ne!(package_id("3.4.1", "a"), package_id("3.4.1", "b"));
    }
    #[test]
    fn reloads_cache_only_after_verifying_payload() {
        let signature = "test-signature";
        let verify = |bytes: &[u8]| bytes == b"test";
        let root = crate::mcp::tools::testutil::unique_subdir("update-cache");
        let path = package_path(&root);
        persist_package(&path, "3.4.1", signature, b"test").unwrap();
        assert_eq!(
            cached_package(&path, "3.4.1", signature, verify).as_deref(),
            Some(b"test".as_slice())
        );
        assert!(cached_package(&path, "3.4.2", signature, |_| panic!(
            "旧版本不得进入安装校验"
        ))
        .is_none());
        persist_package(&path, "3.4.1", signature, b"Test").unwrap();
        assert!(cached_package(&path, "3.4.1", signature, verify).is_none());
        let _ = std::fs::remove_file(path);
    }
}
