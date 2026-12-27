//! A single native decoder owns a scoped local /seg lease. The transport
//! URL, upstream headers and credentials never cross the player ABI.
#[cfg(target_os = "android")]
mod android;
#[cfg(any(
    target_os = "windows",
    target_os = "macos",
    all(target_os = "linux", not(target_env = "ohos"))
))]
mod mpv;

use serde_json::Value;
use std::sync::Mutex;

struct Lease {
    owner: String,
    query: String,
}

static ACTIVE: Mutex<Option<Lease>> = Mutex::new(None);
// Never hold ACTIVE while waiting on a decoder: opening/closing it may
// synchronously read the loopback transport on a different thread.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn unavailable() -> String {
    crate::i18n_err::key("error.nativePlayerUnavailable")
}

pub(crate) fn lease_query(owner: &str) -> Option<String> {
    ACTIVE
        .lock()
        .ok()?
        .as_ref()
        .filter(|l| l.owner == owner)
        .map(|l| l.query.clone())
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn direct_query(route: &str) -> Option<&str> {
    let query = route.strip_prefix("/seg?")?;
    if query.len() > 16384
        || query.contains(['#', '&'])
        || query.bytes().any(|b| b.is_ascii_control())
    {
        return None;
    }
    if let Some(id) = query.strip_prefix("library=") {
        return (!id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .then_some(query);
    }
    let target = percent_encoding::percent_decode_str(query.strip_prefix("u=")?)
        .decode_utf8()
        .ok()?;
    let url = url::Url::parse(&target).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    // The regular media handler still checks the source allowlist, DNS,
    // redirects and all session-scoped media policy on each actual fetch.
    Some(query)
}

fn dispatch(owner: &str, action: &str, url: Option<&str>, value: f64) -> Result<Value, ()> {
    #[cfg(target_os = "android")]
    {
        android::dispatch(owner, action, url, value)
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    {
        mpv::dispatch(owner, action, url, value)
    }
    #[cfg(not(any(
        target_os = "android",
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        let _ = (owner, action, url, value);
        Err(())
    }
}

#[tauri::command]
pub async fn native_player_command(
    session: String,
    action: String,
    route: Option<String>,
    value: Option<f64>,
    rect: Option<[f64; 4]>,
) -> Result<Value, String> {
    let value = value.unwrap_or_default();
    if !valid_id(&session)
        || !value.is_finite()
        || !match action.as_str() {
            "open" | "play" | "pause" | "status" | "close" | "tracks" => true,
            "audio" => value.fract() == 0.0 && (0.0..=2_147_483_647.0).contains(&value),
            "subtitle" => value.fract() == 0.0 && (-1.0..=2_147_483_647.0).contains(&value),
            "seek" => (0.0..=31_536_000.0).contains(&value),
            "volume" => (0.0..=1.0).contains(&value),
            "rate" => (0.1..=8.0).contains(&value),
            "fit" => cfg!(target_os = "android") && [0.0, 1.0, 2.0].contains(&value),
            "layout" => rect.is_some_and(|r| r.iter().all(|v| (0.0..=1.0).contains(v))),
            _ => false,
        }
    {
        return Err(unavailable());
    }

    let guard = SERIAL.lock().await;
    let opening = if action == "open" {
        let query = direct_query(route.as_deref().unwrap_or_default()).ok_or_else(unavailable)?;
        let origin = crate::ios_media_http::origin().await?;
        Some((query.to_owned(), format!("{origin}/seg?native={session}")))
    } else {
        None
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Some((query, url)) = opening {
            let previous = ACTIVE.lock().map_err(|_| ())?.take();
            if let Some(old) = previous {
                let _ = dispatch(&old.owner, "close", None, 0.0);
            }
            *ACTIVE.lock().map_err(|_| ())? = Some(Lease {
                owner: session.clone(),
                query,
            });
            let result = dispatch(&session, "open", Some(&url), 0.0);
            if result.is_err() {
                *ACTIVE.lock().map_err(|_| ())? = None;
                let _ = dispatch(&session, "close", None, 0.0);
            }
            return result;
        }
        {
            let mut active = ACTIVE.lock().map_err(|_| ())?;
            if !active.as_ref().is_some_and(|l| l.owner == session) {
                return if action == "close" {
                    Ok(Value::Null)
                } else {
                    Err(())
                };
            }
            if action == "close" {
                *active = None;
            }
        }
        #[cfg(target_os = "android")]
        if action == "layout" {
            android::layout(&session, rect.ok_or(())?)?;
            return Ok(Value::Null);
        }
        dispatch(&session, &action, None, value)
    })
    .await;
    drop(guard);
    result
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())
}

fn valid_frame_size(width: u32, height: u32) -> bool {
    width.min(height) > 0 && width.max(height) <= 1920 && width.min(height) <= 1080
}

#[tauri::command]
pub async fn native_player_frame(
    session: String,
    width: u32,
    height: u32,
) -> Result<tauri::ipc::Response, String> {
    if !valid_id(&session) || !valid_frame_size(width, height) {
        return Err(unavailable());
    }
    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    {
        let frame =
            tauri::async_runtime::spawn_blocking(move || mpv::frame(&session, width, height))
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
        Ok(tauri::ipc::Response::new(frame))
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        all(target_os = "linux", not(target_env = "ohos"))
    )))]
    {
        Err(unavailable())
    }
}
