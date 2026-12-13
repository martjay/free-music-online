#![cfg_attr(target_os = "android", allow(dead_code, unused_imports))]
//! 网易云账号：登录窗口与带 Cookie 的请求
//!
//! 登录窗口与主窗口共用同一个 WebView2 profile，Cookie 由 WebView2 加密持久化。
//! MUSIC_U 只在本模块内读取并拼进请求头，从不返回给前端；
//! weapi 加密与业务编排在前端完成（src/infra/neteaseAccount/common）。

use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::webview::{Cookie, NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LOGIN_WINDOW_LABEL: &str = "netease-login";
const LOGIN_URL: &str = "https://music.163.com/#/login";
/// 网易云桌面页顶栏是固定宽度。窗口更宽时内容能完整落下；更窄时按宽度缩小，避免顶栏冲出窗口。
/// 滚动条尺寸与主窗口一致（6px、圆角 2px），颜色按这个白底页面取深色。
const LOGIN_PAGE_SCRIPT: &str = r#"
(function () {
  var host = location.hostname || '';
  if (host !== 'music.163.com' && !host.endsWith('.music.163.com')) return;

  var css = [
    'html,body{scrollbar-width:thin !important;scrollbar-color:rgba(0,0,0,.35) transparent !important}',
    '::-webkit-scrollbar{width:6px !important;height:6px !important}',
    '::-webkit-scrollbar-button{display:none !important;width:0 !important;height:0 !important}',
    '::-webkit-scrollbar-track{background:transparent !important}',
    '::-webkit-scrollbar-thumb{background:rgba(0,0,0,.35) !important;border-radius:2px !important}',
    '::-webkit-scrollbar-thumb:hover{background:rgba(0,0,0,.5) !important}',
    '::-webkit-scrollbar-corner{background:transparent !important}'
  ].join('');

  function fit() {
    var root = document.documentElement;
    root.style.zoom = '1';
    var view = root.clientWidth;
    var page = Math.max(root.scrollWidth, document.body ? document.body.scrollWidth : 0);
    if (view > 0 && page > view + 1) {
      root.style.zoom = String(Math.max(0.72, view / page));
    } else {
      root.style.zoom = '';
    }
  }

  function mount() {
    if (!document.getElementById('anhe-netease-login')) {
      var style = document.createElement('style');
      style.id = 'anhe-netease-login';
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    }
    if (window.top === window) fit();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
  window.addEventListener('load', function () {
    if (window.top === window) fit();
  });
  window.addEventListener('resize', function () {
    if (window.top === window) fit();
  });
})();
"#;
const NETEASE_ORIGIN: &str = "https://music.163.com";
const NETEASE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const LOGIN_POLL_INTERVAL: Duration = Duration::from_millis(1500);

/// 登录窗口内允许加载的站点：网易系 + 第三方登录（QQ / 微信 / 微博 / Apple）
const LOGIN_ALLOWED_DOMAINS: &[&str] = &[
    "163.com",
    "126.com",
    "netease.com",
    "qq.com",
    "weibo.com",
    "sina.com.cn",
    "apple.com",
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseSession {
    logged_in: bool,
    csrf: String,
    login_window_open: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum NeteaseMethod {
    Get,
    Post,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseResponse {
    status_code: u16,
    body: String,
}

fn is_login_allowed(url: &Url) -> bool {
    if url.scheme() != "https" && url.scheme() != "http" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    LOGIN_ALLOWED_DOMAINS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// 远程页面给出的链接只允许 http/https 交给系统浏览器，防止唤起任意协议处理程序
fn open_external_safely(url: &Url) {
    if url.scheme() == "https" || url.scheme() == "http" {
        let _ = open::that_detached(url.as_str());
    }
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct SavedNeteaseLogin {
    music_u: String,
    csrf: String,
}

fn login_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    Ok(dir.join("netease-login.json"))
}

fn load_saved_login(app: &AppHandle) -> SavedNeteaseLogin {
    let Ok(path) = login_file(app) else {
        return SavedNeteaseLogin::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return SavedNeteaseLogin::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_saved_login(app: &AppHandle, saved: &SavedNeteaseLogin) -> Result<(), String> {
    let path = login_file(app)?;
    let raw = serde_json::to_string(saved).map_err(|err| err.to_string())?;
    std::fs::write(path, raw).map_err(|err| err.to_string())
}

fn remember_cookie_pair(app: &AppHandle, name: &str, value: &str) {
    if value.is_empty() || (name != "MUSIC_U" && name != "__csrf") {
        return;
    }
    let mut saved = load_saved_login(app);
    if name == "MUSIC_U" {
        saved.music_u = value.to_string();
    } else {
        saved.csrf = value.to_string();
    }
    let _ = save_saved_login(app, &saved);
}

fn remember_cookie_header(app: &AppHandle, header: &str) {
    for part in header.split(';') {
        let Some((name, value)) = part.trim().split_once('=') else {
            continue;
        };
        remember_cookie_pair(app, name.trim(), value.trim());
    }
}

#[cfg(target_os = "android")]
fn saved_login_cookies(saved: &SavedNeteaseLogin) -> Vec<Cookie<'static>> {
    let mut cookies = Vec::new();
    if !saved.music_u.is_empty() {
        cookies.push(Cookie::new("MUSIC_U", saved.music_u.clone()));
    }
    if !saved.csrf.is_empty() {
        cookies.push(Cookie::new("__csrf", saved.csrf.clone()));
    }
    cookies
}

/// 读取 music.163.com 的 Cookie。
/// WebView2 的 Cookie 读取在同步上下文会死锁，必须放到独立线程（见 wry#583）。
/// 安卓 WebView 的 Cookie 接口会直接把进程打崩，登录结果改存在应用数据里。
async fn read_cookies(app: &AppHandle) -> Result<Vec<Cookie<'static>>, String> {
    #[cfg(target_os = "android")]
    {
        return Ok(saved_login_cookies(&load_saved_login(app)));
    }
    #[cfg(not(target_os = "android"))]
    {
        let window = main_window(app)?;
        let url = Url::parse(NETEASE_ORIGIN).map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || window.cookies_for_url(url))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }
}

fn cookie_value<'a>(cookies: &'a [Cookie<'static>], name: &str) -> Option<&'a str> {
    cookies
        .iter()
        .find(|c| c.name() == name && !c.value().is_empty())
        .map(|c| c.value())
}

fn is_logged_in(cookies: &[Cookie<'static>]) -> bool {
    cookie_value(cookies, "MUSIC_U").is_some()
}

/// 按主窗口所在屏幕的可用区域收缩登录窗口，避免小屏幕上超出屏幕
fn login_window_size(app: &AppHandle) -> (f64, f64) {
    // 顶栏约 1100px，再留出滚动条和边距，默认才能把「创作者中心」放进窗口。
    let (mut width, mut height) = (1280.0_f64, 840.0_f64);
    if let Ok(Some(monitor)) =
        main_window(app).and_then(|w| w.current_monitor().map_err(|e| e.to_string()))
    {
        let scale = monitor.scale_factor();
        let area = monitor.work_area().size;
        width = width.min(area.width as f64 / scale - 48.0).max(480.0);
        height = height.min(area.height as f64 / scale - 64.0).max(420.0);
    }
    (width, height)
}
#[tauri::command]
pub async fn netease_login_open(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        Err("netease login is unavailable on android".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
            let _ = window.show();
            let _ = window.set_focus();
            return Ok(());
        }

        let url = Url::parse(LOGIN_URL).map_err(|e| e.to_string())?;
        let (width, height) = login_window_size(&app);
        // 必须和 tauri.conf 里其它窗口的 additionalBrowserArgs 一致。
        // 同一用户数据目录下浏览器参数不同，WebView2 会以 0x8007139F 拒绝创建。
        let browser_args = app
            .config()
            .app
            .windows
            .iter()
            .find_map(|window| window.additional_browser_args.clone());

        let mut login_window =
            WebviewWindowBuilder::new(&app, LOGIN_WINDOW_LABEL, WebviewUrl::External(url))
                .title("网易云音乐账号登录")
                .initialization_script(LOGIN_PAGE_SCRIPT)
                .on_page_load(|window, payload| {
                    // 文档创建时注入的样式会被页面后到的样式盖住，加载完再写一次。
                    if payload.event() == PageLoadEvent::Finished
                        && payload.url().host_str() == Some("music.163.com")
                    {
                        let _ = window.eval(LOGIN_PAGE_SCRIPT);
                    }
                })
                .inner_size(width, height)
                .min_inner_size(480.0, 420.0)
                .resizable(true)
                .center()
                .focused(true)
                .on_navigation(|url| {
                    if is_login_allowed(url) {
                        return true;
                    }
                    open_external_safely(url);
                    false
                })
                // 第三方登录（QQ/微信）依赖 window.open 弹窗：白名单内放行，其余交给系统浏览器
                .on_new_window(|url, _features| {
                    if is_login_allowed(&url) {
                        NewWindowResponse::Allow
                    } else {
                        open_external_safely(&url);
                        NewWindowResponse::Deny
                    }
                });
        if let Some(args) = browser_args.filter(|args| !args.is_empty()) {
            login_window = login_window.additional_browser_args(&args);
        }
        // 必须和 tauri.conf 的 scrollBarStyle 相同，否则和浏览器参数一样建不出窗口。
        #[cfg(windows)]
        {
            login_window = login_window
                .scroll_bar_style(tauri::webview::ScrollBarStyle::FluentOverlay);
        }
        login_window.build().map_err(|e| e.to_string())?;

        Ok(())
    }
}

/// 等待登录：检测到 MUSIC_U 返回 true，用户关闭登录窗口返回 false。
/// 轮询放在 Rust 侧，避免登录窗口遮住主窗口时页面计时器被节流。
#[tauri::command]
pub async fn netease_login_wait(app: AppHandle) -> Result<bool, String> {
    loop {
        if app.get_webview_window(LOGIN_WINDOW_LABEL).is_none() {
            return Ok(false);
        }
        if let Ok(cookies) = read_cookies(&app).await {
            if is_logged_in(&cookies) {
                return Ok(true);
            }
        }
        tokio::time::sleep(LOGIN_POLL_INTERVAL).await;
    }
}

#[tauri::command]
pub fn netease_login_close(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn netease_session(app: AppHandle) -> Result<NeteaseSession, String> {
    let cookies = read_cookies(&app).await?;
    Ok(NeteaseSession {
        logged_in: is_logged_in(&cookies),
        csrf: cookie_value(&cookies, "__csrf")
            .unwrap_or_default()
            .to_string(),
        login_window_open: app.get_webview_window(LOGIN_WINDOW_LABEL).is_some(),
    })
}

/// 携带账号 Cookie 请求 music.163.com。只接受站内路径，防止被当作任意 URL 的带凭据代理。
#[tauri::command]
pub async fn netease_request(
    app: AppHandle,
    method: NeteaseMethod,
    path: String,
    body: Option<String>,
) -> Result<NeteaseResponse, String> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') {
        return Err("invalid path".to_string());
    }
    let url = Url::parse(NETEASE_ORIGIN)
        .and_then(|base| base.join(&path))
        .map_err(|e| e.to_string())?;
    if url.scheme() != "https" || url.host_str() != Some("music.163.com") {
        return Err("invalid path".to_string());
    }

    let cookies = read_cookies(&app).await?;
    let cookie_header = cookies
        .iter()
        .map(|c| format!("{}={}", c.name(), c.value()))
        .collect::<Vec<_>>()
        .join("; ");

    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;

    let mut req = match method {
        NeteaseMethod::Get => client.get(url),
        NeteaseMethod::Post => client
            .post(url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Origin", NETEASE_ORIGIN)
            .body(body.unwrap_or_default()),
    };
    req = req
        .header("Referer", format!("{NETEASE_ORIGIN}/"))
        .header("User-Agent", NETEASE_UA);
    if !cookie_header.is_empty() {
        req = req.header("Cookie", cookie_header);
    }

    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status_code = resp.status().as_u16();
    for value in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        if let Ok(text) = value.to_str() {
            remember_cookie_header(&app, text);
        }
    }
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&body) {
        if let Some(cookie) = value.get("cookie").and_then(|item| item.as_str()) {
            remember_cookie_header(&app, cookie);
        }
    }
    Ok(NeteaseResponse { status_code, body })
}

#[derive(Serialize)]
pub(crate) struct QrMatrix {
    size: usize,
    modules: String,
}

/// 把网易云扫码登录地址画成二维码矩阵。只接受这个登录地址，避免被拿去生成任意内容。
#[tauri::command]
pub fn netease_login_qr(text: String) -> Result<QrMatrix, String> {
    if !text.starts_with("https://music.163.com/login?codekey=") || text.len() > 256 {
        return Err("invalid login qr".to_string());
    }
    let code = qrcode::QrCode::new(text.as_bytes()).map_err(|err| err.to_string())?;
    let size = code.width();
    let modules = code
        .to_colors()
        .into_iter()
        .map(|color| if color == qrcode::Color::Dark { '1' } else { '0' })
        .collect();
    Ok(QrMatrix { size, modules })
}

/// 扫码成功后，把响应里的登录 Cookie 存下来。安卓不能读 WebView 的 Cookie。
#[tauri::command]
pub fn netease_store_login(app: AppHandle, cookie: String) -> Result<(), String> {
    if cookie.len() > 8192 {
        return Err("cookie too long".to_string());
    }
    remember_cookie_header(&app, &cookie);
    if load_saved_login(&app).music_u.is_empty() {
        return Err("missing login cookie".to_string());
    }
    Ok(())
}

/// 退出登录：删除 music.163.com 的全部 Cookie。
/// 不用 clear_all_browsing_data，否则会连主窗口的 localStorage 一起清空。
#[tauri::command]
pub async fn netease_logout(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = window.destroy();
    }
    if let Ok(path) = login_file(&app) {
        let _ = std::fs::remove_file(path);
    }
    #[cfg(target_os = "android")]
    {
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let cookies = read_cookies(&app).await?;
        let window = main_window(&app)?;
        tauri::async_runtime::spawn_blocking(move || {
            for cookie in cookies {
                let _ = window.delete_cookie(cookie);
            }
        })
        .await
        .map_err(|e| e.to_string())
    }
}
