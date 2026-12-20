//! 系统集成类 IPC 命令：开机自启、安装位置、桌面快捷方式。
//!
//! D19 方案 C 第 4 批。这一组的特点是**几乎全是平台专属实现**：
//! `create_desktop_shortcut_impl` 有 Windows / 非 Windows 两个版本，
//! 而 `resolve_install_dir` 在 mac 上要往上三层取 `.app` 本体（否则展示的是包内路径）。
//! 搬动这类代码最容易漏掉其中一个 cfg 分支——第 2 批就因此报过 E0599。
//!
//! 本文件是**纯搬动**：函数体逐字节未改。

// `create_desktop_shortcut_impl` 的 Windows 版要用 `Command::creation_flags`
// （CREATE_NO_WINDOW，避免弹出 powershell 黑框）。必须跟着调用点一起 cfg 门控：
// mac 上这个 trait 不存在，不门控则 `--no-default-features` 的 mac clippy 直接报错。
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
static MAC_AUTOSTART: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(target_os = "macos")]
pub fn repair_macos_autostart(app: &tauri::AppHandle) -> Result<bool, String> {
    let _guard = MAC_AUTOSTART
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    reconcile_macos_autostart(app)
}

#[cfg(target_os = "macos")]
fn reconcile_macos_autostart(app: &tauri::AppHandle) -> Result<bool, String> {
    use tauri::Manager;
    let name = &app.package_info().name;
    // Match the paths used by tauri-plugin-autostart's LaunchAgent backend.
    let agent = app
        .path()
        .home_dir()
        .map_err(|error| error.to_string())?
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{name}.plist"));
    let current = std::env::current_exe()
        .and_then(|exe| exe.canonicalize())
        .map_err(|error| error.to_string())?;
    super::macos_autostart::reconcile(&agent, name, &current)
}

#[tauri::command]
pub fn get_autostart(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        repair_macos_autostart(&app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    #[cfg(target_os = "macos")]
    let _guard = MAC_AUTOSTART
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    #[cfg(target_os = "macos")]
    if enabled && reconcile_macos_autostart(&app)? {
        return Ok(());
    }
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|e| e.to_string())
    } else {
        manager.disable().map_err(|e| e.to_string())
    }
}

/// 安装位置：Windows 上就是 exe 所在目录；macOS 上要**从 .app 包内部走出来**。
///
/// mac 的 `current_exe()` 落在 `…/cc-bridge.app/Contents/MacOS/cc-bridge-desktop`，
/// 直接取 parent 得到的是 `Contents/MacOS`——展示给用户是一串包内部路径，
/// 再交给 reveal_item_in_dir 更是直接把访达跳进「显示包内容」。
/// 所以往上三层找 `.app` 本体：MacOS → Contents → *.app。
/// 任一层不符（开发模式下 target/debug 里的裸二进制）就按原样返回 parent。
fn resolve_install_dir() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法定位自身路径: {e}"))?;
    let dir = exe.parent().ok_or_else(|| "无法解析安装目录".to_string())?;
    #[cfg(target_os = "macos")]
    if let Some(bundle) = dir.parent().and_then(|contents| contents.parent()) {
        if bundle.extension().is_some_and(|ext| ext == "app") {
            return Ok(bundle.to_string_lossy().into_owned());
        }
    }
    Ok(dir.to_string_lossy().into_owned())
}

/// 返回软件安装位置，用于前端「安装位置」展示。
/// 发布版：Windows 是安装目录、macOS 是 `.app` 本体；开发模式指向 target/debug。
#[tauri::command]
pub fn install_dir() -> Result<String, String> {
    resolve_install_dir()
}

/// 在系统文件管理器中打开（定位）安装位置。
/// 使用 tauri-plugin-opener 的 reveal_item_in_dir（Windows 底层 SHOpenFolderAndSelectItems，
/// macOS 走 NSWorkspace 在访达里选中目标），不产生子进程、不闪 cmd 窗口；
/// 项目已依赖并注册 opener 插件（Cargo.toml:18 / main.rs:137）。
/// 同时返回该路径字符串，便于前端展示。
// `async`：同步命令在主线程执行，资源管理器忙时定位文件要卡零点几秒到数秒。
#[tauri::command(async)]
pub fn reveal_install_dir() -> Result<String, String> {
    let dir = resolve_install_dir()?;
    tauri_plugin_opener::reveal_item_in_dir(&dir).map_err(|e| format!("打开安装目录失败: {e}"))?;
    Ok(dir)
}

/// 在桌面创建（或覆盖）指向本程序的快捷方式。**仅 Windows**，见下方两份 impl。
// `async`：要等 powershell 跑完（平时约 1 秒、最长 15 秒），放主线程整个窗口都冻住。
#[tauri::command(async)]
pub fn create_desktop_shortcut(app: tauri::AppHandle) -> Result<(), String> {
    create_desktop_shortcut_impl(app)
}

/// 非 Windows 没有 .lnk 这回事：macOS 上应用装在 /Applications、入口是 Dock 与启动台，
/// 桌面本来就不放图标。前端已按平台隐藏这一行（SettingsTab.tsx 的 InstallGroup），
/// 这里再兜一层明确报错——否则会一路走到 Windows 版里去 spawn `powershell`，
/// mac 上拿到的是「No such file or directory」这种看不出所以然的底层错误。
#[cfg(not(windows))]
fn create_desktop_shortcut_impl(_app: tauri::AppHandle) -> Result<(), String> {
    Err("桌面快捷方式仅 Windows 支持；macOS 请把 cc-bridge.app 拖到 Dock 或从启动台打开".into())
}

/// 桌面快捷方式的显示名。与 `installer-hooks.nsh` 的 POSTINSTALL 改名逻辑必须一致。
///
/// 🔴 `productName` 保持 `cc-bridge` 不动：改它会牵动安装目录、卸载注册表 DisplayName、
/// macOS 的 `.app` 名与 build.yml 里 6+ 处写死的路径。这里只让桌面图标叫品牌名。
#[cfg(windows)]
const DESKTOP_SHORTCUT: &str = "CC Bridge.lnk";
#[cfg(windows)]
const LEGACY_DESKTOP_SHORTCUT: &str = "cc-bridge.lnk";

#[cfg(windows)]
fn ps_quote(s: &str) -> String {
    // 单引号 PowerShell 字符串：路径里的单引号写成两个（反斜杠在其中是字面量）。
    s.replace('\'', "''")
}

/// 设置页「创建桌面快捷方式」按钮的 PowerShell 脚本。
///
/// 抽成纯函数是为了可测：COM / WScript.Shell 在单测里造不出来，但「旧图标改名前
/// 是否校验了目标、会不会覆盖用户自己的同名文件」恰恰是最容易写错的一环。
///
/// 三段语义：① 旧 `cc-bridge.lnk` 若确实指向本程序就改名（Rename 保留 .lnk 的
/// AppUserModelId 与用户改过的图标/兼容性设置）；② 新名若已被别人的快捷方式占用
/// 就抛错，绝不覆盖；③ 最后确保 `CC Bridge.lnk` 指向当前 exe。
#[cfg(windows)]
fn build_shortcut_script(desktop: &Path, exe: &Path, work_dir: &Path) -> String {
    let old = desktop.join(LEGACY_DESKTOP_SHORTCUT);
    let new = desktop.join(DESKTOP_SHORTCUT);
    format!(
        "$ws=New-Object -ComObject WScript.Shell; \
         $exe='{exe}'; $old='{old}'; $new='{new}'; $dir='{dir}'; \
         if ((Test-Path -LiteralPath $old) -and ($ws.CreateShortcut($old).TargetPath -eq $exe)) {{ \
           if (Test-Path -LiteralPath $new) {{ \
             if ($ws.CreateShortcut($new).TargetPath -eq $exe) {{ Remove-Item -LiteralPath $old -Force }} \
           }} else {{ Rename-Item -LiteralPath $old -NewName '{newname}' -Force -ErrorAction SilentlyContinue }} \
         }}; \
         if ((Test-Path -LiteralPath $new) -and ($ws.CreateShortcut($new).TargetPath -ne $exe)) {{ \
           throw '桌面已存在同名 CC Bridge 快捷方式且不属于本程序，未覆盖' \
         }}; \
         $lnk=$ws.CreateShortcut($new); \
         $lnk.TargetPath=$exe; \
         $lnk.IconLocation='{exe},0'; \
         $lnk.Description='CC Bridge'; \
         $lnk.WorkingDirectory=$dir; \
         $lnk.Save()",
        exe = ps_quote(&exe.to_string_lossy()),
        old = ps_quote(&old.to_string_lossy()),
        new = ps_quote(&new.to_string_lossy()),
        newname = ps_quote(DESKTOP_SHORTCUT),
        dir = ps_quote(&work_dir.to_string_lossy()),
    )
}

/// 启动时的**一次性**迁移脚本：只把旧图标改名，不新建。
///
/// 覆盖安装器钩子管不到的两种场景：首次交互安装时用户在 finish 页勾选了
/// 「创建桌面快捷方式」（那个回调在 POSTINSTALL 之后才执行），以及装着旧版、
/// 暂时没升级的存量用户。绝不覆盖别人的同名文件，也绝不给删掉图标的用户
/// 硬塞一个回来。
#[cfg(windows)]
fn build_migration_script(desktop: &Path, exe: &Path) -> String {
    let old = desktop.join(LEGACY_DESKTOP_SHORTCUT);
    let new = desktop.join(DESKTOP_SHORTCUT);
    format!(
        "$ws=New-Object -ComObject WScript.Shell; \
         $exe='{exe}'; $old='{old}'; $new='{new}'; \
         if ((Test-Path -LiteralPath $old) -and ($ws.CreateShortcut($old).TargetPath -eq $exe)) {{ \
           if (-not (Test-Path -LiteralPath $new)) {{ \
             Rename-Item -LiteralPath $old -NewName '{newname}' -Force -ErrorAction SilentlyContinue \
           }} elseif ($ws.CreateShortcut($new).TargetPath -eq $exe) {{ \
             Remove-Item -LiteralPath $old -Force \
           }} \
         }}",
        exe = ps_quote(&exe.to_string_lossy()),
        old = ps_quote(&old.to_string_lossy()),
        new = ps_quote(&new.to_string_lossy()),
        newname = ps_quote(DESKTOP_SHORTCUT),
    )
}

#[cfg(windows)]
fn desktop_dir() -> Result<PathBuf, String> {
    // 与旧实现一致：优先 USERPROFILE\Desktop，不依赖 Tauri path 插件。
    std::env::var("USERPROFILE")
        .map(|u| Path::new(&u).join("Desktop"))
        .map_err(|e| format!("无法解析桌面目录: {e}"))
}

#[cfg(windows)]
fn run_shortcut_powershell(script: &str) -> Result<(), String> {
    let mut cmd = std::process::Command::new("powershell");
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW：隐藏 powershell 控制台窗口，避免闪黑框
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        script,
    ]);
    let out = crate::child_proc::output_with_timeout(
        &mut cmd,
        // 建一个 .lnk 实测不到 1s；15s 是给慢盘 / 杀软扫描留的余量。关键是有上限：
        // `create_desktop_shortcut` 是 **sync 命令**（跑在主线程），`output()` 没有
        // 超时时 powershell 一卡，整个窗口就被判「未响应」。启动迁移走后台线程，同理。
        std::time::Duration::from_secs(15),
    )
    .map_err(|e| format!("创建桌面快捷方式失败: {e}"))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if msg.is_empty() {
            "创建桌面快捷方式失败".into()
        } else {
            format!("创建桌面快捷方式失败：{msg}")
        });
    }
    Ok(())
}

/// 复用系统 WScript.Shell COM（零 Rust 依赖，守规则8），普通用户权限即可，
/// 桌面为当前用户可写目录，无需 UAC 提权。
#[cfg(windows)]
fn create_desktop_shortcut_impl(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager; // app.path()；仅此处需要，见文件顶部 use 行的注释
    let exe = std::env::current_exe().map_err(|e| format!("无法定位自身路径: {e}"))?;
    let work_dir = exe.parent().unwrap_or_else(|| Path::new(""));
    let desktop = desktop_dir().or_else(|_| {
        app.path()
            .desktop_dir()
            .map(|p| p.to_path_buf())
            .map_err(|e| format!("无法解析桌面目录: {e}"))
    })?;
    run_shortcut_powershell(&build_shortcut_script(&desktop, &exe, work_dir))
}

/// 启动时把旧版安装留下的 `cc-bridge.lnk` 改成 `CC Bridge.lnk`。
///
/// 只在旧图标**还存在**时才起 PowerShell：改名是一次性的，稳态启动不该每次多起
/// 一个进程。失败静默（由 main.rs 的调用点决定），一个图标的名字不值得让启动失败。
#[cfg(windows)]
pub fn migrate_desktop_shortcut() -> Result<(), String> {
    let desktop = desktop_dir()?;
    if !desktop.join(LEGACY_DESKTOP_SHORTCUT).exists() {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| format!("无法定位自身路径: {e}"))?;
    run_shortcut_powershell(&build_migration_script(&desktop, &exe))
}

#[cfg(all(test, windows))]
mod tests {
    use super::{
        build_migration_script, build_shortcut_script, DESKTOP_SHORTCUT, LEGACY_DESKTOP_SHORTCUT,
    };
    use std::path::Path;

    fn paths() -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
        (
            Path::new(r"C:\Users\tester\Desktop").to_path_buf(),
            Path::new(r"D:\soft\cc-bridge\cc-bridge-desktop.exe").to_path_buf(),
            Path::new(r"D:\soft\cc-bridge").to_path_buf(),
        )
    }

    /// 🔴 设置页按钮必须同时做三件事：认得新名、清掉旧名、改名前校验目标。
    /// 变异验证：把 DESKTOP_SHORTCUT 改回 "cc-bridge.lnk" ⇒ 第一条断言 FAILED；
    /// 删掉 `-eq $exe` ⇒ 第二条 FAILED。
    #[test]
    fn shortcut_script_renames_legacy_only_when_target_matches() {
        let (desktop, exe, dir) = paths();
        let script = build_shortcut_script(&desktop, &exe, &dir);
        assert!(
            script.contains("CC Bridge.lnk"),
            "新显示名必须出现在脚本里：{script}"
        );
        assert!(
            script.contains("cc-bridge.lnk"),
            "旧图标必须被处理，否则点一次按钮桌面会有两个图标：{script}"
        );
        assert!(
            script.contains("CreateShortcut($old).TargetPath -eq $exe"),
            "旧图标改名前必须校验目标指向本程序：{script}"
        );
        assert!(
            script.contains("Rename-Item"),
            "改名要保留 .lnk 的 AppUserModelId，不能删了重建：{script}"
        );
        assert!(
            script.contains("throw"),
            "同名被别人占用时必须拒绝覆盖：{script}"
        );
        assert!(script.contains("Description='CC Bridge'"), "{script}");
        assert_ne!(DESKTOP_SHORTCUT, LEGACY_DESKTOP_SHORTCUT);
    }

    /// 🔴 启动迁移只改名、不新建：不能给主动删掉图标的用户硬塞一个回来。
    #[test]
    fn migration_script_only_renames_and_checks_target() {
        let (desktop, exe, _) = paths();
        let script = build_migration_script(&desktop, &exe);
        assert!(script.contains("CC Bridge.lnk"), "{script}");
        assert!(script.contains("cc-bridge.lnk"), "{script}");
        assert!(
            script.contains("-eq $exe"),
            "不能盲改用户桌面上的同名文件：{script}"
        );
        assert!(script.contains("Rename-Item"), "{script}");
        assert!(
            !script.contains(".Save()"),
            "启动迁移不许创建新快捷方式：{script}"
        );
        assert!(
            !script.contains("-NewName 'cc-bridge.lnk'"),
            "不能把名字改回旧值：{script}"
        );
    }

    /// 含单引号的路径不能把 PowerShell 字符串打断。
    #[test]
    fn paths_with_single_quotes_are_escaped() {
        let desktop = Path::new(r"C:\Users\O'Brien\Desktop").to_path_buf();
        let exe = Path::new(r"D:\it's\cc-bridge-desktop.exe").to_path_buf();
        let script = build_shortcut_script(&desktop, &exe, exe.parent().unwrap());
        assert!(script.contains("O''Brien"), "{script}");
        assert!(script.contains("it''s"), "{script}");
    }
}

/// Clipboard upload staging needs a real path for both SSH transports.
#[tauri::command]
pub async fn temp_file_write(
    state: tauri::State<'_, std::sync::Arc<crate::state::AppState>>,
    data: Vec<u8>,
    ext: String,
) -> Result<String, String> {
    if data.is_empty() {
        return Err("内容为空，拒绝写入".into());
    }
    if ext.is_empty() || ext.len() > 12 || !ext.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return Err("非法临时文件扩展名".into());
    }
    let dir = state
        .data_dir
        .join(crate::storage_maintenance::SCRATCH_FOLDER);
    let generation = state.storage.generation;
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
        if !crate::storage_maintenance::plain_directory(&dir).map_err(|e| e.to_string())? {
            return Err("临时目录不可用".into());
        }
        let path = dir.join(crate::storage_maintenance::scratch_name(generation, &ext));
        let mut options = std::fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&path)
            .map_err(|e| format!("创建临时文件失败：{e}"))?;
        if let Err(error) = file.write_all(&data) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err(format!("写临时文件失败：{error}"));
        }
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("写临时文件任务异常终止：{e}"))?
}

/// Accept only images issued by the current application process in its managed directory.
#[tauri::command]
pub async fn temp_file_remove(
    state: tauri::State<'_, std::sync::Arc<crate::state::AppState>>,
    path: String,
) -> Result<(), String> {
    let dir = state
        .data_dir
        .join(crate::storage_maintenance::SCRATCH_FOLDER);
    let generation = state.storage.generation;
    tokio::task::spawn_blocking(move || {
        let path = std::path::Path::new(&path);
        if path.parent() != Some(dir.as_path())
            || crate::storage_maintenance::scratch_owner(path) != Some(generation)
        {
            return Err("拒绝删除：不是当前应用的临时文件".into());
        }
        if crate::storage_maintenance::plain_directory(&dir).map_err(|e| e.to_string())?
            && crate::storage_maintenance::regular_file(path)
                .map_err(|e| e.to_string())?
                .is_some()
        {
            match std::fs::remove_file(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("删除临时文件失败：{error}")),
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("删除临时文件任务异常终止：{e}"))?
}

/// 前端主动推一条系统桌面通知（当前唯一调用方：终端 OSC 7501 的 `blocked` 状态——
/// 远端 Claude Code 卡在权限确认/提问/登录，用户已经走开了）。
///
/// **为什么前端需要这个命令**：整条通知通路（`tauri-plugin-notification`）此前只对
/// Rust 侧与 MCP `push_notification` 开放，前端没有可达路径；而「用户不在窗口前」
/// 恰恰是前端才有的上下文（谁被聚焦、哪个标签可见）。
///
/// **为什么复用 `notify_task_complete`**：桌面通知是「打扰用户的预算」，不该因为来源
/// 不同就多出一套偏好。用户在设置里说「不要 AI 的桌面通知」，就该连这一条一起关掉。
/// 关闭时静默返回 `false`（不报错），与 MCP 工具的语义保持一致。
///
/// 返回值 = 是否真的推了。发送失败返回 `Ok(false)` 而非 `Err`：推不出去不是调用方的错
/// （mac 上常见于应用不在 LaunchServices 认得的位置），调用方也无从补救。
#[tauri::command]
pub async fn notify_desktop(
    app: tauri::AppHandle,
    state: tauri::State<'_, std::sync::Arc<crate::state::AppState>>,
    title: String,
    body: String,
) -> Result<bool, String> {
    if !state.config.read().await.notify_task_complete {
        return Ok(false);
    }
    notify_desktop_impl(app, &title, &body)
}

/// `notifications` feature 关闭时是 no-op，**不链接**通知插件——与 `push_notification`
/// 同理，否则 `cargo test --no-default-features` 会以 `0xc0000139` 崩在 DLL 装载上。
///
/// `pub(crate)`：CC 对话的轮结束通知（`cc_session::manager::TauriSink`）也走它 ——
/// 通知预算的统一闸门是 `notify_task_complete`，那边再过一遍自己的开关。
#[cfg(feature = "notifications")]
pub(crate) fn notify_desktop_impl(
    app: tauri::AppHandle,
    title: &str,
    body: &str,
) -> Result<bool, String> {
    use tauri_plugin_notification::NotificationExt;
    match app.notification().builder().title(title).body(body).show() {
        Ok(()) => Ok(true),
        Err(e) => {
            // 不吞错：理由见 main.rs::notify_toast —— mac 上这是唯一能看出授权失败的信号。
            log::warn!("桌面通知发送失败：{e}");
            Ok(false)
        }
    }
}

#[cfg(not(feature = "notifications"))]
pub(crate) fn notify_desktop_impl(
    _app: tauri::AppHandle,
    _title: &str,
    _body: &str,
) -> Result<bool, String> {
    Ok(false)
}
