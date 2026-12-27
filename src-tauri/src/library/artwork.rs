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

async fn fetch(
    server: &Server,
    remote: &str,
    parents: &[String],
    tags: &std::collections::HashMap<String, String>,
    wide: bool,
) -> Checked<String> {
    let mut paths = Vec::new();
    for id in std::iter::once(remote)
        .chain(parents.iter().map(String::as_str))
        .take(4)
    {
        let id = identifier(id)?;
        match server.kind {
            Kind::Emby | Kind::Jellyfin => {
                let variants = if wide {
                    ["Backdrop/0", "Thumb", "Primary"]
                } else {
                    ["Primary", "Thumb", "Backdrop/0"]
                };
                for variant in variants {
                    let width = if wide { 1280 } else { 480 };
                    let mut path =
                        format!("Items/{id}/Images/{variant}?maxWidth={width}&quality=85");
                    if let Some(tag) = tags.get(&format!("{id}/{variant}")) {
                        path.push_str("&tag=");
                        path.push_str(tag);
                    }
                    paths.push(path);
                }
            }
            Kind::Plex if id.bytes().all(|b| b.is_ascii_digit()) => {
                let variants = if wide {
                    ["art", "thumb"]
                } else {
                    ["thumb", "art"]
                };
                for variant in variants {
                    paths.push(format!("library/metadata/{id}/{variant}"));
                }
            }
            _ => return Err(()),
        }
    }
    for path in paths.into_iter().take(9) {
        if let Some(image) = image(server, &path).await? {
            return Ok(image);
        }
    }
    Err(())
}

async fn image(server: &Server, path: &str) -> Checked<Option<String>> {
    let url = server.base.join(path).map_err(|_| ())?;
    let response = server
        .request(Method::GET, url)?
        .header(header::ACCEPT, "image/jpeg, image/png, image/webp")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| ())?;
    if matches!(
        response.status(),
        StatusCode::NOT_FOUND | StatusCode::NO_CONTENT | StatusCode::GONE
    ) {
        return Ok(None);
    }
    if response.status() != StatusCode::OK {
        return Err(());
    }
    poster_data(response).await
}

pub(super) async fn poster_data(response: reqwest::Response) -> Checked<Option<String>> {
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
    Ok(Some(data))
}

#[tauri::command]
pub(crate) async fn library_poster(id: String, backdrop: Option<bool>) -> Result<String, String> {
    if id.len() != 32 {
        return Err(failed());
    }
    let _slot = POSTER_SLOTS.acquire().await.map_err(|_| failed())?;
    let (server, remote, parents, tags, mut cancel) = sessions()
        .values()
        .find_map(|conn| {
            conn.targets.get(&id)?;
            let remote = conn.posters.get(&id)?.clone();
            Some((
                conn.server.clone(),
                remote,
                conn.parents.get(&id).cloned().unwrap_or_default(),
                conn.tags.get(&id).cloned().unwrap_or_default(),
                conn.cancel.subscribe(),
            ))
        })
        .ok_or_else(failed)?;
    let data = tokio::select! {
        biased;
        _ = cancel.changed() => return Err(failed()),
        result = tokio::time::timeout(Duration::from_secs(14), fetch(&server, &remote, &parents, &tags, backdrop.unwrap_or(false))) => result.map_err(|_| failed())?.map_err(|_| failed())?,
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
    discover(session, Discovery::Latest).await
}

#[tauri::command]
pub(crate) async fn library_favorites(session: String) -> Result<LibraryPage, String> {
    discover(session, Discovery::Favorites).await
}

#[tauri::command]
pub(crate) async fn library_search(session: String, query: String) -> Result<LibraryPage, String> {
    let query = query.trim();
    if query.is_empty() || query.len() > 512 || query.chars().any(char::is_control) {
        return Err(failed());
    }
    discover(session, Discovery::Search(query)).await
}

#[tauri::command]
pub(crate) async fn library_resume(session: String) -> Result<LibraryPage, String> {
    discover(session, Discovery::Resume).await
}

enum Discovery<'a> {
    Latest,
    Favorites,
    Search(&'a str),
    Resume,
}

async fn discover(session: String, request: Discovery<'_>) -> Result<LibraryPage, String> {
    if session.len() != 32 {
        return Err(failed());
    }
    let (server, mut cancel) = {
        let all = sessions();
        let conn = all.get(&session).ok_or_else(failed)?;
        if conn.server.kind == Kind::WebDav {
            return Err(failed());
        }
        (conn.server.clone(), conn.cancel.subscribe())
    };
    let (rows, more) = tokio::select! {
        biased;
        _ = cancel.changed() => return Err(failed()),
        result = async {
            let _slot = DISCOVERY_SLOTS.acquire().await.map_err(|_| ())?;
            match request {
                Discovery::Search(term) => server.search(Some(term)).await,
                Discovery::Favorites => server.search(None).await,
                Discovery::Resume => server.resume().await,
                Discovery::Latest => server.latest().await.map(|rows| (rows, false)),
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
