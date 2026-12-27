use super::transport::{read, Server};
use super::{failed, sessions, Checked, Target};
use crate::media_range::{self, respond_body, respond_error, MediaBody};
use reqwest::{header, Method, StatusCode};
use std::sync::Arc;
use tauri::http::{HeaderValue, Response};
use tokio::sync::Semaphore;

const WINDOW: u64 = 2 * 1024 * 1024;
const FULL_LIMIT: usize = 8 * 1024 * 1024;
static STREAM_SLOTS: Semaphore = Semaphore::const_new(8);

enum Window {
    Bytes(u64, u64),
    Suffix(u64),
}

fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

impl Window {
    fn parse(range: Option<&str>) -> Option<Self> {
        let Some(raw) = range else {
            return Some(Self::Bytes(0, WINDOW - 1));
        };
        if raw.len() > 80 {
            return None;
        }
        let (unit, spec) = raw.trim().split_once('=')?;
        if !unit.eq_ignore_ascii_case("bytes") {
            return None;
        }
        let (a, b) = spec.trim().split_once('-')?;
        if a.is_empty() {
            let n = decimal(b)?.min(WINDOW);
            return (n > 0).then_some(Self::Suffix(n));
        }
        let start = decimal(a)?;
        let max = start.saturating_add(WINDOW - 1);
        let end = if b.is_empty() {
            max
        } else {
            decimal(b)?.min(max)
        };
        (start <= end).then_some(Self::Bytes(start, end))
    }

    fn header(&self) -> String {
        match self {
            Self::Bytes(a, b) => format!("bytes={a}-{b}"),
            Self::Suffix(n) => format!("bytes=-{n}"),
        }
    }

    fn bounds(&self, total: u64) -> Option<(u64, u64)> {
        let last = total.checked_sub(1)?;
        match *self {
            Self::Bytes(a, b) if a < total => Some((a, b.min(last))),
            Self::Suffix(n) => Some((total.saturating_sub(n), last)),
            _ => None,
        }
    }

    fn validate(&self, value: &str) -> Checked<(u64, u64, u64)> {
        let (span, total) = value
            .strip_prefix("bytes ")
            .and_then(|v| v.split_once('/'))
            .ok_or(())?;
        let total = decimal(total).ok_or(())?;
        let (a, b) = span.split_once('-').ok_or(())?;
        let start = decimal(a).ok_or(())?;
        let end = decimal(b).ok_or(())?;
        let (want_start, want_end) = self.bounds(total).ok_or(())?;
        if start != want_start || end < start || end > want_end {
            return Err(());
        }
        Ok((start, end, total))
    }
}

fn unsatisfied(total: Option<u64>) -> Response<MediaBody> {
    let mut response = respond_body(
        416,
        "application/octet-stream",
        MediaBody::Static(b""),
        "no-store",
    );
    response
        .headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(value) = total.and_then(|n| HeaderValue::from_str(&format!("bytes */{n}")).ok()) {
        response.headers_mut().insert(header::CONTENT_RANGE, value);
    }
    response
}

fn content_type(response: &reqwest::Response, hint: &'static str) -> Checked<&'static str> {
    let Some(value) = response.headers().get(header::CONTENT_TYPE) else {
        return Ok(hint);
    };
    let mime = value
        .to_str()
        .map_err(|_| ())?
        .split(';')
        .next()
        .ok_or(())?
        .trim();
    match mime.to_ascii_lowercase().as_str() {
        "application/octet-stream" | "binary/octet-stream" | "application/mp4" => Ok(hint),
        "video/mp4" | "video/x-m4v" => Ok("video/mp4"),
        "video/quicktime" => Ok("video/quicktime"),
        "video/webm" => Ok("video/webm"),
        "video/x-matroska" | "video/matroska" => Ok("video/x-matroska"),
        "video/mp2t" => Ok("video/mp2t"),
        "video/mpeg" => Ok("video/mpeg"),
        "video/x-msvideo" | "video/avi" | "video/ogg" | "video/x-flv" | "video/x-ms-wmv" => {
            Ok(hint)
        }
        _ => Err(()),
    }
}

fn check_start(bytes: &[u8]) -> Checked<()> {
    let bytes = bytes
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(bytes)
        .trim_ascii_start();
    if media_range::is_nested_playlist(None, bytes)
        || matches!(bytes.first(), Some(b'<' | b'{' | b'['))
    {
        return Err(());
    }
    Ok(())
}

async fn fetch(
    server: &Server,
    target: &Target,
    window: Window,
    ranged: bool,
) -> Checked<Response<MediaBody>> {
    let hint = target.mime.ok_or(())?;
    let range = window.header();
    let response = server
        .request(Method::GET, target.url.clone())?
        .header(header::RANGE, range.as_str())
        .send()
        .await
        .map_err(|_| ())?;
    if (matches!(window, Window::Bytes(0, _)) || !response.status().is_success())
        && crate::playback_log::enabled()
    {
        crate::playback_log::record(
            "library.stream",
            serde_json::json!({"status": response.status().as_u16(), "ranged": ranged}),
        );
    }
    let content_range = response
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok());
    match response.status() {
        StatusCode::RANGE_NOT_SATISFIABLE => {
            let total = content_range
                .and_then(|s| s.strip_prefix("bytes */"))
                .and_then(decimal);
            Ok(unsatisfied(total))
        }
        StatusCode::OK if !response.headers().contains_key(header::CONTENT_RANGE) => {
            // 上游忽略 Range 时只接受有界小文件，再在内存中切片。
            let mime = content_type(&response, hint)?;
            let bytes = read(response, FULL_LIMIT, true).await?;
            check_start(&bytes)?;
            let local_range = ranged.then_some(range.as_str());
            Ok(media_range::serve_cached_body(
                mime,
                Arc::new(bytes),
                local_range,
                "no-store",
            ))
        }
        StatusCode::PARTIAL_CONTENT => {
            let (start, end, total) = window.validate(content_range.ok_or(())?)?;
            let mime = content_type(&response, hint)?;
            let length = (end - start + 1) as usize;
            let bytes = read(response, length, true).await?;
            if bytes.len() != length {
                return Err(());
            }
            if start == 0 {
                check_start(&bytes)?;
            }
            let partial = ranged || total != length as u64;
            let mut local = respond_body(
                if partial { 206 } else { 200 },
                mime,
                MediaBody::Owned(bytes),
                "no-store",
            );
            local
                .headers_mut()
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if partial {
                let value = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}"))
                    .map_err(|_| ())?;
                local.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            Ok(local)
        }
        _ => Err(()),
    }
}

/// 只从连接内的文件表取目标；调用方不能提供 URL、鉴权头或上游方法。
pub async fn serve(id: &str, range: Option<&str>) -> Response<MediaBody> {
    if id.len() != 32 {
        return respond_error(404, failed());
    }
    let Some(window) = Window::parse(range) else {
        return unsatisfied(None);
    };
    let grant = sessions().values().find_map(|conn| {
        let target = conn.targets.get(id).filter(|t| t.mime.is_some())?;
        Some((conn.server.clone(), target.clone(), conn.cancel.subscribe()))
    });
    let Some((server, target, mut cancel)) = grant else {
        return respond_error(404, failed());
    };
    let request = async {
        let _slot = STREAM_SLOTS.acquire().await.map_err(|_| ())?;
        fetch(&server, &target, window, range.is_some()).await
    };
    tokio::select! {
        biased;
        _ = cancel.changed() => respond_error(404, failed()),
        result = request => {
            if cancel.has_changed().is_err() {
                return respond_error(404, failed());
            }
            result.unwrap_or_else(|_| {
                crate::playback_log::record("library.stream_failed", serde_json::json!({"status":502}));
                respond_error(502, failed())
            })
        }
    }
}
