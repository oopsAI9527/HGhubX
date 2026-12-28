//! 独立媒体库详情。只从当前连接签发的条目反查远端标识。
use super::catalog::valid_year;
use super::transport::{identifier, read, Server};
use super::{failed, sessions, Checked, ItemDetails, Kind, Session, Target};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Method, StatusCode};
use serde::Serialize;
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::sync::{watch, Semaphore};

static DETAILS: Semaphore = Semaphore::const_new(3);
static PORTRAITS: Semaphore = Semaphore::const_new(4);
const MAX_PEOPLE: usize = 64;
const MAX_STREAMS: usize = 128;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryDetail {
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    original_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tmdb_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    series_year: Option<u32>,
    favorite: Option<bool>,
    #[serde(flatten)]
    details: ItemDetails,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rating: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    series: Option<String>,
    kind: String,
    people: Vec<Person>,
    streams: Vec<Stream>,
}

#[derive(Serialize)]
struct Person {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    job: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    portrait: Option<String>,
}

#[derive(Serialize)]
struct Stream {
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channels: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hdr: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bitrate: Option<u64>,
}

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn number(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
}

fn integer(value: &Value) -> Option<u32> {
    u32::try_from(number(value)?).ok()
}

fn text(server: &Server, value: &Value) -> Option<String> {
    server.metadata_text(value.as_str()?)
}

fn plex_id(value: &Value) -> Option<String> {
    let id = match value {
        Value::String(s) => s.clone(),
        _ => value.as_u64()?.to_string(),
    };
    (id.len() <= 20 && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

fn people(server: &Server, item: &Value) -> Vec<Person> {
    if server.kind != Kind::Plex {
        return rows(&item["People"])
            .filter_map(|p| {
                let id = p["Id"].as_str().and_then(|s| identifier(s).ok());
                Some(Person {
                    name: text(server, &p["Name"])?,
                    role: text(server, &p["Role"]),
                    job: text(server, &p["Type"]),
                    portrait: id.map(str::to_owned),
                })
            })
            .take(MAX_PEOPLE)
            .collect();
    }
    // Plex 常返回第三方头像链接。只识别与人员编号一致的本地缩略图，不跟随链接。
    ["Role", "Director", "Writer", "Producer"]
        .into_iter()
        .flat_map(|group| rows(&item[group]).map(move |p| (group, p)))
        .filter_map(|(group, p)| {
            let portrait = plex_id(&p["id"]).filter(|id| {
                let expected = format!("/library/people/{id}/thumb");
                p["thumb"].as_str() == Some(expected.as_str())
            });
            Some(Person {
                name: text(server, &p["tag"])?,
                role: text(server, &p["role"]),
                job: Some(if group == "Role" { "Actor" } else { group }.to_owned()),
                portrait,
            })
        })
        .take(MAX_PEOPLE)
        .collect()
}

// 只展示已签发版本的轨道，不能将首个版本的轨道套到另一份文件上。
fn tracks<'a>(item: &'a Value, target: &Target, plex: bool) -> Option<&'a Value> {
    target.mime?;
    if plex {
        let path = target.url.path();
        let part = rows(&item["Media"])
            .flat_map(|m| rows(&m["Part"]))
            .find(|part| {
                part["key"]
                    .as_str()
                    .is_some_and(|key| key.starts_with("/library/parts/") && path.ends_with(key))
            })?;
        return Some(&part["Stream"]);
    }
    let (_, selected) = target
        .url
        .query_pairs()
        .find(|(k, _)| k == "MediaSourceId")?;
    let sources = &item["MediaSources"];
    if let Some(source) = rows(sources).find(|source| {
        source["Id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .or_else(|| item["Id"].as_str())
            == Some(selected.as_ref())
    }) {
        if source["MediaStreams"].is_array() {
            return Some(&source["MediaStreams"]);
        }
    }
    (rows(sources).count() <= 1).then_some(&item["MediaStreams"])
}

fn stream(server: &Server, row: &Value) -> Option<Stream> {
    let plex = server.kind == Kind::Plex;
    let field = |a: &str, b: &str| &row[if plex { b } else { a }];
    let kind = if plex {
        match integer(&row["streamType"])? {
            1 => "video",
            2 => "audio",
            3 => "subtitle",
            _ => return None,
        }
        .to_owned()
    } else {
        text(server, &row["Type"])?.to_ascii_lowercase()
    };
    // Plex 使用千比特每秒，统一换算为比特每秒。
    let bitrate = number(field("BitRate", "bitrate"))
        .and_then(|n| n.checked_mul(if plex { 1000 } else { 1 }))
        .filter(|n| (1..=9_007_199_254_740_991).contains(n));
    let hdr = if kind != "video" {
        None
    } else if plex && row["DOVIPresent"].as_bool() == Some(true) {
        Some("Dolby Vision".to_owned())
    } else {
        text(server, field("VideoRangeType", "extendedDisplayTitleHDR"))
            .or_else(|| text(server, field("VideoRange", "videoDynamicRange")))
            .or_else(|| match row["colorTrc"].as_str()? {
                "smpte2084" => Some("PQ".to_owned()),
                "arib-std-b67" => Some("HLG".to_owned()),
                _ => None,
            })
    };
    Some(Stream {
        kind,
        codec: text(server, field("Codec", "codec")),
        language: text(server, field("Language", "language"))
            .or_else(|| text(server, &row["languageCode"])),
        title: text(server, field("DisplayTitle", "displayTitle"))
            .or_else(|| text(server, field("Title", "title"))),
        width: integer(field("Width", "width")),
        height: integer(field("Height", "height")),
        channels: integer(field("Channels", "channels")),
        hdr,
        bitrate,
    })
}

fn parse(server: &Server, target: &Target, item: &Value) -> Checked<LibraryDetail> {
    let plex = server.kind == Kind::Plex;
    let field = |a: &str, b: &str| &item[if plex { b } else { a }];
    let kind = text(server, field("Type", "type"))
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "unknown".to_owned());
    let index = integer(field("IndexNumber", "index"));
    let (season, episode) = match kind.as_str() {
        "season" => (index, None),
        "episode" => (integer(field("ParentIndexNumber", "parentIndex")), index),
        _ => (None, None),
    };
    let year = integer(field("ProductionYear", "year"))
        .filter(valid_year)
        .or_else(|| {
            let date = field("PremiereDate", "originallyAvailableAt").as_str()?;
            date.split_once('-')?.0.parse().ok().filter(valid_year)
        });
    let score = [field("CommunityRating", "audienceRating"), &item["rating"]]
        .into_iter()
        .filter_map(Value::as_f64)
        .find(|n| *n > 0.0 && *n <= 10.0);
    let overview = field("Overview", "summary")
        .as_str()
        .and_then(|s| server.metadata_text(&s.replace(['\r', '\n', '\t'], " ")));
    let genres = rows(field("Genres", "Genre"))
        .filter_map(|v| text(server, if plex { &v["tag"] } else { v }))
        .take(32)
        .collect();
    let duration = number(field("RunTimeTicks", "duration"))
        .map(|n| n as f64 / if plex { 1000.0 } else { 10_000_000.0 })
        .filter(|n| *n > 0.0 && *n < 31_536_000.0);
    let series = if plex && kind == "season" {
        text(server, &item["parentTitle"])
    } else {
        text(server, field("SeriesName", "grandparentTitle"))
    };
    // 季和单集的 ProviderIds 指向季或集，不是检索所需的剧集编号。
    let tmdb_id = matches!(kind.as_str(), "movie" | "series" | "show")
        .then(|| {
            if plex {
                rows(&item["Guid"])
                    .find_map(|g| g["id"].as_str()?.strip_prefix("tmdb://")?.parse().ok())
            } else {
                item["ProviderIds"]
                    .as_object()?
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case("tmdb"))
                    .and_then(|(_, value)| integer(value))
            }
        })
        .flatten()
        .filter(|n| *n > 0);
    Ok(LibraryDetail {
        tmdb_id,
        series_year: None,
        title: text(server, field("Name", "title")).ok_or(())?,
        favorite: item["UserData"]["IsFavorite"].as_bool(),
        original_title: text(server, field("OriginalTitle", "originalTitle")),
        details: ItemDetails {
            score,
            genres,
            year,
            overview,
            episode,
            season,
            ..ItemDetails::default()
        },
        duration,
        rating: text(server, field("OfficialRating", "contentRating")),
        series,
        kind,
        people: people(server, item),
        streams: tracks(item, target, plex)
            .into_iter()
            .flat_map(rows)
            .filter_map(|row| stream(server, row))
            .take(MAX_STREAMS)
            .collect(),
    })
}

struct Grant {
    server: Arc<Server>,
    target: Arc<Target>,
    remote: String,
    cancel: watch::Receiver<()>,
}

impl Grant {
    fn get(id: &str) -> Result<Self, String> {
        if id.len() != 32 {
            return Err(failed());
        }
        sessions()
            .values()
            .find_map(|session| {
                let target = session.targets.get(id)?;
                let server = &session.server;
                let remote = match server.kind {
                    Kind::WebDav => return None,
                    Kind::Plex => {
                        // 无缩略图的剧集目录仍可从已签发的 children 路径反查。
                        let key = session.posters.get(id).map(String::as_str).or_else(|| {
                            let mut parts = target.url.path_segments()?.rev();
                            if target.mime.is_some() || parts.next()? != "children" {
                                return None;
                            }
                            parts.next()
                        })?;
                        if key.len() > 20 || !key.bytes().all(|b| b.is_ascii_digit()) {
                            return None;
                        }
                        key
                    }
                    _ => session.posters.get(id)?.as_str(),
                };
                Some(Self {
                    server: server.clone(),
                    target: target.clone(),
                    remote: identifier(remote).ok()?.to_owned(),
                    cancel: session.cancel.subscribe(),
                })
            })
            .ok_or_else(failed)
    }

    fn current(&self, session: &Session, id: &str) -> bool {
        Arc::ptr_eq(&self.server, &session.server)
            && session
                .targets
                .get(id)
                .is_some_and(|t| Arc::ptr_eq(t, &self.target))
            && session
                .posters
                .get(id)
                .is_none_or(|key| key == &self.remote)
    }
}

async fn read_item(server: &Server, remote: &str) -> Checked<Value> {
    identifier(remote)?;
    if server.kind == Kind::Plex {
        let mut url = server.endpoint(&format!("library/metadata/{remote}"))?;
        url.query_pairs_mut().append_pair("includeGuids", "1");
        let body: Value = server.json(url).await?;
        let [item] = body["MediaContainer"]["Metadata"]
            .as_array()
            .ok_or(())?
            .as_slice()
        else {
            return Err(());
        };
        if plex_id(&item["ratingKey"]).as_deref() != Some(remote) {
            return Err(());
        }
        return Ok(item.clone());
    }
    let user = identifier(server.user.as_deref().ok_or(())?)?;
    let mut url = match server.kind {
        Kind::Emby => server.endpoint(&format!("Users/{user}/Items/{remote}"))?,
        Kind::Jellyfin => {
            let mut url = server.endpoint(&format!("Items/{remote}"))?;
            url.query_pairs_mut().append_pair("userId", user);
            url
        }
        _ => return Err(()),
    };
    url.query_pairs_mut()
        .append_pair(
            "Fields",
            "Overview,Genres,People,MediaSources,MediaStreams,OriginalTitle,ProviderIds",
        )
        .append_pair("EnableUserData", "true");
    let item: Value = server.json(url).await?;
    if item["Id"].as_str() != Some(remote) {
        return Err(());
    }
    Ok(item)
}

async fn load(server: &Server, target: &Target, remote: &str) -> Checked<LibraryDetail> {
    let _slot = DETAILS.acquire().await.map_err(|_| ())?;
    let item = read_item(server, remote).await?;
    let mut detail = parse(server, target, &item)?;
    if !matches!(detail.kind.as_str(), "season" | "episode") {
        return Ok(detail);
    }
    // 季、集的发行年不是首播年。只接受当前服务器同一用户返回的整剧标识。
    let parent = if server.kind == Kind::Plex {
        let field = if detail.kind == "season" {
            "parentRatingKey"
        } else {
            "grandparentRatingKey"
        };
        plex_id(&item[field])
    } else {
        item["SeriesId"].as_str().map(str::to_owned)
    };
    let Some(key) = parent.filter(|s| s != remote) else {
        return Ok(detail);
    };
    let result = tokio::time::timeout(Duration::from_secs(3), read_item(server, &key)).await;
    let Some(series) = result
        .ok()
        .and_then(Result::ok)
        .and_then(|parent| parse(server, target, &parent).ok())
        .filter(|v| matches!(v.kind.as_str(), "series" | "show"))
    else {
        return Ok(detail);
    };
    detail.tmdb_id = series.tmdb_id;
    detail.series_year = series.details.year;
    detail.series.get_or_insert(series.title);
    Ok(detail)
}

// 本地条目标识固定为 32 字节且不含冒号。人员映射单独分区，随连接销毁，
// 每条仅存一份按展示顺序排列的标识表。identifier 已排除分隔符。
const PREFIX: &str = ":portrait:";
const MAX_TABLES: usize = 64;

#[tauri::command]
pub(crate) async fn library_detail(id: String) -> Result<LibraryDetail, String> {
    let mut grant = Grant::get(&id)?;
    let mut detail = tokio::select! {
        biased;
        _ = grant.cancel.changed() => return Err(failed()),
        result = tokio::time::timeout(Duration::from_secs(25),
            load(&grant.server, &grant.target, &grant.remote)) => {
            result.map_err(|_| failed())?.map_err(|_| failed())?
        }
    };
    let mut ids = Vec::with_capacity(detail.people.len());
    for (index, person) in detail.people.iter_mut().enumerate() {
        let remote = person.portrait.take();
        person.portrait = remote.as_ref().map(|_| index.to_string());
        ids.push(remote.unwrap_or_default());
    }
    let mut all = sessions();
    let session = all
        .values_mut()
        .find(|s| grant.current(s, &id))
        .ok_or_else(failed)?;
    let posters = &mut session.posters;
    let key = format!("{PREFIX}{id}");
    posters.remove(&key);
    if ids.iter().any(|s| !s.is_empty()) {
        let victim = posters
            .keys()
            .filter(|k| k.starts_with(PREFIX))
            .nth(MAX_TABLES - 1)
            .cloned();
        if let Some(victim) = victim {
            posters.remove(&victim);
        }
        posters.insert(key, ids.join(":"));
    }
    Ok(detail)
}

fn person_id<'a>(session: &'a Session, key: &str, index: usize) -> Option<&'a str> {
    identifier(session.posters.get(key)?.split(':').nth(index)?).ok()
}

async fn image(server: &Server, person: &str) -> Checked<String> {
    let _slot = PORTRAITS.acquire().await.map_err(|_| ())?;
    let path = match server.kind {
        Kind::Emby | Kind::Jellyfin => {
            format!("Items/{person}/Images/Primary?maxWidth=240&quality=85")
        }
        Kind::Plex if person.bytes().all(|b| b.is_ascii_digit()) => {
            format!("library/people/{person}/thumb")
        }
        _ => return Err(()),
    };
    let response = server
        .request(Method::GET, server.endpoint(&path)?)?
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
    let bytes = read(response, 2 * 1024 * 1024, true).await?;
    match mime.as_str() {
        "image/jpeg" if bytes.starts_with(&[0xff, 0xd8, 0xff]) => (),
        "image/png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => (),
        "image/webp" if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]) => (),
        _ => return Err(()),
    }
    let mut data = format!("data:{mime};base64,");
    STANDARD.encode_string(bytes, &mut data);
    Ok(data)
}

#[tauri::command]
pub(crate) async fn library_portrait(id: String, index: usize) -> Result<String, String> {
    if index >= MAX_PEOPLE {
        return Err(failed());
    }
    let mut grant = Grant::get(&id)?;
    let key = format!("{PREFIX}{id}");
    let person = sessions()
        .values()
        .find(|s| grant.current(s, &id))
        .and_then(|s| person_id(s, &key, index))
        .map(str::to_owned)
        .ok_or_else(failed)?;
    let data = tokio::select! {
        biased;
        _ = grant.cancel.changed() => return Err(failed()),
        result = image(&grant.server, &person) => result.map_err(|_| failed())?,
    };
    if !sessions()
        .values()
        .any(|s| grant.current(s, &id) && person_id(s, &key, index) == Some(person.as_str()))
    {
        return Err(failed());
    }
    Ok(data)
}

#[tauri::command]
pub(crate) async fn library_set_favorite(id: String, favorite: bool) -> Result<(), String> {
    let mut grant = Grant::get(&id)?;
    let server = &grant.server;
    if !matches!(server.kind, Kind::Emby | Kind::Jellyfin) {
        return Err(failed());
    }
    let user = identifier(server.user.as_deref().ok_or_else(failed)?).map_err(|_| failed())?;
    let url = server
        .endpoint(&format!("Users/{user}/FavoriteItems/{}", grant.remote))
        .map_err(|_| failed())?;
    let method = if favorite {
        Method::POST
    } else {
        Method::DELETE
    };
    let request = server
        .request(method, url)
        .map_err(|_| failed())?
        .timeout(Duration::from_secs(12));
    let response = tokio::select! {
        biased;
        _ = grant.cancel.changed() => return Err(failed()),
        result = request.send() => result.map_err(|_| failed())?,
    };
    if !response.status().is_success() || !sessions().values().any(|s| grant.current(s, &id)) {
        return Err(failed());
    }
    Ok(())
}
