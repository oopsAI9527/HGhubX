//! iOS WKWebView safe-area & viewport normalization.
use std::ffi::c_void;

use objc2::{msg_send, rc::Retained};
use objc2_ui_kit::{UICoordinateSpace, UIScreen, UIScrollView, UIScrollViewContentInsetAdjustmentBehavior, UIView};
use objc2_web_kit::WKWebViewConfiguration;
use tauri::Manager;

extern "C" {
    fn hghubx_observe_duo_fold(webview: *mut c_void, refresh: std::ffi::c_int);
    fn hghubx_install_ios_file_open_hook(callback: extern "C" fn());
    fn hghubx_drain_ios_file_open_urls(
        visitor: extern "C" fn(*const std::ffi::c_char, *mut c_void),
        ctx: *mut c_void,
    );
}

const NUDGE_DUO_DEDUP_WINDOW: std::time::Duration = std::time::Duration::from_millis(1200);

static FILE_OPEN_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
static LAST_LAYOUT_SNAPSHOT: std::sync::Mutex<Option<IosLayoutSnapshot>> =
    std::sync::Mutex::new(None);
static LAST_NUDGED_FRAME: std::sync::Mutex<Option<[u64; 4]>> = std::sync::Mutex::new(None);
static LAST_DUO_JS: std::sync::Mutex<Option<(String, Option<std::time::Instant>)>> =
    std::sync::Mutex::new(None);

#[derive(Clone, Copy, PartialEq, Eq)]
struct IosLayoutSnapshot {
    view_frame: [u64; 4],
    view_bounds: [u64; 4],
    view_safe: [u64; 4],
    parent_frame: Option<[u64; 4]>,
    window_bounds: Option<[u64; 4]>,
    window_safe: Option<[u64; 4]>,
    scroll_inset: [u64; 4],
    scroll_adjusted_inset: [u64; 4],
    scroll_offset: [u64; 2],
    scroll_behavior: isize,
}

fn norm_bits(v: f64) -> u64 {
    if !v.is_finite() || v == 0.0 {
        0.0_f64.to_bits()
    } else {
        v.to_bits()
    }
}

extern "C" fn on_ios_pending_file_urls() {
    if let Some(app) = FILE_OPEN_APP.get() {
        drain_cold_start_file_urls(app);
    }
}

extern "C" fn collect_ios_file_url(raw: *const std::ffi::c_char, ctx: *mut c_void) {
    if raw.is_null() || ctx.is_null() {
        return;
    }
    unsafe {
        if let Ok(text) = std::ffi::CStr::from_ptr(raw).to_str() {
            let out = &mut *(ctx as *mut Vec<String>);
            out.push(text.to_owned());
        }
    }
}

/// Hooks `TaoSceneDelegate`'s `scene:willConnectToSession:options:` after `Builder::build`
/// registers the class and before `UIApplicationMain` connects the initial scene.
pub(crate) fn install_cold_start_file_open_hook() {
    unsafe {
        hghubx_install_ios_file_open_hook(on_ios_pending_file_urls);
    }
}

/// Stores the `AppHandle` during `setup` and drains any cold-start file or deep-link URLs already captured.
pub(crate) fn bind_file_open_app(app: tauri::AppHandle) {
    let _ = FILE_OPEN_APP.set(app.clone());
    drain_cold_start_file_urls(&app);
}

fn drain_cold_start_file_urls(app: &tauri::AppHandle) {
    let mut urls: Vec<String> = Vec::new();
    unsafe {
        hghubx_drain_ios_file_open_urls(
            collect_ios_file_url,
            (&mut urls as *mut Vec<String>).cast::<c_void>(),
        );
    }
    for raw in urls {
        if let Ok(parsed) = url::Url::parse(&raw) {
            if parsed.scheme().eq_ignore_ascii_case("file") {
                crate::source::file_import::enqueue_file_url(app, &parsed);
            } else if parsed.scheme().eq_ignore_ascii_case("hghubx") {
                crate::deliver_deep_link(app, &raw);
            }
        }
    }
}

/// Wraps a local file read on iOS with `NSURL` security-scoped resource access when granted.
pub(crate) fn with_security_scoped_file<T>(path: &std::path::Path, f: impl FnOnce() -> T) -> T {
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    struct ScopeGuard(Option<Retained<AnyObject>>);
    impl Drop for ScopeGuard {
        fn drop(&mut self) {
            if let Some(url) = self.0.take() {
                objc2::rc::autoreleasepool(|_| unsafe {
                    let _: () = msg_send![&*url, stopAccessingSecurityScopedResource];
                });
            }
        }
    }

    let guard = CString::new(path.as_os_str().as_bytes())
        .ok()
        .and_then(|c_path| {
            objc2::rc::autoreleasepool(|_| unsafe {
                let ns_string_cls = AnyClass::get(c"NSString")?;
                let ns_url_cls = AnyClass::get(c"NSURL")?;
                let ns_path: Option<Retained<AnyObject>> =
                    msg_send![ns_string_cls, stringWithUTF8String: c_path.as_ptr()];
                let ns_path = ns_path?;
                let file_url: Option<Retained<AnyObject>> =
                    msg_send![ns_url_cls, fileURLWithPath: &*ns_path];
                let file_url = file_url?;
                let started: Bool = msg_send![&*file_url, startAccessingSecurityScopedResource];
                started.as_bool().then_some(file_url)
            })
        });
    let _scope = ScopeGuard(guard);
    f()
}

/// iOS 14.5+：WKWebView 长按会弹出系统文本选择放大镜（loupe）。
/// 纯 CSS `-webkit-user-select:none` 挡不住它；唯一可靠开关是
/// `WKPreferences.isTextInteractionEnabled = false`。代价是它会连 `<input>/<textarea>`
/// 一起禁用，因此默认关闭，前端在输入框获得焦点时再调用 `set_text_interaction` 重新打开。
pub(crate) fn set_text_interaction_on_webview(webview: &tauri::Webview, enabled: bool) {
    let _ = webview.with_webview(move |platform| {
        set_text_interaction(platform.inner(), enabled);
    });
}

fn set_text_interaction(inner: *mut c_void, enabled: bool) {
    unsafe {
        // objc2_web_kit 的 `WKWebView` 类型只在 macOS 导出；iOS 上 WKWebView 是 UIView 子类，
        // 这里把指针当 UIView 用，直接发 `configuration` selector，配置/偏好再走 iOS 可用的类型。
        let Some(view) = inner.cast::<UIView>().as_ref() else {
            return;
        };
        // 链接长按预览与文本选择放大镜同源触发，一并关掉，避免长按快进误弹预览。
        let config: Retained<WKWebViewConfiguration> = msg_send![view, configuration];
        let prefs = config.preferences();
        prefs.setTextInteractionEnabled(enabled);
        let can_set_pip: objc2::runtime::Bool = msg_send![
            &*config,
            respondsToSelector: objc2::sel!(setAllowsPictureInPictureMediaPlayback:)
        ];
        if can_set_pip.as_bool() {
            let _: () = msg_send![&*config, setAllowsPictureInPictureMediaPlayback: true];
        }
        let _: () = msg_send![view, setAllowsLinkPreview: false];
    }
}

/// 同步 iOS 全屏播放时的原生系统栏可见性与底部边缘手势延缓。
/// `TaoUIViewController` 已在 `UIWindow.rootViewController` 上声明这三个 setter
/// 并在赋值后自动触发 UIKit 外观与手势更新，无需额外 method swizzling。
pub(crate) fn set_immersive_on_webview(webview: &tauri::Webview, enabled: bool) {
    let _ = webview.with_webview(move |platform| unsafe {
        use objc2::runtime::{AnyObject, Bool};

        let Some(view) = platform.inner().cast::<UIView>().as_ref() else {
            return;
        };
        let Some(ui_window) = view.window() else {
            return;
        };
        let root_vc: Option<Retained<AnyObject>> = msg_send![&*ui_window, rootViewController];
        let Some(root_vc) = root_vc else {
            return;
        };

        let hidden = Bool::new(enabled);
        let sel_status = objc2::sel!(setPrefersStatusBarHidden:);
        let responds_status: Bool = msg_send![&*root_vc, respondsToSelector: sel_status];
        if responds_status.as_bool() {
            let _: () = msg_send![&*root_vc, setPrefersStatusBarHidden: hidden];
        }

        let sel_home = objc2::sel!(setPrefersHomeIndicatorAutoHidden:);
        let responds_home: Bool = msg_send![&*root_vc, respondsToSelector: sel_home];
        if responds_home.as_bool() {
            let _: () = msg_send![&*root_vc, setPrefersHomeIndicatorAutoHidden: hidden];
        }

        let sel_edges = objc2::sel!(setPreferredScreenEdgesDeferringSystemGestures:);
        let responds_edges: Bool = msg_send![&*root_vc, respondsToSelector: sel_edges];
        if responds_edges.as_bool() {
            // UIRectEdgeBottom = 1 << 2 = 4；UIRectEdgeNone = 0
            let edges: usize = if enabled { 4 } else { 0 };
            let _: () = msg_send![&*root_vc, setPreferredScreenEdgesDeferringSystemGestures: edges];
        }
    });
}

pub(crate) fn apply(webview: &tauri::Webview, nudge_frame: bool) {
    let Ok(dir) = webview.app_handle().path().app_data_dir() else {
        return;
    };
    let error_dir = dir.clone();
    let eval_wv = webview.clone();
    // Tauri dispatches this closure on the main thread while retaining the WKWebView.
    if let Err(error) = webview.with_webview(move |platform| unsafe {
        // WKWebView subclasses UIView; use UIKit's typed geometry methods rather than
        // hand-declaring CGRect/UIEdgeInsets Objective-C return ABIs.
        let Some(view) = platform.inner().cast::<UIView>().as_ref() else {
            tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::logging::append_debug(&dir, "[ios-layout] webview unavailable");
            });
            return;
        };
        let scroll: Retained<UIScrollView> = msg_send![view, scrollView];
        let parent = view.superview();
        let window = view.window();

        // After initial HTML has painted (`nudge_frame == true` on PageLoadEvent::Finished),
        // restore WKWebView + scrollView opacity (wry forces `opaque = NO` to prevent a
        // pre-paint white flash) so CoreAnimation skips per-frame full-screen alpha blending
        // and unlocks direct hardware video overlay scanout.
        if nudge_frame {
            let bg: Option<Retained<objc2::runtime::AnyObject>> = msg_send![view, backgroundColor];
            if let Some(bg) = bg {
                let _: () = msg_send![&*scroll, setBackgroundColor: &*bg];
            }
            if !view.isOpaque() {
                view.setOpaque(true);
            }
            if !scroll.isOpaque() {
                scroll.setOpaque(true);
            }
        }

        let mut layout_changed = false;

        // 1. Disable UIKit automatic safe-area contentInset adjustment on WKWebView's scrollView.
        // Without this, UIKit applies top+bottom safeAreaInsets (47+34 = 81pt) before
        // `viewport-fit=cover` is committed, shrinking the initial layout viewport height to
        // 844 - 81 = 763pt and leaving an 81pt unpainted band at the bottom until rotation.
        let mut behavior = scroll.contentInsetAdjustmentBehavior();
        if behavior != UIScrollViewContentInsetAdjustmentBehavior::Never {
            behavior = UIScrollViewContentInsetAdjustmentBehavior::Never;
            scroll.setContentInsetAdjustmentBehavior(behavior);
            layout_changed = true;
        }
        scroll.setAutomaticallyAdjustsScrollIndicatorInsets(false);

        let mut zero_insets = scroll.contentInset();
        zero_insets.top = 0.0;
        zero_insets.left = 0.0;
        zero_insets.bottom = 0.0;
        zero_insets.right = 0.0;
        let cur_insets = scroll.contentInset();
        if cur_insets.top != 0.0
            || cur_insets.left != 0.0
            || cur_insets.bottom != 0.0
            || cur_insets.right != 0.0
        {
            scroll.setContentInset(zero_insets);
            scroll.setScrollIndicatorInsets(zero_insets);
            layout_changed = true;
        }

        let mut zero_offset = scroll.contentOffset();
        zero_offset.x = 0.0;
        zero_offset.y = 0.0;
        let cur_offset = scroll.contentOffset();
        if cur_offset.x != 0.0 || cur_offset.y != 0.0 {
            scroll.setContentOffset(zero_offset);
            layout_changed = true;
        }

        // 2. Sync container and WKWebView frames to UIWindow.bounds(), and nudge WKWebView's frame
        // on page-load completion so WebKit's `_frameOrBoundsChanged` recomputes unobscured layout
        // viewport dimensions under `viewport-fit=cover` without needing a physical rotation.
        if let Some(win) = window.as_ref() {
            let target_frame = win.bounds();
            if target_frame.size.width > 0.0 && target_frame.size.height > 1.0 {
                if let Some(sup) = parent.as_ref() {
                    let sf = sup.frame();
                    if sf.origin.x != target_frame.origin.x
                        || sf.origin.y != target_frame.origin.y
                        || sf.size.width != target_frame.size.width
                        || sf.size.height != target_frame.size.height
                    {
                        sup.setFrame(target_frame);
                        layout_changed = true;
                    }
                }
                let vf = view.frame();
                let mismatch = vf.origin.x != target_frame.origin.x
                    || vf.origin.y != target_frame.origin.y
                    || vf.size.width != target_frame.size.width
                    || vf.size.height != target_frame.size.height;
                let target_bits = [
                    norm_bits(target_frame.origin.x),
                    norm_bits(target_frame.origin.y),
                    norm_bits(target_frame.size.width),
                    norm_bits(target_frame.size.height),
                ];
                let sai = scroll.adjustedContentInset();
                let insets_clean =
                    sai.top == 0.0 && sai.left == 0.0 && sai.bottom == 0.0 && sai.right == 0.0;
                let mut did_nudge = false;
                if nudge_frame {
                    let already_nudged = !layout_changed
                        && !mismatch
                        && insets_clean
                        && LAST_NUDGED_FRAME.lock().ok().and_then(|g| *g) == Some(target_bits);
                    if !already_nudged {
                        let mut nudged = target_frame;
                        nudged.size.height = target_frame.size.height - 1.0;
                        view.setFrame(nudged);
                        view.layoutIfNeeded();
                        view.setFrame(target_frame);
                        layout_changed = true;
                        did_nudge = true;
                        if let Ok(mut guard) = LAST_NUDGED_FRAME.lock() {
                            *guard = Some(target_bits);
                        }
                    }
                } else if mismatch {
                    view.setFrame(target_frame);
                    layout_changed = true;
                    if let Ok(mut guard) = LAST_NUDGED_FRAME.lock() {
                        *guard = None;
                    }
                }
                if layout_changed {
                    scroll.adjustedContentInsetDidChange();
                    view.setNeedsLayout();
                    view.layoutIfNeeded();
                }

                hghubx_observe_duo_fold(platform.inner(), did_nudge as std::ffi::c_int);
            } else {
                hghubx_observe_duo_fold(platform.inner(), nudge_frame as std::ffi::c_int);
            }

            // Push live window geometry, asymmetric safe-area insets, and (on iOS 27+)
            // UITraitCollection.verticalBarEdge to JS for experimental iPhone Duo layout.
            let mut wf = win.frame();
            let safe = win.safeAreaInsets();
            let mut screen_bounds = wf;
            let screen: Option<Retained<UIScreen>> = msg_send![&**win, screen];
            if let Some(screen) = screen {
                screen_bounds = screen.bounds();
                let screen_space = screen.coordinateSpace();
                wf = win.convertRect_toCoordinateSpace(win.bounds(), &screen_space);
            }
            let tc: Option<Retained<objc2::runtime::AnyObject>> = msg_send![view, traitCollection];
            let bar_edge = if let Some(tc) = tc {
                let sel = objc2::sel!(verticalBarEdge);
                let responds: objc2::runtime::Bool = msg_send![&*tc, respondsToSelector: sel];
                if responds.as_bool() {
                    let edge: isize = msg_send![&*tc, verticalBarEdge];
                    match edge {
                        1 => "\"left\"",
                        2 => "\"right\"",
                        _ => "null",
                    }
                } else {
                    "null"
                }
            } else {
                "null"
            };
            let finite = |v: f64| if v.is_finite() { v } else { 0.0 };
            let js = format!(
                "window.__HG_IOS_DUO__={{winW:{:.2},winH:{:.2},winX:{:.2},screenW:{:.2},screenH:{:.2},topInset:{:.2},bottomInset:{:.2},leftInset:{:.2},rightInset:{:.2},verticalBarEdge:{}}};window.dispatchEvent(new Event('hg:ios-duo-metrics'));",
                finite(wf.size.width),
                finite(wf.size.height),
                finite(wf.origin.x),
                finite(screen_bounds.size.width),
                finite(screen_bounds.size.height),
                finite(safe.top),
                finite(safe.bottom),
                finite(safe.left),
                finite(safe.right),
                bar_edge,
            );
            let should_eval_duo = if let Ok(mut guard) = LAST_DUO_JS.lock() {
                let now = std::time::Instant::now();
                let same = guard
                    .as_ref()
                    .is_some_and(|(prev, _)| prev.as_str() == js.as_str());
                if nudge_frame {
                    let recent_nudge = guard.as_ref().is_some_and(|(_, pushed_at)| {
                        pushed_at.is_some_and(|at| {
                            now.saturating_duration_since(at) <= NUDGE_DUO_DEDUP_WINDOW
                        })
                    });
                    if same && recent_nudge {
                        false
                    } else {
                        *guard = Some((js.clone(), Some(now)));
                        true
                    }
                } else if same {
                    false
                } else {
                    let prev_nudge = guard.as_ref().and_then(|(_, at)| *at);
                    *guard = Some((js.clone(), prev_nudge));
                    true
                }
            } else {
                true
            };
            if should_eval_duo {
                // Do not call `eval()` synchronously inside `with_webview`: on the main thread
                // (e.g. `on_page_load`, `sync_ios_layout`), `tauri-runtime-wry` holds the
                // temporary `MutexGuard` for `self.window_id` across the synchronous
                // `send_user_message` call, so re-entering `eval()` on the same `Webview`
                // deadlocks the iOS main thread.
                tauri::async_runtime::spawn(async move {
                    let _ = eval_wv.eval(&js);
                });
            }
        }

        let vf = view.frame();
        let vb = view.bounds();
        let vs = view.safeAreaInsets();
        let pf = parent.as_ref().map(|v| v.frame());
        let wb = window.as_ref().map(|v| v.bounds());
        let ws = window.as_ref().map(|v| v.safeAreaInsets());
        let si = scroll.contentInset();
        let sai = scroll.adjustedContentInset();
        let so = scroll.contentOffset();
        let sb = scroll.contentInsetAdjustmentBehavior().0;
        let snapshot = IosLayoutSnapshot {
            view_frame: [
                norm_bits(vf.origin.x),
                norm_bits(vf.origin.y),
                norm_bits(vf.size.width),
                norm_bits(vf.size.height),
            ],
            view_bounds: [
                norm_bits(vb.origin.x),
                norm_bits(vb.origin.y),
                norm_bits(vb.size.width),
                norm_bits(vb.size.height),
            ],
            view_safe: [
                norm_bits(vs.top),
                norm_bits(vs.left),
                norm_bits(vs.bottom),
                norm_bits(vs.right),
            ],
            parent_frame: pf.map(|r| {
                [
                    norm_bits(r.origin.x),
                    norm_bits(r.origin.y),
                    norm_bits(r.size.width),
                    norm_bits(r.size.height),
                ]
            }),
            window_bounds: wb.map(|r| {
                [
                    norm_bits(r.origin.x),
                    norm_bits(r.origin.y),
                    norm_bits(r.size.width),
                    norm_bits(r.size.height),
                ]
            }),
            window_safe: ws.map(|i| {
                [
                    norm_bits(i.top),
                    norm_bits(i.left),
                    norm_bits(i.bottom),
                    norm_bits(i.right),
                ]
            }),
            scroll_inset: [
                norm_bits(si.top),
                norm_bits(si.left),
                norm_bits(si.bottom),
                norm_bits(si.right),
            ],
            scroll_adjusted_inset: [
                norm_bits(sai.top),
                norm_bits(sai.left),
                norm_bits(sai.bottom),
                norm_bits(sai.right),
            ],
            scroll_offset: [norm_bits(so.x), norm_bits(so.y)],
            scroll_behavior: sb,
        };
        let snapshot_changed = if let Ok(mut guard) = LAST_LAYOUT_SNAPSHOT.lock() {
            if *guard == Some(snapshot) {
                false
            } else {
                *guard = Some(snapshot);
                true
            }
        } else {
            true
        };
        if snapshot_changed {
            let message = format!(
                "[ios-layout] webview.frame={:?} webview.bounds={:?} webview.safe={:?} \
                 parent.frame_bounds_safe={:?} window.bounds_safe={:?} \
                 scroll.frame={:?} scroll.bounds={:?} scroll.contentInset={:?} \
                 scroll.adjustedContentInset={:?} scroll.adjustmentBehavior={} scroll.contentOffset={:?}",
                vf,
                vb,
                vs,
                parent.as_ref().map(|v| (v.frame(), v.bounds(), v.safeAreaInsets())),
                window.as_ref().map(|v| (v.bounds(), v.safeAreaInsets())),
                scroll.frame(),
                scroll.bounds(),
                si,
                sai,
                sb,
                so,
            );
            tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::logging::append_debug(&dir, &message);
            });
        }
    }) {
        let msg = format!("[ios-layout] capture failed: {error}");
        tauri::async_runtime::spawn_blocking(move || {
            let _ = crate::logging::append_debug(&error_dir, &msg);
        });
    }
}

pub(crate) fn request_orientation(landscape: bool) {
    use std::ffi::c_char;
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    unsafe {
        let msg0: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg0_usize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_usize: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg2_ptr: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_void: unsafe extern "C" fn(*mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());

        // iOS 16+ UIWindowScene.requestGeometryUpdateWithPreferences:errorHandler:
        // UIInterfaceOrientationMaskPortrait = 1 << 1 = 2
        // UIInterfaceOrientationMaskLandscape = (1 << 3) | (1 << 4) = 24
        let mask: usize = if landscape { 24 } else { 2 };
        let prefs_cls = objc_getClass(b"UIWindowSceneGeometryPreferencesIOS\0".as_ptr() as *const c_char);
        let app_cls = objc_getClass(b"UIApplication\0".as_ptr() as *const c_char);
        if !prefs_cls.is_null() && !app_cls.is_null() {
            let sel_alloc = sel_registerName(b"alloc\0".as_ptr() as *const c_char);
            let sel_init = sel_registerName(b"initWithInterfaceOrientations:\0".as_ptr() as *const c_char);
            let raw_prefs = msg0(prefs_cls, sel_alloc);
            let prefs = if !raw_prefs.is_null() {
                msg1_usize(raw_prefs, sel_init, mask)
            } else {
                std::ptr::null_mut()
            };

            let sel_shared = sel_registerName(b"sharedApplication\0".as_ptr() as *const c_char);
            let app = msg0(app_cls, sel_shared);
            if !app.is_null() && !prefs.is_null() {
                let sel_scenes = sel_registerName(b"connectedScenes\0".as_ptr() as *const c_char);
                let scenes_set = msg0(app, sel_scenes);
                if !scenes_set.is_null() {
                    let sel_all = sel_registerName(b"allObjects\0".as_ptr() as *const c_char);
                    let arr = msg0(scenes_set, sel_all);
                    if !arr.is_null() {
                        let sel_count = sel_registerName(b"count\0".as_ptr() as *const c_char);
                        let sel_at = sel_registerName(b"objectAtIndex:\0".as_ptr() as *const c_char);
                        let sel_req = sel_registerName(
                            b"requestGeometryUpdateWithPreferences:errorHandler:\0".as_ptr() as *const c_char,
                        );
                        let sel_responds = sel_registerName(b"respondsToSelector:\0".as_ptr() as *const c_char);
                        let msg_responds: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> bool =
                            std::mem::transmute(objc_msgSend as *const ());
                        let count = msg0_usize(arr, sel_count);
                        for i in 0..count {
                            let scene = msg1_usize(arr, sel_at, i);
                            if !scene.is_null() && msg_responds(scene, sel_responds, sel_req) {
                                msg2_ptr(scene, sel_req, prefs, std::ptr::null_mut());
                            }
                        }
                    }
                }
            }
            if !prefs.is_null() {
                let sel_release = sel_registerName(b"release\0".as_ptr() as *const c_char);
                msg1_void(prefs, sel_release);
            }
        }

        // Fallback: UIDevice setValue:forKey:@"orientation" + attemptRotationToDeviceOrientation
        let dev_cls = objc_getClass(b"UIDevice\0".as_ptr() as *const c_char);
        let num_cls = objc_getClass(b"NSNumber\0".as_ptr() as *const c_char);
        let str_cls = objc_getClass(b"NSString\0".as_ptr() as *const c_char);
        let vc_cls = objc_getClass(b"UIViewController\0".as_ptr() as *const c_char);
        if !dev_cls.is_null() && !num_cls.is_null() && !str_cls.is_null() {
            let sel_cur = sel_registerName(b"currentDevice\0".as_ptr() as *const c_char);
            let dev = msg0(dev_cls, sel_cur);
            let sel_num = sel_registerName(b"numberWithInteger:\0".as_ptr() as *const c_char);
            let orient_val: usize = if landscape { 3 } else { 1 };
            let num = msg1_usize(num_cls, sel_num, orient_val);
            let sel_str = sel_registerName(b"stringWithUTF8String:\0".as_ptr() as *const c_char);
            let msg_str: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let key = msg_str(str_cls, sel_str, b"orientation\0".as_ptr() as *const c_char);
            if !dev.is_null() && !num.is_null() && !key.is_null() {
                let sel_set_val = sel_registerName(b"setValue:forKey:\0".as_ptr() as *const c_char);
                msg2_ptr(dev, sel_set_val, num, key);
            }
            if !vc_cls.is_null() {
                let sel_attempt = sel_registerName(b"attemptRotationToDeviceOrientation\0".as_ptr() as *const c_char);
                msg1_void(vc_cls, sel_attempt);
            }
        }
    }
}

/// 原生拉起 iOS / iPadOS 系统分享面板（UIActivityViewController），绕开 WKWebView 在自定义协议
/// `tauri://localhost` 下 `navigator.share` 受安全上下文或异步手势过期限制的问题。
pub(crate) fn present_share_sheet(
    app: &tauri::AppHandle,
    path: &std::path::Path,
) -> Result<(), String> {
    use objc2::rc::Allocated;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use std::ffi::CString;

    let path_str = path.to_string_lossy().into_owned();
    let c_path = CString::new(path_str)
        .map_err(|_| crate::i18n_err::key("error.exportPathInvalidChars"))?;
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| crate::i18n_err::key("error.mainWindowUnavailable"))?;
    window
        .with_webview(move |platform| unsafe {
            let Some(view) = platform.inner().cast::<UIView>().as_ref() else {
                return;
            };
            let Some(ui_window) = view.window() else {
                return;
            };
            let Some(ns_string_cls) = AnyClass::get(c"NSString") else {
                return;
            };
            let Some(ns_url_cls) = AnyClass::get(c"NSURL") else {
                return;
            };
            let Some(ns_array_cls) = AnyClass::get(c"NSArray") else {
                return;
            };
            let Some(activity_cls) = AnyClass::get(c"UIActivityViewController") else {
                return;
            };

            let ns_path: Option<Retained<AnyObject>> =
                msg_send![ns_string_cls, stringWithUTF8String: c_path.as_ptr()];
            let Some(ns_path) = ns_path else {
                return;
            };
            let file_url: Option<Retained<AnyObject>> =
                msg_send![ns_url_cls, fileURLWithPath: &*ns_path];
            let Some(file_url) = file_url else {
                return;
            };
            let items: Option<Retained<AnyObject>> =
                msg_send![ns_array_cls, arrayWithObject: &*file_url];
            let Some(items) = items else {
                return;
            };

            let allocated: Allocated<AnyObject> = msg_send![activity_cls, alloc];
            let nil_activities: *const AnyObject = std::ptr::null();
            let activity_vc: Option<Retained<AnyObject>> = msg_send![
                allocated,
                initWithActivityItems: &*items,
                applicationActivities: nil_activities
            ];
            let Some(activity_vc) = activity_vc else {
                return;
            };

            let mut top_vc: Option<Retained<AnyObject>> =
                msg_send![&*ui_window, rootViewController];
            for _ in 0..16 {
                let Some(ref cur) = top_vc else {
                    break;
                };
                let presented: Option<Retained<AnyObject>> =
                    msg_send![&**cur, presentedViewController];
                if presented.is_some() {
                    top_vc = presented;
                } else {
                    break;
                }
            }
            let Some(top_vc) = top_vc else {
                return;
            };

            // iPadOS 必须配置 popoverPresentationController 的 sourceView 与 sourceRect，否则会抛异常崩溃。
            let popover: Option<Retained<AnyObject>> =
                msg_send![&*activity_vc, popoverPresentationController];
            if let Some(popover) = popover {
                let mut rect = view.bounds();
                rect.origin.x = rect.size.width * 0.5;
                rect.origin.y = rect.size.height * 0.5;
                rect.size.width = 1.0;
                rect.size.height = 1.0;
                let _: () = msg_send![&*popover, setSourceView: view];
                let _: () = msg_send![&*popover, setSourceRect: rect];
                let _: () = msg_send![&*popover, setPermittedArrowDirections: 0usize];
            }

            let nil_completion: *const c_void = std::ptr::null();
            let _: () = msg_send![
                &*top_vc,
                presentViewController: &*activity_vc,
                animated: Bool::YES,
                completion: nil_completion
            ];
        })
        .map_err(|e| e.to_string())
}

#[derive(Clone, Copy)]
enum IosHapticSpec {
    Selection,
    Impact { style: isize, intensity: f64 },
}

fn haptic_spec(kind: &str, level: &str) -> Option<IosHapticSpec> {
    // UIImpactFeedbackStyle: Light = 0, Medium = 1, Heavy = 2, Soft = 3, Rigid = 4
    match (kind, level) {
        ("tick", "light") => Some(IosHapticSpec::Selection),
        ("tick", "medium") => Some(IosHapticSpec::Impact {
            style: 0,
            intensity: 0.65,
        }),
        ("tick", "strong") => Some(IosHapticSpec::Impact {
            style: 4,
            intensity: 0.85,
        }),
        ("tap", "light") => Some(IosHapticSpec::Impact {
            style: 0,
            intensity: 0.50,
        }),
        ("tap", "medium") => Some(IosHapticSpec::Impact {
            style: 1,
            intensity: 0.75,
        }),
        ("tap", "strong") => Some(IosHapticSpec::Impact {
            style: 2,
            intensity: 0.95,
        }),
        ("medium", "light") => Some(IosHapticSpec::Impact {
            style: 0,
            intensity: 0.75,
        }),
        ("medium", "medium") => Some(IosHapticSpec::Impact {
            style: 1,
            intensity: 0.90,
        }),
        ("medium", "strong") => Some(IosHapticSpec::Impact {
            style: 2,
            intensity: 1.0,
        }),
        ("heavy", "light") => Some(IosHapticSpec::Impact {
            style: 1,
            intensity: 0.75,
        }),
        ("heavy", "medium") => Some(IosHapticSpec::Impact {
            style: 2,
            intensity: 0.90,
        }),
        ("heavy", "strong") => Some(IosHapticSpec::Impact {
            style: 2,
            intensity: 1.0,
        }),
        _ => None,
    }
}

#[derive(Default)]
struct HapticGenerators {
    view: Option<objc2::rc::Weak<UIView>>,
    selection: Option<objc2::rc::Weak<objc2::runtime::AnyObject>>,
    impacts: [Option<objc2::rc::Weak<objc2::runtime::AnyObject>>; 5],
}

thread_local! {
    static HAPTIC_CACHE: std::cell::RefCell<HapticGenerators> =
        std::cell::RefCell::new(HapticGenerators::default());
}

/// 在 iOS 主线程触发原生 UIKit 触觉反馈。
/// iOS 17.5+ 优先使用 view 绑定工厂方法并按当前 WKWebView 弱引用复用，避免重复追加 UIInteraction 造成泄漏；
/// 旧版本 iOS 回退 `alloc`/`init` 临时实例，使用完毕由 `Retained` 自动释放。
pub(crate) fn trigger_haptic(app: &tauri::AppHandle, kind: &str, level: &str) {
    use objc2::rc::{Allocated, Weak};
    use objc2::runtime::{AnyClass, AnyObject, Bool};

    let Some(spec) = haptic_spec(kind, level) else {
        return;
    };
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(move |platform| unsafe {
        let Some(view) = platform.inner().cast::<UIView>().as_ref() else {
            return;
        };
        if view.window().is_none() {
            return;
        }
        let generator: Option<Retained<AnyObject>> = HAPTIC_CACHE.with(|cell| unsafe {
            let Ok(mut cache) = cell.try_borrow_mut() else {
                return None;
            };
            let same_view = cache
                .view
                .as_ref()
                .and_then(Weak::load)
                .is_some_and(|loaded| std::ptr::eq(Retained::as_ptr(&loaded), view));
            if !same_view {
                cache.view = Some(Weak::new(view));
                cache.selection = None;
                cache.impacts = [None, None, None, None, None];
            }
            match spec {
                IosHapticSpec::Selection => {
                    if let Some(existing) = cache.selection.as_ref().and_then(Weak::load) {
                        return Some(existing);
                    }
                    let cls = AnyClass::get(c"UISelectionFeedbackGenerator")?;
                    let sel_for_view = objc2::sel!(feedbackGeneratorForView:);
                    let supports_view: Bool = msg_send![cls, respondsToSelector: sel_for_view];
                    if supports_view.as_bool() {
                        let created: Option<Retained<AnyObject>> =
                            msg_send![cls, feedbackGeneratorForView: view];
                        if let Some(ref g) = created {
                            cache.selection = Some(Weak::from_retained(g));
                        }
                        created
                    } else {
                        let allocated: Allocated<AnyObject> = msg_send![cls, alloc];
                        let created: Option<Retained<AnyObject>> = msg_send![allocated, init];
                        created
                    }
                }
                IosHapticSpec::Impact { style, .. } => {
                    let idx = usize::try_from(style).ok().filter(|&i| i < 5)?;
                    if let Some(existing) = cache.impacts[idx].as_ref().and_then(Weak::load) {
                        return Some(existing);
                    }
                    let cls = AnyClass::get(c"UIImpactFeedbackGenerator")?;
                    let sel_for_view = objc2::sel!(feedbackGeneratorWithStyle:forView:);
                    let supports_view: Bool = msg_send![cls, respondsToSelector: sel_for_view];
                    if supports_view.as_bool() {
                        let created: Option<Retained<AnyObject>> = msg_send![
                            cls,
                            feedbackGeneratorWithStyle: style,
                            forView: view
                        ];
                        if let Some(ref g) = created {
                            cache.impacts[idx] = Some(Weak::from_retained(g));
                        }
                        created
                    } else {
                        let allocated: Allocated<AnyObject> = msg_send![cls, alloc];
                        let created: Option<Retained<AnyObject>> =
                            msg_send![allocated, initWithStyle: style];
                        created
                    }
                }
            }
        });
        let Some(generator) = generator else {
            return;
        };
        let _: () = msg_send![&*generator, prepare];
        match spec {
            IosHapticSpec::Selection => {
                let _: () = msg_send![&*generator, selectionChanged];
            }
            IosHapticSpec::Impact { intensity, .. } => {
                let sel_intensity = objc2::sel!(impactOccurredWithIntensity:);
                let supports_intensity: Bool =
                    msg_send![&*generator, respondsToSelector: sel_intensity];
                if supports_intensity.as_bool() {
                    let _: () = msg_send![&*generator, impactOccurredWithIntensity: intensity];
                } else {
                    let _: () = msg_send![&*generator, impactOccurred];
                }
            }
        }
    });
}
