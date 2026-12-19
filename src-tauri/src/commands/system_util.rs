use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, WebviewWindow, Window};

const MINIMODE_WIDTH: f64 = 408.0;
const MINIMODE_HEIGHT: f64 = 112.0;
const MINIMODE_MIN_HEIGHT: f64 = 100.0;
/// 上一版默认高度。记住了这个高度的窗口改用新的默认值。
const MINIMODE_LEGACY_HEIGHT: f64 = 148.0;
const MAIN_MIN_WIDTH: f64 = 900.0;
const MAIN_MIN_HEIGHT: f64 = 600.0;

struct MiniMemory {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    at: Instant,
}

struct MainMemory {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    maximized: bool,
    at: Instant,
}

static MAIN_MEMORY: Mutex<Option<MainMemory>> = Mutex::new(None);
static MAIN_SAVE_PENDING: AtomicBool = AtomicBool::new(false);
static PLACEMENT_SUPPRESS: AtomicBool = AtomicBool::new(false);

static MINI_MEMORY: Mutex<Option<MiniMemory>> = Mutex::new(None);
static MINI_SAVE_PENDING: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn exit_app(app: AppHandle) {
    app.exit(0);
}

/// 一键更新的安装包暂存路径。
/// 安卓写到应用缓存。系统临时目录在手机上经常不可写，下载会立刻失败。
#[tauri::command]
pub fn app_update_installer_path(app: AppHandle, version: String) -> Result<String, String> {
    let safe: String = version
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
        .collect();
    if safe.is_empty() {
        return Err("版本号无效".to_string());
    }
    #[cfg(target_os = "android")]
    {
        let mut path = app.path().app_cache_dir().map_err(|err| err.to_string())?;
        path.push("updates");
        std::fs::create_dir_all(&path).map_err(|err| err.to_string())?;
        path.push(format!("FreeMusicOnline-{safe}.apk"));
        return Ok(path.to_string_lossy().to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let mut path = std::env::temp_dir();
        path.push(format!("FreeMusicOnline-{safe}-setup.exe"));
        Ok(path.to_string_lossy().to_string())
    }
}

fn file_starts_with(path: &std::path::Path, magic: &[u8; 2]) -> bool {
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let mut header = [0u8; 2];
    std::io::Read::read_exact(&mut file, &mut header).is_ok() && header == *magic
}

#[cfg(not(target_os = "android"))]
fn installer_is_exe(path: &std::path::Path) -> bool {
    file_starts_with(path, b"MZ")
}

#[cfg(target_os = "android")]
fn installer_is_apk(path: &std::path::Path) -> bool {
    file_starts_with(path, b"PK")
}

#[tauri::command]
pub fn app_update_installer_valid(installer_path: String) -> bool {
    let path = std::path::Path::new(&installer_path);
    #[cfg(target_os = "android")]
    {
        installer_is_apk(path)
    }
    #[cfg(not(target_os = "android"))]
    {
        installer_is_exe(path)
    }
}

/// 退出当前程序后打开安装包窗口。
///
/// 不能用 cmd 包一层再 ping：DETACHED_PROCESS 会强制弹出控制台，/S 又是静默安装，
/// 用户只能看到终端一闪，安装界面不会出现。
/// CreateProcess 也不会弹出 UAC，安装到 Program Files 时会因没有写权限失败。
#[tauri::command]
pub fn apply_app_update(app: AppHandle, installer_path: String) -> Result<(), String> {
    let installer = std::path::PathBuf::from(&installer_path);
    #[cfg(target_os = "android")]
    {
        if !installer_is_apk(&installer) {
            return Err("安装包不存在".to_string());
        }
        return install_android_apk(&app, &installer);
    }
    #[cfg(not(target_os = "android"))]
    {
        if !installer_is_exe(&installer) {
            return Err("安装包不存在".to_string());
        }
        let extension = installer
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if extension != "exe" {
            return Err("只能安装 exe 安装包".to_string());
        }

        #[cfg(windows)]
        {
            launch_installer_elevated(&installer)?;
            app.exit(0);
            return Ok(());
        }
        #[cfg(not(windows))]
        {
            let _ = app;
            Err("仅支持在 Windows 上安装更新".to_string())
        }
    }
}

/// Java 异常如果留在 JNI 环境里，下一处调用会直接把整个应用打崩。
/// 先清掉，再把异常原文带回界面。
#[cfg(target_os = "android")]
fn jni_fail(env: &mut jni::JNIEnv, err: jni::errors::Error) -> String {
    let detail = java_exception_text(env);
    if detail.is_empty() {
        format!("无法打开安装界面：{err}")
    } else {
        format!("无法打开安装界面：{detail}")
    }
}

#[cfg(target_os = "android")]
fn java_exception_text(env: &mut jni::JNIEnv) -> String {
    use jni::objects::JString;

    if !env.exception_check().unwrap_or(false) {
        return String::new();
    }
    let throwable = match env.exception_occurred() {
        Ok(value) => value,
        Err(_) => {
            let _ = env.exception_clear();
            return String::new();
        }
    };
    let _ = env.exception_clear();
    if throwable.is_null() {
        return String::new();
    }
    let text = env
        .call_method(&throwable, "toString", "()Ljava/lang/String;", &[])
        .and_then(|value| value.l());
    let Ok(text) = text else {
        let _ = env.exception_clear();
        return "系统拒绝打开安装界面".to_string();
    };
    let text = JString::from(text);
    env.get_string(&text)
        .ok()
        .and_then(|value| value.to_str().ok().map(str::to_owned))
        .unwrap_or_else(|| "系统拒绝打开安装界面".to_string())
}

/// 把缓存里的 APK 读权限交给真正的安装器。没有 ClipData 时，这个授权会被系统丢掉。
#[cfg(target_os = "android")]
fn grant_apk_uri(
    env: &mut jni::JNIEnv,
    activity: &jni::objects::JObject,
    intent: &jni::objects::JObject,
    uri: &jni::objects::JObject,
    grant: i32,
) {
    use jni::objects::JValue;

    let manager = match env.call_method(
        activity,
        "getPackageManager",
        "()Landroid/content/pm/PackageManager;",
        &[],
    ) {
        Ok(value) => match value.l() {
            Ok(value) => value,
            Err(err) => {
                let _ = jni_fail(env, err);
                return;
            }
        },
        Err(err) => {
            let _ = jni_fail(env, err);
            return;
        }
    };
    let matches = match env.call_method(
        &manager,
        "queryIntentActivities",
        "(Landroid/content/Intent;I)Ljava/util/List;",
        &[JValue::Object(intent), JValue::Int(0)],
    ) {
        Ok(value) => match value.l() {
            Ok(value) => value,
            Err(err) => {
                let _ = jni_fail(env, err);
                return;
            }
        },
        Err(err) => {
            let _ = jni_fail(env, err);
            return;
        }
    };
    let size = match env.call_method(&matches, "size", "()I", &[]) {
        Ok(value) => value.i().unwrap_or(0),
        Err(err) => {
            let _ = jni_fail(env, err);
            return;
        }
    };
    for index in 0..size {
        let info = match env.call_method(
            &matches,
            "get",
            "(I)Ljava/lang/Object;",
            &[JValue::Int(index)],
        ) {
            Ok(value) => match value.l() {
                Ok(value) => value,
                Err(err) => {
                    let _ = jni_fail(env, err);
                    return;
                }
            },
            Err(err) => {
                let _ = jni_fail(env, err);
                return;
            }
        };
        let activity_info =
            match env.get_field(&info, "activityInfo", "Landroid/content/pm/ActivityInfo;") {
                Ok(value) => match value.l() {
                    Ok(value) => value,
                    Err(err) => {
                        let _ = jni_fail(env, err);
                        return;
                    }
                },
                Err(err) => {
                    let _ = jni_fail(env, err);
                    return;
                }
            };
        let package_name = match env.get_field(&activity_info, "packageName", "Ljava/lang/String;")
        {
            Ok(value) => match value.l() {
                Ok(value) => value,
                Err(err) => {
                    let _ = jni_fail(env, err);
                    return;
                }
            },
            Err(err) => {
                let _ = jni_fail(env, err);
                return;
            }
        };
        if let Err(err) = env.call_method(
            activity,
            "grantUriPermission",
            "(Ljava/lang/String;Landroid/net/Uri;I)V",
            &[
                JValue::Object(&package_name),
                JValue::Object(uri),
                JValue::Int(grant),
            ],
        ) {
            let _ = jni_fail(env, err);
            return;
        }
    }
}

/// 用系统安装界面打开 APK。文件必须在应用缓存里，才能通过已有的 FileProvider 暴露。
#[cfg(target_os = "android")]
fn install_android_apk(app: &AppHandle, installer: &std::path::Path) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "没有主窗口".to_string())?;
    let path = installer.to_string_lossy().into_owned();
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _webview| {
                let result = launch_apk_installer(env, activity, &path);
                let _ = tx.send(result);
            });
        })
        .map_err(|err| err.to_string())?;
    rx.recv_timeout(Duration::from_secs(8))
        .map_err(|_| "打开安装界面超时".to_string())?
}

#[cfg(target_os = "android")]
fn launch_apk_installer(
    env: &mut jni::JNIEnv,
    activity: &jni::objects::JObject,
    path: &str,
) -> Result<(), String> {
    use jni::objects::{JObject, JString, JValue};

    macro_rules! jtry {
        ($expr:expr) => {
            match $expr {
                Ok(value) => value,
                Err(err) => return Err(jni_fail(env, err)),
            }
        };
    }

    let path_j = JObject::from(jtry!(env.new_string(path)));
    let file = env
        .new_object(
            "java/io/File",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&path_j)],
        )
        .map_err(|err| jni_fail(env, err))?;
    let package_name = env
        .call_method(activity, "getPackageName", "()Ljava/lang/String;", &[])
        .map_err(|err| jni_fail(env, err))?
        .l()
        .map_err(|err| jni_fail(env, err))?;
    let package_name = JString::from(package_name);
    let package_name = env
        .get_string(&package_name)
        .map_err(|err| jni_fail(env, err))?;
    let package_name = package_name
        .to_str()
        .map_err(|err| err.to_string())?
        .to_owned();
    let authority = JObject::from(
        env.new_string(format!("{package_name}.fileprovider"))
            .map_err(|err| jni_fail(env, err))?,
    );
    let uri = env
        .call_static_method(
            "androidx/core/content/FileProvider",
            "getUriForFile",
            "(Landroid/content/Context;Ljava/lang/String;Ljava/io/File;)Landroid/net/Uri;",
            &[
                JValue::Object(activity),
                JValue::Object(&authority),
                JValue::Object(&file),
            ],
        )
        .map_err(|err| jni_fail(env, err))?
        .l()
        .map_err(|err| jni_fail(env, err))?;

    let action = env
        .get_static_field(
            "android/content/Intent",
            "ACTION_VIEW",
            "Ljava/lang/String;",
        )
        .map_err(|err| jni_fail(env, err))?
        .l()
        .map_err(|err| jni_fail(env, err))?;
    let intent = env
        .new_object(
            "android/content/Intent",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&action)],
        )
        .map_err(|err| jni_fail(env, err))?;
    let mime = JObject::from(
        env.new_string("application/vnd.android.package-archive")
            .map_err(|err| jni_fail(env, err))?,
    );
    env.call_method(
        &intent,
        "setDataAndType",
        "(Landroid/net/Uri;Ljava/lang/String;)Landroid/content/Intent;",
        &[JValue::Object(&uri), JValue::Object(&mime)],
    )
    .map_err(|err| jni_fail(env, err))?;
    let grant = env
        .get_static_field(
            "android/content/Intent",
            "FLAG_GRANT_READ_URI_PERMISSION",
            "I",
        )
        .map_err(|err| jni_fail(env, err))?
        .i()
        .map_err(|err| jni_fail(env, err))?;
    let new_task = env
        .get_static_field("android/content/Intent", "FLAG_ACTIVITY_NEW_TASK", "I")
        .map_err(|err| jni_fail(env, err))?
        .i()
        .map_err(|err| jni_fail(env, err))?;
    env.call_method(
        &intent,
        "addFlags",
        "(I)Landroid/content/Intent;",
        &[JValue::Int(grant | new_task)],
    )
    .map_err(|err| jni_fail(env, err))?;
    let label = JObject::from(env.new_string("apk").map_err(|err| jni_fail(env, err))?);
    let clip = env
        .call_static_method(
            "android/content/ClipData",
            "newRawUri",
            "(Ljava/lang/CharSequence;Landroid/net/Uri;)Landroid/content/ClipData;",
            &[JValue::Object(&label), JValue::Object(&uri)],
        )
        .map_err(|err| jni_fail(env, err))?
        .l()
        .map_err(|err| jni_fail(env, err))?;
    env.call_method(
        &intent,
        "setClipData",
        "(Landroid/content/ClipData;)V",
        &[JValue::Object(&clip)],
    )
    .map_err(|err| jni_fail(env, err))?;

    let version_class = env
        .find_class("android/os/Build$VERSION")
        .map_err(|err| jni_fail(env, err))?;
    let sdk = env
        .get_static_field(version_class, "SDK_INT", "I")
        .map_err(|err| jni_fail(env, err))?
        .i()
        .unwrap_or(0);
    if sdk >= 26 {
        let manager = env
            .call_method(
                activity,
                "getPackageManager",
                "()Landroid/content/pm/PackageManager;",
                &[],
            )
            .map_err(|err| jni_fail(env, err))?
            .l()
            .map_err(|err| jni_fail(env, err))?;
        let allowed = env
            .call_method(&manager, "canRequestPackageInstalls", "()Z", &[])
            .map_err(|err| jni_fail(env, err))?
            .z()
            .map_err(|err| jni_fail(env, err))?;
        if !allowed {
            let settings_action = env
                .get_static_field(
                    "android/provider/Settings",
                    "ACTION_MANAGE_UNKNOWN_APP_SOURCES",
                    "Ljava/lang/String;",
                )
                .map_err(|err| jni_fail(env, err))?
                .l()
                .map_err(|err| jni_fail(env, err))?;
            let settings = env
                .new_object(
                    "android/content/Intent",
                    "(Ljava/lang/String;)V",
                    &[JValue::Object(&settings_action)],
                )
                .map_err(|err| jni_fail(env, err))?;
            let package_uri_text = JObject::from(
                env.new_string(format!("package:{package_name}"))
                    .map_err(|err| jni_fail(env, err))?,
            );
            let package_uri = env
                .call_static_method(
                    "android/net/Uri",
                    "parse",
                    "(Ljava/lang/String;)Landroid/net/Uri;",
                    &[JValue::Object(&package_uri_text)],
                )
                .map_err(|err| jni_fail(env, err))?
                .l()
                .map_err(|err| jni_fail(env, err))?;
            env.call_method(
                &settings,
                "setData",
                "(Landroid/net/Uri;)Landroid/content/Intent;",
                &[JValue::Object(&package_uri)],
            )
            .map_err(|err| jni_fail(env, err))?;
            env.call_method(
                activity,
                "startActivity",
                "(Landroid/content/Intent;)V",
                &[JValue::Object(&settings)],
            )
            .map_err(|err| jni_fail(env, err))?;
            return Err("请先允许本应用安装未知来源应用，然后再点一次更新".to_string());
        }
    }

    grant_apk_uri(env, activity, &intent, &uri, grant);
    env.call_method(
        activity,
        "startActivity",
        "(Landroid/content/Intent;)V",
        &[JValue::Object(&intent)],
    )
    .map_err(|err| jni_fail(env, err))?;
    Ok(())
}

/// 用 runas 启动安装包，让系统弹出 UAC。用户取消授权时不退出当前程序。
#[cfg(windows)]
fn launch_installer_elevated(installer: &std::path::Path) -> Result<(), String> {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let file = HSTRING::from(installer.as_os_str());
    // 返回值大于 32 才是成功。用户在 UAC 点取消时，ShellExecute 会返回 1223。
    const ERROR_CANCELLED: isize = 1223;
    let code = unsafe {
        ShellExecuteW(
            None,
            w!("runas"),
            &file,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    }
    .0 as isize;
    if code > 32 && code != ERROR_CANCELLED {
        return Ok(());
    }
    if code == ERROR_CANCELLED || code == 5 {
        return Err("已取消管理员授权".to_string());
    }
    Err(format!("无法以管理员身份启动安装包（{code}）"))
}

#[tauri::command]
pub fn minimize_window(window: WebviewWindow, skip_task_bar: Option<bool>) {
    #[cfg(desktop)]
    {
        let _ = window.minimize();
        if let Some(true) = skip_task_bar {
            let _ = window.set_skip_taskbar(true);
        }
    }
    #[cfg(mobile)]
    let _ = (window, skip_task_bar);
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 关闭到托盘时窗口可能被最小化并隐藏任务栏按钮，恢复显示时一并还原
        #[cfg(desktop)]
        let _ = window.set_skip_taskbar(false);
        #[cfg(desktop)]
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        super::taskbar_toolbar::reinstall_taskbar_window(&window);
    }
}

#[tauri::command]
pub fn toggle_maximize(window: WebviewWindow) {
    #[cfg(desktop)]
    if let Ok(is_max) = window.is_maximized() {
        if is_max {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
    #[cfg(mobile)]
    let _ = window;
}

#[tauri::command]
pub fn toggle_visible(window: WebviewWindow) {
    if let Ok(visible) = window.is_visible() {
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command]
pub fn enter_minimode(app: AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    if let Some(mini) = app.get_webview_window("minimode") {
        restore_mini_placement(&mini);
        let _ = mini.show();
        let _ = mini.set_focus();
        super::taskbar_toolbar::install_taskbar_window(&mini);
    }
}

#[tauri::command]
pub fn exit_minimode(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        persist_mini_placement(&mini, true);
        let _ = mini.hide();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
        super::taskbar_toolbar::install_taskbar_window(&main);
    }
}

#[tauri::command]
pub fn toggle_minimode(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        if let Ok(is_vis) = mini.is_visible() {
            if is_vis {
                exit_minimode(app);
            } else {
                enter_minimode(app);
            }
        }
    }
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    open::that(url).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        let _ = std::fs::create_dir_all(p);
    }
    open::that(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn show_item_in_folder(path: String) -> Result<bool, String> {
    let path = path.trim().to_string();
    // 文件已被移动/删除时不要拉起资源管理器，交由前端提示失败
    if path.is_empty() || !std::path::Path::new(&path).exists() {
        return Ok(false);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        // explorer 的 /select 解析对引号位置敏感：必须只给路径加引号。
        // 若整个参数被引号包裹（std::process::Command 对含空格参数的默认行为），
        // explorer 会把它当成未知项并退回「文档」目录。
        Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    {
        open::that(path).map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// 忽略鼠标事件（歌词窗口穿透点击等）
#[tauri::command]
pub fn ignore_mouse_event(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window
            .set_ignore_cursor_events(ignore)
            .map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = (window, ignore);
        Ok(())
    }
}

/// 前端日志落点：输出到 stderr（env_logger 接管）
#[tauri::command]
pub fn log_entry(entry: serde_json::Value) {
    log::info!("[frontend] {}", entry);
}

/// 播放缓存大小（字节）。统计的是已经落盘的音频，不是网页登录数据。
#[tauri::command]
pub fn get_cache_size() -> u64 {
    super::stream_cache::playback_cache_bytes()
}

/// 实际使用的播放缓存目录。没单独设置时就是应用默认缓存目录。
#[tauri::command]
pub fn get_cache_directory() -> String {
    super::stream_cache::playback_cache_dir()
}

/// 清掉已经落盘的播放缓存。不调用 WebView 的全量清理，安卓上那个接口会把进程打崩。
#[tauri::command]
pub fn clear_cache() -> Result<(), String> {
    super::stream_cache::clear_playback_cache();
    Ok(())
}

/// 迷你窗被拖动或改变大小时钳回工作区，并记住位置和尺寸。
pub fn on_minimode_geometry(window: &Window) {
    if PLACEMENT_SUPPRESS.load(Ordering::Acquire) {
        return;
    }
    let Some(webview) = window.app_handle().get_webview_window(window.label()) else {
        return;
    };
    persist_mini_placement(&webview, false);
}

/// 主窗口移动或改变大小时记住位置、尺寸和最大化状态。
pub fn on_main_window_geometry(window: &Window) {
    if PLACEMENT_SUPPRESS.load(Ordering::Acquire) {
        return;
    }
    let Some(webview) = window.app_handle().get_webview_window("main") else {
        return;
    };
    persist_main_placement(&webview, false);
}

pub fn restore_saved_placements(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        restore_main_placement(&main);
    }
}

fn restore_mini_placement(window: &WebviewWindow) {
    let config = super::app_config::read_config_value();
    let (width, mut height) = saved_logical_size(
        config.get("private.minimodeWindowSize"),
        MINIMODE_WIDTH,
        MINIMODE_HEIGHT,
        320.0,
        MINIMODE_MIN_HEIGHT,
    );
    if (height - MINIMODE_LEGACY_HEIGHT).abs() < 1.0 {
        height = MINIMODE_HEIGHT;
    }
    suppress_placement_events();
    let _ = window.set_size(LogicalSize::new(width, height));
    let Some(pos) = config.get("private.minimodeWindowPosition") else {
        return;
    };
    let Some(x) = pos.get("x").and_then(|value| value.as_i64()) else {
        return;
    };
    let Some(y) = pos.get("y").and_then(|value| value.as_i64()) else {
        return;
    };
    let (phys_w, phys_h) = physical_size(window, width, height);
    let (x, y) = clamp_to_work_area(
        window.app_handle(),
        window.current_monitor().ok().flatten(),
        x as i32,
        y as i32,
        phys_w,
        phys_h,
    );
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

fn persist_mini_placement(window: &WebviewWindow, force: bool) {
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Some((width, height, phys_w, phys_h)) = logical_window_size(window) else {
        return;
    };
    let (x, y) = clamp_to_work_area(
        window.app_handle(),
        window.current_monitor().ok().flatten(),
        pos.x,
        pos.y,
        phys_w,
        phys_h,
    );
    if x != pos.x || y != pos.y {
        suppress_placement_events();
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }

    if !force {
        let memory = MINI_MEMORY.lock().unwrap();
        if let Some(prev) = memory.as_ref() {
            if prev.x == x && prev.y == y && prev.width == width && prev.height == height {
                return;
            }
            if prev.at.elapsed() < Duration::from_millis(200) {
                drop(memory);
                schedule_mini_save(window.app_handle().clone());
                return;
            }
        }
    }

    write_mini_placement(window, x, y, width, height);
}

fn schedule_mini_save(app: AppHandle) {
    if MINI_SAVE_PENDING.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(220));
        MINI_SAVE_PENDING.store(false, Ordering::Release);
        if let Some(window) = app.get_webview_window("minimode") {
            persist_mini_placement(&window, true);
        }
    });
}

fn write_mini_placement(window: &WebviewWindow, x: i32, y: i32, width: i32, height: i32) {
    if let Ok(mut memory) = MINI_MEMORY.lock() {
        *memory = Some(MiniMemory {
            x,
            y,
            width,
            height,
            at: Instant::now(),
        });
    }
    let _ = super::app_config::patch_config(
        window.app_handle(),
        serde_json::json!({
            "private.minimodeWindowPosition": { "x": x, "y": y },
            "private.minimodeWindowSize": { "width": width, "height": height }
        }),
    );
}

fn restore_main_placement(window: &WebviewWindow) {
    let config = super::app_config::read_config_value();
    let maximized = config
        .get("private.mainWindowMaximized")
        .and_then(|value| value.as_bool())
        .unwrap_or(false);
    let (width, height) = saved_logical_size(
        config.get("private.mainWindowSize"),
        1100.0,
        690.0,
        MAIN_MIN_WIDTH,
        MAIN_MIN_HEIGHT,
    );
    suppress_placement_events();
    let _ = window.set_size(LogicalSize::new(width, height));
    if let Some(pos) = config.get("private.mainWindowPosition") {
        if let (Some(x), Some(y)) = (
            pos.get("x").and_then(|value| value.as_i64()),
            pos.get("y").and_then(|value| value.as_i64()),
        ) {
            let (phys_w, phys_h) = physical_size(window, width, height);
            let (x, y) = clamp_to_work_area(
                window.app_handle(),
                window.current_monitor().ok().flatten(),
                x as i32,
                y as i32,
                phys_w,
                phys_h,
            );
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
    if maximized {
        #[cfg(desktop)]
        let _ = window.maximize();
    }
}

fn persist_main_placement(window: &WebviewWindow, force: bool) {
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        if !force {
            let memory = MAIN_MEMORY.lock().unwrap();
            if memory.as_ref().is_some_and(|prev| prev.maximized) {
                return;
            }
        }
        write_main_maximized(window, true);
        return;
    }

    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Some((width, height, phys_w, phys_h)) = logical_window_size(window) else {
        return;
    };
    if width < MAIN_MIN_WIDTH as i32 || height < MAIN_MIN_HEIGHT as i32 {
        return;
    }
    let (x, y) = clamp_to_work_area(
        window.app_handle(),
        window.current_monitor().ok().flatten(),
        pos.x,
        pos.y,
        phys_w,
        phys_h,
    );

    if !force {
        let memory = MAIN_MEMORY.lock().unwrap();
        if let Some(prev) = memory.as_ref() {
            if !prev.maximized
                && prev.x == x
                && prev.y == y
                && prev.width == width
                && prev.height == height
            {
                return;
            }
            if prev.at.elapsed() < Duration::from_millis(200) {
                drop(memory);
                schedule_main_save(window.app_handle().clone());
                return;
            }
        }
    }

    if let Ok(mut memory) = MAIN_MEMORY.lock() {
        *memory = Some(MainMemory {
            x,
            y,
            width,
            height,
            maximized: false,
            at: Instant::now(),
        });
    }
    let _ = super::app_config::patch_config(
        window.app_handle(),
        serde_json::json!({
            "private.mainWindowPosition": { "x": x, "y": y },
            "private.mainWindowSize": { "width": width, "height": height },
            "private.mainWindowMaximized": false
        }),
    );
}

fn write_main_maximized(window: &WebviewWindow, maximized: bool) {
    if let Ok(mut memory) = MAIN_MEMORY.lock() {
        let (x, y, width, height) = memory
            .as_ref()
            .map(|item| (item.x, item.y, item.width, item.height))
            .unwrap_or((0, 0, 0, 0));
        *memory = Some(MainMemory {
            x,
            y,
            width,
            height,
            maximized,
            at: Instant::now(),
        });
    }
    let _ = super::app_config::patch_config(
        window.app_handle(),
        serde_json::json!({ "private.mainWindowMaximized": maximized }),
    );
}

fn schedule_main_save(app: AppHandle) {
    if MAIN_SAVE_PENDING.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(220));
        MAIN_SAVE_PENDING.store(false, Ordering::Release);
        if let Some(window) = app.get_webview_window("main") {
            persist_main_placement(&window, true);
        }
    });
}

fn suppress_placement_events() {
    PLACEMENT_SUPPRESS.store(true, Ordering::Release);
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(300));
        PLACEMENT_SUPPRESS.store(false, Ordering::Release);
    });
}

fn saved_logical_size(
    size: Option<&serde_json::Value>,
    fallback_width: f64,
    fallback_height: f64,
    min_width: f64,
    min_height: f64,
) -> (f64, f64) {
    let Some(size) = size else {
        return (fallback_width, fallback_height);
    };
    let width = size
        .get("width")
        .and_then(|value| value.as_f64())
        .unwrap_or(fallback_width)
        .clamp(min_width, 4000.0);
    let height = size
        .get("height")
        .and_then(|value| value.as_f64())
        .unwrap_or(fallback_height)
        .clamp(min_height, 3000.0);
    (width, height)
}

fn logical_window_size(window: &WebviewWindow) -> Option<(i32, i32, i32, i32)> {
    let size = window.inner_size().ok()?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let width = (size.width as f64 / scale).round() as i32;
    let height = (size.height as f64 / scale).round() as i32;
    Some((width, height, size.width as i32, size.height as i32))
}

fn physical_size(window: &WebviewWindow, width: f64, height: f64) -> (i32, i32) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale > 0.0 { scale } else { 1.0 };
    (
        (width * scale).round() as i32,
        (height * scale).round() as i32,
    )
}

fn clamp_to_work_area(
    app: &AppHandle,
    current: Option<tauri::Monitor>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> (i32, i32) {
    let monitor = app
        .monitor_from_point(x as f64, y as f64)
        .ok()
        .flatten()
        .or(current)
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return (x, y);
    };
    let area = monitor.work_area();
    let ax = area.position.x;
    let ay = area.position.y;
    let aw = area.size.width as i32;
    let ah = area.size.height as i32;
    let max_x = (ax + aw - width).max(ax);
    let max_y = (ay + ah - height).max(ay);
    (x.clamp(ax, max_x), y.clamp(ay, max_y))
}
