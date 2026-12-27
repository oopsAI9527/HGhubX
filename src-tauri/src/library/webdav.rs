use super::catalog::{valid_year, video_type, Page};
use super::transport::{read, Server};
use super::{Checked, Entry, ItemDetails, Target};
use percent_encoding::percent_decode_str;
use regex::Regex;
use reqwest::{header, Method, StatusCode};
use roxmltree::{Document, Node, ParsingOptions};
use std::collections::BTreeMap;
use std::sync::LazyLock;
use url::Url;

const PROPERTIES: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:displayname/></D:prop></D:propfind>"#;

pub(super) async fn list(server: &Server, folder: &Url, offset: u32) -> Checked<Page> {
    let method = Method::from_bytes(b"PROPFIND").map_err(|_| ())?;
    let response = server
        .request(method, folder.clone())?
        .header("depth", "1")
        .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
        .body(PROPERTIES)
        .send()
        .await
        .map_err(|_| ())?;
    if response.status() != StatusCode::MULTI_STATUS {
        return Err(());
    }
    let bytes = read(response, 4 * 1024 * 1024, false).await?;
    let folder = folder.clone();
    // 大目录的 XML 构树和排序不占用异步执行线程。
    let mut page = tokio::task::spawn_blocking(move || parse(&bytes, &folder, offset))
        .await
        .map_err(|_| ())??;
    for entry in &mut page.rows {
        entry.title = server.title(&entry.title)?;
        // 只解析当前页的文件。显示名可能是别名，取已校验路径的最后一段。
        if entry.target.mime.is_none() {
            continue;
        }
        let filename = entry
            .target
            .url
            .path_segments()
            .and_then(|mut path| path.next_back())
            .and_then(|part| percent_decode_str(part).decode_utf8().ok());
        if let Some(name) = filename.and_then(|raw| server.metadata_text(&raw)) {
            entry.details = filename_details(&name);
        }
    }
    Ok(page)
}

fn filename_details(name: &str) -> ItemDetails {
    static SERIES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)(?:^|[^a-z0-9])(?:
                s(?:eason)?[\s._-]*(?<season>[0-9]{1,3})
                    (?:[\s._-]*e(?:p(?:isode)?)?[\s._-]*(?<episode>[0-9]{1,4}))?
                | (?<sx>[0-9]{1,2})x(?<ex>[0-9]{1,3})
                | e(?:p(?:isode)?)?[\s._-]*(?<ep>[0-9]{1,4})
            )(?:$|[^a-z0-9])",
        )
        .expect("series filename pattern")
    });
    static CHINESE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"第\s*([0-9]{1,4})\s*([季集话話])").expect("series number pattern")
    });
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    // 只取独立年份，排除 1080p、1920x1080、E2024 等数字片段。
    let year = stem
        .rsplit(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| part.len() == 4)
        .filter_map(|part| part.parse::<u32>().ok())
        .find(valid_year);
    let mut details = ItemDetails {
        year,
        ..ItemDetails::default()
    };
    if let Some(captures) = SERIES.captures(stem) {
        let value = |key: &str| captures.name(key)?.as_str().parse::<u32>().ok();
        details.season = value("season").or_else(|| value("sx"));
        details.episode = value("episode")
            .or_else(|| value("ex"))
            .or_else(|| value("ep"));
    }
    for captures in CHINESE.captures_iter(stem) {
        let field = if &captures[2] == "季" {
            &mut details.season
        } else {
            &mut details.episode
        };
        if field.is_none() {
            *field = captures[1].parse().ok();
        }
    }
    details
}

fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children().find(|n| n.has_tag_name(("DAV:", name)))
}

fn parse(bytes: &[u8], folder: &Url, offset: u32) -> Checked<Page> {
    let xml = std::str::from_utf8(bytes).map_err(|_| ())?;
    let options = ParsingOptions {
        allow_dtd: false,
        nodes_limit: 120_000,
        ..Default::default()
    };
    let doc = Document::parse_with_options(xml, options).map_err(|_| ())?;
    let root = doc.root_element();
    if !root.has_tag_name(("DAV:", "multistatus")) {
        return Err(());
    }
    let mut found_self = false;
    let mut entries = BTreeMap::new();
    let mut size = 0usize;
    let parent = segments(folder)?;
    for response in root
        .children()
        .filter(|n| n.has_tag_name(("DAV:", "response")))
    {
        let href = child(response, "href")
            .and_then(|n| n.text())
            .ok_or(())?
            .trim();
        let name = member(folder, &parent, href)?;
        let mut display = None;
        let mut collection = None;
        for propstat in response
            .children()
            .filter(|n| n.has_tag_name(("DAV:", "propstat")))
        {
            let status = child(propstat, "status").and_then(|n| n.text()).ok_or(())?;
            if status.split_ascii_whitespace().nth(1) != Some("200") {
                continue;
            }
            let prop = child(propstat, "prop").ok_or(())?;
            if let Some(kind) = child(prop, "resourcetype") {
                collection = Some(child(kind, "collection").is_some());
            }
            if let Some(text) = child(prop, "displayname").and_then(|n| n.text()) {
                display = Some(text.trim());
            }
        }
        let Some(name) = name else {
            if collection != Some(true) {
                return Err(());
            }
            found_self = true;
            continue;
        };
        let Some(is_folder) = collection else {
            // 单个成员无读取权限不应令同级可读文件消失。
            if response
                .children()
                .any(|n| n.has_tag_name(("DAV:", "propstat")))
                || child(response, "status").is_some()
            {
                continue;
            }
            return Err(());
        };
        let mime = if is_folder {
            None
        } else if let Some(mime) = name.rsplit_once('.').and_then(|(_, ext)| video_type(ext)) {
            Some(mime)
        } else {
            continue;
        };
        // 从已验证目录追加一个文件名，不把上游 href 当成新的网络目标。
        let mut url = folder.clone();
        {
            let mut path = url.path_segments_mut().map_err(|_| ())?;
            path.pop_if_empty().push(&name);
            if is_folder {
                path.push("");
            }
        }
        size += url.as_str().len();
        if size > 12 * 1024 * 1024 || entries.len() >= 16_384 {
            return Err(());
        }
        let title = display
            .filter(|v| !v.is_empty())
            .unwrap_or(&name)
            .to_owned();
        entries.insert(
            (!is_folder, name),
            Entry {
                poster_id: None,
                title,
                target: Target { url, mime },
                details: ItemDetails::default(),
            },
        );
    }
    if !found_self {
        return Err(());
    }
    // PROPFIND 不保证顺序；按目录优先、文件名次序稳定分页。
    Ok(Page::local(entries.into_values().collect(), offset))
}

pub(super) fn segments(url: &Url) -> Checked<Vec<String>> {
    let mut result = Vec::new();
    for segment in url.path().trim_end_matches('/').split('/').skip(1) {
        let name = percent_decode_str(segment).decode_utf8().map_err(|_| ())?;
        if name.is_empty()
            || matches!(name.as_ref(), "." | "..")
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
            || name
                .as_bytes()
                .windows(3)
                .any(|w| w[0] == b'%' && w[1].is_ascii_hexdigit() && w[2].is_ascii_hexdigit())
        {
            return Err(());
        }
        result.push(name.into_owned());
    }
    Ok(result)
}

fn member(folder: &Url, parent: &[String], href: &str) -> Checked<Option<String>> {
    if href.is_empty()
        || href.len() > 8192
        || href.contains('\\')
        || href.chars().any(char::is_control)
        || href.starts_with("//")
    {
        return Err(());
    }
    let url = folder.join(href).map_err(|_| ())?;
    if url.origin() != folder.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(());
    }
    let mut path = segments(&url)?;
    if !path.starts_with(parent) || path.len() > parent.len() + 1 {
        return Err(());
    }
    if path.len() == parent.len() {
        return Ok(None);
    }
    Ok(path.pop())
}
