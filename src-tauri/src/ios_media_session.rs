//! iOS `AVAudioSession`, interruption/route-change observer, and background audio FFI bridge.
use std::ffi::{c_char, c_int, CStr};
use std::sync::OnceLock;
use tauri::Emitter;

extern "C" {
    fn hghubx_ios_media_install_callback(cb: extern "C" fn(*const c_char));
    fn hghubx_ios_media_sync(
        playing: c_int,
        background_play: c_int,
        muted: c_int,
        buffering: c_int,
        pip_active: c_int,
    );
    fn hghubx_ios_media_clear();
}

static MEDIA_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

extern "C" fn on_ios_media_action(raw: *const c_char) {
    if raw.is_null() {
        return;
    }
    let Some(action) = (unsafe { CStr::from_ptr(raw) })
        .to_str()
        .ok()
        .filter(|s| matches!(*s, "play" | "pause" | "bg_resume"))
    else {
        return;
    };
    if let Some(app) = MEDIA_APP.get() {
        let _ = app.emit("hg:media-action", serde_json::json!({ "action": action }));
    }
}

/// Binds the `AppHandle` during `setup` and installs the iOS `AVAudioSession` observers.
pub(crate) fn bind_app(app: tauri::AppHandle) {
    let _ = MEDIA_APP.set(app);
    unsafe {
        hghubx_ios_media_install_callback(on_ios_media_action);
    }
}

/// Synchronizes iOS `AVAudioSession` active/playback/muted/buffering/PiP/background-audio state.
pub(crate) fn sync(
    playing: bool,
    background_play: bool,
    muted: bool,
    buffering: bool,
    pip_active: bool,
) {
    unsafe {
        hghubx_ios_media_sync(
            c_int::from(playing),
            c_int::from(background_play),
            c_int::from(muted),
            c_int::from(buffering),
            c_int::from(pip_active),
        );
    }
}

/// Deactivates the iOS `AVAudioSession` and notifies other audio apps they may resume.
pub(crate) fn clear() {
    unsafe {
        hghubx_ios_media_clear();
    }
}
