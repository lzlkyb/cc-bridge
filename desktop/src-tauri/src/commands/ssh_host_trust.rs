//! Resolve the same host identity and known-hosts files as the OpenSSH terminal.
use std::path::{Path, PathBuf};
use std::time::Duration;

use russh::keys::{
    ssh_key::known_hosts::{Entry, Marker},
    Algorithm, PublicKey, PublicKeyOrCertificate,
};
use tokio::process::Command;

use super::super::ssh_cmds::{find_ssh, ssh_base_args, SshLink};

pub(super) const ERROR_PREFIX: &str = "SSH 主机校验";
const LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);

fn failed(message: &str) -> String {
    format!("{ERROR_PREFIX}失败：{message}")
}

pub(super) struct HostTrust {
    pub(super) host: String,
    pub(super) port: u16,
    alias: Option<String>,
    check_ip: bool,
    keygen: PathBuf,
    files: Vec<PathBuf>,
    algorithms: Vec<String>,
}

fn host_token(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

async fn local_output(command: &mut Command) -> Result<std::process::Output, String> {
    command.kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    tokio::time::timeout(LOOKUP_TIMEOUT, command.output())
        .await
        .map_err(|_| failed("读取本机 OpenSSH 信任配置超时"))?
        .map_err(|_| failed("无法读取本机 OpenSSH 信任配置"))
}

fn trust_file(
    token: &str,
    home: Option<&Path>,
    program_data: Option<&Path>,
) -> Result<PathBuf, String> {
    if token.contains(['%', '$', '"']) {
        return Err(failed("此 SSH 信任文件路径需由系统 OpenSSH 处理"));
    }
    if let Some(relative) = token
        .strip_prefix("~/")
        .or_else(|| token.strip_prefix("~\\"))
    {
        return home
            .map(|home| home.join(relative))
            .ok_or_else(|| failed("找不到本机用户目录"));
    }
    if let Some(relative) = token
        .strip_prefix("__PROGRAMDATA__")
        .and_then(|p| p.strip_prefix(['/', '\\']))
    {
        return program_data
            .map(|dir| dir.join(relative))
            .ok_or_else(|| failed("找不到系统 SSH 配置目录"));
    }
    let path = PathBuf::from(token);
    if !path.is_absolute() {
        return Err(failed("此 SSH 信任文件路径需由系统 OpenSSH 处理"));
    }
    Ok(path)
}

impl HostTrust {
    pub(super) async fn resolve(link: &SshLink) -> Result<Self, String> {
        let ssh = find_ssh().ok_or_else(|| failed("请安装系统 OpenSSH 后再使用文件面板"))?;
        let keygen = ssh.with_file_name(if cfg!(windows) {
            "ssh-keygen.exe"
        } else {
            "ssh-keygen"
        });
        let output = local_output(
            Command::new(ssh)
                .arg("-G")
                .args(ssh_base_args(link, "-p"))
                .arg("--")
                .arg(format!("{}@{}", link.conn.username, link.conn.host)),
        )
        .await?;
        if !output.status.success() {
            return Err(failed(
                "无法解析此连接的 OpenSSH 配置，请先打开该主机的终端",
            ));
        }
        let settings = String::from_utf8_lossy(&output.stdout);
        let field = |name: &str| {
            settings
                .lines()
                .filter_map(|line| line.split_once(' '))
                .find_map(|(key, value)| (key == name).then_some(value.trim()))
        };
        let configured = |name| field(name).filter(|v| !v.eq_ignore_ascii_case("none"));
        if [
            "proxycommand",
            "proxyjump",
            "knownhostscommand",
            "revokedhostkeys",
        ]
        .into_iter()
        .any(|name| configured(name).is_some())
        {
            return Err(failed("此代理或动态主机密钥配置需由系统 OpenSSH 处理"));
        }
        let host = field("hostname")
            .ok_or_else(|| failed("找不到主机名"))?
            .to_lowercase();
        let port = field("port")
            .and_then(|v| v.parse().ok())
            .ok_or_else(|| failed("找不到端口"))?;
        let home = std::env::home_dir();
        let program_data = std::env::var_os("ProgramData").map(PathBuf::from);
        let mut files = Vec::new();
        for name in ["userknownhostsfile", "globalknownhostsfile"] {
            if let Some(value) = configured(name) {
                for token in value.split_whitespace() {
                    if token == "/dev/null" || token.eq_ignore_ascii_case("nul") {
                        continue;
                    }
                    let path = trust_file(token, home.as_deref(), program_data.as_deref())?;
                    if !files.contains(&path) {
                        files.push(path);
                    }
                }
            }
        }
        Ok(Self {
            host,
            port,
            alias: configured("hostkeyalias").map(str::to_owned),
            check_ip: field("checkhostip") == Some("yes"),
            keygen,
            files,
            algorithms: field("hostkeyalgorithms")
                .unwrap_or_default()
                .split(',')
                .map(str::to_owned)
                .collect(),
        })
    }

    pub(super) fn trusted_algorithms(
        &self,
        preferred: &[Algorithm],
        keys: &TrustedKeys,
    ) -> Vec<Algorithm> {
        preferred
            .iter()
            .filter(|algorithm| {
                self.algorithms
                    .iter()
                    .any(|allowed| allowed == algorithm.as_str())
                    && keys.host.iter().any(|entry| {
                        entry.marker().is_none() && {
                            let pinned = entry.public_key().algorithm();
                            pinned == **algorithm
                                || (pinned.is_rsa() && matches!(algorithm, Algorithm::Rsa { .. }))
                        }
                    })
            })
            .cloned()
            .collect()
    }

    async fn entries(&self, token: &str) -> Result<Vec<Entry>, String> {
        let mut entries = Vec::new();
        for file in &self.files {
            match tokio::fs::metadata(file).await {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Ok(m) if m.is_file() => {}
                _ => return Err(failed("主机指纹文件不可读")),
            }
            let output = local_output(
                Command::new(&self.keygen)
                    .arg("-F")
                    .arg(token)
                    .arg("-f")
                    .arg(file),
            )
            .await?;
            if output.status.code() == Some(1)
                && output.stdout.is_empty()
                && output.stderr.is_empty()
            {
                continue;
            }
            if !output.status.success() {
                return Err(failed("主机指纹文件无法由 OpenSSH 正常读取"));
            }
            let text =
                std::str::from_utf8(&output.stdout).map_err(|_| failed("主机指纹文件格式无效"))?;
            for line in text
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty() && !line.starts_with('#'))
            {
                entries.push(line.parse().map_err(|_| failed("主机指纹记录格式无效"))?);
            }
        }
        Ok(entries)
    }

    pub(super) async fn for_peer(&self, peer: std::net::IpAddr) -> Result<TrustedKeys, String> {
        let host = self
            .alias
            .clone()
            .unwrap_or_else(|| host_token(&self.host, self.port));
        let ip = host_token(&peer.to_string(), self.port);
        let host_entries = self.entries(&host).await?;
        if !host_entries.iter().any(|entry| entry.marker().is_none()) {
            return Err(failed(
                "未找到该主机可用的已信任指纹，请先通过终端连接并核对主机身份",
            ));
        }
        let ip_entries = if self.check_ip && ip != host {
            self.entries(&ip).await?
        } else {
            Vec::new()
        };
        Ok(TrustedKeys {
            host: host_entries,
            ip: ip_entries,
        })
    }
}

#[derive(Clone)]
pub(super) struct TrustedKeys {
    host: Vec<Entry>,
    ip: Vec<Entry>,
}

fn matches_key(entry: &Entry, key: &PublicKey) -> bool {
    entry.public_key().key_data() == key.key_data()
}

impl TrustedKeys {
    pub(super) fn accepts(&self, server: &PublicKeyOrCertificate) -> bool {
        let PublicKeyOrCertificate::PublicKey { key, .. } = server else {
            return false;
        };
        if self
            .host
            .iter()
            .chain(&self.ip)
            .any(|entry| entry.marker() == Some(&Marker::Revoked) && matches_key(entry, key))
        {
            return false;
        }
        let matches = |entry: &Entry| entry.marker().is_none() && matches_key(entry, key);
        self.host.iter().any(matches)
            && (!self.ip.iter().any(|entry| {
                entry.marker().is_none() && entry.public_key().algorithm() == key.algorithm()
            }) || self.ip.iter().any(matches))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const REPLACEMENT: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA6rWI3G2sz07DnfFlrouTcysQlj2P+jpNSOEWD9OJ3X";

    fn entry(line: &str) -> Entry {
        line.parse().unwrap()
    }

    #[test]
    fn requires_exact_trusted_key_and_honors_revocation() {
        let key = PublicKey::from_openssh(KEY).unwrap().into();
        let replaced = PublicKey::from_openssh(REPLACEMENT).unwrap().into();
        let mut trusted = TrustedKeys {
            host: vec![entry(&format!("server {KEY} original comment"))],
            ip: vec![],
        };
        assert!(trusted.accepts(&key));
        assert!(!trusted.accepts(&replaced));
        trusted.ip.push(entry(&format!("192.0.2.30 {REPLACEMENT}")));
        assert!(!trusted.accepts(&key));
        trusted.ip.push(entry(&format!("192.0.2.30 {KEY}")));
        assert!(trusted.accepts(&key));
        trusted
            .ip
            .push(entry(&format!("@revoked 192.0.2.30 {KEY}")));
        assert!(!trusted.accepts(&key));
        trusted.host.clear();
        assert!(!trusted.accepts(&key));
    }

    #[tokio::test]
    async fn delegates_hashed_and_nonstandard_port_lookup_to_openssh() {
        let Some(ssh) = find_ssh() else { return };
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("known hosts");
        std::fs::write(&file, format!("[server.example]:2222 {KEY}\n")).unwrap();
        let keygen = ssh.with_file_name(if cfg!(windows) {
            "ssh-keygen.exe"
        } else {
            "ssh-keygen"
        });
        if !keygen.is_file() {
            return;
        }
        let hash = local_output(Command::new(&keygen).arg("-H").arg("-f").arg(&file))
            .await
            .unwrap();
        assert!(
            hash.status.success(),
            "{}",
            String::from_utf8_lossy(&hash.stderr)
        );
        let trust = HostTrust {
            host: "server.example".into(),
            port: 2222,
            alias: None,
            check_ip: true,
            keygen,
            files: vec![file],
            algorithms: vec!["ssh-ed25519".into()],
        };
        let peer = "192.0.2.30".parse().unwrap();
        let known = trust.for_peer(peer).await.unwrap();
        assert!(known.accepts(&PublicKey::from_openssh(KEY).unwrap().into()));
        assert!(!known.accepts(&PublicKey::from_openssh(REPLACEMENT).unwrap().into()));
        assert_eq!(
            trust.trusted_algorithms(&[Algorithm::Ed25519], &known),
            [Algorithm::Ed25519]
        );
        let different_port = HostTrust { port: 22, ..trust };
        let error = different_port.for_peer(peer).await.err().unwrap();
        assert!(error.contains("未找到"));
    }
}
