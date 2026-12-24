//! 操作网页之后发生了什么：网址变化、新标签页、下载、对话框、变了的元素，随结果一起返回，
//! 模型不用每点一下再读一遍页面。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use super::*;

/// 变化最多列这么多行。
const MAX_LINES: usize = 15;

pub(super) struct Before {
    url: String,
    lines: HashMap<i64, String>,
    /// 整个文档的编号，换了就是打开了新网页
    root: Option<i64>,
    last_tab: u32,
}

/// 读整页的元素。页面卡住时不干等。
async fn read(state: &Arc<AppState>, h: &TabHandle) -> Option<Vec<(i64, String)>> {
    let nodes = tokio::time::timeout(Duration::from_secs(3), ax_nodes(state, h)).await;
    Some(ax::lines(&nodes.ok()?.ok()?))
}

impl Before {
    /// `nodes`：刚读过的元素，没有就现读。
    pub(super) async fn take(
        state: &Arc<AppState>,
        h: &TabHandle,
        nodes: Option<&[Value]>,
    ) -> Result<Self, String> {
        let lines = match nodes {
            Some(n) => ax::lines(n),
            None => read(state, h).await.unwrap_or_default(),
        };
        let tabs = state.browser.tabs(state).await?;
        h.cdp.with_log(&h.session, |l| l.notes.clear());
        Ok(Before {
            url: h.info().await?.0,
            root: lines.first().map(|l| l.0),
            lines: lines.into_iter().collect(),
            last_tab: tabs.iter().map(|t| t.id).max().unwrap_or(0),
        })
    }

    /// 变了的和新出现的元素，以及消失了几个。
    fn diff<'a>(&self, now: &'a [(i64, String)]) -> (Vec<&'a str>, usize) {
        let lines = now
            .iter()
            .filter(|(id, l)| self.lines.get(id) != Some(l))
            .map(|(_, l)| l.as_str())
            .collect();
        let still = now.iter().filter(|(id, _)| self.lines.contains_key(id));
        (lines, self.lines.len().saturating_sub(still.count()))
    }

    /// 等页面对这次操作的反应稳定下来，把结果写进 `out`。
    pub(super) async fn report(
        self,
        state: &Arc<AppState>,
        h: &TabHandle,
        until: Instant,
        out: &mut Value,
    ) {
        let start = Instant::now();
        let mut last = None;
        let (url, title, now) = loop {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let Ok((url, title)) = h.info().await else {
                out["note"] = json!("这个标签页已经关闭");
                return;
            };
            // 没授权的网站只说网址，不读内容，也不在这里弹窗
            if !url.is_empty() && !site::allowed(state, &url).await {
                out["url"] = json!(url);
                out["note"] = json!("跳到了还没授权的网站，继续操作时会先请用户确认");
                return;
            }
            let ready = h.eval("document.readyState");
            let ready = tokio::time::timeout(Duration::from_secs(1), ready).await;
            let loading = !matches!(ready, Ok(Ok(Value::String(s))) if s != "loading");
            let now = if loading { None } else { read(state, h).await };
            // 点击触发的请求还没回来，内容多半还会变
            let busy = h.cdp.with_log(&h.session, |l| {
                l.network.iter().any(|r| {
                    r.at >= start
                        && matches!(r.kind.as_str(), "XHR" | "Fetch" | "Document")
                        && r.status.is_none()
                        && r.error.is_none()
                })
            });
            let new_page = now
                .as_ref()
                .is_none_or(|n: &Vec<_>| n.first().map(|l| l.0) != self.root);
            let moved = now.as_ref().is_some_and(|n| self.diff(n) != (vec![], 0));
            let most = Duration::from_secs(if new_page { 8 } else { 3 });
            let spent = start.elapsed();
            let settled = now.is_some() && now == last && !busy;
            if settled && (moved || spent >= Duration::from_millis(400))
                || spent >= most
                || Instant::now() >= until
            {
                break (url, title, now);
            }
            last = now;
        };
        let mut quiet = true;
        if url != self.url {
            out["url"] = json!(url);
            out["title"] = json!(title);
            quiet = false;
        }
        match now {
            None => {
                out["note"] = json!("页面还在加载");
                quiet = false;
            }
            Some(n) if n.first().map(|l| l.0) != self.root => {
                out["changed"] = json!("打开了新网页");
                quiet = false;
            }
            Some(n) => {
                let (lines, gone) = self.diff(&n);
                let more = lines.len().saturating_sub(MAX_LINES);
                let mut text = lines[..lines.len() - more].join("\n");
                if more > 0 {
                    text += &format!("\n（另有 {more} 处变化，用 read_page 看）");
                }
                // 文字变了也会换一个新节点，那种不必说
                if gone > lines.len() {
                    text += &format!("\n（{gone} 个元素不见了）");
                }
                if !text.is_empty() {
                    out["changed"] = json!(text.trim_start());
                    quiet = false;
                }
            }
        }
        let tabs = state.browser.tabs(state).await.unwrap_or_default();
        let new: Vec<Value> = tabs
            .into_iter()
            .filter(|t| t.id > self.last_tab)
            .map(|t| json!({ "tabId": t.id, "url": t.url }))
            .collect();
        if !new.is_empty() {
            out["newTabs"] = json!(new);
            quiet = false;
        }
        let notes = h.cdp.with_log(&h.session, |l| std::mem::take(&mut l.notes));
        if !notes.is_empty() {
            out["events"] = json!(notes);
            quiet = false;
        }
        if quiet {
            out["note"] = json!("网页没有变化");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_new_and_changed_elements_are_listed() {
        let l = |id: i64, s: &str| (id, s.to_string());
        let before = Before {
            url: String::new(),
            root: Some(1),
            lines: [l(1, "页"), l(2, "a"), l(3, "b")].into(),
            last_tab: 1,
        };
        let now = [l(1, "页"), l(2, "a2"), l(4, "c")];
        assert_eq!(before.diff(&now), (vec!["a2", "c"], 1));
    }
}
