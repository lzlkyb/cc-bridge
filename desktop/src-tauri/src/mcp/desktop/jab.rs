//! Java Access Bridge：读 NC 等 Java Swing 程序的界面（UIA 读不到，只有空面板）。
//!
//! 桥的握手和每次调用都走窗口消息，而且 Java 端会反过来向我们的隐藏窗口 SendMessage：
//! 这边不及时泵消息，Java 程序会被卡住。所以放在一条一直跑消息循环的专用线程里，
//! 任务用通道送进来、用线程消息唤醒。不碰 Tauri 主线程（第二期探针已验证互不影响）。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use windows::core::{HSTRING, PCSTR};
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::*;

use super::{Elem, Rect, INPUT_ROLES};

const NOT_ENABLED: &str = "读不到这个 Java 程序的界面元素：Java Access Bridge 可能没启用。\
请用户到 cc-bridge 设置里启用，然后重启该程序";
/// 单个节点只看前 300 个子节点（表格单元格可能上万），整棵树最多走 5000 个。
const MAX_CHILDREN: i32 = 300;
const MAX_NODES: usize = 5000;

/// AccessibleContextInfo（AccessBridgePackages.h），字符串都是定长宽字符数组。
/// 没用到的字段也得留着占位，布局要与 C 结构一致。
#[repr(C)]
#[allow(dead_code)]
struct Info {
    name: [u16; 1024],
    description: [u16; 1024],
    role: [u16; 256],
    role_en: [u16; 256],
    states: [u16; 256],
    states_en: [u16; 256],
    index_in_parent: i32,
    children: i32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    component: i32,
    action: i32,
    selection: i32,
    text: i32,
    interfaces: i32,
}

#[repr(C)]
#[derive(Default)]
#[allow(dead_code)]
struct TextInfo {
    char_count: i32,
    caret: i32,
    index_at_point: i32,
}

fn wstr(s: &[u16]) -> String {
    let n = s.iter().position(|&c| c == 0).unwrap_or(s.len());
    String::from_utf16_lossy(&s[..n])
}

/// 64 位桥：Java 对象句柄是 i64，vmID 是 i32。
struct Api {
    is_java: unsafe extern "C" fn(isize) -> i32,
    root: unsafe extern "C" fn(isize, *mut i32, *mut i64) -> i32,
    info: unsafe extern "C" fn(i32, i64, *mut Info) -> i32,
    child: unsafe extern "C" fn(i32, i64, i32) -> i64,
    release: unsafe extern "C" fn(i32, i64),
    text_info: unsafe extern "C" fn(i32, i64, *mut TextInfo, i32, i32) -> i32,
    text_range: unsafe extern "C" fn(i32, i64, i32, i32, *mut u16, i16) -> i32,
    selection: unsafe extern "C" fn(i32, i64, i32) -> i64,
}

impl Api {
    /// 加载后不再卸载：桥在本线程建了隐藏窗口，卸载会留下悬空的窗口过程。
    /// transmute 的目标类型就是对应字段的类型，不再重复写一遍。
    #[allow(clippy::missing_transmute_annotations)]
    unsafe fn load(dll: &Path) -> Result<Self, String> {
        let lib = LoadLibraryW(&HSTRING::from(dll.as_os_str()))
            .map_err(|e| format!("加载 {} 失败：{e}", dll.display()))?;
        macro_rules! f {
            ($n:literal) => {
                std::mem::transmute(
                    GetProcAddress(lib, PCSTR(concat!($n, "\0").as_ptr()))
                        .ok_or(concat!("Java Access Bridge 缺少函数 ", $n))?,
                )
            };
        }
        let run: unsafe extern "C" fn() = f!("Windows_run");
        run();
        Ok(Api {
            is_java: f!("isJavaWindow"),
            root: f!("getAccessibleContextFromHWND"),
            info: f!("getAccessibleContextInfo"),
            child: f!("getAccessibleChildFromContext"),
            release: f!("releaseJavaObject"),
            text_info: f!("getAccessibleTextInfo"),
            text_range: f!("getAccessibleTextRange"),
            selection: f!("getAccessibleSelectionFromContext"),
        })
    }

    /// 深度优先走显示着的分支（隐藏页签里的控件对「现在屏幕上有什么」没意义），用完的句柄都释放。
    unsafe fn walk(&self, frame: isize, scale: f64) -> Result<Vec<Elem>, String> {
        let (mut vm, mut root) = (0, 0);
        if (self.root)(frame, &mut vm, &mut root) == 0 {
            return Err("取不到 Java 窗口的界面根节点".into());
        }
        let mut info: Info = std::mem::zeroed();
        let (mut out, mut stack, mut visited) = (Vec::new(), vec![(root, 0)], 0);
        let px = |v: i32| (v as f64 * scale).round() as i32;
        while let Some((ac, depth)) = stack.pop() {
            visited += 1;
            if visited <= MAX_NODES && (self.info)(vm, ac, &mut info) != 0 {
                let showing = wstr(&info.states_en).contains("showing");
                if showing || depth < 2 {
                    for i in (0..info.children.min(MAX_CHILDREN)).rev() {
                        let c = (self.child)(vm, ac, i);
                        if c != 0 {
                            stack.push((c, depth + 1));
                        }
                    }
                }
                let kind = wstr(&info.role_en);
                let name = wstr(&info.name).trim().to_string();
                if showing && (!name.is_empty() || INPUT_ROLES.contains(&kind.as_str())) {
                    let value = self.value(vm, ac, &info, &kind);
                    let rect = Rect {
                        x: px(info.x),
                        y: px(info.y),
                        w: px(info.w),
                        h: px(info.h),
                    };
                    out.push(Elem {
                        kind,
                        name,
                        value,
                        rect,
                    });
                }
            }
            (self.release)(vm, ac);
        }
        Ok(out)
    }

    unsafe fn value(&self, vm: i32, ac: i64, info: &Info, kind: &str) -> String {
        match kind {
            // 密码框不读
            "password text" | "label" => String::new(),
            // 下拉框用文字接口读到的不是选中值，要走选择接口（第零期结论 3）
            "combo box" => {
                let s = (self.selection)(vm, ac, 0);
                if s == 0 {
                    return String::new();
                }
                let mut si: Info = std::mem::zeroed();
                let name = if (self.info)(vm, s, &mut si) != 0 {
                    wstr(&si.name)
                } else {
                    String::new()
                };
                (self.release)(vm, s);
                name
            }
            _ if info.text != 0 => {
                let mut ti = TextInfo::default();
                if (self.text_info)(vm, ac, &mut ti, 0, 0) == 0 || ti.char_count <= 0 {
                    return String::new();
                }
                let n = ti.char_count.min(500);
                let mut buf = vec![0u16; n as usize + 1];
                (self.text_range)(vm, ac, 0, n - 1, buf.as_mut_ptr(), buf.len() as i16);
                wstr(&buf)
            }
            _ => String::new(),
        }
    }
}

struct Job {
    dll: PathBuf,
    frame: isize,
    scale: f64,
    reply: Sender<Result<Vec<Elem>, String>>,
}

struct Worker {
    jobs: Sender<Job>,
    thread_id: u32,
}

/// 专用线程正在处理任务。Java 程序的界面线程卡住时（探针实测：NC 打开参照等服务器）桥的调用会一直等，
/// 后来的请求直接报忙，不排在卡住的任务后面干等。
static BUSY: AtomicBool = AtomicBool::new(false);

fn worker() -> &'static Worker {
    static W: OnceLock<Worker> = OnceLock::new();
    W.get_or_init(|| {
        let (jobs, rx) = channel();
        let (tid_tx, tid_rx) = channel();
        std::thread::Builder::new()
            .name("java-access-bridge".into())
            .spawn(move || {
                // 先建好消息队列，否则之前 PostThreadMessage 的唤醒会丢
                let mut m = MSG::default();
                let _ = unsafe { PeekMessageW(&mut m, None, 0, 0, PM_NOREMOVE) };
                let _ = tid_tx.send(unsafe { GetCurrentThreadId() });
                serve(rx);
            })
            .expect("创建 Java Access Bridge 线程失败");
        Worker {
            jobs,
            thread_id: tid_rx.recv().expect("Java Access Bridge 线程启动失败"),
        }
    })
}

/// 读一个 Java 窗口的元素，阻塞到专用线程做完。`scale`：Java 逻辑像素 → 屏幕物理像素。
pub fn read(frame: isize, dll: PathBuf, scale: f64) -> Result<Vec<Elem>, String> {
    if BUSY.load(Ordering::Acquire) {
        return Err("Java 程序正忙：上一次读取还没返回（如 NC 在等服务器），稍后再试".into());
    }
    let w = worker();
    let (reply, rx) = channel();
    w.jobs
        .send(Job {
            dll,
            frame,
            scale,
            reply,
        })
        .map_err(|_| "Java Access Bridge 线程已退出".to_string())?;
    unsafe { PostThreadMessageW(w.thread_id, WM_APP, WPARAM(0), LPARAM(0)) }
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(30)).map_err(|_| {
        "读取 Java 界面超时（30 秒），Java 程序可能正忙（如 NC 在等服务器）".to_string()
    })?
}

fn pump() {
    let mut m = MSG::default();
    unsafe {
        while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}

fn serve(rx: Receiver<Job>) {
    let mut api = None;
    let mut m = MSG::default();
    while unsafe { GetMessageW(&mut m, None, 0, 0) }.as_bool() {
        unsafe {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
        // 不只在 WM_APP 时取：处理上一个任务时泵消息会把后来的唤醒消息吃掉
        while let Ok(job) = rx.try_recv() {
            BUSY.store(true, Ordering::Release);
            let _ = job.reply.send(handle(&mut api, &job));
            BUSY.store(false, Ordering::Release);
        }
    }
}

fn handle(api: &mut Option<Api>, job: &Job) -> Result<Vec<Elem>, String> {
    if api.is_none() {
        *api = Some(unsafe { Api::load(&job.dll) }?);
    }
    let a = api.as_ref().expect("刚加载");
    // 刚加载时要泵一会儿消息等 Java 端回应握手（探针实测约 1.5 秒），之后 isJavaWindow 才认得出
    let deadline = Instant::now() + Duration::from_secs(3);
    while unsafe { (a.is_java)(job.frame) } == 0 {
        if Instant::now() > deadline {
            return Err(NOT_ENABLED.into());
        }
        pump();
        std::thread::sleep(Duration::from_millis(20));
    }
    unsafe { a.walk(job.frame, job.scale) }
}
