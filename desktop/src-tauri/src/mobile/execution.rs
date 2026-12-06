//! 手机写入的单次执行登记。执行权在拿到 PTY writer 后领取，领取与写入之间没有 await。
//! HTTP 超时只能取消 Pending；Executing/Unknown 不能谎称「没执行」。
//! 幂等回执在内存保留 10 分钟（最多 256 条，满了拒绝而非挤掉未决执行）。
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tokio::sync::oneshot;

use super::approval::{Outcome, ACK_TIMEOUT};

const RECEIPT_TTL: Duration = Duration::from_secs(600);
const MAX_ENTRIES: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Execution {
    pub session_id: String,
    pub ssh_session_id: String,
    pub token_hash: String,
    pub data: String,
    pub approval_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RegisterError {
    Busy,
    Replay(Outcome),
    Conflict,
    Full,
}

#[derive(Clone)]
enum Phase {
    Pending,
    Executing,
    Finished(Outcome),
}

struct Waiter {
    key: String,
    execution: Execution,
    created: Instant,
    phase: Phase,
    tx: Option<oneshot::Sender<Outcome>>,
    /// 只有「桌面超时、Pending 已明确取消」才允许同键重试；写入结果未知绝不能重来。
    retryable: bool,
}

#[derive(Default)]
struct Inner {
    next_id: u64,
    waits: HashMap<String, Waiter>,
}

#[derive(Default)]
pub struct Waits {
    inner: Mutex<Inner>,
}

impl Waits {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enqueue(
        &self,
        key: String,
        execution: Execution,
    ) -> Result<(String, oneshot::Receiver<Outcome>), RegisterError> {
        let mut inner = self.lock();
        inner.waits.retain(|_, w| {
            matches!(w.phase, Phase::Executing) || w.created.elapsed() < RECEIPT_TTL
        });
        if let Some(existing_id) = inner
            .waits
            .iter()
            .find(|(_, w)| w.key == key)
            .map(|(id, _)| id.clone())
        {
            let w = inner.waits.get(&existing_id).expect("刚查到的登记还在");
            if w.execution != execution {
                return Err(RegisterError::Conflict);
            }
            let retryable = w.retryable && matches!(w.phase, Phase::Finished(Outcome::Refused(_)));
            if !retryable {
                return Err(match &w.phase {
                    Phase::Finished(outcome) => RegisterError::Replay(outcome.clone()),
                    _ => RegisterError::Busy,
                });
            }
            // 上一次只是「没等到桌面回话、明确未写入」，留着旧登记只会永远回放错误。
            // 正文仍与旧登记一致才会走到这里，所以换内容重发照样被上面的 Conflict 挡住。
            inner.waits.remove(&existing_id);
        }
        if inner.waits.values().any(|w| {
            w.execution.session_id == execution.session_id
                && !matches!(
                    w.phase,
                    Phase::Finished(Outcome::Sent | Outcome::Refused(_))
                )
        }) {
            return Err(RegisterError::Busy);
        }
        if inner.waits.len() >= MAX_ENTRIES {
            return Err(RegisterError::Full);
        }
        inner.next_id += 1;
        let id = format!("ap{}", inner.next_id);
        let (tx, rx) = oneshot::channel();
        inner.waits.insert(
            id.clone(),
            Waiter {
                key,
                execution,
                created: Instant::now(),
                phase: Phase::Pending,
                tx: Some(tx),
                retryable: false,
            },
        );
        Ok((id, rx))
    }

    /// 仅供执行命令取绑定信息；不是领取执行权。
    pub fn descriptor(&self, id: &str) -> Option<Execution> {
        self.lock().waits.get(id).map(|w| w.execution.clone())
    }

    /// 调用方已取得 writer、完成权限核对。这里最后检查截止时间和 HTTP 接收端是否仍在。
    /// 状态置 Executing 后释放表锁，避免慢 writer 卡住超时响应；不再允许第二次领取。
    pub fn execute(&self, id: &str, write: impl FnOnce(&str) -> Result<(), String>) -> bool {
        let data = {
            let mut inner = self.lock();
            let Some(w) = inner.waits.get_mut(id) else {
                return false;
            };
            if !matches!(w.phase, Phase::Pending) {
                return false;
            }
            if w.created.elapsed() >= ACK_TIMEOUT || w.tx.as_ref().is_none_or(|tx| tx.is_closed()) {
                Self::finish(w, Outcome::Refused("请求已经过期，未写入终端".into()));
                return false;
            }
            w.phase = Phase::Executing;
            w.execution.data.clone()
        };
        let outcome = match write(&data) {
            Ok(()) => Outcome::Sent,
            // write_all/flush 出错时可能已写入一部分，不能报告「没执行，请重发」。
            Err(_) => Outcome::Unknown("写入结果无法确认，请先查看电脑终端，不要重复提交".into()),
        };
        if let Some(w) = self.lock().waits.get_mut(id) {
            Self::finish(w, outcome);
        }
        true
    }

    /// 前端状态核对不通过只允许拒绝；成功只能由 execute 产生。
    pub fn refuse(&self, id: &str, reason: String) -> bool {
        let mut inner = self.lock();
        let Some(w) = inner.waits.get_mut(id) else {
            return false;
        };
        if !matches!(w.phase, Phase::Pending) {
            return false;
        }
        Self::finish(w, Outcome::Refused(reason));
        true
    }

    /// HTTP 超时后的真实结果。Pending 才能撤销；已开始的一律回未知，不开放第二次执行。
    pub fn timeout(&self, id: &str) -> Outcome {
        let mut inner = self.lock();
        let Some(w) = inner.waits.get_mut(id) else {
            return Outcome::Refused("请求已取消，未写入终端".into());
        };
        match &w.phase {
            Phase::Finished(outcome) => outcome.clone(),
            Phase::Executing => {
                Outcome::Unknown("电脑已经开始处理，结果尚未确认，请勿重复提交".into())
            }
            Phase::Pending => {
                let outcome = Outcome::Refused("电脑端没有及时响应，请求已取消，未写入终端".into());
                w.retryable = true;
                Self::finish(w, outcome.clone());
                outcome
            }
        }
    }

    pub fn cancel_pending(&self) {
        for w in self.lock().waits.values_mut() {
            if matches!(w.phase, Phase::Pending) {
                Self::finish(w, Outcome::Refused("手机入口已关闭，请求已取消".into()));
            }
        }
    }

    pub fn pending(&self) -> usize {
        self.lock()
            .waits
            .values()
            .filter(|w| matches!(w.phase, Phase::Pending | Phase::Executing))
            .count()
    }

    fn finish(w: &mut Waiter, outcome: Outcome) {
        w.phase = Phase::Finished(outcome.clone());
        if let Some(tx) = w.tx.take() {
            let _ = tx.send(outcome);
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
#[path = "execution_tests.rs"]
mod tests;
