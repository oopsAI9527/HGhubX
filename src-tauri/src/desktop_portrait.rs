//! 桌面端竖屏播放高度最大化模式（Windows / macOS / Linux 对等）：
//! 保持独立于系统原生全屏与常规最大化，仅在进入时暂降最小尺寸、按当前屏幕工作区高度与视频宽高比
//! 缩放窗口并靠侧边停靠；退出时恢复最小尺寸（900×620）与原窗口位置/尺寸/最大化状态。
//! 非桌面目标（Android / iOS / HarmonyOS）编译为空操作桩，保持 `generate_handler!` 跨目标一致。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortraitDockGeometry {
    pub active: bool,
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortraitDockPref {
    pub side: String,
    pub x_ratio: f64,
}

#[cfg(all(desktop, not(target_env = "ohos")))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct SavedWindowBounds {
    pub(crate) outer_position: Option<tauri::PhysicalPosition<i32>>,
    pub(crate) inner_size: tauri::PhysicalSize<u32>,
    pub(crate) maximized: bool,
}

#[cfg(all(desktop, not(target_env = "ohos")))]
pub(crate) fn take_saved_bounds() -> Option<SavedWindowBounds> {
    imp::take_saved_bounds()
}

#[cfg(all(desktop, not(target_env = "ohos")))]
mod imp {
    use super::{PortraitDockGeometry, PortraitDockPref, SavedWindowBounds};
    use std::sync::Mutex;
    use tauri::{
        LogicalPosition, LogicalSize, Manager, PhysicalSize, Position, Size,
    };

    const MAIN_WINDOW: &str = "main";
    const DEFAULT_MIN_WIDTH: f64 = 900.0;
    const DEFAULT_MIN_HEIGHT: f64 = 620.0;
    const DOCK_MIN_WIDTH: f64 = 360.0;
    const DOCK_MIN_HEIGHT: f64 = 560.0;
    const MIN_DOCK_WIDTH: f64 = 380.0;
    const DEFAULT_ASPECT_RATIO: f64 = 9.0 / 16.0;
    const MIN_ASPECT_RATIO: f64 = 0.35;
    const MAX_ASPECT_RATIO: f64 = 0.95;
    const DEFAULT_TITLEBAR_HEIGHT: f64 = 44.0;
    const MAX_TITLEBAR_HEIGHT: f64 = 80.0;
    const MAX_WORK_WIDTH_RATIO: f64 = 0.55;

    static SAVED_BOUNDS: Mutex<Option<SavedWindowBounds>> = Mutex::new(None);

    pub(crate) fn take_saved_bounds() -> Option<SavedWindowBounds> {
        SAVED_BOUNDS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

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

    pub fn enter(
        app: &tauri::AppHandle,
        aspect_ratio: f64,
        titlebar_height: f64,
        preferred_side: Option<String>,
        preferred_x_ratio: Option<f64>,
    ) -> Result<PortraitDockGeometry, String> {
        let window = app
            .get_window(MAIN_WINDOW)
            .ok_or_else(|| crate::i18n_err::key("error.mainWindowUnavailable"))?;

        let was_maximized = window.is_maximized().unwrap_or(false);
        let mut inserted_snapshot = false;
        {
            let mut guard = SAVED_BOUNDS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.is_none() {
                let inner_size = window
                    .inner_size()
                    .unwrap_or_else(|_| PhysicalSize::new(1200, 780));
                let outer_position = window.outer_position().ok();
                *guard = Some(SavedWindowBounds {
                    outer_position,
                    inner_size,
                    maximized: was_maximized,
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

        let ratio = if aspect_ratio.is_finite() && aspect_ratio > 0.0 {
            aspect_ratio.clamp(MIN_ASPECT_RATIO, MAX_ASPECT_RATIO)
        } else {
            DEFAULT_ASPECT_RATIO
        };
        let bar_h = if titlebar_height.is_finite() {
            titlebar_height.clamp(0.0, MAX_TITLEBAR_HEIGHT)
        } else {
            DEFAULT_TITLEBAR_HEIGHT
        };

        let safe_work_w = area.width.max(DOCK_MIN_WIDTH);
        let safe_work_h = area.height.max(DOCK_MIN_HEIGHT);
        let height = safe_work_h.round();
        let max_w = (safe_work_w * MAX_WORK_WIDTH_RATIO)
            .max(MIN_DOCK_WIDTH)
            .min(safe_work_w);
        let min_w = MIN_DOCK_WIDTH.min(max_w);
        let width = ((safe_work_h - bar_h).max(200.0) * ratio)
            .round()
            .clamp(min_w, max_w);

        let max_rel_x = (safe_work_w - width).max(0.0);
        let rel_x = match preferred_x_ratio {
            Some(r) if r.is_finite() => (max_rel_x * r.clamp(0.0, 1.0)).round(),
            _ => {
                if preferred_side.as_deref() == Some("left") {
                    0.0
                } else {
                    max_rel_x.round()
                }
            }
        };
        let x = area.x + rel_x;
        let y = area.y;

        if window.is_fullscreen().unwrap_or(false) {
            let _ = window.set_fullscreen(false);
        }
        if was_maximized {
            let _ = window.unmaximize();
        }
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            DOCK_MIN_WIDTH,
            DOCK_MIN_HEIGHT,
        ))));
        if let Err(_err) = window.set_size(Size::Logical(LogicalSize::new(width, height))) {
            let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
                DEFAULT_MIN_WIDTH,
                DEFAULT_MIN_HEIGHT,
            ))));
            if inserted_snapshot {
                let mut guard = SAVED_BOUNDS
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                *guard = None;
            }
            return Err(crate::i18n_err::key("error.mainWindowUnavailable"));
        }
        // Wayland 等桌面环境可能拒绝客户端主动定位窗口，忽略错误以保持尺寸缩放可用。
        let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));

        Ok(PortraitDockGeometry {
            active: true,
            width,
            height,
            x,
            y,
        })
    }

    pub fn capture_dock(app: &tauri::AppHandle) -> Result<Option<PortraitDockPref>, String> {
        let Some(window) = app.get_window(MAIN_WINDOW) else {
            return Ok(None);
        };
        let Ok(pos) = window.outer_position() else {
            return Ok(None);
        };
        let Ok(size) = window.outer_size().or_else(|_| window.inner_size()) else {
            return Ok(None);
        };
        let Some(area) = resolve_work_area(&window) else {
            return Ok(None);
        };

        let cur_x = (pos.x as f64) / area.scale;
        let cur_w = (size.width as f64) / area.scale;
        let span = area.width - cur_w;
        if !span.is_finite() || span <= 1.0 {
            return Ok(None);
        }

        let raw_ratio = ((cur_x - area.x) / span).clamp(0.0, 1.0);
        let x_ratio = (raw_ratio * 10000.0).round() / 10000.0;
        let side = if x_ratio < 0.5 { "left" } else { "right" }.to_string();

        Ok(Some(PortraitDockPref { side, x_ratio }))
    }

    pub fn exit(
        app: &tauri::AppHandle,
        restore_maximized: Option<bool>,
        restore_bounds: Option<bool>,
    ) -> Result<bool, String> {
        let saved = {
            let mut guard = SAVED_BOUNDS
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

        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            DEFAULT_MIN_WIDTH,
            DEFAULT_MIN_HEIGHT,
        ))));

        if restore_bounds.unwrap_or(true) {
            if saved.maximized && restore_maximized.unwrap_or(true) {
                let _ = window.maximize();
            } else {
                if saved.inner_size.width > 0 && saved.inner_size.height > 0 {
                    let _ = window.set_size(Size::Physical(saved.inner_size));
                }
                if let Some(pos) = saved.outer_position {
                    let _ = window.set_position(Position::Physical(pos));
                }
            }
        }

        Ok(true)
    }
}

#[tauri::command]
pub async fn desktop_portrait_enter(
    app: tauri::AppHandle,
    aspect_ratio: f64,
    titlebar_height: f64,
    preferred_side: Option<String>,
    preferred_x_ratio: Option<f64>,
) -> Result<PortraitDockGeometry, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        imp::enter(
            &app,
            aspect_ratio,
            titlebar_height,
            preferred_side,
            preferred_x_ratio,
        )
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = (
            app,
            aspect_ratio,
            titlebar_height,
            preferred_side,
            preferred_x_ratio,
        );
        Ok(PortraitDockGeometry {
            active: false,
            width: 0.0,
            height: 0.0,
            x: 0.0,
            y: 0.0,
        })
    }
}

#[tauri::command]
pub async fn desktop_portrait_capture_dock(
    app: tauri::AppHandle,
) -> Result<Option<PortraitDockPref>, String> {
    #[cfg(all(desktop, not(target_env = "ohos")))]
    {
        imp::capture_dock(&app)
    }
    #[cfg(not(all(desktop, not(target_env = "ohos"))))]
    {
        let _ = app;
        Ok(None)
    }
}

#[tauri::command]
pub async fn desktop_portrait_exit(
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
