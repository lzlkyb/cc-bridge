//! 电脑操作 · 只看不动（规划文档第二期）：列出应用、截窗口和全屏、读界面元素。
//!
//! 只有 Windows 实现（`win` / `uia` / `jab`）；其它平台编译通过，工具返回「暂不支持」。
//! 坐标一律是虚拟桌面的物理像素，第三期点击沿用同一套口径。

use std::path::PathBuf;

use serde::Serialize;

#[cfg(windows)]
mod input;
#[cfg(windows)]
mod jab;
pub mod label;
#[cfg(windows)]
mod native;
#[cfg(windows)]
mod overlay;
pub mod trail;
#[cfg(windows)]
mod uia;
#[cfg(windows)]
mod win;
#[cfg(windows)]
pub use win::{
    app_windows, back_act, capture_screen, capture_window, elements, monitors, open, shown, windows,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub fn right(&self) -> i32 {
        self.x + self.w
    }

    pub fn bottom(&self) -> i32 {
        self.y + self.h
    }

    pub fn intersect(&self, o: &Rect) -> Option<Rect> {
        let (x, y) = (self.x.max(o.x), self.y.max(o.y));
        let (r, b) = (self.right().min(o.right()), self.bottom().min(o.bottom()));
        (r > x && b > y).then_some(Rect {
            x,
            y,
            w: r - x,
            h: b - y,
        })
    }
}

/// 一个应用窗口（一个顶层窗口一条）。`app` 是程序名，「不允许的应用」名单按它匹配。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub window_id: isize,
    pub app: String,
    pub pid: u32,
    pub title: String,
    pub rect: Rect,
    pub minimized: bool,
    /// 权限比 cc-bridge 高（以管理员身份运行）：能截图，但系统不让操作。
    pub elevated: bool,
}

/// 界面元素。`kind` 用各自接口的英文角色名（UIA 的 control type、Java 的 role）。
#[derive(Clone, Debug)]
pub struct Elem {
    pub kind: String,
    pub name: String,
    pub value: String,
    pub rect: Rect,
}

/// 截图：`image` 的左上角对应屏幕上的 `origin`，像素与屏幕物理像素一比一。
pub struct Shot {
    pub image: image::RgbImage,
    pub origin: (i32, i32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Left,
    Right,
    Middle,
}

/// 前台动作。坐标是屏幕物理像素。
#[derive(Clone, Debug)]
pub enum Act {
    Click {
        x: i32,
        y: i32,
        button: Button,
        count: u32,
    },
    Type(String),
    Key {
        combo: String,
        repeat: u32,
    },
    Move {
        x: i32,
        y: i32,
    },
    Drag {
        from: (i32, i32),
        to: (i32, i32),
    },
    /// 在 (x, y) 处滚动，单位是滚轮格数；`dy` 正数向上，`dx` 正数向右。
    Scroll {
        x: i32,
        y: i32,
        dx: i32,
        dy: i32,
    },
    Hold {
        combo: String,
        ms: u64,
    },
    /// 按住 `mods` 做 `act`（如 ctrl + 单击）。
    With {
        mods: String,
        act: Box<Act>,
    },
}

/// 后台动作：Java 程序走 Java Access Bridge，老式 Win32 控件发消息。
#[derive(Clone, Debug)]
pub enum BackAct {
    Click,
    SetText(String),
}

#[cfg(not(windows))]
pub fn back_act(_: &App, _: &Elem, _: BackAct) -> Result<Option<String>, String> {
    Err(UNSUPPORTED.into())
}
/// 没有动作的元素（如 NC 自绘的图标），工具层看到这个错误会改用前台点击。
pub const NO_ACTION: &str = "这个元素没有可执行的动作";

/// 把窗口提到前台依次执行动作，做完还原。返回做成的步数和结果（停下时带原因）。
#[cfg(windows)]
pub fn act(window: isize, acts: &[Act]) -> (usize, Result<(), String>) {
    input::run(window, acts)
}
#[cfg(not(windows))]
pub fn act(_: isize, _: &[Act]) -> (usize, Result<(), String>) {
    (0, Err(UNSUPPORTED.into()))
}

#[cfg(windows)]
pub use input::{parse_combo, session, Session};
#[cfg(not(windows))]
pub fn parse_combo(_: &str) -> Result<Vec<u16>, String> {
    Err(UNSUPPORTED.into())
}
#[cfg(not(windows))]
pub struct Session;
#[cfg(not(windows))]
impl Session {
    pub fn step(&self, _: &Act) -> Result<(), String> {
        Err(UNSUPPORTED.into())
    }
    pub fn pause(&self, _: u64) -> Result<(), String> {
        Err(UNSUPPORTED.into())
    }
    pub fn front(&self) -> isize {
        0
    }
}
#[cfg(not(windows))]
pub fn session<R>(_: isize, _: impl FnOnce(&Session) -> Result<R, String>) -> Result<R, String> {
    Err(UNSUPPORTED.into())
}

/// 退出应用时调用。Java 程序开着弹窗时，桥的 DLL 会让正常退出一直卡到弹窗关掉（实测），这时直接结束本进程。
pub fn exit_if_java_stuck() {
    #[cfg(windows)]
    if jab::busy() {
        use windows::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        let _ = unsafe { TerminateProcess(GetCurrentProcess(), 0) };
    }
}

#[cfg(not(windows))]
const UNSUPPORTED: &str = "电脑操作工具目前只支持 Windows";
#[cfg(not(windows))]
pub fn windows() -> Result<Vec<App>, String> {
    Err(UNSUPPORTED.into())
}
#[cfg(not(windows))]
pub fn app_windows(_: &App) -> Vec<App> {
    vec![]
}
#[cfg(not(windows))]
pub fn shown() -> Vec<(String, Rect)> {
    vec![]
}
#[cfg(not(windows))]
pub fn open(_: &str) -> Result<(), String> {
    Err(UNSUPPORTED.into())
}
#[cfg(not(windows))]
pub fn monitors() -> Result<Vec<Rect>, String> {
    Err(UNSUPPORTED.into())
}
#[cfg(not(windows))]
pub fn capture_window(_: &App) -> Result<Shot, String> {
    Err(UNSUPPORTED.into())
}
#[cfg(not(windows))]
pub fn capture_screen(_: Option<Rect>, _: &[Rect]) -> Result<Shot, String> {
    Err(UNSUPPORTED.into())
}
#[cfg(not(windows))]
pub fn elements(_: &App, _: bool) -> Result<Vec<Elem>, String> {
    Err(UNSUPPORTED.into())
}

pub fn self_exe() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

/// 「不允许的应用」名单匹配（程序名，不分大小写）。cc-bridge 自己固定在名单里，
/// 防止模型看到或改动自己的保护设置。
pub fn blocked(list: &[String], app: &str) -> bool {
    app.eq_ignore_ascii_case(&self_exe()) || list.iter().any(|b| b.eq_ignore_ascii_case(app))
}

/// 按 windowId、程序名（可省 .exe）或窗口标题片段找应用，依次放宽。
pub fn find_app<'a>(apps: &'a [App], query: &str) -> Option<&'a App> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return None;
    }
    apps.iter()
        .find(|a| a.window_id.to_string() == q)
        .or_else(|| {
            apps.iter().find(|a| {
                let n = a.app.to_lowercase();
                n == q || n.trim_end_matches(".exe") == q
            })
        })
        .or_else(|| apps.iter().find(|a| a.title.to_lowercase().contains(&q)))
}

/// Java 程序里算输入类的角色（第零期探针对 NC 实测的取值）。
pub const INPUT_ROLES: &[&str] = &[
    "text",
    "password text",
    "combo box",
    "check box",
    "spin box",
    "formatted text",
    "editbar",
];

/// NC 等 Java 程序的输入框大多没有名字：取同一行、左侧最近的标签当字段名
/// （第零期实测表头表尾 45 个对上 44 个）。
pub fn pair_labels(elems: &mut [Elem]) {
    let labels: Vec<(Rect, String)> = elems
        .iter()
        .filter(|e| e.kind == "label" && !e.name.is_empty())
        .map(|e| {
            (
                e.rect,
                e.name.trim_matches(['*', ':', '：', ' ']).to_string(),
            )
        })
        .collect();
    for e in elems
        .iter_mut()
        .filter(|e| e.name.is_empty() && INPUT_ROLES.contains(&e.kind.as_str()))
    {
        let cy = e.rect.y + e.rect.h / 2;
        let best = labels
            .iter()
            .filter(|(r, _)| {
                (r.y + r.h / 2 - cy).abs() <= e.rect.h / 2 && r.right() <= e.rect.x + 4
            })
            .max_by_key(|(r, _)| r.right());
        if let Some((_, name)) = best {
            e.name = name.clone();
        }
    }
}

/// Java Access Bridge 的开关文件，与 `jabswitch -enable` 写的是同一份，对之后启动的 Java 程序生效。
fn jab_props() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join(".accessibility.properties"))
}

fn is_jab_line(l: &str) -> bool {
    let l = l.trim_start();
    l.starts_with("assistive_technologies") || l.starts_with("screen_magnifier_present")
}

pub fn jab_enabled() -> bool {
    jab_props()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .is_some_and(|s| {
            s.lines().any(|l| {
                l.trim_start().starts_with("assistive_technologies") && l.contains("AccessBridge")
            })
        })
}

pub fn enable_jab() -> Result<(), String> {
    let path = jab_props().ok_or("找不到用户目录")?;
    let old = std::fs::read_to_string(&path).unwrap_or_default();
    let mut lines: Vec<&str> = old.lines().filter(|l| !is_jab_line(l)).collect();
    lines.extend([
        "assistive_technologies=com.sun.java.accessibility.AccessBridge",
        "screen_magnifier_present=true",
    ]);
    std::fs::write(&path, lines.join("\n") + "\n")
        .map_err(|e| format!("写入 {} 失败：{e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(id: isize, exe: &str, title: &str) -> App {
        App {
            window_id: id,
            app: exe.into(),
            pid: 1,
            title: title.into(),
            rect: Rect::default(),
            minimized: false,
            elevated: false,
        }
    }

    fn el(kind: &str, name: &str, x: i32, y: i32, w: i32) -> Elem {
        Elem {
            kind: kind.into(),
            name: name.into(),
            value: String::new(),
            rect: Rect { x, y, w, h: 20 },
        }
    }

    #[test]
    fn find_app_by_id_exe_then_title() {
        let apps = [
            app(7, "EXCEL.EXE", "报表.xlsx"),
            app(9, "UClient.exe", "Yonyou UClient"),
        ];
        assert_eq!(find_app(&apps, "9").unwrap().window_id, 9);
        assert_eq!(find_app(&apps, "excel").unwrap().window_id, 7);
        assert_eq!(find_app(&apps, "uclient.exe").unwrap().window_id, 9);
        assert_eq!(find_app(&apps, "报表").unwrap().window_id, 7);
        assert!(find_app(&apps, "word").is_none());
        assert!(find_app(&apps, " ").is_none());
    }

    #[test]
    fn blocked_ignores_case_and_always_includes_self() {
        let list = vec!["keepass.exe".to_string()];
        assert!(blocked(&list, "KeePass.exe"));
        assert!(!blocked(&list, "excel.exe"));
        assert!(blocked(&[], &self_exe()));
    }

    #[test]
    fn inputs_take_nearest_label_on_the_left() {
        let mut v = vec![
            el("label", "*单据号：", 10, 100, 60),
            el("label", "日期", 200, 100, 40),
            el("text", "", 72, 100, 100),
            el("text", "", 242, 102, 100),
            el("text", "", 72, 160, 100),
        ];
        pair_labels(&mut v);
        assert_eq!(v[2].name, "单据号");
        assert_eq!(v[3].name, "日期");
        assert_eq!(v[4].name, "", "不同行的标签不配");
    }

    #[test]
    fn intersect_clips_and_rejects_disjoint() {
        let a = Rect {
            x: 0,
            y: 0,
            w: 100,
            h: 100,
        };
        assert_eq!(
            a.intersect(&Rect {
                x: 50,
                y: 50,
                w: 100,
                h: 100
            }),
            Some(Rect {
                x: 50,
                y: 50,
                w: 50,
                h: 50
            })
        );
        assert_eq!(
            a.intersect(&Rect {
                x: 100,
                y: 0,
                w: 10,
                h: 10
            }),
            None
        );
    }
}
