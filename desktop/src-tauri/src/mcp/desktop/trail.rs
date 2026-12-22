//! 最近的电脑操作，给手机看；以及手机上的「停止」。只在内存里，不落盘：截图里可能有业务数据。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};

use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};

const KEEP: usize = 20;
/// 超过这么久没有操作，手机会话列表上就不再提示。
const RECENT_MS: i64 = 30 * 60 * 1000;
/// 两步之间 AI 要想一会儿，这段时间内仍算「正在操作」。
const ACTIVE_MS: i64 = 30 * 1000;

pub const STOPPED: &str = "用户在手机上按了停止，现在只能看、不能操作";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    id: u64,
    time_ms: i64,
    app: String,
    title: String,
    note: String,
    ok: bool,
    has_image: bool,
    #[serde(skip)]
    jpeg: Vec<u8>,
}

struct Trail {
    last_id: u64,
    /// 正在做的那一步：程序、做什么
    running: Option<(String, String)>,
    /// 新的在前
    steps: VecDeque<Step>,
}

static TRAIL: Mutex<Trail> = Mutex::new(Trail {
    last_id: 0,
    running: None,
    steps: VecDeque::new(),
});
static STOP: AtomicBool = AtomicBool::new(false);

fn trail() -> MutexGuard<'static, Trail> {
    TRAIL.lock().unwrap_or_else(|p| p.into_inner())
}

/// 停下正在做的操作。调用方同时把设置降为「只看」。
pub fn stop() {
    STOP.store(true, Ordering::Release);
}

/// 确认设置仍是「可以操作」后调用，解除之前的停止。
pub fn allow() {
    STOP.store(false, Ordering::Release);
}

pub fn stopped() -> bool {
    STOP.load(Ordering::Acquire)
}

pub fn start(app: &str, title: &str) {
    trail().running = Some((app.into(), title.into()));
}

pub fn finish(note: String, ok: bool, jpeg: Vec<u8>) {
    let mut t = trail();
    let Some((app, title)) = t.running.take() else {
        return;
    };
    t.last_id += 1;
    let step = Step {
        id: t.last_id,
        time_ms: Utc::now().timestamp_millis(),
        app,
        title,
        note,
        ok,
        has_image: !jpeg.is_empty(),
        jpeg,
    };
    t.steps.push_front(step);
    t.steps.truncate(KEEP);
}

/// 会话列表上那一条提示；最近没有操作时是 null。
pub fn brief() -> Value {
    let t = trail();
    if let Some((app, title)) = &t.running {
        return json!({ "app": app, "title": title, "active": true, "running": true });
    }
    let Some(s) = t.steps.front() else {
        return Value::Null;
    };
    let ago = Utc::now().timestamp_millis() - s.time_ms;
    if ago > RECENT_MS {
        return Value::Null;
    }
    let active = ago < ACTIVE_MS && !stopped();
    json!({ "app": s.app, "title": s.title, "active": active, "running": false })
}

pub fn steps() -> Value {
    json!(trail().steps)
}

pub fn jpeg(id: u64) -> Option<Vec<u8>> {
    let t = trail();
    let s = t.steps.iter().find(|s| s.id == id && s.has_image)?;
    Some(s.jpeg.clone())
}

/// 记录和停止开关是全局的，用到它们的单测要排队。
#[cfg(test)]
pub static TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_latest_steps_and_serves_their_images() {
        let _one = TESTS.blocking_lock();
        start("excel.exe", "点击「保存」");
        assert_eq!(brief()["running"], true);
        for i in 0..25 {
            start("excel.exe", &format!("第 {i} 步"));
            finish("画面变了".into(), true, vec![i]);
        }
        let list = steps();
        assert_eq!(list.as_array().unwrap().len(), KEEP);
        assert_eq!(list[0]["title"], "第 24 步");
        assert!(list[0].get("jpeg").is_none(), "截图另外取");
        let id = list[0]["id"].as_u64().unwrap();
        assert_eq!(jpeg(id), Some(vec![24]));
        assert_eq!(jpeg(id - 20), None, "太旧的已经清掉");
        assert_eq!(
            brief(),
            json!({ "app": "excel.exe", "title": "第 24 步", "active": true, "running": false })
        );
    }
}
