//! 最多一个主下载 + 一个有预算的候选；所有网络 future 隶属本调用，drop 即取消。
use super::{
    update_cache::PackageDownloadError,
    update_race_policy::{is_silent, worth_switching, Meter, Policy},
    update_transfer::{open_partial, Source, Transfer},
};
use futures_util::future::BoxFuture;
use std::{
    future::Future,
    path::Path,
    time::{Duration, Instant},
};

enum Trial<'a> {
    Opening(BoxFuture<'a, Result<Transfer, PackageDownloadError>>),
    Streaming(Box<Transfer>),
}
enum TrialEvent {
    Open(Result<Box<Transfer>, PackageDownloadError>),
    Chunk(Result<Option<axum::body::Bytes>, PackageDownloadError>),
}
async fn trial_event(trial: &mut Option<Trial<'_>>) -> TrialEvent {
    match trial {
        Some(Trial::Opening(future)) => TrialEvent::Open(future.await.map(Box::new)),
        Some(Trial::Streaming(transfer)) => TrialEvent::Chunk(transfer.next().await),
        None => std::future::pending().await,
    }
}
fn trial_readable(trial: &Option<Trial<'_>>, policy: Policy, used: u64) -> bool {
    match trial {
        Some(Trial::Opening(_)) => true,
        Some(Trial::Streaming(transfer)) => {
            transfer.held.is_none()
                && transfer.received < policy.probe_bytes
                && used < policy.total_bytes
        }
        None => false,
    }
}
fn rate(transfer: &Transfer) -> f64 {
    transfer
        .first_byte
        .map(|start| {
            transfer.received as f64
                / transfer
                    .sample_end
                    .unwrap_or_else(Instant::now)
                    .saturating_duration_since(start)
                    .as_secs_f64()
                    .max(0.001)
        })
        .unwrap_or(0.0)
}
fn retryable(error: &PackageDownloadError) -> bool {
    matches!(error, PackageDownloadError::Updater(tauri_plugin_updater::Error::Reqwest(e)) if e.is_connect() || e.is_timeout() || e.is_body())
}

pub(super) async fn download<V, F>(
    sources: &[Source],
    path: &Path,
    policy: Policy,
    mut progress: impl FnMut(usize, usize, Option<u64>, f64),
    verify: V,
) -> Result<(usize, Vec<u8>), PackageDownloadError>
where
    V: Fn(usize, Vec<u8>) -> F,
    F: Future<Output = Result<Vec<u8>, PackageDownloadError>>,
{
    let mut attempts = vec![0u8; sources.len()];
    let mut challenged = vec![false; sources.len()];
    let mut failed = vec![false; sources.len()];
    let mut index = 0;
    let mut budget_time = Duration::ZERO;
    let mut budget_bytes = 0u64;
    let mut last_error = PackageDownloadError::InvalidRange;
    while index < sources.len() {
        attempts[index] += 1;
        let source = &sources[index];
        let (file, prefix) = match open_partial(path, &source.id).await {
            Ok((file, prefix)) => (Some(file), prefix),
            Err(error) => {
                log::warn!("[Update] 本地续传缓存不可用，使用内存下载: {error}");
                (None, Vec::new())
            }
        };
        let opened = Transfer::open(source, prefix, file).await;
        if let Ok(mut primary) = opened {
            let mut trial: Option<Trial<'_>> = None;
            let mut trial_index = 0;
            let mut trial_start = Instant::now();
            let mut meter = Meter::default();
            let mut primary_rate = 0.0;
            // 主连接建立时刻：用来判断「连上了但一个字节都不来」，见下方 silent。
            let mut opened_at = Instant::now();
            let mut tick = tokio::time::interval(Duration::from_millis(250));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            progress(index, primary.bytes.len(), primary.total, 0.0);
            loop {
                tokio::select! {
                    // 公平轮询；不能让持续 ready 的网络流饿死预算定时器。
                    result = primary.next() => {
                        match result {
                            Ok(Some(chunk)) => {
                                if let Err(error) = primary.record(&chunk).await { last_error = error; break; }
                            }
                            Ok(None) => {
                                let result = primary.finish();
                                if let Err(error) = result { last_error = error; break; }
                                let bytes = std::mem::take(&mut primary.bytes);
                                match verify(index, bytes).await {
                                    Ok(bytes) => return Ok((index, bytes)),
                                    Err(error) => {
                                        last_error = error;
                                        // 错误签名的 prefix 不能污染后续源。
                                        drop(primary);
                                        let _ = tokio::fs::remove_file(path).await;
                                        break;
                                    }
                                }
                            }
                            Err(error) => { last_error = error; break; }
                        }
                    }
                    event = trial_event(&mut trial), if trial_readable(&trial, policy, budget_bytes) => {
                        let mut discard = false;
                        let mut completed = false;
                        match event {
                            TrialEvent::Open(Ok(transfer)) => trial = Some(Trial::Streaming(transfer)),
                            TrialEvent::Open(Err(_)) => discard = true,
                            TrialEvent::Chunk(Ok(Some(chunk))) => {
                                if let Some(Trial::Streaming(transfer)) = trial.as_mut() {
                                    let remaining = policy.probe_bytes.saturating_sub(transfer.received)
                                        .min(policy.total_bytes.saturating_sub(budget_bytes));
                                    // 达采样上限后暂停读取而不是丢掉快源。chunk 尾部暂存，
                                    // 只有接管后才消费，避免截断或重新建连接；HTTP 自身预读至多额外一个 chunk。
                                    let take = chunk.len().min(remaining as usize);
                                    budget_bytes += take as u64;
                                    if transfer.record(&chunk[..take]).await.is_err() { discard = true; }
                                    if take < chunk.len() { transfer.held = Some(chunk.slice(take..)); }
                                    if transfer.received >= policy.probe_bytes || budget_bytes >= policy.total_bytes {
                                        transfer.sample_end = Some(Instant::now()); // 本地限额暂停不应被误算成网络变慢。
                                    }
                                }
                            }
                            TrialEvent::Chunk(Ok(None)) => completed = true,
                            TrialEvent::Chunk(Err(_)) => discard = true,
                        }
                        if completed {
                            if let Some(Trial::Streaming(mut transfer)) = trial.take() {
                                if transfer.finish().is_ok() {
                                    let bytes = std::mem::take(&mut transfer.bytes);
                                    // 不能让一个快速但损坏的候选杀掉仍健康的主下载。
                                    if let Ok(bytes) = verify(trial_index, bytes).await {
                                        return Ok((trial_index, bytes));
                                    }
                                }
                            }
                            discard = true;
                        }
                        if discard {
                            budget_time += trial_start.elapsed();
                            trial = None;
                        }
                    }
                    _ = tick.tick() => {
                        let now = Instant::now();
                        if primary.first_byte.is_some() {
                            if let Some(speed) = meter.observe(now, primary.received, policy.window) { primary_rate = speed; }
                        }
                        // 「连上了但一个字节都不来」：read_timeout 是硬故障兜底，要白等十几秒；
                        // 这里提前把状态判成慢，走同一条软切通道去试别的源。
                        // 首字节一到就作废，避免把正常但慢的连接误判成卡死。
                        let silent = is_silent(primary.first_byte, opened_at, now, policy.silent_grace);
                        progress(index, primary.bytes.len(), primary.total, rate(&primary));
                        if let Some(Trial::Streaming(candidate)) = trial.as_ref() {
                            let sampled = candidate.first_byte.is_some_and(|start| start.elapsed() >= policy.sample);
                            // 主源零字节时不比剩余耗时（它的速率是 0，`worth_switching` 直接拒绝）：
                            // 候选只要真的在吐字节就值得换。两边都没数据时保持原状，不白折腾。
                            let switch = if silent {
                                candidate.first_byte.is_some() && rate(candidate) > 0.0
                            } else {
                                worth_switching(
                                    (primary.bytes.len(), primary.total, primary_rate),
                                    (candidate.bytes.len(), candidate.total, rate(candidate).min(candidate.received as f64 / policy.sample.as_secs_f64().max(0.001))), policy.min_saving,
                                )
                            };
                            if sampled && switch
                                && trial_start.elapsed() < policy.probe_time
                                && budget_time + trial_start.elapsed() < policy.total_time
                            {
                                let Some(Trial::Streaming(mut winner)) = trial.take() else { unreachable!() };
                                budget_time += trial_start.elapsed();
                                if silent {
                                    log::warn!("[Update] 源 {} 连上了但没有数据，换用候选 {}", index + 1, trial_index + 1);
                                } else {
                                    log::warn!("[Update] 候选 {} 的剩余耗时明显更低，接管源 {}", trial_index + 1, index + 1);
                                }
                                drop(primary); // 先关闭旧响应及文件句柄，再接续写缓存。
                                winner.persist(path, &sources[trial_index].id).await;
                                winner.first_byte = None;
                                winner.sample_end = None;
                                winner.received = 0; // 接管后重新观测，不能把采样暂停带入主源速度。
                                primary = *winner;
                                index = trial_index;
                                attempts[index] = 1; // 不再挑战回旧主源。
                                meter = Meter::default();
                                primary_rate = 0.0;
                                opened_at = Instant::now(); // 新主源重新给一段首字节宽限期。
                                progress(index, primary.bytes.len(), primary.total, 0.0);
                            }
                        }
                        if trial.is_some() && (trial_start.elapsed() >= policy.probe_time
                            || budget_time + trial_start.elapsed() >= policy.total_time
                            || matches!(trial, Some(Trial::Streaming(ref transfer)) if transfer.first_byte.is_some_and(|start| start.elapsed() >= policy.sample)
                                && (transfer.received >= policy.probe_bytes || budget_bytes >= policy.total_bytes))) {
                            budget_time += trial_start.elapsed();
                            trial = None;
                        }
                        if trial.is_none() && primary_rate < policy.slow_rate
                            && budget_time < policy.total_time && budget_bytes < policy.total_bytes
                            && primary.total.is_none_or(|total| (primary.bytes.len() as u64) < total)
                            && (primary_rate > 0.0 || silent)
                        {
                            if let Some(next) = sources.iter().enumerate().position(|(i, item)|
                                attempts[i] == 0 && !challenged[i] && item.id == sources[index].id) {
                                challenged[next] = true;
                                trial_index = next;
                                trial_start = Instant::now();
                                let source = &sources[next];
                                let prefix = primary.bytes.clone();
                                trial = Some(Trial::Opening(Box::pin(Transfer::open(source, prefix, None))));
                            }
                        }
                    }
                }
            }
            // 这里离开作用域会同时 drop 主连接与候选；不留脱离取消控制的后台下载。
        } else if let Err(error) = opened {
            last_error = error;
        }
        log::warn!(
            "[Update] 源 {} 下载或验证失败，尝试其余源: {last_error}",
            index + 1
        );
        failed[index] = true;
        if let Some(next) = attempts.iter().position(|&count| count == 0) {
            index = next; // 硬故障不受软切预算/是否切过源影响。
        } else if let Some(next) = failed.iter().position(|&bad| !bad) {
            index = next; // 软接管后候选若失败，允许回退先前健康的主源（不是软切回）。
        } else if attempts[index] < 2 && retryable(&last_error) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        } else {
            break;
        }
    }
    Err(last_error)
}

#[cfg(test)]
#[path = "update_race_tests.rs"]
mod tests;
