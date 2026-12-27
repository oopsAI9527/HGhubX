//! 仅供当前条目主动补全资料。API 与图片各自固定地址，均不复用媒体服务器的认证客户端。
use super::artwork::poster_data;
use super::catalog::valid_year;
use super::metadata::{Credit, Supplement};
use super::transport::{identifier, pinned_client, read, Server};
use super::Checked;
use crate::network_policy::parse_target_with_mode;
use percent_encoding::percent_decode_str;
use reqwest::{header, Client, StatusCode};
use serde_json::Value;
use std::time::Duration;
use tokio::time::timeout;
use url::Url;

const API: &str = "https://api.themoviedb.org/3/";
const IMAGES: &str = "https://image.tmdb.org/t/p/";

struct Api<'a> {
    base: Url,
    client: Client,
    server: &'a Server,
    token: &'a str,
    language: &'a str,
}

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn year(date: &Value) -> Option<u32> {
    let (year, _) = date.as_str()?.split_once('-')?;
    year.parse().ok().filter(valid_year)
}

fn id(item: &Value) -> Checked<u32> {
    u32::try_from(item["id"].as_u64().filter(|n| *n > 0).ok_or(())?).map_err(|_| ())
}

impl Api<'_> {
    fn clean(&self, raw: &str) -> Option<String> {
        let text = self.server.metadata_text(raw)?;
        if text.contains(self.token)
            || percent_decode_str(&text)
                .decode_utf8_lossy()
                .contains(self.token)
        {
            return None;
        }
        Some(text)
    }

    fn text(&self, value: &Value) -> Option<String> {
        self.clean(value.as_str()?)
    }

    async fn get(&self, path: &str, params: &[(&str, &str)]) -> Checked<Value> {
        let mut url = self.base.clone();
        url.set_path(&format!("/3/{path}"));
        url.query_pairs_mut()
            .append_pair("language", self.language)
            .extend_pairs(params.iter().copied());
        let response = self
            .client
            .get(url)
            .bearer_auth(self.token)
            .header(header::ACCEPT, "application/json")
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| ())?;
        if response.status() != StatusCode::OK {
            return Err(());
        }
        let bytes = read(response, 2 * 1024 * 1024, false).await?;
        serde_json::from_slice(&bytes).map_err(|_| ())
    }

    async fn search(&self, query: &Supplement, kind: &str) -> Checked<u32> {
        // 季、集必须提供剧名与整部剧的首播年，不能按单集标题搜索剧集。
        let name = match kind {
            "movie" | "series" => &query.title,
            _ => &query.series,
        };
        let title = self.clean(name.as_deref().ok_or(())?).ok_or(())?;
        if title.len() > 512 || title.contains(['/', '\\']) {
            return Err(());
        }
        let wanted = query.year.filter(valid_year).ok_or(())?;
        let (path, key, date, titles) = if kind == "movie" {
            (
                "search/movie",
                "primary_release_year",
                "release_date",
                ["title", "original_title"],
            )
        } else {
            (
                "search/tv",
                "first_air_date_year",
                "first_air_date",
                ["name", "original_name"],
            )
        };
        let page = self
            .get(path, &[("query", &title), (key, &wanted.to_string())])
            .await?;
        let results = page["results"].as_array().ok_or(())?;
        // 首屏不完整时即使只有一个同名项，也无法确认后续页没有重名项。
        if page["page"] != 1
            || page["total_pages"] != 1
            || page["total_results"].as_u64() != Some(results.len() as u64)
        {
            return Err(());
        }
        let mut exact = results.iter().filter(|row| {
            year(&row[date]) == Some(wanted)
                && titles.iter().any(|key| {
                    row[*key]
                        .as_str()
                        .is_some_and(|s| s.trim().eq_ignore_ascii_case(&title))
                })
        });
        let found = id(exact.next().ok_or(())?)?;
        if exact.next().is_some() {
            return Err(());
        }
        Ok(found)
    }

    fn rating(&self, root: &Value, movie: bool) -> Option<String> {
        let region = self.language.split_once('-')?.1;
        let key = if movie {
            "release_dates"
        } else {
            "content_ratings"
        };
        let country =
            rows(&root[key]["results"]).find(|v| v["iso_3166_1"].as_str() == Some(region))?;
        if movie {
            rows(&country["release_dates"]).find_map(|v| self.text(&v["certification"]))
        } else {
            self.text(&country["rating"])
        }
    }

    fn people(&self, credits: &Value) -> Vec<Credit> {
        let cast = rows(&credits["cast"])
            .chain(rows(&credits["guest_stars"]))
            .filter_map(|v| {
                Some(Credit {
                    name: self.text(&v["name"])?,
                    role: self.text(&v["character"]),
                    job: Some("Actor".to_owned()),
                })
            })
            .take(48);
        let crew = rows(&credits["crew"]).filter_map(|v| {
            let job = match v["job"].as_str()? {
                "Director" => "Director",
                "Writer" | "Screenplay" => "Writer",
                "Producer" => "Producer",
                _ => return None,
            };
            Some(Credit {
                name: self.text(&v["name"])?,
                role: None,
                job: Some(job.to_owned()),
            })
        });
        cast.chain(crew.take(16)).collect()
    }

    async fn details(&self, query: &Supplement) -> Checked<(Supplement, Option<String>)> {
        let kind = query.kind.as_deref().ok_or(())?;
        let (season, episode) = match kind {
            "movie" | "series" => (None, None),
            "season" => (Some(query.season.ok_or(())?), None),
            "episode" => (
                Some(query.season.ok_or(())?),
                Some(query.episode.filter(|n| *n > 0).ok_or(())?),
            ),
            _ => return Err(()),
        };
        let root_id = match query.tmdb_id {
            Some(0) => return Err(()),
            Some(n) => n,
            None => self.search(query, kind).await?,
        };
        let movie = kind == "movie";
        let (path, append) = match kind {
            "movie" => (format!("movie/{root_id}"), "credits,release_dates"),
            "series" => (format!("tv/{root_id}"), "credits,content_ratings"),
            _ => (format!("tv/{root_id}"), "content_ratings"),
        };
        let root = self.get(&path, &[("append_to_response", append)]).await?;
        if id(&root)? != root_id {
            return Err(());
        }
        // 季、集的响应 id 属于子条目，不能拿来拼接剧集路径。单独核对剧、季、集。
        let child;
        let item = if let Some(s) = season {
            let mut path = format!("{path}/season/{s}");
            if let Some(e) = episode {
                path.push_str(&format!("/episode/{e}"));
            }
            child = self
                .get(&path, &[("append_to_response", "credits")])
                .await?;
            id(&child)?;
            if child["season_number"] != s
                || episode.is_some_and(|e| child["episode_number"] != e)
                || child.get("show_id").is_some_and(|n| *n != root_id)
            {
                return Err(());
            }
            &child
        } else {
            &root
        };
        let date = match kind {
            "movie" => "release_date",
            "series" => "first_air_date",
            _ => "air_date",
        };
        let title = self
            .text(&item[if movie { "title" } else { "name" }])
            .ok_or(())?;
        let image = self.text(
            &item[if episode.is_some() {
                "still_path"
            } else {
                "poster_path"
            }],
        );
        let supplement = Supplement {
            title: Some(title),
            original_title: self.text(
                &item[if movie {
                    "original_title"
                } else {
                    "original_name"
                }],
            ),
            overview: item["overview"]
                .as_str()
                .and_then(|s| self.clean(&s.replace(['\r', '\n', '\t'], " "))),
            rating: self.rating(&root, movie),
            kind: Some(kind.to_owned()),
            series: season.and_then(|_| self.text(&root["name"])),
            year: year(&item[date]),
            season,
            episode,
            tmdb_id: Some(root_id),
            score: item["vote_average"]
                .as_f64()
                .filter(|n| *n > 0.0 && *n <= 10.0),
            duration: item["runtime"]
                .as_f64()
                .map(|n| n * 60.0)
                .filter(|n| *n > 0.0 && *n < 31_536_000.0),
            genres: rows(&root["genres"])
                .filter_map(|v| self.text(&v["name"]))
                .take(32)
                .collect(),
            people: self.people(&item["credits"]),
            poster: None,
        };
        Ok((supplement, image))
    }
}

async fn poster(path: &str, still: bool) -> Checked<Option<String>> {
    let (stem, ext) = path
        .strip_prefix('/')
        .and_then(|s| s.split_once('.'))
        .ok_or(())?;
    identifier(stem)?;
    if !matches!(ext, "jpg" | "jpeg" | "png" | "webp") {
        return Err(());
    }
    let size = if still { "w300" } else { "w500" };
    let url = parse_target_with_mode(&format!("{IMAGES}{size}{path}"), true).map_err(|_| ())?;
    let response = pinned_client(&url)
        .await?
        .get(url)
        .header(header::ACCEPT, "image/jpeg, image/png, image/webp")
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| ())?;
    if response.status() != StatusCode::OK {
        return Err(());
    }
    poster_data(response).await
}

pub(super) async fn lookup(
    server: &Server,
    token: &str,
    language: &str,
    query: &Supplement,
) -> Checked<Supplement> {
    if token.is_empty()
        || token.len() > 4096
        || token == server.secret
        || !token.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(());
    }
    let (mut supplement, image) = timeout(Duration::from_secs(12), async {
        let base = parse_target_with_mode(API, true).map_err(|_| ())?;
        let client = pinned_client(&base).await?;
        Api {
            base,
            client,
            server,
            token,
            language,
        }
        .details(query)
        .await
    })
    .await
    .map_err(|_| ())??;
    // 海报独立预算，图片下载、格式校验或解析失败均保留已匹配的文字。
    if let Some(path) = image {
        if let Ok(Ok(data)) = timeout(
            Duration::from_secs(5),
            poster(&path, supplement.episode.is_some()),
        )
        .await
        {
            supplement.poster = data;
        }
    }
    Ok(supplement)
}
