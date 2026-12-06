//! 手机审批的按键契约与执行结果。登记、超时、幂等统一由 execution 管理。
//! 实时状态由桌面端核对；真正写入只能通过 mobile_execute，不能直接调用 ssh_input。
//! 回车允许默认选项、Esc 取消（Claude Code 2.1.331 实测口径）。
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub use super::execution::{RegisterError, Waits};

/// HTTP 等待桌面处理的预算；未领取的请求超过此时间绝不再执行。
pub const ACK_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalAction {
    Allow,
    Deny,
}

impl ApprovalAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Deny => "deny",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Self::Allow => "\r",
            Self::Deny => "\x1b",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Sent,
    Refused(String),
    /// 写入已经开始或可能部分完成。不得自动重试或声称已经取消。
    Unknown(String),
}

pub type Approvals = Waits;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_the_verified_ones() {
        assert_eq!(ApprovalAction::Allow.key(), "\r");
        assert_eq!(ApprovalAction::Deny.key(), "\x1b");
        assert_eq!(ApprovalAction::Allow.as_str(), "allow");
        assert_eq!(ApprovalAction::Deny.as_str(), "deny");
    }
}
