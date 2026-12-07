use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

fn request() -> Execution {
    Execution {
        session_id: "tab-1".into(),
        ssh_session_id: "ssh-1".into(),
        token_hash: "hash-only".into(),
        data: "echo harmless\r".into(),
        approval_id: None,
        serial: true,
    }
}

/// 键类登记：同一会话里可以并存，不等前一个回执。`data` 就是白名单映射出来的字节。
fn key_request(key: &str) -> Execution {
    Execution {
        data: super::super::input::key_bytes(key)
            .expect("测试只用白名单里的键")
            .into(),
        serial: false,
        ..request()
    }
}

#[test]
fn expired_event_never_writes_even_before_http_timeout_is_polled() {
    let waits = Waits::new();
    let (id, _rx) = waits.enqueue("key".into(), request()).unwrap();
    // 改年龄而非 start_paused；Windows 开机不满 3 秒时也不做 Instant 减法。
    waits.lock().waits.get_mut(&id).unwrap().created = Instant::now();
    std::thread::sleep(ACK_TIMEOUT + Duration::from_millis(10));
    assert!(!waits.execute(&id, |_| panic!("expired request wrote")));
    assert!(matches!(waits.timeout(&id), Outcome::Refused(_)));
}

#[test]
fn disconnected_http_receiver_never_writes() {
    let waits = Waits::new();
    let (id, rx) = waits.enqueue("key".into(), request()).unwrap();
    drop(rx);
    assert!(!waits.execute(&id, |_| panic!("disconnected request wrote")));
}

#[test]
fn timeout_cancels_pending_and_late_event_is_inert() {
    let waits = Waits::new();
    let (id, _rx) = waits.enqueue("key".into(), request()).unwrap();
    assert!(matches!(waits.timeout(&id), Outcome::Refused(_)));
    assert!(!waits.execute(&id, |_| panic!("cancelled request wrote")));
    assert_eq!(waits.pending(), 0);
}

#[test]
fn pending_timeout_allows_a_fresh_attempt_with_the_same_key() {
    let waits = Waits::new();
    let (id, _rx) = waits.enqueue("approval:tab-1:A".into(), request()).unwrap();
    assert!(matches!(waits.timeout(&id), Outcome::Refused(_)));

    let (retry_id, _rx) = waits
        .enqueue("approval:tab-1:A".into(), request())
        .expect("电脑明确未执行时，同一审批实例应当允许重新提交");
    assert_ne!(retry_id, id, "重试不能复用已经取消的登记");

    let mut changed = request();
    changed.data = "different\r".into();
    assert!(
        matches!(
            waits.enqueue("approval:tab-1:A".into(), changed),
            Err(RegisterError::Conflict)
        ),
        "换内容复用同一编号仍要拒绝"
    );
}

fn approval_request() -> Execution {
    Execution {
        data: "\r".into(),
        approval_id: Some("approval-A".into()),
        ..request()
    }
}

#[test]
fn cancelled_approval_can_change_decision_and_authorized_device() {
    let waits = Waits::new();
    let (old_id, _rx) = waits
        .enqueue("approval:tab-1:A".into(), approval_request())
        .unwrap();
    assert!(matches!(waits.timeout(&old_id), Outcome::Refused(_)));
    let changed = Execution {
        data: "\x1b".into(),
        token_hash: "another-authorized-device".into(),
        ..approval_request()
    };
    let (next_id, mut rx) = waits
        .enqueue("approval:tab-1:A".into(), changed)
        .expect("明确未执行后，应允许对同一审批实例改为拒绝或由合法设备接手");
    assert_ne!(old_id, next_id);
    assert!(!waits.execute(&old_id, |_| panic!("cancelled approval wrote")));
    assert!(waits.execute(&next_id, |bytes| {
        assert_eq!(bytes, "\x1b");
        Ok(())
    }));
    assert_eq!(rx.try_recv(), Ok(Outcome::Sent));
}

#[test]
fn cancelled_approval_cannot_rebind_to_a_different_terminal_or_instance() {
    for changed in [
        Execution {
            session_id: "tab-2".into(),
            ..approval_request()
        },
        Execution {
            ssh_session_id: "ssh-2".into(),
            ..approval_request()
        },
        Execution {
            approval_id: Some("approval-B".into()),
            ..approval_request()
        },
        Execution {
            approval_id: None,
            ..approval_request()
        },
    ] {
        let waits = Waits::new();
        let (id, _rx) = waits
            .enqueue("approval:tab-1:A".into(), approval_request())
            .unwrap();
        waits.timeout(&id);
        assert!(matches!(
            waits.enqueue("approval:tab-1:A".into(), changed),
            Err(RegisterError::Conflict)
        ));
    }
}

#[test]
fn finished_or_unknown_approval_cannot_change_decision_or_device() {
    for unknown in [false, true] {
        let waits = Waits::new();
        let (id, _rx) = waits
            .enqueue("approval:tab-1:A".into(), approval_request())
            .unwrap();
        assert!(waits.execute(&id, |_| if unknown {
            Err("partial write".into())
        } else {
            Ok(())
        }));
        let changed = Execution {
            data: "\x1b".into(),
            token_hash: "device-2".into(),
            ..approval_request()
        };
        assert!(matches!(
            waits.enqueue("approval:tab-1:A".into(), changed),
            Err(RegisterError::Conflict)
        ));
    }
}

#[test]
fn cancelled_input_still_binds_its_content_and_device() {
    for changed in [
        Execution {
            data: "different\r".into(),
            ..request()
        },
        Execution {
            token_hash: "device-2".into(),
            ..request()
        },
    ] {
        let waits = Waits::new();
        let (id, _rx) = waits
            .enqueue("input:device-1:operation-1".into(), request())
            .unwrap();
        waits.timeout(&id);
        assert!(matches!(
            waits.enqueue("input:device-1:operation-1".into(), changed),
            Err(RegisterError::Conflict)
        ));
    }
}

#[test]
fn duplicate_events_and_http_retries_write_exactly_once() {
    let waits = Waits::new();
    let writes = AtomicUsize::new(0);
    let (id, mut rx) = waits.enqueue("key".into(), request()).unwrap();
    assert!(waits.execute(&id, |_| {
        writes.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }));
    assert!(!waits.execute(&id, |_| panic!("duplicate event wrote")));
    assert_eq!(rx.try_recv(), Ok(Outcome::Sent));
    assert!(matches!(
        waits.enqueue("key".into(), request()),
        Err(RegisterError::Replay(Outcome::Sent))
    ));
    assert_eq!(writes.load(Ordering::SeqCst), 1);
}

#[test]
fn idempotency_key_cannot_be_reused_with_different_bytes() {
    let waits = Waits::new();
    let (_id, _rx) = waits.enqueue("key".into(), request()).unwrap();
    let mut other = request();
    other.data = "different\r".into();
    assert!(matches!(
        waits.enqueue("key".into(), other),
        Err(RegisterError::Conflict)
    ));
}

#[test]
fn timeout_after_claim_reports_unknown_and_blocks_retry_until_completion() {
    let waits = Waits::new();
    let (id, _rx) = waits.enqueue("key".into(), request()).unwrap();
    assert!(waits.execute(&id, |_| {
        assert!(matches!(waits.timeout(&id), Outcome::Unknown(_)));
        assert!(matches!(
            waits.enqueue("other-key".into(), request()),
            Err(RegisterError::Busy)
        ));
        Ok(())
    }));
    assert_eq!(waits.timeout(&id), Outcome::Sent);
}

#[test]
fn partial_write_error_is_unknown_not_refused_or_retryable() {
    let waits = Waits::new();
    let (id, _rx) = waits.enqueue("key".into(), request()).unwrap();
    assert!(waits.execute(&id, |_| Err("partial write".into())));
    assert!(matches!(waits.timeout(&id), Outcome::Unknown(_)));
    assert!(matches!(
        waits.enqueue("other".into(), request()),
        Err(RegisterError::Busy)
    ));
}

#[test]
fn stop_cancels_pending_but_does_not_claim_to_cancel_executing() {
    let waits = Waits::new();
    let (id, _rx) = waits.enqueue("key".into(), request()).unwrap();
    waits.cancel_pending();
    assert!(!waits.execute(&id, |_| panic!("stop did not cancel")));
    assert!(
        matches!(
            waits.enqueue("key".into(), request()),
            Err(RegisterError::Replay(Outcome::Refused(_)))
        ),
        "停止入口造成的取消不能当成可重试的超时"
    );
}

/// 连按两个键不该得到 `busy`：等前一个回执要一次隧道往返，选菜单会变成一顿一顿的。
#[test]
fn keys_of_the_same_session_can_queue_up() {
    let waits = Waits::new();
    let (first, _rx1) = waits.enqueue("k1".into(), key_request("up")).unwrap();
    let (second, _rx2) = waits.enqueue("k2".into(), key_request("up")).unwrap();
    assert_ne!(first, second, "两个键各自登记，不是回放同一个");
    assert_eq!(waits.pending(), 2);
}

/// 但正文仍要串行：键排队不该顺手把「正文只能有一条」放开。
#[test]
fn keys_do_not_break_the_serial_rule_between_sentences() {
    let waits = Waits::new();
    let (sentence, _rx) = waits.enqueue("s1".into(), request()).unwrap();
    assert!(
        matches!(
            waits.enqueue("s2".into(), request()),
            Err(RegisterError::Busy)
        ),
        "第二句话必须等第一句落地"
    );
    // 键可以插进来——它写的是当前画面，不该等一句话的隧道往返。
    let (key, _rx2) = waits.enqueue("k1".into(), key_request("esc")).unwrap();
    assert!(waits.execute(&key, |_| Ok(())), "键在正文未完成时也能写");
    assert_eq!(waits.pending(), 1, "只剩那句正文还没落地");
    assert!(waits.execute(&sentence, |_| Ok(())), "正文随后照常执行");
    assert_eq!(waits.pending(), 0);
}

/// 键把表占满时，只能淘汰**自己**最早的已完结回执腾位置；正文与审批的登记一条都不能少。
///
/// 这条守的是「连按方向键两分钟之后，正文还能不能发」。键限流 120/min、回执留 600s，
/// 不淘汰的话两分钟就把 256 条占满，正文得到 `Full` —— 而它根本没有「上一条」在等。
#[test]
fn a_full_table_evicts_only_finished_keys_and_never_a_sentence() {
    let waits = Waits::new();
    // 先放一条正文并让它落地（Finished），它绝不能被键挤掉。
    let (sentence, _rx) = waits.enqueue("s1".into(), request()).unwrap();
    assert!(waits.execute(&sentence, |_| Ok(())));
    // 再把表用已完结的键填到满。
    let mut count = 0;
    while waits.lock().waits.len() < MAX_ENTRIES {
        let (id, _rx) = waits
            .enqueue(format!("k{count}"), key_request("up"))
            .expect("未满时键必须能登记");
        assert!(waits.execute(&id, |_| Ok(())));
        count += 1;
    }
    // 满了再来一个键：淘汰最早的已完结键，不能拒。
    let (extra, _rx) = waits
        .enqueue("k-extra".into(), key_request("up"))
        .expect("键满了应当淘汰自己的旧回执，而不是被 Full 拒");
    assert_eq!(
        waits.lock().waits.len(),
        MAX_ENTRIES,
        "淘汰是换位，表不会越界"
    );
    // 正文那条还在：被淘汰的只能是键。
    assert!(
        matches!(
            waits.enqueue("s1".into(), request()),
            Err(RegisterError::Replay(Outcome::Sent))
        ),
        "正文回执必须还在，键不能把它挤掉"
    );
    // 最早的键回执确实被回收了：它的操作号重发会重新登记，而不是回放。
    assert!(waits.enqueue("k0".into(), key_request("up")).is_ok());
    assert_ne!(extra, "k0", "新登记不能复用被淘汰的键名");
}

/// 悬着没回话的键**不能**被淘汰：它们对应着「桌面端可能正在写」的操作，丢了就没人回话。
#[test]
fn a_full_table_refuses_when_nothing_finished_can_be_evicted() {
    let waits = Waits::new();
    while waits.lock().waits.len() < MAX_ENTRIES {
        let next = waits.lock().waits.len();
        waits
            .enqueue(format!("k{next}"), key_request("up"))
            .expect("未满时键必须能登记");
    }
    assert!(
        matches!(
            waits.enqueue("k-more".into(), key_request("up")),
            Err(RegisterError::Full)
        ),
        "全是未决登记时不能淘汰，只能拒"
    );
    assert!(
        matches!(
            waits.enqueue("s1".into(), request()),
            Err(RegisterError::Full)
        ),
        "正文撞上满表同样是 Full，不是 Busy"
    );
    assert_eq!(waits.pending(), MAX_ENTRIES, "拒掉的登记不留痕迹");
}

#[test]
fn frequent_insert_receipts_never_evict_unknown_execution() {
    let waits = Waits::new();
    let item = Execution {
        data: "x".into(),
        serial: false,
        ..request()
    };
    let (unknown, _rx) = waits
        .enqueue("unknown-insert".into(), item.clone())
        .unwrap();
    waits.lock().waits.get_mut(&unknown).unwrap().phase =
        Phase::Finished(Outcome::Unknown("write interrupted".into()));
    for i in 0..(MAX_ENTRIES + 64) {
        let (id, _rx) = waits.enqueue(format!("insert-{i}"), item.clone()).unwrap();
        assert!(waits.execute(&id, |_| Ok(())));
    }
    assert!(matches!(
        waits.enqueue("unknown-insert".into(), item),
        Err(RegisterError::Replay(Outcome::Unknown(_)))
    ));
}
