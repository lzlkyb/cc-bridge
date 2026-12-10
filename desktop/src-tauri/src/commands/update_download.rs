//! 更新准备的适配层：受信清单 -> 通用下载调度 -> 官方验签。
use super::{
    update::{classify_update_error, meets_minimum, update_notice, wait_until_obsolete},
    update_cache::{cached_package, package_id, PackageDownloadError},
    update_policy::parse_version,
    update_race,
    update_race_policy::Policy,
    update_sources::{check_sources, download_sources, CheckError},
    update_transfer::Source,
};
use std::path::Path;
use tauri::Emitter;
use tauri_plugin_updater::Update;

fn source(update: &Update) -> Result<Source, PackageDownloadError> {
    use reqwest::header::{HeaderValue, ACCEPT, ACCEPT_ENCODING};
    let mut headers = update.headers.clone();
    headers
        .entry(ACCEPT)
        .or_insert(HeaderValue::from_static("application/octet-stream"));
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    // Range 与实际 buffer 必须同源，不信任自定义遗留的 Range 头。
    headers.remove(reqwest::header::RANGE);
    let mut client = reqwest::Client::builder()
        .user_agent(concat!("CC-Bridge/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(8))
        .read_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(180));
    if update.no_proxy {
        client = client.no_proxy();
    } else if let Some(proxy) = &update.proxy {
        client = client.proxy(reqwest::Proxy::all(proxy.as_str())?);
    }
    Ok(Source {
        request: client
            .build()?
            .get(update.download_url.clone())
            .headers(headers),
        id: package_id(&update.version, &update.signature),
    })
}

pub(super) async fn prepare_download(
    app: &tauri::AppHandle,
    path: &Path,
    preferred: Option<&str>,
    live_minimum: &mut tokio::sync::watch::Receiver<Option<String>>,
) -> Result<Option<(Update, Vec<u8>, bool)>, CheckError> {
    let (mut candidates, custom) = check_sources(app).await?;
    let minimum = preferred
        .and_then(parse_version)
        .max(live_minimum.borrow().as_deref().and_then(parse_version));
    candidates.retain(|update| meets_minimum(&update.version, minimum));
    let Some(newest) = candidates.first().map(|item| item.version.clone()) else {
        return Err((
            "更新源暂未提供所需版本，请重新检查或手动下载".into(),
            "stale",
        ));
    };
    candidates.retain(|update| update.version == newest);
    let updates = download_sources(candidates, custom);
    for update in &updates {
        let candidate = update.clone();
        let cache_path = path.to_owned();
        let local = tokio::task::spawn_blocking(move || {
            cached_package(
                &cache_path,
                &candidate.version,
                &candidate.signature,
                |bytes| candidate.verify(bytes).is_ok(),
            )
        })
        .await
        .ok()
        .flatten();
        if let Some(bytes) = local {
            return Ok(Some((update.clone(), bytes, true)));
        }
    }
    let sources = updates
        .iter()
        .map(source)
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_error)?;
    let partial = path.with_extension("part");
    let _ = app.emit("update:downloading", ());
    let mut active = None;
    let mut last_report = std::time::Instant::now();
    let preparation = update_race::download(
        &sources,
        &partial,
        Policy::default(),
        |index, downloaded, total, speed| {
            if active != Some(index) {
                let _ = app.emit("update:available", update_notice(&updates[index]));
                // 验证失败候选后须回到下载态，保持前端可取消。
                let _ = app.emit("update:downloading", ());
                active = Some(index);
            }
            if last_report.elapsed().as_millis() >= 250 || total == Some(downloaded as u64) {
                let _ = app.emit(
                    "update:progress",
                    serde_json::json!({"downloaded":downloaded,"total":total,"bytesPerSec":speed}),
                );
                last_report = std::time::Instant::now();
            }
        },
        |index, bytes| {
            let update = updates[index].clone();
            async move {
                // 隐蔽候选验证不发 verifying，避免盖住仍在下载的主连接状态。
                tokio::task::spawn_blocking(move || {
                    update
                        .verify(&bytes)
                        .map_err(PackageDownloadError::Updater)?;
                    Ok(bytes)
                })
                .await
                .map_err(std::io::Error::other)?
            }
        },
    );
    let result = tokio::select! {
        biased;
        _ = wait_until_obsolete(live_minimum, &newest) => return Ok(None),
        result = preparation => result,
    }
    .map_err(map_error)?;
    let _ = app.emit("update:verifying", ());
    let _ = tokio::fs::remove_file(partial).await;
    Ok(Some((updates[result.0].clone(), result.1, false)))
}

fn map_error(error: PackageDownloadError) -> CheckError {
    let code = match &error {
        PackageDownloadError::TooLarge => "package_size",
        PackageDownloadError::Updater(error) => classify_update_error(error),
        PackageDownloadError::InvalidRange => "network",
    };
    (format!("下载或校验更新失败: {error}"), code)
}
