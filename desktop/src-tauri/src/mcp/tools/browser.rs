//! 浏览器工具（规划文档第一期）：名字与 Claude 桌面应用内置浏览器的工具一致。
//!
//! 注册宏要求「模块名 = 工具名」，这里每个工具一个子模块，由 `tools/mod.rs` 重新导出，
//! 免得拆成 14 个文件。参数结构是我们按官方工具的用法设计的（官方原文拿不到）。

use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::mcp::browser::{ax, site, TabHandle};
use crate::mcp::tools::text_result;
use crate::state::AppState;

const DEFAULT_MAX_CHARS: usize = 20_000;

fn plain(text: String) -> Value {
    json!({ "content": [{ "type": "text", "text": text }] })
}

fn clip(s: &str, max: usize) -> (String, bool) {
    match s.char_indices().nth(max) {
        Some((i, _)) => (s[..i].to_string(), true),
        None => (s.to_string(), false),
    }
}

/// 取标签页并检查当前页面所在网站是否已授权。
async fn page(state: &Arc<AppState>, tab: Option<u32>) -> Result<TabHandle, String> {
    let h = state.browser.tab(state, tab).await?;
    let mut url = h.info().await?.0;
    for _ in 0..5 {
        site::authorize(state, &url).await?;
        // 等用户确认期间页面可能自己跳走了，批准的必须就是现在这个地址
        let now = h.info().await?.0;
        if now == url {
            return Ok(h);
        }
        url = now;
    }
    Err("页面一直在跳转，稍后再试".into())
}

/// 导航之后再核对一次：重定向、前进后退会落到别的网站。没授权就离开，返回（网址，标题）。
async fn landed(state: &Arc<AppState>, h: &TabHandle) -> Result<(String, String), String> {
    let info = h.info().await?;
    // 网址为空是网页还没开始加载（很慢的网站），等它打开后由 page() 核对
    if info.0.is_empty() {
        return Ok(info);
    }
    if let Err(e) = site::authorize(state, &info.0).await {
        let _ = h.navigate("about:blank").await;
        return Err(e);
    }
    Ok(info)
}

/// 没写协议的地址补 https://，模型常只写域名。
fn full_url(url: &str) -> String {
    if url.contains("://") || url.starts_with("about:") || url.starts_with("data:") {
        url.to_string()
    } else {
        format!("https://{url}")
    }
}

/// 新开标签页并打开地址。先过授权再开页，被拒时不会留下空标签。
async fn open_url(state: &Arc<AppState>, url: Option<&str>) -> Result<Value, String> {
    let url = url.map(full_url);
    if let Some(u) = &url {
        site::authorize(state, u).await?;
    }
    let h = state.browser.create(state).await?;
    let loaded = match &url {
        Some(u) => h.navigate(u).await?,
        None => true,
    };
    let (url, title) = landed(state, &h).await?;
    Ok(text_result(
        &json!({ "tabId": h.id, "url": url, "title": title, "loaded": loaded }),
    ))
}

async fn ax_nodes(h: &TabHandle) -> Result<Vec<Value>, String> {
    let r = h.call("Accessibility.getFullAXTree", json!({})).await?;
    Ok(r["nodes"].as_array().cloned().unwrap_or_default())
}

async fn readonly_guard(state: &Arc<AppState>, what: &str) -> Result<(), String> {
    if state.config.read().await.readonly_mode {
        return Err(format!(
            "只读模式已开启，已拒绝浏览器操作 `{what}`。截图和读页面不受影响。"
        ));
    }
    Ok(())
}

fn filtered(lines: Vec<String>, pattern: Option<&str>, limit: usize) -> Result<String, String> {
    let re = pattern
        .map(regex::Regex::new)
        .transpose()
        .map_err(|e| format!("pattern 不是合法的正则：{e}"))?;
    let hits: Vec<&String> = lines
        .iter()
        .filter(|l| re.as_ref().is_none_or(|r| r.is_match(l)))
        .collect();
    // 从最新的往前取，条数和总字数都有上限
    let mut room = DEFAULT_MAX_CHARS;
    let fit = hits
        .iter()
        .rev()
        .take(limit)
        .take_while(|l| {
            let n = l.chars().count() + 1;
            let ok = n <= room;
            room = room.saturating_sub(n);
            ok
        })
        .count();
    let skipped = hits.len() - fit;
    let mut out = hits[skipped..]
        .iter()
        .map(|s| s.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    if skipped > 0 {
        out = format!("（另有更早的 {skipped} 条未显示）\n{out}");
    }
    if out.is_empty() {
        out = "（没有记录）".into();
    }
    Ok(out)
}

pub mod tabs_context {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct TabsContextArgs {}

    pub async fn handle(_: TabsContextArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let tabs: Vec<Value> = state
            .browser
            .tabs(state)
            .await?
            .into_iter()
            .map(|t| json!({ "tabId": t.id, "title": t.title, "url": t.url, "active": t.active }))
            .collect();
        Ok(text_result(&json!({ "tabs": tabs })))
    }
}

pub mod tabs_create {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct TabsCreateArgs {
        #[schema(desc = "Default: a blank page.")]
        pub url: Option<String>,
    }

    pub async fn handle(args: TabsCreateArgs, state: &Arc<AppState>) -> Result<Value, String> {
        open_url(state, args.url.as_deref()).await
    }
}

pub mod tabs_close {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct TabsCloseArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "From tabs_context.")]
        pub tab_id: u32,
    }

    pub async fn handle(args: TabsCloseArgs, state: &Arc<AppState>) -> Result<Value, String> {
        state.browser.close(state, args.tab_id).await?;
        Ok(text_result(&json!({ "closed": args.tab_id })))
    }
}

pub mod preview_start {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct PreviewStartArgs {
        #[schema(desc = "A bare domain gets https://.")]
        pub url: String,
    }

    pub async fn handle(args: PreviewStartArgs, state: &Arc<AppState>) -> Result<Value, String> {
        open_url(state, Some(&args.url)).await
    }
}

pub mod navigate {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct NavigateArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(desc = "A URL, or back / forward.")]
        pub url: String,
    }

    pub async fn handle(args: NavigateArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let url = match args.url.as_str() {
            "back" | "forward" => args.url.clone(),
            u => full_url(u),
        };
        if url != "back" && url != "forward" {
            site::authorize(state, &url).await?;
        }
        let h = state.browser.tab(state, args.tab_id).await?;
        let loaded = h.navigate(&url).await?;
        let (url, title) = landed(state, &h).await?;
        Ok(text_result(
            &json!({ "tabId": h.id, "url": url, "title": title, "loaded": loaded }),
        ))
    }
}

pub mod read_page {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ReadPageArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(
            desc = "all (default) = full structure with nesting; interactive = only actionable elements.",
            values = "all|interactive"
        )]
        pub filter: Option<String>,
        #[serde(rename = "maxChars")]
        #[schema(desc = "Default 20000.")]
        pub max_chars: Option<usize>,
    }

    pub async fn handle(args: ReadPageArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let filter = if args.filter.as_deref() == Some("interactive") {
            ax::Filter::Interactive
        } else {
            ax::Filter::All
        };
        let r = ax::render(
            &ax_nodes(&h).await?,
            &filter,
            args.max_chars.unwrap_or(DEFAULT_MAX_CHARS),
        );
        let (url, title) = h.info().await?;
        let tail = if r.truncated {
            "\n……已截断。可用 filter:\"interactive\" 或 find 缩小范围。"
        } else {
            ""
        };
        Ok(plain(format!(
            "标签页 {}：{title}\n{url}\n行首 [数字] 是元素编号，可传给 computer / form_input 的 ref。\n\n{}{tail}",
            h.id, r.text
        )))
    }
}

pub mod get_page_text {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct GetPageTextArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[serde(rename = "maxChars")]
        #[schema(desc = "Default 20000.")]
        pub max_chars: Option<usize>,
    }

    pub async fn handle(args: GetPageTextArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let text = h
            .eval("document.body ? document.body.innerText : ''")
            .await?;
        let (text, cut) = clip(
            text.as_str().unwrap_or(""),
            args.max_chars.unwrap_or(DEFAULT_MAX_CHARS),
        );
        let (url, title) = h.info().await?;
        let tail = if cut { "\n……已截断。" } else { "" };
        Ok(plain(format!(
            "标签页 {}：{title}\n{url}\n\n{text}{tail}",
            h.id
        )))
    }
}

pub mod find {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct FindArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(desc = "Case-insensitive keyword, e.g. submit, textbox.")]
        pub query: String,
    }

    pub async fn handle(args: FindArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let r = ax::render(&ax_nodes(&h).await?, &ax::Filter::Query(&args.query), 8_000);
        if r.lines == 0 {
            return Ok(plain(format!(
                "没找到匹配「{}」的元素。可用 read_page 看整页结构。",
                args.query
            )));
        }
        Ok(plain(format!(
            "找到 {} 个（[数字] 是 ref）：\n{}",
            r.lines, r.text
        )))
    }
}

pub mod computer {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ComputerArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(values = "screenshot|left_click|right_click|double_click|hover|type|key|scroll")]
        pub action: String,
        #[serde(rename = "ref")]
        #[schema(
            desc = "Element number: the [number] in read_page / find. Takes precedence over coordinate."
        )]
        pub ref_id: Option<i64>,
        #[schema(desc = "[x, y] in pixels of the latest screenshot.")]
        pub coordinate: Option<Vec<f64>>,
        #[schema(
            desc = "type: the text to insert (clicks the target first if one is given); key: e.g. Enter, ctrl+a."
        )]
        pub text: Option<String>,
        #[serde(rename = "scrollDirection")]
        #[schema(desc = "Default down.", values = "up|down|left|right")]
        pub scroll_direction: Option<String>,
        #[serde(rename = "scrollAmount")]
        #[schema(desc = "Wheel notches, default 3.")]
        pub scroll_amount: Option<u32>,
    }

    pub async fn handle(args: ComputerArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        if args.action == "screenshot" {
            let (data, w, hgt, scale) = h.screenshot().await?;
            let note = format!(
                "标签页 {}，截图 {w}×{hgt}（页面像素 × {scale:.3}）。点击坐标按这张图的像素给。",
                h.id
            );
            return Ok(json!({ "content": [
                { "type": "image", "data": data, "mimeType": "image/jpeg" },
                { "type": "text", "text": note },
            ] }));
        }
        readonly_guard(state, &args.action).await?;
        let need_text = || {
            args.text
                .clone()
                .ok_or_else(|| format!("{} 需要 text 参数", args.action))
        };
        match args.action.as_str() {
            "left_click" | "right_click" | "double_click" | "hover" => {
                let (x, y) = point(&h, &args).await?;
                h.call(
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseMoved", "x": x, "y": y }),
                )
                .await?;
                let (button, clicks) = match args.action.as_str() {
                    "right_click" => ("right", 1),
                    "double_click" => ("left", 2),
                    "hover" => ("none", 0),
                    _ => ("left", 1),
                };
                for n in 1..=clicks {
                    for kind in ["mousePressed", "mouseReleased"] {
                        h.call("Input.dispatchMouseEvent", json!({ "type": kind, "x": x, "y": y, "button": button, "clickCount": n })).await?;
                    }
                }
                Ok(text_result(&json!({ "done": args.action, "x": x, "y": y })))
            }
            "type" => {
                let text = need_text()?;
                if args.ref_id.is_some() || args.coordinate.is_some() {
                    let (x, y) = point(&h, &args).await?;
                    for kind in ["mousePressed", "mouseReleased"] {
                        h.call("Input.dispatchMouseEvent", json!({ "type": kind, "x": x, "y": y, "button": "left", "clickCount": 1 })).await?;
                    }
                }
                h.call("Input.insertText", json!({ "text": text })).await?;
                Ok(text_result(
                    &json!({ "done": "type", "chars": text.chars().count() }),
                ))
            }
            "key" => {
                let spec = need_text()?;
                let (modifiers, mut down) = key_event(&spec)?;
                down["modifiers"] = json!(modifiers);
                let mut up = down.clone();
                up["type"] = json!("keyUp");
                up.as_object_mut().unwrap().remove("text");
                h.call("Input.dispatchKeyEvent", down).await?;
                h.call("Input.dispatchKeyEvent", up).await?;
                Ok(text_result(&json!({ "done": "key", "key": spec })))
            }
            "scroll" => {
                let (x, y) = if args.ref_id.is_some() || args.coordinate.is_some() {
                    point(&h, &args).await?
                } else {
                    let c = h.eval("[innerWidth / 2, innerHeight / 2]").await?;
                    (
                        c[0].as_f64().unwrap_or(400.0),
                        c[1].as_f64().unwrap_or(300.0),
                    )
                };
                let step = f64::from(args.scroll_amount.unwrap_or(3)) * 100.0;
                let (dx, dy) = match args.scroll_direction.as_deref().unwrap_or("down") {
                    "up" => (0.0, -step),
                    "left" => (-step, 0.0),
                    "right" => (step, 0.0),
                    _ => (0.0, step),
                };
                h.call(
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy }),
                )
                .await?;
                Ok(text_result(
                    &json!({ "done": "scroll", "deltaX": dx, "deltaY": dy }),
                ))
            }
            other => Err(format!("不支持的 action：{other}")),
        }
    }

    /// 要操作的视口坐标。元素编号优先；坐标按截图像素给，要除以截图时的缩放比。
    async fn point(h: &TabHandle, args: &ComputerArgs) -> Result<(f64, f64), String> {
        if let Some(node) = args.ref_id {
            return h.center(node).await;
        }
        match args.coordinate.as_deref() {
            Some([x, y]) => {
                let scale = h.cdp.with_log(&h.session, |l| l.shot_scale).unwrap_or(1.0);
                Ok((x / scale, y / scale))
            }
            _ => Err(format!("{} 需要 ref 或 coordinate（[x, y]）", args.action)),
        }
    }

    /// 标点所在键的虚拟键码（美式键盘）。不能直接用 ASCII：46 是 Delete，39 是右方向键。
    fn punctuation_vk(c: char) -> i64 {
        match c {
            ';' | ':' => 186,
            '=' | '+' => 187,
            ',' | '<' => 188,
            '-' | '_' => 189,
            '.' | '>' => 190,
            '/' | '?' => 191,
            '`' | '~' => 192,
            '[' | '{' => 219,
            '\\' | '|' => 220,
            ']' | '}' => 221,
            '\'' | '"' => 222,
            // shift + 数字
            _ => ")!@#$%^&*(".find(c).map_or(0, |i| 48 + i as i64),
        }
    }

    /// 把 ctrl+a、Enter 这类写法翻成调试协议的按键事件（返回修饰键位掩码和 keyDown 参数）。
    pub(super) fn key_event(spec: &str) -> Result<(i64, Value), String> {
        let parts: Vec<&str> = spec.split('+').map(str::trim).collect();
        let (mods, key) = parts.split_at(parts.len() - 1);
        let mut m = 0;
        for p in mods {
            m |= match p.to_ascii_lowercase().as_str() {
                "alt" => 1,
                "ctrl" | "control" => 2,
                "meta" | "cmd" | "win" | "super" => 4,
                "shift" => 8,
                other => return Err(format!("不认识的修饰键：{other}")),
            };
        }
        let key = key[0];
        let named = |k: &str, vk: i64| (k.to_string(), k.to_string(), vk, None::<String>);
        let (name, code, vk, text) = match key.to_ascii_lowercase().as_str() {
            "enter" | "return" => ("Enter".into(), "Enter".into(), 13, Some("\r".into())),
            "tab" => named("Tab", 9),
            "escape" | "esc" => named("Escape", 27),
            "backspace" => named("Backspace", 8),
            "delete" => named("Delete", 46),
            "space" => (" ".into(), "Space".into(), 32, Some(" ".into())),
            "arrowup" | "up" => named("ArrowUp", 38),
            "arrowdown" | "down" => named("ArrowDown", 40),
            "arrowleft" | "left" => named("ArrowLeft", 37),
            "arrowright" | "right" => named("ArrowRight", 39),
            "home" => named("Home", 36),
            "end" => named("End", 35),
            "pageup" => named("PageUp", 33),
            "pagedown" => named("PageDown", 34),
            f if f.len() > 1
                && f.starts_with('f')
                && f[1..].parse::<i64>().is_ok_and(|n| (1..=12).contains(&n)) =>
            {
                let n: i64 = f[1..].parse().unwrap();
                named(&format!("F{n}"), 111 + n)
            }
            _ if key.chars().count() == 1 => {
                let c = key.chars().next().unwrap();
                let up = c.to_ascii_uppercase();
                let code = if c.is_ascii_alphabetic() {
                    format!("Key{up}")
                } else if c.is_ascii_digit() {
                    format!("Digit{c}")
                } else {
                    String::new()
                };
                // 带 ctrl/alt/meta 时是快捷键，不能顺带输入字符。
                let text = (m & 7 == 0).then(|| key.to_string());
                let vk = if c.is_ascii_alphanumeric() {
                    up as i64
                } else {
                    punctuation_vk(c)
                };
                (key.to_string(), code, vk, text)
            }
            _ => return Err(format!("不认识的按键：{key}")),
        };
        let mut down = json!({ "type": if text.is_some() { "keyDown" } else { "rawKeyDown" }, "key": name, "code": code, "windowsVirtualKeyCode": vk });
        if let Some(t) = text {
            down["text"] = json!(t);
        }
        Ok((m, down))
    }
}

pub mod form_input {
    use super::*;

    /// 在元素上设值并触发 input/change，返回设完后读回来的值。
    /// 用原型上的 value setter：React 等框架接管了实例上的 setter，直接赋值它们不认。
    const SET_VALUE: &str = r#"function (v) {
        const el = this;
        el.scrollIntoView({ block: 'center' });
        if (el.tagName === 'SELECT') {
            const o = [...el.options].find(o => o.value === v || o.text.trim() === v);
            if (!o) return { ok: false, error: '没有这个选项：' + v, options: [...el.options].map(o => o.text.trim()) };
            el.value = o.value;
        } else if (el.type === 'checkbox' || el.type === 'radio') {
            el.checked = !['false', '0', '', 'off', 'no'].includes(String(v).toLowerCase());
        } else if (el.isContentEditable) {
            el.focus();
            el.textContent = v;
        } else {
            el.focus();
            const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
            if (d && d.set) d.set.call(el, v); else el.value = v;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        const now = el.isContentEditable ? el.textContent : (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value;
        return { ok: true, value: now };
    }"#;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct FormInputArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[serde(rename = "ref")]
        #[schema(desc = "Element number: the [number] in read_page / find.")]
        pub ref_id: i64,
        #[schema(desc = "For select: the option text or value; for checkbox: true / false.")]
        pub value: String,
    }

    pub async fn handle(args: FormInputArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let node = h
            .call("DOM.resolveNode", json!({ "backendNodeId": args.ref_id }))
            .await
            .map_err(|e| {
                format!(
                    "找不到编号 {} 的元素（页面可能已刷新，请重新 read_page）：{e}",
                    args.ref_id
                )
            })?;
        let r = h
            .call(
                "Runtime.callFunctionOn",
                json!({
                    "objectId": node["object"]["objectId"],
                    "functionDeclaration": SET_VALUE,
                    "arguments": [{ "value": args.value }],
                    "returnByValue": true,
                }),
            )
            .await?;
        if let Some(d) = r.get("exceptionDetails") {
            return Err(format!(
                "填值失败：{}",
                d["exception"]["description"].as_str().unwrap_or("脚本出错")
            ));
        }
        let result = &r["result"]["value"];
        if result["ok"] != true {
            return Err(format!("填值失败：{result}"));
        }
        Ok(text_result(
            &json!({ "ref": args.ref_id, "value": result["value"] }),
        ))
    }
}

pub mod javascript_tool {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct JavascriptToolArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(desc = "The result must be JSON-serializable; promises are awaited.")]
        pub code: String,
    }

    pub async fn handle(args: JavascriptToolArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let value = h.eval(&args.code).await?;
        let text = match value {
            Value::Null => "undefined / null".to_string(),
            Value::String(s) => s,
            v => v.to_string(),
        };
        let (text, cut) = clip(&text, DEFAULT_MAX_CHARS);
        Ok(plain(if cut {
            format!("{text}\n……已截断。")
        } else {
            text
        }))
    }
}

pub mod read_console_messages {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ReadConsoleMessagesArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(desc = "Regex; keep only matching lines.")]
        pub pattern: Option<String>,
        #[schema(desc = "Newest N entries, default 100.")]
        pub limit: Option<usize>,
        #[schema(desc = "Clear after reading, so the next call shows only new entries.")]
        pub clear: Option<bool>,
    }

    pub async fn handle(
        args: ReadConsoleMessagesArgs,
        state: &Arc<AppState>,
    ) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let lines = h.cdp.with_log(&h.session, |l| {
            let lines = l.console.iter().cloned().collect();
            if args.clear == Some(true) {
                l.console.clear();
            }
            lines
        });
        Ok(plain(filtered(
            lines,
            args.pattern.as_deref(),
            args.limit.unwrap_or(100),
        )?))
    }
}

pub mod read_network_requests {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct ReadNetworkRequestsArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(desc = "Regex matched against the whole line, e.g. /api/|failed.")]
        pub pattern: Option<String>,
        #[schema(desc = "Newest N entries, default 100.")]
        pub limit: Option<usize>,
        #[schema(desc = "Clear after reading, so the next call shows only new entries.")]
        pub clear: Option<bool>,
    }

    pub async fn handle(
        args: ReadNetworkRequestsArgs,
        state: &Arc<AppState>,
    ) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let lines = h.cdp.with_log(&h.session, |l| {
            let lines = l
                .network
                .iter()
                .map(|r| {
                    let status = match (&r.error, r.status) {
                        (Some(e), _) => format!("failed({e})"),
                        (None, Some(s)) => s.to_string(),
                        (None, None) => "pending".into(),
                    };
                    format!("{} {status} {} {}", r.method, r.kind, r.url)
                })
                .collect();
            if args.clear == Some(true) {
                l.network.clear();
            }
            lines
        });
        Ok(plain(filtered(
            lines,
            args.pattern.as_deref(),
            args.limit.unwrap_or(100),
        )?))
    }
}

pub mod gif_creator {
    use super::*;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct GifCreatorArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[schema(values = "start|stop")]
        pub action: String,
        #[schema(
            desc = "Required for stop: inside the whitelist, ending in .gif, not existing yet."
        )]
        pub path: Option<String>,
    }

    pub async fn handle(args: GifCreatorArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        if args.action == "start" {
            h.cdp.with_log(&h.session, |l| l.frames = Some(Vec::new()));
            h.call(
                "Page.startScreencast",
                json!({ "format": "jpeg", "quality": 60, "maxWidth": 800, "maxHeight": 800 }),
            )
            .await?;
            return Ok(text_result(&json!({ "recording": true, "tabId": h.id })));
        }
        let path = args.path.ok_or("stop 需要 path（保存 GIF 的路径）")?;
        let target = {
            let c = state.config.read().await;
            crate::security::path::resolve_safe_path_cached(
                &path,
                &state.cached_roots(),
                &c.exclude_patterns,
                c.whitelist_enabled,
            )?
        };
        if !target
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("gif"))
        {
            return Err("path 必须以 .gif 结尾".into());
        }
        if target.exists() {
            return Err(format!("{} 已存在，换一个文件名", target.display()));
        }
        let _ = h.call("Page.stopScreencast", json!({})).await;
        let frames = h
            .cdp
            .with_log(&h.session, |l| l.frames.take())
            .ok_or("没有进行中的录制，先用 action:start")?;
        if frames.is_empty() {
            return Err("录制期间页面没有变化，没有录到帧".into());
        }
        let count = frames.len();
        let out = target.clone();
        let bytes = tokio::task::spawn_blocking(move || encode_gif(&frames, &out))
            .await
            .map_err(|e| format!("GIF 编码任务失败：{e}"))??;
        Ok(text_result(
            &json!({ "path": target.display().to_string(), "frames": count, "bytes": bytes }),
        ))
    }

    fn encode_gif(frames: &[(Vec<u8>, f64)], path: &std::path::Path) -> Result<u64, String> {
        use image::codecs::gif::{GifEncoder, Repeat};
        use image::{Delay, Frame};
        let file = std::fs::File::create(path)
            .map_err(|e| format!("创建 {} 失败：{e}", path.display()))?;
        let mut enc = GifEncoder::new_with_speed(file, 10);
        enc.set_repeat(Repeat::Infinite)
            .map_err(|e| e.to_string())?;
        for (i, (jpeg, ts)) in frames.iter().enumerate() {
            // 每帧停留到下一帧出现为止；页面不动时浏览器不发帧，间隔可能很长，封顶 2 秒。
            let next = frames.get(i + 1).map_or(ts + 1.0, |f| f.1);
            let ms = ((next - ts) * 1000.0).clamp(50.0, 2000.0) as u32;
            let img = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg)
                .map_err(|e| format!("解码第 {} 帧失败：{e}", i + 1))?
                .to_rgba8();
            enc.encode_frame(Frame::from_parts(
                img,
                0,
                0,
                Delay::from_numer_denom_ms(ms, 1),
            ))
            .map_err(|e| format!("写入第 {} 帧失败：{e}", i + 1))?;
        }
        drop(enc);
        std::fs::metadata(path)
            .map(|m| m.len())
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::computer::key_event;
    use super::*;

    #[test]
    fn key_event_maps_shortcuts_without_text() {
        let (m, down) = key_event("ctrl+a").unwrap();
        assert_eq!(m, 2);
        assert_eq!(down["type"], "rawKeyDown");
        assert_eq!(down["windowsVirtualKeyCode"], 65);
        assert!(down.get("text").is_none());
    }

    #[test]
    fn key_event_enter_types_carriage_return() {
        let (m, down) = key_event("Enter").unwrap();
        assert_eq!(m, 0);
        assert_eq!(down["type"], "keyDown");
        assert_eq!(down["text"], "\r");
    }

    #[test]
    fn key_event_rejects_unknown() {
        assert!(key_event("hyper+a").is_err());
        assert!(key_event("foobar").is_err());
        assert_eq!(key_event("F5").unwrap().1["windowsVirtualKeyCode"], 116);
        // 46、39 是 Delete 和右方向键
        assert_eq!(key_event(".").unwrap().1["windowsVirtualKeyCode"], 190);
        assert_eq!(key_event("'").unwrap().1["windowsVirtualKeyCode"], 222);
        assert_eq!(key_event("@").unwrap().1["windowsVirtualKeyCode"], 50);
    }

    #[test]
    fn full_url_adds_https_only_when_missing() {
        assert_eq!(full_url("example.com/a"), "https://example.com/a");
        assert_eq!(full_url("http://x.cn"), "http://x.cn");
        assert_eq!(full_url("about:blank"), "about:blank");
    }

    #[test]
    fn filtered_keeps_newest_matches() {
        let lines = vec![
            "[log] a".to_string(),
            "[error] b".into(),
            "[error] c".into(),
        ];
        assert_eq!(
            filtered(lines.clone(), Some("error"), 1).unwrap(),
            "（另有更早的 1 条未显示）\n[error] c"
        );
        assert_eq!(
            filtered(lines, None, 10).unwrap(),
            "[log] a\n[error] b\n[error] c"
        );
        assert!(filtered(vec![], Some("("), 10).is_err());
    }

    /// 真机：开一个独立配置的 Edge，`cargo test --lib browser_live -- --ignored --nocapture`。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "真机：会打开 Edge 窗口"]
    async fn browser_live() {
        use axum::{response::Html, response::Redirect, routing::get, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let to_blocked = format!("http://localhost:{port}/plain");
        let form =
            "<input id=i autofocus><script>onbeforeunload = e => e.preventDefault()</script>";
        let hang = "<title>hang</title><script>setTimeout(() => { for (;;) {} }, 500)</script>";
        let app = Router::new()
            .route("/plain", get(|| async { Html("<title>plain</title>") }))
            .route("/form", get(move || async move { Html(form) }))
            .route("/hang", get(move || async move { Html(hang) }))
            .route(
                "/jump",
                get(move || async move { Redirect::temporary(&to_blocked) }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = crate::mobile::testing::state("browser-live");
        {
            let mut c = state.config.write().await;
            c.browser_enabled = true;
            c.browser_allow_all_sites = true;
            c.browser_blocked_sites = vec!["localhost".into()];
        }
        let url = |path: &str| format!("http://127.0.0.1:{port}/{path}");
        let go = |path: &str| {
            let args = navigate::NavigateArgs {
                tab_id: None,
                url: url(path),
            };
            navigate::handle(args, &state)
        };
        let act = |action: &str, text: &str| {
            let args = json!({ "action": action, "text": text });
            computer::handle(serde_json::from_value(args).unwrap(), &state)
        };

        let err = go("jump").await.unwrap_err();
        let h = state.browser.tab(&state, None).await.unwrap();
        println!(
            "跳到禁止网站：{err}；现在停在 {}",
            h.info().await.unwrap().0
        );
        assert_eq!(h.info().await.unwrap().0, "about:blank");

        go("form").await.unwrap();
        act("type", "ab").await.unwrap();
        act("key", "ArrowLeft").await.unwrap();
        act("key", ".").await.unwrap();
        let typed = h.eval("document.getElementById('i').value").await.unwrap();
        println!("在 a、b 之间按句号：{typed}");
        go("plain").await.unwrap();
        println!("填过表的页面能离开：{}", h.info().await.unwrap().0);
        assert_eq!(h.info().await.unwrap().0, url("plain"));

        go("hang").await.unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let t = std::time::Instant::now();
        let left = go("plain").await;
        println!(
            "离开卡死的页面：{left:?}，{:.1} 秒",
            t.elapsed().as_secs_f64()
        );

        let _ = h.cdp.call(None, "Browser.close", json!({})).await;
        assert_eq!(typed, "a.b");
        assert!(left.is_ok());
    }
}
