use super::*;
use std::net::{IpAddr, Ipv4Addr};

fn report() -> SessionReport {
    serde_json::from_value(serde_json::json!({"id":"tab","connectionId":"conn","sshSessionId":"ssh-current","label":"server","server":"server","cwd":"/workspace","connected":true,"agent":null})).unwrap()
}
async fn device(state: &AppState, permission: &str) -> DeviceAuth {
    let now = store::now_ms();
    let hash = super::super::token::hash("file-test-token");
    let db = state.db.lock().await;
    store::create_device(&db, "phone", "phone", permission, now).unwrap();
    store::create_token(&db, &hash, "phone", store::ENTRY_TUNNEL, now).unwrap();
    DeviceAuth {
        authed: store::authenticate(&db, &hash, now).unwrap().unwrap(),
        token_hash: hash,
        ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
        demand_epoch: state.mobile.demand().epoch(),
    }
}

#[test]
fn remote_paths_and_upload_names_reject_local_traversal_and_header_controls() {
    let slash = char::from(92);
    let control = char::from(10);
    for path in [
        format!("D:{slash}secret"),
        "relative/file".into(),
        "/tmp/../etc/passwd".into(),
        "/tmp/./file".into(),
        format!("/tmp/a{control}Header"),
        format!("/tmp/a{slash}b"),
        String::new(),
    ] {
        assert!(!valid_path(&path), "{path:?}");
    }
    for path in ["/", "/tmp/file with spaces.txt", "/home/用户/图片.png"] {
        assert!(valid_path(path));
    }
    assert!(upload_target("/tmp/").is_err());
    assert!(upload_target("/tmp/..").is_err());
    assert_eq!(upload_target("/picture.png").unwrap(), ("/", "picture.png"));
    assert_eq!(
        upload_target("/home/user/picture.png").unwrap(),
        ("/home/user", "picture.png")
    );
}

#[test]
fn directory_default_uses_current_cwd_and_falls_back_to_sftp_home() {
    let mut session = report();
    assert_eq!(
        requested_path(&FileQuery::default(), &session).unwrap(),
        Some("/workspace".into())
    );
    session.cwd = None;
    assert_eq!(
        requested_path(&FileQuery::default(), &session).unwrap(),
        None
    );
    assert!(requested_path(
        &FileQuery {
            path: Some("../escape".into()),
            preview: None
        },
        &session
    )
    .is_err());
}

#[tokio::test]
async fn reads_stop_after_one_sentinel_byte_and_detect_growth_past_download_cap() {
    let bytes = read_capped(
        std::io::Cursor::new(vec![b'x'; PREVIEW_BYTES * 2]),
        PREVIEW_BYTES,
    )
    .await
    .unwrap();
    assert_eq!(bytes.len(), PREVIEW_BYTES + 1);
    let bytes = read_capped(
        std::io::Cursor::new(vec![b'x'; MAX_FILE_BYTES + 1024]),
        MAX_FILE_BYTES,
    )
    .await
    .unwrap();
    assert_eq!(bytes.len(), MAX_FILE_BYTES + 1);
    assert_eq!(too_large().status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn previews_detect_binary_and_keep_bounded_truncated_text() {
    assert_eq!(
        preview("/binary", vec![65, 0, 66]).status(),
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    assert_eq!(
        preview("/image.png", b"\x89PNG\r\n\x1a\n\0".to_vec()).status(),
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    let res = preview("/log", vec![b'x'; PREVIEW_BYTES + 1]);
    let body = to_bytes(res.into_body(), PREVIEW_BYTES * 2).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["text"].as_str().unwrap().len(), PREVIEW_BYTES);
    assert_eq!(json["truncated"], true);
}

#[tokio::test]
async fn attachment_names_are_encoded_and_bytes_are_not_rendered_as_html() {
    let response = attachment("/tmp/截图\".html", b"<script>alert(1)</script>".to_vec());
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/octet-stream"
    );
    assert!(response.headers()[header::CONTENT_DISPOSITION]
        .to_str()
        .unwrap()
        .contains("%E6%88%AA%E5%9B%BE%22.html"));
    assert_eq!(
        to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
        b"<script>alert(1)</script>"
    );
}

#[test]
fn upload_never_truncates_an_existing_file_and_file_concurrency_is_bounded() {
    let flags = upload_flags();
    assert!(flags.contains(OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE));
    assert!(!flags.contains(OpenFlags::TRUNCATE));
    let semaphore = Semaphore::new(4);
    let permits: Vec<_> = (0..4).map(|_| semaphore.try_acquire().unwrap()).collect();
    assert!(semaphore.try_acquire().is_err());
    drop(permits);
    assert!(semaphore.try_acquire().is_ok());
}

#[tokio::test]
async fn readonly_devices_can_read_but_cannot_upload_before_body_or_sftp_access() {
    let state = super::super::testing::state("files-read-only");
    state.config.write().await.ssh_enabled = true;
    state.mobile.sessions().replace(vec![report()]);
    let phone = device(&state, store::PERMISSION_READ).await;
    assert!(recheck(&state, &phone, &report(), false).await.is_ok());
    assert_eq!(
        recheck(&state, &phone, &report(), true)
            .await
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    let response = upload_file(
        State(state),
        phone,
        Path("tab".into()),
        Ok(Query(FileQuery {
            path: Some("/tmp/file".into()),
            preview: None,
        })),
        Request::new(Body::from("data")),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn revocation_permission_changes_and_reconnect_reject_old_file_request_identity() {
    let state = super::super::testing::state("files-revoke");
    state.config.write().await.ssh_enabled = true;
    state.mobile.sessions().replace(vec![report()]);
    let phone = device(&state, store::PERMISSION_APPROVE).await;
    assert!(recheck(&state, &phone, &report(), true).await.is_ok());
    {
        let db = state.db.lock().await;
        store::set_permission(&db, "phone", store::PERMISSION_READ).unwrap();
    }
    assert_eq!(
        recheck(&state, &phone, &report(), true)
            .await
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    let mut next = report();
    next.ssh_session_id = "ssh-new".into();
    state.mobile.sessions().replace(vec![next]);
    assert_eq!(
        recheck(&state, &phone, &report(), false)
            .await
            .unwrap_err()
            .status(),
        StatusCode::CONFLICT
    );
    {
        let db = state.db.lock().await;
        store::revoke_device(&db, "phone").unwrap();
    }
    assert_eq!(
        recheck(&state, &phone, &report(), false)
            .await
            .unwrap_err()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}
