//! 浏览器工具的底座：按需启动独立配置的 Edge / Chrome，经调试协议操作标签页。
//! 设计见 docs/桌面操作能力规划-2026-12-21.md 第一期。

pub mod ax;
mod cdp;
mod launch;
pub mod site;

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::Mutex;

pub use cdp::{Cdp, SessionLog};

use crate::state::AppState;

#[derive(Default)]
pub struct BrowserManager {
    live: Mutex<Option<Live>>,
    pub sites: site::SiteGate,
}

struct Live {
    cdp: Arc<Cdp>,
    kind: String,
    tabs: Vec<Tab>,
    active: Option<u32>,
    next: u32,
}

struct Tab {
    id: u32,
    target: String,
    session: String,
}

pub struct TabInfo {
    pub id: u32,
    pub title: String,
    pub url: String,
    pub active: bool,
}

/// 一次工具调用要操作的标签页。不持锁：等页面加载、等用户确认时不堵别的调用。
pub struct TabHandle {
    pub cdp: Arc<Cdp>,
    pub session: String,
    pub target: String,
    pub id: u32,
}

impl BrowserManager {
    /// 列出标签页。顺带同步：页面自己开的新标签在这里接管，用户关掉的标签在这里删掉。
    pub async fn tabs(&self, state: &Arc<AppState>) -> Result<Vec<TabInfo>, String> {
        let mut guard = self.live(state).await?;
        let live = guard.as_mut().expect("live() 保证已连接");
        let infos = sync(live).await?;
        Ok(live
            .tabs
            .iter()
            .map(|t| {
                let info = infos.iter().find(|i| i["targetId"] == t.target.as_str());
                let field = |k: &str| info.and_then(|i| i[k].as_str()).unwrap_or("").to_string();
                TabInfo {
                    id: t.id,
                    title: field("title"),
                    url: field("url"),
                    active: live.active == Some(t.id),
                }
            })
            .collect())
    }

    /// 取要操作的标签页：传了编号用编号，否则用最近操作的那个；一个都没有就开一个空白页。
    pub async fn tab(&self, state: &Arc<AppState>, id: Option<u32>) -> Result<TabHandle, String> {
        let mut guard = self.live(state).await?;
        let live = guard.as_mut().expect("live() 保证已连接");
        sync(live).await?;
        let id = match id {
            Some(id) if live.tabs.iter().any(|t| t.id == id) => id,
            Some(id) => {
                return Err(format!(
                    "没有编号为 {id} 的标签页，先用 tabs_context 看当前有哪些"
                ))
            }
            None => match live
                .active
                .filter(|a| live.tabs.iter().any(|t| t.id == *a))
                .or(live.tabs.first().map(|t| t.id))
            {
                Some(id) => id,
                None => return open(live, "about:blank").await,
            },
        };
        live.active = Some(id);
        let t = live.tabs.iter().find(|t| t.id == id).unwrap();
        Ok(TabHandle {
            cdp: live.cdp.clone(),
            session: t.session.clone(),
            target: t.target.clone(),
            id,
        })
    }

    /// 开一个空白标签页并设为当前。导航由调用方自己做（要先过网站授权）。
    pub async fn create(&self, state: &Arc<AppState>) -> Result<TabHandle, String> {
        let mut guard = self.live(state).await?;
        open(guard.as_mut().expect("live() 保证已连接"), "about:blank").await
    }

    pub async fn close(&self, state: &Arc<AppState>, id: u32) -> Result<(), String> {
        let mut guard = self.live(state).await?;
        let live = guard.as_mut().expect("live() 保证已连接");
        sync(live).await?;
        let pos = live
            .tabs
            .iter()
            .position(|t| t.id == id)
            .ok_or_else(|| format!("没有编号为 {id} 的标签页"))?;
        live.cdp
            .call(
                None,
                "Target.closeTarget",
                json!({ "targetId": live.tabs[pos].target }),
            )
            .await?;
        let tab = live.tabs.remove(pos);
        live.cdp.logs.lock().unwrap().remove(&tab.session);
        if live.active == Some(id) {
            live.active = live.tabs.last().map(|t| t.id);
        }
        Ok(())
    }

    /// 拿到已连上的浏览器。没连、连接断了（用户关掉了浏览器）、或设置里换了浏览器，就重新启动并连接。
    async fn live(
        &self,
        state: &Arc<AppState>,
    ) -> Result<tokio::sync::MutexGuard<'_, Option<Live>>, String> {
        let kind = {
            let c = state.config.read().await;
            if !c.browser_enabled {
                return Err(
                    "浏览器工具未开启。请在 cc-bridge 设置里打开「浏览器工具」开关。".into(),
                );
            }
            c.browser_kind.clone()
        };
        let mut guard = self.live.lock().await;
        if guard
            .as_ref()
            .is_some_and(|l| l.cdp.is_alive() && l.kind == kind)
        {
            return Ok(guard);
        }
        let profile = state.data_dir.join("browser").join(&kind);
        let url = launch::ws_url(&kind, &profile).await?;
        let cdp = match Cdp::connect(&url).await {
            Ok(c) => c,
            Err(_) => {
                launch::forget(&profile);
                Cdp::connect(&launch::ws_url(&kind, &profile).await?).await?
            }
        };
        *guard = Some(Live {
            cdp,
            kind,
            tabs: Vec::new(),
            active: None,
            next: 1,
        });
        Ok(guard)
    }
}

/// 按浏览器里实际存在的页面更新标签表，返回各页面的 targetInfo。
async fn sync(live: &mut Live) -> Result<Vec<Value>, String> {
    let r = live.cdp.call(None, "Target.getTargets", json!({})).await?;
    let pages: Vec<Value> = r["targetInfos"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["type"] == "page")
        .cloned()
        .collect();
    live.tabs
        .retain(|t| pages.iter().any(|p| p["targetId"] == t.target.as_str()));
    for p in &pages {
        let target = p["targetId"].as_str().unwrap_or("");
        if !live.tabs.iter().any(|t| t.target == target) {
            attach(live, target).await?;
        }
    }
    Ok(pages)
}

async fn attach(live: &mut Live, target: &str) -> Result<TabHandle, String> {
    let r = live
        .cdp
        .call(
            None,
            "Target.attachToTarget",
            json!({ "targetId": target, "flatten": true }),
        )
        .await?;
    let session = r["sessionId"]
        .as_str()
        .ok_or("浏览器没有返回会话编号")?
        .to_string();
    // 开了这些域浏览器才会推控制台、网络、弹窗事件；单个失败不影响其它操作。
    // 这里持着全局锁，页面卡死时不能让别的标签页跟着等。
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        for domain in ["Page", "Runtime", "Network", "Log", "DOM"] {
            let _ = live
                .cdp
                .call(Some(&session), &format!("{domain}.enable"), json!({}))
                .await;
        }
    })
    .await;
    let id = live.next;
    live.next += 1;
    live.tabs.push(Tab {
        id,
        target: target.to_string(),
        session: session.clone(),
    });
    Ok(TabHandle {
        cdp: live.cdp.clone(),
        session,
        target: target.to_string(),
        id,
    })
}

async fn open(live: &mut Live, url: &str) -> Result<TabHandle, String> {
    let r = live
        .cdp
        .call(None, "Target.createTarget", json!({ "url": url }))
        .await?;
    let target = r["targetId"]
        .as_str()
        .ok_or("浏览器没有返回标签页编号")?
        .to_string();
    let tab = attach(live, &target).await?;
    live.active = Some(tab.id);
    Ok(tab)
}

impl TabHandle {
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.cdp.call(Some(&self.session), method, params).await
    }

    /// 在页面里执行脚本，返回结果值；脚本抛错时把页面的错误信息原样返回。
    pub async fn eval(&self, expr: &str) -> Result<Value, String> {
        let r = self
            .call("Runtime.evaluate", json!({ "expression": expr, "returnByValue": true, "awaitPromise": true, "userGesture": true }))
            .await?;
        if let Some(d) = r.get("exceptionDetails") {
            let msg = d["exception"]["description"]
                .as_str()
                .or(d["text"].as_str())
                .unwrap_or("脚本出错");
            return Err(format!("页面脚本报错：{msg}"));
        }
        Ok(r["result"]["value"].clone())
    }

    /// （网址，标题）
    pub async fn info(&self) -> Result<(String, String), String> {
        let r = self
            .cdp
            .call(
                None,
                "Target.getTargetInfo",
                json!({ "targetId": self.target }),
            )
            .await?;
        let field = |k: &str| r["targetInfo"][k].as_str().unwrap_or("").to_string();
        Ok((field("url"), field("title")))
    }

    /// 导航并等新页面加载完。`url` 为 `back` / `forward` 时在历史记录里前进后退。
    /// 返回 false 表示 30 秒内没加载完（页面可能仍可用，交给模型自己看）。
    pub async fn navigate(&self, url: &str) -> Result<bool, String> {
        // 旧页面在新页面接管前也会报 readyState=complete，用标记区分新旧文档。
        let short = Duration::from_secs(3);
        let marked = tokio::time::timeout(short, self.eval("window.__ccbOld = true")).await;
        if marked.is_err() {
            // 旧页面的脚本卡死了：同一网站的新页面与它同进程，不先终止脚本就打不开（真机实测）。
            let stop = self.call("Runtime.terminateExecution", json!({}));
            let _ = tokio::time::timeout(short, stop).await;
        }
        match url {
            "back" | "forward" => {
                self.eval(&format!("history.{url}()")).await?;
            }
            _ => {
                let r = self.call("Page.navigate", json!({ "url": url })).await?;
                if let Some(err) = r["errorText"].as_str() {
                    return Err(format!("打开 {url} 失败：{err}"));
                }
                // 只改了 #锚点的同文档导航没有新 loader，不会换文档。
                if r.get("loaderId").is_none() {
                    return Ok(true);
                }
            }
        }
        let loaded = async {
            loop {
                tokio::time::sleep(Duration::from_millis(200)).await;
                if let Ok(Value::Bool(true)) = self
                    .eval("!window.__ccbOld && document.readyState === 'complete'")
                    .await
                {
                    return;
                }
            }
        };
        Ok(tokio::time::timeout(Duration::from_secs(30), loaded)
            .await
            .is_ok())
    }

    /// 元素（backendDOMNodeId）滚动到可见后的中心点，视口 CSS 像素。
    pub async fn center(&self, node: i64) -> Result<(f64, f64), String> {
        let stale = |e: String| {
            format!("找不到编号 {node} 的元素（页面可能已刷新，请重新 read_page）：{e}")
        };
        self.call(
            "DOM.scrollIntoViewIfNeeded",
            json!({ "backendNodeId": node }),
        )
        .await
        .map_err(stale)?;
        let r = self
            .call("DOM.getContentQuads", json!({ "backendNodeId": node }))
            .await
            .map_err(stale)?;
        let q: Vec<f64> = r["quads"][0]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_f64)
            .collect();
        if q.len() != 8 {
            return Err(format!("编号 {node} 的元素当前不可见，点不到"));
        }
        Ok((
            (q[0] + q[2] + q[4] + q[6]) / 4.0,
            (q[1] + q[3] + q[5] + q[7]) / 4.0,
        ))
    }

    /// 截取当前可见区域。返回（JPEG base64，宽，高，缩放比），宽高是图片像素。
    pub async fn screenshot(&self) -> Result<(String, u32, u32, f64), String> {
        // 超过这个宽度就缩小：图片越大越费 token，模型也未必看得更清。
        const MAX_WIDTH: f64 = 1280.0;
        let m = self.call("Page.getLayoutMetrics", json!({})).await?;
        let vp = &m["cssVisualViewport"];
        let (w, h) = (
            vp["clientWidth"].as_f64().unwrap_or(1280.0),
            vp["clientHeight"].as_f64().unwrap_or(800.0),
        );
        let scale = (MAX_WIDTH / w).min(1.0);
        let clip =
            json!({ "x": vp["pageX"], "y": vp["pageY"], "width": w, "height": h, "scale": scale });
        let r = self
            .call(
                "Page.captureScreenshot",
                json!({ "format": "jpeg", "quality": 80, "clip": clip }),
            )
            .await?;
        self.cdp
            .with_log(&self.session, |l| l.shot_scale = Some(scale));
        let data = r["data"].as_str().ok_or("浏览器没有返回截图")?.to_string();
        Ok((
            data,
            (w * scale).round() as u32,
            (h * scale).round() as u32,
            scale,
        ))
    }
}
