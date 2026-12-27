//! 独立补全通道，不参与播放授权、用户状态或服务器写入。
use super::{catalog::valid_year, failed, nfo, sessions, tmdb, Kind};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

static SLOTS: Semaphore = Semaphore::const_new(3);

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Supplement {
    pub title: Option<String>,
    pub original_title: Option<String>,
    pub overview: Option<String>,
    pub rating: Option<String>,
    pub series: Option<String>,
    pub kind: Option<String>,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub tmdb_id: Option<u32>,
    pub score: Option<f64>,
    pub duration: Option<f64>,
    pub genres: Vec<String>,
    pub people: Vec<Credit>,
    pub poster: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Credit {
    pub name: String,
    pub role: Option<String>,
    pub job: Option<String>,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Request {
    Inspect,
    Forget,
    Import {
        xml: String,
    },
    Lookup {
        token: Option<String>,
        remember: bool,
        language: String,
        kind: String,
        title: Option<String>,
        tmdb_id: Option<u32>,
        year: Option<u32>,
        season: Option<u32>,
        episode: Option<u32>,
    },
}

#[derive(Serialize)]
pub(crate) struct Reply {
    enabled: bool,
    data: Option<Supplement>,
}

#[tauri::command]
pub(crate) async fn library_metadata(id: String, request: Request) -> Result<Reply, String> {
    if id.len() != 32 {
        return Err(failed());
    }
    let (server, target, mut cancel, saved, mut revision) = {
        let mut all = sessions();
        let session = all
            .values_mut()
            .find(|s| s.targets.contains_key(&id))
            .ok_or_else(failed)?;
        if matches!(request, Request::Forget) {
            session.tmdb = None;
            session.tmdb_revision.send_replace(());
            return Ok(Reply {
                enabled: false,
                data: None,
            });
        }
        (
            session.server.clone(),
            session.targets[&id].clone(),
            session.cancel.subscribe(),
            session.tmdb.clone(),
            session.tmdb_revision.subscribe(),
        )
    };
    let run = async {
        let mut save = None;
        let data = match request {
            Request::Forget => return Err(()),
            Request::Inspect if server.kind != Kind::WebDav => None,
            Request::Inspect => {
                let _slot = SLOTS.acquire().await.map_err(|_| ())?;
                nfo::sidecar(&server, &target).await.ok()
            }
            Request::Import { xml } => {
                if xml.is_empty() || xml.len() > nfo::MAX_BYTES {
                    return Err(());
                }
                let slot = SLOTS.acquire().await.map_err(|_| ())?;
                let source = server.clone();
                Some(
                    tokio::task::spawn_blocking(move || {
                        let _slot = slot;
                        nfo::parse(&source, xml.as_bytes())
                    })
                    .await
                    .map_err(|_| ())??,
                )
            }
            Request::Lookup {
                token,
                remember,
                language,
                kind,
                title,
                tmdb_id,
                year,
                season,
                episode,
            } => {
                if !matches!(language.as_str(), "zh-CN" | "zh-TW" | "en-US")
                    || !matches!(kind.as_str(), "movie" | "series" | "season" | "episode")
                    || target.mime.is_none() != matches!(kind.as_str(), "series" | "season")
                    || year.as_ref().is_some_and(|v| !valid_year(v))
                    || tmdb_id == Some(0)
                    || season.is_some_and(|v| v > 999)
                    || episode.is_some_and(|v| v > 9999)
                {
                    return Err(());
                }
                let token = match token {
                    Some(raw)
                        if !raw.is_empty()
                            && raw.len() <= 4096
                            && raw
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
                            && raw != server.secret =>
                    {
                        let value = Arc::new(raw);
                        if remember {
                            save = Some(value.clone());
                        }
                        value
                    }
                    None => saved.ok_or(())?,
                    _ => return Err(()),
                };
                // 有明确编号时不附带文件名或片名。无编号时只允许脱敏的单行片名与年份。
                let mut query = Supplement {
                    year,
                    season,
                    episode,
                    tmdb_id,
                    ..Default::default()
                };
                if tmdb_id.is_none() {
                    let text = server.metadata_text(&title.ok_or(())?).ok_or(())?;
                    if text.len() > 512
                        || text.contains(['/', '\\'])
                        || text.contains(token.as_str())
                        || year.is_none()
                    {
                        return Err(());
                    }
                    if matches!(kind.as_str(), "season" | "episode") {
                        query.series = Some(text);
                    } else {
                        query.title = Some(text);
                    }
                }
                query.kind = Some(kind);
                let _slot = SLOTS.acquire().await.map_err(|_| ())?;
                Some(tmdb::lookup(&server, &token, &language, &query).await?)
            }
        };
        Ok::<_, ()>((data, save))
    };
    let (data, save) = tokio::select! {
        biased;
        _ = revision.changed() => return Err(failed()),
        _ = cancel.changed() => return Err(failed()),
        result = tokio::time::timeout(Duration::from_secs(24), run) =>
            result.map_err(|_| failed())?.map_err(|_| failed())?,
    };
    let mut all = sessions();
    let session = all
        .values_mut()
        .find(|s| {
            Arc::ptr_eq(&server, &s.server)
                && s.targets.get(&id).is_some_and(|t| Arc::ptr_eq(t, &target))
                && !revision.has_changed().unwrap_or(true)
        })
        .ok_or_else(failed)?;
    if let Some(token) = save {
        session.tmdb = Some(token);
        session.tmdb_revision.send_replace(());
    }
    Ok(Reply {
        enabled: session.tmdb.is_some(),
        data,
    })
}
