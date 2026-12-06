use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

fn request() -> Execution {
    Execution {
        session_id: "tab-1".into(),
        ssh_session_id: "ssh-1".into(),
        token_hash: "hash-only".into(),
        data: "echo harmless\r".into(),
        approval_id: None,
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
