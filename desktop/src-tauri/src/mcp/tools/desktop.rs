//! 电脑操作工具 · 只看不动（规划文档第二期），名字对齐 Claude 桌面应用。
//!
//! 授权只有设置里一个开关加一份「不允许的应用」名单，不弹窗。`request_access`、
//! `list_granted_applications` 保留官方工具名，模型按习惯先调它们不会卡住。
//! 注册宏要求「模块名 = 工具名」，做法同 `browser.rs`。

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::{self, FilterType};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::mcp::desktop::{self, label, App, Rect, Shot};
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
        return Err("用户没有打开 cc-bridge 设置里的「允许 AI 查看电脑上的应用」开关。".into());
    }
    Ok(c.desktop_blocked_apps.clone())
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

    #[test]
    fn small_images_keep_their_size() {
        let shot = Shot {
            image: image::RgbImage::new(800, 600),
            origin: (0, 0),
        };
        assert_eq!(encode(shot, &[]).unwrap().1, 1.0);
    }
}
