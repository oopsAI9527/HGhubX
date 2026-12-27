//! Playback check-ins are scoped to a file capability, never to caller-supplied URLs.
use super::{
    failed, sessions,
    transport::{identifier, read, Server},
    Checked, Kind, Target,
};
use reqwest::{header, Method, RequestBuilder, StatusCode};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::sync::{watch, Semaphore};
use url::Url;

const TICKS: f64 = 10_000_000.0;
const MILLIS: f64 = 1_000.0;
const MAX_SECONDS: f64 = 31_536_000.;
static SLOTS: Semaphore = Semaphore::const_new(4);

struct Grant {
    server: Arc<Server>,
    file: Arc<Target>,
    rating_key: Option<String>,
}

fn grant(id: &str) -> Result<(Grant, watch::Receiver<()>), String> {
    if id.len() != 32 {
        return Err(failed());
    }
    sessions()
        .values()
        .find_map(|c| {
            let file = c.targets.get(id).filter(|f| f.mime.is_some())?;
            // Plex 的 Part 只标识文件。无海报映射的条目（包括旧历史）仅用本机进度。
            let rating_key = c.posters.get(id).filter(|key| {
                c.server.kind == Kind::Plex
                    && (1..=20).contains(&key.len())
                    && key.bytes().all(|b| b.is_ascii_digit())
            });
            let grant = Grant {
                server: c.server.clone(),
                file: file.clone(),
                rating_key: rating_key.cloned(),
            };
            Some((grant, c.cancel.subscribe()))
        })
        .ok_or_else(failed)
}

fn item(file: &Target) -> Checked<&str> {
    let mut parts = file.url.path_segments().ok_or(())?.rev();
    if parts.next() != Some("stream") {
        return Err(());
    }
    identifier(parts.next().ok_or(())?)
}

fn seconds(value: &Value, scale: f64) -> Option<f64> {
    let units = match value {
        Value::String(s) if s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()) => {
            s.parse::<u64>().ok()?
        }
        _ => value.as_u64()?,
    };
    let time = units as f64 / scale;
    (time < MAX_SECONDS).then_some(time)
}

async fn metadata(server: &Server, url: Url) -> Checked<Value> {
    let _slot = SLOTS.acquire().await.map_err(|_| ())?;
    let response = server
        .request(Method::GET, url)?
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| ())?;
    if response.status() != StatusCode::OK {
        return Err(());
    }
    serde_json::from_slice(&read(response, 4 * 1024 * 1024, false).await?).map_err(|_| ())
}

fn playback_info(server: &Server, data: &Value, position: Option<f64>) -> Value {
    let (scale, runtime, list, start, name) = if server.kind == Kind::Plex {
        (MILLIS, "duration", "Chapter", "startTimeOffset", "tag")
    } else {
        (
            TICKS,
            "RunTimeTicks",
            "Chapters",
            "StartPositionTicks",
            "Name",
        )
    };
    let duration = seconds(&data[runtime], scale);
    let resume = position
        .filter(|v| duration.is_none_or(|d| *v + 3. < d))
        .unwrap_or_default();
    let mut chapters = Vec::new();
    let mut previous = -1.;
    for ch in data[list].as_array().into_iter().flatten().take(1000) {
        let Some(time) = seconds(&ch[start], scale) else {
            continue;
        };
        if time <= previous || duration.is_some_and(|d| time >= d) {
            continue;
        }
        previous = time;
        let title = ch[name]
            .as_str()
            .and_then(|s| server.title(s).ok())
            .unwrap_or_default();
        chapters.push(json!({"time":time,"title":title}));
    }
    json!({"resume":resume,"chapters":chapters,"sync":position.is_some()})
}

async fn plex_info(server: &Server, key: &str) -> Checked<Value> {
    let mut url = server
        .base
        .join(&format!("library/metadata/{key}"))
        .map_err(|_| ())?;
    url.query_pairs_mut().append_pair("includeChapters", "1");
    let data = metadata(server, url).await?;
    let rows = data["MediaContainer"]["Metadata"].as_array().ok_or(())?;
    let [row] = rows.as_slice() else {
        return Err(());
    };
    let matches_key = match &row["ratingKey"] {
        Value::String(id) => id == key,
        id => id.as_u64().is_some_and(|n| n.to_string() == key),
    };
    if !matches_key {
        return Err(());
    }
    // PMS 在没有续播点时省略 viewOffset；显式返回非法值时不覆盖远端进度。
    let position = match row.get("viewOffset") {
        None => Some(0.),
        Some(value) => seconds(value, MILLIS),
    };
    Ok(playback_info(server, row, position))
}

async fn info(grant: &Grant) -> Checked<Value> {
    let server = &grant.server;
    if let Some(key) = &grant.rating_key {
        return plex_info(server, key).await;
    }
    if !matches!(server.kind, Kind::Emby | Kind::Jellyfin) {
        return Ok(json!({"resume":0,"chapters":[],"sync":false}));
    }
    let user = identifier(server.user.as_deref().ok_or(())?)?;
    let id = item(&grant.file)?;
    let mut url = match server.kind {
        Kind::Emby => server.base.join(&format!("Users/{user}/Items/{id}")),
        Kind::Jellyfin => server.base.join(&format!("Items/{id}")),
        _ => return Err(()),
    }
    .map_err(|_| ())?;
    if server.kind == Kind::Jellyfin {
        url.query_pairs_mut().append_pair("userId", user);
    }
    url.query_pairs_mut()
        .append_pair("Fields", "Chapters")
        .append_pair("EnableUserData", "true");
    let data = metadata(server, url).await?;
    if data["Id"].as_str() != Some(id) {
        return Err(());
    }
    let position = seconds(&data["UserData"]["PlaybackPositionTicks"], TICKS);
    Ok(playback_info(server, &data, position))
}

#[tauri::command]
pub async fn library_playback_info(id: String) -> Result<Value, String> {
    let (grant, mut cancel) = grant(&id)?;
    tokio::select! {
        biased;
        _ = cancel.changed() => Err(failed()),
        r = tokio::time::timeout(Duration::from_secs(5), info(&grant)) => {
            r.ok().and_then(Result::ok).ok_or_else(failed)
        }
    }
}

fn plex_report(server: &Server, key: &str, state: &str, time: f64) -> Checked<RequestBuilder> {
    let mut url = server.base.join("./:/timeline").map_err(|_| ())?;
    url.query_pairs_mut()
        .append_pair("ratingKey", key)
        .append_pair("key", &format!("/library/metadata/{key}"))
        .append_pair("identifier", "com.plexapp.plugins.library")
        .append_pair("state", state)
        .append_pair("time", &((time * MILLIS).round() as u64).to_string());
    server.request(Method::GET, url)
}

fn session_report(grant: &Grant, path: &str, time: f64, paused: bool) -> Checked<RequestBuilder> {
    let file = &grant.file;
    let field = |key: &str| {
        file.url
            .query_pairs()
            .find(|(k, _)| k == key)
            .and_then(|(_, v)| identifier(&v).ok().map(str::to_owned))
            .ok_or(())
    };
    let body = json!({
        "ItemId": item(file)?,
        "MediaSourceId": field("MediaSourceId")?,
        "PlaySessionId": field("PlaySessionId")?,
        "PositionTicks": (time * TICKS).round() as u64,
        "CanSeek": true, "IsPaused": paused, "PlayMethod": "DirectPlay", "Failed": false
    });
    let url = grant.server.base.join(path).map_err(|_| ())?;
    Ok(grant
        .server
        .request(Method::POST, url)?
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.to_string()))
}

async fn report(grant: &Grant, event: &str, time: f64, paused: bool) -> Checked<()> {
    if !(0.0..=MAX_SECONDS).contains(&time) {
        return Err(());
    }
    let active = if paused { "paused" } else { "playing" };
    let (path, state) = match event {
        "start" => ("Sessions/Playing", active),
        "progress" => ("Sessions/Playing/Progress", active),
        "stop" | "ended" => ("Sessions/Playing/Stopped", "stopped"),
        _ => return Err(()),
    };
    let request = match grant.server.kind {
        Kind::Plex => {
            let key = grant.rating_key.as_deref().ok_or(())?;
            plex_report(&grant.server, key, state, time)?
        }
        Kind::Emby | Kind::Jellyfin => session_report(grant, path, time, paused)?,
        Kind::WebDav => return Err(()),
    };
    let _slot = SLOTS.acquire().await.map_err(|_| ())?;
    let response = request.send().await.map_err(|_| ())?;
    response.status().is_success().then_some(()).ok_or(())
}

#[tauri::command]
pub async fn library_report_playback(
    id: String,
    event: String,
    time: f64,
    paused: bool,
) -> Result<(), String> {
    let (grant, mut cancel) = grant(&id)?;
    tokio::select! {
        biased;
        _ = cancel.changed() => Err(failed()),
        r = tokio::time::timeout(Duration::from_secs(4), report(&grant, &event, time, paused)) => {
            r.ok().and_then(Result::ok).ok_or_else(failed)
        }
    }
}
