use super::transport::{identifier, read, Server};
use super::{webdav, Checked, Entry, ItemDetails, Kind, Target, PAGE};
use percent_encoding::percent_decode_str;
use reqwest::{header, Method, StatusCode};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use url::Url;

pub(super) struct Page {
    pub rows: Vec<Entry>,
    pub more: bool,
    pub next_raw: Option<u32>,
}

impl Page {
    pub fn local(rows: Vec<Entry>, offset: u32) -> Self {
        let mut iter = rows.into_iter().skip(offset as usize);
        let rows = iter.by_ref().take(PAGE).collect();
        Self {
            rows,
            more: iter.next().is_some(),
            next_raw: None,
        }
    }
}

pub(super) fn video_type(container: &str) -> Option<&'static str> {
    match container.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" => Some("video/mp4"),
        "mov" => Some("video/quicktime"),
        "mkv" => Some("video/x-matroska"),
        "webm" => Some("video/webm"),
        "avi" => Some("video/x-msvideo"),
        "ts" | "m2ts" | "mts" => Some("video/mp2t"),
        "mpg" | "mpeg" => Some("video/mpeg"),
        "ogv" => Some("video/ogg"),
        "flv" => Some("video/x-flv"),
        "wmv" => Some("video/x-ms-wmv"),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Items {
    items: Vec<Item>,
    total_record_count: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Item {
    name: String,
    id: String,
    is_folder: Option<bool>,
    media_type: Option<String>,
    container: Option<String>,
    media_sources: Option<Vec<Source>>,
    // 可选展示字段的类型异常只丢弃该字段，不影响目录、文件和分页解析。
    #[serde(default, rename = "Type")]
    kind: Value,
    #[serde(default)]
    production_year: Value,
    #[serde(default)]
    community_rating: Value,
    #[serde(default)]
    genres: Value,
    #[serde(default)]
    premiere_date: Value,
    #[serde(default)]
    overview: Value,
    #[serde(default)]
    index_number: Value,
    #[serde(default)]
    parent_index_number: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Source {
    supports_direct_stream: Option<bool>,
    supports_direct_play: Option<bool>,
    id: Option<String>,
    container: Option<String>,
}

#[derive(Deserialize)]
struct PlexResponse {
    #[serde(rename = "MediaContainer")]
    container: Container,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Container {
    size: u32,
    offset: Option<u32>,
    total_size: Option<u32>,
    #[serde(rename = "Directory")]
    directories: Option<Vec<Section>>,
    #[serde(rename = "Metadata")]
    metadata: Option<Vec<Metadata>>,
}

#[derive(Deserialize)]
struct Section {
    key: Value,
    title: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Metadata {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default, rename = "ratingKey")]
    rating_key: Value,
    #[serde(default)]
    thumb: Value,
    #[serde(rename = "Media")]
    media: Option<Vec<Media>>,
    #[serde(default)]
    year: Value,
    #[serde(default, rename = "originallyAvailableAt")]
    originally_available_at: Value,
    #[serde(default)]
    summary: Value,
    #[serde(default)]
    index: Value,
    #[serde(default, rename = "parentIndex")]
    parent_index: Value,
}

#[derive(Deserialize)]
struct Media {
    container: Option<String>,
    #[serde(rename = "Part")]
    parts: Option<Vec<Part>>,
}

#[derive(Deserialize)]
struct Part {
    container: Option<String>,
    key: Option<String>,
}

fn plex_id(value: &Value) -> Checked<String> {
    match value {
        Value::String(s) => number(s).map(str::to_owned),
        _ => value.as_u64().map(|n| n.to_string()).ok_or(()),
    }
}

struct Batch {
    rows: Vec<Option<Entry>>,
    more: bool,
}

fn optional_number(value: &Value) -> Option<u32> {
    match value {
        Value::String(text) => number(text.trim()).ok()?.parse().ok(),
        Value::Number(n) => u32::try_from(n.as_u64()?).ok(),
        _ => None,
    }
}

pub(super) fn valid_year(year: &u32) -> bool {
    (1888..=2099).contains(year)
}

fn release_year(year: &Value, date: &Value) -> Option<u32> {
    optional_number(year).filter(valid_year).or_else(|| {
        let (year, _) = date.as_str()?.trim().split_once('-')?;
        if year.len() != 4 {
            return None;
        }
        year.parse().ok().filter(valid_year)
    })
}

impl Server {
    // 先按当前连接检查主机和凭据，再检查编码后的链接、认证头和密钥。
    // 可疑内容整段省略，不将原文或脱敏占位符作为简介返回。
    pub(super) fn metadata_text(&self, raw: &str) -> Option<String> {
        let text = self.title(raw).ok()?;
        let decoded = percent_decode_str(&text).decode_utf8_lossy();
        if text == "…"
            || decoded.contains("//")
            || decoded
                .split_once('?')
                .is_some_and(|(_, q)| q.contains('='))
            || decoded.chars().any(char::is_control)
            || crate::logging::sanitize_diagnostic_text(&decoded) != decoded.as_ref()
        {
            return None;
        }
        Some(text)
    }

    fn details(
        &self,
        kind: &str,
        year: &Value,
        date: &Value,
        overview: &Value,
        index: &Value,
        parent_index: &Value,
    ) -> ItemDetails {
        // 季目录的序号是季号，不能将电影排序号或季目录序号当作集号。
        let (season, episode) = if kind.eq_ignore_ascii_case("season") {
            (optional_number(index), None)
        } else if kind.eq_ignore_ascii_case("episode") {
            (optional_number(parent_index), optional_number(index))
        } else {
            (None, None)
        };
        ItemDetails {
            year: release_year(year, date),
            overview: overview
                .as_str()
                .and_then(|s| self.metadata_text(&s.replace(['\r', '\n', '\t'], " "))),
            season,
            episode,
            ..ItemDetails::default()
        }
    }

    fn item_details(&self, item: &Item) -> ItemDetails {
        let kind = item.kind.as_str().unwrap_or_default();
        let inferred_episode = kind.is_empty()
            && item.is_folder != Some(true)
            && (optional_number(&item.index_number).is_some()
                || optional_number(&item.parent_index_number).is_some());
        let mut details = self.details(
            if inferred_episode { "Episode" } else { kind },
            &item.production_year,
            &item.premiere_date,
            &item.overview,
            &item.index_number,
            &item.parent_index_number,
        );
        details.score = item
            .community_rating
            .as_f64()
            .filter(|n| *n > 0.0 && *n <= 10.0);
        if let Some(genres) = item.genres.as_array() {
            details.genres = genres
                .iter()
                .take(3)
                .filter_map(|v| self.metadata_text(v.as_str()?))
                .collect();
        }
        details
    }

    pub async fn list(
        &self,
        parent: Option<&Target>,
        offset: u32,
        cursor: Option<u32>,
    ) -> Checked<Page> {
        tokio::time::timeout(Duration::from_secs(35), async {
            if self.kind == Kind::WebDav {
                return webdav::list(self, parent.map_or(&self.base, |p| &p.url), offset).await;
            }
            let Some(parent) = parent else {
                return self.roots(offset).await;
            };
            self.children(&parent.url, offset, cursor).await
        })
        .await
        .map_err(|_| ())?
    }

    async fn json<T: serde::de::DeserializeOwned>(&self, url: Url) -> Checked<T> {
        let get = |target| async move {
            self.request(Method::GET, target)?
                .header(header::ACCEPT, "application/json")
                .send()
                .await
                .map_err(|_| ())
        };
        let mut response = get(url.clone()).await?;
        // 旧版 Jellyfin 只有用户路径。仅根目录路由不存在时兼容，不重试鉴权错误。
        if self.kind == Kind::Jellyfin
            && response.status() == StatusCode::NOT_FOUND
            && url == self.user_endpoint(true)?
        {
            let user = self.user.as_deref().ok_or(())?;
            response = get(self.endpoint(&format!("Users/{user}/Views"))?).await?;
        }
        if response.status() != StatusCode::OK {
            return Err(());
        }
        let body = read(response, 4 * 1024 * 1024, false).await?;
        serde_json::from_slice(&body).map_err(|_| ())
    }

    fn endpoint(&self, relative: &str) -> Checked<Url> {
        self.base.join(relative).map_err(|_| ())
    }

    fn user_endpoint(&self, views: bool) -> Checked<Url> {
        let user = self.user.as_deref().ok_or(())?;
        let path = if views { "Views" } else { "Items" };
        if self.kind == Kind::Emby {
            return self.endpoint(&format!("Users/{user}/{path}"));
        }
        let mut url = self.endpoint(if views { "UserViews" } else { "Items" })?;
        url.query_pairs_mut().append_pair("userId", user);
        Ok(url)
    }

    pub(super) async fn search(&self, query: Option<&str>) -> Checked<(Vec<Entry>, bool)> {
        let mut url = self.user_endpoint(false)?;
        if let Some(term) = query {
            url.query_pairs_mut().append_pair("SearchTerm", term);
        } else {
            url.query_pairs_mut().append_pair("Filters", "IsFavorite");
        }
        url.query_pairs_mut()
            .append_pair("Recursive", "true")
            .append_pair("IncludeItemTypes", "Movie,Series,Episode,Video,MusicVideo")
            .append_pair("Fields", "MediaSources,Overview,Genres")
            .append_pair("EnableImages", "false")
            .append_pair("EnableUserData", "false");
        let batch = self.batch(&url, 0).await?;
        Ok((batch.rows.into_iter().flatten().collect(), batch.more))
    }

    pub(super) async fn latest(&self) -> Checked<Vec<Entry>> {
        const LIMIT: usize = 20;
        let mut url = self.user_endpoint(false)?;
        url.query_pairs_mut()
            .append_pair("Recursive", "true")
            .append_pair("IncludeItemTypes", "Movie,Series")
            .append_pair("SortBy", "DateCreated")
            .append_pair("SortOrder", "Descending")
            .append_pair("Limit", &LIMIT.to_string())
            .append_pair("Fields", "MediaSources,Overview,Genres")
            .append_pair("EnableImages", "false")
            .append_pair("EnableUserData", "false");
        let res: Items = self.json(url).await?;
        let mut rows = Vec::new();
        for item in res.items.into_iter().take(LIMIT) {
            let kind = item.kind.as_str().unwrap_or_default();
            if kind.eq_ignore_ascii_case("series") {
                rows.push(self.folder(item)?);
            } else if kind.eq_ignore_ascii_case("movie") && item.is_folder != Some(true) {
                if let Some(row) = self.item(item)? {
                    rows.push(row);
                }
            }
        }
        Ok(rows)
    }

    async fn roots(&self, offset: u32) -> Checked<Page> {
        let mut rows = Vec::new();
        if self.kind == Kind::Plex {
            let res: PlexResponse = self.json(self.endpoint("library/sections")?).await?;
            let sections = res.container.directories.unwrap_or_default();
            if sections.len() != res.container.size as usize {
                return Err(());
            }
            let videos = sections.into_iter().filter(|section| {
                matches!(section.kind.as_str(), "movie" | "show" | "video" | "clip")
            });
            for section in videos.skip(offset as usize).take(PAGE + 1) {
                let key = plex_id(&section.key)?;
                let url = self.endpoint(&format!("library/sections/{key}/all"))?;
                rows.push(Entry {
                    poster_id: None,
                    title: self.title(&section.title)?,
                    target: Target { url, mime: None },
                    details: ItemDetails::default(),
                });
            }
        } else {
            let res: Items = self.json(self.user_endpoint(true)?).await?;
            for item in res.items.into_iter().skip(offset as usize).take(PAGE + 1) {
                rows.push(self.folder(item)?);
            }
        }
        Ok(Page::local(rows, 0))
    }

    fn folder(&self, item: Item) -> Checked<Entry> {
        let mut url = self.user_endpoint(false)?;
        url.query_pairs_mut()
            .append_pair("ParentId", identifier(&item.id)?)
            .append_pair("Recursive", "false")
            .append_pair("Fields", "MediaSources,Overview,Genres")
            .append_pair("EnableImages", "false")
            .append_pair("EnableUserData", "false")
            .append_pair("SortBy", "SortName")
            .append_pair("SortOrder", "Ascending");
        Ok(Entry {
            poster_id: Some(item.id.clone()),
            title: self.title(&item.name)?,
            target: Target { url, mime: None },
            details: self.item_details(&item),
        })
    }

    fn item(&self, item: Item) -> Checked<Option<Entry>> {
        let kind = item.kind.as_str().unwrap_or_default().to_ascii_lowercase();
        if item.is_folder.unwrap_or(matches!(
            kind.as_str(),
            "folder" | "collectionfolder" | "series" | "season" | "boxset" | "userview"
        )) {
            return self.folder(item).map(Some);
        }
        let video = match item.media_type.as_deref() {
            None | Some("") => matches!(
                kind.as_str(),
                "movie" | "episode" | "video" | "musicvideo" | "trailer"
            ),
            Some(value) => value.eq_ignore_ascii_case("video"),
        };
        if !video {
            return Ok(None);
        }
        let id = identifier(&item.id)?;
        let sources = item.media_sources.as_deref().unwrap_or_default();
        // 容器和标识取自同一版本；首个版本不可直放时继续找。
        let direct = |source: Option<&Source>| {
            if source.is_some_and(|s| {
                s.supports_direct_stream == Some(false) && s.supports_direct_play == Some(false)
            }) {
                return None;
            }
            let source_id = source
                .and_then(|s| s.id.as_deref())
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let container = source
                .and_then(|s| s.container.as_deref())
                .filter(|s| !s.is_empty())
                .or(item.container.as_deref());
            let mime = match container {
                None | Some("") => "video/mp4",
                Some(value) => value.split(',').find_map(|v| video_type(v.trim()))?,
            };
            Some((identifier(source_id).ok()?.to_owned(), mime))
        };
        let selected = if sources.is_empty() {
            direct(None)
        } else {
            sources.iter().find_map(|source| direct(Some(source)))
        };
        let Some((source_id, mime)) = selected else {
            return Ok(None);
        };
        let mut url = self.endpoint(&format!("Videos/{id}/stream"))?;
        url.query_pairs_mut()
            .append_pair("Static", "true")
            .append_pair("MediaSourceId", &source_id);
        Ok(Some(Entry {
            poster_id: Some(item.id.clone()),
            title: self.title(&item.name)?,
            details: self.item_details(&item),
            target: Target {
                url,
                mime: Some(mime),
            },
        }))
    }

    fn plex_item(&self, item: Metadata) -> Checked<Option<Entry>> {
        let target = match item.kind.as_str() {
            "show" | "season" | "collection" => {
                let id = plex_id(&item.rating_key)?;
                let url = self.endpoint(&format!("library/metadata/{id}/children"))?;
                Target { url, mime: None }
            }
            "movie" | "episode" | "clip" | "video" => {
                let Some(target) = item.media.iter().flatten().find_map(|media| {
                    media.parts.iter().flatten().find_map(|part| {
                        let container = part.container.as_deref().or(media.container.as_deref());
                        self.part(part.key.as_deref()?, container)
                    })
                }) else {
                    return Ok(None);
                };
                target
            }
            _ => return Ok(None),
        };
        Ok(Some(Entry {
            // 只用缩略图字段判断是否存在，不跟随服务端返回的路径。
            poster_id: item
                .thumb
                .as_str()
                .filter(|s| !s.is_empty())
                .and_then(|_| plex_id(&item.rating_key).ok()),
            title: self.title(&item.title)?,
            target,
            details: self.details(
                &item.kind,
                &item.year,
                &item.originally_available_at,
                &item.summary,
                &item.index,
                &item.parent_index,
            ),
        }))
    }

    // 只接受 PMS 原始文件路径；拒绝任意 key、外域、查询参数和转码入口。
    fn part(&self, key: &str, container: Option<&str>) -> Option<Target> {
        let mut path = key.strip_prefix("/library/parts/")?.split('/');
        let part = number(path.next()?).ok()?;
        let stamp = number(path.next()?).ok()?;
        let file = path.next()?;
        if path.next().is_some()
            || file.len() > 255
            || !file
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        {
            return None;
        }
        let mime = match file.rsplit_once('.') {
            Some((_, ext)) => video_type(ext)?,
            None if file == "file" => video_type(container?)?,
            None => return None,
        };
        let url = self
            .endpoint(&format!("library/parts/{part}/{stamp}/{file}"))
            .ok()?;
        Some(Target {
            url,
            mime: Some(mime),
        })
    }

    async fn batch(&self, parent: &Url, start: u32) -> Checked<Batch> {
        let mut url = parent.clone();
        let start_text = start.to_string();
        let limit = PAGE.to_string();
        let (rows, total): (Vec<Option<Entry>>, _) = if self.kind == Kind::Plex {
            url.query_pairs_mut()
                .append_pair("X-Plex-Container-Start", &start_text)
                .append_pair("X-Plex-Container-Size", &limit);
            let res: PlexResponse = self.json(url).await?;
            let container = res.container;
            let items = container.metadata.unwrap_or_default();
            if items.len() > PAGE
                || items.len() != container.size as usize
                || container.offset.is_some_and(|n| n != start)
            {
                return Err(());
            }
            let rows = items
                .into_iter()
                .map(|item| self.plex_item(item))
                .collect::<Checked<_>>()?;
            (rows, container.total_size)
        } else {
            url.query_pairs_mut()
                .append_pair("StartIndex", &start_text)
                .append_pair("Limit", &limit);
            let res: Items = self.json(url).await?;
            if res.items.len() > PAGE {
                return Err(());
            }
            let rows = res
                .items
                .into_iter()
                .map(|item| self.item(item))
                .collect::<Checked<_>>()?;
            (rows, res.total_record_count)
        };
        let end = start.checked_add(rows.len() as u32).ok_or(())?;
        let more = total.map_or(rows.len() == PAGE, |n| end < n);
        if rows.is_empty() && more {
            return Err(());
        }
        Ok(Batch { rows, more })
    }

    async fn children(&self, parent: &Url, offset: u32, cursor: Option<u32>) -> Checked<Page> {
        let mut raw = cursor.unwrap_or(0);
        let mut skip = if cursor.is_some() { 0 } else { offset };
        let mut rows = Vec::with_capacity(PAGE);
        // 常规翻页从上次停下的原始下标继续；随机定位时重算过滤偏移，限制单次请求数。
        for _ in 0..32 {
            let batch = self.batch(parent, raw).await?;
            let count = batch.rows.len();
            for (i, entry) in batch.rows.into_iter().enumerate() {
                raw = raw.checked_add(1).ok_or(())?;
                if let Some(entry) = entry {
                    if skip > 0 {
                        skip -= 1;
                        continue;
                    }
                    rows.push(entry);
                    if rows.len() == PAGE {
                        let more = i + 1 < count || batch.more;
                        return Ok(Page {
                            rows,
                            more,
                            next_raw: more.then_some(raw),
                        });
                    }
                }
            }
            if !batch.more {
                return Ok(Page {
                    rows,
                    more: false,
                    next_raw: None,
                });
            }
        }
        Err(())
    }
}

fn number(s: &str) -> Checked<&str> {
    if s.is_empty() || s.len() > 20 || !s.bytes().all(|c| c.is_ascii_digit()) {
        return Err(());
    }
    Ok(s)
}
