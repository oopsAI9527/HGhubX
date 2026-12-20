//! 桌面端迷你悬浮小窗播放模式（Windows / macOS / Linux 对等）：
//! 独立于系统原生全屏、常规最大化与竖屏高度最大化，支持横屏与竖屏视频在无边框置顶小窗中播放。
//! 从「竖屏最大化」直接切入时接管其原始大窗快照，退出小窗时准确恢复最小尺寸（900×620）、
//! 置顶状态与原始窗口几何。非桌面目标（Android / iOS / HarmonyOS）编译为空操作桩。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniPipGeometry {
    pub active: bool,
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniPipPref {
    pub x_ratio: f64,
    pub y_ratio: f64,
    pub width: f64,
    pub height: f64,
    pub portrait: bool,
}

#[cfg(all(desktop, not(target_env = "ohos")))]
mod imp {
    use super::{MiniPipGeometry, MiniPipPref};
    use crate::desktop_portrait::{self, SavedWindowBounds};
    use std::sync::Mutex;
    use tauri::{LogicalPosition, LogicalSize, Manager, PhysicalSize, Position, Size};

    const MAIN_WINDOW: &str = "main";
    const DEFAULT_MIN_WIDTH: f64 = 900.0;
    const DEFAULT_MIN_HEIGHT: f64 = 620.0;
    const MINI_MIN_WIDTH: f64 = 240.0;
    const MINI_MIN_HEIGHT: f64 = 150.0;
    const DEFAULT_ASPECT_RATIO: f64 = 16.0 / 9.0;
    const MIN_LANDSCAPE_RATIO: f64 = 1.0;
    const MAX_LANDSCAPE_RATIO: f64 = 2.4;
    const MIN_PORTRAIT_RATIO: f64 = 0.42;
    const MAX_PORTRAIT_RATIO: f64 = 0.999;
    const EDGE_MARGIN: f64 = 24.0;
    const MAX_PREF_RATIO: f64 = 0.65;

    #[derive(Debug, Clone, Copy)]
    struct SavedMiniPipState {
        bounds: SavedWindowBounds,
        was_always_on_top: bool,
    }

    static SAVED_STATE: Mutex<Option<SavedMiniPipState>> = Mutex::new(None);

    struct WorkAreaLogical {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        scale: f64,
    }

    fn resolve_work_area(window: &tauri::Window) -> Option<WorkAreaLogical> {
        let monitor = window
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| window.primary_monitor().ok().flatten())?;
        let raw_scale = monitor.scale_factor();
        let scale = if raw_scale.is_finite() && raw_scale > 0.0 {
            raw_scale
        } else {
            window
                .scale_factor()
                .ok()
                .filter(|s| s.is_finite() && *s > 0.0)
                .unwrap_or(1.0)
        };
        let area = monitor.work_area();
        let (pos, size) = if area.size.width > 0 && area.size.height > 0 {
            (area.position, area.size)
        } else {
            (*monitor.position(), *monitor.size())
        };
        let width = (size.width as f64) / scale;
        let height = (size.height as f64) / scale;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return None;
        }
        Some(WorkAreaLogical {
            x: (pos.x as f64) / scale,
            y: (pos.y as f64) / scale,
            width,
            height,
            scale,
        })
    }

    #[cfg(target_os = "macos")]
    fn set_macos_traffic_lights_hidden(window: &tauri::Window, hidden: bool) {
        use objc2_app_kit::{NSWindow, NSWindowButton};

        let win_clone = window.clone();
        let _ = window.run_on_main_thread(move || {
            let Ok(raw_ns_window) = win_clone.ns_window() else {
                return;
            };
            if raw_ns_window.is_null() {
                return;
            }
            // SAFETY: Tauri guarantees `ns_window()` yields a live `NSWindow` pointer
            // on the AppKit main thread for the lifetime of this closure.
            unsafe {
                let ns_window = &*(raw_ns_window.cast::<NSWindow>());
                for kind in [
                    NSWindowButton::CloseButton,
                    NSWindowButton::MiniaturizeButton,
                    NSWindowButton::ZoomButton,
                ] {
                    if let Some(button) = ns_window.standardWindowButton(kind) {
                        button.setHidden(hidden);
                    }
                }
            }
        });
    }

    #[cfg(not(target_os = "macos"))]
    fn set_macos_traffic_lights_hidden(_window: &tauri::Window, _hidden: bool) {}

    fn resolve_target_size(
        area: &WorkAreaLogical,
        aspect_ratio: f64,
        preferred_width: Option<f64>,
        preferred_height: Option<f64>,
    ) -> (f64, f64) {
        let safe_work_w = area.width.max(MINI_MIN_WIDTH);
        let safe_work_h = area.height.max(MINI_MIN_HEIGHT);
        let max_pref_w = (safe_work_w * MAX_PREF_RATIO).max(MINI_MIN_WIDTH);
        let max_pref_h = (safe_work_h * MAX_PREF_RATIO).max(MINI_MIN_HEIGHT);

        if let (Some(pw), Some(ph)) = (preferred_width, preferred_height) {
            if pw.is_finite()
                && ph.is_finite()
                && pw >= MINI_MIN_WIDTH
                && ph >= MINI_MIN_HEIGHT
                && pw <= max_pref_w
                && ph <= max_pref_h
            {
                return (pw.round(), ph.round());
            }
        }

        let raw_ratio = if aspect_ratio.is_finite() && aspect_ratio > 0.0 {
            aspect_ratio
        } else {
            DEFAULT_ASPECT_RATIO
        };

        if raw_ratio < 1.0 {
            let ratio = raw_ratio.clamp(MIN_PORTRAIT_RATIO, MAX_PORTRAIT_RATIO);
            let max_h = (safe_work_h - EDGE_MARGIN * 2.0).max(MINI_MIN_HEIGHT);
            let height = (safe_work_h * 0.48).clamp(360.0, 500.0).min(max_h);
            let max_w = (safe_work_w * 0.35).max(MINI_MIN_WIDTH);
            let width = (height * ratio).round().clamp(MINI_MIN_WIDTH, max_w);
            (width, height.round())
        } else {
            let ratio = raw_ratio.clamp(MIN_LANDSCAPE_RATIO, MAX_LANDSCAPE_RATIO);
            let max_w = (safe_work_w - EDGE_MARGIN * 2.0).max(MINI_MIN_WIDTH);
            let width = (safe_work_w * 0.30).clamp(380.0, 480.0).min(max_w);
            let max_h = (safe_work_h * 0.45).max(180.0);
            let height = (width / ratio).round().clamp(180.0, max_h);
            (width.round(), height)
        }
    }

    pub fn enter(
        app: &tauri::AppHandle,
        aspect_ratio: f64,
        preferred_x_ratio: Option<f64>,
        preferred_y_ratio: Option<f64>,
        preferred_width: Option<f64>,
        preferred_height: Option<f64>,
    ) -> Result<MiniPipGeometry, String> {
        let window = app
            .get_window(MAIN_WINDOW)
            .ok_or_else(|| crate::i18n_err::key("error.mainWindowUnavailable"))?;

        let was_fullscreen = window.is_fullscreen().unwrap_or(false);
        let was_maximized = window.is_maximized().unwrap_or(false);
        let mut inserted_snapshot = false;
        {
            let mut guard = SAVED_STATE
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.is_none() {
                let bounds = desktop_portrait::take_saved_bounds().unwrap_or_else(|| {
                    let inner_size = window
                        .inner_size()
                        .unwrap_or_else(|_| PhysicalSize::new(1200, 780));
                    let outer_position = window.outer_position().ok();
                    SavedWindowBounds {
                        outer_position,
                        inner_size,
                        maximized: was_maximized,
                    }
                });
                let was_always_on_top = window.is_always_on_top().unwrap_or(false);
                *guard = Some(SavedMiniPipState {
                    bounds,
                    was_always_on_top,
                });
                inserted_snapshot = true;
            }
        }

        let area = resolve_work_area(&window).unwrap_or(WorkAreaLogical {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 800.0,
            scale: window
                .scale_factor()
                .ok()
                .filter(|s| s.is_finite() && *s > 0.0)
                .unwrap_or(1.0),
        });

        let (width, height) =
            resolve_target_size(&area, aspect_ratio, preferred_width, preferred_height);
        let span_x = (area.width.max(width) - width).max(0.0);
        let span_y = (area.height.max(height) - height).max(0.0);
        let x = match preferred_x_ratio {
            Some(rx) if rx.is_finite() => area.x + (span_x * rx.clamp(0.0, 1.0)).round(),
            _ => area.x + (span_x - EDGE_MARGIN).max(0.0).round(),
        };
        let y = match preferred_y_ratio {
            Some(ry) if ry.is_finite() => area.y + (span_y * ry.clamp(0.0, 1.0)).round(),
            _ => area.y + (span_y - EDGE_MARGIN).max(0.0).round(),
        };

        if was_fullscreen {
            let _ = window.set_fullscreen(false);
        }
        if was_maximized {
            let _ = window.unmaximize();
        }
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            MINI_MIN_WIDTH,
            MINI_MIN_HEIGHT,
        ))));
        if let Err(_err) = window.set_size(Size::Logical(LogicalSize::new(width, height))) {
            let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
                DEFAULT_MIN_WIDTH,
                DEFAULT_MIN_HEIGHT,
            ))));
            if inserted_snapshot {
                let mut guard = SAVED_STATE
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *guard = None;
            }
            return Err(crate::i18n_err::key("error.mainWindowUnavailable"));
        }
        // Wayland 等桌面环境可能拒绝客户端主动定位窗口，忽略错误以保持缩放可用。
        let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));
        let _ = window.set_always_on_top(true);
        let pinned = window.is_always_on_top().unwrap_or(false);
        set_macos_traffic_lights_hidden(&window, true);

        Ok(MiniPipGeometry {
            active: true,
            width,
            height,
            x,
            y,
            pinned,
        })
    }

    pub fn capture(app: &tauri::AppHandle) -> Result<Option<MiniPipPref>, String> {
        let Some(window) = app.get_window(MAIN_WINDOW) else {
            return Ok(None);
        };
        let Ok(pos) = window.outer_position() else {
            return Ok(None);
        };
        let Ok(inner) = window.inner_size() else {
            return Ok(None);
        };
        let outer = window.outer_size().unwrap_or(inner);
        let Some(area) = resolve_work_area(&window) else {
            return Ok(None);
        };

        let cur_x = (pos.x as f64) / area.scale;
        let cur_y = (pos.y as f64) / area.scale;
        let outer_w = (outer.width as f64) / area.scale;
        let outer_h = (outer.height as f64) / area.scale;
        let width = ((inner.width as f64) / area.scale).round();
        let height = ((inner.height as f64) / area.scale).round();
        let span_x = area.width - outer_w;
        let span_y = area.height - outer_h;
        if !width.is_finite() || !height.is_finite() || width < MINI_MIN_WIDTH || height < MINI_MIN_HEIGHT
        {
            return Ok(None);
        }

        let x_ratio = if span_x.is_finite() && span_x > 1.0 {
            ((((cur_x - area.x) / span_x).clamp(0.0, 1.0)) * 10000.0).round() / 10000.0
        } else {
            1.0
        };
        let y_ratio = if span_y.is_finite() && span_y > 1.0 {
            ((((cur_y - area.y) / span_y).clamp(0.0, 1.0)) * 10000.0).round() / 10000.0
        } else {
            1.0
        };

        Ok(Some(MiniPipPref {
            x_ratio,
            y_ratio,
            width,
            height,
            portrait: height > width,
        }))
    }

    pub fn exit(
        app: &tauri::AppHandle,
        restore_maximized: Option<bool>,
        restore_bounds: Option<bool>,
    ) -> Result<bool, String> {
        let saved = {
            let mut guard = SAVED_STATE
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.take()
        };
        let Some(saved) = saved else {
            return Ok(false);
        };
        let Some(window) = app.get_window(MAIN_WINDOW) else {
            return Ok(false);
        };

        set_macos_traffic_lights_hidden(&window, false);
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            DEFAULT_MIN_WIDTH,
            DEFAULT_MIN_HEIGHT,
        ))));
        let _ = window.set_always_on_top(saved.was_always_on_top);

        if restore_bounds.unwrap_or(true) {
            if saved.bounds.maximized && restore_maximized.unwrap_or(true) {
                let _ = window.maximize();
            } else {
                if saved.bounds.inner_size.width > 0 && saved.bounds.inner_size.height > 0 {
                    let _ = window.set_size(Size::Physical(saved.bounds.inner_size));
                }
                if let Some(pos) = saved.bounds.outer_position {
                    let _ = window.set_position(Position::Physical(pos));
                }
            }
        }

        Ok(true)
    }
}

#[tauri::command]
pub async fn desktop_mini_pip_enter(
    app: tauri::AppHandle,
    aspect_ratio: f64,
    preferred_x_ratio: Option<f64>,
    preferred_y_ratio: Option<f64>,
    preferred_width: Option<f64>,
    preferred_height: Option<f64>,
) -> Result<MiniPipGeometry, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        imp::enter(
            &app,
            aspect_ratio,
            preferred_x_ratio,
            preferred_y_ratio,
            preferred_width,
            preferred_height,
        )
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (
            app,
            aspect_ratio,
            preferred_x_ratio,
            preferred_y_ratio,
            preferred_width,
            preferred_height,
        );
        Ok(MiniPipGeometry {
            active: false,
            width: 0.0,
            height: 0.0,
            x: 0.0,
            y: 0.0,
            pinned: false,
        })
    }
}

#[tauri::command]
pub async fn desktop_mini_pip_capture(
    app: tauri::AppHandle,
) -> Result<Option<MiniPipPref>, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        imp::capture(&app)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = app;
        Ok(None)
    }
}

#[tauri::command]
pub async fn desktop_mini_pip_exit(
    app: tauri::AppHandle,
    restore_maximized: Option<bool>,
    restore_bounds: Option<bool>,
) -> Result<bool, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        imp::exit(&app, restore_maximized, restore_bounds)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (app, restore_maximized, restore_bounds);
        Ok(false)
    }
}
