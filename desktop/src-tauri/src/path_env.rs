//! 进程 `PATH` 的登录 shell 补全（**仅 macOS 调用**，见 `main.rs` 的调用点）。
//!
//! ## 为什么需要这个模块
//!
//! macOS 上由 Finder / Dock / 启动台启动的 app 是 **launchd** 拉起来的，它给的 `PATH`
//! 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，不含任何用户态工具链目录：
//!
//! - `/opt/homebrew/bin`（Apple Silicon Homebrew）、`/usr/local/bin`（Intel）
//! - `~/.local/bin`（claude 官方安装脚本的默认落点——`commands/cc_cmds.rs` 的注释
//!   自己就写了「claude 常装在 `~/.local/bin`，非登录 shell 的 PATH 探不到」）
//! - nvm / volta / pyenv 的版本目录（通常由 `~/.zshrc` 注入）
//!
//! 于是用户在终端里 `claude --version` 正常，双击图标打开却报「找不到 claude 命令」。
//! 更麻烦的是它**时好时坏**：从终端 `open -a cc-bridge` 启动会继承终端的 `PATH`，
//! 一切正常；从启动台启动就是坏的。这一条会直接影响 MCP 外挂 server 的解析
//! （`mcp::bridge::spawn::resolve_program`）和 AI 执行命令的壳层
//! （`mcp::tools::shell::build_invocation_unix` 里子进程继承的环境），两处同一个根因。
//!
//! ## 做法
//!
//! 启动时用 `$SHELL -ilc 'printf %s "$PATH"'` 抓一次真实 `PATH`，合并进进程环境；
//! 之后所有子进程自然继承。合并而**不覆盖** launchd 那份，是为了不丢系统目录
//! （`/usr/sbin` 之类未必出现在每个用户的 shell 配置里）。
//!
//! 顺序取「登录 shell 在前、launchd 里多出来的追加在后」——即**与用户在终端里看到的
//! 解析顺序完全一致**。这一点是刻意的：如果反过来把 `/usr/bin` 顶到最前，
//! `python3` 会命中 Xcode 的命令行工具桩、`git` 会命中 Apple 自带的老版本，
//! 而用户在终端里跑的却是 Homebrew 的。一个「跟终端表现一致」的契约，
//! 比「系统目录永远优先」更好排查——后者会变成「终端能跑、AI 跑不了」的第二种怪现象。
//!
//! ## 边界
//!
//! - 探测有 2s 上限：用户的 rc 文件卡住（等输入、连不上的网络挂载）不能连累应用启动。
//! - 探测失败静默回退到一组固定目录（[`fallback_dirs`]）：rc 报错、`$SHELL` 是 tcsh
//!   （不认 `-ilc`）、超时，都不该让「装了 claude 却找不到」重演。
//! - 只在 macOS 调用。Windows 的 GUI 进程本来就从 `explorer.exe` 继承完整用户环境，
//!   不存在这个问题。

#[cfg(any(target_os = "macos", all(test, unix)))]
use std::time::{Duration, Instant};

/// 登录 shell 探测的超时上限。
///
/// 典型 zsh + oh-my-zsh 约 80~300ms。**必须有上限**：rc 里 `read`、连不上的网络挂载、
/// 交互式 `sudo` 提示都会把这个子进程挂住，而它跑在 `main()` 的开头——超时就把应用
/// 启动一起拖死，用户看到的是「双击图标没反应」。
#[cfg(target_os = "macos")]
const PROBE_TIMEOUT: Duration = Duration::from_millis(2000);

/// 合并两段 `PATH`：`login` 在前，`current` 里未被覆盖的条目追加在后。
///
/// 去重按**字符串完全相等**（不做尾斜杠归一、不解析软链）：`PATH` 的语义本来就是字面
/// 比对，额外归一反而会让 `/usr/local/bin/` 与 `/usr/local/bin` 被误判成一条而丢顺序。
/// 空段一律丢弃——`PATH` 里的空段表示「当前目录」，那是安全隐患（`PATH=:/bin` 等于
/// 让当前目录里的同名文件先命中），不该由我们引进来。
pub fn merge_paths(login: &str, current: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for dir in login.split(':').chain(current.split(':')) {
        let dir = dir.trim();
        if dir.is_empty() || out.contains(&dir) {
            continue;
        }
        out.push(dir);
    }
    out.join(":")
}

/// 从登录 shell 的 stdout 里取出 `PATH`。
///
/// 不能直接 `trim()` 整个输出：`-i` 会让 rc 文件先跑一遍，而 rc 里 `echo`、`neofetch`、
/// 版本提示都可能往 stdout 写东西。我们用的是 `printf '%s'`（不带换行），所以真正的
/// `PATH` 就是**最后一条像 `PATH` 的行**。
///
/// 「像 PATH」的判据是逐段检查（[`looks_like_path_list`]），不是猜关键词：一个
/// `PATH` 被 `:` 切开后每一段都是**绝对路径**。这样 `user@mac ~ %`、`Welcome back!`
/// 这类噪声会被自然排除。
pub fn parse_login_path(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| looks_like_path_list(line))
        .map(str::to_string)
}

/// 一行文本是否是「用 `:` 分隔的**绝对**路径列表」。
///
/// 要求每段都以 `/` 开头（不只是「含 `/`」）：`node_modules/.bin:/usr/bin` 这种带相对
/// 路径的东西不是 shell 该给我们的 `PATH`，而相对 `PATH` 条目本身会让当前目录下的同名
/// 程序优先命中，属于安全隐患——认错它比不认更糟。
fn looks_like_path_list(line: &str) -> bool {
    if line.is_empty() {
        return false;
    }
    // 控制字符（含 ESC 颜色码）说明这是终端装饰输出，不是 PATH。
    if line.chars().any(|c| c.is_control()) {
        return false;
    }
    line.split(':').all(|seg| seg.starts_with('/'))
}

/// 探测失败时的兜底目录。`home` 为 `None`（`$HOME` 读不到）时只返回与用户无关的那些。
///
/// 这份清单只放**位置稳定**的目录：Homebrew 两套前缀、`~/.local/bin`（claude 安装器）、
/// `~/.cargo/bin`、`~/.volta/bin`。刻意不放 nvm（`~/.nvm/versions/node/vX/bin` 带版本号，
/// 猜错就是指向不存在的目录）、也不放 pyenv shims 之外的任何东西。
pub fn fallback_dirs(home: Option<&str>) -> Vec<String> {
    let mut dirs = vec![
        "/opt/homebrew/bin".to_string(),
        "/opt/homebrew/sbin".to_string(),
        "/usr/local/bin".to_string(),
    ];
    if let Some(home) = home.map(str::trim).filter(|h| !h.is_empty()) {
        for sub in [".local/bin", ".cargo/bin", ".volta/bin"] {
            dirs.push(format!("{home}/{sub}"));
        }
    }
    dirs
}

/// 用登录 shell 抓一次真实 `PATH`，合并进当前进程环境。**只在 macOS 调用**。
///
/// 全程静默失败：这一步是「锦上添花」，任何异常都不该影响启动。成功/失败都记一条
/// info，因为 mac 上「找不到 claude」只能靠这份日志定位。
#[cfg(target_os = "macos")]
pub fn hydrate_from_login_shell() {
    let started = Instant::now();
    let current = std::env::var("PATH").unwrap_or_default();

    let found = std::env::var("SHELL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .and_then(|shell| read_login_path(&shell, PROBE_TIMEOUT))
        .or_else(|| {
            let home = std::env::var("HOME").ok();
            let dirs = fallback_dirs(home.as_deref());
            (!dirs.is_empty()).then(|| dirs.join(":"))
        });

    let Some(found) = found else {
        log::warn!("PATH 补偿失败：登录 shell 探测无结果，且无兜底目录");
        return;
    };

    let merged = merge_paths(&found, &current);
    if merged == current {
        log::info!("PATH 无需补偿（耗时 {:?}）", started.elapsed());
        return;
    }
    std::env::set_var("PATH", &merged);
    log::info!("已补全 PATH（耗时 {:?}）：{merged}", started.elapsed());
}

/// 起一个登录交互 shell 打印 `PATH`，带超时。
///
/// `-i` 读 `~/.zshrc`（nvm / volta 通常写这里），`-l` 读 `~/.zprofile`
/// （Apple Silicon 的 Homebrew `shellenv` 多数落这里），两个都要，缺一个就少一半目录。
#[cfg(target_os = "macos")]
fn read_login_path(shell: &str, timeout: Duration) -> Option<String> {
    let mut command = std::process::Command::new(shell);
    command.args(["-ilc", "printf '%s' \"$PATH\""]);
    match capture_login_output(&mut command, timeout) {
        Ok(output) => parse_login_path(std::str::from_utf8(&output).ok()?),
        Err(error) => {
            log::warn!("登录 shell 探测失败，改用兜底目录：{error}");
            None
        }
    }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn capture_login_output(
    command: &mut std::process::Command,
    timeout: Duration,
) -> std::io::Result<Vec<u8>> {
    use std::process::Stdio;

    let deadline = Instant::now() + timeout;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let result = drain_login_output(&mut child, deadline);
    if result.is_err() && child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
        // Reap asynchronously so an uninterruptible shell cannot extend the startup deadline.
        let _ = std::thread::Builder::new()
            .name("login-shell-reaper".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    result
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn drain_login_output(
    child: &mut std::process::Child,
    deadline: Instant,
) -> std::io::Result<Vec<u8>> {
    use std::io::{self, Read};
    use std::os::fd::AsRawFd;

    const MAX_OUTPUT: usize = 1024 * 1024;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("没有登录 shell 输出管道"))?;
    let fd = stdout.as_raw_fd();
    // SAFETY: stdout owns the open descriptor for the duration of fcntl and the read loop.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return Err(io::Error::last_os_error());
    }

    let mut output = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "登录 shell 探测超时",
            ));
        }
        // Check exit first so all output written by the shell is available for this read.
        let exited = child.try_wait()?.is_some();
        match stdout.read(&mut chunk) {
            Ok(0) => {}
            Ok(n) => {
                if output.len() + n > MAX_OUTPUT {
                    return Err(io::Error::other("登录 shell 输出超过探测上限"));
                }
                output.extend_from_slice(&chunk[..n]);
                continue;
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(error),
        }
        if exited {
            // A background job may still own the pipe. The shell's bytes are already drained.
            return Ok(output);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(10)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_background_job_holding_stdout_does_not_delay_path_detection() {
        let started = Instant::now();
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", "sleep 3 & printf '%s' '/usr/bin:/bin'"]);
        let output = capture_login_output(&mut command, Duration::from_millis(900)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(
            parse_login_path(std::str::from_utf8(&output).unwrap()).as_deref(),
            Some("/usr/bin:/bin")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_running_shell_respects_the_deadline() {
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", "exec sleep 3"]);
        let started = Instant::now();
        let error = capture_login_output(&mut command, Duration::from_millis(100)).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn drains_startup_banners_before_the_shell_exits() {
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", "awk 'BEGIN { for (i = 0; i < 10000; i++) print \"startup banner\" }'; printf '%s' '/usr/bin:/bin'"]);
        let output = capture_login_output(&mut command, Duration::from_secs(2)).unwrap();
        assert!(output.len() > 64 * 1024);
        assert_eq!(
            parse_login_path(std::str::from_utf8(&output).unwrap()).as_deref(),
            Some("/usr/bin:/bin")
        );
    }

    #[test]
    fn merge_puts_login_first_and_dedupes() {
        let merged = merge_paths(
            "/opt/homebrew/bin:/usr/bin:/bin",
            "/usr/bin:/bin:/usr/sbin:/sbin",
        );
        assert_eq!(merged, "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    }

    #[test]
    fn merge_skips_empty_segments() {
        // `PATH` 里的空段 = 当前目录，是安全隐患，必须被丢弃。
        assert_eq!(merge_paths(":/bin::", "/bin:/usr/bin"), "/bin:/usr/bin");
    }

    #[test]
    fn merge_trims_surrounding_space() {
        // 某些 rc 会写成 `export PATH="$PATH: /usr/local/bin"`（多一个空格），
        // 那段目录本身带前导空格是无效路径，去掉空格反而能命中。
        assert_eq!(
            merge_paths("/opt/homebrew/bin", " /usr/bin "),
            "/opt/homebrew/bin:/usr/bin"
        );
    }

    #[test]
    fn merge_with_empty_login_only_cleans_current() {
        assert_eq!(merge_paths("", "/bin:/bin:/usr/bin"), "/bin:/usr/bin");
    }

    #[test]
    fn merge_is_idempotent() {
        let once = merge_paths("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin");
        let twice = merge_paths(&once, "/usr/bin:/bin");
        assert_eq!(once, twice);
    }

    #[test]
    fn parse_ignores_rc_noise() {
        // 真实场景：oh-my-zsh 启动时先打欢迎语，PATH 是最后一行。
        let out = "Welcome to Zsh!\nuser@mac ~ % \n/opt/homebrew/bin:/usr/bin:/bin";
        assert_eq!(
            parse_login_path(out).as_deref(),
            Some("/opt/homebrew/bin:/usr/bin:/bin")
        );
    }

    #[test]
    fn parse_rejects_non_path_output() {
        assert_eq!(parse_login_path(""), None);
        assert_eq!(parse_login_path("Welcome back!\n"), None);
        // 混进一条相对路径的，不是我们想要的 PATH。
        assert_eq!(parse_login_path("node_modules/.bin:/usr/bin"), None);
    }

    #[test]
    fn parse_drops_ansi_styled_noise() {
        // 颜色码是控制字符，含它的一律不认；第二行才是真正的 PATH。
        let out = "\u{1b}[32m/opt/homebrew/bin\u{1b}[0m\n/usr/bin";
        assert_eq!(parse_login_path(out).as_deref(), Some("/usr/bin"));
    }

    #[test]
    fn fallback_dirs_cover_known_locations() {
        let dirs = fallback_dirs(Some("/Users/a"));
        assert!(dirs.contains(&"/opt/homebrew/bin".to_string()));
        assert!(dirs.contains(&"/usr/local/bin".to_string()));
        assert!(dirs.contains(&"/Users/a/.local/bin".to_string()));
        assert!(dirs.contains(&"/Users/a/.cargo/bin".to_string()));
    }

    #[test]
    fn fallback_dirs_without_home_has_no_tilde_entries() {
        let dirs = fallback_dirs(None);
        assert!(dirs.iter().all(|d| d.starts_with('/')));
        assert!(!dirs.iter().any(|d| d.contains(".local")));
        assert!(fallback_dirs(Some("   ")).iter().all(|d| !d.contains("//")));
    }
}
