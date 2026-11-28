use std::{fs::File, io::Read, path::PathBuf};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSshSource {
    content: String,
    path: String,
    home: String,
    username: String,
}

#[tauri::command]
pub async fn ssh_read_openssh_config() -> Result<OpenSshSource, String> {
    tauri::async_runtime::spawn_blocking(read_openssh_config)
        .await
        .map_err(|e| e.to_string())?
}

fn read_openssh_config() -> Result<OpenSshSource, String> {
    #[cfg(windows)]
    let (home_key, username_key) = ("USERPROFILE", "USERNAME");
    #[cfg(not(windows))]
    let (home_key, username_key) = ("HOME", "USER");
    let home = std::env::var_os(home_key)
        .map(PathBuf::from)
        .ok_or("无法定位当前用户目录")?;
    let path = home.join(".ssh").join("config");
    const LIMIT: usize = 512 * 1024;
    // Parse data only: invoking ssh -G can run Match exec from the source configuration.
    let content = match File::open(&path) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take((LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if bytes.len() > LIMIT {
                return Err("OpenSSH 配置超过 512 KiB".into());
            }
            String::from_utf8(bytes).map_err(|_| "OpenSSH 配置需要 UTF-8 编码")?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("无法读取 OpenSSH 配置：{e}")),
    };
    Ok(OpenSshSource {
        content,
        path: path.display().to_string(),
        home: home.display().to_string(),
        username: std::env::var(username_key).unwrap_or_default(),
    })
}
