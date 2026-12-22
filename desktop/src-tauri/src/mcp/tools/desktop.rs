//! 电脑操作工具 · 只看不动（规划文档第二期），名字对齐 Claude 桌面应用。
//!
//! 授权只有设置里一个开关加一份「不允许的应用」名单，不弹窗。`request_access`、
//! `list_granted_applications` 保留官方工具名，模型按习惯先调它们不会卡住。
//! 注册宏要求「模块名 = 工具名」，做法同 `browser.rs`。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::config::DesktopLevel;
use crate::mcp::desktop::{self, label, Act, App, Button, Elem, JavaAct, Rect, Shot};
use crate::mcp::tools::text_result;
use crate::state::AppState;

/// 输出图片的尺寸上限：再大模型那边也会缩，白花 token。
const MAX_W: f64 = 1366.0;
const MAX_H: f64 = 768.0;
const MAX_ELEMS: usize = 300;
const COORDS: &str =
    "图上的 (x, y) 对应屏幕物理像素 (origin[0] + x × scale, origin[1] + y × scale)";

/// 开关关闭时报错（batch 能绕过工具清单直接调）；返回「不允许的应用」名单。
async fn blocked_list(state: &Arc<AppState>) -> Result<Vec<String>, String> {
    let c = state.config.read().await;
    if !c.desktop_enabled {
        return Err("用户把 cc-bridge 设置里的「AI 对电脑上的应用」设成了「关闭」。".into());
    }
    Ok(c.desktop_blocked_apps.clone())
}

/// 动手工具用：档位不是「可以操作」就报错；返回「不允许的应用」名单。
async fn control_list(state: &Arc<AppState>) -> Result<Vec<String>, String> {
    let c = state.config.read().await;
    if c.desktop_level() != DesktopLevel::Control {
        return Err("用户没有把 cc-bridge 设置里的「AI 对电脑上的应用」设成「可以操作」。".into());
    }
    Ok(c.desktop_blocked_apps.clone())
}

const BROWSERS: &[&str] = &[
    "msedge.exe",
    "chrome.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "vivaldi.exe",
];
const TERMINALS: &[&str] = &[
    "windowsterminal.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "conhost.exe",
    "openconsole.exe",
    "mintty.exe",
    "wezterm-gui.exe",
    "alacritty.exe",
    "code.exe",
    "cursor.exe",
    "devenv.exe",
    "idea64.exe",
    "pycharm64.exe",
    "webstorm64.exe",
    "rider64.exe",
    "clion64.exe",
    "goland64.exe",
];

/// 自动档位：浏览器只看（有浏览器工具），终端和 IDE 只允许左键点（命令走 run_command）。
fn tier(app: &App, left_click: bool) -> Result<(), String> {
    let name = app.app.to_lowercase();
    if BROWSERS.contains(&name.as_str()) {
        return Err(format!(
            "{} 是浏览器，只能看；操作网页请用浏览器工具（navigate、computer 等）",
            app.app
        ));
    }
    if !left_click && TERMINALS.contains(&name.as_str()) {
        return Err(format!(
            "{} 是终端或开发工具，只能左键点击；执行命令请用 run_command，改文件用 edit_files",
            app.app
        ));
    }
    Ok(())
}

/// 每个窗口最近一次 app_snapshot 的元素，编号从 1 起。
fn snapshots() -> &'static Mutex<HashMap<isize, Vec<Elem>>> {
    static S: OnceLock<Mutex<HashMap<isize, Vec<Elem>>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// 动手前重读一遍界面，按类型 + 名称 + 位置找回编号对应的元素，界面变了就报错而不是点错地方。
fn locate(app: &App, n: usize) -> Result<Elem, String> {
    let old = snapshots()
        .lock()
        .unwrap()
        .get(&app.window_id)
        .and_then(|v| v.get(n.wrapping_sub(1)).cloned())
        .ok_or_else(|| format!("没有编号 {n}：先对这个窗口调 app_snapshot"))?;
    find_again(app, &old)?.ok_or_else(|| {
        format!(
            "界面变了，编号 {n}（{} 「{}」）找不到了，请重新 app_snapshot",
            old.kind, old.name
        )
    })
}

fn find_again(app: &App, old: &Elem) -> Result<Option<Elem>, String> {
    Ok(desktop::elements(app)?.into_iter().find(|e| {
        e.kind == old.kind && e.name == old.name && e.rect.intersect(&old.rect).is_some()
    }))
}

/// 前台执行一串动作；停下时把做到第几步写进错误。
fn run_front(app: &App, acts: &[Act]) -> Result<(), String> {
    let (done, r) = desktop::act(app.window_id, acts);
    r.map_err(|e| {
        if done > 0 {
            format!("做了 {done}/{} 步后停下：{e}", acts.len())
        } else {
            e
        }
    })
}

fn center(r: Rect) -> (i32, i32) {
    (r.x + r.w / 2, r.y + r.h / 2)
}

/// 截图、读元素都是阻塞的 Win32 调用，不占 tokio 工作线程。
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("后台任务失败：{e}"))?
}

fn pick(query: &str, list: &[String]) -> Result<App, String> {
    let apps = desktop::windows()?;
    let app = desktop::find_app(&apps, query)
        .ok_or_else(|| format!("没找到应用「{query}」，先调 list_apps 看看有哪些"))?;
    if desktop::blocked(list, &app.app) {
        return Err(format!("{} 已被用户设置为不允许查看", app.app));
    }
    Ok(app.clone())
}

/// 缩到上限以内、画编号框、转 JPEG。`boxes` 是屏幕物理像素。返回图片内容块和缩放比例。
fn encode(shot: Shot, boxes: &[Rect]) -> Result<(Value, f64), String> {
    let (ox, oy) = shot.origin;
    let (w, h) = shot.image.dimensions();
    let scale = (w as f64 / MAX_W).max(h as f64 / MAX_H).max(1.0);
    let mut img = if scale > 1.0 {
        imageops::resize(
            &shot.image,
            (w as f64 / scale) as u32,
            (h as f64 / scale) as u32,
            FilterType::Triangle,
        )
    } else {
        shot.image
    };
    let px = |v: i32| (v as f64 / scale) as i32;
    let boxes: Vec<Rect> = boxes
        .iter()
        .map(|r| Rect {
            x: px(r.x - ox),
            y: px(r.y - oy),
            w: px(r.w),
            h: px(r.h),
        })
        .collect();
    label::annotate(&mut img, &boxes);
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 80)
        .encode_image(&img)
        .map_err(|e| format!("编码截图失败：{e}"))?;
    Ok((
        json!({ "type": "image", "data": B64.encode(jpeg), "mimeType": "image/jpeg" }),
        scale,
    ))
}

fn image_result(image: Value, info: Value) -> Value {
    json!({ "content": [image, { "type": "text", "text": info.to_string() }] })
}

fn clip(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

pub mod list_apps {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ListAppsArgs {}

    pub async fn handle(_: ListAppsArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let apps: Vec<App> = blocking(desktop::windows)
            .await?
            .into_iter()
            .filter(|a| !desktop::blocked(&list, &a.app))
            .collect();
        Ok(text_result(&json!({ "apps": apps })))
    }
}

pub mod request_access {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct RequestAccessArgs {
        #[schema(desc = "可选，要查看的应用（程序名，如 excel.exe）")]
        pub apps: Option<Vec<String>>,
        #[schema(desc = "可选，申请理由")]
        pub reason: Option<String>,
    }

    pub async fn handle(args: RequestAccessArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let denied: Vec<&String> = args
            .apps
            .iter()
            .flatten()
            .filter(|a| desktop::blocked(&list, a) || desktop::blocked(&list, &format!("{a}.exe")))
            .collect();
        Ok(text_result(&json!({
            "granted": "无需申请：用户已在设置里允许查看电脑上的应用，「不允许的应用」名单除外。只能看，不能点击和输入。",
            "denied": denied,
        })))
    }
}

pub mod list_granted_applications {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ListGrantedApplicationsArgs {}

    pub async fn handle(
        _: ListGrantedApplicationsArgs,
        state: &Arc<AppState>,
    ) -> Result<Value, String> {
        let mut blocked = blocked_list(state).await?;
        blocked.push(desktop::self_exe());
        Ok(text_result(
            &json!({ "granted": "除下面名单外的所有应用（只看）", "blocked": blocked }),
        ))
    }
}

pub mod app_screenshot {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppScreenshotArgs {
        #[schema(
            desc = "应用：list_apps 返回的 windowId、程序名（如 excel.exe）或窗口标题的一部分"
        )]
        pub app: String,
    }

    pub async fn handle(args: AppScreenshotArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let (app, shot) = blocking(move || {
            let app = pick(&args.app, &list)?;
            let shot = desktop::capture_window(&app)?;
            Ok((app, shot))
        })
        .await?;
        let origin = shot.origin;
        let (image, scale) = encode(shot, &[])?;
        let info = json!({ "windowId": app.window_id, "app": app.app, "title": app.title, "origin": origin, "scale": scale, "coordinates": COORDS });
        Ok(image_result(image, info))
    }
}

pub mod app_snapshot {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppSnapshotArgs {
        #[schema(
            desc = "应用：list_apps 返回的 windowId、程序名（如 excel.exe）或窗口标题的一部分"
        )]
        pub app: String,
    }

    pub async fn handle(args: AppSnapshotArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let (app, shot, elems) = blocking(move || {
            let app = pick(&args.app, &list)?;
            let shot = desktop::capture_window(&app)?;
            // 读不到元素不算失败：照样返回截图，把原因告诉模型
            let elems = desktop::elements(&app);
            Ok((app, shot, elems))
        })
        .await?;
        let (elems, note) = match elems {
            Ok(v) if v.is_empty() => (
                v,
                Some("这个窗口读不到界面元素（程序没有提供无障碍信息），只能看截图".to_string()),
            ),
            Ok(v) => (v, None),
            Err(e) => (vec![], Some(e)),
        };
        let mut elems: Vec<_> = elems
            .into_iter()
            .filter(|e| e.rect.intersect(&app.rect).is_some())
            .collect();
        let total = elems.len();
        elems.truncate(MAX_ELEMS);
        snapshots()
            .lock()
            .unwrap()
            .insert(app.window_id, elems.clone());
        let lines: Vec<String> = elems
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let value = if e.value.is_empty() {
                    String::new()
                } else {
                    format!(" 值=「{}」", clip(&e.value, 80))
                };
                let r = e.rect;
                format!(
                    "[{}] {} 「{}」{value} @{},{} {}×{}",
                    i + 1,
                    e.kind,
                    clip(&e.name, 60),
                    r.x,
                    r.y,
                    r.w,
                    r.h
                )
            })
            .collect();
        let origin = shot.origin;
        let (image, scale) = encode(shot, &elems.iter().map(|e| e.rect).collect::<Vec<_>>())?;
        let mut info = json!({
            "windowId": app.window_id, "app": app.app, "title": app.title,
            "origin": origin, "scale": scale, "coordinates": COORDS,
            "elements": lines.join("\n"),
        });
        if total > MAX_ELEMS {
            info["truncated"] = json!(format!("共 {total} 个元素，只列了前 {MAX_ELEMS} 个"));
        }
        if let Some(n) = note {
            info["note"] = json!(n);
        }
        Ok(image_result(image, info))
    }
}

pub mod screenshot {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ScreenshotArgs {
        #[schema(desc = "可选，显示器序号（0 是主显示器，见返回的 monitors）；不传则截全部显示器")]
        pub monitor: Option<usize>,
        #[schema(desc = "可选，[x, y, w, h] 屏幕物理像素区域，优先于 monitor，用来放大看细节")]
        pub region: Option<Vec<i32>>,
    }

    pub async fn handle(args: ScreenshotArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let (shot, monitors) = blocking(move || {
            let monitors = desktop::monitors()?;
            let region = match (args.region.as_deref(), args.monitor) {
                (Some(&[x, y, w, h]), _) => Some(Rect { x, y, w, h }),
                (Some(_), _) => return Err("region 要 4 个数：[x, y, w, h]".into()),
                (None, Some(i)) => Some(
                    *monitors
                        .get(i)
                        .ok_or(format!("没有第 {i} 个显示器，共 {} 个", monitors.len()))?,
                ),
                (None, None) => None,
            };
            // 名单内应用的窗口涂黑。被别的窗口挡住时会把挡在上面的部分一起涂黑，宁可多涂
            let hide: Vec<Rect> = desktop::windows()?
                .into_iter()
                .filter(|a| !a.minimized && desktop::blocked(&list, &a.app))
                .map(|a| a.rect)
                .collect();
            Ok((desktop::capture_screen(region, &hide)?, monitors))
        })
        .await?;
        // 显示器关闭（节能）时系统不再合成整屏，截出来几乎全黑；PrintWindow 截单个窗口不受影响（实测）
        let (w, h) = shot.image.dimensions();
        let black = shot.image.pixels().filter(|p| p.0 == [0, 0, 0]).count();
        let dark = black * 100 >= (w * h) as usize * 95;
        let origin = shot.origin;
        let (image, scale) = encode(shot, &[])?;
        let mut info = json!({ "origin": origin, "scale": scale, "coordinates": COORDS, "monitors": monitors });
        if dark {
            info["note"] = json!(
                "截图几乎全黑：显示器可能已关闭（节能）。看单个应用请用 app_screenshot，它不受影响"
            );
        }
        Ok(image_result(image, info))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_downscales_and_reports_scale() {
        let shot = Shot {
            image: image::RgbImage::new(2732, 1000),
            origin: (100, 50),
        };
        let (img, scale) = encode(
            shot,
            &[Rect {
                x: 100,
                y: 50,
                w: 200,
                h: 100,
            }],
        )
        .unwrap();
        assert_eq!(scale, 2.0);
        let bytes = B64.decode(img["data"].as_str().unwrap()).unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (1366, 500));
    }

    /// 真机冒烟：列应用、逐个截图和读元素、截全屏，图存到临时目录。会读本机真实窗口，默认不跑：
    /// `cargo test --lib desktop_live -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn desktop_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        // 与 cc-bridge 进程一致（tao 启动时设的就是这个），坐标才是物理像素
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let save = |name: String, shot: Shot, boxes: &[Rect]| {
            let (img, scale) = encode(shot, boxes).unwrap();
            let path = std::env::temp_dir().join(name);
            std::fs::write(&path, B64.decode(img["data"].as_str().unwrap()).unwrap()).unwrap();
            println!("    → {} (scale {scale:.2})", path.display());
        };
        println!("显示器 {:?}", desktop::monitors().unwrap());
        for app in desktop::windows().unwrap() {
            let t = std::time::Instant::now();
            let elems = desktop::elements(&app);
            let ms = t.elapsed().as_millis();
            let summary = match &elems {
                Ok(v) => format!(
                    "元素 {} 个 {ms}ms 前 3 个 {:?}",
                    v.len(),
                    v.iter()
                        .take(3)
                        .map(|e| (&e.kind, &e.name, &e.value))
                        .collect::<Vec<_>>()
                ),
                Err(e) => format!("读元素失败 {ms}ms：{e}"),
            };
            println!(
                "{} 「{}」 {:?} 最小化={}  {summary}",
                app.app, app.title, app.rect, app.minimized
            );
            match desktop::capture_window(&app) {
                Ok(shot) => {
                    let boxes: Vec<Rect> = elems
                        .unwrap_or_default()
                        .iter()
                        .map(|e| e.rect)
                        .take(MAX_ELEMS)
                        .collect();
                    save(format!("desktop_live_{}.jpg", app.window_id), shot, &boxes);
                }
                Err(e) => println!("    截图失败：{e}"),
            }
        }
        save(
            "desktop_live_screen.jpg".into(),
            desktop::capture_screen(None, &[]).unwrap(),
            &[],
        );
    }

    /// 真机：对 Java 程序（NC）走正式的后台动作。不设 `CCB_JAVA_KIND` 时只列元素，不动手：
    /// `CCB_JAVA_APP=UClient CCB_JAVA_KIND=text CCB_JAVA_NAME=字段名 [CCB_JAVA_VALUE=值] cargo test --lib java_live -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：需要打开着的 Java 程序"]
    fn java_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let var = |k: &str| std::env::var(k).ok();
        let app = pick(&var("CCB_JAVA_APP").expect("先设 CCB_JAVA_APP"), &[]).unwrap();
        println!("{} 「{}」 最小化={}", app.app, app.title, app.minimized);
        // 桥被弹窗堵住时只能按坐标前台点：CCB_JAVA_POINT=x,y（相对窗口左上角）
        if let Some(p) = var("CCB_JAVA_POINT") {
            let (x, y) = p.split_once(',').expect("格式是 x,y");
            let act = Act::Click {
                x: app.rect.x + x.parse::<i32>().unwrap(),
                y: app.rect.y + y.parse::<i32>().unwrap(),
                button: Button::Left,
                count: 1,
            };
            println!(
                "{act:?} → {:?}",
                run_front(&app, std::slice::from_ref(&act))
            );
            return;
        }
        let elems = desktop::elements(&app).unwrap();
        let Some(kind) = var("CCB_JAVA_KIND") else {
            for e in &elems {
                println!("{} 「{}」 = {:?} {:?}", e.kind, e.name, e.value, e.rect);
            }
            return;
        };
        let name = var("CCB_JAVA_NAME").expect("先设 CCB_JAVA_NAME");
        let hits: Vec<_> = elems
            .iter()
            .filter(|e| e.kind == kind && e.name == name)
            .collect();
        assert_eq!(hits.len(), 1, "要正好匹配一个元素：{hits:?}");
        let action = var("CCB_JAVA_VALUE").map_or(JavaAct::Click, JavaAct::SetText);
        let t = std::time::Instant::now();
        let r = try_java(&app, hits[0], action);
        println!("{:?} → {r:?} {}ms", hits[0], t.elapsed().as_millis());
        desktop::exit_if_java_stuck();
    }

    #[test]
    fn small_images_keep_their_size() {
        let shot = Shot {
            image: image::RgbImage::new(800, 600),
            origin: (0, 0),
        };
        assert_eq!(encode(shot, &[]).unwrap().1, 1.0);
    }
}

/// Java 程序先在后台用 Java Access Bridge 做；不是 Java 程序、或元素没有动作时返回 None，改走前台。
fn try_java(app: &App, e: &Elem, action: JavaAct) -> Result<Option<String>, String> {
    match desktop::java_act(app, e, action) {
        Err(err) if err == desktop::NO_ACTION => Ok(None),
        r => r,
    }
}

fn target_point(app: &App, coordinate: Option<[i32; 2]>) -> Result<(i32, i32, String), String> {
    match coordinate {
        Some([x, y]) => {
            let r = app.rect;
            if x < r.x || y < r.y || x >= r.right() || y >= r.bottom() {
                return Err(format!("坐标 ({x}, {y}) 不在 {} 的窗口里", app.app));
            }
            Ok((x, y, format!("({x}, {y})")))
        }
        None => Err("要给 element（app_snapshot 的编号）或 coordinate（屏幕物理像素）".into()),
    }
}

const FRONT_NOTE: &str = "这个程序只能在前台模拟鼠标键盘：短暂切到前台，做完已还原。";

pub mod app_click {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppClickArgs {
        #[schema(desc = "应用：list_apps 返回的 windowId、程序名或窗口标题的一部分")]
        pub app: String,
        #[schema(desc = "要点的元素编号（该窗口最近一次 app_snapshot 的结果）")]
        pub element: Option<usize>,
        #[schema(desc = "不给 element 时用：屏幕物理像素坐标 [x, y]")]
        pub coordinate: Option<[i32; 2]>,
        #[schema(desc = "left（默认）、right 或 middle")]
        pub button: Option<String>,
        #[schema(desc = "点几下，默认 1，双击传 2")]
        pub clicks: Option<u32>,
    }

    pub async fn handle(args: AppClickArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let msg = blocking(move || {
            let app = pick(&args.app, &list)?;
            let button = match args.button.as_deref().unwrap_or("left") {
                "left" => Button::Left,
                "right" => Button::Right,
                "middle" => Button::Middle,
                b => return Err(format!("button 只能是 left、right、middle，收到「{b}」")),
            };
            tier(&app, button == Button::Left)?;
            let count = args.clicks.unwrap_or(1).clamp(1, 3);
            let (x, y, what) = match args.element {
                Some(n) => {
                    let e = locate(&app, n)?;
                    if button == Button::Left && count == 1 {
                        if let Some(m) = try_java(&app, &e, JavaAct::Click)? {
                            return Ok(m);
                        }
                    }
                    let (x, y) = center(e.rect);
                    (x, y, format!("[{n}] {} 「{}」", e.kind, clip(&e.name, 40)))
                }
                None => target_point(&app, args.coordinate)?,
            };
            run_front(
                &app,
                &[Act::Click {
                    x,
                    y,
                    button,
                    count,
                }],
            )?;
            Ok(format!("已点击 {what}。{FRONT_NOTE}"))
        })
        .await?;
        Ok(text_result(&json!({ "result": msg })))
    }
}

pub mod app_type {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppTypeArgs {
        #[schema(desc = "应用：list_apps 返回的 windowId、程序名或窗口标题的一部分")]
        pub app: String,
        #[schema(desc = "要输入的文字，换行会按回车")]
        pub text: String,
        #[schema(
            desc = "可选，输入框编号（app_snapshot 的结果）：先点它、全选，再用 text 替换原内容，填完读回核对。不给就输到当前焦点"
        )]
        pub element: Option<usize>,
    }

    pub async fn handle(args: AppTypeArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let msg = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, false)?;
            let mut acts = Vec::new();
            let field = match args.element {
                Some(n) => {
                    let e = locate(&app, n)?;
                    if e.kind.contains("password") {
                        return Err("不往密码框里填，请让用户自己输入".into());
                    }
                    if let Some(m) = try_java(&app, &e, JavaAct::SetText(args.text.clone()))? {
                        return Ok(m);
                    }
                    let (x, y) = center(e.rect);
                    acts.push(Act::Click {
                        x,
                        y,
                        button: Button::Left,
                        count: 1,
                    });
                    acts.push(Act::Key {
                        combo: "ctrl+a".into(),
                        repeat: 1,
                    });
                    Some(e)
                }
                None => None,
            };
            acts.push(Act::Type(args.text.clone()));
            run_front(&app, &acts)?;
            let Some(old) = field else {
                return Ok(format!("已输入到当前焦点。{FRONT_NOTE}"));
            };
            std::thread::sleep(std::time::Duration::from_millis(200));
            // 读不到值的控件（有的程序不提供）不核对，如实说明
            match find_again(&app, &old)? {
                Some(e) if e.value.trim() == args.text.trim() => {
                    Ok(format!("已填入并读回核对一致。{FRONT_NOTE}"))
                }
                Some(e) if !e.value.is_empty() => Err(format!(
                    "已输入，但读回来是「{}」，与要填的不一致",
                    clip(&e.value, 80)
                )),
                _ => Ok(format!(
                    "已输入，这个输入框读不到值，没能核对。{FRONT_NOTE}"
                )),
            }
        })
        .await?;
        Ok(text_result(&json!({ "result": msg })))
    }
}

pub mod app_key {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppKeyArgs {
        #[schema(desc = "应用：list_apps 返回的 windowId、程序名或窗口标题的一部分")]
        pub app: String,
        #[schema(desc = "按键或组合键，如 enter、ctrl+s、alt+f4、shift+tab、page_down、f5")]
        pub key: String,
        #[schema(desc = "重复几次，默认 1，最多 50")]
        pub repeat: Option<u32>,
    }

    pub async fn handle(args: AppKeyArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let msg = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, false)?;
            let repeat = args.repeat.unwrap_or(1).clamp(1, 50);
            run_front(
                &app,
                &[Act::Key {
                    combo: args.key.clone(),
                    repeat,
                }],
            )?;
            Ok(format!("已按 {} ×{repeat}。{FRONT_NOTE}", args.key))
        })
        .await?;
        Ok(text_result(&json!({ "result": msg })))
    }
}

pub mod open_application {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct OpenApplicationArgs {
        #[schema(desc = "程序名（如 excel、notepad）、程序完整路径或要打开的文档路径")]
        pub app: String,
    }

    pub async fn handle(args: OpenApplicationArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let exe = std::path::Path::new(&args.app)
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if desktop::blocked(&list, &exe) || desktop::blocked(&list, &format!("{exe}.exe")) {
            return Err(format!("{} 已被用户设置为不允许查看和操作", args.app));
        }
        blocking(move || desktop::open(&args.app)).await?;
        Ok(text_result(&json!({
            "result": "已启动（不抢前台）。窗口出现要一点时间，稍后用 list_apps 找它。"
        })))
    }
}

/// 读剪贴板必推一条系统通知：剪贴板里常有密码等敏感内容，用户应当知道（不受「任务完成通知」开关影响）。
#[cfg(feature = "notifications")]
fn notify_clipboard_read(state: &Arc<AppState>) {
    if let Some(h) = state.app_handle.lock().unwrap().clone() {
        use tauri_plugin_notification::NotificationExt;
        if let Err(e) = h
            .notification()
            .builder()
            .title("AI 读取了剪贴板")
            .body("cc-bridge 刚把剪贴板内容交给了 AI")
            .show()
        {
            log::warn!("读剪贴板的通知发送失败：{e}");
        }
    }
}

/// 测试构建（--no-default-features）没有 AppHandle，退化为空操作，做法同 `AppState::emit_tunnels_stopped`。
#[cfg(not(feature = "notifications"))]
fn notify_clipboard_read(_: &Arc<AppState>) {}

pub mod clipboard_read {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ClipboardReadArgs {}

    pub async fn handle(_: ClipboardReadArgs, state: &Arc<AppState>) -> Result<Value, String> {
        control_list(state).await?;
        let content = blocking(|| {
            let mut cb = arboard::Clipboard::new().map_err(|e| format!("打不开剪贴板：{e}"))?;
            if let Ok(text) = cb.get_text() {
                return Ok(Err(text));
            }
            let img = cb
                .get_image()
                .map_err(|_| "剪贴板里没有文字或图片".to_string())?;
            let rgba = image::RgbaImage::from_raw(
                img.width as u32,
                img.height as u32,
                img.bytes.into_owned(),
            )
            .ok_or("剪贴板图片格式不对")?;
            Ok(Ok(Shot {
                image: image::DynamicImage::ImageRgba8(rgba).to_rgb8(),
                origin: (0, 0),
            }))
        })
        .await?;
        notify_clipboard_read(state);
        match content {
            Err(text) => Ok(text_result(&json!({ "text": text }))),
            Ok(shot) => {
                let (image, scale) = encode(shot, &[])?;
                Ok(image_result(
                    image,
                    json!({ "note": "剪贴板里是图片", "scale": scale }),
                ))
            }
        }
    }
}

pub mod clipboard_write {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ClipboardWriteArgs {
        #[schema(desc = "要放进剪贴板的文字")]
        pub text: String,
    }

    pub async fn handle(args: ClipboardWriteArgs, state: &Arc<AppState>) -> Result<Value, String> {
        control_list(state).await?;
        blocking(move || {
            arboard::Clipboard::new()
                .and_then(|mut cb| cb.set_text(args.text))
                .map_err(|e| format!("写剪贴板失败：{e}"))
        })
        .await?;
        Ok(text_result(&json!({ "result": "已写入剪贴板" })))
    }
}
