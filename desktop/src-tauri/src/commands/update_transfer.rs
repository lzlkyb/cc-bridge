//! 单连接传输：严格验证 Range、限制包大小；只由主连接写续传缓存。
use std::{path::Path, time::Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use super::update_cache::{PackageDownloadError, ID_BYTES, MAX_PACKAGE_BYTES};

pub(super) struct Source {
    pub request: reqwest::RequestBuilder,
    pub id: [u8; 32],
}

pub(super) struct Transfer {
    response: reqwest::Response,
    pub bytes: Vec<u8>,
    pub total: Option<u64>,
    pub received: u64,
    pub first_byte: Option<Instant>,
    pub sample_end: Option<Instant>,
    file: Option<tokio::fs::File>,
    pub held: Option<axum::body::Bytes>,
}

pub(super) async fn open_partial(
    path: &Path,
    id: &[u8; 32],
) -> std::io::Result<(tokio::fs::File, Vec<u8>)> {
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .await?;
    let len = file.metadata().await?.len();
    let mut saved = [0; 32];
    let mut bytes = Vec::new();
    if (ID_BYTES..=ID_BYTES + MAX_PACKAGE_BYTES).contains(&len)
        && file.read_exact(&mut saved).await.is_ok()
        && saved == *id
    {
        file.read_to_end(&mut bytes).await?;
    } else {
        reset_partial(&mut file, id).await?;
    }
    Ok((file, bytes))
}

async fn reset_partial(file: &mut tokio::fs::File, id: &[u8; 32]) -> std::io::Result<()> {
    file.set_len(0).await?;
    file.seek(std::io::SeekFrom::Start(0)).await?;
    file.write_all(id).await?;
    file.flush().await
}

fn resumed_size(value: &str, offset: u64) -> Option<u64> {
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let (start, end, total) = (
        start.parse::<u64>().ok()?,
        end.parse::<u64>().ok()?,
        total.parse::<u64>().ok()?,
    );
    (start == offset && start <= end && end.checked_add(1) == Some(total)).then_some(total)
}

impl Transfer {
    /// 候选传入独立 prefix，file=None；绝不与主下载共写 .part。
    pub async fn open(
        source: &Source,
        mut bytes: Vec<u8>,
        mut file: Option<tokio::fs::File>,
    ) -> Result<Self, PackageDownloadError> {
        use reqwest::{header, StatusCode};
        let request = || {
            source
                .request
                .try_clone()
                .expect("GET has no streaming body")
        };
        let offset = bytes.len() as u64;
        let mut response = if offset > 0 {
            request()
                .header(header::RANGE, format!("bytes={offset}-"))
                .send()
                .await?
        } else {
            request().send().await?
        };
        if offset > 0 && response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
            // 不先删已有进度：新请求拿到有效响应后才决定是否重置。
            response = request().send().await?;
            bytes.clear();
        }
        let response = response.error_for_status()?;
        let total = if response.status() == StatusCode::PARTIAL_CONTENT {
            Some(
                response
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| resumed_size(v, bytes.len() as u64))
                    .ok_or(PackageDownloadError::InvalidRange)?,
            )
        } else if response.status() == StatusCode::OK {
            bytes.clear(); // 忽略 Range 的源必须按整包 ETA 比较，不能拼接。
            response.content_length()
        } else {
            return Err(PackageDownloadError::InvalidRange);
        };
        if total.is_some_and(|size| size > MAX_PACKAGE_BYTES) {
            return Err(PackageDownloadError::TooLarge);
        }
        if let Some(file) = file.as_mut() {
            if bytes.is_empty() {
                reset_partial(file, &source.id).await?;
            }
        }
        Ok(Self {
            response,
            bytes,
            total,
            received: 0,
            first_byte: None,
            sample_end: None,
            file,
            held: None,
        })
    }

    /// 只等待网络，不写盘；select! 取消此等待不会丢半个磁盘写入。
    pub async fn next(&mut self) -> Result<Option<axum::body::Bytes>, PackageDownloadError> {
        if let Some(chunk) = self.held.take() {
            return Ok(Some(chunk));
        }
        Ok(self.response.chunk().await?)
    }

    pub async fn record(&mut self, chunk: &[u8]) -> Result<(), PackageDownloadError> {
        let size = self.bytes.len() as u64 + chunk.len() as u64;
        if size > MAX_PACKAGE_BYTES {
            return Err(PackageDownloadError::TooLarge);
        }
        if self.total.is_some_and(|total| size > total) {
            return Err(PackageDownloadError::InvalidRange);
        }
        if !chunk.is_empty() {
            self.first_byte.get_or_insert_with(Instant::now);
        }
        if let Some(file) = self.file.as_mut() {
            file.write_all(chunk).await?;
            file.flush().await?;
        }
        self.bytes.extend_from_slice(chunk);
        self.received += chunk.len() as u64;
        Ok(())
    }

    pub fn finish(&self) -> Result<(), PackageDownloadError> {
        if self
            .total
            .is_some_and(|total| total != self.bytes.len() as u64)
        {
            return Err(PackageDownloadError::InvalidRange);
        }
        Ok(())
    }

    /// 接管已确认后再接续写缓存。失败不影响内存下载；旧主连接已先 drop。
    pub async fn persist(&mut self, path: &Path, id: &[u8; 32]) {
        self.file = None;
        let result = async {
            let mut file = tokio::fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .read(true)
                .write(true)
                .open(path)
                .await?;
            file.write_all(id).await?;
            file.write_all(&self.bytes).await?;
            file.flush().await?;
            Ok::<_, std::io::Error>(file)
        }
        .await;
        match result {
            Ok(file) => self.file = Some(file),
            Err(error) => log::warn!("[Update] 无法保存接管后的续传进度: {error}"),
        }
    }
}

#[cfg(test)]
#[path = "update_transfer_tests.rs"]
mod tests;
