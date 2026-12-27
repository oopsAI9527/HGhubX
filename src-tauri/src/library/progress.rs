//! Playback check-ins are scoped to a file capability, never to caller-supplied URLs.
use super::{
    failed, sessions,
    transport::{identifier, read, Server},
    Checked, Kind, Target,
};
use reqwest::{header, Method};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::sync::{watch, Semaphore};

const TICKS: f64 = 10_000_000.0;
static SLOTS: Semaphore = Semaphore::const_new(4);
fn grant(id: &str) -> Result<(Arc<Server>, Arc<Target>, watch::Receiver<()>), String> {
    if id.len() != 32 {
        return Err(failed());
    }
    sessions()
        .values()
        .find_map(|c| {
            let file = c.targets.get(id).filter(|f| f.mime.is_some())?;
            Some((c.server.clone(), file.clone(), c.cancel.subscribe()))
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

fn seconds(value: &Value) -> Option<f64> {
    value
        .as_u64()
        .map(|v| v as f64 / TICKS)
        .filter(|t| *t < 31_536_000.)
}

async fn info(server: &Server, file: &Target) -> Checked<Value> {
    if !matches!(server.kind, Kind::Emby | Kind::Jellyfin) {
        return Ok(json!({"resume":0,"chapters":[],"sync":false}));
    }
    let user = server.user.as_deref().ok_or(())?;
    let id = item(file)?;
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
    let _slot = SLOTS.acquire().await.map_err(|_| ())?;
    let response = server
        .request(Method::GET, url)?
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| ())?;
    if !response.status().is_success() {
        return Err(());
    }
    let data: Value =
        serde_json::from_slice(&read(response, 4 * 1024 * 1024, false).await?).map_err(|_| ())?;
    if data["Id"].as_str() != Some(id) {
        return Err(());
    }
    let duration = seconds(&data["RunTimeTicks"]);
    let position = seconds(&data["UserData"]["PlaybackPositionTicks"]);
    let resume = position
        .filter(|v| duration.is_none_or(|d| *v + 3. < d))
        .unwrap_or_default();
    let mut chapters = Vec::new();
    let mut previous = -1.;
    for ch in data["Chapters"].as_array().into_iter().flatten().take(1000) {
        let Some(time) = seconds(&ch["StartPositionTicks"]) else {
            continue;
        };
        if time <= previous || duration.is_some_and(|d| time >= d) {
            continue;
        }
        previous = time;
        let title = ch["Name"]
            .as_str()
            .and_then(|s| server.title(s).ok())
            .unwrap_or_default();
        chapters.push(json!({"time":time,"title":title}));
    }
    Ok(json!({"resume":resume,"chapters":chapters,"sync":position.is_some()}))
}

#[tauri::command]
pub async fn library_playback_info(id: String) -> Result<Value, String> {
    let (server, file, mut cancel) = grant(&id)?;
    tokio::select! {
        biased;
        _ = cancel.changed() => Err(failed()),
        r = tokio::time::timeout(Duration::from_secs(5),info(&server,&file)) => r.ok().and_then(Result::ok).ok_or_else(failed)
    }
}

async fn report(
    server: &Server,
    file: &Target,
    event: &str,
    time: f64,
    paused: bool,
) -> Checked<()> {
    if !matches!(server.kind, Kind::Emby | Kind::Jellyfin) || !(0.0..=31_536_000.).contains(&time) {
        return Err(());
    }
    let path = match event {
        "start" => "Sessions/Playing",
        "progress" => "Sessions/Playing/Progress",
        "stop" | "ended" => "Sessions/Playing/Stopped",
        _ => return Err(()),
    };
    let field = |key: &str| {
        file.url
            .query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
            .ok_or(())
    };
    let body = json!({"ItemId":item(file)?, "MediaSourceId":field("MediaSourceId")?,
        "PlaySessionId":field("PlaySessionId")?, "PositionTicks":(time*TICKS).round() as u64,
        "CanSeek":true,"IsPaused":paused,"PlayMethod":"DirectPlay","Failed":false});
    let url = server.base.join(path).map_err(|_| ())?;
    let _slot = SLOTS.acquire().await.map_err(|_| ())?;
    let response = server
        .request(Method::POST, url)?
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|_| ())?;
    response.status().is_success().then_some(()).ok_or(())
}

#[tauri::command]
pub async fn library_report_playback(
    id: String,
    event: String,
    time: f64,
    paused: bool,
) -> Result<(), String> {
    let (server, file, mut cancel) = grant(&id)?;
    tokio::select! {
        biased;
        _ = cancel.changed()=>Err(failed()),
        r=tokio::time::timeout(Duration::from_secs(4),report(&server,&file,&event,time,paused))=>r.ok().and_then(Result::ok).ok_or_else(failed)
    }
}
