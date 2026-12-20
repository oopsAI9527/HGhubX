//! Untrusted media HTTP requests and resumable byte reads for ordinary media segments.

use crate::net::err_text;
use crate::network_policy;
use serde_json::json;
use std::time::{Duration, Instant};

pub(crate) const MAX_FETCH_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const ERR_RESPONSE_TOO_LARGE: &str = "media response exceeds size limit";
pub(crate) const ERR_RESPONSE_EXCEEDS_DECLARED_LENGTH: &str =
    "media response exceeds declared length";
const MAX_RESUME_REQUESTS: usize = 64;

pub(crate) fn is_response_size_error(error: &str) -> bool {
    error == ERR_RESPONSE_TOO_LARGE || error == ERR_RESPONSE_EXCEEDS_DECLARED_LENGTH
}

#[derive(Clone, Copy)]
struct ContentRange {
    start: u64,
    end: u64,
    total: u64,
}

impl ContentRange {
    fn span_len(self) -> Option<u64> {
        self.end.checked_sub(self.start)?.checked_add(1)
    }
}

pub(crate) struct FetchBody {
    pub(crate) final_url: String,
    pub(crate) content_type: Option<String>,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) struct FetchAttempt {
    pub(crate) result: Result<FetchBody, String>,
    pub(crate) status: Option<u16>,
    pub(crate) headers_ms: Option<u64>,
}

fn parse_content_range(value: &str) -> Option<ContentRange> {
    let value = value.trim();
    let value = value.strip_prefix("bytes ")?;
    let (span, total) = value.split_once('/')?;
    let (start, end) = span.split_once('-')?;
    let start = start.parse::<u64>().ok()?;
    let end = end.parse::<u64>().ok()?;
    let total = total.parse::<u64>().ok()?;
    if end < start || end >= total {
        return None;
    }
    Some(ContentRange { start, end, total })
}

fn strong_etag(value: &reqwest::header::HeaderValue) -> Option<String> {
    let value = value.to_str().ok()?.trim();
    if value.is_empty() || value.starts_with("W/") {
        return None;
    }
    Some(value.to_string())
}

fn uses_identity_encoding(resp: &reqwest::Response) -> bool {
    resp.headers()
        .get_all(reqwest::header::CONTENT_ENCODING)
        .iter()
        .all(|value| {
            value.to_str().ok().is_some_and(|raw| {
                raw.split(',').all(|token| {
                    let token = token.trim();
                    token.is_empty() || token.eq_ignore_ascii_case("identity")
                })
            })
        })
}

/// 不可信媒体 GET 的统一入口；自动重定向被关闭，每一跳重新检查 URL、DNS 并固定解析地址。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn get_with_dns_headers(
    raw: &str,
    timeout: Duration,
    accept: Option<&str>,
    headers: &crate::media_referer::ResolvedMediaHeaders,
    public_dns: bool,
    range: Option<&str>,
    if_range: Option<&str>,
) -> Result<reqwest::Response, String> {
    tokio::time::timeout(timeout, async {
        let policy_error = |phase: &str, error: String| {
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.target_failed", json!({"resource": crate::playback_log::resource_id(raw), "phase": phase, "error_kind": crate::playback_log::error_kind(&error)}));
            }
            error
        };
        let mut next = network_policy::parse_target(raw).map_err(|e| policy_error("parse", e))?;
        for hop in 0..=5 {
            let resolving = Instant::now();
            let (target, http) = crate::net::client_for_dns(next.as_str(), public_dns)
                .await
                .map_err(|e| policy_error("dns_or_client", e))?;
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.target_ready", json!({"resource": crate::playback_log::resource_id(raw), "target_resource": crate::playback_log::resource_id(target.as_str()), "dns_or_client_ms": resolving.elapsed().as_millis() as u64, "hop": hop}));
            }
            let mut request = http.get(target.clone()).timeout(timeout);
            if let Some(value) = accept {
                request = request.header("Accept", value);
            }
            if let Some(value) = range {
                request = request.header(reqwest::header::RANGE, value);
            }
            if let Some(value) = if_range {
                request = request.header(reqwest::header::IF_RANGE, value);
            }
            request = headers.apply(request, &target);
            let response = request.send().await.map_err(|e| err_text(&e))?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == 5 {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or("NET_REDIRECT_MISSING_LOCATION")?;
            next = network_policy::redirect_target(&target, location).map_err(|e| policy_error("redirect", e))?;
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.redirect", json!({"resource": crate::playback_log::resource_id(raw), "from": crate::playback_log::resource_id(target.as_str()), "to": crate::playback_log::resource_id(next.as_str()), "status": response.status().as_u16(), "hop": hop + 1}));
            }
        }
        Err("NET_REDIRECT_LIMIT".into())
    })
    .await
    .map_err(|_| "NET_TIMEOUT".to_string())?
}

/// Read an ordinary media response, resuming a partial response with Range/If-Range
/// only when the first response provides a trusted total length and a strong ETag.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fetch_body(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
    is_image: bool,
    identity_encoding: bool,
    resume: bool,
    started: Instant,
) -> FetchAttempt {
    let mut status = None;
    let mut headers_ms = None;
    let result = async {
        let mut bytes = Vec::new();
        let mut expected_total = None;
        let mut expected_etag = None;
        let mut final_url: Option<String> = None;
        let mut ctype = None;
        let mut range: Option<String> = None;

        let rounds = if resume { MAX_RESUME_REQUESTS + 1 } else { 1 };
        for resume_round in 0..rounds {
            let round_start_len = bytes.len();
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("NET_TIMEOUT".into());
            }
            let mut resp = crate::media_referer::get_with_fallback_for_range(
                url,
                resource,
                attempt,
                timeout.min(remaining),
                deadline,
                public_dns,
                is_image,
                identity_encoding,
                range.as_deref(),
                expected_etag.as_deref(),
            )
            .await?;
            status = Some(resp.status().as_u16());
            headers_ms.get_or_insert(started.elapsed().as_millis() as u64);
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status()));
            }

            let response_url = resp.url().to_string();
            if final_url
                .as_ref()
                .is_some_and(|known| known != &response_url)
            {
                return Err("NET_MEDIA_RESUME_TARGET_CHANGED".into());
            }
            if final_url.is_none() {
                final_url = Some(response_url);
            }
            ctype = ctype.or_else(|| {
                resp.headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string())
            });
            let content_length = resp.content_length();
            if content_length.is_some_and(|n| n > MAX_FETCH_BYTES as u64) {
                return Err(ERR_RESPONSE_TOO_LARGE.into());
            }
            let identity_encoding = uses_identity_encoding(&resp);
            if resume && !identity_encoding {
                return Err("NET_MEDIA_RESUME_VALIDATION_FAILED".into());
            }

            let response_range = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range);
            let range_length_matches = response_range
                .and_then(ContentRange::span_len)
                .is_some_and(|len| content_length == Some(len));
            let response_etag = resp
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(strong_etag);
            if range.is_some() {
                let Some(parsed) = response_range else {
                    return Err("NET_MEDIA_RESUME_RANGE_INVALID".into());
                };
                if resp.status().as_u16() != 206
                    || parsed.start != bytes.len() as u64
                    || expected_total != Some(parsed.total)
                    || expected_etag != response_etag
                    || !range_length_matches
                {
                    return Err("NET_MEDIA_RESUME_VALIDATION_FAILED".into());
                }
            } else {
                if resume && response_range.is_some() && !range_length_matches {
                    return Err("NET_MEDIA_RESUME_VALIDATION_FAILED".into());
                }
                let total = response_range
                    .filter(|parsed| parsed.start == 0)
                    .map(|parsed| parsed.total)
                    .or(content_length);
                if total.is_some_and(|total| total > MAX_FETCH_BYTES as u64) {
                    return Err(ERR_RESPONSE_TOO_LARGE.into());
                }
                expected_total = total;
                expected_etag = response_etag;
                if response_range.is_some_and(|parsed| parsed.start != 0) {
                    return Err("NET_MEDIA_RESUME_RANGE_INVALID".into());
                }
            }
            if resume_round == 0 {
                if let Some(total) = expected_total {
                    let cap = usize::try_from(total)
                        .unwrap_or(MAX_FETCH_BYTES)
                        .min(8 * 1024 * 1024);
                    bytes.reserve(cap);
                }
            }

            let body_budget = deadline.saturating_duration_since(Instant::now());
            if body_budget.is_zero() {
                return Err("NET_TIMEOUT".into());
            }
            let read_result = tokio::time::timeout(body_budget, async {
                while let Some(chunk) = resp.chunk().await.map_err(|e| err_text(&e))? {
                    let next_len = bytes.len().saturating_add(chunk.len());
                    if next_len > MAX_FETCH_BYTES {
                        return Err(ERR_RESPONSE_TOO_LARGE.into());
                    }
                    if expected_total.is_some_and(|total| next_len as u64 > total) {
                        return Err(ERR_RESPONSE_EXCEEDS_DECLARED_LENGTH.into());
                    }
                    crate::media_stats::record_rx(chunk.len() as u64);
                    bytes.extend_from_slice(&chunk);
                }
                Ok::<(), String>(())
            })
            .await
            .map_err(|_| "NET_TIMEOUT".to_string())?;

            let complete = expected_total.map_or(true, |total| bytes.len() as u64 == total);
            if read_result.is_ok() && complete {
                return Ok(FetchBody {
                    final_url: final_url.unwrap_or_else(|| url.to_string()),
                    content_type: ctype,
                    bytes,
                });
            }
            let read_error = read_result.err();
            let can_resume = resume
                && read_error.as_deref() != Some(ERR_RESPONSE_TOO_LARGE)
                && read_error.as_deref() != Some(ERR_RESPONSE_EXCEEDS_DECLARED_LENGTH)
                && expected_total.is_some()
                && expected_etag.is_some()
                && bytes.len() > round_start_len
                && resume_round + 1 < rounds
                && Instant::now() < deadline;
            if !can_resume {
                return Err(read_error.unwrap_or_else(|| "NET_MEDIA_TRUNCATED".into()));
            }
            let total = expected_total.unwrap();
            if bytes.len() as u64 >= total {
                return Err("NET_MEDIA_TRUNCATED".into());
            }
            range = Some(format!("bytes={}-{}", bytes.len(), total - 1));
        }
        Err("NET_MEDIA_TRUNCATED".into())
    }
    .await;
    FetchAttempt {
        result,
        status,
        headers_ms,
    }
}

/// Fetch and decode a cover image using either the active source policy or an explicit
/// installed source's `SourceMediaPolicy` (for cross-source merged favorites).
pub(crate) async fn fetch_and_decode_image(
    url: &str,
    source_id: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    let active_sid = crate::source::active_source_id();
    let target_sid = source_id.map(str::trim).filter(|s| !s.is_empty());
    let Some(sid) = target_sid.filter(|sid| *sid != active_sid.as_str()) else {
        let (_, bytes) = crate::net::fetch_image_bytes(url).await?;
        return crate::media_unwrap::decode_image_response(
            bytes,
            crate::source::active_image_decrypt(),
        )
        .await;
    };
    let sid_owned = sid.to_string();
    let policy = tokio::task::spawn_blocking(move || crate::source::source_media_policy(&sid_owned))
        .await
        .ok()
        .flatten();
    let (base_origin, image_headers, image_decrypt) = match policy {
        Some(p) => (
            p.default_origin.clone(),
            p.image_headers.clone(),
            p.image_decrypt.clone(),
        ),
        None => (String::new(), None, None),
    };
    let target_url = url::Url::parse(url).ok();
    let mut public_dns = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    let resource = if crate::playback_log::enabled() {
        crate::playback_log::resource_id(url)
    } else {
        String::new()
    };
    let mut last_err = String::from("network error");
    let mut bytes_out: Option<Vec<u8>> = None;
    for attempt in 1u32..=2 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining < Duration::from_secs(2) {
            last_err = "NET_TIMEOUT".to_string();
            break;
        }
        let attempt_timeout = remaining.min(Duration::from_secs(6));
        let fetched = async {
            let resp = crate::media_referer::get_image_with_fallback_for_source(
                url,
                &resource,
                attempt,
                attempt_timeout,
                deadline,
                public_dns,
                &base_origin,
                image_headers.clone(),
            )
            .await?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status().as_u16()));
            }
            if resp.content_length().is_some_and(|n| n > MAX_FETCH_BYTES as u64) {
                return Err(ERR_RESPONSE_TOO_LARGE.into());
            }
            let expected_total = resp.content_length();
            let mut bytes = Vec::new();
            let mut resp = resp;
            let body_budget = deadline.saturating_duration_since(Instant::now());
            if body_budget.is_zero() {
                return Err("NET_TIMEOUT".to_string());
            }
            tokio::time::timeout(body_budget, async {
                while let Some(chunk) = resp.chunk().await.map_err(|e| err_text(&e))? {
                    let next_len = bytes.len().saturating_add(chunk.len());
                    if next_len > MAX_FETCH_BYTES {
                        return Err(ERR_RESPONSE_TOO_LARGE.into());
                    }
                    if expected_total.is_some_and(|total| next_len as u64 > total) {
                        return Err(ERR_RESPONSE_EXCEEDS_DECLARED_LENGTH.into());
                    }
                    crate::media_stats::record_rx(chunk.len() as u64);
                    bytes.extend_from_slice(&chunk);
                }
                Ok::<(), String>(())
            })
            .await
            .map_err(|_| "NET_TIMEOUT".to_string())??;
            Ok::<Vec<u8>, String>(bytes)
        }
        .await;
        match fetched {
            Ok(bytes) => {
                bytes_out = Some(bytes);
                break;
            }
            Err(err) => {
                last_err = err;
                let fatal = is_response_size_error(&last_err)
                    || matches!(
                        crate::playback_log::error_kind(&last_err),
                        "https_downgrade_denied"
                            | "private_address_denied"
                            | "target_policy_denied"
                            | "redirect_error"
                    )
                    || matches!(last_err.as_str(), "HTTP 403" | "HTTP 404" | "HTTP 410" | "HTTP 451");
                if fatal {
                    break;
                }
                if attempt < 2 {
                    if target_url.as_ref().is_some_and(|t| {
                        !crate::net::proxy_active(t) && crate::media_dns::eligible(t, &last_err)
                    }) {
                        public_dns = true;
                    }
                    tokio::time::sleep(Duration::from_millis(350)).await;
                }
            }
        }
    }
    let bytes = bytes_out.ok_or(last_err)?;
    crate::media_unwrap::decode_image_response(bytes, image_decrypt).await
}
