use std::time::Duration;

use futures_util::future::join_all;
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use url::Url;

pub(super) const GITEE_REPOSITORY: &str = "lzul/cc-bridge";
pub(super) const GITHUB_REPOSITORY: &str = "lzlkyb/cc-bridge";

pub(super) fn updater(app: &tauri::AppHandle, endpoint: Option<Url>) -> Result<Updater, String> {
    let mut builder = app.updater_builder().timeout(Duration::from_secs(6));
    if let Some(endpoint) = endpoint {
        builder = builder
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?;
    }
    builder.build().map_err(|e| e.to_string())
}

/// 同一个清单只查一次。Rust 里硬编码的 Gitee mirror 与 `tauri.conf.json` 里配的
/// 是同一条 URL（2026-12-08 起配置也带上它，让 updater 插件自己走国内源）；
/// 不去重就会并发查两遍，重复结果还会一路带到 `download_sources`。
/// 保序：先出现的赢，Gitee 仍排第一。
fn dedup_endpoints<'a>(urls: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = std::collections::HashSet::new();
    urls.into_iter().filter(|url| seen.insert(*url)).collect()
}

fn manifest_endpoints(app: &tauri::AppHandle) -> Result<(Vec<Url>, bool), String> {
    let custom = std::env::var("CCBRIDGE_UPDATE_ENDPOINT").unwrap_or_default();
    let urls: Vec<_> = dedup_endpoints(
        custom
            .split(',')
            .map(str::trim)
            .filter(|url| !url.is_empty()),
    );
    if !urls.is_empty() {
        return urls
            .into_iter()
            .map(Url::parse)
            .collect::<Result<_, _>>()
            .map(|urls| (urls, true))
            .map_err(|error| format!("更新源配置无效: {error}"));
    }
    let mirror =
        format!("https://gitee.com/{GITEE_REPOSITORY}/raw/releases/latest/updater-gitee.json");
    let config = &app.config().plugins.0;
    let urls = config
        .get("updater")
        .and_then(|config| config["endpoints"].as_array());
    dedup_endpoints(
        std::iter::once(mirror.as_str())
            .chain(urls.into_iter().flatten().filter_map(|item| item.as_str())),
    )
    .into_iter()
    .map(Url::parse)
    .collect::<Result<_, _>>()
    .map(|urls| (urls, false))
    .map_err(|error| format!("更新源配置无效: {error}"))
}

pub(super) type CheckError = (String, &'static str);

/// Treat each mirror independently. A healthy reply with an old version cannot hide a newer one.
pub(super) async fn check_sources(
    app: &tauri::AppHandle,
) -> Result<(Vec<Update>, bool), CheckError> {
    let (endpoints, custom) = manifest_endpoints(app).map_err(|error| (error, "config"))?;
    let results = join_all(endpoints.into_iter().map(|endpoint| async move {
        let updater = updater(app, Some(endpoint)).map_err(|error| (error, "config"))?;
        updater.check().await.map_err(|error| {
            (
                error.to_string(),
                super::update::classify_update_error(&error),
            )
        })
    }))
    .await;
    let updates = rank_updates(results, |update| &update.version)?;
    Ok((updates, custom))
}

fn rank_updates<T>(
    results: Vec<Result<Option<T>, CheckError>>,
    version: impl Fn(&T) -> &str,
) -> Result<Vec<T>, CheckError> {
    let mut last_error = None;
    let mut successful = false;
    let mut updates = Vec::new();
    for result in results {
        match result {
            Ok(update) => {
                successful = true;
                updates.extend(update);
            }
            Err(error) => last_error = Some(error),
        }
    }
    if !successful {
        return Err(last_error.unwrap_or_else(|| ("没有可用更新源".into(), "manifest")));
    }
    if updates.is_empty() {
        if let Some((message, _)) = last_error {
            return Err((
                format!("部分更新源不可用，暂无法确认最新版本。{message}"),
                "incomplete",
            ));
        }
    }
    updates.sort_by_cached_key(|update| {
        std::cmp::Reverse(super::update_policy::parse_version(version(update)))
    });
    Ok(updates)
}

/// 同一个 Release 下三个官方下载地址发布的是同一份签名字节，速度却可能差一个数量级，
/// 而且排序本身会随网络状况反复翻转（2026-12-11 四轮实测：GitHub 直连 287–574 KB/s、
/// gh-proxy 87–260 KB/s 且出现过一整轮零字节、Gitee 679–1304 KB/s 但不理会 Range，
/// 每次都整包重传）。任何写死的测速快慢都会很快过期，所以这里的 rank 只负责给
/// 第一个源定个起点，真正的取舍交给 `update_race`：边下边在后台试其他通道，
/// 剩余耗时明显更低才接管，主源连上了却一个字节都不来也会换掉。
/// 改这里的顺序不需要重测，能启动就行。
fn official_source_rank(url: &Url) -> u8 {
    let raw = url.as_str();
    if raw.starts_with(&format!(
        "https://gh-proxy.com/https://github.com/{GITHUB_REPOSITORY}/releases/download/"
    )) {
        0
    } else if raw.starts_with(&format!(
        "https://gitee.com/{GITEE_REPOSITORY}/releases/download/"
    )) {
        1
    } else if raw.starts_with(&format!(
        "https://github.com/{GITHUB_REPOSITORY}/releases/download/"
    )) {
        2
    } else {
        3
    }
}

/// The official mirrors publish identical signed bytes under the same release and file name.
/// A private endpoint retains full control over its own download URLs.
fn official_package_urls(url: &Url) -> Vec<Url> {
    let raw = url.as_str();
    let github = format!("https://github.com/{GITHUB_REPOSITORY}/releases/download/");
    let proxy = format!("https://gh-proxy.com/{github}");
    let gitee = format!("https://gitee.com/{GITEE_REPOSITORY}/releases/download/");
    let suffix = [gitee.as_str(), proxy.as_str(), github.as_str()]
        .into_iter()
        .find_map(|prefix| raw.strip_prefix(prefix));
    let Some(suffix) = suffix.filter(|value| {
        value.split('/').count() == 2 && url.query().is_none() && url.fragment().is_none()
    }) else {
        return vec![url.clone()];
    };
    std::iter::once(url.clone())
        .chain(
            [gitee, proxy, github]
                .into_iter()
                .filter_map(|base| Url::parse(&(base + suffix)).ok()),
        )
        .fold(Vec::new(), |mut urls, url| {
            if !urls.contains(&url) {
                urls.push(url);
            }
            urls
        })
}

pub(super) fn download_sources(updates: Vec<Update>, custom: bool) -> Vec<Update> {
    let mut sources: Vec<Update> = Vec::new();
    // 先收集清单里写明的 URL，再补派生出来的等价官方地址。
    for (add_alternates, candidate) in [false, true]
        .into_iter()
        .flat_map(|alternates| updates.iter().map(move |update| (alternates, update)))
    {
        if add_alternates && custom {
            break;
        }
        let urls = if add_alternates {
            official_package_urls(&candidate.download_url)
        } else {
            vec![candidate.download_url.clone()]
        };
        for url in urls {
            if sources
                .iter()
                .any(|source| source.download_url == url && source.signature == candidate.signature)
            {
                continue;
            }
            let mut update = candidate.clone();
            update.download_url = url;
            sources.push(update);
        }
    }
    // 私有端点不参与排序：它自己决定下载 URL。官方端点只定一个起点顺序，
    // 这样即便某条清单还写着 Gitee 地址、派生出来的 gh-proxy 也会先被尝试；
    // 实际快慢由 update_race 边下边比，不需要在这里追求「最优次序」。
    if !custom {
        sources.sort_by_key(|source| official_source_rank(&source.download_url));
    }
    sources
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stale_mirror_and_unreachable_sources_cannot_confirm_latest() {
        let result = rank_updates::<&str>(
            vec![Ok(None), Err(("主源连接超时".to_string(), "timeout"))],
            |version| version,
        );
        let (message, code) = result.expect_err("检查不完整时不能判为已是最新");
        assert_eq!(code, "incomplete");
        assert!(message.contains("暂无法确认最新版本"));
    }

    #[test]
    fn all_responsive_sources_can_confirm_latest() {
        assert!(
            rank_updates::<&str>(vec![Ok(None), Ok(None)], |version| version)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn all_failed_sources_keep_the_underlying_error() {
        let error = ("连接超时".to_string(), "timeout");
        assert_eq!(
            rank_updates::<&str>(vec![Err(error.clone())], |version| version),
            Err(error)
        );
    }

    #[test]
    fn stale_or_failed_mirror_does_not_hide_the_newer_release() {
        let sources = vec![
            Ok(None),
            Ok(Some("3.4.9")),
            Err(("proxy connection timed out".to_string(), "timeout")),
            Ok(Some("3.4.10")),
        ];
        assert_eq!(
            rank_updates(sources, |version| version).unwrap(),
            ["3.4.10", "3.4.9"]
        );
    }

    #[test]
    fn a_configured_gitee_endpoint_is_not_checked_twice() {
        let mirror =
            format!("https://gitee.com/{GITEE_REPOSITORY}/raw/releases/latest/updater-gitee.json");
        let proxy = "https://gh-proxy.com/https://github.com/lzlkyb/cc-bridge/releases/latest/download/updater.json";
        // 这正是 2026-12-08 配置补上 Gitee 之后的形态：硬编码一条 + 配置一条。
        let urls = dedup_endpoints([mirror.as_str(), mirror.as_str(), proxy]);
        assert_eq!(urls, [mirror.as_str(), proxy], "同一清单只查一次，且保序");
    }

    #[test]
    fn official_source_rank_puts_proxy_first_then_gitee_then_direct() {
        // 只锁「起点顺序」，不锁「谁真的快」——实测速率会翻转，见 official_source_rank 的注释。
        let direct = Url::parse(&format!(
            "https://github.com/{GITHUB_REPOSITORY}/releases/download/v3.5.2/app.exe"
        ))
        .unwrap();
        let gitee = Url::parse(&format!(
            "https://gitee.com/{GITEE_REPOSITORY}/releases/download/v3.5.2/app.exe"
        ))
        .unwrap();
        let proxy = Url::parse(&format!("https://gh-proxy.com/{direct}")).unwrap();
        let private = Url::parse("https://mirror.example.com/app.exe").unwrap();
        let mut urls = vec![
            private.clone(),
            direct.clone(),
            gitee.clone(),
            proxy.clone(),
        ];
        urls.sort_by_key(official_source_rank);
        assert_eq!(urls, [proxy, gitee, direct, private]);
    }

    #[test]
    fn download_sources_actually_wires_the_speed_order() {
        // Update 带私有字段，单测构造不出来；守卫生产函数体，防止有人删掉
        // 排序调用而上面的 rank 单测照样绿（断言通过 ≠ 断言接上了）。
        let src = include_str!("update_sources.rs");
        let body = src
            .split("pub(super) fn download_sources(")
            .nth(1)
            .expect("download_sources missing")
            .split("\n#[cfg(test)]")
            .next()
            .expect("test module marker missing");
        assert!(
            body.contains("official_source_rank"),
            "download_sources 必须按 rank 排出起点顺序，否则清单里写的源会盖掉派生出来的更可用通道"
        );
    }

    #[test]
    fn official_proxy_has_a_real_direct_download_fallback() {
        let direct = format!(
            "https://github.com/{GITHUB_REPOSITORY}/releases/download/v3.5.0/cc-bridge.app.tar.gz"
        );
        let proxy = format!("https://gh-proxy.com/{direct}");
        let urls = official_package_urls(&Url::parse(&proxy).unwrap());
        assert_eq!(urls.len(), 3);
        assert_eq!(urls.last().unwrap().as_str(), direct);
        let other =
            Url::parse("https://github.com/other/repo/releases/download/v3.5.0/app.exe").unwrap();
        assert_eq!(official_package_urls(&other), vec![other]);
    }
}
