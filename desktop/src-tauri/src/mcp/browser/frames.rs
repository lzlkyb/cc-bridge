//! 网页里的内嵌页面（iframe）。同一进程的框架和主页面共用会话；跨站的在另一个进程，有自己的会话，
//! 元素编号可能与主页面重号，所以给模型的编号要加上框架序号 × [`STEP`]。

use serde_json::{json, Value};

use super::{cdp::SubFrame, site, TabHandle};

/// 浏览器给的元素编号是 32 位整数，实际远小于这个数。
const STEP: i64 = 1_000_000_000;
/// 广告多的网页有几十个框架，只读前面这些。
const MAX_FRAMES: usize = 20;

struct Frame {
    session: String,
    /// 会话的序号，0 是主页面
    k: i64,
    id: String,
    url: String,
    /// 与上级同一个会话
    local: bool,
    parent: (String, i64),
}

pub struct Tree {
    pub nodes: Vec<Value>,
    /// 属于「不允许的网站」、没有读取的框架数
    pub skipped: usize,
}

fn collect(tree: &Value, session: &str, k: i64, out: &mut Vec<Frame>) {
    for t in tree["childFrames"].as_array().into_iter().flatten() {
        out.push(Frame {
            session: session.into(),
            k,
            id: t["frame"]["id"].as_str().unwrap_or("").into(),
            url: t["frame"]["url"].as_str().unwrap_or("").into(),
            local: true,
            parent: (session.into(), k),
        });
        collect(t, session, k, out);
    }
}

/// 各框架的节点编号会重复，合成一棵树之前先加前缀；元素编号加上框架序号。
fn tag(mut nodes: Vec<Value>, n: usize, k: i64) -> Vec<Value> {
    let id = |v: &Value| json!(format!("{n}:{}", v.as_str().unwrap_or("")));
    for node in &mut nodes {
        node["nodeId"] = id(&node["nodeId"]);
        for c in node["childIds"].as_array_mut().into_iter().flatten() {
            *c = id(c);
        }
        if let Some(b) = node["backendDOMNodeId"].as_i64() {
            node["backendDOMNodeId"] = json!(b + k * STEP);
        }
    }
    nodes
}

impl TabHandle {
    fn sub_frames(&self) -> Vec<(i64, SubFrame)> {
        let all = self.cdp.frames.lock().unwrap();
        let mut v: Vec<_> = all.iter().map(|(k, f)| (*k, f.clone())).collect();
        v.sort_by_key(|(k, _)| *k);
        v
    }

    async fn frames(&self) -> Vec<Frame> {
        let subs = self.sub_frames();
        let mut out: Vec<Frame> = vec![];
        let mut todo = vec![(self.session.clone(), 0, None)];
        while let Some((session, k, parent)) = todo.pop() {
            let Ok(r) = self.call_in(&session, "Page.getFrameTree", json!({})).await else {
                continue;
            };
            let root = &r["frameTree"];
            if let Some(parent) = parent {
                out.push(Frame {
                    session: session.clone(),
                    k,
                    id: root["frame"]["id"].as_str().unwrap_or("").into(),
                    url: root["frame"]["url"].as_str().unwrap_or("").into(),
                    local: false,
                    parent,
                });
            }
            collect(root, &session, k, &mut out);
            for (ck, f) in subs.iter().filter(|(_, f)| f.parent == session) {
                todo.push((f.session.clone(), *ck, Some((session.clone(), k))));
            }
        }
        out.truncate(MAX_FRAMES);
        out
    }

    async fn tree(&self, session: &str, params: Value) -> Result<Vec<Value>, String> {
        let r = self
            .call_in(session, "Accessibility.getFullAXTree", params)
            .await?;
        Ok(r["nodes"].as_array().cloned().unwrap_or_default())
    }

    /// 整页的无障碍树，内嵌页面接在各自的 iframe 下面。单个框架读不到就跳过。
    pub async fn ax_tree(&self, blocked: &[String]) -> Result<Tree, String> {
        let mut nodes = tag(self.tree(&self.session, json!({})).await?, 0, 0);
        let mut skipped = 0;
        for (n, f) in self.frames().await.into_iter().enumerate() {
            if site::blocked_url(blocked, &f.url) {
                skipped += 1;
                continue;
            }
            let owner = self
                .call_in(&f.parent.0, "DOM.getFrameOwner", json!({ "frameId": f.id }))
                .await;
            let owner = owner
                .ok()
                .and_then(|r| r["backendNodeId"].as_i64())
                .map(|b| b + f.parent.1 * STEP);
            // 藏起来的框架不在上级的树里
            let Some(at) = nodes
                .iter()
                .position(|x| owner.is_some() && x["backendDOMNodeId"].as_i64() == owner)
            else {
                continue;
            };
            let params = if f.local {
                json!({ "frameId": f.id })
            } else {
                json!({})
            };
            let inner = tag(
                self.tree(&f.session, params).await.unwrap_or_default(),
                n + 1,
                f.k,
            );
            let Some(root) = inner.first() else {
                continue;
            };
            nodes[at]["childIds"] = json!([root["nodeId"]]);
            nodes.extend(inner);
        }
        Ok(Tree { nodes, skipped })
    }

    /// 在每个内嵌页面里执行同一段脚本，返回（网址，结果）。
    pub async fn eval_frames(&self, blocked: &[String], expr: &str) -> Vec<(String, Value)> {
        let mut out = vec![];
        for f in self.frames().await {
            if site::blocked_url(blocked, &f.url) {
                continue;
            }
            let mut context = None;
            if f.local {
                let world = self
                    .call_in(
                        &f.session,
                        "Page.createIsolatedWorld",
                        json!({ "frameId": f.id }),
                    )
                    .await;
                context = world.ok().and_then(|w| w["executionContextId"].as_i64());
                if context.is_none() {
                    continue;
                }
            }
            if let Ok(v) = self.eval_in(&f.session, context, expr).await {
                out.push((f.url, v));
            }
        }
        out
    }

    /// 模型给的编号 → 所在会话和浏览器自己的编号。
    pub(super) fn split_ref(&self, r: i64) -> Result<(String, i64), String> {
        if r < STEP {
            return Ok((self.session.clone(), r));
        }
        let all = self.cdp.frames.lock().unwrap();
        let f = all.get(&(r / STEP)).ok_or_else(|| super::stale(r))?;
        Ok((f.session.clone(), r % STEP))
    }

    /// 跨站框架里的坐标是相对框架自己的，返回框架左上角在主页面里的位置。
    pub(super) async fn frame_offset(&self, r: i64) -> Result<(f64, f64), String> {
        let subs = self.sub_frames();
        let (mut k, mut x, mut y) = (r / STEP, 0.0, 0.0);
        while let Some((_, f)) = subs.iter().find(|(i, _)| *i == k) {
            let owner = self
                .call_in(
                    &f.parent,
                    "DOM.getFrameOwner",
                    json!({ "frameId": f.target }),
                )
                .await?;
            let b = self
                .call_in(
                    &f.parent,
                    "DOM.getBoxModel",
                    json!({ "backendNodeId": owner["backendNodeId"] }),
                )
                .await?;
            x += b["model"]["content"][0].as_f64().unwrap_or(0.0);
            y += b["model"]["content"][1].as_f64().unwrap_or(0.0);
            k = subs
                .iter()
                .find(|(_, p)| p.session == f.parent)
                .map_or(0, |(i, _)| *i);
        }
        Ok((x, y))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_nodes_get_their_own_numbers() {
        let nodes = vec![
            json!({"nodeId": "1", "childIds": ["2"], "backendDOMNodeId": 5}),
            json!({"nodeId": "2"}),
        ];
        let v = tag(nodes, 3, 2);
        assert_eq!(v[0]["nodeId"], "3:1");
        assert_eq!(v[0]["childIds"], json!(["3:2"]));
        assert_eq!(v[0]["backendDOMNodeId"], 2 * STEP + 5);
        assert!(v[1].get("backendDOMNodeId").is_none());
    }
}
