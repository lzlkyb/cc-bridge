//! 浏览器工具的底座：按需启动独立配置的 Edge / Chrome，经调试协议操作标签页。
//! 设计见 docs/桌面操作能力规划-2026-12-21.md 第一期。

pub mod ax;
mod cdp;
mod frames;
mod launch;
pub mod site;

use std::sync::Arc;
use std::time::{Duration, Instant};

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
        // 命令返回时页面还没真关掉：不等它消失，下一次 sync 会当成新页面去接管，白等 5 秒（实测）
        for _ in 0..50 {
            // 关掉最后一个标签页，浏览器会跟着退出，这里就会出错
            let Ok(r) = live.cdp.call(None, "Target.getTargets", json!({})).await else {
                break;
            };
            let mut open = r["targetInfos"].as_array().into_iter().flatten();
            if !open.any(|t| t["targetId"] == tab.target.as_str()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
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
                    "浏览器工具未开启。请在 cc-bridge 设置的「AI 操作浏览器和电脑」里打开「浏览器」。".into(),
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
        .filter(|t| {
            // Edge 自己的弹窗（同步确认等）也算 page，接管它们要白等 5 秒（实测）
            let url = t["url"].as_str().unwrap_or("");
            let own = ["edge:", "chrome:", "devtools:"]
                .iter()
                .any(|s| url.starts_with(s));
            let known = live.tabs.iter().any(|k| t["targetId"] == k.target.as_str());
            t["type"] == "page" && (known || !own)
        })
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
        let _ = live
            .cdp
            .call(Some(&session), "Target.setAutoAttach", cdp::auto_attach())
            .await;
        // 退到后台的标签页，点击要等 5 秒才返回，还可能丢（实测）：让它一直按前台处理
        let on = json!({ "enabled": true });
        let _ = live
            .cdp
            .call(Some(&session), "Emulation.setFocusEmulationEnabled", on)
            .await;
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

fn stale(node: i64) -> String {
    format!("找不到编号 {node} 的元素（页面可能已刷新，请重新 read_page）")
}

/// 网页加载到什么程度。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Loaded {
    Full,
    /// 正文已经能用，图片等还在加载
    Body,
    No,
}

impl Loaded {
    pub fn json(self) -> Value {
        match self {
            Loaded::Full => json!(true),
            Loaded::Body => json!("正文已加载，图片等还在加载"),
            Loaded::No => json!(false),
        }
    }
}

/// 点之前看一眼：返回禁用、被挡住的原因，能点返回 null。
const OBSTACLE: &str = r#"function () {
    const el = this.nodeType === 1 ? this : this.parentElement;
    if (!el) return null;
    if (el.closest('button, input, select, textarea, option')?.matches(':disabled')) return '是禁用的';
    const r = el.getClientRects()[0];
    if (!r) return null;
    const root = el.getRootNode();
    const hit = root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || hit === root.host || hit.contains(el)) return null;
    for (let n = hit; n; n = n.assignedSlot || n.parentNode) if (n === el) return null;
    // 勾选框常被它自己的标签盖着，点标签一样有效
    const label = hit.closest('label');
    if (label && (label.control === el || label.contains(el))) return null;
    const text = (hit.getAttribute('aria-label') || hit.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 30);
    return `被 <${hit.tagName.toLowerCase()}>「${text}」挡住了`;
}"#;

impl TabHandle {
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.call_in(&self.session, method, params).await
    }

    async fn call_in(&self, session: &str, method: &str, params: Value) -> Result<Value, String> {
        self.cdp.call(Some(session), method, params).await
    }

    /// 在页面里执行脚本，返回结果值；脚本抛错时把页面的错误信息原样返回。
    pub async fn eval(&self, expr: &str) -> Result<Value, String> {
        self.eval_in(&self.session, None, expr).await
    }

    async fn eval_in(
        &self,
        session: &str,
        context: Option<i64>,
        expr: &str,
    ) -> Result<Value, String> {
        let mut params = json!({ "expression": expr, "returnByValue": true, "awaitPromise": true, "userGesture": true });
        if let Some(c) = context {
            params["contextId"] = json!(c);
        }
        script_result(&self.call_in(session, "Runtime.evaluate", params).await?)
    }

    /// 在编号对应的元素上执行 `function`，返回结果值。
    pub async fn call_on(&self, node: i64, function: &str, args: Value) -> Result<Value, String> {
        let (session, id) = self.split_ref(node)?;
        let r = self
            .call_in(&session, "DOM.resolveNode", json!({ "backendNodeId": id }))
            .await
            .map_err(|_| stale(node))?;
        let params = json!({
            "objectId": r["object"]["objectId"],
            "functionDeclaration": function,
            "arguments": args,
            "returnByValue": true,
        });
        script_result(
            &self
                .call_in(&session, "Runtime.callFunctionOn", params)
                .await?,
        )
    }

    /// 要点的元素禁用或被别的内容挡住时报错。
    pub async fn check_clickable(&self, node: i64) -> Result<(), String> {
        match self.call_on(node, OBSTACLE, json!([])).await?.as_str() {
            Some(why) => Err(format!(
                "没有点：编号 {node} 的元素{why}。确定要点就用 coordinate"
            )),
            None => Ok(()),
        }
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

    /// 导航并等新页面能用，最多等 30 秒、不超过 `until`。`url` 为 `back` / `forward` 时在历史记录里前进后退。
    pub async fn navigate(&self, url: &str, until: Instant) -> Result<Loaded, String> {
        // 旧页面在新页面接管前也会报 readyState=complete，用标记区分新旧文档。
        let short = Duration::from_secs(3);
        let marked = tokio::time::timeout(short, self.eval("window.__ccbOld = true")).await;
        if marked.is_err() {
            // 旧页面的脚本卡死了：同一网站的新页面与它同进程，不先终止脚本就打不开（真机实测）。
            let stop = self.call("Runtime.terminateExecution", json!({}));
            let _ = tokio::time::timeout(short, stop).await;
        }
        let until = until.min(Instant::now() + Duration::from_secs(30));
        if url == "back" || url == "forward" {
            let (now, ids) = self.history().await?;
            let (to, side) = match url {
                "back" => (now - 1, "前"),
                _ => (now + 1, "后"),
            };
            let id = usize::try_from(to)
                .ok()
                .and_then(|i| ids.get(i))
                .ok_or_else(|| format!("这个标签页的历史里，{side}面没有网页了"))?;
            self.call("Page.navigateToHistoryEntry", json!({ "entryId": id }))
                .await?;
            return Ok(self.wait_ready(Some(to), until).await);
        }
        let r = self.call("Page.navigate", json!({ "url": url })).await?;
        if let Some(err) = r["errorText"].as_str() {
            return Err(format!("打开 {url} 失败：{err}"));
        }
        // 只改了 #锚点的同文档导航没有新 loader，不会换文档。
        if r.get("loaderId").is_none() {
            return Ok(Loaded::Full);
        }
        Ok(self.wait_ready(None, until).await)
    }

    /// 历史记录：当前是第几条、各条的编号。
    async fn history(&self) -> Result<(i64, Vec<i64>), String> {
        let r = self.call("Page.getNavigationHistory", json!({})).await?;
        let entries = r["entries"].as_array().into_iter().flatten();
        let ids = entries.filter_map(|e| e["id"].as_i64()).collect();
        Ok((r["currentIndex"].as_i64().unwrap_or(0), ids))
    }

    /// `entry`：前进后退要等到历史记录走到这一条。浏览器会直接恢复旧页面，不能靠标记区分。
    async fn wait_ready(&self, entry: Option<i64>, until: Instant) -> Loaded {
        // 正文出来后，图片等最多再等这么久
        const REST: Duration = Duration::from_millis(1500);
        let mut body: Option<Instant> = None;
        let watch = async {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if let Some(to) = entry {
                    if self.history().await.map(|h| h.0) != Ok(to) {
                        continue;
                    }
                }
                let ask = match entry {
                    Some(_) => "document.readyState",
                    None => "window.__ccbOld ? '' : document.readyState",
                };
                match self.eval(ask).await.unwrap_or_default().as_str() {
                    Some("complete") => return Loaded::Full,
                    Some("interactive")
                        if body.get_or_insert_with(Instant::now).elapsed() >= REST =>
                    {
                        return Loaded::Body
                    }
                    _ => {}
                }
            }
        };
        let done = tokio::time::timeout_at(until.into(), watch).await;
        done.unwrap_or(match body {
            Some(_) => Loaded::Body,
            None => Loaded::No,
        })
    }

    /// 元素滚动到可见后的中心点，主页面视口 CSS 像素。
    pub async fn center(&self, node: i64) -> Result<(f64, f64), String> {
        let (session, id) = self.split_ref(node)?;
        let at = json!({ "backendNodeId": id });
        self.call_in(&session, "DOM.scrollIntoViewIfNeeded", at.clone())
            .await
            .map_err(|_| stale(node))?;
        let mut offset = self.frame_offset(node).await?;
        if session != self.session {
            // 退到后台的标签页不画新画面，浏览器就不知道这块内嵌页面滚到了哪，点击会丢（实测）：
            // 截一个点大的图，逼它画一次
            let clip = json!({ "x": 0, "y": 0, "width": 1, "height": 1, "scale": 1 });
            self.call("Page.captureScreenshot", json!({ "clip": clip }))
                .await?;
            // 上级页面在另一个进程，跟着滚动要一点时间：等到位置不再变
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let now = self.frame_offset(node).await?;
                if std::mem::replace(&mut offset, now) == now {
                    break;
                }
            }
        }
        let r = self
            .call_in(&session, "DOM.getContentQuads", at)
            .await
            .map_err(|_| stale(node))?;
        let q: Vec<f64> = r["quads"][0]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_f64)
            .collect();
        if q.len() != 8 {
            return Err(format!("编号 {node} 的元素当前不可见，点不到"));
        }
        let (dx, dy) = offset;
        Ok((
            dx + (q[0] + q[2] + q[4] + q[6]) / 4.0,
            dy + (q[1] + q[3] + q[5] + q[7]) / 4.0,
        ))
    }

    /// 截取当前可见区域，或其中一块（`region`：上一张截图上的 [x, y, 宽, 高]）。
    /// 返回（JPEG base64，宽，高），宽高是图片像素。
    pub async fn screenshot(&self, region: Option<[f64; 4]>) -> Result<(String, u32, u32), String> {
        // 超过这个宽度就缩小：图片越大越费 token，模型也未必看得更清。
        const MAX_WIDTH: f64 = 1280.0;
        let m = self.call("Page.getLayoutMetrics", json!({})).await?;
        let vp = &m["cssVisualViewport"];
        let num = |v: &Value, or: f64| v.as_f64().unwrap_or(or);
        let (vw, vh) = (
            num(&vp["clientWidth"], 1280.0),
            num(&vp["clientHeight"], 800.0),
        );
        // 屏幕缩放和网页缩放：浏览器截图时会自己再放大这么多倍
        let dpr = num(&m["visualViewport"]["clientWidth"], vw) / vw;
        let (x, y, w, h, most) = match region {
            None => (0.0, 0.0, vw, vh, 1.0),
            Some([x, y, w, h]) => {
                let s = self.shot().0;
                let (x, y) = self.from_shot(x, y);
                let (x, y) = (x.max(0.0), y.max(0.0));
                (x, y, (w / s).min(vw - x), (h / s).min(vh - y), dpr)
            }
        };
        if w < 1.0 || h < 1.0 {
            return Err("region 不在上一张截图的范围里".into());
        }
        let scale = (MAX_WIDTH / w).min(most) / dpr;
        let clip = json!({
            "x": num(&vp["pageX"], 0.0) + x, "y": num(&vp["pageY"], 0.0) + y,
            "width": w, "height": h, "scale": scale,
        });
        let r = self
            .call(
                "Page.captureScreenshot",
                json!({ "format": "jpeg", "quality": 80, "clip": clip }),
            )
            .await?;
        let data = r["data"].as_str().ok_or("浏览器没有返回截图")?.to_string();
        // 换算比例以图片实际大小为准，不靠上面推算的
        let (iw, ih) = jpeg_size(&data)?;
        self.cdp
            .with_log(&self.session, |l| l.shot = Some((iw as f64 / w, x, y)));
        Ok((data, iw, ih))
    }

    fn shot(&self) -> (f64, f64, f64) {
        let last = self.cdp.with_log(&self.session, |l| l.shot);
        last.unwrap_or((1.0, 0.0, 0.0))
    }

    /// 上一张截图上的点 → 视口 CSS 像素。
    pub fn from_shot(&self, x: f64, y: f64) -> (f64, f64) {
        let (s, ox, oy) = self.shot();
        (ox + x / s, oy + y / s)
    }
}

fn script_result(r: &Value) -> Result<Value, String> {
    if let Some(d) = r.get("exceptionDetails") {
        let msg = d["exception"]["description"]
            .as_str()
            .or(d["text"].as_str())
            .unwrap_or("脚本出错");
        return Err(format!("页面脚本报错：{msg}"));
    }
    Ok(r["result"]["value"].clone())
}

fn jpeg_size(data: &str) -> Result<(u32, u32), String> {
    use base64::Engine as _;
    use image::ImageDecoder as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(bytes))
        .map(|d| d.dimensions())
        .map_err(|e| format!("解析截图失败：{e}"))
}
