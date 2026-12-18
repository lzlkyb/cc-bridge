//! 手机连接开启期间的后台保活：只在 macOS 上做实事——阻止 App Nap 把进程降频。
//!
//! 为什么需要它：mac 关闭窗口只是隐藏，进程还在后台。App Nap 会合并定时器、降低网络
//! 任务优先级，QUIC 的保活心跳因此容易超时；库内重连预算耗尽后，隧道监督会重建隧道，
//! 外网域名随之更换，手机上旧二维码与旧书签就都打不开了。手机连接开着的时候就该是
//! 「用户正在用」的优先级，直到用户停下它。
//!
//! 保活令牌 `NSObjectProtocol` 只能在主线程创建与结束（并且不是 `Send`），所以这里对外
//! 只暴露可从任意线程调用的「开始 / 结束」，实际动作由 `DispatchQueue::main` 串行执行；
//! 令牌本体存在主线程的 thread-local 里，不随 `AppState` 跨线程传递。
//!
//! 其他平台没有 App Nap 这回事，`platform` 的两个钩子是空实现；状态机的幂等性
//! （重复开始只拿一次、重复结束不会多还）在跨平台单测里钉住。

use std::sync::atomic::{AtomicBool, Ordering};

/// 此刻是否持有保活令牌（仅用于观测与单测；真正生效的是平台钩子）。
static HELD: AtomicBool = AtomicBool::new(false);

/// 开始保活。幂等：已经持有就不再重复申请。
pub fn acquire() {
    transition(&HELD, true, platform::begin, platform::end);
}

/// 结束保活。幂等：没持有时什么也不做——多还一次令牌会直接让 mac 进程崩掉。
pub fn release() {
    transition(&HELD, false, platform::begin, platform::end);
}

/// 状态迁移：只有「没持有 → 要持有」才申请，「持有 → 不要」才归还，其余什么都不做。
/// 返回这次是否真的触发了平台钩子。钩子拆成参数是为了单测能数调用次数。
fn transition(
    held: &AtomicBool,
    want: bool,
    on_begin: impl FnOnce(),
    on_end: impl FnOnce(),
) -> bool {
    let was = held.swap(want, Ordering::AcqRel);
    match (was, want) {
        (false, true) => {
            on_begin();
            true
        }
        (true, false) => {
            on_end();
            true
        }
        _ => false,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::cell::RefCell;

    use dispatch2::DispatchQueue;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

    type Activity = Retained<ProtocolObject<dyn NSObjectProtocol>>;

    thread_local! {
        /// 主线程持有的保活令牌。只在主队列闭包里读写。
        static ACTIVITY: RefCell<Option<Activity>> = const { RefCell::new(None) };
    }

    pub(super) fn begin() {
        DispatchQueue::main().exec_async(|| {
            ACTIVITY.with(|slot| {
                let mut slot = slot.borrow_mut();
                if slot.is_some() {
                    return;
                }
                let reason = NSString::from_str("手机连接开启期间保持外网入口在线");
                // 允许系统空闲休眠（用户合盖还是该睡），但不让 App Nap 降频与合并定时器。
                let token = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                    NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                    &reason,
                );
                *slot = Some(token);
            });
        });
    }

    pub(super) fn end() {
        DispatchQueue::main().exec_async(|| {
            ACTIVITY.with(|slot| {
                let mut slot = slot.borrow_mut();
                let Some(token) = slot.take() else {
                    return;
                };
                // SAFETY: 令牌来自同一进程里配对的 beginActivityWithOptions_reason，
                // 并且 slot.take() 保证每个令牌只结束一次。
                unsafe { NSProcessInfo::processInfo().endActivity(&token) };
            });
        });
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub(super) fn begin() {}
    pub(super) fn end() {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn repeated_acquire_and_release_only_touch_the_platform_once() {
        let held = AtomicBool::new(false);
        let begins = AtomicUsize::new(0);
        let ends = AtomicUsize::new(0);
        let begin = || {
            begins.fetch_add(1, Ordering::SeqCst);
        };
        let end = || {
            ends.fetch_add(1, Ordering::SeqCst);
        };

        // 先结束一次：没持有就不该还令牌（还一个没申请过的令牌会让 mac 进程崩）。
        assert!(!transition(&held, false, begin, end));
        assert_eq!(
            (begins.load(Ordering::SeqCst), ends.load(Ordering::SeqCst)),
            (0, 0)
        );

        // 重复开始只申请一次；重复结束只归还一次。
        assert!(transition(&held, true, begin, end));
        assert!(!transition(&held, true, begin, end));
        assert_eq!(
            (begins.load(Ordering::SeqCst), ends.load(Ordering::SeqCst)),
            (1, 0)
        );

        assert!(transition(&held, false, begin, end));
        assert!(!transition(&held, false, begin, end));
        assert_eq!(
            (begins.load(Ordering::SeqCst), ends.load(Ordering::SeqCst)),
            (1, 1)
        );

        // 停下再开：能重新申请（不能因为曾经释放过就永远不再保活）。
        assert!(transition(&held, true, begin, end));
        assert_eq!(
            (begins.load(Ordering::SeqCst), ends.load(Ordering::SeqCst)),
            (2, 1)
        );
    }
}
