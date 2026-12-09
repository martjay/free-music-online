use std::sync::mpsc::{RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Window, WindowEvent};

use super::app_config;

/// 歌词窗口 label（与 tauri.conf.json 一致）
const LYRIC_WINDOW_LABEL: &str = "lyric";

/// 拖拽/缩放事件合并窗口：一次拖动期间只写一次盘
const PLACEMENT_SAVE_DEBOUNCE: Duration = Duration::from_millis(600);

/// 程序化 set_size/set_position 后的一段时间内忽略窗口事件，
/// 避免「恢复位置」被当成用户拖动写回
const PLACEMENT_SUPPRESS: Duration = Duration::from_millis(400);

const MIN_WIDTH: f64 = 320.0;
const MIN_HEIGHT: f64 = 80.0;
const DEFAULT_WIDTH: f64 = 800.0;
const DEFAULT_HEIGHT: f64 = 160.0;
/// 首次显示时距工作区底部的偏移（逻辑像素），约在播放器底部歌词条的位置
const DEFAULT_BOTTOM_OFFSET: f64 = 72.0;

/// 锁定后整窗穿透，歌词文字也点得穿。光标在文字上停留只把解锁按钮显示出来；
/// 只有光标落到解锁按钮上时才暂时取消穿透。
const HOVER_POLL: Duration = Duration::from_millis(80);
const HOVER_REVEAL: Duration = Duration::from_millis(600);
const HOVER_HIDE: Duration = Duration::from_millis(280);
const LYRIC_HOVER_EVENT: &str = "lyric-hover";

/// 窗口几何：位置用物理像素（跨屏精确），尺寸用逻辑像素（跨 DPI 视觉一致）
#[derive(Clone, Copy, Debug, PartialEq)]
struct Placement {
    x: i32,
    y: i32,
    width: f64,
    height: f64,
}

pub struct LyricWindowState {
    /// 最新观测到的几何（防抖线程消费）
    latest: Mutex<Option<Placement>>,
    /// 已落盘的几何，相同值不重复写
    last_saved: Mutex<Option<Placement>>,
    /// 该时刻之前忽略窗口事件
    suppress_until: Mutex<Option<Instant>>,
    /// 防抖线程信号通道（setup 时初始化）
    saver_tx: Mutex<Option<Sender<()>>>,
    /// 锁定悬浮监视线程的停止信号
    hover_tx: Mutex<Option<Sender<()>>>,
    /// 递增后旧监视线程退出时不再改穿透状态
    hover_generation: Mutex<u64>,
    /// 歌词区命中范围，CSS 像素，相对网页可视区域左上角
    hover_rects: Mutex<Vec<LyricHoverRect>>,
}

impl Default for LyricWindowState {
    fn default() -> Self {
        Self {
            latest: Mutex::new(None),
            last_saved: Mutex::new(None),
            suppress_until: Mutex::new(None),
            saver_tx: Mutex::new(None),
            hover_tx: Mutex::new(None),
            hover_generation: Mutex::new(0),
            hover_rects: Mutex::new(Vec::new()),
        }
    }
}

/// 网页可视区域内的矩形。`unlock` 才能取消穿透，其余只用来把解锁按钮显示出来。
#[derive(Clone, serde::Deserialize)]
#[cfg_attr(mobile, allow(dead_code))]
pub struct LyricHoverRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    kind: String,
}

// ─── 初始化 ───

/// 启动唯一的位置防抖保存线程（在 app setup 阶段调用一次）
pub fn init_lyric_window(app: &AppHandle) {
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    {
        let state = app.state::<LyricWindowState>();
        *state.saver_tx.lock().unwrap() = Some(tx.clone());
    }

    let app_handle = app.clone();
    std::thread::spawn(move || {
        while rx.recv().is_ok() {
            // 单飞防抖：合并同一轮拖动内的所有事件
            loop {
                match rx.recv_timeout(PLACEMENT_SAVE_DEBOUNCE) {
                    Ok(()) => continue,
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }

            if is_suppressed(&app_handle) {
                continue;
            }
            let Some(window) = app_handle.get_webview_window(LYRIC_WINDOW_LABEL) else {
                continue;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }
            let latest = {
                let state = app_handle.state::<LyricWindowState>();
                let taken = state.latest.lock().unwrap().take();
                taken
            };
            if let Some(placement) = latest {
                write_placement(&app_handle, placement);
            }
        }
    });
}

// ─── 窗口事件 ───

/// 处理 lyric 窗口的几何变化与关闭请求（由 lib.rs 的 on_window_event 分发）
pub fn handle_lyric_window_event(window: &Window, event: &WindowEvent) {
    let app = window.app_handle().clone();

    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if is_suppressed(&app) {
                return;
            }
            // 隐藏期间的几何变化没有保存价值
            if !window.is_visible().unwrap_or(false) {
                return;
            }
            let Some(placement) = read_window_placement(window) else {
                return;
            };
            {
                let state = app.state::<LyricWindowState>();
                *state.latest.lock().unwrap() = Some(placement);
                let sender = state.saver_tx.lock().unwrap().clone();
                if let Some(tx) = sender {
                    let _ = tx.send(());
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            // 歌词窗口没有关闭按钮，但 Alt+F4 / 系统级关闭仍可能到达。
            // 直接销毁会让 get_webview_window("lyric") 永久返回 None，因此改为隐藏 + 关开关。
            api.prevent_close();
            persist_current(&app);
            let _ = window.hide();
            let _ = app_config::patch_config(
                &app,
                serde_json::json!({ "lyric.enableDesktopLyric": false }),
            );
        }
        _ => {}
    }
}

// ─── 命令 ───

/// 按配置同步歌词窗口：显隐 / 置顶 / 点击穿透 / 位置恢复
///
/// 一个命令承载全部窗口状态且幂等；前端每次配置变化都整份推送，
/// 避免多条 IPC 之间的时序竞争与穿透状态残留。
#[tauri::command]
pub fn sync_lyric_window(
    app: AppHandle,
    enabled: bool,
    #[cfg_attr(mobile, allow(unused_variables))] always_on_top: bool,
    locked: bool,
) -> Result<(), String> {
    let Some(window) = app.get_webview_window(LYRIC_WINDOW_LABEL) else {
        return Ok(());
    };

    if !enabled {
        // 隐藏前强制落盘，避免「拖完立刻关歌词」丢失最后位置
        persist_current(&app);
        // 清除穿透，避免下次未锁定时窗口仍然点不到
        stop_locked_hover(&app);
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        }
        return Ok(());
    }

    let (width, height, x, y) = resolve_placement(&app, &window);
    suppress_placement_save(&app);

    let _ = window.set_size(PhysicalSize::new(width, height));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    #[cfg(desktop)]
    let _ = window.set_always_on_top(always_on_top);
    if locked {
        start_locked_hover(&app);
    } else {
        stop_locked_hover(&app);
    }

    // 最后才显示，且不抢键盘焦点
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }

    Ok(())
}

const SINGLE_LINE_HEIGHT: f64 = 160.0;
const MULTI_LINE_HEIGHT: f64 = 640.0;

/// 切换单行/多行时调整窗口高度，底边保持不动，避免歌词条突然离开原来的位置。
#[tauri::command]
pub fn set_lyric_display_span(app: AppHandle, multi_line: bool) -> Result<(), String> {
    let Some(window) = app.get_webview_window(LYRIC_WINDOW_LABEL) else {
        return Ok(());
    };
    let Some(current) = read_webview_placement(&window) else {
        return Ok(());
    };
    let target_height = if multi_line {
        if current.height >= 360.0 {
            return Ok(());
        }
        MULTI_LINE_HEIGHT
    } else if current.height <= 240.0 {
        return Ok(());
    } else {
        SINGLE_LINE_HEIGHT
    };

    let scale = window
        .scale_factor()
        .ok()
        .filter(|value| *value > 0.0)
        .unwrap_or(1.0);
    let width = (current.width * scale).round().max(1.0) as u32;
    let old_height = (current.height * scale).round() as i32;
    let new_height = (target_height * scale).round().max(1.0) as i32;
    let mut x = current.x;
    let mut y = current.y - (new_height - old_height);

    if let Some(monitor) = app
        .monitor_from_point(current.x as f64, current.y as f64)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
    {
        let area = monitor.work_area();
        let ax = area.position.x;
        let ay = area.position.y;
        let aw = area.size.width as i32;
        let ah = area.size.height as i32;
        let max_height = ah.max(1);
        let used_height = new_height.min(max_height);
        let max_x = (ax + aw - width as i32).max(ax);
        let max_y = (ay + ah - used_height).max(ay);
        x = x.clamp(ax, max_x);
        y = y.clamp(ay, max_y);
    }

    suppress_placement_save(&app);
    let _ = window.set_size(PhysicalSize::new(width, new_height as u32));
    let _ = window.set_position(PhysicalPosition::new(x, y));
    write_placement(
        &app,
        Placement {
            x,
            y,
            width: current.width,
            height: target_height,
        },
    );
    Ok(())
}

/// 取色器弹出前先取消置顶，否则系统取色窗口会被歌词窗挡住，看起来像点击没反应。
#[tauri::command]
pub fn set_lyric_topmost(app: AppHandle, topmost: bool) {
    if let Some(window) = app.get_webview_window(LYRIC_WINDOW_LABEL) {
        #[cfg(desktop)]
        let _ = window.set_always_on_top(topmost);
        #[cfg(mobile)]
        let _ = (window, topmost);
    }
}

/// 前端上报歌词文字（以及已出现的解锁按钮）的位置。
#[tauri::command]
pub fn set_lyric_hover_rects(app: AppHandle, rects: Vec<LyricHoverRect>) {
    let state = app.state::<LyricWindowState>();
    *state.hover_rects.lock().unwrap() = rects
        .into_iter()
        .filter(|rect| rect.width.is_finite() && rect.height.is_finite())
        .filter(|rect| rect.width >= 2.0 && rect.height >= 2.0)
        .collect();
}

// ─── 几何解析 ───

/// 返回 (物理宽, 物理高, 物理 x, 物理 y)
fn resolve_placement(app: &AppHandle, window: &tauri::WebviewWindow) -> (u32, u32, i32, i32) {
    // 可见时以当前几何为准：保证「刚拖动 + 马上切换置顶」不被旧配置拉回
    let base = if window.is_visible().unwrap_or(false) {
        read_webview_placement(window).or_else(|| read_placement(app))
    } else {
        read_placement(app)
    }
    .unwrap_or_else(|| default_placement(app));

    // 目标显示器：包含保存点 → 主屏 → 任意可用屏
    let target = app
        .monitor_from_point(base.x as f64, base.y as f64)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| {
            app.available_monitors()
                .ok()
                .and_then(|m| m.into_iter().next())
        });

    let (ax, ay, aw, ah, scale) = match &target {
        Some(monitor) => {
            let area = monitor.work_area();
            (
                area.position.x,
                area.position.y,
                area.size.width as i32,
                area.size.height as i32,
                monitor.scale_factor(),
            )
        }
        None => (0, 0, 1920, 1080, 1.0),
    };
    let scale = if scale > 0.0 { scale } else { 1.0 };

    let width_log = if base.width.is_finite() && base.width > 0.0 {
        base.width
    } else {
        DEFAULT_WIDTH
    };
    let height_log = if base.height.is_finite() && base.height > 0.0 {
        base.height
    } else {
        DEFAULT_HEIGHT
    };

    let min_width = (MIN_WIDTH * scale).round() as i32;
    let min_height = (MIN_HEIGHT * scale).round() as i32;
    let width = ((width_log * scale).round() as i32).clamp(min_width, aw.max(min_width));
    let height = ((height_log * scale).round() as i32).clamp(min_height, ah.max(min_height));

    // 位置钳制到工作区内；窗口比屏幕还大时不越界（避免 clamp 的 min > max panic）
    let max_x = (ax + aw - width).max(ax);
    let max_y = (ay + ah - height).max(ay);
    let x = base.x.clamp(ax, max_x);
    let y = base.y.clamp(ay, max_y);

    (width as u32, height as u32, x, y)
}

/// 首次运行（无配置）的位置：主屏底部居中，距任务栏上方约 72 逻辑像素
fn default_placement(app: &AppHandle) -> Placement {
    let (ax, ay, aw, ah, scale) = match app.primary_monitor().ok().flatten() {
        Some(monitor) => {
            let area = monitor.work_area();
            (
                area.position.x,
                area.position.y,
                area.size.width as i32,
                area.size.height as i32,
                monitor.scale_factor(),
            )
        }
        None => (0, 0, 1920, 1080, 1.0),
    };
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let width_phys = (DEFAULT_WIDTH * scale).round() as i32;
    let height_phys = (DEFAULT_HEIGHT * scale).round() as i32;
    let bottom_offset = (DEFAULT_BOTTOM_OFFSET * scale).round() as i32;

    Placement {
        x: ax + ((aw - width_phys) / 2).max(0),
        y: ay + (ah - height_phys - bottom_offset).max(0),
        width: DEFAULT_WIDTH,
        height: DEFAULT_HEIGHT,
    }
}

fn read_placement(_app: &AppHandle) -> Option<Placement> {
    let config = app_config::read_config_value();
    let pos = config.get("private.lyricWindowPosition")?;
    let size = config.get("private.lyricWindowSize")?;

    let width = size.get("width")?.as_f64()?;
    let height = size.get("height")?.as_f64()?;

    Some(Placement {
        x: pos.get("x")?.as_i64()? as i32,
        y: pos.get("y")?.as_i64()? as i32,
        width,
        height,
    })
}

fn read_window_placement(window: &Window) -> Option<Placement> {
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    let scale = window
        .scale_factor()
        .ok()
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
    Some(Placement {
        x: position.x,
        y: position.y,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
    })
}

fn read_webview_placement(window: &tauri::WebviewWindow) -> Option<Placement> {
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    let scale = window
        .scale_factor()
        .ok()
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
    Some(Placement {
        x: position.x,
        y: position.y,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
    })
}

// ─── 位置持久化 ───

fn persist_current(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LYRIC_WINDOW_LABEL) else {
        return;
    };
    let Some(placement) = read_webview_placement(&window) else {
        return;
    };
    write_placement(app, placement);
}

fn write_placement(app: &AppHandle, placement: Placement) {
    {
        let state = app.state::<LyricWindowState>();
        let mut last = state.last_saved.lock().unwrap();
        if *last == Some(placement) {
            return;
        }
        *last = Some(placement);
    }

    let _ = app_config::patch_config(
        app,
        serde_json::json!({
            "private.lyricWindowPosition": { "x": placement.x, "y": placement.y },
            "private.lyricWindowSize": {
                "width": placement.width.round() as i64,
                "height": placement.height.round() as i64,
            },
        }),
    );
}

fn suppress_placement_save(app: &AppHandle) {
    let state = app.state::<LyricWindowState>();
    let until = Instant::now() + PLACEMENT_SUPPRESS;
    *state.suppress_until.lock().unwrap() = Some(until);
}

fn is_suppressed(app: &AppHandle) -> bool {
    let state = app.state::<LyricWindowState>();
    let suppressed = state
        .suppress_until
        .lock()
        .unwrap()
        .map(|until| Instant::now() < until)
        .unwrap_or(false);
    suppressed
}

// ─── 锁定后的悬浮解锁 ───

fn bump_hover_generation(app: &AppHandle) -> u64 {
    let state = app.state::<LyricWindowState>();
    let mut generation = state.hover_generation.lock().unwrap();
    *generation += 1;
    let next = *generation;
    drop(generation);
    next
}

fn stop_hover_thread(app: &AppHandle) {
    let state = app.state::<LyricWindowState>();
    let tx = state.hover_tx.lock().unwrap().take();
    drop(state);
    if let Some(tx) = tx {
        let _ = tx.send(());
    }
}

/// 取消穿透并通知前端收起解锁按钮。
fn stop_locked_hover(app: &AppHandle) {
    bump_hover_generation(app);
    stop_hover_thread(app);
    {
        let state = app.state::<LyricWindowState>();
        state.hover_rects.lock().unwrap().clear();
    }
    if let Some(window) = app.get_webview_window(LYRIC_WINDOW_LABEL) {
        #[cfg(desktop)]
        let _ = window.set_ignore_cursor_events(false);
        #[cfg(mobile)]
        let _ = window;
    }
    let _ = app.emit(LYRIC_HOVER_EVENT, false);
}

/// 锁定时启动光标轮询：文字上停留后显示解锁按钮，但继续穿透。
/// 只有光标在解锁按钮上时才取消穿透。
fn start_locked_hover(app: &AppHandle) {
    let generation = bump_hover_generation(app);
    stop_hover_thread(app);

    let Some(window) = app.get_webview_window(LYRIC_WINDOW_LABEL) else {
        return;
    };
    #[cfg(desktop)]
    let _ = window.set_ignore_cursor_events(true);
    #[cfg(mobile)]
    let _ = &window;
    let _ = app.emit(LYRIC_HOVER_EVENT, false);

    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let state = app.state::<LyricWindowState>();
    *state.hover_tx.lock().unwrap() = Some(tx);
    drop(state);

    let app_handle = app.clone();
    std::thread::spawn(move || {
        let mut inside_since: Option<Instant> = None;
        let mut outside_since: Option<Instant> = None;
        let mut shown = false;
        let mut capturing = false;

        loop {
            match rx.recv_timeout(HOVER_POLL) {
                Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => {}
            }

            let state = app_handle.state::<LyricWindowState>();
            let still_current = *state.hover_generation.lock().unwrap() == generation;
            drop(state);
            if !still_current {
                return;
            }

            let Some(window) = app_handle.get_webview_window(LYRIC_WINDOW_LABEL) else {
                return;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }

            let over_text = cursor_over_hover_kind(&app_handle, &window, false);
            let over_button = cursor_over_hover_kind(&app_handle, &window, true);
            // 锁定瞬间按钮就消失在这一条上，用户会回到原位再找一遍，所以顶栏也算露出条件；
            // 顶栏本身仍然穿透，只有光标真正落到解锁按钮上才取消穿透。
            let hovered = over_text || over_button || cursor_over_toolbar_strip(&window);
            let now = Instant::now();
            if hovered {
                outside_since = None;
                if inside_since.is_none() {
                    inside_since = Some(now);
                }
                let held = over_button
                    || inside_since
                        .map(|t| now.duration_since(t) >= HOVER_REVEAL)
                        .unwrap_or(false);
                if held && !shown {
                    shown = true;
                    let _ = app_handle.emit(LYRIC_HOVER_EVENT, true);
                }
            } else {
                inside_since = None;
                if shown {
                    if outside_since.is_none() {
                        outside_since = Some(now);
                    }
                    let left = outside_since
                        .map(|t| now.duration_since(t) >= HOVER_HIDE)
                        .unwrap_or(false);
                    if left {
                        shown = false;
                        outside_since = None;
                        let _ = app_handle.emit(LYRIC_HOVER_EVENT, false);
                    }
                }
            }

            let should_capture = shown && over_button;
            if should_capture != capturing {
                capturing = should_capture;
                #[cfg(desktop)]
                let _ = window.set_ignore_cursor_events(!should_capture);
            }
        }
    });
}

/// `unlock` 为真时只命中解锁按钮。否则命中歌词文字；还没收到文字范围时用整窗判断是否该把按钮显示出来。
fn cursor_over_hover_kind(app: &AppHandle, window: &tauri::WebviewWindow, unlock: bool) -> bool {
    #[cfg(mobile)]
    {
        let _ = (app, window, unlock);
        return false;
    }
    #[cfg(desktop)]
    {
    let rects: Vec<LyricHoverRect> = app
        .state::<LyricWindowState>()
        .hover_rects
        .lock()
        .unwrap()
        .iter()
        .filter(|rect| (rect.kind == "unlock") == unlock)
        .cloned()
        .collect();
    if rects.is_empty() {
        return !unlock && cursor_inside_window(window);
    }
    let Ok(cursor) = window.cursor_position() else {
        return false;
    };
    let Ok(origin) = window.inner_position() else {
        return false;
    };
    let scale = window
        .scale_factor()
        .ok()
        .filter(|value| *value > 0.0)
        .unwrap_or(1.0);
    let pad = (if unlock { 6.0 } else { 12.0 }) * scale;
    rects.iter().any(|rect| {
        let left = origin.x as f64 + rect.x * scale - pad;
        let top = origin.y as f64 + rect.y * scale - pad;
        let right = left + rect.width * scale + pad * 2.0;
        let bottom = top + rect.height * scale + pad * 2.0;
        cursor.x >= left && cursor.y >= top && cursor.x < right && cursor.y < bottom
    })
    }
}

/// 解锁按钮所在的顶栏。只在鼠标已经进入歌词区之后参与命中。
fn cursor_over_toolbar_strip(window: &tauri::WebviewWindow) -> bool {
    #[cfg(mobile)]
    {
        let _ = window;
        return false;
    }
    #[cfg(desktop)]
    {
    let Ok(cursor) = window.cursor_position() else {
        return false;
    };
    let Ok(origin) = window.inner_position() else {
        return false;
    };
    let Ok(size) = window.inner_size() else {
        return false;
    };
    let scale = window
        .scale_factor()
        .ok()
        .filter(|value| *value > 0.0)
        .unwrap_or(1.0);
    let strip = 72.0 * scale;
    cursor.x >= origin.x as f64
        && cursor.y >= origin.y as f64
        && cursor.x < origin.x as f64 + size.width as f64
        && cursor.y < origin.y as f64 + strip
    }
}

#[cfg(desktop)]
fn cursor_inside_window(window: &tauri::WebviewWindow) -> bool {
    let Ok(cursor) = window.cursor_position() else {
        return false;
    };
    let Ok(pos) = window.outer_position() else {
        return false;
    };
    let Ok(size) = window.outer_size() else {
        return false;
    };
    cursor.x >= pos.x as f64
        && cursor.y >= pos.y as f64
        && cursor.x < pos.x as f64 + size.width as f64
        && cursor.y < pos.y as f64 + size.height as f64
}
