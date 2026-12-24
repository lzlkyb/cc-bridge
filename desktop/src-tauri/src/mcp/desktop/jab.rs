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

use super::{win, BackAct, Elem, Rect, Tables, INPUT_ROLES, NO_ACTION};

const NOT_ENABLED: &str = "读不到这个 Java 程序的界面元素：可能是它开着弹窗或在等服务器，\
先截图看看；都不是的话多半是 Java Access Bridge 没启用，请用户到 cc-bridge 设置里启用，然后重启该程序";
/// 单个节点只看前 300 个子节点（表格单元格可能上万），整棵树最多走 5000 个。
const MAX_CHILDREN: i32 = 300;
const MAX_NODES: usize = 5000;
/// 一个表格最多读多少行、多少格（NC 实测读一格约 1.6 毫秒）。
const MAX_ROWS: i32 = 50;
const MAX_CELLS: i32 = 1500;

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

/// AccessibleTableInfo / AccessibleTableCellInfo。
#[repr(C)]
#[derive(Default)]
struct TableInfo {
    caption: i64,
    summary: i64,
    rows: i32,
    cols: i32,
    ctx: i64,
    table: i64,
}

#[repr(C)]
#[derive(Default)]
#[allow(dead_code)]
struct CellInfo {
    ctx: i64,
    index: i32,
    row: i32,
    col: i32,
    row_extent: i32,
    col_extent: i32,
    selected: u8,
}

/// 一列：列名，和列中心的屏幕 x（滚到看不见时没有）。
type Column = (String, Option<i32>);

struct Row {
    /// 从 1 起
    number: i32,
    /// 行中心的屏幕 y（滚到看不见时没有）
    y: Option<i32>,
    selected: bool,
    cells: Vec<String>,
}

/// 读出来的一个表格。
struct Grid {
    total: i32,
    heads: Vec<Column>,
    rows: Vec<Row>,
    /// 自己没有表头（NC 的合计行），`heads` 沿用的上一个表格的
    headless: bool,
}

impl Grid {
    /// 空的合计行返回 None，不值得列。
    fn text(&self) -> Option<String> {
        let text = render_table(self.total, &self.heads, &self.rows);
        if !self.headless {
            return Some(text);
        }
        let blank = self
            .rows
            .iter()
            .all(|r| r.cells.iter().all(|c| c.is_empty()));
        (!blank).then(|| format!("没有表头，列按上一个表格（多半是合计行）：{text}"))
    }
}

/// 把表格排成按行的文字。整列都空的列只在最后列名字，省 token。
fn render_table(total: i32, heads: &[Column], rows: &[Row]) -> String {
    let at = |p: Option<i32>| p.map(|v| format!("@{v}")).unwrap_or_default();
    let head = |c: usize| format!("{}{}", heads[c].0, at(heads[c].1));
    let (used, empty): (Vec<usize>, Vec<usize>) = (0..heads.len())
        .partition(|&c| rows.is_empty() || rows.iter().any(|r| !r.cells[c].is_empty()));
    let join = |v: &[usize], f: &dyn Fn(usize) -> String| {
        v.iter().map(|&c| f(c)).collect::<Vec<_>>().join(" | ")
    };
    let range = match (rows.first(), rows.last()) {
        (Some(a), Some(b)) => format!("，列出第 {}–{} 行", a.number, b.number),
        _ => String::new(),
    };
    let mut out = format!(
        "共 {total} 行 {} 列{range}
行 | {}",
        heads.len(),
        join(&used, &head)
    );
    for r in rows {
        out += &format!(
            "
{}{}{} | {}",
            r.number,
            at(r.y),
            if r.selected { " *" } else { "" },
            join(&used, &|c| r.cells[c].clone())
        );
    }
    if !empty.is_empty() {
        out += &format!(
            "
这几行里为空的列：{}",
            join(&empty, &head)
        );
    }
    out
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

/// 单元格文字：去掉换行和分隔符，过长截断。
fn clean(s: &str) -> String {
    s.trim()
        .replace(['\r', '\n', '|'], " ")
        .chars()
        .take(60)
        .collect()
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
    table_info: unsafe extern "C" fn(i32, i64, *mut TableInfo) -> i32,
    cell_info: unsafe extern "C" fn(i32, i64, i32, i32, *mut CellInfo) -> i32,
    column_header: unsafe extern "C" fn(i32, i64, *mut TableInfo) -> i32,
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
            table_info: f!("getAccessibleTableInfo"),
            cell_info: f!("getAccessibleTableCellInfo"),
            column_header: f!("getAccessibleTableColumnHeader"),
        })
    }

    /// 深度优先走显示着的分支（隐藏页签里的控件对「现在屏幕上有什么」没意义），用完的句柄都释放。
    /// `target`：要动手的元素（类型 + 屏幕位置），找到就把句柄留在 `found` 里。
    /// `tables`：表格要不要连内容一起读（比较慢，只在要给模型看时读）。
    unsafe fn walk(
        &self,
        frame: isize,
        scale: f64,
        target: Option<(&str, Rect)>,
        tables: Tables,
        found: &mut Found,
    ) -> Result<Vec<Elem>, String> {
        let (mut vm, mut root) = (0, 0);
        if (self.root)(frame, &mut vm, &mut root) == 0 {
            return Err("取不到 Java 窗口的界面根节点".into());
        }
        found.vm = vm;
        let mut info: Info = std::mem::zeroed();
        let (mut out, mut stack, mut visited) = (Vec::new(), vec![(root, 0, None)], 0);
        // 合计行是紧跟在主表后面的另一个表格，没有表头，沿用主表的列
        let mut heads: Vec<Column> = vec![];
        // 已经列出的表格：在 out 里的下标、表格顶部 y、内容
        let mut grids: Vec<(usize, i32, Grid)> = vec![];
        // 副屏缩放与主屏不同时，Java 报的坐标不能从主屏原点整体放大，要以窗口左上角为准
        let (mut dx, mut dy) = (0.0, 0.0);
        if let Some((left, top)) = win::off_primary(HWND(frame)) {
            if (self.info)(vm, root, &mut info) != 0 {
                dx = left as f64 - info.x as f64 * scale;
                dy = top as f64 - info.y as f64 * scale;
            }
        }
        let px = |v: i32| (v as f64 * scale).round() as i32;
        let at = |v: f64, d: f64| (v * scale + d).round() as i32;
        while let Some((ac, depth, view)) = stack.pop() {
            visited += 1;
            let mut keep = false;
            if visited <= MAX_NODES && (self.info)(vm, ac, &mut info) != 0 {
                let states = wstr(&info.states_en);
                let showing = states.contains("showing");
                let kind = wstr(&info.role_en);
                let name = wstr(&info.name).trim().to_string();
                let mut rect = Rect {
                    x: at(info.x as f64, dx),
                    y: at(info.y as f64, dy),
                    w: px(info.w),
                    h: px(info.h),
                };
                // 表格的子节点是单元格，没有坐标也没有 showing 状态，要走表格接口
                if kind != "table" && (showing || depth < 2) {
                    let view = if kind == "viewport" { Some(rect) } else { view };
                    for i in (0..info.children.min(MAX_CHILDREN)).rev() {
                        let c = (self.child)(vm, ac, i);
                        if c != 0 {
                            stack.push((c, depth + 1, view));
                        }
                    }
                }
                if let (Some((tk, tr)), true) = (target, showing) {
                    if found.hit == 0 && kind == tk && rect == tr {
                        (found.hit, found.editable, keep) = (ac, states.contains("editable"), true);
                    } else if found.other == 0 && kind == "text" && states.contains("editable") {
                        (found.other, keep) = (ac, true);
                    }
                }
                let table = if tables != Tables::Skip && showing && kind == "table" {
                    let view = view.unwrap_or(rect);
                    let (top, narrow) = (rect.y, (rect.w as f64) < 80.0 * scale);
                    let grid = self.table(vm, ac, rect, view, tables, |v| at(v, dx), &mut heads);
                    // 空表高度是 0，留 1 像素才不会被当成不在屏幕上
                    rect.h = rect.h.max(1);
                    rect = rect.intersect(&view).unwrap_or(rect);
                    match grid {
                        // 主表左侧单独的行号列：不列出，但 NC 的选中状态记在它上面，要标回主表
                        Some(n) if narrow && n.heads.len() == 1 => {
                            let main = grids
                                .iter_mut()
                                .find(|(_, y, g)| *y == top && g.total == n.total);
                            if let Some((i, _, g)) = main {
                                for r in &mut g.rows {
                                    r.selected |=
                                        n.rows.iter().any(|s| s.selected && s.number == r.number);
                                }
                                let e: &mut Elem = &mut out[*i];
                                e.value = g.text().unwrap_or_default();
                            }
                            None
                        }
                        Some(g) => {
                            let text = g.text();
                            if text.is_some() {
                                grids.push((out.len(), top, g));
                            }
                            text
                        }
                        None => None,
                    }
                } else {
                    None
                };
                if showing
                    && (!name.is_empty() || table.is_some() || INPUT_ROLES.contains(&kind.as_str()))
                {
                    let value = table.unwrap_or_else(|| self.value(vm, ac, &info, &kind));
                    out.push(Elem {
                        state: state(&kind, &states),
                        chrome: false,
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

    /// 读一个表格。`rect` 是整个表格（可能远大于屏幕），`view` 是看得见的那块。
    #[allow(clippy::too_many_arguments)]
    unsafe fn table(
        &self,
        vm: i32,
        ac: i64,
        rect: Rect,
        view: Rect,
        tables: Tables,
        to_x: impl Fn(f64) -> i32,
        last_heads: &mut Vec<Column>,
    ) -> Option<Grid> {
        let release = |t: &TableInfo| {
            for h in [t.caption, t.summary, t.ctx, t.table] {
                if h != 0 {
                    (self.release)(vm, h);
                }
            }
        };
        let mut t = TableInfo::default();
        if (self.table_info)(vm, ac, &mut t) == 0 {
            return None;
        }
        if t.cols <= 0 {
            release(&t);
            return None;
        }
        let mut info: Info = std::mem::zeroed();
        let mut header = TableInfo::default();
        let mut own = vec![];
        if (self.column_header)(vm, ac, &mut header) != 0 {
            for c in 0..header.cols.min(t.cols) {
                let mut cell = CellInfo::default();
                if (self.cell_info)(vm, header.table, 0, c, &mut cell) == 0 || cell.ctx == 0 {
                    continue;
                }
                if (self.info)(vm, cell.ctx, &mut info) != 0 {
                    let x = to_x(info.x as f64 + info.w as f64 / 2.0);
                    let shown = info.w > 0 && (view.x..view.right()).contains(&x);
                    own.push((clean(&wstr(&info.name)), shown.then_some(x)));
                }
                (self.release)(vm, cell.ctx);
            }
            release(&header);
        }
        let headless = own.is_empty();
        let heads = if own.len() == t.cols as usize {
            own
        } else if last_heads.len() == t.cols as usize {
            last_heads.clone()
        } else {
            (1..=t.cols).map(|c| (format!("第{c}列"), None)).collect()
        };
        // 只有一列的多半是行号，不能盖掉主表的列
        if t.cols > 1 {
            *last_heads = heads.clone();
        }
        let row_h = rect.h as f64 / t.rows.max(1) as f64;
        let limit = MAX_ROWS.min((MAX_CELLS / t.cols).max(1));
        // 一次列不完就从屏幕上看得见的第一行开始
        let first = if t.rows <= limit || row_h <= 0.0 {
            0
        } else {
            (((view.y - rect.y) as f64 / row_h) as i32).clamp(0, t.rows - 1)
        };
        let mid = |r: i32| (rect.y as f64 + (r as f64 + 0.5) * row_h).round() as i32;
        let shown = |y: i32| (view.y..view.bottom()).contains(&y);
        let mut range: Vec<i32> = (first..t.rows.min(first + limit)).collect();
        // 位置算不准时可能一行都不在屏幕上，那就照旧全列
        if tables == Tables::Visible && range.iter().any(|&r| shown(mid(r))) {
            range.retain(|&r| shown(mid(r)));
        }
        let rows: Vec<Row> = range
            .into_iter()
            .map(|r| {
                let y = mid(r);
                let mut selected = false;
                let cells = (0..t.cols)
                    .map(|c| {
                        let mut cell = CellInfo::default();
                        if (self.cell_info)(vm, t.table, r, c, &mut cell) == 0 || cell.ctx == 0 {
                            return String::new();
                        }
                        selected |= cell.selected != 0;
                        let text = if (self.info)(vm, cell.ctx, &mut info) == 0 {
                            String::new()
                        } else {
                            self.cell_text(vm, cell.ctx, &info)
                        };
                        (self.release)(vm, cell.ctx);
                        text
                    })
                    .collect();
                Row {
                    number: r + 1,
                    y: shown(y).then_some(y),
                    selected,
                    cells,
                }
            })
            .collect();
        release(&t);
        Some(Grid {
            total: t.rows,
            heads,
            rows,
            headless,
        })
    }

    unsafe fn cell_text(&self, vm: i32, ac: i64, info: &Info) -> String {
        let kind = wstr(&info.role_en);
        if kind == "check box" {
            let on = wstr(&info.states_en).contains("checked");
            return if on { "是" } else { "否" }.into();
        }
        let name = clean(&wstr(&info.name));
        if name.is_empty() {
            clean(&self.value(vm, ac, info, &kind))
        } else {
            name
        }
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

fn state(kind: &str, states: &str) -> String {
    let has = |s: &str| states.split(',').any(|x| x.trim() == s);
    let mut v = vec![];
    match kind {
        "check box" | "radio button" | "toggle button" => v.push(if has("checked") {
            "已勾选"
        } else {
            "未勾选"
        }),
        "page tab" if has("selected") => v.push("当前页签"),
        _ => {}
    }
    if kind != "label" && !has("enabled") {
        v.push("禁用");
    } else if matches!(kind, "text" | "formatted text") && !has("editable") {
        v.push("只读");
    }
    v.join(" ")
}

struct Job {
    dll: PathBuf,
    frame: isize,
    scale: f64,
    /// 动手：目标的类型、屏幕位置和动作。None = 只读元素。
    act: Option<(String, Rect, BackAct)>,
    tables: Tables,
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
pub fn read(frame: isize, dll: PathBuf, scale: f64, tables: Tables) -> Result<Vec<Elem>, String> {
    submit(frame, dll, scale, None, tables).map(|r| r.0)
}

/// 在 Java 窗口里对「类型为 `kind`、位置正好是 `rect`」的元素动手（后台），返回给模型的说明。
pub fn act(
    frame: isize,
    dll: PathBuf,
    scale: f64,
    kind: &str,
    rect: Rect,
    action: BackAct,
) -> Result<String, String> {
    submit(
        frame,
        dll,
        scale,
        Some((kind.to_string(), rect, action)),
        Tables::Skip,
    )
    .map(|r| r.1)
}

fn submit(
    frame: isize,
    dll: PathBuf,
    scale: f64,
    act: Option<(String, Rect, BackAct)>,
    tables: Tables,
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
            tables,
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
    let elems = unsafe { a.walk(job.frame, job.scale, target, job.tables, &mut found) }?;
    let msg = match &job.act {
        None => Ok(String::new()),
        Some(_) if found.hit == 0 => {
            Err("在 Java 界面里没找到这个元素，请重新 app_snapshot".to_string())
        }
        // 找元素要花时间，这期间用户可能在手机上按了停止
        Some(_) if super::trail::stopped() => Err(super::trail::STOPPED.into()),
        Some(_) if job.claimed.swap(true, Ordering::AcqRel) => Err("请求已超时作废".into()),
        Some((kind, _, action)) => unsafe { a.perform(job.frame, &found, kind, action) },
    };
    for h in [found.hit, found.other] {
        if h != 0 {
            unsafe { (a.release)(found.vm, h) };
        }
    }
    msg.map(|m| (elems, m))
}

impl Api {
    unsafe fn perform(
        &self,
        frame: isize,
        f: &Found,
        kind: &str,
        action: &BackAct,
    ) -> Result<String, String> {
        match action {
            BackAct::Click => {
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
                Ok("已在后台点击。".into())
            }
            BackAct::SetText(text) => {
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
                // 只有还停在 Java 程序上才还原；用户自己切走了就不要拉回来
                let now = GetForegroundWindow();
                let root = GetAncestor(HWND(frame), GA_ROOT);
                if now != prev && win::same_program(root, now) {
                    super::input::set_foreground(prev);
                }
                if ok == 0 {
                    return Err("Java 程序拒绝了写入".into());
                }
                let mut info: Info = std::mem::zeroed();
                (self.info)(f.vm, f.hit, &mut info);
                let now = self.value(f.vm, f.hit, &info, kind);
                Ok(format!("已填入，字段现在是「{now}」。"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_text_marks_positions_and_folds_empty_columns() {
        let heads = [
            ("物料".to_string(), Some(100)),
            ("备注".to_string(), Some(200)),
            ("数量".to_string(), None),
        ];
        let row = |number, y, selected, cells: [&str; 3]| Row {
            number,
            y,
            selected,
            cells: cells.map(String::from).to_vec(),
        };
        let rows = [
            row(1, Some(50), true, ["镜片", "", "2"]),
            row(2, None, false, ["镜架", "", ""]),
        ];
        assert_eq!(
            render_table(9, &heads, &rows),
            "共 9 行 3 列，列出第 1–2 行\n行 | 物料@100 | 数量\n\
             1@50 * | 镜片 | 2\n2 | 镜架 | \n这几行里为空的列：备注@200"
        );
        assert_eq!(
            render_table(0, &heads, &[]),
            "共 0 行 3 列\n行 | 物料@100 | 备注@200 | 数量"
        );
        assert_eq!(clean(" a|b\r\nc "), "a b  c");
    }

    #[test]
    fn states_show_what_can_be_done() {
        let on = "enabled,focusable,visible,showing";
        assert_eq!(state("check box", on), "未勾选");
        assert_eq!(state("check box", &format!("{on},checked")), "已勾选");
        assert_eq!(state("page tab", &format!("{on},selected")), "当前页签");
        assert_eq!(state("text", on), "只读");
        assert_eq!(state("text", &format!("{on},editable")), "");
        assert_eq!(state("push button", "visible,showing"), "禁用");
        assert_eq!(state("label", "visible,showing"), "");
    }
}
