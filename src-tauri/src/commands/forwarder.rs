// 本地请求转发代理，保持前端 requestForwarder 的 URL 契约。
//
// 契约：
// - 远程代理：GET http://127.0.0.1:<port>/?url=<encoded>&headers=<JSON encoded>
//   url 与 headers 均为 x-www-form-urlencoded 编码（URLSearchParams.toString()），
//   其中空格被编码为 '+'，需要先还原为空格再做 percent-decode。
// - 本地音频：GET/HEAD http://127.0.0.1:<port>/local?path=<encoded>&token=<token>
//   供移动端 WebView 绕过 asset 协议无法稳定处理 206 Range seek 的限制。
// 安全：仅监听 127.0.0.1，且 /local 端点校验进程级随机 token 与音频扩展名白名单。

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::fs::File;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager};

/// 代理端口状态（0 表示未启动）
#[derive(Default)]
pub struct ForwarderPortState(pub AtomicU16);

static NETWORK_SPEEDS: std::sync::Mutex<Option<HashMap<String, u64>>> = std::sync::Mutex::new(None);

/// 记下一次成功的网络读流速度（字节/秒）。缓存命中和失败响应不调用。
pub fn publish_network_speed(url: String, bytes_per_sec: u64) {
    if url.is_empty() || bytes_per_sec == 0 {
        return;
    }
    let Ok(mut guard) = NETWORK_SPEEDS.lock() else {
        return;
    };
    let speeds = guard.get_or_insert_with(HashMap::new);
    speeds.insert(url, bytes_per_sec);
    if speeds.len() > 32 {
        let overflow = speeds.len() - 32;
        let stale: Vec<String> = speeds.keys().take(overflow).cloned().collect();
        for key in stale {
            speeds.remove(&key);
        }
    }
}

/// 查询某个播放地址最近一次成功下载的速度。没有记录时返回空。
#[tauri::command]
pub fn forwarder_transfer_speed(url: String) -> Option<u64> {
    let guard = NETWORK_SPEEDS.lock().ok()?;
    guard.as_ref()?.get(&url).copied()
}

/// 本地文件端点访问令牌状态（每进程随机生成）
pub struct ForwarderLocalTokenState(pub String);

impl Default for ForwarderLocalTokenState {
    fn default() -> Self {
        Self::new()
    }
}

impl ForwarderLocalTokenState {
    pub fn new() -> Self {
        Self(generate_local_token())
    }
}

#[tauri::command]
pub fn forwarder_get_port(state: tauri::State<'_, ForwarderPortState>) -> Option<u16> {
    let port = state.0.load(Ordering::Relaxed);
    if port == 0 {
        None
    } else {
        Some(port)
    }
}

#[tauri::command]
pub fn forwarder_get_local_token(state: tauri::State<'_, ForwarderLocalTokenState>) -> String {
    state.0.clone()
}

fn generate_local_token() -> String {
    #[cfg(unix)]
    {
        if let Ok(mut urandom) = File::open("/dev/urandom") {
            let mut bytes = [0u8; 16];
            if urandom.read_exact(&mut bytes).is_ok() {
                return bytes.iter().map(|b| format!("{b:02x}")).collect();
            }
        }
    }

    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u64(nanos);
    h1.write_u32(std::process::id());
    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(seq);
    h2.write_usize(&seq as *const u64 as usize);
    format!("{:016x}{:016x}", h1.finish(), h2.finish())
}

/// 启动代理服务器（独立线程），端口写入 state 并广播 forwarder-port-changed。
pub fn init_forwarder(app: AppHandle) {
    let local_token = app
        .try_state::<ForwarderLocalTokenState>()
        .map(|s| s.0.clone())
        .unwrap_or_else(generate_local_token);

    std::thread::spawn(move || {
        let server = match tiny_http::Server::http("127.0.0.1:0") {
            Ok(server) => server,
            Err(err) => {
                log::error!("[forwarder] failed to bind 127.0.0.1: {err}");
                return;
            }
        };

        let port = match server.server_addr().to_ip() {
            Some(addr) => addr.port(),
            None => return,
        };

        if let Some(state) = app.try_state::<ForwarderPortState>() {
            state.0.store(port, Ordering::Relaxed);
        }
        let _ = app.emit("forwarder-port-changed", port);
        log::info!("[forwarder] listening on 127.0.0.1:{port}");

        for request in server.incoming_requests() {
            let app = app.clone();
            let token = local_token.clone();
            std::thread::spawn(move || {
                handle_request(request, app, &token);
            });
        }
    });
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (segments[0] & 0xfe00) == 0xfc00
        || (segments[0] & 0xffc0) == 0xfe80
        || (segments[0] & 0xffc0) == 0xfec0
        || ip
            .to_ipv4_mapped()
            .is_some_and(|mapped| !is_public_ipv4(mapped)))
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_ipv4(ip),
        IpAddr::V6(ip) => is_public_ipv6(ip),
    }
}

struct PublicDnsHit {
    at: Instant,
    address: Option<SocketAddr>,
}

static PUBLIC_DNS_CACHE: Mutex<Option<HashMap<String, PublicDnsHit>>> = Mutex::new(None);

fn resolve_public_target(url: &reqwest::Url) -> Option<(String, Option<SocketAddr>)> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    if normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".localdomain")
    {
        return None;
    }
    let port = url.port_or_known_default().unwrap_or(80);
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        return is_public_ip(ip).then_some((normalized, None));
    }

    let now = Instant::now();
    if let Ok(guard) = PUBLIC_DNS_CACHE.lock() {
        if let Some(hit) = guard.as_ref().and_then(|cache| cache.get(&normalized)) {
            if now.saturating_duration_since(hit.at) < Duration::from_secs(60) {
                return Some((normalized.clone(), hit.address));
            }
        }
    }

    let address = match (normalized.as_str(), port).to_socket_addrs() {
        Ok(addresses) => {
            let addresses: Vec<SocketAddr> = addresses.collect();
            if addresses.is_empty() || addresses.iter().any(|address| !is_public_ip(address.ip())) {
                return None;
            }
            addresses.into_iter().next()
        }
        // 解析失败时仍按域名直连。安卓上这次查询经常失败，整段直播会被 403 掉。
        Err(_) => None,
    };
    if let Ok(mut guard) = PUBLIC_DNS_CACHE.lock() {
        guard
            .get_or_insert_with(HashMap::new)
            .insert(normalized.clone(), PublicDnsHit { at: now, address });
    }
    Some((normalized, address))
}

fn handle_request(request: tiny_http::Request, _app: AppHandle, expected_token: &str) {
    let raw_url = request.url().to_string();
    let (req_path, query) = raw_url.split_once('?').unwrap_or((raw_url.as_str(), ""));

    if matches!(request.method(), tiny_http::Method::Options) {
        respond_preflight(request);
        return;
    }

    if req_path == "/local" {
        handle_local_file_request(request, Some(&_app), query, expected_token);
        return;
    }

    let params = parse_query(query);

    let Some(target_url) = params.get("url").cloned().filter(|u| !u.is_empty()) else {
        respond_plain(request, 400, "missing url parameter");
        return;
    };
    let public_only = params.get("publicOnly").is_some_and(|value| value == "1");
    let parsed_target = match reqwest::Url::parse(&target_url) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url,
        _ => {
            respond_plain(request, 400, "target url must use HTTP(S)");
            return;
        }
    };
    let public_resolution = if public_only {
        match resolve_public_target(&parsed_target) {
            Some(resolution) => Some(resolution),
            None => {
                respond_plain(request, 403, "target url is not a public HTTP(S) address");
                return;
            }
        }
    } else {
        None
    };

    let extra_headers: HashMap<String, String> = params
        .get("headers")
        .and_then(|h| serde_json::from_str(h).ok())
        .unwrap_or_default();

    let cache_headers: Vec<(String, String)> = extra_headers
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();

    let proxy = match crate::commands::http_proxy::parse_outbound_proxy(
        params.get("proxy").map(String::as_str),
    ) {
        Ok(proxy) => proxy,
        Err(err) => {
            respond_plain(request, 400, &err);
            return;
        }
    };

    // 后台预取和正在播放的请求共用同一条整首下载，避免两路同时写一个文件。
    if params.get("prefetch").is_some_and(|value| value == "1") {
        if !public_only && crate::commands::stream_cache::is_cached(&parsed_target, &cache_headers)
        {
            respond_plain(request, 204, "already cached");
            return;
        }
        kick_live_download(
            params.get("proxy").cloned(),
            public_resolution.clone(),
            parsed_target,
            extra_headers,
        );
        respond_plain(request, 202, "prefetch started");
        return;
    }

    // 写透缓存：命中则直接从磁盘响应（含 Range），不再访问网络。
    let request = if public_only {
        request
    } else {
        match crate::commands::stream_cache::serve_if_cached(
            request,
            &parsed_target,
            &cache_headers,
        ) {
            Some(request) => request,
            None => return,
        }
    };

    let client = match build_client(proxy, public_resolution.as_ref()) {
        Ok(client) => client,
        Err(err) => {
            respond_plain(request, 500, &err);
            return;
        }
    };

    // 整首还没下完时，也从正在写的文件里给。浏览器暂停读取不会停掉下载。
    let request = if !public_only && matches!(request.method(), tiny_http::Method::Get) {
        let range = request
            .headers()
            .iter()
            .find(|header| header.field.equiv("Range"))
            .map(|header| header.value.as_str().to_string());
        match serve_live_download(
            request,
            params.get("proxy").cloned(),
            public_resolution.clone(),
            parsed_target.clone(),
            extra_headers.clone(),
            &cache_headers,
            range,
        ) {
            None => return,
            Some(request) => request,
        }
    } else {
        request
    };

    let mut upstream = client.get(parsed_target.clone());
    for (key, value) in &extra_headers {
        if is_forbidden_header(key) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            reqwest::header::HeaderName::from_bytes(key.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            upstream = upstream.header(name, val);
        }
    }
    // 透传客户端 Range（音频 seek）
    if let Some(range) = request.headers().iter().find(|h| h.field.equiv("Range")) {
        upstream = upstream.header("Range", range.value.as_str());
    }

    let response = match upstream.send() {
        Ok(response) => response,
        Err(err) => {
            respond_plain(request, 502, &format!("upstream failed: {err}"));
            return;
        }
    };

    let status = response.status().as_u16();
    let content_length = response.content_length();

    // 边转发边落盘，下次同一首歌直接读盘。
    let is_get = matches!(request.method(), tiny_http::Method::Get);
    let covers_whole_file = status == 200
        || (status == 206
            && response
                .headers()
                .get("content-range")
                .and_then(|value| value.to_str().ok())
                .is_some_and(crate::commands::stream_cache::content_range_covers_whole));
    let writer = if public_only {
        None
    } else {
        crate::commands::stream_cache::begin_write(
            &parsed_target,
            &cache_headers,
            response
                .headers()
                .get("content-type")
                .and_then(|value| value.to_str().ok()),
            content_length,
            covers_whole_file,
            is_get,
        )
    };

    // 仅转发客户端播放器关心的响应头
    let forwardable = [
        "content-type",
        "content-range",
        "accept-ranges",
        "last-modified",
        "etag",
        "cache-control",
        "expires",
    ];
    let mut out_headers = Vec::new();
    // 允许页面侧 fetch/XHR（如 hls.js）跨源读取代理响应
    if let Ok(acao) = tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..])
    {
        out_headers.push(acao);
    }
    for (name, value) in response.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if forwardable.contains(&lower.as_str()) {
            if let Ok(header) =
                tiny_http::Header::from_bytes(name.as_str().as_bytes(), value.as_bytes())
            {
                out_headers.push(header);
            }
        }
    }
    let status_ok = matches!(status, 200 | 206);
    let meter = if public_only {
        None
    } else {
        Some(crate::commands::stream_cache::NetworkMeter::new(
            target_url, status_ok,
        ))
    };
    let body = crate::commands::stream_cache::CachedStream::with_meter(response, writer, meter);

    // reqwest blocking Response 实现 Read，作为数据源流式转发
    let tiny_response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        out_headers,
        body,
        content_length.map(|len| len as usize),
        None,
    )
    .with_chunked_threshold(usize::MAX);
    let _ = request.respond(tiny_response);
}

/// 播放请求从正在落盘的整首里读。`None` 表示已经把响应写回浏览器。
fn serve_live_download(
    request: tiny_http::Request,
    proxy_spec: Option<String>,
    resolution: Option<(String, Option<SocketAddr>)>,
    target: reqwest::Url,
    headers: HashMap<String, String>,
    cache_headers: &[(String, String)],
    range: Option<String>,
) -> Option<tiny_http::Request> {
    use crate::commands::stream_cache::{join_live_download, LiveRole};

    let Some(role) = join_live_download(&target, cache_headers) else {
        return Some(request);
    };
    match role {
        LiveRole::Follower(live) => respond_live(request, &live, range.as_deref()),
        LiveRole::Leader(live) => {
            let pumping = live.clone();
            tauri::async_runtime::spawn(async move {
                if pull_live_async(proxy_spec, resolution, target, headers, pumping.clone())
                    .await
                    .is_err()
                {
                    pumping.mark_failed();
                }
            });
            respond_live(request, &live, range.as_deref())
        }
    }
}

fn kick_live_download(
    proxy_spec: Option<String>,
    resolution: Option<(String, Option<SocketAddr>)>,
    target: reqwest::Url,
    headers: HashMap<String, String>,
) {
    let pairs: Vec<(String, String)> = headers
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let Some(crate::commands::stream_cache::LiveRole::Leader(live)) =
        crate::commands::stream_cache::join_live_download(&target, &pairs)
    else {
        return;
    };
    let pumping = live.clone();
    tauri::async_runtime::spawn(async move {
        if pull_live_async(proxy_spec, resolution, target, headers, pumping.clone())
            .await
            .is_err()
        {
            pumping.mark_failed();
        }
    });
}

/// 把整首音频写进缓存文件。某一段超过 12 秒没有新字节就断开，用 Range 从断点续。
/// 阻塞客户端没有分段读超时，所以走异步客户端，总时长不设上限。
async fn pull_live_async(
    proxy_spec: Option<String>,
    resolution: Option<(String, Option<SocketAddr>)>,
    target: reqwest::Url,
    headers: HashMap<String, String>,
    live: std::sync::Arc<crate::commands::stream_cache::LiveDownload>,
) -> Result<(), ()> {
    let proxy =
        crate::commands::http_proxy::parse_outbound_proxy(proxy_spec.as_deref()).map_err(|_| ())?;
    let client = build_async_client(proxy, resolution.as_ref())?;
    let mut offset = live.written();
    let mut total = 0u64;
    let mut ready = false;
    let mut file = None;
    let mut attempts = 0u32;
    while attempts < 6 && !live.is_failed() {
        let response = match send_whole_file_async(&client, &target, &headers, offset).await {
            Ok(response) => response,
            Err(()) => {
                attempts += 1;
                continue;
            }
        };
        let status = response.status().as_u16();
        if !ready {
            if status == 416 && offset > 0 {
                live.set_ready(offset, "application/octet-stream");
                live.mark_finished();
                return Ok(());
            }
            let Some((len, mime)) = whole_audio_info_async(&response) else {
                return Err(());
            };
            if !crate::commands::stream_cache::cacheable_whole_audio(&mime, len) || offset > len {
                return Err(());
            }
            total = len;
            live.set_ready(total, &mime);
            ready = true;
            if offset >= total {
                live.mark_finished();
                return Ok(());
            }
            file = Some(live.open_writer().map_err(|_| ())?);
        } else if status == 416 {
            break;
        }
        let Some(writer) = file.as_mut() else {
            return Err(());
        };
        offset = pull_chunks(response, &live, writer, offset, total).await;
        if offset >= total {
            live.mark_finished();
            return Ok(());
        }
        attempts += 1;
    }
    if live.written() >= total && total > 0 {
        live.mark_finished();
        Ok(())
    } else {
        Err(())
    }
}

fn build_async_client(
    proxy: crate::commands::http_proxy::OutboundProxy,
    public_resolution: Option<&(String, Option<SocketAddr>)>,
) -> Result<reqwest::Client, ()> {
    let mut builder = crate::commands::http_proxy::apply_async_proxy(
        reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_secs(15)),
        proxy,
    );
    if let Some((host, resolved_address)) = public_resolution {
        builder = builder.redirect(reqwest::redirect::Policy::none());
        if let Some(address) = resolved_address {
            builder = builder.resolve(host, *address);
        }
    } else {
        builder = builder.redirect(reqwest::redirect::Policy::limited(10));
    }
    builder.build().map_err(|_| ())
}

async fn send_whole_file_async(
    client: &reqwest::Client,
    target: &reqwest::Url,
    headers: &HashMap<String, String>,
    offset: u64,
) -> Result<reqwest::Response, ()> {
    let mut upstream = client.get(target.clone());
    for (key, value) in headers {
        if is_forbidden_header(key) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            reqwest::header::HeaderName::from_bytes(key.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            upstream = upstream.header(name, val);
        }
    }
    if offset > 0 {
        upstream = upstream.header("Range", format!("bytes={offset}-"));
    }
    tokio::time::timeout(Duration::from_secs(20), upstream.send())
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

fn whole_audio_info_async(response: &reqwest::Response) -> Option<(u64, String)> {
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let status = response.status().as_u16();
    let total = if status == 200 {
        response.content_length()?
    } else if status == 206 {
        let header = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)?
            .to_str()
            .ok()?;
        header.rsplit('/').next()?.trim().parse().ok()?
    } else {
        return None;
    };
    Some((total, mime))
}

/// 把这一段响应写进文件。返回写到的位置。超时或读失败时停在当前位置，交给外层续下。
async fn pull_chunks(
    mut response: reqwest::Response,
    live: &std::sync::Arc<crate::commands::stream_cache::LiveDownload>,
    file: &mut std::fs::File,
    mut offset: u64,
    total: u64,
) -> u64 {
    if response.status().as_u16() == 200 && offset > 0 {
        let mut skipped = 0u64;
        while skipped < offset && !live.is_failed() {
            let bytes = match next_chunk(&mut response).await {
                Some(bytes) => bytes,
                None => return offset,
            };
            let need = (offset - skipped) as usize;
            if bytes.len() <= need {
                skipped += bytes.len() as u64;
                continue;
            }
            let rest = &bytes[need..];
            let take = rest.len().min((total - offset) as usize);
            if take == 0 || live.append(file, &rest[..take]).is_err() {
                return offset;
            }
            offset += take as u64;
            skipped = offset;
        }
    }
    while offset < total && !live.is_failed() {
        let bytes = match next_chunk(&mut response).await {
            Some(bytes) => bytes,
            None => break,
        };
        let take = bytes.len().min((total - offset) as usize);
        if take == 0 {
            break;
        }
        if live.append(file, &bytes[..take]).is_err() {
            break;
        }
        offset += take as u64;
    }
    offset
}

async fn next_chunk(response: &mut reqwest::Response) -> Option<Vec<u8>> {
    match tokio::time::timeout(Duration::from_secs(12), response.chunk()).await {
        Ok(Ok(Some(bytes))) if !bytes.is_empty() => Some(bytes.to_vec()),
        _ => None,
    }
}

/// 已经把响应交给浏览器时返回 `None`。还不能从文件读时把请求交还。
fn respond_live(
    request: tiny_http::Request,
    live: &std::sync::Arc<crate::commands::stream_cache::LiveDownload>,
    range: Option<&str>,
) -> Option<tiny_http::Request> {
    if !live.wait_ready(Duration::from_secs(20)) {
        // 头还没到，或上游不是整首音频。停掉这条下载，把请求交回原来的转发。
        live.mark_failed();
        return Some(request);
    }
    let total = live.total();
    if total == 0 {
        return Some(request);
    }
    let parsed = match range {
        Some(value) => parse_byte_range(value, total),
        None => ParsedByteRange::Full,
    };
    // 拖到文件还没写到的位置时，这一次直接向上游要这一段，整首下载继续在后台写。
    if let ParsedByteRange::Single { start, .. } = parsed {
        if start > live.written() {
            return Some(request);
        }
    }
    if parsed == ParsedByteRange::Unsatisfiable {
        let mut headers = Vec::new();
        push_header(&mut headers, "Access-Control-Allow-Origin", "*");
        push_header(&mut headers, "Accept-Ranges", "bytes");
        push_header(&mut headers, "Content-Range", &format!("bytes */{total}"));
        let response = tiny_http::Response::new(
            tiny_http::StatusCode(416),
            headers,
            std::io::empty(),
            Some(0),
            None,
        )
        .with_chunked_threshold(usize::MAX);
        let _ = request.respond(response);
        return None;
    }
    let (status, start, slice_len, content_range) = match parsed {
        ParsedByteRange::Single { start, end } => {
            let len = end - start + 1;
            (
                206u16,
                start,
                len,
                Some(format!("bytes {start}-{end}/{total}")),
            )
        }
        ParsedByteRange::Full | ParsedByteRange::Unsatisfiable => (200u16, 0, total, None),
    };
    let Ok(reader) = live.open_reader(start, start + slice_len) else {
        live.mark_failed();
        return Some(request);
    };
    let mut headers = Vec::new();
    push_header(&mut headers, "Access-Control-Allow-Origin", "*");
    push_header(
        &mut headers,
        "Access-Control-Expose-Headers",
        "Content-Range, Accept-Ranges, Content-Length",
    );
    push_header(&mut headers, "Accept-Ranges", "bytes");
    push_header(&mut headers, "Content-Type", &live.mime());
    if let Some(value) = content_range {
        push_header(&mut headers, "Content-Range", &value);
    }
    let response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        headers,
        reader,
        usize::try_from(slice_len).ok(),
        None,
    )
    .with_chunked_threshold(usize::MAX);
    let _ = request.respond(response);
    None
}

fn build_client(
    proxy: crate::commands::http_proxy::OutboundProxy,
    public_resolution: Option<&(String, Option<SocketAddr>)>,
) -> Result<reqwest::blocking::Client, String> {
    let mut client_builder = crate::commands::http_proxy::apply_blocking_proxy(
        reqwest::blocking::Client::builder()
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_secs(15)),
        proxy,
    );
    if let Some((host, resolved_address)) = public_resolution {
        client_builder = client_builder.redirect(reqwest::redirect::Policy::none());
        if let Some(address) = resolved_address {
            // 将校验过的 DNS 结果固定到实际连接，阻止校验后 DNS rebinding。
            client_builder = client_builder.resolve(host, *address);
        }
    } else {
        // 插件音源保留原有局域网与有限重定向能力。
        client_builder = client_builder.redirect(reqwest::redirect::Policy::limited(10));
    }
    client_builder
        .build()
        .map_err(|err| format!("client build failed: {err}"))
}

/// 发送纯文本响应（Request::respond 按值消费，故这里取所有权）
fn respond_plain(request: tiny_http::Request, status: u16, message: &str) {
    let mut response =
        tiny_http::Response::from_string(message).with_status_code(tiny_http::StatusCode(status));
    // 错误响应同样允许跨源读取，便于页面侧 fetch 拿到状态码
    if let Ok(acao) = tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..])
    {
        response = response.with_header(acao);
    }
    let _ = request.respond(response);
}

/// 这些头由底层 HTTP 栈管理，透传会破坏请求
fn is_forbidden_header(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "host" | "content-length" | "connection" | "transfer-encoding" | "range"
    )
}

/// 解析 x-www-form-urlencoded query（'+' 视为空格）
fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        map.insert(percent_decode(key), percent_decode(value));
    }
    map
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                match (hi, lo) {
                    (Some(h), Some(l)) => {
                        out.push((h * 16 + l) as u8);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn respond_preflight(request: tiny_http::Request) {
    let mut response = tiny_http::Response::empty(tiny_http::StatusCode(204));
    for (name, value) in [
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
        ("Access-Control-Allow-Headers", "Range"),
        (
            "Access-Control-Expose-Headers",
            "Content-Range, Accept-Ranges, Content-Length",
        ),
    ] {
        if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    let _ = request.respond(response);
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn audio_mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "mp3" => Some("audio/mpeg"),
        "m4a" | "mp4" | "m4b" | "m4s" => Some("audio/mp4"),
        "flac" => Some("audio/flac"),
        "wav" => Some("audio/wav"),
        "ogg" => Some("audio/ogg"),
        "opus" => Some("audio/opus"),
        "aac" => Some("audio/aac"),
        "wma" => Some("audio/x-ms-wma"),
        "ape" => Some("audio/x-ape"),
        "alac" => Some("audio/alac"),
        "aiff" | "aif" => Some("audio/aiff"),
        "webm" => Some("audio/webm"),
        "caf" => Some("audio/x-caf"),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ParsedByteRange {
    Full,
    Single { start: u64, end: u64 },
    Unsatisfiable,
}

pub(crate) fn parse_byte_range(header_value: &str, file_len: u64) -> ParsedByteRange {
    let trimmed = header_value.trim();
    let Some(prefix_rest) = trimmed
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("bytes="))
    else {
        return ParsedByteRange::Full;
    };
    let _ = prefix_rest;
    let spec = trimmed[6..].trim();
    // 仅处理单个字节段，多段 Range 按 RFC 回退完整 200 响应
    if spec.is_empty() || spec.contains(',') {
        return ParsedByteRange::Full;
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return ParsedByteRange::Full;
    };
    let start_str = start_raw.trim();
    let end_str = end_raw.trim();

    if start_str.is_empty() {
        let Ok(suffix) = end_str.parse::<u64>() else {
            return ParsedByteRange::Full;
        };
        if suffix == 0 || file_len == 0 {
            return ParsedByteRange::Unsatisfiable;
        }
        let start = file_len.saturating_sub(suffix);
        return ParsedByteRange::Single {
            start,
            end: file_len - 1,
        };
    }

    let Ok(start) = start_str.parse::<u64>() else {
        return ParsedByteRange::Full;
    };
    if start >= file_len {
        return ParsedByteRange::Unsatisfiable;
    }
    if end_str.is_empty() {
        return ParsedByteRange::Single {
            start,
            end: file_len - 1,
        };
    }
    let Ok(raw_end) = end_str.parse::<u64>() else {
        return ParsedByteRange::Full;
    };
    if raw_end < start {
        return ParsedByteRange::Full;
    }
    ParsedByteRange::Single {
        start,
        end: raw_end.min(file_len - 1),
    }
}

pub(crate) fn push_header(headers: &mut Vec<tiny_http::Header>, name: &str, value: &str) {
    if let Ok(header) = tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()) {
        headers.push(header);
    }
}

fn normalize_local_path_input(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("file://") {
        let stripped = rest.strip_prefix("localhost").unwrap_or(rest);
        let decoded = percent_decode(stripped);
        let bytes = decoded.as_bytes();
        // Windows file:///C:/... 去掉盘符前多余的 '/'
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            return decoded[1..].to_string();
        }
        return decoded;
    }
    raw.to_string()
}

#[cfg(mobile)]
fn detect_audio_mime_from_magic(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"ID3") {
        return Some("audio/mpeg");
    }
    if bytes.starts_with(b"fLaC") {
        return Some("audio/flac");
    }
    if bytes.starts_with(b"OggS") {
        return Some("audio/ogg");
    }
    if bytes.starts_with(b"MAC ") {
        return Some("audio/x-ape");
    }
    if bytes.starts_with(b"\x30\x26\xb2\x75\x8e\x66\xcf\x11") {
        return Some("audio/x-ms-wma");
    }
    if bytes.starts_with(b"\x1a\x45\xdf\xa3") {
        return Some("audio/webm");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return Some("audio/wav");
    }
    if bytes.len() >= 12
        && &bytes[0..4] == b"FORM"
        && (&bytes[8..12] == b"AIFF" || &bytes[8..12] == b"AIFC")
    {
        return Some("audio/aiff");
    }
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        return Some("audio/mp4");
    }
    if bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0 {
        return if (bytes[1] & 0x06) == 0 {
            Some("audio/aac")
        } else {
            Some("audio/mpeg")
        };
    }
    None
}

fn open_local_audio_file(
    app: Option<&AppHandle>,
    raw_path: &str,
) -> Result<(File, &'static str), (u16, String)> {
    #[cfg(mobile)]
    if raw_path.starts_with("content:") {
        use tauri_plugin_fs::{FilePath, FsExt, OpenOptions as PluginOpenOptions};

        let app = app.ok_or_else(|| (500u16, "app handle unavailable".to_string()))?;
        let parsed: FilePath = raw_path
            .parse()
            .map_err(|e| (400u16, format!("invalid content uri: {e}")))?;
        let mut opts = PluginOpenOptions::new();
        opts.read(true);
        let mut file = app.fs().open(parsed, opts).map_err(|err| {
            let status = if err.kind() == std::io::ErrorKind::NotFound {
                404
            } else {
                500
            };
            (status, format!("failed to open content uri: {err}"))
        })?;
        let mut magic = [0u8; 64];
        let n = file
            .read(&mut magic)
            .map_err(|err| (500u16, format!("failed to probe content uri: {err}")))?;
        file.seek(SeekFrom::Start(0))
            .map_err(|err| (500u16, format!("failed to seek content uri: {err}")))?;
        let mime = detect_audio_mime_from_magic(&magic[..n])
            .or_else(|| audio_mime_for_path(Path::new(raw_path)))
            .ok_or_else(|| (403u16, "unsupported audio file type".to_string()))?;
        return Ok((file, mime));
    }

    #[cfg(not(mobile))]
    let _ = app;

    let normalized = normalize_local_path_input(raw_path);
    let path = Path::new(&normalized);
    let mime = audio_mime_for_path(path)
        .ok_or_else(|| (403u16, "unsupported audio file type".to_string()))?;

    let file = File::open(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            (404u16, "file not found".to_string())
        } else {
            (500u16, format!("failed to open file: {err}"))
        }
    })?;
    Ok((file, mime))
}

fn handle_local_file_request(
    request: tiny_http::Request,
    app: Option<&AppHandle>,
    query: &str,
    expected_token: &str,
) {
    let is_head = match request.method() {
        tiny_http::Method::Get => false,
        tiny_http::Method::Head => true,
        _ => {
            respond_plain(request, 405, "method not allowed");
            return;
        }
    };

    let params = parse_query(query);
    let Some(token) = params.get("token").filter(|t| !t.is_empty()) else {
        respond_plain(request, 403, "missing token");
        return;
    };
    if expected_token.is_empty() || !constant_time_eq(token.as_bytes(), expected_token.as_bytes()) {
        respond_plain(request, 403, "invalid token");
        return;
    }

    let Some(raw_path) = params.get("path").filter(|p| !p.is_empty()) else {
        respond_plain(request, 400, "missing path parameter");
        return;
    };

    let (mut file, mime) = match open_local_audio_file(app, raw_path) {
        Ok(opened) => opened,
        Err((status, msg)) => {
            respond_plain(request, status, &msg);
            return;
        }
    };

    let metadata = match file.metadata() {
        Ok(meta) => meta,
        Err(err) => {
            respond_plain(request, 500, &format!("failed to read metadata: {err}"));
            return;
        }
    };
    if !raw_path.starts_with("content:") && !metadata.is_file() {
        respond_plain(request, 403, "target path is not a file");
        return;
    }
    let file_len = metadata.len();

    let range_header = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string());
    let parsed_range = match range_header.as_deref() {
        Some(value) => parse_byte_range(value, file_len),
        None => ParsedByteRange::Full,
    };

    if parsed_range == ParsedByteRange::Unsatisfiable {
        let mut headers = Vec::new();
        push_header(&mut headers, "Access-Control-Allow-Origin", "*");
        push_header(&mut headers, "Accept-Ranges", "bytes");
        push_header(
            &mut headers,
            "Content-Range",
            &format!("bytes */{file_len}"),
        );
        let resp = tiny_http::Response::new(
            tiny_http::StatusCode(416),
            headers,
            std::io::empty(),
            Some(0),
            None,
        )
        .with_chunked_threshold(usize::MAX);
        let _ = request.respond(resp);
        return;
    }

    let (status, start, slice_len, content_range) = match parsed_range {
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
    if let Some(cr) = content_range {
        push_header(&mut headers, "Content-Range", &cr);
    }

    if is_head {
        let resp = tiny_http::Response::new(
            tiny_http::StatusCode(status),
            headers,
            std::io::empty(),
            usize::try_from(slice_len).ok(),
            None,
        )
        .with_chunked_threshold(usize::MAX);
        let _ = request.respond(resp);
        return;
    }

    if start > 0 {
        if let Err(err) = file.seek(SeekFrom::Start(start)) {
            respond_plain(request, 500, &format!("failed to seek file: {err}"));
            return;
        }
    }

    let reader = BufReader::with_capacity(64 * 1024, file.take(slice_len));
    let tiny_response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        headers,
        reader,
        usize::try_from(slice_len).ok(),
        None,
    )
    .with_chunked_threshold(usize::MAX);
    let _ = request.respond(tiny_response);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn parse_byte_range_handles_standard_and_edge_cases() {
        assert_eq!(
            parse_byte_range("bytes=0-9", 100),
            ParsedByteRange::Single { start: 0, end: 9 }
        );
        assert_eq!(
            parse_byte_range("bytes=25-", 100),
            ParsedByteRange::Single { start: 25, end: 99 }
        );
        assert_eq!(
            parse_byte_range("bytes=-16", 100),
            ParsedByteRange::Single { start: 84, end: 99 }
        );
        assert_eq!(
            parse_byte_range("bytes=50-500", 100),
            ParsedByteRange::Single { start: 50, end: 99 }
        );
        assert_eq!(
            parse_byte_range("bytes=100-", 100),
            ParsedByteRange::Unsatisfiable
        );
        assert_eq!(
            parse_byte_range("bytes=-0", 100),
            ParsedByteRange::Unsatisfiable
        );
        assert_eq!(
            parse_byte_range("bytes=0-0", 0),
            ParsedByteRange::Unsatisfiable
        );
        assert_eq!(
            parse_byte_range("bytes=0-1, 4-5", 100),
            ParsedByteRange::Full
        );
        assert_eq!(parse_byte_range("items=0-5", 100), ParsedByteRange::Full);
    }

    #[test]
    fn audio_mime_whitelist_allows_audio_and_rejects_other_files() {
        assert_eq!(
            audio_mime_for_path(Path::new("/tmp/song.MP3")),
            Some("audio/mpeg")
        );
        assert_eq!(
            audio_mime_for_path(Path::new("a/b/c.flac")),
            Some("audio/flac")
        );
        assert_eq!(
            audio_mime_for_path(Path::new("track.m4a")),
            Some("audio/mp4")
        );
        assert_eq!(audio_mime_for_path(Path::new("secret.json")), None);
        assert_eq!(audio_mime_for_path(Path::new("keystore.jks")), None);
    }

    #[test]
    fn local_file_endpoint_serves_range_206_and_enforces_token() {
        let server = tiny_http::Server::http("127.0.0.1:0").expect("bind test server");
        let port = server.server_addr().to_ip().unwrap().port();
        let token = "test-secret-token";

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_audio = std::env::temp_dir().join(format!("anhe_range_test_{unique}.mp3"));
        let temp_large = std::env::temp_dir().join(format!("anhe_range_large_{unique}.mp3"));
        let temp_txt = std::env::temp_dir().join(format!("anhe_range_test_{unique}.txt"));
        let large_bytes = vec![0x41u8; 40_000];
        {
            let mut f = File::create(&temp_audio).expect("create temp audio");
            f.write_all(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
                .expect("write test bytes");
            let mut lf = File::create(&temp_large).expect("create large audio");
            lf.write_all(&large_bytes).expect("write large bytes");
            let mut txt = File::create(&temp_txt).expect("create temp txt");
            txt.write_all(b"secret").expect("write txt");
        }

        let server_thread = std::thread::spawn(move || {
            for _ in 0..6 {
                if let Ok(req) = server.recv() {
                    let raw_url = req.url().to_string();
                    let query = raw_url
                        .split_once('?')
                        .map(|(_, q)| q)
                        .unwrap_or("")
                        .to_string();
                    handle_local_file_request(req, None, &query, token);
                }
            }
        });

        let client = reqwest::blocking::Client::new();
        let audio_str = temp_audio.to_string_lossy().to_string();
        let large_str = temp_large.to_string_lossy().to_string();
        let txt_str = temp_txt.to_string_lossy().to_string();

        // 1. 错误 token 被拒绝
        let r_bad_token = client
            .get(format!("http://127.0.0.1:{port}/local"))
            .query(&[("path", audio_str.as_str()), ("token", "wrong")])
            .send()
            .expect("send bad token");
        assert_eq!(r_bad_token.status().as_u16(), 403);

        // 2. 非音频扩展名被拒绝
        let r_bad_ext = client
            .get(format!("http://127.0.0.1:{port}/local"))
            .query(&[("path", txt_str.as_str()), ("token", token)])
            .send()
            .expect("send bad ext");
        assert_eq!(r_bad_ext.status().as_u16(), 403);

        // 3. Range 请求返回 206 及准确字节切片
        let r_range = client
            .get(format!("http://127.0.0.1:{port}/local"))
            .query(&[("path", audio_str.as_str()), ("token", token)])
            .header("Range", "bytes=10-19")
            .send()
            .expect("send range");
        assert_eq!(r_range.status().as_u16(), 206);
        assert_eq!(
            r_range
                .headers()
                .get("accept-ranges")
                .and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            r_range
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes 10-19/36")
        );
        assert_eq!(
            r_range
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("audio/mpeg")
        );
        assert_eq!(r_range.bytes().expect("range body").as_ref(), b"ABCDEFGHIJ");

        // 4. 越界 Range 返回 416
        let r_oob = client
            .get(format!("http://127.0.0.1:{port}/local"))
            .query(&[("path", audio_str.as_str()), ("token", token)])
            .header("Range", "bytes=100-120")
            .send()
            .expect("send oob range");
        assert_eq!(r_oob.status().as_u16(), 416);

        // 5. HEAD 请求返回期望头与状态码
        let r_head = client
            .head(format!("http://127.0.0.1:{port}/local"))
            .query(&[("path", audio_str.as_str()), ("token", token)])
            .header("Range", "bytes=0-3")
            .send()
            .expect("send head");
        assert_eq!(r_head.status().as_u16(), 206);
        assert_eq!(
            r_head
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok()),
            Some("bytes 0-3/36")
        );
        assert_eq!(
            r_head
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok()),
            Some("4")
        );
        assert_eq!(r_head.bytes().expect("head body").len(), 0);

        // 6. 大于 32KB 的文件仍应返回 Content-Length 而非 chunked
        let r_large = client
            .get(format!("http://127.0.0.1:{port}/local"))
            .query(&[("path", large_str.as_str()), ("token", token)])
            .header("Range", "bytes=0-")
            .send()
            .expect("send large range");
        assert_eq!(r_large.status().as_u16(), 206);
        assert_eq!(
            r_large
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok()),
            Some("40000")
        );
        assert_eq!(r_large.headers().get("transfer-encoding"), None);
        assert_eq!(r_large.bytes().expect("large body").len(), 40_000);

        server_thread.join().expect("server thread join");
        let _ = std::fs::remove_file(&temp_audio);
        let _ = std::fs::remove_file(&temp_large);
        let _ = std::fs::remove_file(&temp_txt);
    }

    #[test]
    fn live_download_resumes_after_the_upstream_stops_sending() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        crate::commands::stream_cache::ensure_test_root();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let accept_wait = |listener: &TcpListener| {
                let started = std::time::Instant::now();
                loop {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            stream.set_nonblocking(false).unwrap();
                            return stream;
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            if started.elapsed() > std::time::Duration::from_secs(25) {
                                panic!("timed out waiting for connection");
                            }
                            std::thread::sleep(std::time::Duration::from_millis(20));
                        }
                        Err(err) => panic!("{err}"),
                    }
                }
            };
            let read_headers = |stream: &mut std::net::TcpStream| {
                let mut buf = Vec::new();
                let mut byte = [0u8; 1];
                while !buf.windows(4).any(|window| window == b"\r\n\r\n") {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        break;
                    }
                    buf.push(byte[0]);
                }
                String::from_utf8_lossy(&buf).to_ascii_lowercase()
            };

            let mut first = accept_wait(&listener);
            let _ = read_headers(&mut first);
            first
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nContent-Length: 16\r\nConnection: close\r\n\r\nabcdefgh",
                )
                .unwrap();
            first.flush().unwrap();
            std::thread::sleep(std::time::Duration::from_secs(14));
            drop(first);

            let mut second = accept_wait(&listener);
            let request = read_headers(&mut second);
            assert!(request.contains("range: bytes=8-"), "{request}");
            second
                .write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mpeg\r\nContent-Range: bytes 8-15/16\r\nContent-Length: 8\r\nConnection: close\r\n\r\nijklmnop",
                )
                .unwrap();
            second.flush().unwrap();
        });

        let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/stall.mp3")).unwrap();
        let headers: Vec<(String, String)> = Vec::new();
        let live = match crate::commands::stream_cache::join_live_download(&url, &headers).unwrap()
        {
            crate::commands::stream_cache::LiveRole::Leader(live) => live,
            crate::commands::stream_cache::LiveRole::Follower(_) => panic!("expected leader"),
        };
        let result = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(pull_live_async(
                Some("direct".to_string()),
                None,
                url,
                HashMap::new(),
                live.clone(),
            ));
        assert!(
            result.is_ok(),
            "download should finish after the stalled body resumes"
        );
        let mut reader = live.open_reader(0, 16).unwrap();
        let mut got = Vec::new();
        reader.read_to_end(&mut got).unwrap();
        assert_eq!(got, b"abcdefghijklmnop");
        server.join().unwrap();
    }
}
