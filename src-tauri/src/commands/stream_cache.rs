//! 在线音频写透缓存（桌面端与移动端一致）。
//!
//! 代理转发过的音频字节会同时落盘，之后同一首歌的请求（含 seek 的 Range）
//! 直接从磁盘响应，不再重复走网络。
//!
//! 缓存目录放在应用 cache 目录下的 `stream-cache`，每个文件配一个 `.meta`
//! 记录长度与 MIME。只有完整写完的文件才会被当作可命中缓存。

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use reqwest::Url;
use tauri::{AppHandle, Manager};

use super::forwarder::{parse_byte_range, push_header, ParsedByteRange};

const CACHE_DIR_NAME: &str = "stream-cache";
/// 单个文件上限，超过就不缓存（避免把超大无损文件塞满手机存储）。
const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
/// 整个缓存目录上限，超出按最旧文件回收。
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
/// 缓存保留时长。
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

struct CacheLimits {
    file: u64,
    total: u64,
}

struct CacheState {
    root: Mutex<PathBuf>,
    default_root: PathBuf,
    limits: Mutex<CacheLimits>,
    /// 正在写入的缓存文件，避免同一首歌并发落盘。
    inflight: Mutex<Vec<PathBuf>>,
    /// 测试目录不跟随用户设置切换。
    pinned: bool,
}

static STATE: OnceLock<CacheState> = OnceLock::new();

/// 缓存是否已就绪（桌面端与移动端一致，启动时由 `init` 安装状态）。
fn enabled() -> bool {
    STATE.get().is_some()
}

/// 测试用：进程内共享一个临时缓存目录，并安装全局状态。
#[cfg(test)]
pub(crate) fn ensure_test_root() -> PathBuf {
    static INIT: std::sync::Once = std::sync::Once::new();
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    INIT.call_once(|| {
        let root =
            std::env::temp_dir().join(format!("anhe-stream-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::create_dir_all(&root);
        let _ = STATE.set(CacheState {
            root: Mutex::new(root.clone()),
            default_root: root.clone(),
            limits: Mutex::new(CacheLimits {
                file: MAX_FILE_BYTES,
                total: MAX_TOTAL_BYTES,
            }),
            inflight: Mutex::new(Vec::new()),
            pinned: true,
        });
        let _ = ROOT.set(root);
    });
    ROOT.get().cloned().unwrap_or_else(std::env::temp_dir)
}

/// 应用启动时准备缓存目录并回收旧文件。桌面端与移动端都启用。
pub fn init(app: &AppHandle) {
    let default_root = app
        .path()
        .app_cache_dir()
        .map(|dir| dir.join(CACHE_DIR_NAME))
        .unwrap_or_else(|_| std::env::temp_dir().join(CACHE_DIR_NAME));
    if fs::create_dir_all(&default_root).is_err() {
        return;
    }
    let limits = read_cache_limits();
    let root = resolve_cache_root(&default_root);
    prune(&root, &[], limits.total);
    let _ = STATE.set(CacheState {
        root: Mutex::new(root),
        default_root,
        limits: Mutex::new(limits),
        inflight: Mutex::new(Vec::new()),
        pinned: false,
    });
}

/// 设置变更后切换目录并按新上限回收。测试里固定目录，不改。
pub fn refresh_settings() {
    let Some(state) = STATE.get() else {
        return;
    };
    if state.pinned {
        return;
    }
    let limits = read_cache_limits();
    let next = resolve_cache_root(&state.default_root);
    if let Ok(mut guard) = state.limits.lock() {
        *guard = limits;
    }
    if let Ok(mut guard) = state.root.lock() {
        if *guard != next && fs::create_dir_all(&next).is_ok() {
            *guard = next;
        }
    }
    prune_current();
}

pub fn playback_cache_dir() -> String {
    cache_root()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn read_cache_limits() -> CacheLimits {
    let value = super::app_config::read_config_value();
    let mb = value
        .get("playMusic.cacheMaxMb")
        .and_then(|item| item.as_u64())
        .unwrap_or(512)
        .clamp(64, 8192);
    let total = mb.saturating_mul(1024 * 1024);
    CacheLimits {
        file: total.min(MAX_FILE_BYTES),
        total,
    }
}

fn resolve_cache_root(default_root: &Path) -> PathBuf {
    let value = super::app_config::read_config_value();
    let raw = value
        .get("playMusic.cachePath")
        .and_then(|item| item.as_str())
        .unwrap_or("")
        .trim();
    if raw.is_empty() {
        return default_root.to_path_buf();
    }
    let candidate = PathBuf::from(raw);
    if !candidate.is_absolute() || candidate.is_file() {
        return default_root.to_path_buf();
    }
    #[cfg(target_os = "android")]
    {
        let data = super::global_context::user_data_dir(None);
        if !candidate.starts_with(&data) && !candidate.starts_with(default_root) {
            return default_root.to_path_buf();
        }
    }
    if fs::create_dir_all(&candidate).is_err() {
        return default_root.to_path_buf();
    }
    candidate
}

fn cache_root() -> Option<PathBuf> {
    let state = STATE.get()?;
    state.root.lock().ok().map(|guard| guard.clone())
}

fn current_file_limit() -> u64 {
    STATE
        .get()
        .and_then(|state| state.limits.lock().ok().map(|guard| guard.file))
        .unwrap_or(MAX_FILE_BYTES)
}

fn current_total_limit() -> u64 {
    STATE
        .get()
        .and_then(|state| state.limits.lock().ok().map(|guard| guard.total))
        .unwrap_or(MAX_TOTAL_BYTES)
}

/// 播放缓存占用的字节。正在写的临时文件也算进去，设置页才能看到正在缓冲的歌。
pub fn playback_cache_bytes() -> u64 {
    let Some(root) = cache_root() else {
        return 0;
    };
    directory_bytes(&root)
}

/// 删掉播放缓存文件，并停掉还在往这些文件里写的下载。
pub fn clear_playback_cache() {
    if let Some(map) = LIVE.get() {
        let downloads = map
            .lock()
            .map(|mut guard| {
                guard
                    .drain()
                    .map(|(_, download)| download)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for download in downloads {
            download.mark_failed();
        }
    }
    if STATE.get().is_none() {
        return;
    }
    let Some(root) = cache_root() else {
        return;
    };
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn directory_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() {
            total += meta.len();
        }
    }
    total
}

/// 删除过期与超量的缓存，`.part` 残留一律清掉。
fn prune_current() {
    let Some(state) = STATE.get() else {
        return;
    };
    let Some(root) = cache_root() else {
        return;
    };
    let inflight = state
        .inflight
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    prune(&root, &inflight, current_total_limit());
}

fn prune(root: &Path, inflight: &[PathBuf], total_limit: u64) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let now = SystemTime::now();
    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        match ext {
            "part" => {
                if inflight.iter().any(|item| item == &path) {
                    continue;
                }
                let _ = fs::remove_file(&path);
            }
            "bin" => {
                let modified = meta.modified().unwrap_or(now);
                let expired = now
                    .duration_since(modified)
                    .map(|age| age > MAX_AGE)
                    .unwrap_or(false);
                if expired {
                    let _ = fs::remove_file(&path);
                    let _ = fs::remove_file(path.with_extension("meta"));
                } else {
                    files.push((path, meta.len(), modified));
                }
            }
            _ => {}
        }
    }
    let total: u64 = files.iter().map(|(_, len, _)| *len).sum();
    if total <= total_limit {
        return;
    }
    files.sort_by_key(|(_, _, modified)| *modified);
    let mut remaining = total;
    for (path, len, _) in files {
        if remaining <= total_limit {
            break;
        }
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(path.with_extension("meta"));
        remaining = remaining.saturating_sub(len);
    }
}

/// FNV-1a 64，跨进程稳定，够用作缓存键。
fn cache_key(target: &Url, headers: &[(String, String)]) -> String {
    let mut sorted: Vec<(&str, &str)> = headers
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    sorted.sort_unstable();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    feed(target.as_str().as_bytes());
    for (key, value) in sorted {
        feed(b"\n");
        feed(key.to_ascii_lowercase().as_bytes());
        feed(b"\x01");
        feed(value.as_bytes());
    }
    format!("{hash:016x}")
}

fn cache_paths(key: &str) -> Option<(PathBuf, PathBuf)> {
    let root = cache_root()?;
    Some((
        root.join(format!("{key}.bin")),
        root.join(format!("{key}.meta")),
    ))
}

/// `.meta` 内容：原始长度与上游 Content-Type。
struct CacheMeta {
    len: u64,
    mime: String,
}

fn read_meta(path: &Path) -> Option<CacheMeta> {
    let raw = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    Some(CacheMeta {
        len: value.get("len")?.as_u64()?,
        mime: value.get("mime")?.as_str()?.to_string(),
    })
}

pub(crate) fn cacheable_whole_audio(mime: &str, total: u64) -> bool {
    total > 0 && total <= MAX_FILE_BYTES && looks_like_audio(mime)
}

fn looks_like_audio(mime: &str) -> bool {
    let lower = mime.to_ascii_lowercase();
    lower.starts_with("audio/") || lower.starts_with("video/mp4") || lower.contains("octet-stream")
}

/// 是否已经有完整缓存可以命中（不起 HTTP 响应）。
pub fn is_cached(target: &Url, headers: &[(String, String)]) -> bool {
    if !enabled() {
        return false;
    }
    let key = cache_key(target, headers);
    let Some((bin, meta_path)) = cache_paths(&key) else {
        return false;
    };
    let Some(meta) = read_meta(&meta_path) else {
        return false;
    };
    fs::metadata(&bin)
        .map(|value| value.len() == meta.len)
        .unwrap_or(false)
}

/// 命中完整缓存时直接响应，返回 `None`；未命中把 request 原样还回去。
pub fn serve_if_cached(
    request: tiny_http::Request,
    target: &Url,
    headers: &[(String, String)],
) -> Option<tiny_http::Request> {
    if !enabled() {
        return Some(request);
    }
    let key = cache_key(target, headers);
    let Some((bin, meta_path)) = cache_paths(&key) else {
        return Some(request);
    };
    let Some(meta) = read_meta(&meta_path) else {
        return Some(request);
    };
    let Ok(file) = File::open(&bin) else {
        return Some(request);
    };
    let Ok(file_len) = file.metadata().map(|value| value.len()) else {
        return Some(request);
    };
    // 文件被截断或替换时不能当缓存用。
    if file_len != meta.len {
        return Some(request);
    }
    respond_cached(request, file, file_len, &meta.mime);
    None
}

/// 与 `/local` 一致的分段响应语义。
fn respond_cached(request: tiny_http::Request, mut file: File, file_len: u64, mime: &str) {
    let is_head = matches!(request.method(), tiny_http::Method::Head);
    let range_header = request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Range"))
        .map(|header| header.value.as_str().to_string());
    let parsed = match range_header.as_deref() {
        Some(value) => parse_byte_range(value, file_len),
        None => ParsedByteRange::Full,
    };

    if parsed == ParsedByteRange::Unsatisfiable {
        let mut headers = Vec::new();
        push_header(&mut headers, "Access-Control-Allow-Origin", "*");
        push_header(&mut headers, "Accept-Ranges", "bytes");
        push_header(
            &mut headers,
            "Content-Range",
            &format!("bytes */{file_len}"),
        );
        let response = tiny_http::Response::new(
            tiny_http::StatusCode(416),
            headers,
            io::empty(),
            Some(0),
            None,
        )
        .with_chunked_threshold(usize::MAX);
        let _ = request.respond(response);
        return;
    }

    let (status, start, slice_len, content_range) = match parsed {
        ParsedByteRange::Single { start, end } => {
            let len = end - start + 1;
            (
                206u16,
                start,
                len,
                Some(format!("bytes {start}-{end}/{file_len}")),
            )
        }
        ParsedByteRange::Full | ParsedByteRange::Unsatisfiable => (200u16, 0, file_len, None),
    };

    let mut headers = Vec::new();
    push_header(&mut headers, "Access-Control-Allow-Origin", "*");
    push_header(
        &mut headers,
        "Access-Control-Expose-Headers",
        "Content-Range, Accept-Ranges, Content-Length",
    );
    push_header(&mut headers, "Accept-Ranges", "bytes");
    push_header(&mut headers, "Content-Type", mime);
    if let Some(range) = content_range {
        push_header(&mut headers, "Content-Range", &range);
    }

    if is_head {
        let response = tiny_http::Response::new(
            tiny_http::StatusCode(status),
            headers,
            io::empty(),
            usize::try_from(slice_len).ok(),
            None,
        )
        .with_chunked_threshold(usize::MAX);
        let _ = request.respond(response);
        return;
    }

    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        let mut error_headers = Vec::new();
        push_header(&mut error_headers, "Access-Control-Allow-Origin", "*");
        let response = tiny_http::Response::new(
            tiny_http::StatusCode(500),
            error_headers,
            io::empty(),
            Some(0),
            None,
        )
        .with_chunked_threshold(usize::MAX);
        let _ = request.respond(response);
        return;
    }
    let reader = file.take(slice_len);
    let response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        headers,
        reader,
        usize::try_from(slice_len).ok(),
        None,
    )
    .with_chunked_threshold(usize::MAX);
    let _ = request.respond(response);
}

/// 把上游响应边转发边落盘。
pub struct CacheWriter {
    file: Option<File>,
    part: PathBuf,
    bin: PathBuf,
    meta: PathBuf,
    mime: String,
    total: u64,
    written: u64,
}

impl CacheWriter {
    fn finish(&mut self) {
        let Some(mut file) = self.file.take() else {
            return;
        };
        if file.flush().is_err() {
            drop(file);
            let _ = fs::remove_file(&self.part);
            return;
        }
        drop(file);
        let mime = serde_json::to_string(&self.mime)
            .unwrap_or_else(|_| "\"application/octet-stream\"".to_string());
        let meta = format!("{{\"len\":{},\"mime\":{}}}", self.written, mime);
        if fs::write(&self.meta, meta).is_err() {
            let _ = fs::remove_file(&self.part);
            return;
        }
        let _ = fs::remove_file(&self.bin);
        if fs::rename(&self.part, &self.bin).is_err() {
            let _ = fs::remove_file(&self.part);
            let _ = fs::remove_file(&self.meta);
            return;
        }
        prune_current();
    }
}

impl Drop for CacheWriter {
    fn drop(&mut self) {
        if self.written < self.total {
            let _ = fs::remove_file(&self.part);
        }
        if let Some(state) = STATE.get() {
            if let Ok(mut inflight) = state.inflight.lock() {
                inflight.retain(|path| path != &self.part);
            }
        }
    }
}

/// 判断 `Content-Range: bytes 0-(n-1)/n` 是否正好覆盖整首文件。
pub(crate) fn content_range_covers_whole(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("bytes ") else {
        return false;
    };
    let Some((range, total)) = rest.split_once('/') else {
        return false;
    };
    let Some((start, end)) = range.split_once('-') else {
        return false;
    };
    let parsed = (|| {
        Some((
            start.trim().parse::<u64>().ok()?,
            end.trim().parse::<u64>().ok()?,
            total.trim().parse::<u64>().ok()?,
        ))
    })();
    matches!(parsed, Some((0, end, total)) if total > 0 && end + 1 == total)
}

/// 决定这次响应是否要落盘。只接受覆盖整首、从头开始的音频响应（200 或整首 206）。
pub fn begin_write(
    target: &Url,
    headers: &[(String, String)],
    content_type: Option<&str>,
    total: Option<u64>,
    covers_whole_file: bool,
    method_is_get: bool,
) -> Option<CacheWriter> {
    if !method_is_get {
        return None;
    }
    start_write(
        target,
        headers,
        content_type,
        total,
        covers_whole_file,
        "part",
    )
}

/// 一首歌正在下完整首。浏览器停下不读时，下载线程继续写文件；
/// 浏览器再要数据时从文件里接着给，不用把正在响的声音拆掉重开。
pub struct LiveDownload {
    key: String,
    path: PathBuf,
    meta_path: PathBuf,
    /// 已经落盘、读者可以读到的字节数。接着下时从这里续。
    written: AtomicU64,
    total: AtomicU64,
    mime: Mutex<String>,
    ready: AtomicBool,
    done: AtomicBool,
    failed: AtomicBool,
    readers: AtomicUsize,
    lock: Mutex<()>,
    cv: Condvar,
}

static LIVE: OnceLock<Mutex<HashMap<String, Arc<LiveDownload>>>> = OnceLock::new();

fn live_map() -> &'static Mutex<HashMap<String, Arc<LiveDownload>>> {
    LIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub enum LiveRole {
    /// 这次请求负责把整首拉完。
    Leader(Arc<LiveDownload>),
    /// 已经有人在拉，读者等它的文件即可。
    Follower(Arc<LiveDownload>),
}

/// 同一首歌只保留一条整首下载。缓存未启用时返回 `None`。
pub fn join_live_download(target: &Url, headers: &[(String, String)]) -> Option<LiveRole> {
    if !enabled() {
        return None;
    }
    let key = cache_key(target, headers);
    let (bin, meta_path) = cache_paths(&key)?;
    let mut map = live_map().lock().ok()?;
    if let Some(existing) = map.get(&key) {
        if !existing.failed.load(Ordering::Acquire) {
            return Some(LiveRole::Follower(existing.clone()));
        }
        map.remove(&key);
    }
    let existing_len = fs::metadata(&bin).map(|meta| meta.len()).unwrap_or(0);
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(existing_len == 0)
        .open(&bin)
        .ok()?;
    drop(file);
    let live = Arc::new(LiveDownload {
        key,
        path: bin,
        meta_path,
        written: AtomicU64::new(existing_len),
        total: AtomicU64::new(0),
        mime: Mutex::new(String::new()),
        ready: AtomicBool::new(false),
        done: AtomicBool::new(false),
        failed: AtomicBool::new(false),
        readers: AtomicUsize::new(0),
        lock: Mutex::new(()),
        cv: Condvar::new(),
    });
    map.insert(live.key.clone(), live.clone());
    Some(LiveRole::Leader(live))
}

impl LiveDownload {
    pub fn written(&self) -> u64 {
        self.written.load(Ordering::Acquire)
    }

    pub fn is_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub fn total(&self) -> u64 {
        self.total.load(Ordering::Acquire)
    }

    pub fn mime(&self) -> String {
        self.mime
            .lock()
            .ok()
            .map(|value| value.clone())
            .unwrap_or_default()
    }

    /// 响应头已经知道整首长度。读者可以开始从文件里给浏览器送数据。
    pub fn set_ready(&self, total: u64, mime: &str) {
        if let Ok(mut slot) = self.mime.lock() {
            *slot = mime.to_string();
        }
        self.total.store(total, Ordering::Release);
        self.ready.store(true, Ordering::Release);
        self.cv.notify_all();
    }

    pub fn wait_ready(&self, timeout: Duration) -> bool {
        let started = Instant::now();
        while !self.ready.load(Ordering::Acquire) && !self.failed.load(Ordering::Acquire) {
            if started.elapsed() >= timeout {
                return false;
            }
            let Ok(guard) = self.lock.lock() else {
                return false;
            };
            let _ = self.cv.wait_timeout(guard, Duration::from_millis(200)).ok();
        }
        self.ready.load(Ordering::Acquire) && !self.failed.load(Ordering::Acquire)
    }

    pub fn mark_failed(self: &Arc<Self>) {
        self.failed.store(true, Ordering::Release);
        self.cv.notify_all();
        self.remove_from_map();
    }

    pub fn mark_finished(self: &Arc<Self>) {
        let total = self.total();
        let mime = self.mime();
        if total > 0 && !mime.is_empty() && self.written() >= total {
            let encoded = serde_json::to_string(&mime)
                .unwrap_or_else(|_| "\"application/octet-stream\"".to_string());
            let _ = fs::write(
                &self.meta_path,
                format!("{{\"len\":{total},\"mime\":{encoded}}}"),
            );
        }
        self.done.store(true, Ordering::Release);
        self.cv.notify_all();
        self.remove_from_map();
    }

    fn remove_from_map(self: &Arc<Self>) {
        if let Ok(mut map) = live_map().lock() {
            if map
                .get(&self.key)
                .is_some_and(|item| Arc::ptr_eq(item, self))
            {
                map.remove(&self.key);
            }
        }
    }

    /// 打开一个只读句柄，从 `start` 读到 `end`（不含）。文件还没写到那里时会等。
    pub fn open_reader(self: &Arc<Self>, start: u64, end: u64) -> io::Result<LiveReader> {
        let file = File::open(&self.path)?;
        self.readers.fetch_add(1, Ordering::AcqRel);
        Ok(LiveReader {
            file,
            pos: start,
            end,
            download: self.clone(),
        })
    }

    pub fn open_writer(&self) -> io::Result<File> {
        let mut file = OpenOptions::new().write(true).open(&self.path)?;
        file.seek(SeekFrom::Start(self.written()))?;
        Ok(file)
    }

    pub fn append(&self, file: &mut File, data: &[u8]) -> io::Result<()> {
        file.write_all(data)?;
        file.flush()?;
        self.written.fetch_add(data.len() as u64, Ordering::Release);
        self.cv.notify_all();
        Ok(())
    }
}

/// 从正在增长的缓存文件里读一段。下载线程还没写到的位置会等，不会把连接拆掉。
pub struct LiveReader {
    file: File,
    pos: u64,
    end: u64,
    download: Arc<LiveDownload>,
}

impl Read for LiveReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.end || buf.is_empty() {
            return Ok(0);
        }
        loop {
            let written = self.download.written();
            if self.pos < written {
                let want = buf
                    .len()
                    .min((written - self.pos) as usize)
                    .min((self.end - self.pos) as usize);
                self.file.seek(SeekFrom::Start(self.pos))?;
                let read = self.file.read(&mut buf[..want])?;
                if read == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "live cache returned no bytes",
                    ));
                }
                self.pos += read as u64;
                return Ok(read);
            }
            if self.download.failed.load(Ordering::Acquire) {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "live download failed",
                ));
            }
            if self.download.done.load(Ordering::Acquire) {
                return Ok(0);
            }
            let Ok(guard) = self.download.lock.lock() else {
                return Err(io::Error::other("live download lock poisoned"));
            };
            let _ = self
                .download
                .cv
                .wait_timeout(guard, Duration::from_millis(200))
                .map_err(|err| io::Error::other(err.to_string()))?;
        }
    }
}

impl Drop for LiveReader {
    fn drop(&mut self) {
        self.download.readers.fetch_sub(1, Ordering::AcqRel);
    }
}

fn start_write(
    target: &Url,
    headers: &[(String, String)],
    content_type: Option<&str>,
    total: Option<u64>,
    covers_whole_file: bool,
    part_suffix: &str,
) -> Option<CacheWriter> {
    if !enabled() || !covers_whole_file {
        return None;
    }
    let total = total?;
    if total == 0 || total > current_file_limit() {
        return None;
    }
    let mime = content_type?;
    if !looks_like_audio(mime) {
        return None;
    }
    let key = cache_key(target, headers);
    let (bin, meta) = cache_paths(&key)?;
    if bin.exists() {
        return None;
    }
    let part = bin.with_extension(part_suffix);
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&part)
        .ok()?;
    let state = STATE.get()?;
    {
        let mut inflight = state.inflight.lock().ok()?;
        if inflight.iter().any(|path| path == &part) {
            return None;
        }
        inflight.push(part.clone());
    }
    Some(CacheWriter {
        file: Some(file),
        part,
        bin,
        meta,
        mime: mime.to_string(),
        total,
        written: 0,
    })
}

impl Write for CacheWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let Some(file) = self.file.as_mut() else {
            return Ok(buf.len());
        };
        let room = self.total.saturating_sub(self.written);
        if room == 0 {
            return Ok(buf.len());
        }
        let slice = &buf[..buf.len().min(room as usize)];
        file.write_all(slice)?;
        let written = slice.len() as u64;
        self.written += written;
        if self.written >= self.total {
            self.finish();
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        match self.file.as_mut() {
            Some(file) => file.flush(),
            None => Ok(()),
        }
    }
}

/// 一次网络读流的测速。缓存命中不创建它，失败的响应也不计入。
pub struct NetworkMeter {
    url: String,
    bytes: u64,
    busy: std::time::Duration,
    failed: bool,
}

impl NetworkMeter {
    pub fn new(url: String, status_ok: bool) -> Self {
        Self {
            url,
            bytes: 0,
            busy: std::time::Duration::ZERO,
            failed: !status_ok,
        }
    }

    fn fail(&mut self) {
        self.failed = true;
    }
}

impl Drop for NetworkMeter {
    fn drop(&mut self) {
        // 不足 128KB 的探测或中断不代表这条线路的下载速度。
        if self.failed || self.bytes < 128 * 1024 {
            return;
        }
        let elapsed_ms = self.busy.as_millis().max(1);
        let bytes_per_sec = (self.bytes as u128 * 1000 / elapsed_ms) as u64;
        if bytes_per_sec == 0 {
            return;
        }
        super::forwarder::publish_network_speed(self.url.clone(), bytes_per_sec);
    }
}

/// 转发响应与落盘同步进行的读包装。
pub struct CachedStream<R: Read> {
    inner: R,
    writer: Option<CacheWriter>,
    meter: Option<NetworkMeter>,
}

impl<R: Read> CachedStream<R> {
    pub fn with_meter(inner: R, writer: Option<CacheWriter>, meter: Option<NetworkMeter>) -> Self {
        Self {
            inner,
            writer,
            meter,
        }
    }
}

impl<R: Read> Read for CachedStream<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let started = std::time::Instant::now();
        let read = match self.inner.read(buf) {
            Ok(read) => read,
            Err(err) => {
                if let Some(meter) = self.meter.as_mut() {
                    meter.fail();
                }
                return Err(err);
            }
        };
        if let Some(meter) = self.meter.as_mut() {
            meter.busy += started.elapsed();
            meter.bytes += read as u64;
        }
        if read > 0 {
            if let Some(writer) = self.writer.as_mut() {
                let _ = writer.write(&buf[..read]);
            }
        }
        Ok(read)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_is_stable_and_order_independent() {
        let url = Url::parse("https://cdn.example.com/a.mp3?x=1").unwrap();
        let headers = vec![
            ("Referer".to_string(), "https://a.example.com".to_string()),
            ("User-Agent".to_string(), "UA".to_string()),
        ];
        let mut reversed = headers.clone();
        reversed.reverse();
        assert_eq!(cache_key(&url, &headers), cache_key(&url, &reversed));
    }

    #[test]
    fn content_range_whole_detection() {
        assert!(content_range_covers_whole("bytes 0-1999/2000"));
        assert!(!content_range_covers_whole("bytes 0-999/2000"));
        assert!(!content_range_covers_whole("bytes 100-1999/2000"));
        assert!(!content_range_covers_whole("bytes 0-1999/*"));
        assert!(!content_range_covers_whole("garbage"));
    }

    #[test]
    fn cache_key_differs_by_url_and_headers() {
        let url = Url::parse("https://cdn.example.com/a.mp3").unwrap();
        let other = Url::parse("https://cdn.example.com/b.mp3").unwrap();
        let headers = vec![("Referer".to_string(), "x".to_string())];
        assert_ne!(cache_key(&url, &headers), cache_key(&other, &headers));
        let different_headers = vec![("Referer".to_string(), "y".to_string())];
        assert_ne!(
            cache_key(&url, &headers),
            cache_key(&url, &different_headers)
        );
    }

    #[test]
    fn only_audio_responses_are_cached() {
        assert!(looks_like_audio("audio/mpeg"));
        assert!(looks_like_audio("Audio/FLAC"));
        assert!(looks_like_audio("application/octet-stream"));
        assert!(!looks_like_audio("text/html"));
        assert!(!looks_like_audio("application/json"));
    }
}

/// 端到端验证：写盘后经真实 HTTP 请求命中缓存，校验完整响应与 Range 切片。
#[cfg(test)]
mod roundtrip_tests {
    use super::*;
    use reqwest::Url;
    use std::fs;
    use std::io::Write;

    #[test]
    fn write_then_serve_full_and_range() {
        ensure_test_root();

        let url = Url::parse("https://cdn.example.com/song.mp3").unwrap();
        let headers: Vec<(String, String)> = vec![("Referer".to_string(), "https://a".to_string())];
        let data: Vec<u8> = (0..2000u32).map(|index| (index % 251) as u8).collect();

        let mut writer = begin_write(
            &url,
            &headers,
            Some("audio/mpeg"),
            Some(data.len() as u64),
            true,
            true,
        )
        .expect("writer should start");
        writer.write_all(&data).unwrap();
        drop(writer);

        let key = cache_key(&url, &headers);
        let (bin, meta) = cache_paths(&key).unwrap();
        assert!(bin.exists(), "cache bin should exist");
        assert!(meta.exists(), "cache meta should exist");
        assert_eq!(fs::read(&bin).unwrap(), data, "cached bytes should match");

        // 起一个真实代理，命中缓存并检查响应。
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let serve_url = url.clone();
        let serve_headers = headers.clone();
        let handle = std::thread::spawn(move || {
            for request in server.incoming_requests().take(2) {
                let _ = serve_if_cached(request, &serve_url, &serve_headers);
            }
        });

        let client = reqwest::blocking::Client::new();
        let full = client.get(format!("http://{addr}/stream")).send().unwrap();
        assert_eq!(full.status().as_u16(), 200);
        assert_eq!(full.bytes().unwrap().as_ref(), data.as_slice());

        let partial = client
            .get(format!("http://{addr}/stream"))
            .header("Range", "bytes=100-199")
            .send()
            .unwrap();
        assert_eq!(partial.status().as_u16(), 206);
        assert_eq!(
            partial
                .headers()
                .get("content-range")
                .and_then(|value| value.to_str().ok()),
            Some("bytes 100-199/2000")
        );
        assert_eq!(partial.bytes().unwrap().as_ref(), &data[100..200]);

        handle.join().unwrap();
    }

    #[test]
    fn live_reader_waits_until_the_download_writes() {
        ensure_test_root();
        let url = Url::parse("https://cdn.example.com/live-grow.mp3").unwrap();
        let headers = vec![("Referer".to_string(), "live".to_string())];
        let live = match join_live_download(&url, &headers).unwrap() {
            LiveRole::Leader(live) => live,
            LiveRole::Follower(_) => panic!("expected a new download"),
        };
        live.set_ready(8, "audio/mpeg");
        let pumping = live.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(40));
            let mut file = pumping.open_writer().unwrap();
            pumping.append(&mut file, b"abcdefgh").unwrap();
            pumping.mark_finished();
        });
        let mut reader = live.open_reader(0, 8).unwrap();
        let mut got = Vec::new();
        reader.read_to_end(&mut got).unwrap();
        assert_eq!(got, b"abcdefgh");
        writer.join().unwrap();
    }
}
