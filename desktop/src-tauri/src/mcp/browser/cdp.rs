//! 调试协议（CDP）客户端：一条 WebSocket 连到浏览器本身，用 flatten 会话同时操作多个标签页。
//!
//! 控制台、网络请求、录屏帧都是浏览器主动推来的事件，在这里按会话缓存到本地，
//! 工具调用时再按需读取（规划文档第一期：缓存在本地、带条数上限）。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message};

const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const LOG_CAP: usize = 500;
/// 单条日志的字符上限：页面可能打印整份数据，data: 地址也能有几 MB。
const LINE_CAP: usize = 2000;
const URL_CAP: usize = 300;
/// 录屏最多留这么多帧：GIF 编码要逐帧做调色板量化，帧数再多会编很久。
const FRAME_CAP: usize = 150;

pub struct NetRecord {
    pub id: String,
    pub method: String,
    pub url: String,
    pub kind: String,
    pub status: Option<i64>,
    pub error: Option<String>,
    pub at: Instant,
}

#[derive(Default)]
pub struct SessionLog {
    pub console: VecDeque<String>,
    pub network: VecDeque<NetRecord>,
    /// 录屏中为 `Some`：（JPEG 字节，帧时间戳秒）。
    pub frames: Option<Vec<(Vec<u8>, f64)>>,
    /// 最近一次截图：（图片像素 ÷ 页面像素，左上角在页面可见区域里的 x、y），坐标按它换算回去。
    pub shot: Option<(f64, f64, f64)>,
    /// 下载、对话框这类操作带出来的事，下一次操作的结果里告诉模型。
    pub notes: Vec<String>,
}

/// 跨站内嵌页面在另一个进程，有自己的会话。
#[derive(Clone)]
pub struct SubFrame {
    pub session: String,
    pub target: String,
    /// 上级的会话
    pub parent: String,
}

pub type Frames = StdMutex<HashMap<i64, SubFrame>>;
type Pending = StdMutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>;
pub type Logs = StdMutex<HashMap<String, SessionLog>>;

pub struct Cdp {
    out: mpsc::UnboundedSender<String>,
    pending: Arc<Pending>,
    next_id: AtomicU64,
    alive: Arc<AtomicBool>,
    pub logs: Arc<Logs>,
    pub frames: Arc<Frames>,
}

/// 浏览器的英文报错里，模型看了不知道怎么办的换成说明。
fn explain(method: &str, e: &str) -> String {
    if e.contains("No target with given id") || e.contains("Session with given id not found") {
        return "这个标签页已经关闭，先用 tabs_context 看当前有哪些".into();
    }
    format!("{method}：{e}")
}

impl Cdp {
    pub async fn connect(url: &str) -> Result<Arc<Self>, String> {
        // 不限消息大小：长页面的截图、无障碍树会超过默认的 16 MB，超了连接就断
        let config = WebSocketConfig::default()
            .max_message_size(None)
            .max_frame_size(None);
        let connect = tokio_tungstenite::connect_async_with_config(url, Some(config), false);
        let (ws, _) = tokio::time::timeout(Duration::from_secs(10), connect)
            .await
            .map_err(|_| "连接浏览器调试端口超时".to_string())?
            .map_err(|e| format!("连接浏览器调试端口失败：{e}"))?;
        let (mut sink, mut stream) = ws.split();
        let (out, mut out_rx) = mpsc::unbounded_channel::<String>();
        let cdp = Arc::new(Cdp {
            out,
            pending: Arc::default(),
            next_id: AtomicU64::new(1),
            alive: Arc::new(AtomicBool::new(true)),
            logs: Arc::default(),
            frames: Arc::default(),
        });
        tokio::spawn(async move {
            while let Some(text) = out_rx.recv().await {
                if sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
        });
        let (pending, alive, logs, frames, out) = (
            cdp.pending.clone(),
            cdp.alive.clone(),
            cdp.logs.clone(),
            cdp.frames.clone(),
            cdp.out.clone(),
        );
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                let Message::Text(text) = msg else { continue };
                let Ok(v) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                match v.get("id").and_then(Value::as_u64) {
                    Some(id) => {
                        let result = match v.get("error") {
                            Some(e) => Err(e["message"].as_str().unwrap_or("未知错误").to_string()),
                            None => Ok(v["result"].clone()),
                        };
                        if let Some(tx) = pending.lock().unwrap().remove(&id) {
                            let _ = tx.send(result);
                        }
                    }
                    None => on_event(&v, &logs, &frames, &out),
                }
            }
            alive.store(false, Ordering::SeqCst);
            // 浏览器被关掉时让等待中的调用立刻失败，而不是各自等满 30 秒。
            for (_, tx) in pending.lock().unwrap().drain() {
                let _ = tx.send(Err("浏览器连接已断开".into()));
            }
        });
        Ok(cdp)
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub async fn call(
        &self,
        session: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("浏览器连接已断开".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut msg = json!({ "id": id, "method": method, "params": params });
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if self.out.send(msg.to_string()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err("浏览器连接已断开".into());
        }
        match tokio::time::timeout(CALL_TIMEOUT, rx).await {
            Ok(Ok(r)) => r.map_err(|e| explain(method, &e)),
            Ok(Err(_)) => Err("浏览器连接已断开".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!(
                    "{method} 超过 {} 秒没有响应",
                    CALL_TIMEOUT.as_secs()
                ))
            }
        }
    }

    pub fn with_log<R>(&self, session: &str, f: impl FnOnce(&mut SessionLog) -> R) -> R {
        f(self
            .logs
            .lock()
            .unwrap()
            .entry(session.to_string())
            .or_default())
    }
}

/// 不等响应的命令。id 固定为 0：响应回来时找不到等待者，直接丢弃。
fn fire(out: &mpsc::UnboundedSender<String>, session: &str, method: &str, params: Value) {
    let _ = out.send(
        json!({ "id": 0, "sessionId": session, "method": method, "params": params }).to_string(),
    );
}

/// 让浏览器把跨站内嵌页面的会话也交过来，嵌套的由下一层会话自己接着要。
pub fn auto_attach() -> Value {
    json!({ "autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true,
            "filter": [{ "type": "iframe" }] })
}

fn on_event(v: &Value, logs: &Logs, frames: &Frames, out: &mpsc::UnboundedSender<String>) {
    let Some(session) = v["sessionId"].as_str() else {
        return;
    };
    let p = &v["params"];
    let mut logs = logs.lock().unwrap();
    let log = logs.entry(session.to_string()).or_default();
    match v["method"].as_str().unwrap_or("") {
        "Target.attachedToTarget" => {
            static NEXT: AtomicI64 = AtomicI64::new(1);
            let child = p["sessionId"].as_str().unwrap_or("");
            fire(out, child, "DOM.enable", json!({}));
            fire(out, child, "Target.setAutoAttach", auto_attach());
            frames.lock().unwrap().insert(
                NEXT.fetch_add(1, Ordering::SeqCst),
                SubFrame {
                    session: child.into(),
                    target: p["targetInfo"]["targetId"].as_str().unwrap_or("").into(),
                    parent: session.into(),
                },
            );
        }
        "Target.detachedFromTarget" => {
            let child = p["sessionId"].as_str().unwrap_or("");
            frames.lock().unwrap().retain(|_, f| f.session != child);
        }
        "Page.downloadWillBegin" => log.notes.push(format!(
            "开始下载「{}」，存到用户的「下载」文件夹",
            p["suggestedFilename"].as_str().unwrap_or("")
        )),
        "Runtime.consoleAPICalled" => {
            let args = p["args"]
                .as_array()
                .map(|a| a.iter().map(remote_text).collect::<Vec<_>>());
            let line = format!(
                "[{}] {}",
                p["type"].as_str().unwrap_or("log"),
                args.unwrap_or_default().join(" ")
            );
            push(&mut log.console, short(&line));
        }
        "Runtime.exceptionThrown" => {
            let d = &p["exceptionDetails"];
            let text = d["exception"]["description"]
                .as_str()
                .or(d["text"].as_str())
                .unwrap_or("");
            push(&mut log.console, short(&format!("[exception] {text}")));
        }
        "Log.entryAdded" => {
            let e = &p["entry"];
            let line = format!(
                "[{}] {} {}",
                e["level"].as_str().unwrap_or("log"),
                e["text"].as_str().unwrap_or(""),
                e["url"].as_str().unwrap_or("")
            );
            push(&mut log.console, short(line.trim_end()));
        }
        "Network.requestWillBeSent" => push(
            &mut log.network,
            NetRecord {
                id: p["requestId"].as_str().unwrap_or("").to_string(),
                method: p["request"]["method"].as_str().unwrap_or("").to_string(),
                url: short_url(p["request"]["url"].as_str().unwrap_or("")),
                kind: p["type"].as_str().unwrap_or("").to_string(),
                status: None,
                error: None,
                at: Instant::now(),
            },
        ),
        "Network.responseReceived" => {
            if let Some(r) = request(&mut log.network, p) {
                r.status = p["response"]["status"].as_i64();
            }
        }
        "Network.loadingFailed" => {
            if let Some(r) = request(&mut log.network, p) {
                r.error = p["errorText"].as_str().map(str::to_string);
            }
        }
        "Page.javascriptDialogOpening" => {
            // alert/confirm 弹窗会阻塞页面后续所有命令，工具再也拿不到响应；
            // 直接取消（等于点「取消」，对「确认删除」一类是安全的一侧），记进控制台。
            // beforeunload 例外：它的「取消」是留在原页，会让导航一直失败。
            let leave = p["type"] == "beforeunload";
            fire(
                out,
                session,
                "Page.handleJavaScriptDialog",
                json!({ "accept": leave }),
            );
            let note = format!(
                "页面弹出 {} 对话框，已自动{}：{}",
                p["type"].as_str().unwrap_or(""),
                if leave { "确认离开" } else { "取消" },
                short(p["message"].as_str().unwrap_or(""))
            );
            push(&mut log.console, format!("[cc-bridge] {note}"));
            if !leave {
                log.notes.push(note);
            }
        }
        "Page.screencastFrame" => {
            fire(
                out,
                session,
                "Page.screencastFrameAck",
                json!({ "sessionId": p["sessionId"] }),
            );
            if let Some(frames) = log.frames.as_mut().filter(|f| f.len() < FRAME_CAP) {
                if let Ok(bytes) = B64.decode(p["data"].as_str().unwrap_or("")) {
                    frames.push((bytes, p["metadata"]["timestamp"].as_f64().unwrap_or(0.0)));
                }
            }
        }
        _ => {}
    }
}

fn request<'a>(q: &'a mut VecDeque<NetRecord>, p: &Value) -> Option<&'a mut NetRecord> {
    let id = p["requestId"].as_str()?;
    q.iter_mut().rev().find(|r| r.id == id)
}

fn clip(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

fn short(s: &str) -> String {
    clip(s, LINE_CAP)
}

/// `data:` 地址就是整份内容，只留类型和长度。
fn short_url(url: &str) -> String {
    match url.split_once(',') {
        Some((head, body)) if head.starts_with("data:") => {
            format!("{}（内嵌数据 {} 字符）", clip(head, 60), body.len())
        }
        _ => clip(url, URL_CAP),
    }
}

fn push<T>(q: &mut VecDeque<T>, item: T) {
    if q.len() == LOG_CAP {
        q.pop_front();
    }
    q.push_back(item);
}

fn remote_text(a: &Value) -> String {
    match &a["value"] {
        Value::String(s) => s.clone(),
        Value::Null => a["description"]
            .as_str()
            .or(a["type"].as_str())
            .unwrap_or("")
            .to_string(),
        v => v.to_string(),
    }
}
