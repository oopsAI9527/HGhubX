//! Generic media byte download with retry and DNS fallback (no site-specific API envelope).

use super::redact::heal_client;
use crate::media_fetch::ERR_RESPONSE_TOO_LARGE;
use super::{MEDIA_DNS_ROUTES, NEXT_REQUEST};
#[cfg(test)]
use crate::network_policy;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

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
            let crate::media_fetch::FetchAttempt { result, status, headers_ms } = crate::media_fetch::fetch_body(
                &url,
                &resource,
                attempt,
                attempt_timeout,
                deadline,
                using_public_dns,
                is_image,
                identity_encoding,
                resume,
                started,
            )
            .await;
            let result = result.map(|body| (body.final_url, body.content_type, body.bytes));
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
