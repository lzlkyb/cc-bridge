//! 探测本机已安装的 SSH 客户端及其会话文件位置。
//!
//! 只回答两个问题：**在哪**、**有几个文件**。不读取任何会话内容——
//! 内容解析留在前端，解密另走 C2。本模块不打开会话文件，因此碰不到密码。
//!
//! 两个容易踩空的点（见 docs/SSH导入多客户端方案-2026-11-30.md §9.6）：
//! 1. Xshell 的会话目录由注册表 `UserData` 下的 `UserDataPath` 决定，用户可以改到任意盘，
//!    硬编码 `Documents\NetSarang Computer\<ver>` 会直接探测为 0；
//! 2. 该值若以版本号结尾（`…\NetSarang Computer\7`），真实目录还要再接 `\Xshell\Sessions`。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// 防用户把某个目录设成盘符根，扫描时被整盘遍历拖死。
const MAX_SCAN_FILES: usize = 5_000;
const MAX_SCAN_DEPTH: usize = 4;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSource {
    /// 稳定的机器标识，前端据此选解析器。
    pub id: &'static str,
    pub label: &'static str,
    pub found: bool,
    /// 命中的目录或文件（用于空态里告诉用户「我们找过这些位置」）。
    pub paths: Vec<String>,
    /// 匹配到的会话文件数。
    pub session_count: usize,
    /// 需要用户注意的情况，例如「设了主密码」。
    pub note: Option<String>,
    /// 命中文件的完整路径，**不发给前端**（`#[serde(skip)]`）。
    ///
    /// 用途只有一个：`ssh_import_read` 的路径白名单。读取命令自己重跑一遍探测，
    /// 只接受这里出现过的路径——路径集合由 Rust 计算，前端传什么都不能越界。
    /// 不序列化的原因：几百条会话会把 IPC 载荷撑大，而前端本来就按目录自己去读。
    #[serde(skip)]
    pub files: Vec<PathBuf>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeReport {
    pub platform: &'static str,
    pub username: String,
    /// 仅 Windows 有。`ssh_decrypt_secret` 自己取一次 SID（不复用这里的值），所以这个
    /// 字段只用于排查「为什么解不开」——例如换了 Windows 账户，SID 不再是当初那个。
    pub sid: Option<String>,
    pub sources: Vec<ProbeSource>,
}

#[tauri::command]
pub async fn ssh_probe_clients() -> Result<ProbeReport, String> {
    tauri::async_runtime::spawn_blocking(probe)
        .await
        .map_err(|e| e.to_string())
}

fn probe() -> ProbeReport {
    let home = env_path(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let username =
        std::env::var(if cfg!(windows) { "USERNAME" } else { "USER" }).unwrap_or_default();

    let sources = sources_for_platform(home.as_deref(), cfg!(windows));

    ProbeReport {
        platform: std::env::consts::OS,
        username,
        sid: current_sid(),
        sources,
    }
}

fn sources_for_platform(home: Option<&Path>, windows: bool) -> Vec<ProbeSource> {
    vec![
        openssh_source(home),
        windows_source(windows, "xshell", "Xshell", || xshell_source(home)),
        finalshell_source(home),
        windows_source(windows, "mobaxterm", "MobaXterm", || mobaxterm_source(home)),
        windows_source(windows, "putty", "PuTTY", putty_source),
        securecrt_source(home),
        windows_source(windows, "winscp", "WinSCP", winscp_source),
        electerm_source(home),
        tabby_source(),
        termius_source(home),
        scan_source("windterm", "WindTerm", vec![], &[], None, None),
        windows_source(windows, "mremoteng", "mRemoteNG", mremoteng_source),
    ]
}

fn windows_source(
    windows: bool,
    id: &'static str,
    label: &'static str,
    probe: impl FnOnce() -> ProbeSource,
) -> ProbeSource {
    // 不先执行 probe：探测 Windows 默认文稿路径本身就可能触发 macOS 授权。
    if windows {
        probe()
    } else {
        scan_source(id, label, vec![], &[], None, None)
    }
}

// ---------------------------------------------------------------- 各客户端来源

fn openssh_source(home: Option<&Path>) -> ProbeSource {
    let dirs = home
        .map(|h| vec![h.join(".ssh").join("config")])
        .unwrap_or_default();
    scan_source(
        "openssh",
        "OpenSSH",
        dirs,
        &[],
        None,
        Some("一个 config 文件里可能有多台主机，条数在下一步按 Host 段解析".into()),
    )
}

fn xshell_source(home: Option<&Path>) -> ProbeSource {
    let mut dirs = Vec::new();
    // 注册表优先：拿用户改过的 UserData 位置
    for version in ["5", "6", "7", "8"] {
        let Some(user_data) = reg_string(
            &format!("Software\\NetSarang\\Xshell\\{version}\\UserData"),
            "UserDataPath",
        ) else {
            continue;
        };
        let base = PathBuf::from(user_data.trim().trim_end_matches(['\\', '/']));
        if base.as_os_str().is_empty() {
            continue;
        }
        // `…\NetSarang Computer\7`：真实目录在下一层 `\Xshell\Sessions`；
        // 若用户把它指到了上一层，会话目录同样藏在 `\Xshell\Sessions` 下，
        // 所以这一层统一拼；另外把 base 本身也当候选，兜住「直接指到 Sessions」的情况。
        dirs.push(base.join("Xshell").join("Sessions"));
        dirs.push(base.clone());
    }
    // 注册表读不到时的默认位置（用户可能没装过或从没启动过 Xshell）
    if let Some(home) = home {
        dirs.push(
            home.join("Documents")
                .join("NetSarang")
                .join("Xshell")
                .join("Sessions"),
        );
        for version in ["6", "7", "8"] {
            dirs.push(
                home.join("Documents")
                    .join("NetSarang Computer")
                    .join(version)
                    .join("Xshell")
                    .join("Sessions"),
            );
        }
    }
    scan_source("xshell", "Xshell", dirs, &["xsh"], None, None)
}

fn finalshell_source(home: Option<&Path>) -> ProbeSource {
    let mut dirs = Vec::new();
    if let Some(local) = env_path("LOCALAPPDATA") {
        dirs.push(local.join("finalshell").join("conn"));
    }
    if let Some(home) = home {
        dirs.push(home.join(".finalshell").join("conn"));
    }
    // conn 目录里同时躺着 *_monitor_config.json，它不是会话。只认
    // *_connect_config.json，否则界面上的条数会是实际能导入的两倍。
    scan_source(
        "finalshell",
        "FinalShell",
        dirs,
        &["json"],
        Some("_connect_config.json"),
        None,
    )
}

fn mobaxterm_source(home: Option<&Path>) -> ProbeSource {
    let mut dirs = Vec::new();
    if let Some(home) = home {
        dirs.push(
            home.join("Documents")
                .join("MobaXterm")
                .join("MobaXterm.ini"),
        );
    }
    if let Some(roaming) = env_path("APPDATA") {
        dirs.push(roaming.join("MobaXterm").join("MobaXterm.ini"));
    }
    // 便携版可能落在任意目录，只能靠用户手动指定（前端提供选文件入口）
    scan_source(
        "mobaxterm",
        "MobaXterm",
        dirs,
        &["ini"],
        None,
        Some("便携版放在任意目录时，需要用「选择文件」手动指定 MobaXterm.ini".into()),
    )
}

fn putty_source() -> ProbeSource {
    // PuTTY 把会话放在注册表里，没有可扫描的目录；以键是否存在判断。
    let root = "Software\\SimonTatham\\PuTTY\\Sessions";
    let exists = reg_key_exists(root);
    ProbeSource {
        id: "putty",
        label: "PuTTY",
        found: exists,
        paths: if exists {
            vec![format!("HKCU\\{root}")]
        } else {
            Vec::new()
        },
        session_count: 0,
        // 子键数量要枚举注册表，本期不支持直接读取会话（只认导出的 .reg），
        // 所以这里必须说清楚「怎么导」，否则用户勾上来源后会看到 0 条而无从下手。
        note: exists
            .then(|| "会话存在注册表里，请在 PuTTY 中导出 .reg 后用「从文件导入」选择".to_string()),
        // 注册表里的会话没有文件可读，白名单自然是空的。
        files: Vec::new(),
    }
}

fn securecrt_source(home: Option<&Path>) -> ProbeSource {
    let mut dirs = Vec::new();
    if let Some(config) = reg_string("Software\\VanDyke\\SecureCRT", "Config Path") {
        if let Some(path) = securecrt_sessions_path(&config) {
            dirs.push(path);
        }
    }
    if let Some(roaming) = env_path("APPDATA") {
        dirs.push(roaming.join("VanDyke").join("Config").join("Sessions"));
        dirs.push(
            roaming
                .join("VanDyke")
                .join("SecureCRT")
                .join("Config")
                .join("Sessions"),
        );
    }
    if let Some(home) = home {
        dirs.push(
            home.join("Library")
                .join("Application Support")
                .join("VanDyke")
                .join("SecureCRT")
                .join("Config")
                .join("Sessions"),
        );
        dirs.push(
            home.join(".vandyke")
                .join("SecureCRT")
                .join("Config")
                .join("Sessions"),
        );
    }
    let mut source = scan_source("securecrt", "SecureCRT", dirs, &["ini"], None, None);
    source.files.retain(|path| securecrt_session_file(path));
    source.session_count = source.files.len();
    source
}

fn securecrt_sessions_path(config: &str) -> Option<PathBuf> {
    let config = config.trim().trim_matches('"');
    if config.is_empty() {
        return None;
    }
    let path = PathBuf::from(config);
    Some(
        if path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("Sessions"))
        {
            path
        } else {
            path.join("Sessions")
        },
    )
}

pub(super) fn securecrt_session_file(path: &Path) -> bool {
    matches_extension(path, &["ini"])
        && !path.file_name().is_some_and(|name| {
            ["Default.ini", "__FolderData__.ini"]
                .iter()
                .any(|skip| name.to_string_lossy().eq_ignore_ascii_case(skip))
        })
}

fn winscp_source() -> ProbeSource {
    let mut dirs = Vec::new();
    if let Some(roaming) = env_path("APPDATA") {
        dirs.push(roaming.join("WinSCP.ini"));
    }
    let mut source = scan_source("winscp", "WinSCP", dirs, &["ini"], None, None);
    // 默认存注册表；INI 只是便携模式。注册表里的会话本期读不出来（只认导出的 INI），
    // 命中也必须把「怎么导」讲明白，否则用户勾上来源后会看到 0 条而无从下手。
    if !source.found && reg_key_exists("Software\\Martin Prikryl\\WinSCP 2\\Sessions") {
        source.found = true;
        source
            .paths
            .push("HKCU\\Software\\Martin Prikryl\\WinSCP 2\\Sessions".into());
        source.note =
            Some("会话存在注册表里，请在 WinSCP 中导出为 INI 后用「从文件导入」选择".into());
    }
    source
}

fn electerm_source(home: Option<&Path>) -> ProbeSource {
    let mut dirs = Vec::new();
    if let Some(roaming) = env_path("APPDATA") {
        dirs.push(roaming.join("electerm").join("electerm"));
    }
    if let Some(home) = home {
        dirs.push(home.join(".config").join("electerm"));
    }
    scan_source("electerm", "electerm", dirs, &["json"], None, None)
}

fn tabby_source() -> ProbeSource {
    let mut dirs = Vec::new();
    if let Some(roaming) = env_path("APPDATA") {
        dirs.push(roaming.join("tabby").join("config.yaml"));
    }
    scan_source("tabby", "Tabby", dirs, &["yaml", "yml"], None, None)
}

fn termius_source(home: Option<&Path>) -> ProbeSource {
    // 官方 CLI 的导出文件，不探测 Electron 的私有凭据数据库。
    let paths = home
        .map(|h| vec![h.join(".termius").join("sshconfig")])
        .unwrap_or_default();
    scan_source("termius", "Termius", paths, &[], None, None)
}

fn mremoteng_source() -> ProbeSource {
    let paths = env_path("APPDATA")
        .map(|p| vec![p.join("mRemoteNG").join("confCons.xml")])
        .unwrap_or_default();
    scan_source("mremoteng", "mRemoteNG", paths, &["xml"], None, None)
}

// ---------------------------------------------------------------- 通用扫描

/// 遍历候选路径，统计匹配的文件。目录不存在就跳过，不报错——
/// 「没装这个客户端」是正常状态，不该让整次探测失败。
///
/// `name_suffix` 用于「同一目录里会话文件和别的东西混放」的情况：FinalShell 的 conn
/// 目录里 `*_monitor_config.json` 与 `*_connect_config.json` 并列，只有后者是会话。
fn scan_source(
    id: &'static str,
    label: &'static str,
    candidates: Vec<PathBuf>,
    exts: &[&str],
    name_suffix: Option<&str>,
    note: Option<String>,
) -> ProbeSource {
    let candidates = if cfg!(target_os = "macos") {
        let home = env_path("HOME");
        candidates
            .into_iter()
            .filter(|path| {
                home.as_deref()
                    .is_some_and(|home| macos_can_auto_probe(path, home))
            })
            .collect()
    } else {
        candidates
    };
    scan_candidates(id, label, candidates, exts, name_suffix, note)
}

/// 自动探测不申请受保护目录权限。路径检查必须先于 is_dir / is_file，
/// 且逐级用不跟随链接的 metadata，避免默认配置目录被链接到文稿后仍触发授权。
fn macos_can_auto_probe(candidate: &Path, home: &Path) -> bool {
    if !home.is_absolute() || !candidate.is_absolute() {
        return false;
    }
    let Ok(relative) = candidate.strip_prefix(home) else {
        return false;
    };
    let Some(std::path::Component::Normal(first)) = relative.components().next() else {
        return false;
    };
    if ["Documents", "Desktop", "Downloads"]
        .iter()
        .any(|name| first.to_string_lossy().eq_ignore_ascii_case(name))
        || relative
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return false;
    }
    let mut current = home.to_path_buf();
    for part in relative.components() {
        current.push(part);
        if !std::fs::symlink_metadata(&current)
            .is_ok_and(|metadata| !metadata.file_type().is_symlink())
        {
            return false;
        }
    }
    true
}

fn scan_candidates(
    id: &'static str,
    label: &'static str,
    candidates: Vec<PathBuf>,
    exts: &[&str],
    name_suffix: Option<&str>,
    note: Option<String>,
) -> ProbeSource {
    let mut paths = Vec::new();
    let mut files: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    for candidate in candidates {
        if candidate.is_dir() {
            let mut hit = Vec::new();
            walk(&candidate, exts, name_suffix, 0, &mut hit);
            paths.push(candidate.display().to_string());
            for file in hit {
                if seen.insert(file.clone()) {
                    files.push(file);
                }
            }
        } else if candidate.is_file() {
            paths.push(candidate.display().to_string());
            if seen.insert(candidate.clone()) {
                files.push(candidate);
            }
        }
    }

    ProbeSource {
        id,
        label,
        found: !paths.is_empty(),
        paths,
        session_count: files.len(),
        note,
        files,
    }
}

fn walk(
    dir: &Path,
    exts: &[&str],
    name_suffix: Option<&str>,
    depth: usize,
    out: &mut Vec<PathBuf>,
) {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_SCAN_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_SCAN_FILES {
            return;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() {
            walk(&path, exts, name_suffix, depth + 1, out);
        } else if file_type.is_file() && matches_filter(&path, exts, name_suffix) {
            out.push(path);
        }
    }
}

fn matches_filter(path: &Path, exts: &[&str], name_suffix: Option<&str>) -> bool {
    if let Some(suffix) = name_suffix {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        if !name
            .to_ascii_lowercase()
            .ends_with(&suffix.to_ascii_lowercase())
        {
            return false;
        }
    }
    matches_extension(path, exts)
}

fn matches_extension(path: &Path, exts: &[&str]) -> bool {
    if exts.is_empty() {
        return true;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| exts.iter().any(|allowed| allowed.eq_ignore_ascii_case(e)))
}

/// `ssh_import_read` 的路径白名单：重跑一遍探测，把命中文件映射到所属客户端。
///
/// 🔴 白名单必须由这里自己算，不能信前端传的路径——否则就成了「任意文件读取」，
/// 前端一旦被注入即可读全盘。代价是每次导入多扫一遍目录（几百个文件，毫秒级）。
///
/// 值是「来源 id + **原始大小写**的路径」：归一化只在比对时用，读写一律用原始路径。
/// 若拿归一化后的键去读，Windows 上仍能打开（不区分大小写），但 `ImportFile.path`
/// 会变成全小写，而 SecureCRT / FinalShell 的会话名正是从文件名取的——用户会看到
/// 自己起的 `Prod Web` 被改写成 `prod web`。
pub(super) type AllowedFiles = HashMap<String, (&'static str, PathBuf)>;

pub(super) fn allowed_session_files() -> AllowedFiles {
    probe()
        .sources
        .iter()
        .flat_map(|source| {
            source.files.iter().map(move |path| {
                (
                    normalize_path(&path.to_string_lossy()),
                    (source.id, path.clone()),
                )
            })
        })
        .collect()
}

/// 路径比对用的规范形式。
///
/// Windows 路径不区分大小写，前端原样回传时大小写一般一致，但盘符/目录名混写
/// （`C:\users\` vs `C:\Users\`）很常见，不归一就会把合法路径误挡。
/// 只降 ASCII 大小写：非 ASCII 文件名（中文会话名）不该被 Unicode 大小写规则改写。
pub(super) fn normalize_path(path: &str) -> String {
    if cfg!(windows) {
        path.to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

// ---------------------------------------------------------------- Windows 专属

/// 读 HKCU 下的字符串值；键或值不存在都返回 None，调用方据此回退。
#[cfg(windows)]
fn reg_string(subkey: &str, value_name: &str) -> Option<String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};

    let subkey = HSTRING::from(subkey);
    let value_name = HSTRING::from(value_name);

    let mut bytes = 0u32;
    // 第一次只取长度（缓冲区为 null 时会返回 ERROR_INSUFFICIENT_BUFFER 并写好所需字节数）
    let _ = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            &subkey,
            &value_name,
            RRF_RT_REG_SZ,
            None,
            None,
            Some(&mut bytes),
        )
    };
    if bytes == 0 || bytes as usize > 64 * 1024 {
        return None;
    }

    let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            &subkey,
            &value_name,
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast::<std::ffi::c_void>()),
            Some(&mut bytes),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }

    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16(&buf[..len]).ok()
}

#[cfg(not(windows))]
fn reg_string(_subkey: &str, _value_name: &str) -> Option<String> {
    None
}

/// 只判断键是否存在（PuTTY / WinSCP 的会话全在注册表里，没有目录可扫）。
#[cfg(windows)]
fn reg_key_exists(subkey: &str) -> bool {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, HKEY_CURRENT_USER, KEY_READ,
    };

    let subkey = HSTRING::from(subkey);
    let mut key = Default::default();
    let opened = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, &subkey, 0, KEY_READ, &mut key) };
    if opened != ERROR_SUCCESS {
        return false;
    }
    let _ = unsafe { RegCloseKey(key) };
    true
}

#[cfg(not(windows))]
fn reg_key_exists(_subkey: &str) -> bool {
    false
}

/// 当前进程的用户 SID。Xshell 5.1 及以上的密钥派生要用它（C2 消费）。
#[cfg(windows)]
pub(super) fn current_sid() -> Option<String> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::Security::TOKEN_QUERY;
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let mut token = HANDLE::default();
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
    }
    let sid = unsafe { sid_from_token(token) };
    let _ = unsafe { CloseHandle(token) };
    sid
}

#[cfg(windows)]
unsafe fn sid_from_token(token: windows::Win32::Foundation::HANDLE) -> Option<String> {
    use std::ffi::c_void;
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_USER};

    let mut needed = 0u32;
    // 缓冲区为 null 时必然失败，但会把所需长度写进 needed
    let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
    if needed == 0 || needed as usize > 64 * 1024 {
        return None;
    }

    // 缓冲区按 usize 对齐：TOKEN_USER 里有指针，用 Vec<u8> 再指针转换是未对齐读（UB）
    let mut buf = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    GetTokenInformation(
        token,
        TokenUser,
        Some(buf.as_mut_ptr().cast::<c_void>()),
        needed,
        &mut needed,
    )
    .ok()?;

    // TOKEN_USER 的第一个字段就是 SID_AND_ATTRIBUTES
    let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
    let mut raw = PWSTR::null();
    ConvertSidToStringSidW(token_user.User.Sid, &mut raw).ok()?;

    let text = raw.to_string().ok();
    let _ = LocalFree(HLOCAL(raw.0.cast::<c_void>()));
    text
}

#[cfg(not(windows))]
pub(super) fn current_sid() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::scan_candidates as scan_source;
    use super::*;

    #[test]
    fn windows_sources_are_manual_only_on_other_platforms_without_running_the_probe() {
        let source = windows_source(false, "xshell", "Xshell", || {
            panic!("非 Windows 不应探测文稿中的 Xshell 默认目录")
        });
        assert_eq!(source.id, "xshell");
        assert!(!source.found);
        assert!(source.paths.is_empty());
        assert!(source.files.is_empty());
    }

    #[test]
    fn windows_documents_sources_are_still_discovered() {
        let tmp = TempDir::new("windows-documents");
        let directory = tmp.path().join("Documents").join("Xshell");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("prod.xsh"), "session").unwrap();
        let source = windows_source(true, "xshell", "Xshell", || {
            scan_source("xshell", "Xshell", vec![directory], &["xsh"], None, None)
        });
        assert_eq!(source.session_count, 1);
        assert!(source.found);
    }

    #[test]
    fn non_windows_report_does_not_discover_windows_documents_sources() {
        let tmp = TempDir::new("platform-documents");
        let sessions = tmp.path().join("Documents/NetSarang/Xshell/Sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join("prod.xsh"), "session").unwrap();
        let moba = tmp.path().join("Documents/MobaXterm");
        std::fs::create_dir_all(&moba).unwrap();
        std::fs::write(moba.join("MobaXterm.ini"), "session").unwrap();
        let sources = sources_for_platform(Some(tmp.path()), false);
        for id in ["xshell", "mobaxterm", "putty", "winscp", "mremoteng"] {
            let source = sources.iter().find(|source| source.id == id).unwrap();
            assert!(!source.found, "{id} 不应在非 Windows 自动探测");
            assert!(source.paths.is_empty());
            assert!(source.files.is_empty());
        }
    }

    #[test]
    fn macos_auto_probe_skips_protected_and_outside_paths_but_accepts_default_config() {
        let tmp = TempDir::new("macos-scope");
        let home = tmp.path().canonicalize().unwrap();
        for directory in ["Documents", "Desktop", "Downloads", "documents"] {
            let target = home.join(directory).join("config");
            std::fs::create_dir_all(&target).unwrap();
            assert!(!macos_can_auto_probe(&target, &home));
        }
        let config = home.join(".ssh/config");
        std::fs::create_dir_all(config.parent().unwrap()).unwrap();
        std::fs::write(&config, "Host prod").unwrap();
        assert!(macos_can_auto_probe(&config, &home));
        assert!(!macos_can_auto_probe(&home, &home));
        assert!(!macos_can_auto_probe(
            &home.join(".ssh/../Documents/config"),
            &home
        ));
        assert!(!macos_can_auto_probe(&home.join("missing/config"), &home));
        assert!(!macos_can_auto_probe(&home.with_file_name("other"), &home));
        assert!(!macos_can_auto_probe(Path::new(".ssh/config"), &home));
    }

    #[cfg(unix)]
    #[test]
    fn macos_auto_probe_never_follows_default_config_links_to_documents() {
        let tmp = TempDir::new("macos-links");
        let home = tmp.path().canonicalize().unwrap();
        let protected = home.join("Documents/ssh");
        std::fs::create_dir_all(&protected).unwrap();
        std::fs::write(protected.join("config"), "Host private").unwrap();
        let ssh = home.join(".ssh");
        std::os::unix::fs::symlink(&protected, &ssh).unwrap();
        assert!(!macos_can_auto_probe(&ssh.join("config"), &home));
        std::fs::remove_file(&ssh).unwrap();
        std::fs::create_dir(&ssh).unwrap();
        std::os::unix::fs::symlink(protected.join("config"), ssh.join("config")).unwrap();
        assert!(!macos_can_auto_probe(&ssh.join("config"), &home));
    }

    #[test]
    fn securecrt_custom_config_path_selects_sessions_without_double_appending() {
        let config = std::env::temp_dir().join("Custom CRT");
        assert_eq!(
            securecrt_sessions_path(&config.to_string_lossy()),
            Some(config.join("Sessions"))
        );
        let sessions = config.join("Sessions");
        assert_eq!(
            securecrt_sessions_path(&format!("\"{}\"", sessions.display())),
            Some(sessions)
        );
        assert!(securecrt_sessions_path("  ").is_none());
        assert!(!securecrt_session_file(Path::new("DEFAULT.INI")));
        assert!(!securecrt_session_file(Path::new("__FolderData__.ini")));
        assert!(securecrt_session_file(Path::new("生产.INI")));
    }

    /// 不用 tempfile：它只声明在 windows 的 `[dependencies]` 段，
    /// `#[cfg(test)]` 模块没有平台 cfg，用到它会让 macOS 编不过（R21）。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("cc-bridge-probe-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("创建临时目录");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn extension_match_is_case_insensitive() {
        assert!(matches_extension(Path::new("a.XSH"), &["xsh"]));
        assert!(matches_extension(Path::new("a.xsh"), &["xsh"]));
        assert!(!matches_extension(Path::new("a.json"), &["xsh"]));
        // 不限定扩展名时全部接受（OpenSSH 的 config 没有后缀）
        assert!(matches_extension(Path::new("config"), &[]));
    }

    #[test]
    fn missing_directory_is_not_reported_as_found() {
        let missing = std::env::temp_dir().join("cc-bridge-probe-no-such-dir-9f3a");
        let source = scan_source("x", "X", vec![missing], &["xsh"], None, None);
        assert!(!source.found);
        assert_eq!(source.session_count, 0);
    }

    #[test]
    fn existing_but_empty_directory_still_counts_as_found() {
        let tmp = TempDir::new("empty");
        let source = scan_source(
            "x",
            "X",
            vec![tmp.path().to_path_buf()],
            &["xsh"],
            None,
            None,
        );
        // 装了客户端但还没建会话，应显示「已找到、0 条」，而不是「未安装」
        assert!(source.found);
        assert_eq!(source.session_count, 0);
    }

    #[test]
    fn scans_subdirectories_and_skips_other_extensions() {
        let tmp = TempDir::new("walk");
        std::fs::create_dir_all(tmp.path().join("a").join("b")).expect("建目录");
        std::fs::write(tmp.path().join("one.xsh"), "x").expect("写文件");
        std::fs::write(tmp.path().join("a").join("two.XSH"), "x").expect("写文件");
        std::fs::write(tmp.path().join("a").join("b").join("three.json"), "{}").expect("写文件");

        let source = scan_source(
            "x",
            "X",
            vec![tmp.path().to_path_buf()],
            &["xsh"],
            None,
            None,
        );
        assert_eq!(
            source.session_count, 2,
            "只应统计 .xsh（含大写），json 不计"
        );
    }

    #[test]
    fn name_suffix_keeps_monitor_files_out_of_the_count() {
        let tmp = TempDir::new("suffix");
        // FinalShell 的 conn 目录就是这个形状：会话和监控配置混放
        std::fs::write(tmp.path().join("prod_connect_config.json"), "{}").expect("写文件");
        std::fs::write(tmp.path().join("prod_monitor_config.json"), "{}").expect("写文件");
        std::fs::write(tmp.path().join("other.json"), "{}").expect("写文件");

        let source = scan_source(
            "x",
            "X",
            vec![tmp.path().to_path_buf()],
            &["json"],
            Some("_connect_config.json"),
            None,
        );
        assert_eq!(source.session_count, 1, "只认 *_connect_config.json");
    }

    #[test]
    fn same_file_reached_by_two_candidates_is_counted_once() {
        let tmp = TempDir::new("dedupe");
        std::fs::write(tmp.path().join("a.xsh"), "x").expect("写文件");
        // 注册表路径与默认路径常常指向同一个目录
        let source = scan_source(
            "x",
            "X",
            vec![tmp.path().to_path_buf(), tmp.path().to_path_buf()],
            &["xsh"],
            None,
            None,
        );
        assert_eq!(source.session_count, 1);
    }

    #[test]
    fn walk_stops_at_depth_limit() {
        let tmp = TempDir::new("depth");
        let mut deep = tmp.path().to_path_buf();
        for level in 0..6 {
            deep = deep.join(format!("d{level}"));
        }
        std::fs::create_dir_all(&deep).expect("建深层目录");
        std::fs::write(deep.join("deep.xsh"), "x").expect("写文件");
        std::fs::write(tmp.path().join("shallow.xsh"), "x").expect("写文件");

        let source = scan_source(
            "x",
            "X",
            vec![tmp.path().to_path_buf()],
            &["xsh"],
            None,
            None,
        );
        // 深层那个被深度上限挡住，只剩浅层这条——证明限制真的生效，而不是整体扫不到
        assert_eq!(source.session_count, 1);
    }

    #[test]
    fn probe_always_returns_every_known_client() {
        let report = probe();
        // 每个客户端都要有一项，前端靠这个渲染「找过哪些位置」
        assert!(report.sources.len() >= 9);
        for source in &report.sources {
            assert!(!source.id.is_empty());
            assert!(!source.label.is_empty());
            if !source.found {
                assert_eq!(source.session_count, 0, "{} 未找到却计数", source.id);
            }
        }
    }
}
