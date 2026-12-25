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
use image::imageops;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::config::DesktopLevel;
use crate::mcp::desktop::{
    self, label, trail, Act, App, BackAct, Button, Elem, Rect, Shot, Tables,
};
use crate::mcp::tools::text_result;
use crate::state::AppState;

mod back;
pub use back::{app_batch, app_fill_form};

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
        return Err("用户把 cc-bridge 设置里的「电脑上的应用」设成了「关闭」。".into());
    }
    Ok(c.desktop_blocked_apps.clone())
}

async fn can_control(state: &Arc<AppState>) -> bool {
    state.config.read().await.desktop_level() == DesktopLevel::Control
}

/// 动手工具用：档位不是「可以操作」就报错；返回「不允许的应用」名单。
async fn control_list(state: &Arc<AppState>) -> Result<Vec<String>, String> {
    let c = state.config.read().await;
    if c.desktop_level() != DesktopLevel::Control {
        return Err("用户没有把 cc-bridge 设置里的「电脑上的应用」设成「可以操作」。".into());
    }
    // 读锁还没放：手机上的停止要先拿写锁，不会被这里冲掉
    trail::allow();
    Ok(c.desktop_blocked_apps.clone())
}

const BROWSERS: &[&str] = &[
    "msedge.exe",
    "chrome.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "vivaldi.exe",
    "iexplore.exe",
    "chromium.exe",
    "arc.exe",
    "360se.exe",
    "360chrome.exe",
    "360chromex.exe",
    "qqbrowser.exe",
    "sogouexplorer.exe",
    "2345explorer.exe",
];
/// 终端、开发工具，以及能直接运行命令的系统界面（「运行」框、资源管理器地址栏、开始菜单搜索）。
const TERMINALS: &[&str] = &[
    "explorer.exe",
    "searchhost.exe",
    "searchapp.exe",
    "startmenuexperiencehost.exe",
    "powershell_ise.exe",
    "putty.exe",
    "xshell.exe",
    "securecrt.exe",
    "mobaxterm.exe",
    "conemu.exe",
    "conemu64.exe",
    "tabby.exe",
    "hyper.exe",
    "warp.exe",
    "eclipse.exe",
    "windsurf.exe",
    "trae.exe",
    "zed.exe",
    "studio64.exe",
    "phpstorm64.exe",
    "rubymine64.exe",
    "rustrover64.exe",
    "datagrip64.exe",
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

/// 管理员窗口直接报原因。自动档位：浏览器只看（有浏览器工具），终端、IDE 和系统外壳只允许左键点（命令走 run_command）。
fn tier(app: &App, left_click: bool) -> Result<(), String> {
    if app.elevated {
        return Err(format!(
            "{} 是以管理员身份运行的，Windows 不允许 cc-bridge 操作它（可以截图）。\
             请用户改用普通方式打开它，或自己来操作",
            app.app
        ));
    }
    let name = app.app.to_lowercase();
    if BROWSERS.contains(&name.as_str()) {
        return Err(format!(
            "{} 是浏览器，只能看；操作网页请用浏览器工具（navigate、computer 等）",
            app.app
        ));
    }
    if !left_click && TERMINALS.contains(&name.as_str()) {
        return Err(format!(
            "{} 是终端、开发工具或系统界面，只能左键点击；执行命令请用 run_command，改文件用 edit_files",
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
    Ok(best_match(desktop::elements(app, Tables::Skip)?, old))
}

/// 同类型同名里与原位置重叠最多的那个。重叠不到六成就算界面变了：
/// 列表滚了半行时，原位置上可能是相邻行的同名按钮。
fn best_match(mut elems: Vec<Elem>, old: &Elem) -> Option<Elem> {
    best_index(&elems, old).map(|i| elems.swap_remove(i))
}

fn best_index(elems: &[Elem], old: &Elem) -> Option<usize> {
    let area = |r: Rect| r.w as i64 * r.h as i64;
    elems
        .iter()
        .enumerate()
        .filter(|(_, e)| e.kind == old.kind && e.name == old.name)
        .filter_map(|(i, e)| Some((area(e.rect.intersect(&old.rect)?), i)))
        .max_by_key(|(n, _)| *n)
        .filter(|(n, _)| n * 10 >= area(old.rect) * 6)
        .map(|(_, i)| i)
}

/// 给模型看的清单：只留窗口范围里的，去掉标题栏按钮、滚动条，以及与输入框同名的标签。
fn listed(app: &App, elems: Vec<Elem>) -> Vec<Elem> {
    let plain = |s: &str| s.trim_matches(['*', ':', '：', ' ']).to_string();
    let is_label = |e: &Elem| matches!(e.kind.as_str(), "label" | "text") && e.value.is_empty();
    // UIA 的标签叫 text、输入框叫 edit；Java 的标签叫 label、输入框叫 text
    let java = elems.iter().any(|e| e.kind == "label");
    let named: Vec<String> = elems
        .iter()
        .filter(|e| match e.kind.as_str() {
            "text" => java,
            k => k != "label" && (k == "edit" || desktop::INPUT_ROLES.contains(&k)),
        })
        .map(|e| plain(&e.name))
        .collect();
    elems
        .into_iter()
        .filter(|e| {
            let label = is_label(e) && (e.kind == "label" || !java);
            !e.chrome
                && e.rect.intersect(&app.rect).is_some()
                && !(label && named.contains(&plain(&e.name)))
        })
        .collect()
}

/// 读一遍窗口的元素并记下编号。返回元素和截断前的总数。
fn snapshot(app: &App, tables: Tables) -> Result<(Vec<Elem>, usize), String> {
    let mut elems = listed(app, desktop::elements(app, tables)?);
    let total = elems.len();
    elems.truncate(MAX_ELEMS);
    let mut all = snapshots().lock().unwrap();
    all.insert(app.window_id, elems.clone());
    Ok((elems, total))
}

/// 只找名称、内容里有 `word`（小写）的元素，返回它们的编号和元素总数。其它元素也记下编号，之后照样能比较变化。
fn search(app: &App, tables: Tables, word: &str) -> Result<(Vec<(usize, Elem)>, usize), String> {
    let fresh = listed(app, desktop::elements(app, tables)?);
    let total = fresh.len();
    let mut all = snapshots().lock().unwrap();
    let known = all.entry(app.window_id).or_default();
    let hits = renumber(known, fresh)
        .into_iter()
        .filter_map(|i| Some((i + 1, matching(&known[i], word)?)))
        .take(MAX_ELEMS)
        .collect();
    Ok((hits, total))
}

/// 把刚读到的元素并进已有编号：还在的用原编号，新的排后面，不见的以后不会再匹配上。返回每个元素的位置。
fn renumber(known: &mut Vec<Elem>, fresh: Vec<Elem>) -> Vec<usize> {
    let mut seen = vec![false; known.len()];
    let mut at = vec![];
    for e in fresh {
        match best_index(&known[..seen.len()], &e).filter(|&i| !seen[i]) {
            Some(i) => {
                seen[i] = true;
                known[i] = e;
                at.push(i);
            }
            None => {
                at.push(known.len());
                known.push(e);
            }
        }
    }
    for (e, _) in known.iter_mut().zip(seen).filter(|(_, seen)| !seen) {
        e.rect.w = 0;
    }
    at
}

/// 元素里有没有这个词。表格只留说明、列名和有这个词的行。
fn matching(e: &Elem, word: &str) -> Option<Elem> {
    let has = |s: &str| s.to_lowercase().contains(word);
    if !has(&e.name) && !has(&e.value) && e.kind != word {
        return None;
    }
    let mut e = e.clone();
    if e.kind == "table" {
        let rows = e.value.lines().enumerate();
        let kept: Vec<&str> = rows
            .filter(|(i, l)| *i < 2 || has(l))
            .map(|(_, l)| l)
            .collect();
        e.value = kept.join("\n");
    }
    Some(e)
}

fn lines(elems: &[Elem], coordinates: bool) -> String {
    let one = |(i, e)| element_line(i + 1, e, coordinates);
    elems
        .iter()
        .enumerate()
        .map(one)
        .collect::<Vec<_>>()
        .join("\n")
}

fn window_ids(app: &App) -> Vec<isize> {
    let all = desktop::app_windows(app);
    all.iter().map(|w| w.window_id).collect()
}

/// 这个程序在 `before` 之后新弹出的窗口。
fn new_windows(app: &App, before: &[isize]) -> Vec<App> {
    let mut all = desktop::app_windows(app);
    all.retain(|w| !before.contains(&w.window_id));
    all
}

/// 等 Java 程序空出来最多几秒，给客户端约 60 秒的限制留余地。
const JAVA_WAIT: f64 = 25.0;

/// Java 程序点下按钮后常要等服务器几秒（如 NC），期间界面没变化、弹窗也还没出来。
/// 等到它空出来，最多 `secs` 秒；到时间还在忙返回 false。`windows`：动手前已有的窗口。
fn wait_java(app: &App, windows: &[isize], secs: f64) -> bool {
    use std::time::{Duration, Instant};
    if !desktop::is_java(app) {
        return true;
    }
    if desktop::java_busy() {
        return !new_windows(app, windows).is_empty();
    }
    // 界面线程空出来之前，读元素不会返回；读成读不成都说明不忙了
    let (tx, rx) = std::sync::mpsc::channel();
    let target = app.clone();
    std::thread::spawn(move || tx.send(desktop::elements(&target, Tables::Skip).is_ok()));
    let mut end = Instant::now() + Duration::from_secs_f64(secs);
    let mut popup = false;
    while Instant::now() < end {
        if rx.recv_timeout(Duration::from_millis(100)).is_ok() {
            return true;
        }
        if !popup && !new_windows(app, windows).is_empty() {
            popup = true;
            end = end.min(Instant::now() + Duration::from_secs(1));
        }
    }
    popup
}

/// 变化超过这么多处就不逐条列，让模型重新读一遍更清楚。
const MAX_CHANGES: usize = 40;

/// 操作后只把变了的元素告诉模型，省掉一次 app_snapshot。没读过元素的窗口没有基准，不比较。
fn element_changes(app: &App) -> String {
    let Some(old) = snapshots().lock().unwrap().get(&app.window_id).cloned() else {
        return String::new();
    };
    let read = || desktop::elements(app, Tables::Visible).map(|v| listed(app, v));
    let Ok(mut fresh) = read() else {
        return String::new();
    };
    // NC 查询完，页脚先刷出条数、表格的行后到：Java 程序要等两次读到的一样才算数，
    // 界面变了而表格还是空的就多等一会儿。单据上常有本来就空的表格，不能等太久
    if desktop::is_java(app) {
        let start = std::time::Instant::now();
        let past = |ms| start.elapsed() >= std::time::Duration::from_millis(ms);
        loop {
            std::thread::sleep(std::time::Duration::from_millis(200));
            let Ok(again) = read() else { break };
            let empty = again
                .iter()
                .any(|e| e.kind == "table" && e.value.starts_with("共 0 行"));
            let same = again == fresh && (!empty || again == old || past(1200));
            fresh = again;
            if same || past(3000) {
                break;
            }
        }
    }
    match merge(old, fresh.clone()) {
        Some((_, lines)) if lines.is_empty() => String::new(),
        Some((now, lines)) => {
            snapshots().lock().unwrap().insert(app.window_id, now);
            format!("\n变化的元素（其它编号不变）：\n{}", lines.join("\n"))
        }
        None => {
            fresh.truncate(MAX_ELEMS);
            let text = lines(&fresh, false);
            snapshots().lock().unwrap().insert(app.window_id, fresh);
            format!("\n界面变化较大，现在的元素（编号重新排过）：\n{text}")
        }
    }
}

/// 弹出的窗口里有什么，下一步就能直接按编号操作。用户不让看的程序只说弹了窗。
fn describe_popup(w: &App, list: &[String]) -> String {
    if desktop::blocked(list, &w.app) {
        return format!("\n弹出了 {} 的窗口，用户不允许查看它。", w.app);
    }
    let head = format!(
        "\n弹出了「{}」窗口（windowId {}）",
        clip(&w.title, 60),
        w.window_id
    );
    // 刚出来的窗口可能还没画完
    let mut last = None;
    for _ in 0..8 {
        std::thread::sleep(std::time::Duration::from_millis(80));
        let now = desktop::elements(w, Tables::Skip).ok();
        if now.as_ref().is_some_and(|v| !v.is_empty()) && now == last {
            break;
        }
        last = now;
    }
    match snapshot(w, Tables::Visible) {
        Ok((v, _)) if !v.is_empty() => format!("{head}，里面有：\n{}", lines(&v, false)),
        Ok(_) => format!("{head}，读不到里面的元素，用 app_screenshot 看。"),
        Err(e) => format!("{head}，读不到里面的元素：{e}"),
    }
}

/// 把新读到的元素并进旧编号：还在的编号不变，新出现的排在后面，消失的面积清零（以后不会再匹配上）。
fn merge(mut old: Vec<Elem>, mut fresh: Vec<Elem>) -> Option<(Vec<Elem>, Vec<String>)> {
    // 列表被截断过就分不清哪些是新出现的
    let complete = fresh.len() <= MAX_ELEMS;
    let mut lines = vec![];
    for (i, o) in old.iter_mut().enumerate() {
        if o.rect.w == 0 || o.rect.h == 0 {
            continue;
        }
        let Some(k) = best_index(&fresh, o) else {
            lines.push(format!(
                "[{}] {} 「{}」 不见了",
                i + 1,
                o.kind,
                clip(&o.name, 60)
            ));
            o.rect.w = 0;
            continue;
        };
        let now = fresh.swap_remove(k);
        if now.value != o.value || now.state != o.state {
            lines.push(value_change(i + 1, o, &now));
        }
        *o = now;
    }
    if complete {
        for e in fresh {
            old.push(e);
            lines.push(format!(
                "新出现 {}",
                element_line(old.len(), &old[old.len() - 1], false)
            ));
        }
    }
    (lines.len() <= MAX_CHANGES).then_some((old, lines))
}

fn value_change(n: usize, old: &Elem, now: &Elem) -> String {
    let head = format!("[{n}] {} 「{}」", now.kind, clip(&now.name, 60));
    let state = match (old.state.as_str(), now.state.as_str()) {
        (a, b) if a == b => String::new(),
        (a, "") => format!(" 不再是「{a}」"),
        ("", b) => format!(" 现在是「{b}」"),
        (a, b) => format!(" {a}→{b}"),
    };
    if now.value == old.value {
        return head + &state;
    }
    if now.kind != "table" {
        return format!(
            "{head}{state} 「{}」→「{}」",
            clip(&old.value, 80),
            clip(&now.value, 80)
        );
    }
    let had: Vec<&str> = old.value.lines().collect();
    let rows: Vec<&str> = now.value.lines().filter(|l| !had.contains(l)).collect();
    format!("{head} 变了的行：\n{}", rows.join("\n"))
}

fn element_line(n: usize, e: &Elem, coordinates: bool) -> String {
    let mut s = format!("[{n}] {} 「{}」", e.kind, clip(&e.name, 60));
    if !e.state.is_empty() {
        s += &format!(" {}", e.state);
    }
    if !e.value.is_empty() && e.value != e.name && e.kind != "table" {
        s += &format!(" 值=「{}」", clip(&e.value, 80));
    }
    if coordinates {
        let r = e.rect;
        s += &format!(" @{},{} {}×{}", r.x, r.y, r.w, r.h);
    }
    if !e.value.is_empty() && e.kind == "table" {
        s += &format!("\n{}\n", ditto(&e.value));
    }
    s
}

/// 表格里与上一行相同的格子写成一个引号，省 token。
fn ditto(table: &str) -> String {
    let mut above: Vec<&str> = vec![];
    let mut out = vec![];
    for line in table.lines() {
        let cells: Vec<&str> = line.split(" | ").collect();
        // 前两行是说明和列名；第一格是行号
        let short: Vec<&str> = cells
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let same = out.len() > 2 && i > 0 && c.chars().count() > 1;
                if same && above.get(i) == Some(c) {
                    "\""
                } else {
                    c
                }
            })
            .collect();
        out.push(short.join(" | "));
        above = cells;
    }
    out.join("\n")
}

/// 前台执行一串动作，返回最后一步的核对结果；停下时把做到第几步写进错误。
fn run_front(app: &App, acts: &[Act]) -> Result<&'static str, String> {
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

/// 按面积平均缩小。`imageops::resize` 大窗口要 200 多毫秒；`imageops::thumbnail` 快，
/// 但小号宋体会丢笔画（实测）。
fn shrink_to(img: &image::RgbImage, w: u32, h: u32) -> image::RgbImage {
    // 每个新像素对应哪几个原像素、各占多少（总共约 4096）
    let spans = |from: u32, to: u32| {
        let r = from as f64 / to as f64;
        (0..to).map(move |i| {
            let (a, b) = (i as f64 * r, ((i + 1) as f64 * r).min(from as f64));
            let part = move |p: usize| {
                let len = b.min((p + 1) as f64) - a.max(p as f64);
                (p, (len / r * 4096.0).round() as u32)
            };
            (a as usize..b.ceil() as usize).map(part)
        })
    };
    let row = img.width() as usize * 3;
    let columns: Vec<Vec<_>> = spans(img.width(), w).map(Iterator::collect).collect();
    let mut out = Vec::with_capacity((w * h * 3) as usize);
    let mut line = vec![0u32; row];
    for rows in spans(img.height(), h) {
        line.fill(0);
        for (y, part) in rows {
            for (sum, v) in line.iter_mut().zip(&img.as_raw()[y * row..][..row]) {
                *sum += *v as u32 * part;
            }
        }
        for column in &columns {
            for c in 0..3 {
                let sum: u32 = column.iter().map(|(x, part)| line[x * 3 + c] * part).sum();
                out.push(((sum + (1 << 23)) >> 24).min(255) as u8);
            }
        }
    }
    image::RgbImage::from_raw(w, h, out).unwrap_or_default()
}

/// 缩到上限以内、画编号框、转 JPEG。`boxes` 是屏幕物理像素。返回图片内容块和缩放比例。
fn encode(shot: Shot, boxes: &[Rect]) -> Result<(Value, f64), String> {
    let (ox, oy) = shot.origin;
    let (w, h) = shot.image.dimensions();
    let shrink = (w as f64 / MAX_W).max(h as f64 / MAX_H).max(1.0);
    let mut img = if shrink > 1.0 {
        let small = |v: u32| (v as f64 / shrink) as u32;
        shrink_to(&shot.image, small(w), small(h))
    } else {
        shot.image
    };
    let scale = shrink * shot.zoom;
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

/// 只留屏幕上的一块。
fn crop(shot: Shot, region: [i32; 4]) -> Result<Shot, String> {
    let [x, y, w, h] = region;
    let a = shot
        .area(Rect { x, y, w, h })
        .ok_or("region 不在这个窗口里（用屏幕物理像素）")?;
    let at = shot.on_screen(a);
    let part = imageops::crop_imm(&shot.image, a.x as u32, a.y as u32, a.w as u32, a.h as u32);
    Ok(Shot {
        image: part.to_image(),
        origin: (at.x, at.y),
        ..shot
    })
}

const BLANK: &str = "嵌在窗口里的 Java 界面这次没截到（一片空白），程序本身多半是正常的：用 app_snapshot 读元素，或过一会儿再截";

fn image_result(image: Value, info: Value) -> Value {
    json!({ "content": [image, { "type": "text", "text": info.to_string() }] })
}

fn clip(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

fn app_line(a: &App) -> String {
    let mut s = format!("{} {} 「{}」", a.window_id, a.app, clip(&a.title, 120));
    if a.minimized {
        s += " 最小化";
    }
    if a.elevated {
        s += " 管理员";
    }
    s
}

pub mod list_apps {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ListAppsArgs {}

    pub async fn handle(_: ListAppsArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let mut apps = blocking(desktop::windows).await?;
        apps.retain(|a| !desktop::blocked(&list, &a.app));
        if apps.is_empty() {
            return Ok(json!({ "content": [{ "type": "text", "text": "没有打开的窗口" }] }));
        }
        let lines: Vec<String> = apps.iter().map(app_line).collect();
        Ok(json!({ "content": [{ "type": "text", "text": lines.join("\n") }] }))
    }
}

pub mod request_access {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct RequestAccessArgs {
        #[schema(desc = "Executable names to check, e.g. excel.exe.")]
        pub apps: Option<Vec<String>>,
        #[schema(desc = "Ignored.")]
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
        let granted = if can_control(state).await {
            "无需申请：用户已在设置里允许查看和操作电脑上的应用，「禁止的应用」名单除外。浏览器只能看，终端、开发工具和资源管理器只能左键点击。"
        } else {
            "无需申请：用户已在设置里允许查看电脑上的应用，「禁止的应用」名单除外。只能看，不能点击和输入。"
        };
        Ok(text_result(&json!({
            "granted": granted,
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
        let level = if can_control(state).await {
            "可以操作"
        } else {
            "只看"
        };
        Ok(text_result(&json!({
            "granted": format!("除下面名单外的所有应用（{level}）"),
            "blocked": blocked,
        })))
    }
}

pub mod app_screenshot {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppScreenshotArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(
            desc = "Only this part, sharper and cheaper: [x, y, w, h] in physical screen pixels."
        )]
        pub region: Option<[i32; 4]>,
    }

    pub async fn handle(args: AppScreenshotArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let (app, shot) = blocking(move || {
            let app = pick(&args.app, &list)?;
            let shot = desktop::capture_window(&app)?;
            let shot = match args.region {
                Some(r) => crop(shot, r)?,
                None => shot,
            };
            Ok((app, shot))
        })
        .await?;
        let (origin, blank) = (shot.origin, shot.blank);
        let (image, scale) = encode(shot, &[])?;
        let mut info = json!({ "windowId": app.window_id, "app": app.app, "title": app.title, "origin": origin, "scale": scale, "coordinates": COORDS });
        if blank {
            info["note"] = json!(BLANK);
        }
        Ok(image_result(image, info))
    }
}

pub mod app_snapshot {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppSnapshotArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(
            desc = "Only elements whose name or value contains this (tables: only matching rows). Much shorter on large windows."
        )]
        pub find: Option<String>,
        #[schema(
            desc = "Attach the screenshot with numbered boxes. Default: only when no elements can be read."
        )]
        pub screenshot: Option<bool>,
        #[schema(
            desc = "Append each element's position (physical screen pixels). Default false: act by element number instead."
        )]
        pub coordinates: Option<bool>,
        #[schema(
            desc = "Java tables: also read rows scrolled out of view, up to 50. Default: visible rows only."
        )]
        pub all_rows: Option<bool>,
    }

    pub async fn handle(args: AppSnapshotArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let coordinates = args.coordinates == Some(true);
        let word = args.find.as_deref().map(|s| s.trim().to_lowercase());
        let word = word.filter(|s| !s.is_empty());
        let wanted = word.clone();
        let (app, shot, elems) = blocking(move || {
            let app = pick(&args.app, &list)?;
            if app.minimized {
                return Err(format!(
                    "{} 的窗口已最小化，读到的内容不完整。请用户把它还原（不必放到最前面）",
                    app.app
                ));
            }
            // 卡死的程序截图也截不到，直接说
            desktop::check_alive(&app)?;
            let tables = match args.all_rows {
                Some(true) => Tables::All,
                _ => Tables::Visible,
            };
            // 读不到元素不算失败：改为返回截图，把原因告诉模型
            let elems = match &wanted {
                Some(w) => search(&app, tables, w),
                None => snapshot(&app, tables).map(|(v, n)| ((1..).zip(v).collect(), n)),
            };
            let blind = elems.as_ref().map_or(true, |v| v.1 == 0);
            let shot = (blind || args.screenshot == Some(true))
                .then(|| desktop::capture_window(&app))
                .transpose()?;
            Ok((app, shot, elems))
        })
        .await?;
        let ((elems, total), note) = match elems {
            Ok(v) if v.1 == 0 => (
                v,
                Some("这个窗口读不到界面元素（程序没有提供无障碍信息），只能看截图".to_string()),
            ),
            Ok(v) => {
                let note = word
                    .as_ref()
                    .map(|w| format!("共 {} 个元素，含「{w}」的 {} 个", v.1, v.0.len()));
                (v, note)
            }
            Err(e) => ((vec![], 0), Some(e)),
        };
        let has_table = elems
            .iter()
            .any(|(_, e)| e.kind == "table" && !e.value.is_empty());
        let list: Vec<String> = elems
            .iter()
            .map(|(n, e)| element_line(*n, e, coordinates))
            .collect();
        let mut info = json!({
            "windowId": app.window_id, "app": app.app, "title": app.title,
            "elements": list.join("\n"),
        });
        if total > MAX_ELEMS && word.is_none() {
            info["truncated"] = json!(format!("共 {total} 个元素，只列了前 {MAX_ELEMS} 个"));
        }
        if has_table {
            info["tables"] = json!("列名后的 @ 是屏幕 x，行号后的 @ 是屏幕 y，点某个单元格就用 coordinate [x, y]；没有 @ 的滚出了屏幕。* 是选中的行，\" 表示与上一行相同");
        }
        if let Some(n) = note {
            info["note"] = json!(n);
        }
        let Some(shot) = shot else {
            return Ok(text_result(&info));
        };
        info["origin"] = json!(shot.origin);
        if shot.blank {
            info["picture"] = json!(BLANK);
        }
        // 图上的框按顺序标号；只找部分元素时顺序和编号对不上，就不画
        let boxes: Vec<Rect> = match word {
            Some(_) => vec![],
            None => elems.iter().map(|(_, e)| e.rect).collect(),
        };
        let (image, scale) = encode(shot, &boxes)?;
        info["scale"] = json!(scale);
        info["coordinates"] = json!(COORDS);
        Ok(image_result(image, info))
    }
}

pub mod screenshot {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ScreenshotArgs {
        #[schema(
            desc = "Monitor index, 0 = primary (see the returned monitors). Default: all monitors."
        )]
        pub monitor: Option<usize>,
        #[schema(desc = "[x, y, w, h] in physical screen pixels; takes precedence over monitor.")]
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
            let hide: Vec<Rect> = desktop::shown()
                .into_iter()
                .filter(|(app, _)| desktop::blocked(&list, app))
                .map(|(_, rect)| rect)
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
    fn searching_keeps_numbers_and_only_shows_hits() {
        let el = |kind: &str, name: &str, value: &str, y: i32| Elem {
            kind: kind.into(),
            name: name.into(),
            value: value.into(),
            rect: Rect {
                x: 0,
                y,
                w: 80,
                h: 20,
            },
            ..Default::default()
        };
        let mut known = vec![el("button", "新增", "", 0), el("button", "旧的", "", 30)];
        let table = "共 3 行\n单号 | 客户\n1 | 甲\n2 | 乙\n3 | 甲";
        let fresh = vec![
            el("text", "备注", "甲方", 60),
            el("button", "新增", "", 0),
            el("table", "明细", table, 90),
        ];
        assert_eq!(renumber(&mut known, fresh), [2, 0, 3]);
        assert_eq!(known.len(), 4);
        assert_eq!(known[1].rect.w, 0, "不见了的不能再被点到");
        assert!(matching(&known[0], "甲").is_none());
        assert!(matching(&known[0], "button").is_some());
        assert!(matching(&known[2], "甲").is_some());
        let rows = matching(&known[3], "甲").unwrap().value;
        assert_eq!(rows, "共 3 行\n单号 | 客户\n1 | 甲\n3 | 甲");
        assert_eq!(
            element_line(1, &el("text", "同名", "同名", 0), false),
            "[1] text 「同名」"
        );
    }

    #[test]
    fn shrinking_averages_by_area() {
        let white = image::RgbImage::from_pixel(1602, 982, image::Rgb([255; 3]));
        let out = shrink_to(&white, 1251, 767);
        assert_eq!(out.dimensions(), (1251, 767));
        assert!(out.pixels().all(|p| p.0 == [255; 3]), "纯白不能变灰");
        // 3 个像素缩成 2 个：中间那个一边分一半
        let img = image::RgbImage::from_fn(3, 1, |x, _| image::Rgb([[0, 90, 255][x as usize]; 3]));
        let out = shrink_to(&img, 2, 1);
        assert_eq!([out[(0, 0)][0], out[(1, 0)][0]], [30, 200]);
    }

    #[test]
    fn encode_downscales_and_reports_scale() {
        let mut shot = Shot::new(image::RgbImage::new(2732, 1000), (100, 50));
        shot.zoom = 1.5;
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
        assert_eq!(scale, 3.0, "缩小的倍数乘上程序自己没放大的倍数");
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
            let elems = desktop::elements(&app, Tables::Visible);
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

    /// 真机：走完整的 app_snapshot，打印模型看到的内容：
    /// `CCB_APPS=标题1,标题2 cargo test --lib snapshot_live -- --ignored --nocapture`
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "真机：需要先开好窗口"]
    async fn snapshot_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let (state, _) = crate::mcp::tools::testutil::make_state(|c| c.desktop_enabled = true);
        for app in std::env::var("CCB_APPS").expect("设 CCB_APPS").split(',') {
            let args = serde_json::from_value(json!({ "app": app })).unwrap();
            let t = std::time::Instant::now();
            let r = app_snapshot::handle(args, &state).await;
            let text = r.map(|v| {
                v["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .replace("\\n", "\n")
            });
            println!("【{app}】{}ms", t.elapsed().as_millis());
            println!("{}\n", text.unwrap_or_else(|e| format!("报错：{e}")));
        }
    }

    /// 真机：靶窗口（不感知缩放，和 NC 一样）截图，按图上坐标点按钮，整窗和局部各一次。
    /// 先开靶窗口；按钮在图上的位置靠它的颜色边界不好找，这里由屏幕位置反算后取整，与模型看图取点等价。
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "真机：需要先开靶窗口"]
    async fn screenshot_click_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let (state, _) = crate::mcp::tools::testutil::make_state(|c| {
            c.desktop_enabled = true;
            c.desktop_control = true;
        });
        let title = "CCB-Spike-Target";
        let b = desktop::elements(&pick(title, &[]).unwrap(), Tables::Skip).unwrap();
        let b = b.into_iter().find(|e| e.name == "ClickMe").unwrap().rect;
        for region in [None, Some([b.x - 20, b.y - 20, b.w + 40, b.h + 40])] {
            let args = serde_json::from_value(json!({ "app": title, "region": region })).unwrap();
            let r = app_screenshot::handle(args, &state).await.unwrap();
            let blocks = r["content"].as_array().unwrap();
            let text = blocks.iter().find(|c| c["type"] == "text").unwrap()["text"].as_str();
            let info: Value = serde_json::from_str(text.unwrap()).unwrap();
            let data = blocks.iter().find(|c| c["type"] == "image").unwrap()["data"].as_str();
            let img = B64.decode(data.unwrap()).unwrap();
            let img = image::load_from_memory(&img).unwrap().to_rgb8();
            if let Ok(p) = std::env::var("CCB_SHOT") {
                img.save(format!("{p}-{}.png", region.is_some())).unwrap();
            }
            let (scale, o) = (info["scale"].as_f64().unwrap(), &info["origin"]);
            let on = |v: i32, k: usize| ((v - o[k].as_i64().unwrap() as i32) as f64 / scale) as i32;
            let (x, y) = (on(center(b).0, 0), on(center(b).1, 1));
            println!(
                "图 {:?} scale {scale} origin {o}，按钮在图上 ({x}, {y})",
                img.dimensions()
            );
            let back = |v: i32, k: usize| (o[k].as_f64().unwrap() + v as f64 * scale) as i32;
            let at = [back(x, 0), back(y, 1)];
            let args = serde_json::from_value(json!({ "app": title, "coordinate": at })).unwrap();
            let r = app_click::handle(args, &state).await.unwrap();
            println!("{}", r["content"][0]["text"].as_str().unwrap());
        }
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
        let elems = desktop::elements(&app, Tables::Visible).unwrap();
        let Some(kind) = var("CCB_JAVA_KIND") else {
            for e in &elems {
                println!("{} 「{}」 = {:?} {:?}", e.kind, e.name, e.value, e.rect);
            }
            // 嵌在外壳里的 Java 界面偶尔截成空白：连截 30 次，每次的颜色数应当差不多
            for _ in 0..30 {
                let t = std::time::Instant::now();
                let img = desktop::capture_window(&app).unwrap().image;
                let colors: std::collections::HashSet<_> = img.pixels().step_by(97).collect();
                println!("截图颜色数 {} {}ms", colors.len(), t.elapsed().as_millis());
            }
            return;
        };
        let name = var("CCB_JAVA_NAME").expect("先设 CCB_JAVA_NAME");
        let hits: Vec<_> = elems
            .iter()
            .filter(|e| e.kind == kind && e.name == name)
            .collect();
        assert_eq!(hits.len(), 1, "要正好匹配一个元素：{hits:?}");
        let action = var("CCB_JAVA_VALUE").map_or(BackAct::Click, BackAct::SetText);
        let t = std::time::Instant::now();
        let r = try_back(&app, hits[0], action);
        println!("{:?} → {r:?} {}ms", hits[0], t.elapsed().as_millis());
        desktop::exit_if_java_stuck();
    }

    fn steps(v: Value) -> Result<Vec<Op>, String> {
        plan(&serde_json::from_value::<Vec<computer_batch::BatchStep>>(v).unwrap())
    }

    #[test]
    #[cfg(windows)]
    fn batch_plan_rejects_bad_steps_before_running_anything() {
        let ok = steps(json!([
            { "action": "left_click", "coordinate": [10, 20], "text": "ctrl" },
            { "action": "type", "text": "中文" },
            { "action": "wait_until", "until": "element_appears", "text": "确定" },
            { "action": "left_click" },
            { "action": "scroll", "scroll_direction": "down", "scroll_amount": 3 },
        ]))
        .unwrap();
        assert_eq!(ok.len(), 5);
        for (bad, why) in [
            (json!([{ "action": "fly" }]), "不认识"),
            (
                json!([{ "action": "left_click", "coordinate": [1, 1], "text": "ctrl+v" }]),
                "只能按住",
            ),
            (json!([{ "action": "left_click" }]), "coordinate"),
            (json!([{ "action": "key", "text": "ctrl+中" }]), "按键"),
            (json!([{ "action": "type" }]), "text"),
            (json!([{ "action": "wait", "duration": -1.0 }]), "duration"),
            (
                json!([{ "action": "wait_until", "until": "title_contains" }]),
                "text",
            ),
        ] {
            let e = steps(bad.clone()).unwrap_err();
            assert!(e.starts_with("第 1 步") && e.contains(why), "{bad} → {e}");
        }
        assert!(steps(json!([])).is_err());
    }

    #[test]
    fn terminals_only_get_harmless_steps() {
        let only = |v| steps(v).unwrap().iter().all(Op::ok_in_terminal);
        assert!(only(json!([
            { "action": "left_click", "coordinate": [1, 1] },
            { "action": "wait", "duration": 1 },
        ])));
        assert!(!only(json!([{ "action": "type", "text": "dir" }])));
        assert!(!only(
            json!([{ "action": "right_click", "coordinate": [1, 1] }])
        ));
    }

    #[test]
    fn a_half_scrolled_row_is_not_mistaken_for_the_old_one() {
        let row = |y| Elem {
            kind: "button".into(),
            name: "删除".into(),
            rect: Rect {
                x: 0,
                y,
                w: 50,
                h: 20,
            },
            ..Default::default()
        };
        let hit = |ys: [i32; 2]| best_match(ys.map(row).into(), &row(100)).map(|e| e.rect.y);
        assert_eq!(hit([83, 103]), Some(103), "取重叠最多的，不是第一个");
        assert_eq!(hit([90, 110]), None, "滚了半行，分不清是哪一行");
    }

    #[test]
    fn scripts_are_not_launched() {
        for s in ["D:\\a\\x.BAT", "x.ps1", "D:\\x.cmd. ", "run.vbs"] {
            assert!(is_script(s), "{s}");
        }
        for s in ["excel", "D:\\a\\报表.xlsx", "notepad.exe"] {
            assert!(!is_script(s), "{s}");
        }
    }

    #[test]
    fn stable_ignores_a_blinking_caret_but_not_real_changes() {
        let a = image::RgbImage::new(400, 300);
        let mut caret = a.clone();
        for y in 0..16 {
            caret.put_pixel(5, y, image::Rgb([255; 3]));
        }
        assert!(same_picture(&a, &caret));
        let mut changed = a.clone();
        for (x, y) in (0..40).flat_map(|x| (0..40).map(move |y| (x, y))) {
            changed.put_pixel(x, y, image::Rgb([255; 3]));
        }
        assert!(!same_picture(&a, &changed));
        assert!(!same_picture(&a, &image::RgbImage::new(400, 301)));
    }

    /// 真机：`CCB_COVER=占住前台的窗口脚本.py cargo test --lib typing_live -- --ignored --nocapture`。
    /// 新版记事本处理按键慢：别的窗口在前面时，打完切回去也一个字不能少。
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：会切前台，需要记事本"]
    fn typing_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let file = std::env::temp_dir().join("ccb-typing-live.txt");
        std::fs::write(&file, "").unwrap();
        // 用名字启动：系统默认打开 .txt 的可能是别的程序
        std::process::Command::new("cmd")
            .args(["/c", "start", "", "notepad"])
            .arg(&file)
            .status()
            .unwrap();
        wait_app("ccb-typing-live", &[], &Until::Stable, 15.0).unwrap();
        let app = pick("ccb-typing-live", &[]).unwrap();
        assert!(app.app.eq_ignore_ascii_case("notepad.exe"), "{}", app.app);
        let body = || {
            let all = desktop::elements(&app, Tables::Skip).unwrap();
            all.into_iter().find(|e| e.kind == "edit").unwrap()
        };
        let plain = |s: &str| s.replace("\r\n", "\n").replace('\r', "\n");
        let long = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-end";
        let lines = "2026-12-25\n测试\n第三行";
        let select_all = Act::Key {
            combo: "ctrl+a".into(),
            repeat: 1,
        };
        let mut bad = vec![];
        for covered in [false, true] {
            let mut cover = covered.then(|| {
                let script = std::env::var("CCB_COVER").expect("设 CCB_COVER");
                let c = std::process::Command::new("python")
                    .args([&script, "60"])
                    .spawn()
                    .unwrap();
                std::thread::sleep(std::time::Duration::from_secs(2));
                c
            });
            // 最后两次是选中后打同样的字
            for text in [
                "短",
                lines,
                long,
                "中文输入一二三四五六七八九十",
                lines,
                lines,
            ] {
                let t = std::time::Instant::now();
                let r = run_front(&app, &[select_all.clone(), Act::Type(text.into())]);
                let ms = t.elapsed().as_millis();
                let now = plain(&body().value);
                println!("遮住={covered} {ms}ms {r:?} 读到 {now:?}");
                if now != text || r != Ok("读回核对一致") {
                    bad.push(text);
                }
            }
            let r = fill_field(&app, &body(), "后台填写\n第二行");
            println!("遮住={covered} 按编号填写 {r:?}");
            assert!(r.unwrap().contains("后台"));
            assert_eq!(plain(&body().value), "后台填写\n第二行");
            if let Some(c) = &mut cover {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        // 保存后关标签，免得下次打开记事本又恢复出来
        let key = |k: &str| Act::Key {
            combo: k.into(),
            repeat: 1,
        };
        let _ = run_front(&app, &[key("ctrl+s")]);
        std::thread::sleep(std::time::Duration::from_secs(1));
        let _ = run_front(&app, &[key("ctrl+w")]);
        let _ = std::fs::remove_file(&file);
        assert!(bad.is_empty(), "{bad:?}");
    }

    /// 真机：`CCB_SPIKE_TARGET=...\cc-bridge-spike\target.ps1 cargo test --lib batch_live -- --ignored --nocapture`。
    /// 靶窗口：点按钮、填输入框、等标题；会短暂切前台，跑的时候别动鼠标键盘。
    #[cfg(windows)]
    #[test]
    #[ignore = "真机：会切前台，需要靶窗口脚本"]
    fn batch_live() {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let script = std::env::var("CCB_SPIKE_TARGET").expect("设 CCB_SPIKE_TARGET");
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", &script])
            .spawn()
            .unwrap();
        let title = "CCB-Spike-Target";
        let appeared = wait_app(title, &[], &Until::Stable, 15.0);
        let app = pick(title, &[]).unwrap();
        let elems = desktop::elements(&app, Tables::Visible).unwrap();
        for e in &elems {
            println!("{} 「{}」 = {:?} {:?}", e.kind, e.name, e.value, e.rect);
        }
        let at = |name: &str| {
            let c = center(elems.iter().find(|e| e.name == name).unwrap().rect);
            json!([c.0, c.1])
        };
        let ops = steps(json!([
            { "action": "left_click", "coordinate": at("ClickMe") },
            { "action": "wait_until", "until": "element_appears", "text": "ClickMe" },
            { "action": "left_click" },
            { "action": "triple_click", "coordinate": at("InputBox") },
            { "action": "type", "text": "批量ab" },
            { "action": "left_click_drag", "start_coordinate": at("InputBox"), "coordinate": at("ClickMe") },
            { "action": "scroll", "scroll_direction": "down", "scroll_amount": 1 },
            { "action": "left_click", "coordinate": [0, 0] },
            { "action": "type", "text": "不该执行" },
        ]))
        .unwrap();
        let r = acting(
            &app,
            &[],
            "批量",
            |_| None,
            || run_batch(&app, &ops, &[], true),
        );
        let shift = Act::Key {
            combo: "shift".into(),
            repeat: 1,
        };
        let idle = acting(
            &app,
            &[],
            "按 shift",
            |_| None,
            || run_front(&app, std::slice::from_ref(&shift)),
        );
        let after = desktop::elements(&app, Tables::Visible).unwrap();
        let _ = child.kill();
        let _ = child.wait();
        println!("等窗口：{appeared:?}");
        let ((report, shot), change) = r.unwrap();
        println!("{}\n{change}\n按 shift：{idle:?}", report.lines.join("\n"));
        for e in &after {
            println!("{} 「{}」 = {:?}", e.kind, e.name, e.value);
        }
        assert_eq!(report.done, 7);
        assert!(change.starts_with("画面变了"));
        assert!(idle.unwrap().1.contains("没有变化"));
        assert!(shot.is_some());
        assert!(after.iter().any(|e| e.value == "批量ab"));
    }

    #[test]
    fn changed_finds_small_edits_but_ignores_the_caret() {
        let a = image::RgbImage::new(300, 200);
        let paint = |x: u32, y: u32, w: u32, h: u32| {
            let mut b = a.clone();
            for (i, j) in (x..x + w).flat_map(|i| (y..y + h).map(move |j| (i, j))) {
                b.put_pixel(i, j, image::Rgb([255; 3]));
            }
            b
        };
        let caret = (3, 60);
        let changed = |a: &_, b: &_| super::changed(a, b, caret);
        assert_eq!(changed(&a, &a), None);
        assert_eq!(changed(&a, &paint(50, 60, 2, 20)), None);
        let digit = Rect {
            x: 50,
            y: 60,
            w: 6,
            h: 10,
        };
        assert_eq!(changed(&a, &paint(50, 60, 6, 10)), Some(digit));
        assert!(changed(&a, &image::RgbImage::new(10, 10)).is_some());
    }

    #[test]
    fn merge_keeps_numbers_and_reports_only_what_changed() {
        let el = |kind: &str, name: &str, value: &str, y: i32| Elem {
            kind: kind.into(),
            name: name.into(),
            value: value.into(),
            rect: Rect {
                x: 0,
                y,
                w: 80,
                h: 20,
            },
            ..Default::default()
        };
        let old = vec![
            el("text", "客户", "", 0),
            el("button", "取消", "", 30),
            el("table", "", "行 | 物料\n1 | 镜片", 60),
        ];
        let fresh = vec![
            el("table", "", "行 | 物料\n1 | 镜片\n2 | 镜架", 60),
            el("button", "保存", "", 90),
            el("text", "客户", "甲公司", 0),
        ];
        let (now, lines) = merge(old.clone(), fresh.clone()).unwrap();
        assert_eq!(now.len(), 4);
        assert_eq!(
            (now[0].value.as_str(), now[3].name.as_str()),
            ("甲公司", "保存")
        );
        assert_eq!(
            lines,
            [
                "[1] text 「客户」 「」→「甲公司」",
                "[2] button 「取消」 不见了",
                "[3] table 「」 变了的行：\n2 | 镜架",
                "新出现 [4] button 「保存」",
            ]
        );
        let mut on = el("check box", "启用", "", 0);
        on.state = "已勾选".into();
        let mut off = on.clone();
        off.state = "未勾选".into();
        let (_, l) = merge(vec![off], vec![on]).unwrap();
        assert_eq!(l, ["[1] check box 「启用」 未勾选→已勾选"]);
        // 消失的只报一次，编号也不会再匹配上别的元素
        assert!(merge(now.clone(), fresh).unwrap().1.is_empty());
        assert!(best_match(old, &now[1]).is_none());
        let many = (0..50).map(|i| el("button", "x", "", i * 30)).collect();
        assert!(merge(vec![], many).is_none(), "变化太多就让模型重读");
    }

    #[test]
    fn the_list_skips_window_parts_and_labels_repeated_by_their_field() {
        let app = App {
            window_id: 1,
            app: "a.exe".into(),
            pid: 1,
            title: String::new(),
            rect: Rect {
                x: 0,
                y: 0,
                w: 500,
                h: 500,
            },
            minimized: false,
            elevated: false,
        };
        let el = |kind: &str, name: &str, x: i32| Elem {
            kind: kind.into(),
            name: name.into(),
            rect: Rect {
                x,
                y: 10,
                w: 40,
                h: 20,
            },
            ..Default::default()
        };
        let mut close = el("button", "关闭", 400);
        close.chrome = true;
        let names = |v: Vec<Elem>| -> Vec<String> {
            listed(&app, v)
                .iter()
                .map(|e| format!("{}/{}", e.kind, e.name))
                .collect()
        };
        let v = vec![
            close,
            el("text", "姓名：", 0),
            el("edit", "姓名：", 50),
            el("text", "共 3 条", 100),
            el("button", "远处", 900),
        ];
        assert_eq!(names(v), ["edit/姓名：", "text/共 3 条"]);
        // Java 的输入框叫 text，不能当标签去掉
        let v = vec![
            el("label", "*单据号", 0),
            el("text", "单据号", 50),
            el("label", "制单人", 100),
        ];
        assert_eq!(names(v), ["text/单据号", "label/制单人"]);
    }

    #[test]
    fn repeated_cells_are_written_as_ditto_marks() {
        let t = "共 3 行 2 列\n行 | 物料@1 | 仓库@2 | 数\n1@5 | 镜片 | 主仓 | 1\n2@6 | 镜片 | 副仓 | 1\n3@7 | 镜片 | 副仓 | 2";
        assert_eq!(
            ditto(t),
            "共 3 行 2 列\n行 | 物料@1 | 仓库@2 | 数\n1@5 | 镜片 | 主仓 | 1\n2@6 | \" | 副仓 | 1\n3@7 | \" | \" | 2"
        );
    }

    #[test]
    fn small_images_keep_their_size() {
        let shot = Shot::new(image::RgbImage::new(800, 600), (0, 0));
        assert_eq!(encode(shot, &[]).unwrap().1, 1.0);
    }
}

/// 先试后台（Java 程序、老式 Win32 控件）；后台做不了时返回 None，改走前台。
fn try_back(app: &App, e: &Elem, action: BackAct) -> Result<Option<String>, String> {
    match desktop::back_act(app, e, action) {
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

/// 两张图不同的范围（图上像素），没有不同返回 None。
fn changed(a: &image::RgbImage, b: &image::RgbImage, caret: (u32, u32)) -> Option<Rect> {
    let (w, h) = b.dimensions();
    let (mut l, mut t, mut r, mut d) = (w, h, 0, 0);
    if a.dimensions() != (w, h) {
        (l, t, r, d) = (0, 0, w, h);
    } else {
        for (x, y, p) in b.enumerate_pixels() {
            if a.get_pixel(x, y) != p {
                (l, t, r, d) = (l.min(x), t.min(y), r.max(x + 1), d.max(y + 1));
            }
        }
    }
    // 又窄又矮的一条是输入光标在闪，不算
    (r > l + caret.0 || d > t + caret.1).then(|| Rect {
        x: l as i32,
        y: t as i32,
        w: (r - l) as i32,
        h: (d - t) as i32,
    })
}

/// 比较操作前后的画面。返回变化范围（屏幕像素，None = 没变）和操作后的截图。
/// 画面变了或弹了窗、并且稳定下来就返回；一直没变的等满 0.7 秒，有的程序反应慢。
fn compare(app: &App, before: &Shot, windows: &[isize]) -> Result<(Option<Rect>, Shot), String> {
    let start = std::time::Instant::now();
    let past = |ms| start.elapsed() >= std::time::Duration::from_millis(ms);
    let mut last: Option<Shot> = None;
    loop {
        std::thread::sleep(std::time::Duration::from_millis(60));
        let after = desktop::capture_window(app)?;
        if before.blank || after.blank {
            let blank = true;
            return Ok((None, Shot { blank, ..after }));
        }
        let diff = changed(&before.image, &after.image, after.caret);
        let settled = last
            .as_ref()
            .is_some_and(|l| same_picture(&l.image, &after.image));
        // 按钮按下的动画也是变化，弹窗可能稍后才出来，所以至少看满 0.2 秒
        let moved = settled && past(200) && diff.is_some();
        if moved || past(700) || settled && !new_windows(app, windows).is_empty() {
            return Ok((diff.map(|r| after.on_screen(r)), after));
        }
        last = Some(after);
    }
}

/// 手机上看的小图。
fn thumbnail(shot: &Shot) -> Vec<u8> {
    let (w, h) = shot.image.dimensions();
    let small = w.min(800);
    let img = imageops::thumbnail(&shot.image, small, (h * small / w).max(1));
    let mut jpeg = Vec::new();
    // 编码失败只是手机上少一张图
    let _ = JpegEncoder::new_with_quality(&mut jpeg, 65).encode_image(&img);
    jpeg
}

/// 执行一个动作：比较窗口前后的画面，记下来给手机看。连同结果返回一句给模型的话。
/// `stopped`：动作没报错、但中途停下了（批量）时的原因。
fn acting<T>(
    app: &App,
    list: &[String],
    title: &str,
    stopped: impl FnOnce(&T) -> Option<String>,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<(T, String), String> {
    desktop::check_alive(app)?;
    let id = trail::start(&app.app, title);
    let windows = window_ids(app);
    let before = desktop::capture_window(app);
    let out = f();
    let busy = out.is_ok() && !wait_java(app, &windows, JAVA_WAIT);
    let seen = match &out {
        Ok(_) => before.and_then(|b| compare(app, &b, &windows)),
        // 没做成就不必比较，只留一张图给手机看
        Err(_) => desktop::capture_window(app).map(|s| (None, s)),
    };
    let popups = new_windows(app, &windows);
    // 有弹窗时下一步要看的是弹窗，不再读原来的窗口
    let elems = if out.is_ok() && popups.is_empty() && seen.is_ok() {
        element_changes(app)
    } else {
        String::new()
    };
    let (mut change, note, ok) = match &seen {
        _ if busy => (
            "动作已经发出，程序还在忙（多半在等服务器）：不要重复做，稍后用 app_snapshot 看结果。"
                .into(),
            "已发出，程序还在忙",
            true,
        ),
        Ok((Some(r), _)) => {
            let area = [r.x, r.y, r.w, r.h];
            (format!("画面变了，范围 {area:?}。"), "画面变了", true)
        }
        Ok(_) if !popups.is_empty() => (String::new(), "弹出了窗口", true),
        Ok(_) if !elems.is_empty() => (String::new(), "界面变了", true),
        Ok((None, s)) if s.blank => (
            "这次没截到这个程序的画面，判断不了有没有生效，用 app_snapshot 看。".into(),
            "已完成",
            true,
        ),
        Ok(_) => (
            "这个窗口的画面没有变化，也没有弹出新窗口，可能没生效。".into(),
            "画面没变，可能没生效",
            false,
        ),
        Err(e) if e == desktop::CLOSED => ("窗口关闭了。".into(), "窗口关闭了", true),
        Err(e) if e == desktop::HUNG => (
            "动作已经发出，之后程序没有响应：不要重复做，稍后再看结果。".into(),
            "已发出，程序没有响应",
            true,
        ),
        // 截不到（如窗口最小化）就没法比较，不影响动作本身
        Err(e) => (format!("没法比较操作前后的画面：{e}。"), "已完成", true),
    };
    let failed = match &out {
        Ok(v) => stopped(v),
        Err(e) => Some(e.clone()),
    };
    let ok = ok && failed.is_none();
    let image = seen.as_ref().map(|s| thumbnail(&s.1)).unwrap_or_default();
    trail::finish(id, failed.unwrap_or(note.into()), ok, image);
    let out = out?;
    for w in &popups {
        change += &describe_popup(w, list);
    }
    Ok((out, change + &elems))
}

/// 把一个输入框的内容换成 `text` 并核对。先试后台，不行再短暂切到前台。
fn fill_field(app: &App, e: &Elem, text: &str) -> Result<String, String> {
    if e.kind.contains("password") {
        return Err("不往密码框里填，请让用户自己输入".into());
    }
    if e.state.contains("只读") || e.state.contains("禁用") {
        return Err(format!(
            "「{}」现在是{}的，没有填",
            clip(&e.name, 40),
            e.state
        ));
    }
    if let Some(m) = try_back(app, e, BackAct::SetText(text.into()))? {
        return Ok(m);
    }
    let (x, y) = center(e.rect);
    run_front(
        app,
        &[
            Act::Click {
                x,
                y,
                button: Button::Left,
                count: 1,
            },
            Act::Key {
                combo: "ctrl+a".into(),
                repeat: 1,
            },
            Act::Type(text.into()),
        ],
    )?;
    // 有的程序要过一会儿才读得到新值
    let plain = |s: &str| {
        s.replace("\r\n", "\n")
            .replace('\r', "\n")
            .trim()
            .to_string()
    };
    let mut now = None;
    for ms in [50, 100, 200] {
        std::thread::sleep(std::time::Duration::from_millis(ms));
        now = find_again(app, e)?;
        if now.as_ref().is_some_and(|n| plain(&n.value) == plain(text)) {
            return Ok(format!("已填入并读回核对一致{FRONT}。"));
        }
    }
    match now {
        Some(n) if !n.value.is_empty() => Err(format!(
            "已输入，但读回来是「{}」，与要填的不一致",
            clip(&n.value, 80)
        )),
        // 读不到值的控件（有的程序不提供）不核对，如实说明
        _ => Ok(format!("已输入{FRONT}，这个输入框读不到值，没能核对。")),
    }
}

/// 手机上写的「点了哪里」：元素有名字用名字，没有就用类型。
fn target_name(app: &App, element: Option<usize>, coordinate: Option<[i32; 2]>) -> String {
    let all = snapshots().lock().unwrap();
    let elem = element.and_then(|n| all.get(&app.window_id)?.get(n.wrapping_sub(1)));
    match (elem, coordinate) {
        (Some(e), _) if e.name.is_empty() => format!("「{}」", e.kind),
        (Some(e), _) => format!("「{}」", clip(&e.name, 20)),
        (None, Some([x, y])) => format!(" ({x}, {y})"),
        (None, None) => String::new(),
    }
}

/// 短暂切到前台模拟的鼠标键盘，做完已还原。意思写在工具描述里，结果里只留一个词。
const FRONT: &str = "（前台）";

pub mod app_click {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppClickArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(desc = "Element number from the latest app_snapshot of this window.")]
        pub element: Option<usize>,
        #[schema(desc = "[x, y] in physical screen pixels, when element is not given.")]
        pub coordinate: Option<[i32; 2]>,
        #[schema(desc = "left (default), right or middle.")]
        pub button: Option<String>,
        #[schema(desc = "Default 1; 2 = double-click.")]
        pub clicks: Option<u32>,
    }

    pub async fn handle(args: AppClickArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let (msg, change) = blocking(move || {
            let app = pick(&args.app, &list)?;
            let button = match args.button.as_deref().unwrap_or("left") {
                "left" => Button::Left,
                "right" => Button::Right,
                "middle" => Button::Middle,
                b => return Err(format!("button 只能是 left、right、middle，收到「{b}」")),
            };
            tier(&app, button == Button::Left)?;
            let count = args.clicks.unwrap_or(1).clamp(1, 3);
            let verb = match (button, count) {
                (Button::Left, 1) => "点击",
                (Button::Left, _) => "双击",
                (Button::Right, _) => "右键点击",
                (Button::Middle, _) => "中键点击",
            };
            let title = verb.to_string() + &target_name(&app, args.element, args.coordinate);
            acting(
                &app,
                &list,
                &title,
                |_| None,
                || {
                    let (x, y, what) = match args.element {
                        Some(n) => {
                            let e = locate(&app, n)?;
                            if button == Button::Left && count == 1 {
                                if let Some(m) = try_back(&app, &e, BackAct::Click)? {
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
                    Ok(format!("已点击 {what}{FRONT}。"))
                },
            )
        })
        .await?;
        Ok(text_result(&json!({ "result": msg + &change })))
    }
}

pub mod app_type {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppTypeArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(desc = "A line break presses Enter.")]
        pub text: String,
        #[schema(desc = "Field number from the latest app_snapshot of this window.")]
        pub element: Option<usize>,
    }

    pub async fn handle(args: AppTypeArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let (msg, change) = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, false)?;
            // 不写输入的内容，可能是敏感信息
            let title = match args.element {
                Some(_) => format!("在{}输入文字", target_name(&app, args.element, None)),
                None => "输入文字".into(),
            };
            acting(
                &app,
                &list,
                &title,
                |_| None,
                || {
                    if let Some(n) = args.element {
                        return fill_field(&app, &locate(&app, n)?, &args.text);
                    }
                    let note = run_front(&app, &[Act::Type(args.text.clone())])?;
                    Ok(format!("已输入到当前焦点{FRONT}，{note}。"))
                },
            )
        })
        .await?;
        Ok(text_result(&json!({ "result": msg + &change })))
    }
}

pub mod app_key {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct AppKeyArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(desc = "e.g. enter, ctrl+s, alt+f4, shift+tab, page_down, f5.")]
        pub key: String,
        #[schema(desc = "Default 1, max 50.")]
        pub repeat: Option<u32>,
    }

    pub async fn handle(args: AppKeyArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let (msg, change) = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, false)?;
            let repeat = args.repeat.unwrap_or(1).clamp(1, 50);
            acting(
                &app,
                &list,
                &format!("按 {}", args.key),
                |_| None,
                || {
                    run_front(
                        &app,
                        &[Act::Key {
                            combo: args.key.clone(),
                            repeat,
                        }],
                    )?;
                    Ok(format!("已按 {} ×{repeat}{FRONT}。", args.key))
                },
            )
        })
        .await?;
        Ok(text_result(&json!({ "result": msg + &change })))
    }
}

/// 双击就会执行的脚本，当作命令看待。
const SCRIPTS: &[&str] = &[
    "bat", "cmd", "ps1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta", "reg", "py", "pyw", "jar",
];

fn is_script(target: &str) -> bool {
    // Windows 会忽略文件名结尾的点和空格
    let path = std::path::Path::new(target.trim_end_matches(['.', ' ']));
    match path.extension() {
        Some(e) => SCRIPTS.contains(&e.to_string_lossy().to_lowercase().as_str()),
        // 不带扩展名时，系统会自己去找同名的 .bat / .cmd
        None => ["bat", "cmd"]
            .iter()
            .any(|e| path.with_extension(e).exists()),
    }
}

pub mod open_application {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct OpenApplicationArgs {
        #[schema(desc = "Program name (e.g. excel, notepad), full path, or document path.")]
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
        if is_script(&args.app) {
            return Err(
                "不启动脚本文件，请改用 run_command（受用户设置的命令开关和白名单管理）".into(),
            );
        }
        let info = blocking(move || {
            let id = trail::start(&exe, "启动程序");
            let before = desktop::windows()?;
            let r = desktop::open(&args.app);
            let note = r.as_ref().err().cloned().unwrap_or("已启动".into());
            trail::finish(id, note, r.is_ok(), vec![]);
            r?;
            opened(&before, exe.trim_end_matches(".exe"), &list)
        })
        .await?;
        Ok(text_result(&info))
    }

    /// 等新窗口出来并稳定，连同里面的元素一起返回。
    fn opened(before: &[App], stem: &str, list: &[String]) -> Result<Value, String> {
        let secs = std::time::Duration::from_secs;
        let pause = std::time::Duration::from_millis(250);
        let mine = |a: &App| a.app.to_lowercase().trim_end_matches(".exe") == stem;
        // 同名程序优先；打开的是文档时程序名对不上，取最大的新窗口（启动画面比主窗口小）
        let find = || -> Result<Option<App>, String> {
            let new = desktop::windows()?
                .into_iter()
                .filter(|w| !before.iter().any(|b| b.window_id == w.window_id));
            Ok(new.max_by_key(|w| (mine(w), w.rect.w as i64 * w.rect.h as i64)))
        };
        // 已经开着的程序可能不会再开新窗口，少等一会儿
        let end = std::time::Instant::now() + secs(if before.iter().any(mine) { 3 } else { 10 });
        while find()?.is_none() {
            if std::time::Instant::now() > end {
                return Ok(json!({
                    "result": "已启动，但没看到新窗口：可能用了已经开着的窗口，或还在启动。用 list_apps 找它。"
                }));
            }
            std::thread::sleep(pause);
        }
        let end = std::time::Instant::now() + secs(8);
        let mut last: Option<(isize, Shot)> = None;
        loop {
            std::thread::sleep(pause);
            let Some(w) = find()? else {
                return Ok(json!({ "result": "已启动，但窗口又关掉了" }));
            };
            if desktop::blocked(list, &w.app) {
                return Ok(json!({
                    "result": format!("已启动。打开它的程序 {} 用户不允许查看和操作", w.app)
                }));
            }
            let shot = desktop::capture_window(&w).ok();
            let still = match (&last, &shot) {
                (Some((id, a)), Some(b)) => *id == w.window_id && same_picture(&a.image, &b.image),
                _ => false,
            };
            if still || std::time::Instant::now() > end {
                let mut info = json!({
                    "result": "已启动（不抢前台）", "windowId": w.window_id, "app": w.app, "title": w.title,
                });
                match snapshot(&w, Tables::Visible) {
                    Ok((v, _)) if !v.is_empty() => info["elements"] = json!(lines(&v, false)),
                    _ => info["note"] = json!("读不到里面的元素，用 app_screenshot 看"),
                }
                return Ok(info);
            }
            last = shot.map(|s| (w.window_id, s));
        }
    }
}

/// 等待和批量操作的总时长上限：客户端单次请求约 60 秒就断。
const MAX_SECS: f64 = 45.0;
const MAX_STEPS: usize = 30;

#[derive(Clone, Debug)]
enum Until {
    Appears(String),
    Disappears(String),
    Title(String),
    Stable,
}

impl Until {
    fn parse(until: Option<&str>, text: Option<&str>) -> Result<Until, String> {
        let text = || match text {
            Some(t) if !t.trim().is_empty() => Ok(t.trim().to_string()),
            _ => Err("这个条件要给 text".to_string()),
        };
        match until {
            Some("element_appears") => Ok(Until::Appears(text()?)),
            Some("element_disappears") => Ok(Until::Disappears(text()?)),
            Some("title_contains") => Ok(Until::Title(text()?)),
            Some("stable") => Ok(Until::Stable),
            _ => Err(
                "until 只能是 element_appears、element_disappears、title_contains、stable".into(),
            ),
        }
    }
}

/// 两张图几乎一样：容许千分之一的像素不同，光标闪烁不算变化。
fn same_picture(a: &image::RgbImage, b: &image::RgbImage) -> bool {
    if a.dimensions() != b.dimensions() {
        return false;
    }
    let diff = a.pixels().zip(b.pixels()).filter(|(x, y)| x != y).count();
    diff * 1000 <= (a.width() * a.height()) as usize
}

/// 等条件满足，返回等到的元素（等标题、等画面时没有）。`tick` 负责等一小会儿，出错就中止。
fn wait_for(
    app: &App,
    until: &Until,
    secs: f64,
    tick: &dyn Fn(u64) -> Result<(), String>,
) -> Result<Option<Elem>, String> {
    let end = std::time::Instant::now() + std::time::Duration::from_secs_f64(secs);
    let (mut last, mut same) = (None, 0);
    loop {
        // 读不到界面（如 Java 程序正忙）先当条件没满足，超时了再把原因说出来
        let state = match until {
            Until::Appears(t) | Until::Disappears(t) => {
                match desktop::elements(app, Tables::Visible) {
                    Ok(v) => {
                        let hit = v
                            .into_iter()
                            .find(|e| e.name.contains(t.as_str()) || e.value.contains(t.as_str()));
                        match (until, hit) {
                            (Until::Appears(_), Some(e)) => return Ok(Some(e)),
                            (Until::Disappears(_), None) => return Ok(None),
                            (Until::Appears(_), None) => format!("没有出现含「{t}」的元素"),
                            _ => format!("含「{t}」的元素还在"),
                        }
                    }
                    Err(e) => e,
                }
            }
            Until::Title(t) => {
                let now = desktop::windows()?
                    .into_iter()
                    .find(|a| a.window_id == app.window_id)
                    .ok_or("窗口已经关闭")?
                    .title;
                if now.contains(t.as_str()) {
                    return Ok(None);
                }
                format!("窗口标题现在是「{now}」")
            }
            Until::Stable => {
                let shot = desktop::capture_window(app)?;
                let (img, blank) = (shot.image, shot.blank);
                same = match &last {
                    Some(l) if !blank && same_picture(l, &img) => same + 1,
                    _ => 0,
                };
                last = Some(img);
                // 每 0.3 秒看一次，连续约 1 秒没变才算稳定
                if same >= 3 {
                    return Ok(None);
                }
                "画面一直在变".into()
            }
        };
        if std::time::Instant::now() >= end {
            return Err(format!("等了 {secs:.0} 秒没等到：{state}"));
        }
        tick(300)?;
    }
}

/// 先等应用窗口出现（可能刚启动），再等条件。
fn wait_app(
    query: &str,
    list: &[String],
    until: &Until,
    secs: f64,
) -> Result<Option<Elem>, String> {
    let start = std::time::Instant::now();
    let pause = std::time::Duration::from_millis(300);
    while desktop::find_app(&desktop::windows()?, query).is_none()
        && start.elapsed().as_secs_f64() < secs
    {
        std::thread::sleep(pause);
    }
    let app = pick(query, list)?;
    let left = (secs - start.elapsed().as_secs_f64()).max(0.0);
    wait_for(&app, until, left, &|ms| {
        std::thread::sleep(std::time::Duration::from_millis(ms));
        Ok(())
    })
}

fn describe(e: &Elem) -> String {
    let (x, y) = center(e.rect);
    format!("{} 「{}」，中心 ({x}, {y})", e.kind, clip(&e.name, 40))
}

pub mod wait_until {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct WaitUntilArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(
            desc = "What to wait for; stable = the picture stops changing.",
            values = "element_appears|element_disappears|title_contains|stable"
        )]
        pub until: String,
        #[schema(
            desc = "Text the element name / value or the window title must contain; not needed for stable."
        )]
        pub text: Option<String>,
        #[schema(desc = "Seconds, default 10, max 45.")]
        pub timeout: Option<f64>,
    }

    pub async fn handle(args: WaitUntilArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = blocked_list(state).await?;
        let until = Until::parse(Some(&args.until), args.text.as_deref())?;
        let secs = args.timeout.unwrap_or(10.0).clamp(0.0, MAX_SECS);
        let start = std::time::Instant::now();
        let hit = blocking(move || wait_app(&args.app, &list, &until, secs)).await?;
        let mut msg = format!("等到了，用时 {:.1} 秒", start.elapsed().as_secs_f64());
        if let Some(e) = hit {
            msg += &format!("：{}", describe(&e));
        }
        Ok(text_result(&json!({ "result": msg })))
    }
}

/// 点哪里。
#[derive(Clone, Copy, Debug)]
enum Pos {
    At(i32, i32),
    /// app_snapshot 的编号
    Elem(usize),
    /// 上一个 wait_until 等到的元素
    Found,
}

/// 校验过的一步。
#[derive(Debug)]
enum Op {
    Click {
        pos: Pos,
        button: Button,
        count: u32,
        mods: Option<String>,
    },
    Scroll {
        pos: Option<Pos>,
        dx: i32,
        dy: i32,
        mods: Option<String>,
    },
    Move(Pos),
    Act(Act),
    Wait(f64),
    Until(Until, f64),
}

impl Op {
    /// 终端和 IDE 里只许左键点（不带按键）、滚动和等待（与 `tier` 同一口径）。
    fn ok_in_terminal(&self) -> bool {
        match self {
            Op::Click { button, mods, .. } => *button == Button::Left && mods.is_none(),
            Op::Act(_) => false,
            _ => true,
        }
    }
}

/// 先把每一步都校验完再动手，免得做到一半才发现后面写错了。
fn plan(steps: &[computer_batch::BatchStep]) -> Result<Vec<Op>, String> {
    if steps.is_empty() || steps.len() > MAX_STEPS {
        return Err(format!("steps 要有 1 到 {MAX_STEPS} 步"));
    }
    let mut found = false;
    steps
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let op =
                plan_one(s, found).map_err(|e| format!("第 {} 步 {}：{e}", i + 1, s.action))?;
            found |= matches!(op, Op::Until(Until::Appears(_), _));
            Ok(op)
        })
        .collect()
}

/// shift、ctrl、alt 的虚拟键码。
const MODIFIERS: [u16; 3] = [0x10, 0x11, 0x12];

fn plan_one(s: &computer_batch::BatchStep, found: bool) -> Result<Op, String> {
    let given = match (s.coordinate, s.element) {
        (Some([x, y]), _) => Some(Pos::At(x, y)),
        (None, Some(n)) => Some(Pos::Elem(n)),
        _ if found => Some(Pos::Found),
        _ => None,
    };
    let pos = || {
        given.ok_or_else(|| {
            "要给 coordinate 或 element（前面有 wait_until 等到元素时可以不给）".to_string()
        })
    };
    let text = || s.text.clone().ok_or_else(|| "要给 text".to_string());
    let combo = |t: String| desktop::parse_combo(&t).map(|_| t);
    // 只认修饱键：放行别的键，就能借「点击」在终端里粘贴、回车
    let mods = || match s.text.clone() {
        Some(t)
            if desktop::parse_combo(&t)?
                .iter()
                .any(|k| !MODIFIERS.contains(k)) =>
        {
            Err("点击和滚动时只能按住 ctrl、shift、alt".to_string())
        }
        t => Ok(t),
    };
    let duration = || match s.duration {
        Some(d) if (0.0..=MAX_SECS).contains(&d) => Ok(d),
        _ => Err(format!("duration 要在 0 到 {MAX_SECS} 秒之间")),
    };
    let click = |button, count| {
        Ok(Op::Click {
            pos: pos()?,
            button,
            count,
            mods: mods()?,
        })
    };
    match s.action.as_str() {
        "left_click" => click(Button::Left, 1),
        "right_click" => click(Button::Right, 1),
        "middle_click" => click(Button::Middle, 1),
        "double_click" => click(Button::Left, 2),
        "triple_click" => click(Button::Left, 3),
        "mouse_move" => Ok(Op::Move(pos()?)),
        "left_click_drag" => match (s.start_coordinate, s.coordinate) {
            (Some([a, b]), Some([c, d])) => Ok(Op::Act(Act::Drag {
                from: (a, b),
                to: (c, d),
            })),
            _ => Err("要给 start_coordinate 和 coordinate".into()),
        },
        "scroll" => {
            let n = s.scroll_amount.unwrap_or(3).min(50) as i32;
            let (dx, dy) = match s.scroll_direction.as_deref() {
                Some("up") => (0, n),
                Some("down") => (0, -n),
                Some("left") => (-n, 0),
                Some("right") => (n, 0),
                _ => return Err("scroll_direction 只能是 up、down、left、right".into()),
            };
            Ok(Op::Scroll {
                pos: given,
                dx,
                dy,
                mods: mods()?,
            })
        }
        "type" => Ok(Op::Act(Act::Type(text()?))),
        "key" => Ok(Op::Act(Act::Key {
            combo: combo(text()?)?,
            repeat: s.repeat.unwrap_or(1).clamp(1, 100),
        })),
        "hold_key" => Ok(Op::Act(Act::Hold {
            combo: combo(text()?)?,
            ms: (duration()? * 1000.0) as u64,
        })),
        "wait" => Ok(Op::Wait(duration()?)),
        "wait_until" => Ok(Op::Until(
            Until::parse(s.until.as_deref(), s.text.as_deref())?,
            s.timeout.unwrap_or(10.0).clamp(0.0, MAX_SECS),
        )),
        _ => Err("不认识这个动作".into()),
    }
}

struct BatchReport {
    done: usize,
    lines: Vec<String>,
    stopped: Option<String>,
}

/// 在一次前台会话里依次执行。停下时（或 `want_shot`）附一张还原前台之前的截图。
fn run_batch(
    app: &App,
    ops: &[Op],
    list: &[String],
    want_shot: bool,
) -> Result<(BatchReport, Option<Shot>), String> {
    let start = std::time::Instant::now();
    let left = || MAX_SECS - start.elapsed().as_secs_f64();
    desktop::session(app.window_id, |s| {
        let mut report = BatchReport {
            done: 0,
            lines: vec![],
            stopped: None,
        };
        let mut found = None;
        let mut one = |op: &Op| -> Result<String, String> {
            if left() <= 0.0 {
                return Err(format!("总时长超过 {MAX_SECS} 秒"));
            }
            let at = |pos: Pos, found: &Option<Elem>| match (pos, found) {
                (Pos::At(x, y), _) => Ok((x, y)),
                (Pos::Elem(n), _) => locate(app, n).map(|e| center(e.rect)),
                (Pos::Found, Some(e)) => Ok(center(e.rect)),
                (Pos::Found, None) => Err("没有等到过元素".to_string()),
            };
            let with = |mods: &Option<String>, act: Act| match mods {
                Some(m) => Act::With {
                    mods: m.clone(),
                    act: Box::new(act),
                },
                None => act,
            };
            match op {
                Op::Click {
                    pos,
                    button,
                    count,
                    mods,
                } => {
                    let (x, y) = at(*pos, &found)?;
                    let act = Act::Click {
                        x,
                        y,
                        button: *button,
                        count: *count,
                    };
                    s.step(&with(mods, act))?;
                    Ok(format!("({x}, {y})"))
                }
                Op::Move(pos) => {
                    let (x, y) = at(*pos, &found)?;
                    s.step(&Act::Move { x, y })?;
                    Ok(format!("({x}, {y})"))
                }
                Op::Scroll { pos, dx, dy, mods } => {
                    let (x, y) = pos.map_or(Ok(center(app.rect)), |p| at(p, &found))?;
                    let act = Act::Scroll {
                        x,
                        y,
                        dx: *dx,
                        dy: *dy,
                    };
                    s.step(&with(mods, act))?;
                    Ok(format!("({x}, {y})"))
                }
                Op::Act(Act::Hold { combo, ms }) => {
                    let ms = (*ms).min((left() * 1000.0) as u64);
                    s.step(&Act::Hold {
                        combo: combo.clone(),
                        ms,
                    })?;
                    Ok(String::new())
                }
                Op::Act(act) => s.step(act).map(String::from),
                Op::Wait(secs) => s
                    .pause((secs.min(left()) * 1000.0) as u64)
                    .map(|_| String::new()),
                Op::Until(until, secs) => {
                    let hit = wait_for(app, until, secs.min(left()), &|ms| s.pause(ms))?;
                    let msg = hit.as_ref().map(describe).unwrap_or_default();
                    if hit.is_some() {
                        found = hit;
                    }
                    Ok(msg)
                }
            }
        };
        for op in ops {
            match one(op) {
                Ok(m) => {
                    report.done += 1;
                    report.lines.push(format!("完成 {m}").trim_end().into());
                }
                Err(e) => {
                    report.lines.push(format!("失败：{e}"));
                    report.stopped = Some(e);
                    break;
                }
            }
        }
        report.lines.resize(ops.len(), "未执行".into());
        if report.stopped.is_none() {
            // 最后一步可能弹出了窗口，也要告诉模型
            report.stopped = s.pause(200).err().map(|e| format!("全部做完，之后{e}"));
        }
        let shot = (want_shot || report.stopped.is_some())
            .then(|| {
                let front = s.front();
                let shown = desktop::windows()
                    .ok()?
                    .into_iter()
                    .find(|a| a.window_id == front && !desktop::blocked(list, &a.app));
                desktop::capture_window(shown.as_ref().unwrap_or(app)).ok()
            })
            .flatten();
        Ok((report, shot))
    })
}

pub mod computer_batch {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ComputerBatchArgs {
        #[schema(
            desc = "windowId from list_apps, executable name (e.g. excel.exe) or part of the window title."
        )]
        pub app: String,
        #[schema(desc = "Actions in order, max 30.")]
        pub steps: Vec<BatchStep>,
        #[schema(
            desc = "Attach a window screenshot when finished (default false; always attached when it stops early)."
        )]
        pub screenshot: Option<bool>,
    }

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct BatchStep {
        #[schema(
            values = "left_click|right_click|middle_click|double_click|triple_click|mouse_move|left_click_drag|scroll|type|key|hold_key|wait|wait_until"
        )]
        pub action: String,
        #[schema(
            desc = "[x, y] in physical screen pixels: where to click, move or scroll, or the end of a drag."
        )]
        pub coordinate: Option<[i32; 2]>,
        #[schema(
            desc = "Instead of coordinate: number from app_snapshot. With neither, clicks the element the previous wait_until found."
        )]
        pub element: Option<usize>,
        #[schema(desc = "left_click_drag: start point [x, y].")]
        pub start_coordinate: Option<[i32; 2]>,
        #[schema(
            desc = "type: the text; key / hold_key: the keys (e.g. ctrl+s); clicks and scroll: modifiers to hold (ctrl / shift / alt only); wait_until: the text to wait for."
        )]
        pub text: Option<String>,
        #[schema(desc = "key: default 1, max 100.")]
        pub repeat: Option<u32>,
        #[schema(desc = "wait / hold_key: seconds.")]
        pub duration: Option<f64>,
        #[schema(values = "up|down|left|right")]
        pub scroll_direction: Option<String>,
        #[schema(desc = "Wheel notches, default 3.")]
        pub scroll_amount: Option<u32>,
        #[schema(
            desc = "wait_until: the condition; stable = the picture stops changing.",
            values = "element_appears|element_disappears|title_contains|stable"
        )]
        pub until: Option<String>,
        #[schema(desc = "wait_until: seconds, default 10.")]
        pub timeout: Option<f64>,
    }

    pub async fn handle(args: ComputerBatchArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let list = control_list(state).await?;
        let ops = plan(&args.steps)?;
        let ((report, shot), change) = blocking(move || {
            let app = pick(&args.app, &list)?;
            tier(&app, ops.iter().all(Op::ok_in_terminal))?;
            let title = format!("连续操作 {} 步", ops.len());
            let stopped = |r: &(BatchReport, Option<Shot>)| r.0.stopped.clone();
            acting(&app, &list, &title, stopped, || {
                run_batch(&app, &ops, &list, args.screenshot.unwrap_or(false))
            })
        })
        .await?;
        let lines: Vec<String> = report
            .lines
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{}. {l}", i + 1))
            .collect();
        let mut info = json!({
            "done": report.done, "total": lines.len(), "steps": lines.join("\n"), "change": change,
        });
        if let Some(why) = report.stopped {
            info["stopped"] = json!(why);
        }
        let Some(shot) = shot else {
            return Ok(text_result(&info));
        };
        info["origin"] = json!(shot.origin);
        let (image, scale) = encode(shot, &[])?;
        info["scale"] = json!(scale);
        info["coordinates"] = json!(COORDS);
        Ok(image_result(image, info))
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
            let image = image::DynamicImage::ImageRgba8(rgba).to_rgb8();
            Ok(Ok(Shot::new(image, (0, 0))))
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
