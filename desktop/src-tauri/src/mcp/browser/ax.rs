//! 把调试协议返回的无障碍树（`Accessibility.getFullAXTree`）压成模型好读的文本。
//!
//! 每行开头的 `[数字]` 是浏览器的 backendDOMNodeId：同一个页面内稳定，
//! `computer` / `form_input` 直接拿它定位元素，所以不用另存一张「编号 → 元素」的对应表。

use std::collections::HashMap;

use serde_json::Value;

/// 能直接操作的角色，`interactive` 过滤只留这些。
const INTERACTIVE: &[&str] = &[
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "checkbox",
    "radio",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "tab",
    "option",
    "switch",
    "slider",
    "spinbutton",
    "listbox",
    "treeitem",
];
/// 只是包一层、本身没有信息的角色：不输出，子节点上提一级。
const TRANSPARENT: &[&str] = &[
    "generic",
    "none",
    "presentation",
    "InlineTextBox",
    "LineBreak",
];
/// 值为真时要写进行尾的状态。
const STATES: &[&str] = &[
    "checked", "selected", "expanded", "disabled", "focused", "required",
];

pub enum Filter<'a> {
    All,
    Interactive,
    Query(&'a str),
}

pub struct Rendered {
    pub text: String,
    pub lines: usize,
    pub truncated: bool,
}

pub fn render(nodes: &[Value], filter: &Filter, max_chars: usize) -> Rendered {
    let by_id: HashMap<&str, &Value> = nodes
        .iter()
        .filter_map(|n| Some((n["nodeId"].as_str()?, n)))
        .collect();
    let query = match filter {
        Filter::Query(q) => q.to_lowercase(),
        _ => String::new(),
    };
    let mut out = Rendered {
        text: String::new(),
        lines: 0,
        truncated: false,
    };
    let mut chars = 0;
    let mut stack: Vec<(&Value, usize, String)> = nodes
        .first()
        .map(|r| (r, 0, String::new()))
        .into_iter()
        .collect();
    while let Some((node, depth, parent_name)) = stack.pop() {
        let role = node["role"]["value"].as_str().unwrap_or("");
        let name = node["name"]["value"].as_str().unwrap_or("").trim();
        // 链接、按钮下面的文字节点和它们自己的名字一样，再印一遍只是占地方。
        let skip = node["ignored"].as_bool().unwrap_or(false)
            || TRANSPARENT.contains(&role)
            || (role == "StaticText" && (name.is_empty() || name == parent_name));
        let show = !skip
            && match filter {
                Filter::All => true,
                Filter::Interactive => INTERACTIVE.contains(&role),
                Filter::Query(_) => line(node, role, name, 0).to_lowercase().contains(&query),
            };
        let mut child_depth = depth;
        if show {
            let indent = if matches!(filter, Filter::All) {
                depth
            } else {
                0
            };
            let l = line(node, role, name, indent);
            chars += l.chars().count();
            if chars > max_chars {
                out.truncated = true;
                break;
            }
            out.text.push_str(&l);
            out.lines += 1;
            child_depth += 1;
        }
        let next_parent = if skip { parent_name } else { name.to_string() };
        for child in node["childIds"].as_array().into_iter().flatten().rev() {
            if let Some(n) = child.as_str().and_then(|id| by_id.get(id)) {
                stack.push((n, child_depth, next_parent.clone()));
            }
        }
    }
    out
}

fn line(node: &Value, role: &str, name: &str, depth: usize) -> String {
    let mut s = "  ".repeat(depth);
    if let Some(id) = node["backendDOMNodeId"].as_i64() {
        s += &format!("[{id}] ");
    }
    s += role;
    if !name.is_empty() {
        s += &format!(" \"{}\"", clip(name, 100));
    }
    match &node["value"]["value"] {
        Value::String(v) if !v.is_empty() => s += &format!(" value=\"{}\"", clip(v, 100)),
        Value::Number(v) => s += &format!(" value={v}"),
        _ => {}
    }
    for p in node["properties"].as_array().into_iter().flatten() {
        let key = p["name"].as_str().unwrap_or("");
        if !STATES.contains(&key) {
            continue;
        }
        match &p["value"]["value"] {
            Value::Bool(true) => s += &format!(" {key}"),
            Value::String(v) if v != "false" => s += &format!(" {key}={v}"),
            _ => {}
        }
    }
    s.push('\n');
    s
}

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).chain("…".chars()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tree() -> Vec<Value> {
        vec![
            json!({"nodeId":"1","role":{"value":"RootWebArea"},"name":{"value":"登录"},"childIds":["2"],"backendDOMNodeId":1}),
            json!({"nodeId":"2","role":{"value":"generic"},"childIds":["3","5","6"]}),
            json!({"nodeId":"3","role":{"value":"link"},"name":{"value":"帮助"},"childIds":["4"],"backendDOMNodeId":30}),
            json!({"nodeId":"4","role":{"value":"StaticText"},"name":{"value":"帮助"},"backendDOMNodeId":31}),
            json!({"nodeId":"5","role":{"value":"textbox"},"name":{"value":"用户名"},"value":{"value":"admin"},
                   "properties":[{"name":"focused","value":{"value":true}},{"name":"disabled","value":{"value":false}}],"backendDOMNodeId":50}),
            json!({"nodeId":"6","role":{"value":"StaticText"},"name":{"value":"请输入密码"},"backendDOMNodeId":60}),
        ]
    }

    #[test]
    fn all_skips_wrappers_and_duplicate_text() {
        let r = render(&tree(), &Filter::All, 10_000);
        assert_eq!(
            r.text,
            "[1] RootWebArea \"登录\"\n  [30] link \"帮助\"\n  [50] textbox \"用户名\" value=\"admin\" focused\n  [60] StaticText \"请输入密码\"\n"
        );
        assert!(!r.truncated);
    }

    #[test]
    fn interactive_is_flat() {
        let r = render(&tree(), &Filter::Interactive, 10_000);
        assert_eq!(
            r.text,
            "[30] link \"帮助\"\n[50] textbox \"用户名\" value=\"admin\" focused\n"
        );
    }

    #[test]
    fn query_matches_role_name_and_value_case_insensitively() {
        assert_eq!(render(&tree(), &Filter::Query("ADMIN"), 10_000).lines, 1);
        assert_eq!(render(&tree(), &Filter::Query("link"), 10_000).lines, 1);
    }

    #[test]
    fn stops_at_budget() {
        let r = render(&tree(), &Filter::All, 30);
        assert!(r.truncated);
        assert_eq!(r.lines, 1);
    }
}
