//! 进程与机器的资源快照，诊断包、白屏现场和定时内存记录共用同一份口径。
//!
//! 只读当前值、不存历史：历史就是日志里按时间排开的那些记录。
//! Windows 取「私有内存」（PrivateUsage）：工作集会把共享页重复算进每个进程，看泄漏要看
//! 私有部分。mac 只有 `ps` 的 RSS 可用，口径偏大，但同一台机器前后对比仍然有效。

use std::sync::OnceLock;
use std::time::{Duration, Instant};

const MB: u64 = 1024 * 1024;

static STARTED: OnceLock<Instant> = OnceLock::new();

/// 记下启动时刻。在 `main` 最开头调一次；「用了多久开始卡」要靠它。
pub fn mark_started() {
    let _ = STARTED.set(Instant::now());
}

/// 已运行时长，如 `3 小时 12 分`。
pub fn uptime_text() -> String {
    STARTED.get().map_or("未知".to_string(), |started| {
        format_uptime(started.elapsed())
    })
}

fn format_uptime(elapsed: Duration) -> String {
    let minutes = elapsed.as_secs() / 60;
    format!("{} 小时 {} 分", minutes / 60, minutes % 60)
}

/// 一行内存摘要。定时记录、白屏现场、诊断包都用它，前后才对得上。
pub fn memory_summary() -> String {
    let app =
        imp::app_memory_bytes().map_or("未知".to_string(), |bytes| format!("{} MB", bytes / MB));
    format!(
        "应用 {app}，{}，整机{}",
        imp::webview_memory(),
        machine_memory()
    )
}

pub use imp::{low_memory, machine_memory, os_version};

/// `root` 的后代里标记为目标的那些进程。PID 会被复用，父子关系可能成环，所以记已访问。
#[cfg(any(windows, test))]
fn descendants(root: u32, processes: &[(u32, u32, bool)]) -> Vec<u32> {
    let mut visited = std::collections::HashSet::from([root]);
    let mut queue = vec![root];
    let mut found = Vec::new();
    while let Some(parent) = queue.pop() {
        for &(pid, ppid, is_target) in processes {
            if ppid == parent && visited.insert(pid) {
                queue.push(pid);
                if is_target {
                    found.push(pid);
                }
            }
        }
    }
    found
}

/// 从 `reg query` 的输出里拼出版本。Win11 的 ProductName 仍写着 Windows 10，
/// 只能按 build 号判断（22000 起是 11）。
#[cfg(any(windows, test))]
fn parse_windows_version(reg_output: &str) -> String {
    let value = |name: &str| {
        reg_output.lines().find_map(|line| {
            let mut fields = line.split_whitespace();
            (fields.next() == Some(name)).then(|| fields.nth(1).map(str::to_string))?
        })
    };
    let Some(build) = value("CurrentBuild") else {
        return "Windows（版本未知）".to_string();
    };
    let major = if build.parse::<u32>().is_ok_and(|b| b >= 22000) {
        "11"
    } else {
        "10"
    };
    let ubr = value("UBR")
        .and_then(|hex| u32::from_str_radix(hex.trim_start_matches("0x"), 16).ok())
        .map_or(String::new(), |ubr| format!(".{ubr}"));
    let display = value("DisplayVersion").map_or(String::new(), |d| format!(" {d}"));
    format!("Windows {major}{display}（build {build}{ubr}）")
}

/// `memory_pressure -Q` 最后一行：`System-wide memory free percentage: 45%`。
#[cfg(any(target_os = "macos", test))]
fn parse_free_percent(output: &str) -> Option<u32> {
    let (_, value) = output.rsplit_once("free percentage:")?;
    value.trim().trim_end_matches('%').parse().ok()
}

#[cfg(windows)]
mod imp {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, CREATE_NO_WINDOW, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use super::MB;

    fn private_bytes(process: HANDLE) -> Option<u64> {
        let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
        let ok = unsafe {
            K32GetProcessMemoryInfo(
                process,
                &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            )
        };
        ok.as_bool().then_some(counters.PrivateUsage as u64)
    }

    fn process_bytes(pid: u32) -> Option<u64> {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let bytes = private_bytes(process);
        let _ = unsafe { CloseHandle(process) };
        bytes
    }

    pub fn app_memory_bytes() -> Option<u64> {
        private_bytes(unsafe { GetCurrentProcess() })
    }

    /// 本进程名下的 WebView2 进程个数与私有内存合计。只认本进程的后代：别的应用也用
    /// WebView2，整机数没有意义。白屏时个数掉到 0 而主进程还活着，就是渲染进程全没了。
    pub fn webview_memory() -> String {
        let Some(pids) = webview_descendants() else {
            return "WebView2 进程查询失败".to_string();
        };
        let bytes: u64 = pids.iter().filter_map(|&pid| process_bytes(pid)).sum();
        format!("WebView2 {} 个进程 {} MB", pids.len(), bytes / MB)
    }

    /// 全部进程的（PID，父 PID，程序名）。
    fn processes() -> Option<Vec<(u32, u32, String)>> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut processes = Vec::new();
        let mut more = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
        while more {
            let len = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            processes.push((
                entry.th32ProcessID,
                entry.th32ParentProcessID,
                String::from_utf16_lossy(&entry.szExeFile[..len]),
            ));
            more = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
        }
        let _ = unsafe { CloseHandle(snapshot) };
        Some(processes)
    }

    fn webview_descendants() -> Option<Vec<u32>> {
        let processes: Vec<_> = processes()?
            .into_iter()
            .map(|(pid, ppid, name)| {
                let webview = name.eq_ignore_ascii_case("msedgewebview2.exe");
                (pid, ppid, webview)
            })
            .collect();
        Some(super::descendants(std::process::id(), &processes))
    }

    fn memory_status() -> windows::core::Result<MEMORYSTATUSEX> {
        let mut status = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        unsafe { GlobalMemoryStatusEx(&mut status) }.map(|()| status)
    }

    /// 「还能分配」算上了页面文件。它见底时程序申请不到内存就会崩，物理内存还剩多少都没用。
    pub fn machine_memory() -> String {
        match memory_status() {
            Ok(s) => format!(
                "共 {} MB，可用 {} MB，还能分配 {} MB",
                s.ullTotalPhys / MB,
                s.ullAvailPhys / MB,
                s.ullAvailPageFile / MB
            ),
            Err(e) => format!("查询失败（{e}）"),
        }
    }

    /// 还能分配的不到 1 GB 时，报出占用最多的三个程序。
    pub fn low_memory() -> Option<String> {
        if memory_status().ok()?.ullAvailPageFile >= 1024 * MB {
            return None;
        }
        let mut top: Vec<(u64, String)> = processes()?
            .into_iter()
            .filter_map(|(pid, _, name)| Some((process_bytes(pid)?, name)))
            .collect();
        top.sort_unstable_by(|a, b| b.cmp(a));
        let top: Vec<String> = top
            .iter()
            .take(3)
            .map(|(bytes, name)| format!("{name} {} MB", bytes / MB))
            .collect();
        Some(format!(
            "{}；占用最多：{}",
            machine_memory(),
            top.join("、")
        ))
    }

    /// 用系统自带的 `reg query` 读版本，与 `diagnostics` 读劫持变量同一做法，不引 winreg。
    pub fn os_version() -> String {
        const KEY: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion";
        match Command::new("reg")
            .args(["query", KEY])
            .creation_flags(CREATE_NO_WINDOW.0)
            .output()
        {
            Ok(output) => super::parse_windows_version(&String::from_utf8_lossy(&output.stdout)),
            Err(e) => format!("Windows（版本查询失败：{e}）"),
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::process::Command;

    /// 用绝对路径：从访达启动的应用 PATH 很短，不能指望它找得到。
    fn run(program: &str, args: &[&str]) -> Option<String> {
        let output = Command::new(program).args(args).output().ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    /// `ps` 输出的单位是 KB。mac 与 Linux 都有它，不必为一个数字写两套系统调用。
    pub fn app_memory_bytes() -> Option<u64> {
        let pid = std::process::id().to_string();
        let kb = run("/bin/ps", &["-o", "rss=", "-p", &pid])?
            .parse::<u64>()
            .ok()?;
        Some(kb * 1024)
    }

    /// mac 的网页内容进程由系统服务拉起，不是本进程的后代，认不出哪个属于我们。
    pub fn webview_memory() -> String {
        "网页进程内存在此平台拿不到".to_string()
    }

    pub fn machine_memory() -> String {
        #[cfg(target_os = "macos")]
        if let Some(bytes) =
            run("/usr/sbin/sysctl", &["-n", "hw.memsize"]).and_then(|text| text.parse::<u64>().ok())
        {
            let free = free_percent().map_or(String::new(), |p| format!("，可用 {p}%"));
            return format!("共 {} MB{free}", bytes / super::MB);
        }
        "未知".to_string()
    }

    #[cfg(target_os = "macos")]
    fn free_percent() -> Option<u32> {
        super::parse_free_percent(&run("/usr/bin/memory_pressure", &["-Q"])?)
    }

    /// 可用内存不到一成。
    pub fn low_memory() -> Option<String> {
        #[cfg(target_os = "macos")]
        if free_percent().is_some_and(|p| p < 10) {
            return Some(machine_memory());
        }
        None
    }

    pub fn os_version() -> String {
        #[cfg(target_os = "macos")]
        if let Some(version) = run("/usr/bin/sw_vers", &["-productVersion"]) {
            return format!("macOS {version}");
        }
        std::env::consts::OS.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descendants_follow_the_whole_tree_and_skip_other_trees() {
        // 100 是本进程；200 是 WebView2 浏览器进程，201/202 是它拉起的渲染进程；
        // 300 是本进程跑的 bash（不是 WebView2）；900 是别的应用的 WebView2。
        let processes = [
            (200, 100, true),
            (201, 200, true),
            (202, 200, true),
            (300, 100, false),
            (900, 1, true),
        ];
        let mut found = descendants(100, &processes);
        found.sort_unstable();
        assert_eq!(found, vec![200, 201, 202]);
    }

    #[test]
    fn descendants_survive_a_parent_cycle() {
        // PID 复用会造出环：不能死循环，也不能把根自己算进去。
        let processes = [(200, 100, true), (100, 200, true)];
        assert_eq!(descendants(100, &processes), vec![200]);
    }

    #[test]
    fn windows_version_uses_build_number_not_product_name() {
        let output =
            "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\r\n    \
            ProductName    REG_SZ    Windows 10 Pro\r\n    \
            CurrentBuild    REG_SZ    26100\r\n    \
            DisplayVersion    REG_SZ    24H2\r\n    \
            UBR    REG_DWORD    0xa1d\r\n";
        assert_eq!(
            parse_windows_version(output),
            "Windows 11 24H2（build 26100.2589）"
        );
    }

    #[test]
    fn windows_version_degrades_when_fields_are_missing() {
        assert_eq!(parse_windows_version(""), "Windows（版本未知）");
        assert_eq!(
            parse_windows_version("    CurrentBuild    REG_SZ    19045\r\n"),
            "Windows 10（build 19045）"
        );
    }

    #[test]
    fn mac_free_percentage_is_parsed() {
        let output = "The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 45%";
        assert_eq!(parse_free_percent(output), Some(45));
        assert_eq!(parse_free_percent(""), None);
    }

    /// 真机读数：系统接口都调得通，不是「查询失败」。CI 只在 Windows 上跑测试。
    #[cfg(windows)]
    #[test]
    fn live_readings_are_available() {
        assert!(imp::app_memory_bytes().is_some_and(|bytes| bytes > 0));
        let webview = imp::webview_memory();
        assert!(
            webview.starts_with("WebView2 ") && webview.ends_with(" MB"),
            "{webview}"
        );
        let os = os_version();
        assert!(os.contains("build "), "{os}");
        let machine = machine_memory();
        assert!(machine.starts_with("共 "), "{machine}");
        println!("{os}；机器 {machine}；{}", memory_summary());
    }

    #[test]
    fn uptime_is_hours_and_minutes() {
        assert_eq!(
            format_uptime(Duration::from_secs(3 * 3600 + 12 * 60 + 59)),
            "3 小时 12 分"
        );
    }
}
