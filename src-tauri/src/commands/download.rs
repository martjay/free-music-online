// 流式下载命令：供 JS 侧 downloadManager 桥使用。
//
// - 流式写盘（不缓冲整文件），支持 Range 断点续传（resume=true 时读已有文件大小）
// - 进度事件：tauri-download-progress（约 500ms 节流）
// - 取消：download_cancel 置位后最多 500ms 内中断（文件保留断点）
// - 有数据时优先读取。连续 15 秒没有新数据则返回 stalled，调用方用已有临时文件续传
// - 服务器不支持 Range（200 而非 206）时从头下载（truncate）
// - 服务器返回 416 说明临时文件对不上当前链接，删掉后按这条链接重新下载

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Emitter;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

/// 活跃下载的取消标志表
#[derive(Default)]
pub struct DownloadCancelState(pub Mutex<HashMap<String, Arc<AtomicBool>>>);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload {
    task_id: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    speed: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFileResult {
    content_type: Option<String>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

#[tauri::command]
pub async fn download_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, DownloadCancelState>,
    task_id: String,
    url: String,
    path: String,
    headers: Option<HashMap<String, String>>,
    resume: Option<bool>,
    proxy: Option<String>,
    connections: Option<u32>,
) -> Result<DownloadFileResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut map = state.0.lock().map_err(|e| e.to_string())?;
        map.insert(task_id.clone(), cancel.clone());
    }

    let result = download_inner(
        &app,
        &task_id,
        &url,
        &path,
        headers,
        resume.unwrap_or(false),
        proxy,
        connections.unwrap_or(1).clamp(1, 8),
        cancel.clone(),
    )
    .await;

    if let Ok(mut map) = state.0.lock() {
        map.remove(&task_id);
    }
    result
}

#[tauri::command]
pub fn download_cancel(
    state: tauri::State<'_, DownloadCancelState>,
    task_id: String,
) -> Result<(), String> {
    if let Ok(map) = state.0.lock() {
        if let Some(flag) = map.get(&task_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

async fn download_inner(
    app: &tauri::AppHandle,
    task_id: &str,
    url: &str,
    path: &str,
    headers: Option<HashMap<String, String>>,
    resume: bool,
    proxy: Option<String>,
    connections: u32,
    cancel: Arc<AtomicBool>,
) -> Result<DownloadFileResult, String> {
    if connections > 1 {
        match download_parallel(
            app,
            task_id,
            url,
            path,
            proxy.clone(),
            connections,
            cancel.clone(),
        )
        .await
        {
            Ok(result) => return Ok(result),
            Err(ParallelFail::Cancelled) => {
                // 分段文件按总长度预分配，取消后长度不能当成已下载。
                let _ = tokio::fs::remove_file(path).await;
                return Err("cancelled".to_string());
            }
            Err(ParallelFail::RetrySingle) => {
                let _ = tokio::fs::remove_file(path).await;
            }
        }
    }

    let outbound = crate::commands::http_proxy::parse_outbound_proxy(proxy.as_deref())?;
    let client = crate::commands::http_proxy::apply_async_proxy(
        reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_secs(30)),
        outbound,
    )
    .build()
    .map_err(|e| e.to_string())?;

    // 只在服务器用 206 承认“这是同一条链接的前半段”时才续传。
    // 416 表示临时文件和当前链接对不上，删掉后整首重下，不能把它当成已经完成。
    let mut allow_resume = resume;
    let mut discarded_prefix = false;
    let (mut response, existing) = loop {
        let mut existing: u64 = 0;
        if allow_resume {
            if let Ok(meta) = tokio::fs::metadata(path).await {
                if meta.is_file() {
                    existing = meta.len();
                }
            }
        }

        let mut request = client.get(url);
        if let Some(map) = &headers {
            for (key, value) in map {
                if let (Ok(name), Ok(val)) = (
                    reqwest::header::HeaderName::from_bytes(key.as_bytes()),
                    reqwest::header::HeaderValue::from_str(value),
                ) {
                    request = request.header(name, val);
                }
            }
        }
        if existing > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={}-", existing));
        }

        let response = request.send().await.map_err(|e| e.to_string())?;
        if response.status().as_u16() == 416 && existing > 0 && !discarded_prefix {
            let _ = tokio::fs::remove_file(path).await;
            allow_resume = false;
            discarded_prefix = true;
            continue;
        }
        break (response, existing);
    };

    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }

    let is_partial = response.status().as_u16() == 206;
    let content_length = response.content_length();
    let total: Option<u64> = match content_length {
        Some(len) => Some(if is_partial { existing + len } else { len }),
        None => None,
    };
    let mut downloaded: u64 = if is_partial { existing } else { 0 };

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    // 确保目标下载目录存在（无论是否更改过下载路径）
    if let Some(parent) = std::path::Path::new(path).parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create download directory: {}", e))?;
    }

    // 打开写入句柄：续传 → append；不支持 Range → 从头（truncate）
    let mut options = tokio::fs::OpenOptions::new();
    options.create(true).write(true);
    if is_partial {
        options.append(true);
    } else {
        options.truncate(true);
    }
    let mut file = options.open(path).await.map_err(|e| e.to_string())?;

    // 起始进度（携带 total，供 UI 立即显示总量）
    let _ = app.emit(
        "tauri-download-progress",
        ProgressPayload {
            task_id: task_id.to_string(),
            downloaded_bytes: downloaded,
            total_bytes: total,
            speed: 0.0,
        },
    );

    let mut last_emit = Instant::now();
    let mut last_bytes = downloaded;
    let mut idle_since = Instant::now();

    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = file.flush().await;
            return Err("cancelled".to_string());
        }

        // biased：有数据时先读。只有这次读取还在等时才走心跳，避免把已经拿到的数据丢掉。
        let chunk_result = tokio::select! {
            biased;
            result = response.chunk() => result,
            _ = tokio::time::sleep(Duration::from_millis(500)) => {
                if cancel.load(Ordering::Relaxed) {
                    let _ = file.flush().await;
                    return Err("cancelled".to_string());
                }
                if idle_since.elapsed() >= Duration::from_secs(15) {
                    let _ = file.flush().await;
                    return Err("stalled".to_string());
                }
                last_bytes = downloaded;
                last_emit = Instant::now();
                let _ = app.emit(
                    "tauri-download-progress",
                    ProgressPayload {
                        task_id: task_id.to_string(),
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        speed: 0.0,
                    },
                );
                continue;
            }
        };

        match chunk_result {
            Ok(Some(chunk)) => {
                file.write_all(&chunk).await.map_err(|e| e.to_string())?;
                downloaded += chunk.len() as u64;
                idle_since = Instant::now();

                let now = Instant::now();
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                if elapsed >= 0.5 {
                    let speed = (downloaded.saturating_sub(last_bytes)) as f64 / elapsed;
                    last_bytes = downloaded;
                    last_emit = now;
                    let _ = app.emit(
                        "tauri-download-progress",
                        ProgressPayload {
                            task_id: task_id.to_string(),
                            downloaded_bytes: downloaded,
                            total_bytes: total,
                            speed,
                        },
                    );
                }
            }
            Ok(None) => break,
            Err(err) => {
                let _ = file.flush().await;
                return Err(err.to_string());
            }
        }
    }

    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);

    if let Some(expected) = total {
        if downloaded < expected {
            return Err(format!("incomplete: {}/{}", downloaded, expected));
        }
    }

    Ok(DownloadFileResult {
        content_type,
        downloaded_bytes: downloaded,
        total_bytes: total,
    })
}

enum ParallelFail {
    Cancelled,
    RetrySingle,
}

/// GitHub 官方安装包支持并发 Range。镜像同时分段会返回空内容，调用方不要对镜像把 connections 设成大于 1。
async fn download_parallel(
    app: &tauri::AppHandle,
    task_id: &str,
    url: &str,
    path: &str,
    proxy: Option<String>,
    connections: u32,
    cancel: Arc<AtomicBool>,
) -> Result<DownloadFileResult, ParallelFail> {
    let outbound = crate::commands::http_proxy::parse_outbound_proxy(proxy.as_deref())
        .map_err(|_| ParallelFail::RetrySingle)?;
    let client = crate::commands::http_proxy::apply_async_proxy(
        reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_secs(8)),
        outbound,
    )
    .build()
    .map_err(|_| ParallelFail::RetrySingle)?;

    let probe = client
        .get(url)
        .header(reqwest::header::RANGE, "bytes=0-0")
        .send()
        .await
        .map_err(|_| ParallelFail::RetrySingle)?;
    if probe.status().as_u16() != 206 {
        return Err(ParallelFail::RetrySingle);
    }
    let total = probe
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(total_from_content_range)
        .ok_or(ParallelFail::RetrySingle)?;
    let content_type = probe
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_string());
    drop(probe);

    // 太小的文件拆开会更慢。
    if total < 2 * 1024 * 1024 {
        return Err(ParallelFail::RetrySingle);
    }

    if let Some(parent) = std::path::Path::new(path).parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|_| ParallelFail::RetrySingle)?;
    }
    let file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)
        .await
        .map_err(|_| ParallelFail::RetrySingle)?;
    file.set_len(total)
        .await
        .map_err(|_| ParallelFail::RetrySingle)?;
    drop(file);

    let connections = connections.clamp(2, 8);
    let part = total.div_ceil(u64::from(connections));
    let downloaded = Arc::new(AtomicU64::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let mut tasks = tokio::task::JoinSet::new();
    let mut start = 0u64;
    while start < total {
        let end = start.saturating_add(part).saturating_sub(1).min(total - 1);
        let client = client.clone();
        let cancel = cancel.clone();
        let stop = stop.clone();
        let downloaded = downloaded.clone();
        let url = url.to_string();
        let path = path.to_string();
        tasks.spawn(async move {
            download_range(client, cancel, stop, downloaded, url, path, start, end).await
        });
        start = end.saturating_add(1);
    }

    let progress_downloaded = downloaded.clone();
    let progress_app = app.clone();
    let progress_task = task_id.to_string();
    let progress_stop = stop.clone();
    let emitter = tokio::spawn(async move {
        let mut last_bytes = 0u64;
        let mut last_at = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let now_bytes = progress_downloaded.load(Ordering::Relaxed);
            let elapsed = last_at.elapsed().as_secs_f64().max(0.001);
            let speed = now_bytes.saturating_sub(last_bytes) as f64 / elapsed;
            last_bytes = now_bytes;
            last_at = Instant::now();
            let _ = progress_app.emit(
                "tauri-download-progress",
                ProgressPayload {
                    task_id: progress_task.clone(),
                    downloaded_bytes: now_bytes,
                    total_bytes: Some(total),
                    speed,
                },
            );
            if progress_stop.load(Ordering::Relaxed) || now_bytes >= total {
                break;
            }
        }
    });

    let mut failed = None;
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                stop.store(true, Ordering::Relaxed);
                if !matches!(failed, Some(ParallelFail::Cancelled)) {
                    failed = Some(error);
                }
            }
            Err(_) => {
                stop.store(true, Ordering::Relaxed);
                if !matches!(failed, Some(ParallelFail::Cancelled)) {
                    failed = Some(ParallelFail::RetrySingle);
                }
            }
        }
    }
    emitter.abort();
    if let Some(error) = failed {
        return Err(error);
    }
    let downloaded_bytes = downloaded.load(Ordering::Relaxed);
    if downloaded_bytes < total {
        return Err(ParallelFail::RetrySingle);
    }
    Ok(DownloadFileResult {
        content_type,
        downloaded_bytes,
        total_bytes: Some(total),
    })
}

async fn download_range(
    client: reqwest::Client,
    cancel: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    downloaded: Arc<AtomicU64>,
    url: String,
    path: String,
    start: u64,
    end: u64,
) -> Result<(), ParallelFail> {
    if cancel.load(Ordering::Relaxed) {
        return Err(ParallelFail::Cancelled);
    }
    if stop.load(Ordering::Relaxed) {
        return Err(ParallelFail::RetrySingle);
    }
    let mut response = client
        .get(url)
        .header(reqwest::header::RANGE, format!("bytes={start}-{end}"))
        .send()
        .await
        .map_err(|_| ParallelFail::RetrySingle)?;
    if cancel.load(Ordering::Relaxed) {
        return Err(ParallelFail::Cancelled);
    }
    if stop.load(Ordering::Relaxed) {
        return Err(ParallelFail::RetrySingle);
    }
    if response.status().as_u16() != 206 {
        return Err(ParallelFail::RetrySingle);
    }

    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .open(path)
        .await
        .map_err(|_| ParallelFail::RetrySingle)?;
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|_| ParallelFail::RetrySingle)?;

    let expected = end - start + 1;
    let mut received = 0u64;
    let mut idle_since = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(ParallelFail::Cancelled);
        }
        if stop.load(Ordering::Relaxed) {
            return Err(ParallelFail::RetrySingle);
        }
        let chunk_result = tokio::select! {
            biased;
            result = response.chunk() => result,
            _ = tokio::time::sleep(Duration::from_millis(500)) => {
                if idle_since.elapsed() >= Duration::from_secs(15) {
                    return Err(ParallelFail::RetrySingle);
                }
                continue;
            }
        };
        match chunk_result {
            Ok(Some(chunk)) => {
                file.write_all(&chunk)
                    .await
                    .map_err(|_| ParallelFail::RetrySingle)?;
                received += chunk.len() as u64;
                downloaded.fetch_add(chunk.len() as u64, Ordering::Relaxed);
                idle_since = Instant::now();
            }
            Ok(None) => break,
            Err(_) => {
                return Err(if cancel.load(Ordering::Relaxed) {
                    ParallelFail::Cancelled
                } else {
                    ParallelFail::RetrySingle
                });
            }
        }
    }
    if received < expected {
        return Err(ParallelFail::RetrySingle);
    }
    file.flush().await.map_err(|_| ParallelFail::RetrySingle)?;
    Ok(())
}

fn total_from_content_range(value: &str) -> Option<u64> {
    let total = value.rsplit('/').next()?.trim();
    if total == "*" {
        return None;
    }
    total.parse().ok()
}
