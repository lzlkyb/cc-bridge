//! 手机写入唯一执行点：取到 writer 后才领取请求。禁止「领用 → await ssh_input」。
use std::io::Write;
use std::sync::Arc;

use serde::Deserialize;
use tauri::State;

use crate::mobile::{execution::Waits, mouse::MouseTarget, store};
use crate::state::AppState;

/// DECCKM（应用光标模式）下要改写的固定序列。全部 3 字节，所以可以整块按 3 字节分块比对。
///
/// 方向键与 Home/End 都要：手机键盘发的是 CSI（`ESC [ x`），而开了 DECCKM 的程序
/// （Claude Code 就是）只认 SS3（`ESC O x`）。少放 Home/End 的后果不是「转换错了」，
/// 而是**原样透传**——手机点 Home/End 在那个程序里一点反应都没有。
///
/// 只收这张表里的字节：`ESC [ Z`（shift-tab）、`ESC [ 1 ; 5 A` 之类不在表内，
/// 应用光标模式对它们没有第二种写法，改了就是破坏。
const CURSOR_KEYS: [&[u8; 3]; 6] = [
    b"\x1b[A", b"\x1b[B", b"\x1b[C", b"\x1b[D", b"\x1b[H", b"\x1b[F",
];

fn application_cursor_sequence(data: &str) -> Option<String> {
    let bytes = data.as_bytes();
    if bytes.is_empty()
        || !bytes.len().is_multiple_of(3)
        || !bytes
            .as_chunks::<3>()
            .0
            .iter()
            .all(|key| CURSOR_KEYS.contains(&key))
    {
        return None;
    }
    Some(data.replace("\x1b[", "\x1bO"))
}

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
    Mouse,
}

impl MobileExecutionKind {
    fn waits(self, state: &AppState) -> &Waits {
        match self {
            Self::Approval => state.mobile.approvals(),
            Self::Input => state.mobile.inputs(),
            Self::Insert => state.mobile.inserts(),
            Self::Key => state.mobile.keys(),
            Self::Mouse => state.mobile.mice(),
        }
    }
}

/// 只接受可信桌面传回的原 target。失败仍在 Pending 阶段拒绝，不能领取执行权。
fn checked_mouse_click(
    waits: &Waits,
    request_id: &str,
    data: &str,
    trusted: Option<&MouseTarget>,
) -> Option<(MouseTarget, String)> {
    let checked = (|| {
        let target: MouseTarget =
            serde_json::from_str(data).map_err(|_| "点按登记格式无效，请刷新后重试")?;
        let trusted = trusted.ok_or("缺少电脑端实时点按核对，请刷新后重试")?;
        if &target != trusted {
            return Err("点按目标与电脑端实时核对结果不一致，请刷新后重试");
        }
        let click = target
            .encode_click()
            .ok_or("点按目标不合法，请刷新后重试")?;
        Ok((target, click))
    })();
    match checked {
        Ok(checked) => Some(checked),
        Err(reason) => {
            waits.refuse(request_id, reason.into());
            None
        }
    }
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri IPC preserves named write arguments and adds the trusted mouse target"
)]
pub async fn mobile_execute(
    state: State<'_, Arc<AppState>>,
    kind: MobileExecutionKind,
    request_id: String,
    ssh_session_id: String,
    approval_id: Option<String>,
    application_cursor_keys: Option<bool>,
    bracketed_paste: Option<bool>,
    mouse_target: Option<MouseTarget>,
) -> Result<bool, String> {
    let waits = kind.waits(&state);
    let Some(request) = waits.descriptor(&request_id) else {
        return Ok(false);
    };
    if request.ssh_session_id != ssh_session_id || request.approval_id != approval_id {
        waits.refuse(&request_id, "终端或审批实例已经变化，请重新核对".into());
        return Ok(false);
    }
    let mouse_click = if matches!(kind, MobileExecutionKind::Mouse) {
        let Some(click) =
            checked_mouse_click(waits, &request_id, &request.data, mouse_target.as_ref())
        else {
            return Ok(false);
        };
        Some(click)
    } else {
        None
    };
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
    let Some(input) = state
        .ssh_sessions
        .get(&ssh_session_id)
        .filter(|entry| entry.exited.is_none())
        .map(|entry| entry.writer.clone())
    else {
        waits.refuse(&request_id, "SSH 会话不存在或已断开".into());
        return Ok(false);
    };
    if mouse_click.as_ref().is_some_and(|(target, _)| {
        !state
            .mobile
            .frames()
            .validate_mouse(&request.session_id, target)
    }) {
        waits.refuse(
            &request_id,
            "点按画面或鼠标能力已经变化，请刷新后重试".into(),
        );
        return Ok(false);
    }
    let mut writer = input.lock().map_err(|_| "SSH 写入端不可用".to_string())?;
    if !state
        .ssh_sessions
        .get(&ssh_session_id)
        .is_some_and(|entry| entry.exited.is_none())
    {
        waits.refuse(&request_id, "SSH 会话不存在或已断开".into());
        return Ok(false);
    }
    // 等 writer 时画面可能变化；仍在 Pending 阶段拒绝，不能把未写入报告成 Unknown。
    if mouse_click.as_ref().is_some_and(|(target, _)| {
        !state
            .mobile
            .frames()
            .validate_mouse(&request.session_id, target)
    }) {
        waits.refuse(
            &request_id,
            "点按画面在等待写入时已变化，请刷新后重试".into(),
        );
        return Ok(false);
    }
    // 最后一次 deadline/rx/单次领取检查就在这里。下面直到 write_all 无 await。
    Ok(waits.execute(&request_id, |data| {
        // 只转换已登记的固定序列，不接收前端提供的任意字节。
        let converted =
            if matches!(kind, MobileExecutionKind::Key) && application_cursor_keys == Some(true) {
                application_cursor_sequence(data)
            } else {
                None
            };
        // Mouse 的 data 是 JSON 登记，绝不能当控制字节直接写入。
        let data = mouse_click
            .as_ref()
            .map(|(_, click)| click.as_str())
            .or(converted.as_deref())
            .unwrap_or(data);
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| e.to_string())
    }))
}

#[cfg(test)]
mod tests {
    use super::{application_cursor_sequence, checked_mouse_click, MobileExecutionKind};
    use crate::mobile::{approval::Outcome, execution::Execution, mouse::MouseTarget};

    fn mouse_target() -> MouseTarget {
        MouseTarget {
            row: 0,
            column: 1,
            cols: 80,
            rows: 24,
            viewport: 0,
            buffer: "normal".into(),
            revision: 0,
            row_token: "0123456789abcdef".into(),
        }
    }

    #[tokio::test]
    async fn mouse_execution_requires_an_exact_trusted_target_before_claiming() {
        let state = crate::mobile::testing::state("mouse-execute-trusted");
        let waits = MobileExecutionKind::Mouse.waits(&state);
        let target = mouse_target();
        let data = serde_json::to_string(&target).unwrap();
        let mut changed = target.clone();
        changed.row_token = "aaaaaaaaaaaaaaaa".into();
        let mut invalid = target.clone();
        invalid.column = invalid.cols;
        let invalid_data = serde_json::to_string(&invalid).unwrap();
        for (i, (registered, trusted)) in [
            (data.as_str(), None),
            (data.as_str(), Some(&changed)),
            (invalid_data.as_str(), Some(&invalid)),
            ("\x1b[<0;2;1M\x1b[<0;2;1m", Some(&target)),
        ]
        .into_iter()
        .enumerate()
        {
            let (id, rx) = waits
                .enqueue(
                    format!("mouse:dev:{i:016}"),
                    Execution {
                        session_id: "t1".into(),
                        ssh_session_id: "ssh-t1".into(),
                        token_hash: "hash".into(),
                        data: registered.into(),
                        approval_id: None,
                        serial: false,
                    },
                )
                .unwrap();
            assert!(checked_mouse_click(waits, &id, registered, trusted).is_none());
            assert!(matches!(rx.await.unwrap(), Outcome::Refused(message) if !message.is_empty()));
            assert!(!waits.execute(&id, |_| panic!("refused click must not write")));
        }
        assert_eq!(state.mobile.mice().pending(), 0);
        assert_eq!(state.mobile.keys().pending(), 0);
    }

    #[test]
    fn mouse_execution_encodes_the_registered_target_and_keeps_one_receipt() {
        let waits = crate::mobile::execution::Waits::new();
        let target = mouse_target();
        let data = serde_json::to_string(&target).unwrap();
        let (id, _rx) = waits
            .enqueue(
                "mouse:dev:op-0123456789abcdef".into(),
                Execution {
                    session_id: "t1".into(),
                    ssh_session_id: "ssh-t1".into(),
                    token_hash: "hash".into(),
                    data: data.clone(),
                    approval_id: None,
                    serial: false,
                },
            )
            .unwrap();
        let (checked, click) = checked_mouse_click(&waits, &id, &data, Some(&target)).unwrap();
        assert_eq!(checked, target);
        assert_eq!(click, "\x1b[<0;2;1M\x1b[<0;2;1m");
        let mut written = Vec::new();
        assert!(waits.execute(&id, |registered| {
            assert_eq!(registered, data);
            written.extend_from_slice(click.as_bytes());
            Ok(())
        }));
        assert_eq!(written, b"\x1b[<0;2;1M\x1b[<0;2;1m");
        assert!(!waits.execute(&id, |_| panic!("click must only execute once")));
    }

    #[test]
    fn application_cursor_mode_rewrites_arrows_and_home_end() {
        assert_eq!(
            application_cursor_sequence("\x1b[A\x1b[A").as_deref(),
            Some("\x1bOA\x1bOA")
        );
        // 🔴 Home/End 与方向键同类：手机键盘面板里就有这两个键（`app.js` 的 Home/End），
        // 漏掉它们等于「在 Claude Code 里点 Home 没反应」。
        assert_eq!(
            application_cursor_sequence("\x1b[H").as_deref(),
            Some("\x1bOH")
        );
        assert_eq!(
            application_cursor_sequence("\x1b[F").as_deref(),
            Some("\x1bOF")
        );
        assert_eq!(
            application_cursor_sequence("\x1b[H\x1b[F\x1b[B").as_deref(),
            Some("\x1bOH\x1bOF\x1bOB")
        );
        // 表外的 3 字节序列不能被顺手改写：shift-tab（`ESC [ Z`）没有 SS3 写法。
        assert_eq!(application_cursor_sequence("\x1b[Z"), None);
        // 带修饰键的 CSI 是 5 字节，应用光标模式不改变它的编码。
        assert_eq!(application_cursor_sequence("\x1b[1;5A"), None);
        // 混进一个表外的块就整体放弃，不做「部分改写」。
        assert_eq!(application_cursor_sequence("\x1b[A\x1b[Z"), None);
        assert_eq!(application_cursor_sequence(""), None);
    }
}
