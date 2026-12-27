//! 首页和海报独立限流，不占用普通目录的请求槽位。
use super::transport::{identifier, read, Server};
use super::{failed, sessions, Checked, Kind, LibraryPage};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Method, StatusCode};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

static POSTER_SLOTS: Semaphore = Semaphore::const_new(4);
static DISCOVERY_SLOTS: Semaphore = Semaphore::const_new(2);
const MAX_POSTER: usize = 2 * 1024 * 1024;

async fn fetch(server: &Server, remote: &str, backdrop: bool) -> Checked<String> {
    let remote = identifier(remote)?;
    let path = match server.kind {
        Kind::Emby | Kind::Jellyfin if backdrop => {
            format!("Items/{remote}/Images/Backdrop/0?maxWidth=1280&quality=85")
        }
        Kind::Emby | Kind::Jellyfin => {
            format!("Items/{remote}/Images/Primary?maxWidth=480&quality=85")
        }
        Kind::Plex if remote.bytes().all(|b| b.is_ascii_digit()) => {
            let image = if backdrop { "art" } else { "thumb" };
            format!("library/metadata/{remote}/{image}")
        }
        _ => return Err(()),
    };
    let url = server.base.join(&path).map_err(|_| ())?;
    let response = server
        .request(Method::GET, url)?
        .header(header::ACCEPT, "image/jpeg, image/png, image/webp")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| ())?;
    if response.status() != StatusCode::OK {
        return Err(());
    }
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .ok_or(())?
        .trim()
        .to_ascii_lowercase();
    let bytes = read(response, MAX_POSTER, true).await?;
    let valid = match mime.as_str() {
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]),
        _ => false,
    };
    if !valid {
        return Err(());
    }
    let mut data = format!("data:{mime};base64,");
    STANDARD.encode_string(bytes, &mut data);
    Ok(data)
}

#[tauri::command]
pub(crate) async fn library_poster(id: String, backdrop: Option<bool>) -> Result<String, String> {
    if id.len() != 32 {
        return Err(failed());
    }
    let _slot = POSTER_SLOTS.acquire().await.map_err(|_| failed())?;
    let (server, remote, mut cancel) = sessions()
        .values()
        .find_map(|conn| {
            conn.targets.get(&id)?;
            let remote = conn.posters.get(&id)?.clone();
            Some((conn.server.clone(), remote, conn.cancel.subscribe()))
        })
        .ok_or_else(failed)?;
    let data = tokio::select! {
        biased;
        _ = cancel.changed() => return Err(failed()),
        result = fetch(&server, &remote, backdrop.unwrap_or(false)) => result.map_err(|_| failed())?,
    };
    if !sessions()
        .values()
        .any(|conn| Arc::ptr_eq(&conn.server, &server) && conn.posters.get(&id) == Some(&remote))
    {
        return Err(failed());
    }
    Ok(data)
}

#[tauri::command]
pub(crate) async fn library_latest(session: String) -> Result<LibraryPage, String> {
    discover(session, None, false).await
}

#[tauri::command]
pub(crate) async fn library_favorites(session: String) -> Result<LibraryPage, String> {
    discover(session, None, true).await
}

#[tauri::command]
pub(crate) async fn library_search(session: String, query: String) -> Result<LibraryPage, String> {
    let query = query.trim();
    if query.is_empty() || query.len() > 512 || query.chars().any(char::is_control) {
        return Err(failed());
    }
    discover(session, Some(query), false).await
}

async fn discover(
    session: String,
    query: Option<&str>,
    favorites: bool,
) -> Result<LibraryPage, String> {
    if session.len() != 32 {
        return Err(failed());
    }
    let (server, mut cancel) = {
        let all = sessions();
        let conn = all.get(&session).ok_or_else(failed)?;
        if !matches!(conn.server.kind, Kind::Emby | Kind::Jellyfin) {
            if query.is_some() || favorites {
                return Err(failed());
            }
            return Ok(LibraryPage {
                items: Vec::new(),
                more: false,
            });
        }
        (conn.server.clone(), conn.cancel.subscribe())
    };
    let (rows, more) = tokio::select! {
        biased;
        _ = cancel.changed() => return Err(failed()),
        result = async {
            let _slot = DISCOVERY_SLOTS.acquire().await.map_err(|_| ())?;
            match query {
                Some(term) => server.search(Some(term)).await,
                None if favorites => server.search(None).await,
                None => server.latest().await.map(|rows| (rows, false)),
            }
        } => result.map_err(|_| failed())?,
    };
    sessions()
        .get_mut(&session)
        .filter(|conn| Arc::ptr_eq(&conn.server, &server))
        .ok_or_else(failed)?
        .publish(rows, more)
        .map_err(|_| failed())
}
