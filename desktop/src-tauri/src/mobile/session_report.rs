//! 桌面上报和手机会话视图的线协议。SSH 身份仅在本机使用，审批编号随视图下发。
use serde::{Deserialize, Serialize};

use super::sessions::{
    clip, MAX_CWD_CHARS, MAX_ID_CHARS, MAX_MSG_CHARS, MAX_NAME_CHARS, MAX_SHORT_CHARS,
};

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReport {
    pub id: String,
    pub connection_id: String,
    /// 固定到本次 SSH 连接，重连不能把旧事件送进新 PTY。旧客户端缺此字段时禁止写入。
    #[serde(default)]
    pub ssh_session_id: String,
    pub label: String,
    pub server: String,
    /// 远端程序经 OSC 0/2 上报的窗口标题。电脑端标签页显示「标签名 ▸ 标题」，
    /// 手机列表照同一份数据画，否则两端对不上（只有标签名，几个终端长得一样）。
    /// `#[serde(default)]`：旧版桌面上报没有这个字段，不能因此整条丢掉。
    #[serde(default)]
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub connected: bool,
    pub agent: Option<AgentReport>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentReport {
    pub state: String,
    pub kind: Option<String>,
    pub app: Option<String>,
    pub title: Option<String>,
    pub msg: Option<String>,
    pub progress: Option<f64>,
    /// 桌面观察到的 permission 实例，不是远端原生操作 ID。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub id: String,
    pub label: String,
    pub server: String,
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub connected: bool,
    pub agent: Option<AgentReport>,
}

impl AgentReport {
    fn sanitized(self) -> Option<Self> {
        if self.state == "clear" {
            return None;
        }
        Some(Self {
            state: clip(&self.state, MAX_SHORT_CHARS).0,
            kind: self.kind.map(|v| clip(&v, MAX_SHORT_CHARS).0),
            app: self.app.map(|v| clip(&v, MAX_SHORT_CHARS).0),
            title: self.title.map(|v| clip(&v, MAX_NAME_CHARS).0),
            msg: self.msg.map(|v| clip(&v, MAX_MSG_CHARS).0),
            progress: self
                .progress
                .filter(|v| v.is_finite() && (0.0..=100.0).contains(v)),
            approval_id: self.approval_id.filter(|v| !v.is_empty() && v.len() <= 128),
        })
    }
}

impl SessionReport {
    pub(super) fn sanitized(self) -> Option<Self> {
        let (id, _) = clip(&self.id, MAX_ID_CHARS);
        let (connection_id, _) = clip(&self.connection_id, MAX_ID_CHARS);
        if id.is_empty() || connection_id.is_empty() {
            return None;
        }
        Some(Self {
            id,
            connection_id,
            ssh_session_id: clip(&self.ssh_session_id, MAX_ID_CHARS).0,
            label: clip(&self.label, MAX_NAME_CHARS).0,
            server: clip(&self.server, MAX_NAME_CHARS).0,
            // 空白标题当没有：手机页靠 `title` 的真假决定画不画那一段，别让它画一个空胶囊。
            title: self
                .title
                .map(|v| clip(&v, MAX_NAME_CHARS).0)
                .filter(|v| !v.is_empty()),
            cwd: self.cwd.map(|v| clip(&v, MAX_CWD_CHARS).0),
            connected: self.connected,
            agent: self.agent.and_then(AgentReport::sanitized),
        })
    }

    pub(super) fn view(&self) -> SessionView {
        SessionView {
            id: self.id.clone(),
            label: self.label.clone(),
            server: self.server.clone(),
            title: self.title.clone(),
            cwd: self.cwd.clone(),
            connected: self.connected,
            agent: self.agent.clone(),
        }
    }
}
