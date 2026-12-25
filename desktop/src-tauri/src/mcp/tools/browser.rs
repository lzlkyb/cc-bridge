//! 浏览器工具（规划文档第一期）：名字与 Claude 桌面应用内置浏览器的工具一致。
//!
//! 注册宏要求「模块名 = 工具名」，这里每个工具一个子模块，由 `tools/mod.rs` 重新导出，
//! 免得拆成 14 个文件。参数结构是我们按官方工具的用法设计的（官方原文拿不到）。

use std::sync::Arc;
use std::time::Instant;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::mcp::browser::{ax, site, Loaded, TabHandle};
use crate::mcp::tools::text_result;
use crate::state::AppState;

mod effect;
use effect::Before;

const DEFAULT_MAX_CHARS: usize = 20_000;
/// 打开网页时顺带列元素的字数上限。
const OPEN_MAX_CHARS: usize = 8_000;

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
    page_until(state, tab, site::deadline()).await
}

async fn page_until(
    state: &Arc<AppState>,
    tab: Option<u32>,
    until: Instant,
) -> Result<TabHandle, String> {
    let h = state.browser.tab(state, tab).await?;
    let mut url = h.info().await?.0;
    for _ in 0..5 {
        site::authorize(state, &url, until).await?;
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
async fn landed(
    state: &Arc<AppState>,
    h: &TabHandle,
    until: Instant,
) -> Result<(String, String), String> {
    let info = h.info().await?;
    // 网址为空是网页还没开始加载（很慢的网站），等它打开后由 page() 核对
    if info.0.is_empty() {
        return Ok(info);
    }
    if let Err(e) = site::authorize(state, &info.0, until).await {
        let _ = h.navigate("about:blank", until).await;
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

/// 打开网页的结果。`elements`：带上能操作的元素，省掉一次 read_page；`text`：带上正文，省掉一次 get_page_text。
async fn opened(
    state: &Arc<AppState>,
    h: &TabHandle,
    loaded: Loaded,
    (elements, text): (Option<bool>, Option<bool>),
    until: Instant,
) -> Result<Value, String> {
    let (url, title) = landed(state, h, until).await?;
    let mut out = json!({ "tabId": h.id, "url": url, "title": title, "loaded": loaded.json() });
    if elements == Some(true) {
        let nodes = ax_nodes(state, h).await?;
        let r = ax::render(&nodes, &ax::Filter::Interactive, OPEN_MAX_CHARS);
        out["elements"] = json!(r.text);
        if r.truncated {
            out["note"] = json!("元素太多，只列了前面的，其余用 find 找");
        }
    }
    if text != Some(true) {
        return Ok(text_result(&out));
    }
    let got = settled_text(state, h).await;
    // 等正文的时候网页可能又跳走了：再核对一次，跳到不让看的网站就不能把正文带回去
    let (url, title) = landed(state, h, until).await?;
    out["url"] = json!(url);
    out["title"] = json!(title);
    let (body, cut) = match got {
        Ok(v) if !url.is_empty() => v,
        _ => {
            out["text"] = json!("网页还在跳转，没读到正文，稍后用 get_page_text 读这个标签页");
            return Ok(text_result(&out));
        }
    };
    if cut {
        out["text"] = json!("正文太长，后面只有开头一部分，全文用 get_page_text");
    }
    let mut out = text_result(&out);
    if let Some(blocks) = out["content"].as_array_mut() {
        blocks.push(json!({ "type": "text", "text": body }));
    }
    Ok(out)
}

/// 靠脚本画出来的网页，加载完成时常常只有个空壳：等到正文不再变长，字少的多等一会儿，最多 1.5 秒。
async fn settled_text(state: &Arc<AppState>, h: &TabHandle) -> Result<(String, bool), String> {
    let start = Instant::now();
    let mut last = get_page_text::read(state, h, OPEN_MAX_CHARS).await?;
    let mut same = 0;
    while start.elapsed().as_millis() < 1500 {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let now = get_page_text::read(state, h, OPEN_MAX_CHARS).await?;
        same = if now.0.len() == last.0.len() {
            same + 1
        } else {
            0
        };
        last = now;
        let enough = match last.0.chars().count() {
            0 => continue,
            1..200 => 4,
            _ => 1,
        };
        if same >= enough {
            break;
        }
    }
    Ok(last)
}

/// 新开标签页并打开地址。先过授权再开页，被拒时不会留下空标签。
async fn open_url(
    state: &Arc<AppState>,
    url: Option<&str>,
    also: (Option<bool>, Option<bool>),
) -> Result<Value, String> {
    let until = site::deadline();
    let url = url.map(full_url);
    if let Some(u) = &url {
        site::authorize(state, u, until).await?;
    }
    let h = state.browser.create(state).await?;
    let loaded = match &url {
        Some(u) => h.navigate(u, until).await?,
        None => Loaded::Full,
    };
    opened(state, &h, loaded, also, until).await
}

async fn blocked_sites(state: &Arc<AppState>) -> Vec<String> {
    state.config.read().await.browser_blocked_sites.clone()
}

async fn ax_nodes(state: &Arc<AppState>, h: &TabHandle) -> Result<Vec<Value>, String> {
    Ok(h.ax_tree(&blocked_sites(state).await).await?.nodes)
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
        open_url(state, args.url.as_deref(), (None, None)).await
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
        #[schema(
            desc = "Also list the interactive elements, saving a read_page call. Default false."
        )]
        pub elements: Option<bool>,
        #[schema(desc = "Also return the page text, saving a get_page_text call. Default false.")]
        pub text: Option<bool>,
    }

    pub async fn handle(args: PreviewStartArgs, state: &Arc<AppState>) -> Result<Value, String> {
        open_url(state, Some(&args.url), (args.elements, args.text)).await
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
        #[schema(
            desc = "Also list the interactive elements, saving a read_page call. Default false."
        )]
        pub elements: Option<bool>,
        #[schema(desc = "Also return the page text, saving a get_page_text call. Default false.")]
        pub text: Option<bool>,
    }

    pub async fn handle(args: NavigateArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let url = match args.url.as_str() {
            "back" | "forward" => args.url.clone(),
            u => full_url(u),
        };
        let until = site::deadline();
        if url != "back" && url != "forward" {
            site::authorize(state, &url, until).await?;
        }
        let h = state.browser.tab(state, args.tab_id).await?;
        let loaded = h.navigate(&url, until).await?;
        opened(state, &h, loaded, (args.elements, args.text), until).await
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
        let tree = h.ax_tree(&blocked_sites(state).await).await?;
        let r = ax::render(
            &tree.nodes,
            &filter,
            args.max_chars.unwrap_or(DEFAULT_MAX_CHARS),
        );
        let (url, title) = h.info().await?;
        let mut tail = String::new();
        if r.truncated {
            tail += "\n……已截断。可用 filter:\"interactive\" 或 find 缩小范围。";
        }
        if tree.skipped > 0 {
            tail += &format!(
                "\n（{} 个内嵌页面属于用户禁止的网站，没有读取）",
                tree.skipped
            );
        }
        Ok(plain(format!(
            "标签页 {}：{title}\n{url}\n行首 [数字] 是元素编号，可传给 computer / form_input 的 ref。\n\n{}{tail}",
            h.id, r.text
        )))
    }
}

pub mod get_page_text {
    use super::*;

    /// innerText 不含 Shadow DOM 里的文字，另外收集，接在正文后面。
    /// 「1 hour ago」这类相对时间补上准确时间，并带上它旁边的文字，看得出说的是哪一条。
    const TEXT: &str = r#"(() => {
        if (!document.body) return '';
        const out = [document.body.innerText];
        const walk = root => {
            for (const host of root.querySelectorAll('*')) {
                const at = host.getAttribute('datetime');
                const shown = at && host.getClientRects().length ? (host.shadowRoot || host).textContent.trim() : '';
                if (shown && !/\d{4}/.test(shown)) {
                    let near = host.closest('li, tr') || host.parentElement;
                    while (near && !(near.innerText || '').trim()) near = near.parentElement;
                    const label = near ? near.innerText.trim().split('\n')[0].slice(0, 60) : '';
                    out.push(`${label} ${shown}（${at}）`);
                    continue;
                }
                if (!host.shadowRoot) continue;
                for (const c of host.shadowRoot.children) {
                    const t = /^(STYLE|SCRIPT|LINK|TEMPLATE)$/.test(c.tagName) ? '' : (c.innerText || '').trim();
                    if (t) out.push(t);
                }
                walk(host.shadowRoot);
            }
        };
        walk(document.body);
        return out.join('\n');
    })()"#;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct GetPageTextArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[serde(rename = "maxChars")]
        #[schema(desc = "Default 20000.")]
        pub max_chars: Option<usize>,
    }

    /// 正文（含内嵌页面），以及有没有截断。
    pub(super) async fn read(
        state: &Arc<AppState>,
        h: &TabHandle,
        max: usize,
    ) -> Result<(String, bool), String> {
        let mut text = h.eval(TEXT).await?.as_str().unwrap_or("").to_string();
        for (url, inner) in h.eval_frames(&blocked_sites(state).await, TEXT).await {
            if let Some(t) = inner.as_str().map(str::trim).filter(|t| !t.is_empty()) {
                text += &format!("\n\n[内嵌页面 {}]\n{t}", clip(&url, 100).0);
            }
        }
        Ok(clip(&text, max))
    }

    pub async fn handle(args: GetPageTextArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let h = page(state, args.tab_id).await?;
        let max = args.max_chars.unwrap_or(DEFAULT_MAX_CHARS);
        let (text, cut) = read(state, &h, max).await?;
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
        let r = ax::render(
            &ax_nodes(state, &h).await?,
            &ax::Filter::Query(&args.query),
            8_000,
        );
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
        #[schema(
            desc = "Instead of ref: the exact name of the element; must match exactly one interactive element."
        )]
        pub name: Option<String>,
        #[schema(desc = "[x, y] in pixels of the latest screenshot.")]
        pub coordinate: Option<Vec<f64>>,
        #[schema(
            desc = "screenshot: only this part, [x, y, width, height] in pixels of the latest screenshot."
        )]
        pub region: Option<[f64; 4]>,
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

    pub async fn handle(mut args: ComputerArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let until = site::deadline();
        let h = page_until(state, args.tab_id, until).await?;
        if args.action == "screenshot" {
            let (data, w, hgt) = h.screenshot(args.region).await?;
            let note = format!(
                "标签页 {}，截图 {w}×{hgt}。点击坐标按这张图的像素给。",
                h.id
            );
            return Ok(json!({ "content": [
                { "type": "image", "data": data, "mimeType": "image/jpeg" },
                { "type": "text", "text": note },
            ] }));
        }
        readonly_guard(state, &args.action).await?;
        // 滚动只是换个地方看，不必比较前后
        let before = if args.action == "scroll" {
            None
        } else {
            let nodes = match (&args.name, args.ref_id) {
                (Some(name), None) => {
                    let nodes = ax_nodes(state, &h).await?;
                    args.ref_id = Some(ax::named(&nodes, name, false)?);
                    Some(nodes)
                }
                _ => None,
            };
            Some(Before::take(state, &h, nodes.as_deref()).await?)
        };
        let mut out = perform(&h, &args).await?;
        if let Some(b) = before {
            b.report(state, &h, until, &mut out).await;
        }
        Ok(text_result(&out))
    }

    async fn perform(h: &TabHandle, args: &ComputerArgs) -> Result<Value, String> {
        let need_text = || {
            args.text
                .clone()
                .ok_or_else(|| format!("{} 需要 text 参数", args.action))
        };
        match args.action.as_str() {
            "left_click" | "right_click" | "double_click" | "hover" => {
                let (x, y) = point(h, args).await?;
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
                Ok(json!({ "done": args.action, "x": x.round(), "y": y.round() }))
            }
            "type" => {
                let text = need_text()?;
                if args.ref_id.is_some() || args.coordinate.is_some() {
                    let (x, y) = point(h, args).await?;
                    for kind in ["mousePressed", "mouseReleased"] {
                        h.call("Input.dispatchMouseEvent", json!({ "type": kind, "x": x, "y": y, "button": "left", "clickCount": 1 })).await?;
                    }
                }
                h.call("Input.insertText", json!({ "text": text })).await?;
                Ok(json!({ "done": "type", "chars": text.chars().count() }))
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
                Ok(json!({ "done": "key", "key": spec }))
            }
            "scroll" => {
                let (x, y) = if args.ref_id.is_some() || args.coordinate.is_some() {
                    point(h, args).await?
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
                Ok(json!({ "done": "scroll", "deltaX": dx, "deltaY": dy }))
            }
            other => Err(format!("不支持的 action：{other}")),
        }
    }

    /// 要操作的视口坐标。元素编号优先；坐标按截图像素给。
    async fn point(h: &TabHandle, args: &ComputerArgs) -> Result<(f64, f64), String> {
        if let Some(node) = args.ref_id {
            let at = h.center(node).await?;
            if !matches!(args.action.as_str(), "hover" | "scroll") {
                h.check_clickable(node).await?;
            }
            return Ok(at);
        }
        match args.coordinate.as_deref() {
            Some([x, y]) => Ok(h.from_shot(*x, *y)),
            _ => Err(format!(
                "{} 需要 ref、name 或 coordinate（[x, y]）",
                args.action
            )),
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
        if (el.type === 'file') return { ok: false, error: '这是「选择文件」框，网页不允许脚本填，请让用户自己选' };
        if (el.disabled || el.readOnly) return { ok: false, error: '这个字段是禁用或只读的' };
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
        // 数字框、日期框不认的内容会被浏览器直接清空
        if (now === '' && v !== '') return { ok: false, error: `这个 ${el.type} 框不接受「${v}」，现在是空的` };
        return { ok: true, value: now };
    }"#;

    #[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
    pub struct FormInputArgs {
        #[serde(rename = "tabId")]
        #[schema(desc = "Default: the current tab.")]
        pub tab_id: Option<u32>,
        #[serde(rename = "ref")]
        #[schema(desc = "Element number: the [number] in read_page / find.")]
        pub ref_id: Option<i64>,
        #[schema(desc = "Instead of ref: the exact field name; must match exactly one field.")]
        pub name: Option<String>,
        #[schema(desc = "For select: the option text or value; for checkbox: true / false.")]
        pub value: String,
    }

    pub async fn handle(args: FormInputArgs, state: &Arc<AppState>) -> Result<Value, String> {
        let until = site::deadline();
        let h = page_until(state, args.tab_id, until).await?;
        let nodes = ax_nodes(state, &h).await?;
        let node = match (args.ref_id, &args.name) {
            (Some(r), _) => r,
            (None, Some(name)) => ax::named(&nodes, name, true)?,
            (None, None) => return Err("要给 ref 或 name".into()),
        };
        let before = Before::take(state, &h, Some(&nodes)).await?;
        let result = h
            .call_on(node, SET_VALUE, json!([{ "value": args.value }]))
            .await?;
        if result["ok"] != true {
            let mut why = result["error"].as_str().unwrap_or("脚本出错").to_string();
            if let Some(o) = result.get("options") {
                why += &format!("，可选：{o}");
            }
            return Err(format!("填值失败：{why}"));
        }
        let mut out = json!({ "ref": node, "value": result["value"] });
        before.report(state, &h, until, &mut out).await;
        Ok(text_result(&out))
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
            &json!({ "path": crate::journal::display_path(&target), "frames": count, "bytes": bytes }),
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
        let late =
            format!("先出来的字<script>setTimeout(() => location = '{to_blocked}', 300)</script>");
        let form =
            "<input id=i autofocus><script>onbeforeunload = e => e.preventDefault()</script>";
        let hang = "<title>hang</title><script>setTimeout(() => { for (;;) {} }, 500)</script>";
        let app = Router::new()
            .route("/plain", get(|| async { Html("<title>plain</title>") }))
            .route("/late", get(move || async move { Html(late) }))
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
                elements: None,
                text: None,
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

        let late = json!({ "url": url("late"), "text": true });
        let late = navigate::handle(serde_json::from_value(late).unwrap(), &state).await;
        println!("等正文时跳到禁止网站：{late:?}");
        assert!(late.is_err());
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

    /// 真机：内嵌页面、遮挡、前进后退、缩放截图、操作后的反馈。
    /// `cargo test --lib browser_effects -- --ignored --nocapture`
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "真机：会打开 Edge 窗口"]
    async fn browser_effects_live() {
        use axum::{response::Html, routing::get, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let main = r#"<title>main</title><style>.p{position:absolute}</style>
            <button onclick="n.textContent='点了'">点我</button><p id=n>没点</p>
            <button onclick="setTimeout(() => n.textContent = '晚到', 300); fetch('/slow')">慢的</button>
            <button disabled>灰的</button><button onclick="alert('喂')">弹框</button>
            <input type=number aria-label=数字><input type=file aria-label=文件><input aria-label=姓名>
            <a href=/plain target=_blank>新窗口</a> <a href=/file download=a.txt>下载</a> <a href=/plain>普通</a>
            <button class=p style="top:200px;left:20px">被挡</button>
            <div class=p style="top:190px;left:10px;width:200px;height:60px;background:#ccc">遮罩</div>
            <iframe class=p style="top:300px;left:50px" src=/inner></iframe>
            <iframe class=p style="top:1500px;left:400px" src="http://localhost:PORT/inner"></iframe>
            <div id=host></div><script>host.attachShadow({mode:'open'}).innerHTML = '<p>影子文字</p>'</script>
            <div>小明发布 <b><r-t id=ago datetime="2026-01-02T03:04:05Z">x</r-t></b></div>
            <script>ago.attachShadow({mode:'open'}).innerHTML = '1 hour ago'</script>
            <time datetime="2026-01-02">2026 年 1 月 2 日</time>"#
            .replace("PORT", &port.to_string());
        let inner = "<button onclick=\"this.textContent='内层点了'\">内层按钮</button><input aria-label=内层输入>";
        let app = Router::new()
            .route("/main", get(move || async move { Html(main) }))
            .route("/inner", get(move || async move { Html(inner) }))
            .route("/file", get(|| async { "x" }))
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    "ok"
                }),
            )
            .route(
                "/plain",
                get(|| async { Html("<title>plain</title>普通页") }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let state = crate::mobile::testing::state("browser-effects-live");
        {
            let mut c = state.config.write().await;
            c.browser_enabled = true;
            c.browser_allow_all_sites = true;
        }
        let text = |v: Value| {
            let b = v["content"].as_array().unwrap().last().unwrap().clone();
            b["text"].as_str().unwrap().to_string()
        };
        let t0 = Instant::now();
        let go = |url: String| {
            let v = json!({ "url": url, "elements": true });
            navigate::handle(serde_json::from_value(v).unwrap(), &state)
        };
        let act = |v: Value| {
            let state = state.clone();
            async move {
                let t = Instant::now();
                let r = computer::handle(serde_json::from_value(v.clone()).unwrap(), &state).await;
                let r = r.map(text);
                println!("{v} {}ms\n    {r:?}", t.elapsed().as_millis());
                r
            }
        };
        let fill = |name: &str, value: &str| {
            let v = json!({ "name": name, "value": value });
            form_input::handle(serde_json::from_value(v).unwrap(), &state)
        };
        let r = text(go(format!("http://127.0.0.1:{port}/main")).await.unwrap());
        println!("打开 {}ms {r}", t0.elapsed().as_millis());
        assert!(r.contains("点我") && r.contains("内层按钮"));
        let h = state.browser.tab(&state, None).await.unwrap();
        let deny = json!({ "behavior": "deny" });
        h.cdp
            .call(None, "Browser.setDownloadBehavior", deny)
            .await
            .unwrap();
        let click = |name: &str| act(json!({ "action": "left_click", "name": name }));
        let mut bad = vec![];
        let mut want = |what: &str, r: Result<String, String>, ok: bool, has: &str| {
            let s = r.clone().unwrap_or_else(|e| e);
            if r.is_ok() != ok || !s.contains(has) {
                bad.push(format!("{what}：{s}"));
            }
        };
        want("点击", click("点我").await, true, "点了");
        want("慢的", click("慢的").await, true, "晚到");
        want("灰的", click("灰的").await, false, "禁用");
        want("被挡", click("被挡").await, false, "遮罩");
        want("重名", click("内层按钮").await, false, "2 个");
        want("弹框", click("弹框").await, true, "alert");
        want("下载", click("下载").await, true, "a.txt");
        want(
            "数字框",
            fill("数字", "abc").await.map(text),
            false,
            "不接受",
        );
        want("数字框", fill("数字", "12").await.map(text), true, "12");
        want("姓名", fill("姓名", "张三").await.map(text), true, "张三");

        let nodes = ax_nodes(&state, &h).await.unwrap();
        let refs = |name: &str| -> Vec<i64> {
            let hit = nodes.iter().filter(|n| {
                n["name"]["value"] == name
                    && ["button", "textbox"]
                        .map(Value::from)
                        .contains(&n["role"]["value"])
            });
            hit.filter_map(|n| n["backendDOMNodeId"].as_i64()).collect()
        };
        let v = json!({ "ref": refs("文件")[0], "value": "a" });
        let v = form_input::handle(serde_json::from_value(v).unwrap(), &state).await;
        want("文件", v.map(text), false, "选择文件");
        // 之后原来的标签页就在后台了：内嵌页面还没画过，点它照样要有效
        want("新标签", click("新窗口").await, true, "newTabs");
        let (buttons, boxes) = (refs("内层按钮"), refs("内层输入"));
        println!("内嵌页面 {buttons:?} {boxes:?}");
        for r in &buttons {
            let v = json!({ "action": "left_click", "ref": r });
            want("内嵌点击", act(v).await, true, "内层点了");
        }
        for r in &boxes {
            let v = json!({ "ref": r, "value": "里面" });
            let v = form_input::handle(serde_json::from_value(v).unwrap(), &state).await;
            want("内嵌填值", v.map(text), true, "里面");
        }
        let page = get_page_text::handle(serde_json::from_value(json!({})).unwrap(), &state);
        let page = page.await.map(text);
        want("正文", page.clone(), true, "影子文字");
        want("正文", page.clone(), true, "内嵌页面");
        let exact = "小明发布 1 hour ago（2026-01-02T03:04:05Z）";
        want("相对时间", page.clone(), true, exact);
        assert!(!page.unwrap().contains("（2026-01-02）"));

        // 按截图坐标点：整页、局部各一次
        h.eval("scrollTo(0, 0); n.textContent = '没点'")
            .await
            .unwrap();
        let (cx, cy) = h.center(refs("点我")[0]).await.unwrap();
        let (_, w, _) = h.screenshot(None).await.unwrap();
        let vw = h.eval("[innerWidth, devicePixelRatio]").await.unwrap();
        let s = w as f64 / vw[0].as_f64().unwrap();
        println!("截图宽 {w}，页面 {vw}，比例 {s:.3}");
        let v = json!({ "action": "left_click", "coordinate": [cx * s, cy * s] });
        want("坐标", act(v).await, true, "点了");
        h.eval("n.textContent = '没点'").await.unwrap();
        let (_, w, _) = h
            .screenshot(Some([0.0, 0.0, 200.0 * s, 100.0 * s]))
            .await
            .unwrap();
        println!("局部截图宽 {w}");
        let z = w as f64 / 200.0;
        let v = json!({ "action": "left_click", "coordinate": [cx * z, cy * z] });
        want("局部坐标", act(v).await, true, "点了");

        want("跳转", click("普通").await, true, "新网页");
        for (to, title) in [("back", "main"), ("forward", "plain")] {
            let t = Instant::now();
            let r = go(to.into()).await.map(text);
            println!("{to} {}ms", t.elapsed().as_millis());
            want(to, r, true, title);
            assert!(t.elapsed().as_secs() < 5);
        }
        want(
            "前进到头",
            go("forward".into()).await.map(text),
            false,
            "没有网页",
        );
        want(
            "file",
            go("file:///C:/".into()).await.map(text),
            false,
            "http/https",
        );

        let mut ids = vec![];
        for _ in 0..4 {
            let v = json!({ "url": format!("http://127.0.0.1:{port}/plain") });
            preview_start::handle(serde_json::from_value(v).unwrap(), &state)
                .await
                .unwrap();
            ids.push(state.browser.tab(&state, None).await.unwrap().id);
        }
        let t = Instant::now();
        for id in ids {
            state.browser.close(&state, id).await.unwrap();
        }
        let closing = t.elapsed();
        println!("连着关 4 个标签页 {}ms", closing.as_millis());
        let _ = h.cdp.call(None, "Browser.close", json!({})).await;
        assert!(closing.as_secs() < 2);
        assert!(bad.is_empty(), "{}", bad.join("\n"));
        assert_eq!((buttons.len(), boxes.len()), (2, 2));
    }
}
