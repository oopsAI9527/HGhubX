//! 只解析单条 Kodi 资料；片名、图片、预告片和 XML 属性均不能指定请求目标。
use super::catalog::{valid_year, video_type};
use super::metadata::{Credit, Supplement};
use super::transport::{read, Server};
use super::{webdav, Checked, Kind, Target};
use reqwest::{Method, StatusCode};
use roxmltree::{Document, Node, ParsingOptions};
use std::time::Duration;

pub(super) const MAX_BYTES: usize = 512 * 1024;

pub(super) async fn sidecar(server: &Server, target: &Target) -> Checked<Supplement> {
    if server.kind != Kind::WebDav
        || target.mime.is_none()
        || target.url.path().ends_with('/')
        || target.url.query().is_some()
    {
        return Err(());
    }
    // 与目录签发共用分段校验，历史恢复的条目也要检查嵌套转义和编码分隔符。
    let name = webdav::segments(&target.url)?.pop().ok_or(())?;
    let (stem, ext) = name.rsplit_once('.').ok_or(())?;
    if stem.trim().is_empty() || video_type(ext) != target.mime {
        return Err(());
    }
    let mut url = target.url.clone();
    url.path_segments_mut()
        .map_err(|_| ())?
        .pop()
        .push(&format!("{stem}.nfo"));
    // 仅使用绑定原站、不跟随跳转的客户端，不走允许媒体重定向的 media_get。
    let response = server
        .request(Method::GET, url)?
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|_| ())?;
    if response.status() != StatusCode::OK {
        return Err(());
    }
    let bytes = read(response, MAX_BYTES, false).await?;
    parse(server, &bytes)
}

fn child<'a, 'input>(node: Node<'a, 'input>, tag: &str) -> Option<Node<'a, 'input>> {
    node.children().find(|n| n.has_tag_name(tag))
}

fn value<'a>(node: Node<'a, '_>) -> Option<&'a str> {
    if node.children().any(|n| !n.is_text()) {
        return None;
    }
    node.text().map(str::trim).filter(|s| !s.is_empty())
}

fn field<'a>(node: Node<'a, '_>, tag: &str) -> Option<&'a str> {
    value(child(node, tag)?)
}

fn score(root: Node<'_, '_>) -> Option<f64> {
    let mut first = None;
    if let Some(ratings) = child(root, "ratings") {
        for rating in ratings.children().filter(|n| n.has_tag_name("rating")) {
            let Some(number) = field(rating, "value").and_then(|s| s.parse::<f64>().ok()) else {
                continue;
            };
            let Ok(max) = rating.attribute("max").unwrap_or("10").parse::<f64>() else {
                continue;
            };
            if !(max.is_finite() && number > 0.0 && number <= max) {
                continue;
            }
            let normalized = number / max * 10.0;
            if matches!(rating.attribute("default"), Some("true" | "1")) {
                return Some(normalized);
            }
            first.get_or_insert(normalized);
        }
    }
    first.or_else(|| {
        field(root, "rating")?
            .parse()
            .ok()
            .filter(|n| *n > 0.0 && *n <= 10.0)
    })
}

fn duration(root: Node<'_, '_>) -> Option<f64> {
    let seconds = ["fileinfo", "streamdetails", "video", "durationinseconds"]
        .into_iter()
        .try_fold(root, child)
        .and_then(value)
        .and_then(|v| v.parse::<f64>().ok());
    let valid = |n: &f64| *n > 0.0 && *n < 31_536_000.0;
    seconds.filter(valid).or_else(|| {
        let minutes = field(root, "runtime")?.parse::<f64>().ok()?;
        Some(minutes * 60.0).filter(valid)
    })
}

fn tmdb_id(root: Node<'_, '_>, kind: &str) -> Option<u32> {
    // 剧集查询需要剧的编号；分集和季自身的 uniqueid 不能用作剧编号。
    let needs_series = matches!(kind, "episode" | "season");
    root.children().find_map(|n| {
        let typed = n
            .attribute("type")
            .is_some_and(|s| s.eq_ignore_ascii_case("tmdb"));
        let accepted = if needs_series {
            n.has_tag_name("tmdbshowid")
                || n.has_tag_name("tmdbtvshowid")
                || (typed && n.has_tag_name("showid"))
        } else {
            n.has_tag_name("tmdbid")
                || n.has_tag_name("tmdb")
                || (typed && n.has_tag_name("uniqueid"))
        };
        if !accepted {
            return None;
        }
        value(n)?.parse().ok().filter(|id| *id > 0)
    })
}

fn credit(server: &Server, node: Node<'_, '_>) -> Option<Credit> {
    let job = match node.tag_name().name() {
        "actor" => "Actor",
        "director" => "Director",
        "credits" | "writer" => "Writer",
        "producer" => "Producer",
        _ => return None,
    };
    let name = field(node, "name").or_else(|| value(node))?;
    Some(Credit {
        name: server.metadata_text(name)?,
        role: field(node, "role").and_then(|s| server.metadata_text(s)),
        job: Some(job.to_owned()),
    })
}

pub(super) fn parse(server: &Server, bytes: &[u8]) -> Checked<Supplement> {
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(());
    }
    let xml = std::str::from_utf8(bytes).map_err(|_| ())?;
    // 属性不占 XML 节点预算。额外限制等号总量，以免单个标签的属性去重成本失控。
    if xml.matches('=').count() > 4096 {
        return Err(());
    }
    let options = ParsingOptions {
        allow_dtd: false,
        nodes_limit: 12_000,
        entity_resolver: None,
    };
    let doc = Document::parse_with_options(xml, options).map_err(|_| ())?;
    let root = doc.root_element();
    let kind = match root.tag_name().name() {
        "movie" => "movie",
        "tvshow" => "series",
        "season" => "season",
        "episodedetails" => "episode",
        _ => return Err(()),
    };
    let text =
        |tag: &str| server.metadata_text(&field(root, tag)?.replace(['\r', '\n', '\t'], " "));
    let number = |tag: &str| field(root, tag)?.parse::<u32>().ok();
    let year = ["year", "premiered", "aired"].into_iter().find_map(|tag| {
        field(root, tag)?
            .split('-')
            .next()?
            .parse()
            .ok()
            .filter(valid_year)
    });
    let (season, episode) = match kind {
        "episode" => (number("season"), number("episode")),
        "season" => (number("seasonnumber").or_else(|| number("season")), None),
        _ => (None, None),
    };
    let genres = root
        .children()
        .filter(|n| n.has_tag_name("genre"))
        .filter_map(|n| server.metadata_text(value(n)?))
        .take(32)
        .collect();
    let people = root
        .children()
        .filter(|n| n.is_element())
        .filter_map(|n| credit(server, n))
        .take(64)
        .collect();
    let data = Supplement {
        title: text("title"),
        original_title: text("originaltitle"),
        series: text("showtitle"),
        overview: text("plot").or_else(|| text("outline")),
        rating: text("mpaa").or_else(|| text("certification")),
        kind: Some(kind.to_owned()),
        year,
        season,
        episode,
        tmdb_id: tmdb_id(root, kind),
        score: score(root),
        duration: duration(root),
        genres,
        people,
        poster: None,
    };
    // 空文档或仅含外链的 NFO 不得覆盖已有资料。
    if data.title.is_none()
        && data.original_title.is_none()
        && data.series.is_none()
        && data.overview.is_none()
        && data.rating.is_none()
        && data.year.is_none()
        && data.season.is_none()
        && data.episode.is_none()
        && data.tmdb_id.is_none()
        && data.score.is_none()
        && data.duration.is_none()
        && data.genres.is_empty()
        && data.people.is_empty()
    {
        return Err(());
    }
    Ok(data)
}
