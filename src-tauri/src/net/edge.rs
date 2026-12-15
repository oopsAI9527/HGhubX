//! Generic media byte download with retry and DNS fallback (no site-specific API envelope).

use super::redact::{err_text, heal_client};
use super::{MEDIA_DNS_ROUTES, NEXT_REQUEST};
#[cfg(test)]
use crate::network_policy;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const MAX_FETCH_BYTES: usize = 64 * 1024 * 1024;
const ERR_RESPONSE_TOO_LARGE: &str = "media response exceeds size limit";
const MAX_RESUME_REQUESTS: usize = 64;

#[derive(Clone, Copy)]
struct ContentRange {
    start: u64,
    end: u64,
    total: u64,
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

pub(super) fn retryable_error(error: &str) -> bool {
    if error == "401" || error == ERR_RESPONSE_TOO_LARGE {
        return false;
    }
    if let Some(status) = error
        .strip_prefix("HTTP ")
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.parse::<u16>().ok())
    {
        return matches!(status, 408 | 425 | 429 | 500..=599);
    }
    !matches!(
        crate::playback_log::error_kind(error),
        "https_downgrade_denied"
            | "private_address_denied"
            | "target_policy_denied"
            | "redirect_error"
    )
}

#[cfg(test)]
pub(super) async fn with_retry<F, Fut, T>(retry: bool, f: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    with_retry_for_host(if retry { 3 } else { 1 }, "", f).await
}

async fn with_retry_for_host<F, Fut, T>(attempts: usize, host: &str, mut f: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let mut last = String::from("network error");
    for attempt in 0..attempts {
        match f().await {
            Ok(v) => return Ok(v),
            Err(e) => {
                last = e;
                if !retryable_error(&last) {
                    return Err(last);
                }
                if super::redact::is_proxy_error(&last) {
                    heal_client(&last);
                } else {
                    crate::net_pool::heal_host_for_error(&last, host);
                }
                if attempt + 1 < attempts {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }
    Err(last)
}

#[cfg(test)]
pub(crate) fn edge_redirect_target(
    current: &url::Url,
    status: u16,
    location: &str,
    guest_get: bool,
) -> Result<url::Url, String> {
    if !guest_get || !matches!(status, 301..=303) {
        return Err("NET_REDIRECT_DENIED".into());
    }
    network_policy::redirect_target(current, location)
}

/// 拉原始字节（分片 / 嵌套子清单），非清单二进制分片请求 `Accept-Encoding: identity`。
pub async fn fetch_bytes(url: &str) -> Result<(Option<String>, Vec<u8>), String> {
    let resume = !crate::media_range::looks_like_playlist_url(url);
    fetch_bytes_inner(url, false, resume, resume)
        .await
        .map(|(_, ctype, bytes)| (ctype, bytes))
}

/// 拉封面图片字节（按激活源声明的受限 `media.imageHeaders` 附加防盗链头，请求 `identity` 避免无效解压）。
pub async fn fetch_image_bytes(url: &str) -> Result<(Option<String>, Vec<u8>), String> {
    fetch_bytes_inner(url, true, true, false)
        .await
        .map(|(_, ctype, bytes)| (ctype, bytes))
}

pub async fn fetch_bytes_with_url(url: &str) -> Result<(String, Option<String>, Vec<u8>), String> {
    fetch_bytes_inner(url, false, false, false).await
}

async fn fetch_bytes_inner(
    url: &str,
    is_image: bool,
    identity_encoding: bool,
    resume: bool,
) -> Result<(String, Option<String>, Vec<u8>), String> {
    let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    let resource = if crate::playback_log::enabled() { crate::playback_log::resource_id(url) } else { String::new() };
    let mut attempt = 0;
    let url = url.to_string();
    let target = url::Url::parse(&url).ok();
    let host = target
        .as_ref()
        .and_then(|target| target.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(
        MEDIA_DNS_ROUTES
            .lock()
            .ok()
            .is_some_and(|routes| routes.prefers_public(&host, Instant::now())),
    );
    let (max_attempts, wall_secs, attempt_secs) = if is_image { (2, 10, 6) } else { (3, 22, 11) };
    // Keep total fetch+retry wall-clock strictly below Android wry's 30s custom-protocol channel timeout.
    let deadline = Instant::now() + Duration::from_secs(wall_secs);
    with_retry_for_host(max_attempts, &host, || {
        attempt += 1;
        let attempt: u32 = attempt;
        let resource = resource.clone();
        let url = url.clone();
        let host = &host;
        let target = &target;
        let public_dns = &public_dns;
        async move {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining < Duration::from_secs(2) {
                return Err("NET_TIMEOUT".to_string());
            }
            let attempt_timeout = remaining.min(Duration::from_secs(attempt_secs));
            let using_public_dns = public_dns.load(Ordering::Relaxed);
            let started = Instant::now();
            let res_id = || if resource.is_empty() { crate::playback_log::resource_id(&url) } else { resource.clone() };
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.begin", json!({"request": request, "resource": res_id(), "attempt": attempt}));
            }
            let mut status = None;
            let mut headers_ms = None;
            let result = async {
                let mut bytes = Vec::new();
                let mut expected_total = None;
                let mut expected_etag = None;
                let mut final_url = None;
                let mut ctype = None;
                let mut range = None;

                for resume_round in 0..=if resume { MAX_RESUME_REQUESTS } else { 0 } {
                    let mut resp = crate::media_referer::get_with_fallback_for_range(
                        &url,
                        &resource,
                        attempt.saturating_add(resume_round as u32),
                        attempt_timeout,
                        deadline,
                        using_public_dns,
                        is_image,
                        identity_encoding,
                        range.as_deref(),
                        expected_etag.as_deref(),
                    )
                    .await?;
                    status = Some(resp.status().as_u16());
                    headers_ms = headers_ms.or(Some(started.elapsed().as_millis() as u64));
                    if !resp.status().is_success() {
                        return Err(format!("HTTP {}", resp.status()));
                    }

                    let response_url = resp.url().to_string();
                    if final_url.as_ref().is_some_and(|url| url != &response_url) {
                        return Err("NET_MEDIA_RESUME_TARGET_CHANGED".into());
                    }
                    final_url.get_or_insert(response_url);
                    ctype = ctype.or_else(|| {
                        resp.headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .map(|s| s.to_string())
                    });
                    if resp.content_length().is_some_and(|n| n > MAX_FETCH_BYTES as u64) {
                        return Err(ERR_RESPONSE_TOO_LARGE.into());
                    }

                    let response_range = resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_content_range);
                    let response_etag = resp
                        .headers()
                        .get(reqwest::header::ETAG)
                        .and_then(strong_etag);
                    if range.is_some() {
                        let Some(parsed) = response_range else {
                            return Err("NET_MEDIA_RESUME_RANGE_INVALID".into());
                        };
                        if parsed.start != bytes.len() as u64
                            || expected_total != Some(parsed.total)
                            || expected_etag != response_etag
                            || resp.status().as_u16() != 206
                        {
                            return Err("NET_MEDIA_RESUME_VALIDATION_FAILED".into());
                        }
                    } else {
                        let total = response_range
                            .filter(|parsed| parsed.start == 0)
                            .map(|parsed| parsed.total)
                            .or_else(|| resp.content_length());
                        if total.is_some_and(|total| total > MAX_FETCH_BYTES as u64) {
                            return Err(ERR_RESPONSE_TOO_LARGE.into());
                        }
                        expected_total = total;
                        expected_etag = response_etag;
                        if response_range.is_some_and(|parsed| parsed.start != 0) {
                            return Err("NET_MEDIA_RESUME_RANGE_INVALID".into());
                        }
                    }

                    let body_budget = deadline.saturating_duration_since(Instant::now());
                    if body_budget.is_zero() {
                        return Err("NET_TIMEOUT".to_string());
                    }
                    let read_result = tokio::time::timeout(body_budget, async {
                        while let Some(chunk) = resp.chunk().await.map_err(|e| err_text(&e))? {
                            if bytes.len().saturating_add(chunk.len()) > MAX_FETCH_BYTES {
                                return Err(ERR_RESPONSE_TOO_LARGE.into());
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
                        return Ok((final_url.unwrap_or(url.clone()), ctype, bytes));
                    }
                    if !resume
                        || expected_total.is_none()
                        || expected_etag.is_none()
                        || bytes.is_empty()
                        || resume_round == MAX_RESUME_REQUESTS
                    {
                        return Err(read_result.err().unwrap_or_else(|| "NET_MEDIA_TRUNCATED".into()));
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
            if using_public_dns {
                if let Ok(mut routes) = MEDIA_DNS_ROUTES.lock() {
                    if result.is_ok() {
                        routes.remember(host, Instant::now());
                    } else {
                        routes.forget(host);
                    }
                }
            }
            if let Err(error) = &result {
                if target.as_ref().is_some_and(|target| {
                    !super::client::proxy_active(target) && crate::media_dns::eligible(target, error)
                }) {
                    public_dns.store(!using_public_dns, Ordering::Relaxed);
                    if crate::playback_log::enabled() {
                        crate::playback_log::record("network.dns_fallback", json!({"resource": res_id(), "attempt": attempt, "public_dns": !using_public_dns, "error_kind": crate::playback_log::error_kind(error)}));
                    }
                }
            }
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.end", json!({"request": request, "resource": res_id(), "attempt": attempt, "public_dns": using_public_dns, "status": status, "headers_ms": headers_ms, "elapsed_ms": started.elapsed().as_millis() as u64, "bytes": result.as_ref().ok().map(|(_, _, bytes)| bytes.len()), "error_kind": result.as_ref().err().map(|e: &String| crate::playback_log::error_kind(e))}));
            }
            result
        }
    })
    .await
}
