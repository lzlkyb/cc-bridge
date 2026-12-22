//! Java Access Bridge：读 NC 等 Java Swing 程序的界面（UIA 读不到，只有空面板）。
//!
//! 桥的握手和每次调用都走窗口消息，而且 Java 端会反过来向我们的隐藏窗口 SendMessage：
//! 这边不及时泵消息，Java 程序会被卡住。所以放在一条一直跑消息循环的专用线程里，
//! 任务用通道送进来、用线程消息唤醒。不碰 Tauri 主线程（第二期探针已验证互不影响）。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use windows::core::{HSTRING, PCSTR};
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::*;

use super::{win, Elem, JavaAct, Rect, INPUT_ROLES, NO_ACTION};

const NOT_ENABLED: &str = "读不到这个 Java 程序的界面元素：可能是它开着弹窗或在等服务器，\
先截图看看；都不是的话多半是 Java Access Bridge 没启用，请用户到 cc-bridge 设置里启用，然后重启该程序";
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

#[repr(C)]
#[derive(Clone, Copy)]
struct ActionInfo {
    name: [u16; 256],
}

/// AccessibleActions / AccessibleActionsToDo。
#[repr(C)]
struct Actions {
    count: i32,
    info: [ActionInfo; 256],
}

#[repr(C)]
struct ToDo {
    count: i32,
    actions: [ActionInfo; 32],
}

/// 遍历时顺带找到的动手目标。句柄留着不释放，动完再释放。
#[derive(Default)]
struct Found {
    vm: i32,
    hit: i64,
    editable: bool,
    /// 另一个可编辑字段：NC 要失焦才把值提交进单据（探针实测），填完把焦点移过去。
    other: i64,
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
    actions: unsafe extern "C" fn(i32, i64, *mut Actions) -> i32,
    do_actions: unsafe extern "C" fn(i32, i64, *mut ToDo, *mut i32) -> i32,
    set_text: unsafe extern "C" fn(i32, i64, *const u16) -> i32,
    focus: unsafe extern "C" fn(i32, i64) -> i32,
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
            actions: f!("getAccessibleActions"),
            do_actions: f!("doAccessibleActions"),
            set_text: f!("setTextContents"),
            focus: f!("requestFocus"),
        })
    }

    /// 深度优先走显示着的分支（隐藏页签里的控件对「现在屏幕上有什么」没意义），用完的句柄都释放。
    /// `target`：要动手的元素（类型 + 屏幕位置），找到就把句柄留在 `found` 里。
    unsafe fn walk(
        &self,
        frame: isize,
        scale: f64,
        target: Option<(&str, Rect)>,
        found: &mut Found,
    ) -> Result<Vec<Elem>, String> {
        let (mut vm, mut root) = (0, 0);
        if (self.root)(frame, &mut vm, &mut root) == 0 {
            return Err("取不到 Java 窗口的界面根节点".into());
        }
        found.vm = vm;
        let mut info: Info = std::mem::zeroed();
        let (mut out, mut stack, mut visited) = (Vec::new(), vec![(root, 0)], 0);
        let px = |v: i32| (v as f64 * scale).round() as i32;
        while let Some((ac, depth)) = stack.pop() {
            visited += 1;
            let mut keep = false;
            if visited <= MAX_NODES && (self.info)(vm, ac, &mut info) != 0 {
                let states = wstr(&info.states_en);
                let showing = states.contains("showing");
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
                let rect = Rect {
                    x: px(info.x),
                    y: px(info.y),
                    w: px(info.w),
                    h: px(info.h),
                };
                if let (Some((tk, tr)), true) = (target, showing) {
                    if found.hit == 0 && kind == tk && rect == tr {
                        (found.hit, found.editable, keep) = (ac, states.contains("editable"), true);
                    } else if found.other == 0 && kind == "text" && states.contains("editable") {
                        (found.other, keep) = (ac, true);
                    }
                }
                if showing && (!name.is_empty() || INPUT_ROLES.contains(&kind.as_str())) {
                    let value = self.value(vm, ac, &info, &kind);
                    out.push(Elem {
                        kind,
                        name,
                        value,
                        rect,
                    });
                }
            }
            if !keep {
                (self.release)(vm, ac);
            }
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
    /// 动手：目标的类型、屏幕位置和动作。None = 只读元素。
    act: Option<(String, Rect, JavaAct)>,
    /// 谁先置位谁说了算：工作线程动手前置位；请求方等超时后置位，没动手的任务就此作废，不会事后突然点下去。
    claimed: Arc<AtomicBool>,
    reply: Sender<Result<(Vec<Elem>, String), String>>,
}

struct Worker {
    jobs: Sender<Job>,
    thread_id: u32,
}

/// 专用线程正在处理任务。Java 程序的界面线程卡住时（探针实测：NC 打开参照等服务器；点开了确认框没人处理）桥的调用会一直等，
/// 后来的请求直接报忙，不排在卡住的任务后面干等。
static BUSY: AtomicBool = AtomicBool::new(false);

pub fn busy() -> bool {
    BUSY.load(Ordering::Acquire)
}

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
    submit(frame, dll, scale, None).map(|r| r.0)
}

/// 在 Java 窗口里对「类型为 `kind`、位置正好是 `rect`」的元素动手（后台），返回给模型的说明。
pub fn act(
    frame: isize,
    dll: PathBuf,
    scale: f64,
    kind: &str,
    rect: Rect,
    action: JavaAct,
) -> Result<String, String> {
    submit(frame, dll, scale, Some((kind.to_string(), rect, action))).map(|r| r.1)
}

fn submit(
    frame: isize,
    dll: PathBuf,
    scale: f64,
    act: Option<(String, Rect, JavaAct)>,
) -> Result<(Vec<Elem>, String), String> {
    if busy() {
        return Err("Java 程序正忙，上一次操作还没返回。可能开着弹窗等人处理：用 list_apps 找到弹窗，app_screenshot 看内容，再用 app_click 按坐标点；也可能在等服务器，稍后再试".into());
    }
    let before = win::java_dialogs(HWND(frame));
    let claimed = Arc::new(AtomicBool::new(false));
    let w = worker();
    let (reply, rx) = channel();
    w.jobs
        .send(Job {
            dll,
            frame,
            scale,
            act,
            claimed: claimed.clone(),
            reply,
        })
        .map_err(|_| "Java Access Bridge 线程已退出".to_string())?;
    unsafe { PostThreadMessageW(w.thread_id, WM_APP, WPARAM(0), LPARAM(0)) }
        .map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(300)) {
            Ok(r) => return r,
            Err(RecvTimeoutError::Disconnected) => {
                return Err("Java Access Bridge 线程已退出".into())
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        // 点开模态窗口时，桥要等窗口关掉才返回（NC 实测），看到新窗口就当点击已完成
        if claimed.load(Ordering::Acquire) {
            let new = win::java_dialogs(HWND(frame))
                .into_iter()
                .find(|h| !before.contains(h));
            if let Some(h) = new {
                return Ok((
                    vec![],
                    format!(
                        "动作已做，弹出了「{}」窗口（windowId {}），不要重复做。窗口关掉之前读不了这个程序的元素：用 app_screenshot 看它的内容，再用 app_click 按坐标点",
                        win::title(h),
                        h.0
                    ),
                ));
            }
        }
    }
    Err(if claimed.swap(true, Ordering::AcqRel) {
        "动作已发出，但 30 秒没等到结果（Java 程序可能在等服务器）。先截图看界面，不要重复操作"
    } else {
        "读取 Java 界面超时（30 秒），没有动手，Java 程序可能正忙（如 NC 在等服务器）"
    }
    .into())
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

/// 泵一会儿消息：焦点转移和提交是异步的（探针：要等 ≥50ms，不等偶尔丢）。
fn pump_for(ms: u64) {
    let end = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < end {
        pump();
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn handle(api: &mut Option<Api>, job: &Job) -> Result<(Vec<Elem>, String), String> {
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
    let mut found = Found::default();
    let target = job.act.as_ref().map(|(k, r, _)| (k.as_str(), *r));
    let elems = unsafe { a.walk(job.frame, job.scale, target, &mut found) }?;
    let msg = match &job.act {
        None => Ok(String::new()),
        Some(_) if found.hit == 0 => {
            Err("在 Java 界面里没找到这个元素，请重新 app_snapshot".to_string())
        }
        Some(_) if job.claimed.swap(true, Ordering::AcqRel) => Err("请求已超时作废".into()),
        Some((kind, _, action)) => unsafe { a.perform(&found, kind, action) },
    };
    for h in [found.hit, found.other] {
        if h != 0 {
            unsafe { (a.release)(found.vm, h) };
        }
    }
    msg.map(|m| (elems, m))
}

impl Api {
    unsafe fn perform(&self, f: &Found, kind: &str, action: &JavaAct) -> Result<String, String> {
        match action {
            JavaAct::Click => {
                let mut acts: Box<Actions> = Box::new(std::mem::zeroed());
                if (self.actions)(f.vm, f.hit, &mut *acts) == 0 || acts.count <= 0 {
                    return Err(NO_ACTION.into());
                }
                let mut todo: Box<ToDo> = Box::new(std::mem::zeroed());
                todo.count = 1;
                todo.actions[0] = acts.info[0];
                let mut failure = -1;
                if (self.do_actions)(f.vm, f.hit, &mut *todo, &mut failure) == 0 {
                    return Err("Java 程序拒绝了这次点击".into());
                }
                Ok("已在后台点击（Java Access Bridge，没动鼠标）。如果弹出了窗口（如 NC 的参照），它会到前台，用 list_apps / app_snapshot 看".into())
            }
            JavaAct::SetText(text) => {
                // 写入接口会无视字段是否可编辑（探针：单据号也写得进去），必须自己拦
                if !f.editable {
                    return Err("这个字段现在不可编辑，没有写入".into());
                }
                // 聚焦会把 Java 程序拉到前台，做完还给用户原来的窗口
                let prev = GetForegroundWindow();
                (self.focus)(f.vm, f.hit);
                pump_for(100);
                let w: Vec<u16> = text.encode_utf16().chain([0]).collect();
                let ok = (self.set_text)(f.vm, f.hit, w.as_ptr());
                if f.other != 0 {
                    (self.focus)(f.vm, f.other);
                }
                pump_for(300);
                if GetForegroundWindow() != prev {
                    super::input::set_foreground(prev);
                }
                if ok == 0 {
                    return Err("Java 程序拒绝了写入".into());
                }
                let mut info: Info = std::mem::zeroed();
                (self.info)(f.vm, f.hit, &mut info);
                let now = self.value(f.vm, f.hit, &info, kind);
                Ok(format!("已在后台填入并提交（Java Access Bridge），字段现在是「{now}」。Java 程序会短暂到前台约半秒，已还原"))
            }
        }
    }
}
