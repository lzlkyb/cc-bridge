use super::super::update_cache::package_id;
use super::*;
use axum::{
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
};

#[tokio::test]
async fn resumes_matching_bytes_and_restarts_when_mirror_ignores_range() {
    let router = axum::Router::new()
        .route(
            "/range",
            axum::routing::get(|headers: HeaderMap| async move {
                assert_eq!(headers[header::RANGE], "bytes=4-");
                (
                    StatusCode::PARTIAL_CONTENT,
                    [(header::CONTENT_RANGE, "bytes 4-7/8")],
                    "5678",
                )
                    .into_response()
            }),
        )
        .route("/full", axum::routing::get(|| async { "12345678" }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("partial");
    let id = package_id("3.4.1", "same-signature");
    for route in ["range", "full"] {
        let (mut file, _) = open_partial(&path, &id).await.unwrap();
        reset_partial(&mut file, &id).await.unwrap();
        file.write_all(b"1234").await.unwrap();
        file.flush().await.unwrap();
        drop(file);
        let (file, prefix) = open_partial(&path, &id).await.unwrap();
        assert_eq!(prefix, b"1234");
        let source = Source {
            request: reqwest::Client::new().get(format!("http://{addr}/{route}")),
            id,
        };
        let mut transfer = Transfer::open(&source, prefix, Some(file)).await.unwrap();
        assert_eq!(transfer.bytes.len(), if route == "range" { 4 } else { 0 });
        while let Some(chunk) = transfer.next().await.unwrap() {
            transfer.record(&chunk).await.unwrap();
        }
        transfer.finish().unwrap();
        assert_eq!(transfer.bytes, b"12345678");
    }
    assert!(open_partial(&path, &package_id("3.4.2", "other"))
        .await
        .unwrap()
        .1
        .is_empty());
    server.abort();
}

#[tokio::test]
async fn rejects_oversized_and_incomplete_bodies() {
    use axum::body::{Body, Bytes};
    let router = axum::Router::new()
        .route(
            "/",
            axum::routing::get(|| async {
                Body::from_stream(futures_util::stream::iter([Ok::<_, std::io::Error>(
                    Bytes::from_static(b"1234"),
                )]))
            }),
        )
        .route(
            "/bad",
            axum::routing::get(|| async {
                (
                    StatusCode::PARTIAL_CONTENT,
                    [(header::CONTENT_RANGE, "bytes 3-7/8")],
                    "45678",
                )
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await });
    let source = Source {
        request: reqwest::Client::new().get(format!("http://{addr}/")),
        id: [0; 32],
    };
    let mut transfer = Transfer::open(&source, Vec::new(), None).await.unwrap();
    assert!(transfer.total.is_none());
    assert!(matches!(
        transfer
            .record(&vec![0; MAX_PACKAGE_BYTES as usize + 1])
            .await,
        Err(PackageDownloadError::TooLarge)
    ));
    let source = Source {
        request: reqwest::Client::new().get(format!("http://{addr}/bad")),
        id: [0; 32],
    };
    assert!(matches!(
        Transfer::open(&source, b"1234".to_vec(), None).await,
        Err(PackageDownloadError::InvalidRange)
    ));
    server.abort();
}

#[test]
fn range_header_requires_exact_remaining_suffix() {
    assert_eq!(resumed_size("bytes 4-7/8", 4), Some(8));
    for value in [
        "bytes 0-7/8",
        "bytes 4-6/8",
        "bytes 4-7/*",
        "bytes 8-7/8",
        "bytes 4-18446744073709551615/8",
    ] {
        assert_eq!(resumed_size(value, 4), None);
    }
}
