//! 手机写入唯一执行点：取到 writer 后才领取请求。禁止「领用 → await ssh_input」。
use std::io::Write;
use std::sync::Arc;

use serde::Deserialize;
use tauri::State;

use crate::mobile::{execution::Waits, store};
use crate::state::AppState;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MobileExecutionKind {
    Approval,
    Input,
    Insert,
    /// 手机按的键。它与 `Input` 走同一个 writer、同一段领取逻辑，只是登记在另一张表里
    /// （`runtime::MobileRuntime::keys`）——键的限流额度是正文的好几倍，共用一张表
    /// 会让连按两分钟之后正文再也进不来。
    Key,
}

impl MobileExecutionKind {
    fn waits(self, state: &AppState) -> &Waits {
        match self {
            Self::Approval => state.mobile.approvals(),
            Self::Input => state.mobile.inputs(),
            Self::Insert => state.mobile.inserts(),
            Self::Key => state.mobile.keys(),
        }
    }
}

#[tauri::command]
pub async fn mobile_execute(
    state: State<'_, Arc<AppState>>,
    kind: MobileExecutionKind,
    request_id: String,
    ssh_session_id: String,
    approval_id: Option<String>,
    application_cursor_keys: Option<bool>,
    bracketed_paste: Option<bool>,
) -> Result<bool, String> {
    let waits = kind.waits(&state);
    let Some(request) = waits.descriptor(&request_id) else {
        return Ok(false);
    };
    if request.ssh_session_id != ssh_session_id || request.approval_id != approval_id {
        waits.refuse(&request_id, "终端或审批实例已经变化，请重新核对".into());
        return Ok(false);
    }
    // 该标志只能由可信桌面 IPC 读取实时 xterm 模式后提供，手机 HTTP 不能声明它。
    // 缺少模式的旧监听不能把登记里的多行包裹写入不支持粘贴的程序。
    if matches!(
        kind,
        MobileExecutionKind::Input | MobileExecutionKind::Insert
    ) && request.data.starts_with("\x1b[200~")
        && bracketed_paste != Some(true)
    {
        waits.refuse(
            &request_id,
            "当前程序未开启多行粘贴支持，请分行输入或在电脑端处理".into(),
        );
        return Ok(false);
    }
    // 与配置/设备修改相同顺序 db → config。保持到领取完成，撤销/关闭不能穿过检查窗口。
    let db = state.db.lock().await;
    let config = state.config.read().await;
    let authed = store::authenticate(&db, &request.token_hash, store::now_ms())?;
    if !config.mobile_enabled
        || !config.ssh_enabled
        || authed.is_none_or(|a| a.permission != store::PERMISSION_APPROVE)
    {
        waits.refuse(&request_id, "手机入口已关闭，或设备已撤销/降为只读".into());
        return Ok(false);
    }
    let session = state.mobile.sessions().get(&request.session_id);
    if !session.is_some_and(|s| {
        s.connected
            && s.ssh_session_id == ssh_session_id
            && (request.approval_id.is_none()
                || s.agent.as_ref().and_then(|a| a.approval_id.as_ref())
                    == request.approval_id.as_ref())
    }) {
        waits.refuse(&request_id, "会话或审批已经结束".into());
        return Ok(false);
    }
    let Some(entry) = state.ssh_sessions.get(&ssh_session_id) else {
        waits.refuse(&request_id, "SSH 会话不存在或已断开".into());
        return Ok(false);
    };
    let mut writer = entry
        .writer
        .lock()
        .map_err(|_| "SSH 写入端不可用".to_string())?;
    // 最后一次 deadline/rx/单次领取检查就在这里。下面直到 write_all 无 await。
    Ok(waits.execute(&request_id, |data| {
        // 只转换已登记的固定序列，不接收前端提供的任意字节。
        let data =
            if matches!(kind, MobileExecutionKind::Key) && application_cursor_keys == Some(true) {
                match data {
                    "\x1b[A" => "\x1bOA",
                    "\x1b[B" => "\x1bOB",
                    "\x1b[C" => "\x1bOC",
                    "\x1b[D" => "\x1bOD",
                    "\x1b[H" => "\x1bOH",
                    "\x1b[F" => "\x1bOF",
                    _ => data,
                }
            } else {
                data
            };
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| e.to_string())
    }))
}
