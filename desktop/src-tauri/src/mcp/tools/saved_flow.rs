//! MCP 工具：saved_flow。把刚做成功的一串网页 / 电脑操作存下来，以后换几个值一次重放，不用再逐步看界面。
//!
//! 重放就是跑一次 batch，权限、只读模式、审计、时限都沿用那边的。保存时和代入参数后各检查一遍：
//! 只能按名字找控件（编号、坐标下次就变了）；保存、提交、审批、付款、删除这类步骤不收。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::batch::{self, BatchArgs, BatchOp};
use super::text_result;
use crate::mcp::http::resolve_tool_name;
use crate::state::AppState;

/// 能存的工具。javascript_tool、run_command 一类能绕过下面的检查，不收。
const ALLOWED: &[&str] = &[
    "open_application",
    "app_batch",
    "app_fill_form",
    "app_type",
    "app_key",
    "app_snapshot",
    "wait_until",
    "preview_start",
    "tabs_create",
    "navigate",
    "computer",
    "form_input",
    "find",
    "get_page_text",
    "read_page",
];
/// 只在这一次有效的定位方式。
const UNSTABLE: &[&str] = &["element", "ref", "tabId", "coordinate"];
/// 不会触发提交的按键。
const KEYS: &[&str] = &[
    "tab",
    "shift+tab",
    "esc",
    "escape",
    "up",
    "down",
    "left",
    "right",
    "arrowup",
    "arrowdown",
    "arrowleft",
    "arrowright",
    "pageup",
    "pagedown",
    "home",
    "end",
];
const RISKY: &[&str] = &[
    "保存", "提交", "审批", "审核", "批准", "弃审", "签字", "付款", "支付", "转账", "汇款", "结算",
    "下单", "购买", "发送", "发布", "删除", "确认", "送审", "驳回", "退款", "作废",
];
const RISKY_WORDS: &[&str] = &[
    "save", "submit", "confirm", "approve", "pay", "transfer", "checkout", "purchase", "buy",
    "send", "publish", "delete", "remove",
];

static HOLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{\{(\w+)\}\}").unwrap());
/// 读出、改、写回是一件事，并发保存不能互相覆盖。
static FILE: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize, cc_bridge_macros::ToolSchema)]
pub struct SavedFlowArgs {
    #[schema(values = "list|save|run|delete")]
    pub action: String,
    pub name: Option<String>,
    #[schema(desc = "save: what it does.")]
    pub description: Option<String>,
    #[schema(
        desc = "save: same format as batch.operations; write {{name}} where a value changes."
    )]
    pub operations: Option<Vec<BatchOp>>,
    #[schema(desc = "run: a value for each {{name}}.")]
    pub params: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Flow {
    description: String,
    operations: Vec<BatchOp>,
}

type Flows = BTreeMap<String, Flow>;

pub async fn handle(args: SavedFlowArgs, state: &Arc<AppState>) -> Result<Value, String> {
    let file = state.data_dir.join("flows.json");
    let name = args.name.as_deref().map(str::trim).unwrap_or("");
    if name.is_empty() && args.action != "list" {
        return Err("要给 name".into());
    }
    match args.action.as_str() {
        "list" => Ok(plain(&render(&load(&file)?))),
        "save" => {
            let flow = Flow {
                description: args.description.unwrap_or_default(),
                operations: args.operations.unwrap_or_default(),
            };
            if flow.operations.is_empty() {
                return Err("要给 operations".into());
            }
            check(&flow.operations)?;
            let holes = holes(&flow.operations);
            change(&file, |all| {
                all.insert(name.into(), flow);
                Ok(())
            })?;
            Ok(plain(&format!("已保存「{name}」{}", needs(&holes))))
        }
        "delete" => {
            change(&file, |all| match all.remove(name) {
                Some(_) => Ok(()),
                None => Err(missing(name, all)),
            })?;
            Ok(plain(&format!("已删除「{name}」")))
        }
        "run" => {
            let all = load(&file)?;
            let flow = all.get(name).ok_or_else(|| missing(name, &all))?;
            let operations = filled(&flow.operations, args.params.as_ref())?;
            check(&operations)?;
            let total = operations.len();
            let args = BatchArgs {
                operations,
                stop_on_error: true,
            };
            Ok(summary(total, batch::handle(args, state).await?))
        }
        a => Err(format!(
            "action 只能是 list、save、run、delete，收到「{a}」"
        )),
    }
}

fn plain(s: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": s }] })
}

fn load(file: &Path) -> Result<Flows, String> {
    match std::fs::read(file) {
        Ok(b) => serde_json::from_slice(&b).map_err(|e| format!("流程文件读不出来：{e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Flows::new()),
        Err(e) => Err(format!("流程文件打不开：{e}")),
    }
}

fn change(file: &Path, f: impl FnOnce(&mut Flows) -> Result<(), String>) -> Result<(), String> {
    let _one = FILE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load(file)?;
    f(&mut all)?;
    // 先写旁边再改名：写到一半断电也不会把已有的流程弄丢
    let tmp = file.with_extension("tmp");
    let text = serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text)
        .and_then(|_| std::fs::rename(&tmp, file))
        .map_err(|e| format!("流程文件写不进去：{e}"))
}

fn missing(name: &str, all: &Flows) -> String {
    let names: Vec<&str> = all.keys().map(String::as_str).collect();
    format!("没有叫「{name}」的流程，现有：{}", names.join("、"))
}

fn needs(holes: &BTreeSet<String>) -> String {
    if holes.is_empty() {
        return String::new();
    }
    let all: Vec<&str> = holes.iter().map(String::as_str).collect();
    format!("（参数：{}）", all.join("、"))
}

fn render(all: &Flows) -> String {
    if all.is_empty() {
        return "还没有保存过流程。".into();
    }
    let line = |(name, f): (&String, &Flow)| {
        let (n, holes) = (f.operations.len(), needs(&holes(&f.operations)));
        format!("{name}{holes}：{}，{n} 步", f.description)
    };
    all.iter().map(line).collect::<Vec<_>>().join("\n")
}

fn holes(ops: &[BatchOp]) -> BTreeSet<String> {
    let text = serde_json::to_string(ops).unwrap_or_default();
    HOLE.captures_iter(&text)
        .map(|c| c[1].to_string())
        .collect()
}

/// 把 {{名字}} 换成这次的值。
fn filled(ops: &[BatchOp], params: Option<&Value>) -> Result<Vec<BatchOp>, String> {
    let empty = Map::new();
    let given = params.and_then(Value::as_object).unwrap_or(&empty);
    let lack: Vec<String> = holes(ops)
        .into_iter()
        .filter(|h| !given.contains_key(h))
        .collect();
    if !lack.is_empty() {
        return Err(format!("params 里还缺：{}", lack.join("、")));
    }
    let mut ops = ops.to_vec();
    for op in &mut ops {
        put(&mut op.arguments, given);
    }
    Ok(ops)
}

fn put(v: &mut Value, given: &Map<String, Value>) {
    match v {
        Value::String(s) => {
            let new = HOLE.replace_all(s, |c: &regex::Captures| match &given[&c[1]] {
                Value::String(x) => x.clone(),
                x => x.to_string(),
            });
            *s = new.into_owned();
        }
        Value::Array(a) => a.iter_mut().for_each(|x| put(x, given)),
        Value::Object(o) => o.values_mut().for_each(|x| put(x, given)),
        _ => {}
    }
}

fn check(ops: &[BatchOp]) -> Result<(), String> {
    let tools = super::registry::all_tools();
    for (i, op) in ops.iter().enumerate() {
        let tool = resolve_tool_name(&op.tool, tools).map_or(op.tool.as_str(), |t| t.name);
        let checked = if ALLOWED.contains(&tool) {
            stable(&op.arguments).and_then(|_| harmless(tool, &op.arguments))
        } else {
            Err("这个工具不能存进流程".into())
        };
        checked.map_err(|e| format!("第 {} 步 {tool}：{e}", i + 1))?;
    }
    Ok(())
}

/// 下次还能找到同一个地方。
fn stable(v: &Value) -> Result<(), String> {
    match v {
        Value::Object(o) => {
            for (k, x) in o {
                if UNSTABLE.contains(&k.as_str()) && !x.is_null() {
                    return Err(format!("{k} 下次就变了，改用名字"));
                }
                let number = |s: &str| s.trim().parse::<i64>().is_ok();
                if k == "app" && x.as_str().is_none_or(number) {
                    return Err("app 要写程序名或窗口标题，不能用窗口编号".into());
                }
                stable(x)?;
            }
            Ok(())
        }
        Value::Array(a) => a.iter().try_for_each(stable),
        // 换行就是按回车，很多界面里等于提交
        Value::String(s) if s.contains(['\n', '\r']) => Err("文字里不能有换行".into()),
        _ => Ok(()),
    }
}

fn harmless(tool: &str, args: &Value) -> Result<(), String> {
    let text = |v: &Value, k: &str| v[k].as_str().unwrap_or("").to_string();
    let key = |k: String| {
        let plain = k.to_lowercase().replace(['_', ' '], "");
        if KEYS.contains(&plain.as_str()) {
            return Ok(());
        }
        Err(format!(
            "按键「{k}」可能会提交，流程里只收 Tab、Esc、方向键和翻页"
        ))
    };
    let click = |v: &Value| {
        let name = text(v, "name");
        if name.trim().is_empty() {
            return Err("点击要写 name".to_string());
        }
        if risky(&name) {
            return Err(format!("「{name}」这类步骤不自动重放，用户同意后单独做"));
        }
        Ok(())
    };
    match tool {
        "app_key" => key(text(args, "key")),
        "app_batch" => args["steps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|s| s["action"] == "click")
            .try_for_each(click),
        "computer" => match text(args, "action").as_str() {
            "left_click" | "double_click" => click(args),
            "key" => key(text(args, "text")),
            // 打字前会先点一下 name 指的元素，它可能是按钮
            "type" if !args["name"].is_null() => click(args),
            "type" | "hover" | "scroll" | "screenshot" => Ok(()),
            a => Err(format!("不能存 {a}")),
        },
        _ => Ok(()),
    }
}

fn risky(name: &str) -> bool {
    let low = name.to_lowercase();
    // 中文按钮常在字中间加空格对齐，如「保 存」
    let tight: String = low.chars().filter(|c| !c.is_whitespace()).collect();
    RISKY.iter().any(|w| tight.contains(w))
        || low
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|w| RISKY_WORDS.contains(&w))
}

/// 中间步骤里说「可能没做成」的话，连同是第几步：只看最后一步会漏掉。最后一步的结果本来就给全。
fn doubts(results: &Value, total: usize) -> Vec<String> {
    fn texts<'a>(v: &'a Value, out: &mut Vec<&'a str>) {
        match v {
            Value::String(s) => out.extend(s.lines()),
            Value::Array(a) => a.iter().for_each(|x| texts(x, out)),
            Value::Object(o) => o.values().for_each(|x| texts(x, out)),
            _ => {}
        }
    }
    let mut out = vec![];
    for (i, r) in results.as_array().into_iter().flatten().enumerate() {
        let mut lines = vec![];
        if i + 1 < total {
            texts(r, &mut lines);
        }
        let hits = lines.into_iter().filter(|l| {
            ["请核对", "没生效", "没有变化", "没能读回", "没有读回"]
                .iter()
                .any(|w| l.contains(w))
        });
        out.extend(hits.map(|l| format!("第 {} 步：{l}", i + 1)));
    }
    out
}

/// 只留做到哪一步和最后一步的结果：中间步骤的界面模型不必再看。
fn summary(total: usize, mut out: Value) -> Value {
    let text = out["content"][0]["text"].as_str().unwrap_or("");
    let all: Value = serde_json::from_str(text).unwrap_or_default();
    let done = all["executed"].as_u64().unwrap_or(0) as usize;
    let last = all["results"].as_array().and_then(|r| r.last());
    let last = last.cloned().unwrap_or_default();
    let body = ["data", "text", "result"]
        .iter()
        .find_map(|k| last.get(*k))
        .unwrap_or(&last)
        .clone();
    let failed = !all["failed"].is_null();
    let mut info = json!({ "done": done - usize::from(failed), "total": total, "last": body });
    // 打开网页时带回的正文在这里
    let doubts = doubts(&all["results"], total);
    if !doubts.is_empty() {
        info["check"] = json!(doubts);
    }
    if let Some(more) = last.get("notes") {
        info["more"] = more.clone();
    }
    if failed {
        info["stopped"] = json!(format!(
            "第 {done} 步 {}：{}。前面的已经做了，接着手动做，不要从头重放",
            last["tool"].as_str().unwrap_or(""),
            last["error"].as_str().unwrap_or("")
        ));
    } else if done < total {
        info["stopped"] = json!(format!("时间用完了，第 {} 步起没有做", done + 1));
    }
    out["content"][0] = text_result(&info)["content"][0].clone();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ops(v: Value) -> Vec<BatchOp> {
        serde_json::from_value(v).unwrap()
    }

    fn click(name: &str) -> Vec<BatchOp> {
        ops(
            json!([{ "tool": "app_batch", "arguments": { "app": "UClient.exe", "steps": [
                { "action": "fill", "name": "审批意见", "text": "{{意见}}" },
                { "action": "click", "name": name },
            ] } }]),
        )
    }

    #[test]
    fn only_repeatable_and_harmless_steps_are_accepted() {
        assert_eq!(check(&click("查询")), Ok(()));
        assert_eq!(check(&click("确定")), Ok(()));
        assert_eq!(check(&click("Payment list")), Ok(()));
        for bad in ["保存", "保 存(S)", "提交审批", "Save as", "Pay now", ""] {
            assert!(check(&click(bad)).is_err(), "{bad}");
        }
        for (tool, args) in [
            ("run_command", json!({ "command": "dir" })),
            ("javascript_tool", json!({ "code": "1" })),
            ("app_key", json!({ "app": "a.exe", "key": "ctrl+s" })),
            ("app_key", json!({ "app": "a.exe", "key": "enter" })),
            ("app_snapshot", json!({ "app": "123" })),
            ("app_type", json!({ "app": "a.exe", "text": "好\n" })),
            (
                "app_type",
                json!({ "app": "a.exe", "text": "好", "element": 3 }),
            ),
            ("computer", json!({ "action": "left_click", "ref": 5 })),
            (
                "computer",
                json!({ "action": "left_click", "name": "Submit" }),
            ),
            ("computer", json!({ "action": "key", "text": "Enter" })),
            (
                "computer",
                json!({ "action": "type", "name": "提交", "text": "好" }),
            ),
        ] {
            let one = ops(json!([{ "tool": tool, "arguments": args }]));
            assert!(check(&one).is_err(), "{tool} {args}");
        }
        let tab =
            ops(json!([{ "tool": "app_key", "arguments": { "app": "a.exe", "key": "Tab" } }]));
        assert_eq!(check(&tab), Ok(()));
    }

    #[test]
    fn values_are_filled_in_and_checked_again() {
        let flow = click("{{按钮}}");
        assert_eq!(check(&flow), Ok(()));
        assert!(filled(&flow, None).unwrap_err().contains("按钮"));
        let run = |button: &str| {
            let given = json!({ "按钮": button, "意见": 5 });
            filled(&flow, Some(&given)).unwrap()
        };
        let good = run("查询");
        assert_eq!(check(&good), Ok(()));
        assert_eq!(good[0].arguments["steps"][0]["text"], "5");
        assert!(check(&run("提交")).is_err(), "不能靠参数绕过去");
    }

    #[test]
    fn flows_are_kept_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("flows.json");
        assert!(load(&file).unwrap().is_empty());
        let flow = Flow {
            description: "查单据".into(),
            operations: click("查询"),
        };
        change(&file, |all| {
            all.insert("查询".into(), flow);
            Ok(())
        })
        .unwrap();
        assert_eq!(
            render(&load(&file).unwrap()),
            "查询（参数：意见）：查单据，1 步"
        );
        std::fs::write(&file, "坏了").unwrap();
        assert!(change(&file, |_| Ok(())).is_err(), "读不出来时不能覆盖");
    }

    /// 真机：计算器和本地网页各存一个流程，换参数重放。`cargo test --lib flow_live -- --ignored --nocapture`
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "真机：会打开计算器和 Edge 窗口"]
    async fn flow_live() {
        use axum::{response::Html, routing::get, Router};
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let page = "<title>q</title><input aria-label=单号 id=i>\
            <button onclick=\"p.textContent='查到了 '+i.value\">查询</button><p id=p></p>\
            <script>setTimeout(() => document.body.append('晚出来的正文'), 400)</script>";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route("/", get(move || async move { Html(page) }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let open = || {
            let all = crate::mcp::desktop::windows().unwrap();
            crate::mcp::desktop::find_app(&all, "计算器").is_some()
        };
        assert!(!open(), "先关掉已经开着的计算器");
        crate::mcp::desktop::open("calc").unwrap();
        while !open() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        let state = crate::mobile::testing::state("flow-live");
        {
            let mut c = state.config.write().await;
            c.browser_enabled = true;
            c.browser_allow_all_sites = true;
            c.desktop_enabled = true;
            c.desktop_control = true;
        }
        let call = |v: Value| {
            let state = state.clone();
            async move {
                let t = std::time::Instant::now();
                let r = handle(serde_json::from_value(v.clone()).unwrap(), &state).await;
                let r = r.map(|v| v["content"][0]["text"].as_str().unwrap().to_string());
                println!(
                    "{} {} {}ms\n    {r:?}",
                    v["action"],
                    v["params"],
                    t.elapsed().as_millis()
                );
                r
            }
        };
        let press = |name: &str| json!({ "action": "click", "name": name });
        let calc = json!([
            { "tool": "wait_until", "arguments": { "app": "计算器", "until": "stable" } },
            { "tool": "app_batch", "arguments": { "app": "计算器", "steps": [
                press("清除"), press("{{甲}}"), press("乘以"), press("{{乙}}"), press("等于"),
            ] } },
            { "tool": "app_snapshot", "arguments": { "app": "计算器", "find": "显示为" } },
        ]);
        let web = json!([
            { "tool": "preview_start", "arguments": { "url": format!("http://127.0.0.1:{port}/"), "text": true } },
            { "tool": "form_input", "arguments": { "name": "单号", "value": "{{单号}}" } },
            { "tool": "computer", "arguments": { "action": "left_click", "name": "查询" } },
            { "tool": "get_page_text", "arguments": {} },
        ]);
        for (name, ops) in [("乘法", calc), ("查单", web)] {
            let v =
                json!({ "action": "save", "name": name, "description": name, "operations": ops });
            call(v).await.unwrap();
        }
        let list = call(json!({ "action": "list" })).await.unwrap();
        let run = |name: &str, params: Value| {
            call(json!({ "action": "run", "name": name, "params": params }))
        };
        let six = run("乘法", json!({ "甲": "二", "乙": "三" }))
            .await
            .unwrap();
        let many = run("乘法", json!({ "甲": "七", "乙": "八" }))
            .await
            .unwrap();
        let wrong = run("乘法", json!({ "甲": "没有的键", "乙": "八" })).await;
        let web = run("查单", json!({ "单号": "A-17" })).await.unwrap();
        let open = json!({ "url": format!("http://127.0.0.1:{port}/"), "text": true });
        let open = serde_json::from_value(open).unwrap();
        let opened = crate::mcp::tools::preview_start::handle(open, &state).await;
        let h = state.browser.tab(&state, None).await.unwrap();
        let _ = h.cdp.call(None, "Browser.close", json!({})).await;
        let close = json!({ "app": "计算器", "steps": [press("关闭 计算器")] });
        let close = serde_json::from_value(close).unwrap();
        let _ = crate::mcp::tools::app_batch::handle(close, &state).await;
        assert!(list.contains("乘法（参数："));
        assert!(six.contains("显示为 6」"), "{six}");
        assert!(many.contains("显示为 56」"), "{many}");
        let wrong = wrong.unwrap();
        assert!(
            wrong.contains("第 2 步") && wrong.contains("没有的键"),
            "{wrong}"
        );
        assert!(web.contains("查到了 A-17"), "{web}");
        let opened = opened.unwrap()["content"][1]["text"].to_string();
        assert!(opened.contains("晚出来的正文"), "{opened}");
    }

    #[test]
    fn the_result_says_where_it_stopped() {
        let wrap = |v: Value| text_result(&v);
        let read = |v: Value| -> Value {
            serde_json::from_str(v["content"][0]["text"].as_str().unwrap()).unwrap()
        };
        let ok = json!({ "executed": 2, "results": [
            { "index": 0, "ok": true, "data": { "long": 1 } },
            { "index": 1, "ok": true, "text": "完" },
        ] });
        assert_eq!(
            read(summary(2, wrap(ok))),
            json!({ "done": 2, "total": 2, "last": "完" })
        );
        let quiet = json!({ "executed": 2, "results": [
            { "index": 0, "ok": true, "data": { "steps": "1. 完成 已填「编码」，但读回是空的，可能没填进去，请核对
2. 完成" } },
            { "index": 1, "ok": true, "text": "完" },
        ] });
        let quiet = read(summary(2, wrap(quiet)));
        assert_eq!(quiet["check"].as_array().unwrap().len(), 1);
        assert!(quiet["check"][0].as_str().unwrap().starts_with("第 1 步"));
        let bad = json!({ "executed": 1, "failed": 1, "results": [
            { "index": 0, "tool": "app_batch", "ok": false, "error": "找不到「查询」", "data": { "done": 0 } },
        ] });
        let bad = read(summary(3, wrap(bad)));
        assert_eq!(bad["done"], 0);
        assert!(bad["stopped"]
            .as_str()
            .unwrap()
            .contains("第 1 步 app_batch：找不到"));
    }
}
