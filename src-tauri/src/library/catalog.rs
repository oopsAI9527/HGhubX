use super::transport::{identifier, read, Server};
use super::{webdav, Checked, Entry, Kind, Target, PAGE};
use reqwest::{header, Method, StatusCode};
use serde::Deserialize;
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
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Source {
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
    key: String,
    title: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Metadata {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "ratingKey")]
    rating_key: Option<String>,
    #[serde(rename = "Media")]
    media: Option<Vec<Media>>,
}

#[derive(Deserialize)]
struct Media {
    #[serde(rename = "Part")]
    parts: Option<Vec<Part>>,
}

#[derive(Deserialize)]
struct Part {
    key: Option<String>,
}

struct Batch {
    rows: Vec<Option<Entry>>,
    more: bool,
}

impl Server {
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
        let response = self
            .request(Method::GET, url)?
            .header(header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| ())?;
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
                let key = number(&section.key)?;
                let url = self.endpoint(&format!("library/sections/{key}/all"))?;
                rows.push(Entry {
                    title: self.title(&section.title)?,
                    target: Target { url, mime: None },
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
            .append_pair("Fields", "MediaSources")
            .append_pair("EnableImages", "false")
            .append_pair("EnableUserData", "false")
            .append_pair("SortBy", "SortName")
            .append_pair("SortOrder", "Ascending");
        Ok(Entry {
            title: self.title(&item.name)?,
            target: Target { url, mime: None },
        })
    }

    fn item(&self, item: Item) -> Checked<Option<Entry>> {
        if item.is_folder == Some(true) {
            return self.folder(item).map(Some);
        }
        if !item
            .media_type
            .as_deref()
            .is_some_and(|v| v.eq_ignore_ascii_case("video"))
        {
            return Ok(None);
        }
        let id = identifier(&item.id)?;
        let source = item.media_sources.as_ref().and_then(|s| s.first());
        let container = source
            .and_then(|s| s.container.as_deref())
            .or(item.container.as_deref());
        let mime = match container {
            None | Some("") => "video/mp4",
            Some(value) => match video_type(value) {
                Some(mime) => mime,
                None => return Ok(None),
            },
        };
        let mut url = self.endpoint(&format!("Videos/{id}/stream"))?;
        let source_id = source.and_then(|s| s.id.as_deref()).unwrap_or(id);
        url.query_pairs_mut()
            .append_pair("Static", "true")
            .append_pair("MediaSourceId", identifier(source_id)?);
        Ok(Some(Entry {
            title: self.title(&item.name)?,
            target: Target {
                url,
                mime: Some(mime),
            },
        }))
    }

    fn plex_item(&self, item: Metadata) -> Checked<Option<Entry>> {
        let target = match item.kind.as_str() {
            "show" | "season" | "collection" => {
                let id = number(item.rating_key.as_deref().ok_or(())?)?;
                let url = self.endpoint(&format!("library/metadata/{id}/children"))?;
                Target { url, mime: None }
            }
            "movie" | "episode" | "clip" | "video" => {
                let Some(target) = item
                    .media
                    .iter()
                    .flatten()
                    .flat_map(|media| media.parts.iter().flatten())
                    .filter_map(|part| part.key.as_deref())
                    .find_map(|key| self.part(key))
                else {
                    return Ok(None);
                };
                target
            }
            _ => return Ok(None),
        };
        Ok(Some(Entry {
            title: self.title(&item.title)?,
            target,
        }))
    }

    // 只接受 PMS 原始文件路径；拒绝任意 key、外域、查询参数和转码入口。
    fn part(&self, key: &str) -> Option<Target> {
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
        let mime = video_type(file.rsplit_once('.')?.1)?;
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
