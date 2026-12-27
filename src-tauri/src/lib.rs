mod api;
mod apple_proxy;
mod authors;
mod cache;
mod categories;
mod danmaku;
mod desktop_mini_pip;
mod desktop_portrait;
mod env;
pub(crate) mod i18n_err;
mod i18n_packs;
#[cfg(target_os = "ios")]
mod ios_browser_fetch;
#[cfg(target_os = "ios")]
mod ios_layout;
mod ios_media_http;
#[cfg(target_os = "ios")]
mod ios_media_session;
mod library;
mod lines;
mod native_player;
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
pub mod linux_activation;
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux_http;
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux_webview;
mod logging;
#[cfg(target_os = "macos")]
mod macos_titlebar;
mod media;
mod media_cenc;
mod media_decrypt;
mod media_dns;
mod media_fetch;
mod media_flv;
mod media_prefetch;
mod media_range;
mod media_referer;
mod media_session;
mod media_stats;
mod media_unwrap;
mod net;
mod net_diag;
mod net_pool;
mod network_policy;
#[cfg(target_env = "ohos")]
mod ohos_haptic;
#[cfg(target_env = "ohos")]
mod ohos_media;
#[cfg(target_env = "ohos")]
mod ohos_scan;
#[cfg(target_env = "ohos")]
mod ohos_window;
mod playback_log;
mod proxy;
mod session;
mod source;
mod updater;
#[cfg(target_os = "windows")]
mod windows_window;

use api::Api;
use tauri::Manager;

/// AVFoundation (iOS) loads media outside WKWebView's custom protocol handler,
/// and ArkWeb/Chromium (HarmonyOS) ignores HTTP `206`/`Content-Range` on
/// non-HTTP custom schemes (`hg://`). Start the process-local capability
/// loopback HTTP bridge only when a native player requests it.
#[tauri::command]
async fn media_http_origin() -> Result<String, String> {
    #[cfg(any(target_os = "ios", target_env = "ohos"))]
    {
        ios_media_http::origin().await
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        Err(i18n_err::key("error.mediaHttpIosOnly"))
    }
}

#[tauri::command]
fn sync_ios_layout(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    if let Some(window) = app.get_webview_window("main") {
        ios_layout::apply(window.as_ref(), false);
    }
    #[cfg(not(target_os = "ios"))]
    let _ = &app;
    Ok(())
}

/// 同步移动端全屏播放时的原生沉浸式系统栏可见性（iOS 状态栏/手势条与 HarmonyOS 系统栏）。
#[tauri::command]
async fn set_immersive(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    if let Some(window) = app.get_webview_window("main") {
        ios_layout::set_immersive_on_webview(window.as_ref(), enabled);
    }
    #[cfg(target_env = "ohos")]
    ohos_window::set_immersive(enabled).await;
    #[cfg(not(target_os = "ios"))]
    let _ = &app;
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    let _ = enabled;
    Ok(())
}

#[cfg(target_os = "macos")]
fn restore_macos_webview_opaque(webview: &tauri::Webview) {
    use objc2::{
        msg_send,
        rc::{autoreleasepool, Retained},
        runtime::{AnyClass, AnyObject, Bool},
        sel,
    };
    let _ = webview.with_webview(|platform| unsafe {
        let Some(wk) = platform.inner().cast::<AnyObject>().as_ref() else {
            return;
        };
        autoreleasepool(|_| {
            // wry sets `drawsBackground = NO` at init when `backgroundColor` is configured so the
            // launch frame does not flash white; once the document finishes painting, restore
            // opaque backing so WindowServer skips full-screen alpha compositing while preserving
            // `underPageBackgroundColor` and `titleBarStyle: Overlay`.
            let responds_kvc: Bool = msg_send![wk, respondsToSelector: sel!(setValue:forKey:)];
            let responds_bg: Bool = msg_send![wk, respondsToSelector: sel!(_setDrawsBackground:)];
            let responds_pub_bg: Bool =
                msg_send![wk, respondsToSelector: sel!(setDrawsBackground:)];
            if !responds_kvc.as_bool() || (!responds_bg.as_bool() && !responds_pub_bg.as_bool()) {
                return;
            }
            let Some(ns_num_cls) = AnyClass::get(c"NSNumber") else {
                return;
            };
            let Some(ns_str_cls) = AnyClass::get(c"NSString") else {
                return;
            };
            let yes_num: Option<Retained<AnyObject>> =
                msg_send![ns_num_cls, numberWithBool: Bool::YES];
            let key: Option<Retained<AnyObject>> =
                msg_send![ns_str_cls, stringWithUTF8String: c"drawsBackground".as_ptr()];
            if let (Some(yes_num), Some(key)) = (yes_num, key) {
                let _: () = msg_send![wk, setValue: &*yes_num, forKey: &*key];
            }
        });
    });
}

#[cfg(target_os = "windows")]
static WINDOWS_MAIN_VISIBLE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

#[cfg(target_os = "windows")]
fn set_windows_main_visibility(window: &tauri::Window, visible: bool) {
    use std::sync::atomic::Ordering;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let prev = WINDOWS_MAIN_VISIBLE.swap(visible, Ordering::AcqRel);
    if prev == visible {
        return;
    }
    let Some(wv) = window.app_handle().get_webview("main") else {
        let _ = WINDOWS_MAIN_VISIBLE.compare_exchange(
            visible,
            prev,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
        return;
    };
    if wv
        .with_webview(move |platform| {
            let controller = platform.controller();
            // Halt GPU compositing, WebGL, and rAF while minimized without calling TrySuspend()
            // so background audio playback continues uninterrupted.
            let _ = unsafe { controller.SetIsVisible(visible) };
            if visible {
                unsafe { windows_window::sync_controller_to_parent(&controller) };
            }
            if let Ok(core) = unsafe { controller.CoreWebView2() } {
                if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                    let level = if visible {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    };
                    let _ = unsafe { core19.SetMemoryUsageTargetLevel(level) };
                }
            }
        })
        .is_err()
    {
        let _ = WINDOWS_MAIN_VISIBLE.compare_exchange(
            visible,
            prev,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }
}

#[cfg(target_env = "ohos")]
static OHOS_BACK_INTERCEPT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

#[tauri::command]
fn notify_app_foreground(hidden_ms: u64) {
    if hidden_ms >= 5_000 {
        let _ = net_pool::evict_pools_on_resume();
    }
}

/// 鸿蒙系统边缘返回拦截开关：前端存在子页/弹层/全屏/非首页时拦截并派发 `hg:ohos-back`，
/// 位于首页根层级且无覆层时置 false，交回鸿蒙系统执行默认退后台。
#[tauri::command]
fn set_back_intercept(enabled: bool) -> Result<(), String> {
    #[cfg(target_env = "ohos")]
    OHOS_BACK_INTERCEPT.store(enabled, std::sync::atomic::Ordering::Relaxed);
    #[cfg(not(target_env = "ohos"))]
    let _ = enabled;
    Ok(())
}

/// 返回宿主原生系统深浅色（仅 HarmonyOS 在 ArkWeb 默认关闭 `darkMode` 时由原生配置提供）。
#[tauri::command]
fn system_theme() -> Option<String> {
    #[cfg(target_env = "ohos")]
    {
        ohos_window::system_theme().map(str::to_owned)
    }
    #[cfg(not(target_env = "ohos"))]
    {
        None
    }
}

/// 返回宿主原生系统粗体文字状态（iOS `UIAccessibilityIsBoldTextEnabled`、HarmonyOS `fontWeightScale`；
/// Android 经 `__HG_ANDROID__.getFontWeightAdjustment()` 同步读取，桌面端无系统级全局粗体开关返回 `None`）。
#[tauri::command]
async fn system_bold_text() -> Option<bool> {
    #[cfg(target_os = "ios")]
    {
        Some(ios_layout::system_bold_text())
    }
    #[cfg(target_env = "ohos")]
    {
        ohos_window::system_bold_text().await
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        None
    }
}

/// 同步 iOS 状态栏图标色，以及 HarmonyOS 系统栏图标色与窗口底色。
#[tauri::command]
async fn set_system_bar_theme(app: tauri::AppHandle, dark: bool) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    if let Some(window) = app.get_webview_window("main") {
        ios_layout::set_status_bar_theme(window.as_ref(), dark);
    }
    #[cfg(target_env = "ohos")]
    ohos_window::set_system_bar_theme(dark).await;
    #[cfg(not(target_os = "ios"))]
    let _ = &app;
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    let _ = dark;
    Ok(())
}

/// 同步当前应用深浅色主题与安全验证窗本地化标题/操作按钮文案到原生壳（供隔离验证窗与移动端卡片匹配主题）。
#[tauri::command]
fn sync_app_theme(
    dark: bool,
    verify_title: Option<String>,
    save_label: Option<String>,
    reload_label: Option<String>,
    cancel_label: Option<String>,
) -> Result<(), String> {
    source::browser_fetch::set_app_theme_dark(dark);
    source::browser_fetch::set_app_verify_title(verify_title);
    source::browser_fetch::set_app_capture_labels(save_label, reload_label, cancel_label);
    Ok(())
}

#[cfg(target_os = "macos")]
extern "C" {
    fn hghubx_macos_set_app_icon_png(bytes: *const u8, len: usize);
}

#[tauri::command]
fn sync_window_surface_icon(
    app: tauri::AppHandle,
    rgba_base64: Option<String>,
    png_base64: Option<String>,
    width: u32,
    height: u32,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use base64::Engine;
        let _ = (&app, rgba_base64, width, height);
        match png_base64 {
            Some(encoded) if encoded.len() <= 2 * 1024 * 1024 => {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded.as_bytes()) {
                    if !bytes.is_empty() {
                        // SAFETY: hghubx_macos_set_app_icon_png synchronously copies bytes into NSData before returning.
                        unsafe { hghubx_macos_set_app_icon_png(bytes.as_ptr(), bytes.len()); }
                    }
                }
            }
            Some(_) => {}
            None => {
                // SAFETY: NULL + 0 resets the runtime Dock icon back to the bundle icon.
                unsafe { hghubx_macos_set_app_icon_png(std::ptr::null(), 0); }
            }
        }
    }
    #[cfg(any(target_os = "windows", all(target_os = "linux", not(target_env = "ohos"))))]
    {
        use base64::Engine;
        let _ = png_base64;
        if let Some(window) = app.get_webview_window("main") {
            match rgba_base64 {
                Some(encoded)
                    if width > 0
                        && height > 0
                        && width <= 512
                        && height <= 512
                        && encoded.len() <= 2 * 1024 * 1024 =>
                {
                    if let Ok(rgba) =
                        base64::engine::general_purpose::STANDARD.decode(encoded.as_bytes())
                    {
                        let expected = (width as usize)
                            .saturating_mul(height as usize)
                            .saturating_mul(4);
                        if rgba.len() == expected {
                            let _ = window.set_icon(tauri::image::Image::new_owned(
                                rgba, width, height,
                            ));
                        }
                    }
                }
                Some(_) => {}
                None => {
                    if let Some(default_icon) = app.default_window_icon() {
                        let _ = window.set_icon(default_icon.clone());
                    }
                }
            }
        }
    }
    #[cfg(not(any(
        target_os = "macos",
        target_os = "windows",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        let _ = (&app, rgba_base64, png_base64, width, height);
    }
    Ok(())
}

/// 桌面端将已打开的安全验证小窗置前聚焦（移动端为空操作）。
#[tauri::command]
fn browser_verify_focus() -> Result<(), String> {
    source::browser_fetch::focus_active_verify_window();
    Ok(())
}

/// 桌面端从主窗遮罩取消当前安全验证小窗（移动端为空操作）。
#[tauri::command]
fn browser_verify_cancel() -> Result<(), String> {
    source::browser_fetch::cancel_active_verify_window();
    Ok(())
}

/// 移动端原生触觉反馈：iOS 走 UIKit FeedbackGenerator，HarmonyOS 走 SensorServiceKit 桥接插件；
/// Android 仍由 WebView 注入的 `__HG_HAPTIC__` 直接触发，桌面端为空操作。
#[tauri::command]
async fn trigger_haptic(
    app: tauri::AppHandle,
    kind: String,
    level: String,
    duration_ms: u32,
    amplitude: u8,
) -> Result<(), String> {
    let kind = match kind.as_str() {
        "tap" | "tick" | "medium" | "heavy" => kind.as_str(),
        _ => return Err(i18n_err::key("error.hapticInvalidKind")),
    };
    let level = match level.as_str() {
        "light" | "medium" | "strong" => level.as_str(),
        "off" => return Ok(()),
        _ => return Err(i18n_err::key("error.hapticInvalidLevel")),
    };
    let duration_ms = duration_ms.clamp(1, 80);
    let amplitude = amplitude.clamp(1, 255);
    #[cfg(target_os = "ios")]
    {
        let _ = (duration_ms, amplitude);
        ios_layout::trigger_haptic(&app, kind, level);
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = &app;
        ohos_haptic::trigger_haptic(kind, level, duration_ms, amplitude).await?;
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        let _ = (&app, kind, level, duration_ms, amplitude);
    }
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeQrScanResult {
    pub(crate) outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) detail: Option<String>,
}

/// 调起宿主原生二维码扫描界面（HarmonyOS 经 `@kit.ScanKit` 承担，其余平台返回 `unavailable` 并回退 WebView 相机）。
#[tauri::command]
async fn scan_qr_native() -> NativeQrScanResult {
    #[cfg(target_env = "ohos")]
    {
        ohos_scan::scan_qr().await
    }
    #[cfg(not(target_env = "ohos"))]
    {
        NativeQrScanResult {
            outcome: "unavailable".to_string(),
            value: None,
            detail: None,
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_env = "ohos"), allow(dead_code))]
pub(crate) struct NativeMediaSessionPayload {
    pub(crate) title: String,
    pub(crate) artist: String,
    pub(crate) album: String,
    pub(crate) playing: bool,
    pub(crate) position_ms: u64,
    pub(crate) duration_ms: u64,
    pub(crate) playback_rate: f64,
    pub(crate) can_prev: bool,
    pub(crate) can_next: bool,
    pub(crate) background_play: bool,
    #[serde(default)]
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) muted: bool,
    #[serde(default)]
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) buffering: bool,
    #[serde(default)]
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) pip_active: bool,
    pub(crate) artwork_key: String,
    pub(crate) artwork_base64: Option<String>,
}

/// 同步系统原生媒体会话与后台音频保活状态（iOS 驱动 AVAudioSession，HarmonyOS 经
/// `@kit.AVSessionKit` / `@kit.BackgroundTasksKit` 桥接，其余平台由各自桥接或 Web MediaSession 处理）。
#[tauri::command]
async fn sync_native_media_session(
    app: tauri::AppHandle,
    state: NativeMediaSessionPayload,
) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let _ = &app;
        let playing = state.playing;
        let background_play = state.background_play;
        let muted = state.muted;
        let buffering = state.buffering;
        let pip_active = state.pip_active;
        let _ = tauri::async_runtime::spawn_blocking(move || {
            ios_media_session::sync(playing, background_play, muted, buffering, pip_active);
        })
        .await;
        Ok(())
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = &app;
        ohos_media::sync_media_session(state).await
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        let _ = (&app, state);
        Ok(())
    }
}

/// 释放系统原生媒体会话并恢复音频焦点 / 停止后台音频长时任务。
#[tauri::command]
async fn clear_native_media_session(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        let _ = &app;
        ios_media_session::clear();
        Ok(())
    }
    #[cfg(target_env = "ohos")]
    {
        let _ = &app;
        ohos_media::clear_media_session().await
    }
    #[cfg(not(any(target_os = "ios", target_env = "ohos")))]
    {
        let _ = &app;
        Ok(())
    }
}

fn allowed_dev_host(host: &str) -> bool {
    if matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") {
        return true;
    }
    if let Some(configured) = option_env!("TAURI_DEV_HOST") {
        if host.eq_ignore_ascii_case(configured.trim()) {
            return true;
        }
    }
    std::env::var("TAURI_DEV_HOST")
        .ok()
        .is_some_and(|v| host.eq_ignore_ascii_case(v.trim()))
}

fn allowed_frontend_origin(origin: &str) -> bool {
    if matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    // 移动端开发可能使用 TAURI_DEV_HOST；严格模式下仅放行本机或显式配置的 TAURI_DEV_HOST。
    cfg!(debug_assertions)
        && url::Url::parse(origin).is_ok_and(|u| {
            u.scheme() == "http"
                && u.port() == Some(1420)
                && (!network_policy::strict_security()
                    || u.host_str().is_some_and(allowed_dev_host))
        })
}

#[cfg(all(desktop, not(target_env = "ohos")))]
fn focus_main_window(app: &tauri::AppHandle) {
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    {
        linux_activation::focus_main_window(app, None);
    }
    #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
    if let Some(win) = app.get_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg(not(target_os = "android"))]
const MAX_DEEP_LINK_BYTES: usize = 8192;

#[cfg(not(target_os = "android"))]
fn sanitize_deep_link(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_DEEP_LINK_BYTES
        || !trimmed
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("hghubx://"))
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed)
}

#[cfg(not(target_os = "android"))]
pub(crate) fn deliver_deep_link(app: &tauri::AppHandle, raw: &str) {
    deliver_deep_link_inner(app, raw, true);
}

#[cfg(not(target_os = "android"))]
fn deliver_deep_link_inner(app: &tauri::AppHandle, raw: &str, focus: bool) {
    use tauri::Emitter;

    let Some(trimmed) = sanitize_deep_link(raw) else {
        return;
    };
    source::commands::set_pending_deep_link(trimmed.to_string());
    #[cfg(all(desktop, not(target_env = "ohos")))]
    if focus {
        focus_main_window(app);
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let _ = focus;
    let _ = app.emit("hg:deep-link", trimmed);
    #[cfg(all(desktop, not(target_env = "ohos")))]
    let main_webview = app.get_webview("main");
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    let main_webview = app.get_webview_window("main");
    if let Some(win) = main_webview {
        if let Ok(quoted) = serde_json::to_string(trimmed) {
            let quoted = quoted
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029");
            let script = format!(
                "(function(){{if(window.__HG_DEEP_LINK_HANDLED__==={q})return;window.__HG_DEEP_LINK__={q};window.dispatchEvent(new CustomEvent('hg:deep-link',{{detail:{q}}}));}})();",
                q = quoted
            );
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            {
                let _ = app.run_on_main_thread(move || {
                    let _ = win.eval(&script);
                });
            }
            #[cfg(not(any(target_os = "ios", target_os = "macos")))]
            {
                let _ = win.eval(&script);
            }
        }
    }
}

static TOKIO_RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> =
    std::sync::OnceLock::new();

pub(crate) fn runtime_handle() -> Option<tokio::runtime::Handle> {
    tokio::runtime::Handle::try_current()
        .ok()
        .or_else(|| TOKIO_RUNTIME.get().map(|rt| rt.handle().clone()))
}

fn init_bounded_tokio_runtime() {
    if TOKIO_RUNTIME.get().is_some() {
        return;
    }
    let workers = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(2)
        .clamp(2, 8);
    if let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .max_blocking_threads(128)
        .thread_keep_alive(std::time::Duration::from_secs(30))
        .enable_all()
        .build()
    {
        let handle = rt.handle().clone();
        if TOKIO_RUNTIME.set(rt).is_ok() {
            tauri::async_runtime::set(handle);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[cfg_attr(target_env = "ohos", tauri::ohos::entry_point)]
pub fn run() {
    logging::install_panic_hook(net::redact_error_proxy_auth);
    let _ = rustls::crypto::ring::default_provider().install_default();
    init_bounded_tokio_runtime();
    let builder = tauri::Builder::default();
    #[cfg(any(target_os = "windows", target_os = "macos", all(target_os = "linux", not(target_env = "ohos"))))]
    let builder = if let Some(public_key) = updater::desktop::public_key() {
        builder.plugin(tauri_plugin_updater::Builder::new().pubkey(public_key).build())
    } else {
        builder
    };
    #[cfg(all(desktop, not(target_env = "ohos")))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
            let (activation_token, args) = linux_activation::extract_activation_token(&argv);
            #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
            let args: Vec<&str> = argv.iter().skip(1).map(String::as_str).collect();

            #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
            linux_activation::focus_main_window(app, activation_token);
            #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
            focus_main_window(app);

            if let Some(link) = args.iter().copied().find_map(sanitize_deep_link) {
                deliver_deep_link_inner(app, link, false);
            }
            let cwd_path = (!cwd.is_empty()).then(|| std::path::Path::new(cwd.as_str()));
            for arg in args {
                source::file_import::enqueue_desktop_arg(
                    app,
                    std::ffi::OsStr::new(arg),
                    cwd_path,
                );
            }
        }))
        .plugin(tauri_plugin_deep_link::init());
    let session_store = std::sync::Arc::new(session::SessionStore::new());
    let app = builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .manage(std::sync::Arc::clone(&session_store))
        .manage(Api::with_session(session_store))
        .on_page_load(|webview, payload| {
            #[cfg(all(desktop, not(target_env = "ohos")))]
            if source::browser_fetch::is_browser_fetch_label(webview.label()) {
                match payload.event() {
                    tauri::webview::PageLoadEvent::Started => {
                        source::browser_fetch::on_page_load_started(webview.label(), payload.url());
                    }
                    tauri::webview::PageLoadEvent::Finished => {
                        source::browser_fetch::on_page_load_finished(webview.label(), payload.url());
                    }
                }
            }
            #[cfg(target_os = "macos")]
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Finished
            {
                restore_macos_webview_opaque(webview);
            }
            #[cfg(target_os = "ios")]
            if webview.label() == "main" {
                let finished = payload.event() == tauri::webview::PageLoadEvent::Finished;
                ios_layout::apply(webview, finished);
                if finished {
                    // 默认关闭 WKWebView 文本交互，消除视频长按快进时的系统放大镜。
                    // 前端在输入框聚焦时再按需打开（见 api::set_text_interaction）。
                    ios_layout::set_text_interaction_on_webview(webview, false);
                    let wv = (*webview).clone();
                    tauri::async_runtime::spawn(async move {
                        for delay_ms in [80_u64, 350] {
                            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                            ios_layout::apply(&wv, true);
                        }
                    });
                }
            }
            #[cfg(not(any(target_os = "ios", all(desktop, not(target_env = "ohos")))))]
            let _ = (webview, payload);
        })
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if window.label() == "main" {
                        source::browser_fetch::clear_all(Some(window.app_handle()));
                    } else if source::browser_fetch::on_window_close_requested(window.label()) {
                        api.prevent_close();
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    if window.label() == "main" {
                        source::browser_fetch::clear_all(Some(window.app_handle()));
                    }
                    source::browser_fetch::on_window_destroyed(window.label());
                }
                _ => {}
            }
            #[cfg(target_os = "windows")]
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::Resized(size) => {
                        let minimized = (size.width == 0 && size.height == 0)
                            || window.is_minimized().unwrap_or(false);
                        set_windows_main_visibility(window, !minimized);
                    }
                    tauri::WindowEvent::Focused(true) => {
                        if !window.is_minimized().unwrap_or(false) {
                            set_windows_main_visibility(window, true);
                        }
                    }
                    _ => {}
                }
            }
            #[cfg(target_env = "ohos")]
            if let tauri::WindowEvent::ThemeChanged(theme) = event {
                use tauri::Emitter;
                let value = match theme {
                    tauri::Theme::Dark => "dark",
                    _ => "light",
                };
                let _ = window.app_handle().emit("hg:system-theme", value);
            }
        })
        .setup(|app| {
            source::browser_fetch::bind_app(app.handle().clone());
            #[cfg(all(desktop, not(target_env = "ohos")))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;

                if let Some(link) = std::env::args()
                    .skip(1)
                    .find_map(|a| sanitize_deep_link(&a).map(str::to_owned))
                {
                    source::commands::set_pending_deep_link(link);
                } else if let Ok(Some(urls)) = app.deep_link().get_current() {
                    if let Some(url) = urls
                        .into_iter()
                        .find_map(|u| sanitize_deep_link(u.as_str()).map(str::to_owned))
                    {
                        source::commands::set_pending_deep_link(url);
                    }
                }

                for arg in std::env::args_os().skip(1) {
                    source::file_import::enqueue_desktop_arg(app.handle(), &arg, None);
                }

                #[cfg(target_os = "macos")]
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    for url in urls {
                        if url.scheme().eq_ignore_ascii_case("file") {
                            source::file_import::enqueue_file_url(app.handle(), &url);
                        }
                    }
                }

                #[cfg(any(target_os = "windows", all(target_os = "linux", not(target_env = "ohos"))))]
                {
                    let _ = app.deep_link().register_all();
                }

                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        if url.scheme().eq_ignore_ascii_case("hghubx")
                            && sanitize_deep_link(url.as_str()).is_some()
                        {
                            deliver_deep_link(&handle, url.as_str());
                            break;
                        }
                    }
                });
            }
            if let Ok(dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&dir);
                logging::bind(&dir);
                // 上次选择的线路（设置 → 线路）在启动时恢复
                net::bind_base(&dir);
                cache::bind(&dir);
                playback_log::bind(&dir);
                source::bind(&dir);
                i18n_packs::bind(&dir);
                let state: tauri::State<Api> = app.state();
                state.session.bind_with_lazy_migration(dir, || {
                    (
                        source::installed_source_origins(),
                        net::persisted_line_binding(),
                    )
                });
            }
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                playback_log::bind_export_dir(&cache_dir.join("exports"));
                tauri::async_runtime::spawn_blocking(move || {
                    updater::cleanup_tv_updates(&cache_dir);
                });
            }
            // Linux 的 <video> 由 GStreamer 播放，它只认常规 HTTP scheme；
            // 这里起一个 loopback 代理，前端与 m3u8 改写都指向它（见 linux_http.rs）
            #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
            linux_http::start();
            #[cfg(target_os = "ios")]
            {
                ios_layout::bind_file_open_app(app.handle().clone());
                ios_layout::install_bold_text_observer(app.handle().clone());
                ios_media_session::bind_app(app.handle().clone());
            }
            // macOS 主窗口在此创建：先按系统红绿灯尺寸算出居中位置（见 macos_titlebar.rs）
            #[cfg(target_os = "macos")]
            macos_titlebar::create_main_window(app)?;
            Ok(())
        })
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("navigation-guard")
                .on_webview_ready(|webview| {
                    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
                    if webview.label() == "main" {
                        linux_webview::configure(&webview);
                    }
                    #[cfg(target_os = "windows")]
                    if webview.label() == "main" {
                        windows_window::install_main_webview_bounds_sync(&webview);
                    }
                    #[cfg(not(any(
                        target_os = "windows",
                        all(target_os = "linux", not(target_env = "ohos"))
                    )))]
                    let _ = webview;
                })
                .on_navigation(|webview, url| {
                    if source::browser_fetch::is_browser_fetch_label(webview.label()) {
                        return source::browser_fetch::allow_webview_navigation(webview.label(), url);
                    }
                    let host = url.host_str().unwrap_or("");
                    (url.scheme() == "tauri" && host == "localhost")
                        // Android 上自定义协议表现为 http://<scheme>.localhost，WebView 有时把它
                        // 当成一次导航进来。这是进程内的媒体代理地址，不出网，严格模式也不该拦。
                        || (matches!(url.scheme(), "http" | "https") && network_policy::is_internal_webview_host(host))
                        || allowed_frontend_origin(&url.origin().ascii_serialization())
                })
                .build(),
        )
        .register_asynchronous_uri_scheme_protocol("hg", |ctx, request, responder| {
            #[cfg(any(target_os = "ios", target_os = "macos"))]
            let app = ctx.app_handle().clone();
            #[cfg(not(any(target_os = "ios", target_os = "macos")))]
            let _ = ctx;
            let request_origin = request
                .headers()
                .get("Origin")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let log_req = playback_log::enabled().then(|| {
                let method = request.method().as_str().to_owned();
                let raw_range = request
                    .headers()
                    .get("Range")
                    .and_then(|v| v.to_str().ok())
                    .filter(|v| {
                        v.len() <= 100
                            && v.bytes().all(|b| b.is_ascii_digit() || b"bytes=,- ".contains(&b))
                    })
                    .map(str::to_owned);
                (method, raw_range)
            });
            // 部分 Android WebView 在拦截 http://<scheme>.localhost 时给不出 Origin（或给空串），
            // 严格模式下会被误判成外部来源直接 403 —— 这就是「接口通了、m3u8 却立刻 networkError」。
            // 这条通道只通向 media::handle 的 /img /hls /seg，后端仍按严格模式做 SSRF 校验，
            // 所以缺 Origin 放行不等于开了个开放代理。
            let origin_ok = match request_origin.as_deref() {
                // WebView 拦截自定义协议时可能是 None、空串，甚至字面量 "null"（sandbox 语义）
                None | Some("") | Some("null") => true,
                Some(origin) => allowed_frontend_origin(origin),
            };
            if !origin_ok {
                if playback_log::enabled() {
                    playback_log::record("security.origin_denied", serde_json::json!({"origin_null": request_origin.as_deref() == Some("null")}));
                }
                responder.respond(media::respond(403, "text/plain", b"origin denied".to_vec(), "no-store"));
                return;
            }
            let uri = request.uri().clone();
            let path = uri.path().to_string();
            let query = uri.query().unwrap_or("").to_string();
            // iOS 原生播放器会用小范围请求探测资源。只处理无条件、单头 GET Range；
            // 尚无 ETag/Last-Modified 可校验时，If-Range 保守退回完整响应。
            let range = if request.method() == tauri::http::Method::GET
                && !request.headers().contains_key("If-Range")
                && request.headers().get_all("Range").iter().count() == 1
            {
                request.headers().get("Range").and_then(|v| v.to_str().ok()).map(str::to_owned)
            } else {
                None
            };
            // 自定义协议基址随平台不同，统一定义在 media::LOCAL_ORIGIN
            // （Windows/Android 是 http://<scheme>.localhost，macOS/iOS/Linux 是 <scheme>://localhost）。
            // 它同时是 m3u8 分片/key 改写用的前缀，必须与前端 src/shared/api/api.ts 的 LOCAL 一致。
            tauri::async_runtime::spawn(async move {
                if let Some((method, log_range)) = log_req {
                    let resource = url::form_urlencoded::parse(query.as_bytes())
                        .find(|(key, _)| key == "u")
                        .map(|(_, value)| playback_log::resource_id(&value));
                    let route = match path.as_str() { "/hls" => "playlist", "/seg" => "segment_or_key", "/img" => "image", _ => "unknown" };
                    let origin_kind = match request_origin.as_deref() { None => "missing", Some("null") => "null", Some(origin) if allowed_frontend_origin(origin) => "app", _ => "other" };
                    playback_log::record("protocol.request", serde_json::json!({"resource": resource, "route": route, "method": method, "range": log_range, "origin_kind": origin_kind}));
                }
                let mut resp = media::handle(&path, &query, media::LOCAL_ORIGIN, range.as_deref()).await;
                if let Some(origin) =
                    request_origin.and_then(|s| tauri::http::HeaderValue::from_str(&s).ok())
                {
                    resp.headers_mut()
                        .insert("Access-Control-Allow-Origin", origin);
                    resp.headers_mut()
                        .insert("Vary", tauri::http::HeaderValue::from_static("Origin"));
                } else {
                    // WKWebView 内部页面可能不给 Origin；这时回 * 才能拿到分片
                    resp.headers_mut()
                        .insert("Access-Control-Allow-Origin", tauri::http::HeaderValue::from_static("*"));
                }
                #[cfg(any(target_os = "ios", target_os = "macos"))]
                {
                    // WKURLSchemeTask 的回调必须与 WebKit 主线程 stopURLSchemeTask 串行，
                    // 避免在 Tokio 工作线程直接 respond() 与快速切流取消竞态导致 WKWebView 僵死。
                    let _ = app.run_on_main_thread(move || {
                        responder.respond(resp);
                    });
                }
                #[cfg(not(any(target_os = "ios", target_os = "macos")))]
                responder.respond(resp);
            });
        })
        .invoke_handler(tauri::generate_handler![
            api::platform::app_boot,
            media_http_origin,
            native_player::native_player_command,
            native_player::native_player_frame,
            library::saved::library_saved_list,
            library::saved::library_save,
            library::saved::library_saved_connect,
            library::saved::library_saved_remove,
            library::saved::library_local_progress,
            library::saved::library_local_resume,
            library::saved::library_recent,
            library::saved::library_recent_remove,
            library::details::library_detail,
            library::metadata::library_metadata,
            library::details::library_set_favorite,
            library::details::library_portrait,
            library::artwork::library_resume,
            library::artwork::library_latest,
            library::artwork::library_favorites,
            library::artwork::library_search,
            library::artwork::library_poster,
            library::library_connect,
            library::library_list,
            library::library_disconnect,
            library::progress::library_playback_info,
            library::progress::library_report_playback,
            media_flv::media_flv_open,
            media_flv::media_flv_close,
            media_stats::media_rx_bytes,
            set_back_intercept,
            system_theme,
            system_bold_text,
            set_system_bar_theme,
            sync_app_theme,
            sync_window_surface_icon,
            browser_verify_focus,
            browser_verify_cancel,
            source::commands::browser_verify_confirm,
            source::commands::browser_verify_reload,
            source::commands::browser_verify_bounds,
            trigger_haptic,
            scan_qr_native,
            sync_native_media_session,
            clear_native_media_session,
            playback_log::playback_log_status,
            playback_log::playback_log_set,
            playback_log::playback_log_set_limit,
            playback_log::playback_log_clear,
            playback_log::playback_log_write,
            playback_log::playback_log_export_full,
            playback_log::playback_log_reveal_export,
            api::platform::security_set,
            api::platform::debug_log,
            api::platform::net_diag,
            api::lines::line_state,
            api::lines::line_set,
            api::lines::line_custom_set,
            api::lines::line_reset,
            api::lines::line_cancel,
            api::lines::line_mirrors,
            api::lines::line_probe,
            api::lines::line_auto,
            api::lines::line_try_main,
            api::lines::line_health,
            api::lines::proxy_state,
            api::lines::proxy_set,
            api::lines::proxy_test,
            api::update::check_update,
            api::update::download_tv_update,
            api::update::cancel_tv_update,
            updater::download_android_update,
            updater::cancel_android_update,
            updater::desktop_update_capability,
            updater::reserve_desktop_update,
            updater::install_desktop_update,
            updater::cancel_desktop_update,
            api::update::open_url,
            api::platform::set_orientation,
            set_immersive,
            sync_ios_layout,
            notify_app_foreground,
            desktop_portrait::desktop_portrait_enter,
            desktop_portrait::desktop_portrait_capture_dock,
            desktop_portrait::desktop_portrait_exit,
            desktop_mini_pip::desktop_mini_pip_enter,
            desktop_mini_pip::desktop_mini_pip_capture,
            desktop_mini_pip::desktop_mini_pip_exit,
            api::platform::set_text_interaction,
            api::platform::hls_ad_filter_set,
            api::account::api_login,
            api::account::api_register,
            source::auth::api_auth_send_code,
            source::auth::api_auth_captcha,
            api::account::api_logout,
            api::account::api_me,
            api::account::api_account_history,
            api::account::api_account_history_record,
            api::account::api_account_history_delete,
            api::feed::api_feed,
            api::feed::api_original_videos,
            api::feed::api_topics,
            api::feed::api_topic,
            api::feed::api_tags,
            api::feed::api_hot_tags,
            api::feed::api_tag_videos,
            api::feed::api_post_tag,
            api::feed::api_category,
            categories::api_categories,
            api::feed::api_rank,
            api::feed::api_search,
            api::feed::api_search_hot,
            api::platform::cache_stats,
            api::platform::cache_clear,
            api::platform::cache_set_limit,
            api::feed::api_posts,
            api::feed::api_post,
            api::feed::api_post_playback,
            api::interact::api_post_like,
            api::interact::api_post_collect,
            api::interact::api_post_comments,
            api::feed::api_post_categories,
            api::feed::api_post_category,
            api::feed::api_related,
            api::feed::api_following,
            api::feed::api_user,
            api::feed::api_user_stats,
            api::feed::api_user_videos,
            authors::api_popular_authors,
            api::video::api_video,
            api::video::api_play,
            api::video::api_comments,
            api::video::api_comment_send,
            danmaku::danmaku_test_server,
            danmaku::danmaku_search,
            danmaku::danmaku_bangumi,
            danmaku::danmaku_match,
            danmaku::danmaku_fetch_comments,
            danmaku::danmaku_fetch_url,
            danmaku::danmaku_source_fetch,
            api::interact::api_like,
            api::interact::api_collect,
            api::interact::api_follow,
            source::commands::source_state,
            source::commands::source_import,
            source::commands::source_resolve_import,
            source::commands::source_preview_import,
            source::commands::source_commit_preview,
            source::commands::source_discard_preview,
            source::commands::source_resolve_file_import,
            source::commands::source_import_subscription,
            source::commands::source_probe_subscription,
            source::commands::source_activate,
            source::commands::source_rollback,
            source::commands::source_remove,
            source::commands::source_remove_many,
            source::commands::source_set_allow_untrusted,
            source::commands::source_create_share_link,
            source::commands::source_check_update,
            source::commands::source_test,
            source::commands::source_cookie_status,
            source::commands::source_cookie_list_all,
            source::commands::source_import_cookies,
            source::commands::source_clear_cookies,
            source::commands::source_clear_all_cookies,
            source::commands::source_verify_site,
            source::commands::source_sessions,
            source::commands::source_video_detail,
            source::commands::source_post_detail,
            source::commands::source_search,
            source::commands::source_take_deep_link,
            source::browser_fetch::source_browser_fetch_complete,
            source::file_import::source_peek_file_import,
            source::icon::source_icons_cached,
            source::icon::source_icon_get,
            source::file_import::source_ack_file_import,
            source::lan::legacy::source_lan_push_start,
            source::lan::legacy::source_lan_push_stop,
            source::lan::legacy::source_lan_push_status,
            source::lan::legacy::source_lan_push_to_tv,
            source::lan::legacy::tv_peer_start,
            source::lan::legacy::tv_peer_update_snapshot,
            source::lan::legacy::tv_peer_discover,
            source::lan::legacy::tv_peer_list,
            source::lan::legacy::tv_peer_remove,
            source::lan::legacy::tv_peer_pair_qr,
            source::lan::legacy::tv_peer_pair_code,
            source::lan::legacy::tv_peer_sync,
            source::lan::lan_set_platform_interfaces,
            source::lan::lan_session_start,
            source::lan::lan_session_stop,
            source::lan::lan_session_update_config,
            source::lan::lan_get_config,
            source::lan::lan_discover_refresh,
            source::lan::lan_connect,
            source::lan::lan_connect_cancel,
            source::lan::lan_respond_request,
            source::lan::lan_disconnect,
            source::lan::lan_fetch_peer_catalog,
            source::lan::lan_push_sources,
            source::lan::lan_push_source_cookies,
            source::lan::lan_pull_sources,
            source::lan::lan_sync_state,
            source::lan::lan_update_local_snapshot,
            source::lan::lan_send_handoff,
            source::lan::lan_list_peers,
            source::lan::lan_unpair_peer,
            i18n_packs::commands::i18n_fetch_registry,
            i18n_packs::commands::i18n_download_pack,
            i18n_packs::commands::i18n_list_installed,
            i18n_packs::commands::i18n_read_pack,
            i18n_packs::commands::i18n_remove_pack,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    #[cfg(target_os = "ios")]
    ios_layout::install_cold_start_file_open_hook();
    // OpenHarmony 的 `module.init()` 在 `run()` 返回后立刻调用 `create_lifecycle_handle()`
    // 对 `ohos_app.bridge_plugin_declarations()` 拍不可变快照并由 ArkTS `BridgeHost.configurePlugins()`
    // 锁死已安装插件列表；而 OHOS 上 `app.run()` 是非阻塞回调驱动循环，`.setup()` 会延后到
    // 随后的 `Ready` 事件才执行。所有自定义 `BridgePlugin` 必须在 `build()` 后、`app.run()` 前同步登记。
    #[cfg(target_env = "ohos")]
    register_ohos_bridge_plugins(app.handle());
    app.run(|app_handle, event| {
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            #[cfg(target_os = "ios")]
            ios_media_session::clear();
            if let Some(session) = app_handle.try_state::<std::sync::Arc<session::SessionStore>>() {
                session.flush_persist_sync();
            }
            source::flush_kv();
            playback_log::flush();
            logging::flush();
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { urls } = event {
            let mut has_file = false;
            for url in &urls {
                if url.scheme().eq_ignore_ascii_case("file") {
                    has_file = true;
                    source::file_import::enqueue_file_url(app_handle, url);
                }
                #[cfg(target_os = "ios")]
                if url.scheme().eq_ignore_ascii_case("hghubx") {
                    deliver_deep_link(app_handle, url.as_str());
                }
            }
            #[cfg(target_os = "macos")]
            if has_file {
                focus_main_window(app_handle);
            }
            #[cfg(target_os = "ios")]
            let _ = has_file;
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        let _ = app_handle;
    });
}

#[cfg(target_env = "ohos")]
fn register_ohos_bridge_plugins(app_handle: &tauri::AppHandle) {
    use tauri::Emitter;
    let Some(ohos_app) = tauri::ohos::APP
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
    else {
        eprintln!("[ohos] tauri::ohos::APP not initialized before app.run()");
        return;
    };
    ohos_window::register(&ohos_app, app_handle.clone());
    ohos_haptic::register(&ohos_app);
    ohos_media::register(&ohos_app, app_handle.clone());
    ohos_scan::register(&ohos_app);
    playback_log::register_ohos_share(&ohos_app);
    // 鸿蒙 MainPage.onBackPress 默认回退 true 会吞掉系统边缘返回手势；
    // 在此桥接至前端 `hg:ohos-back`，并按 `OHOS_BACK_INTERCEPT` 决定是否交回系统退后台。
    let back_handle = app_handle.clone();
    ohos_app.on_back_press_intercept(move || {
        if !OHOS_BACK_INTERCEPT.load(std::sync::atomic::Ordering::Relaxed) {
            return false;
        }
        let _ = back_handle.emit("hg:ohos-back", ());
        true
    });
}
