//! Live HTTP-FLV streaming bridge over Tauri IPC [`Channel`].
//!
//! Tauri's custom URI scheme (`hg://`) buffers the entire response body before
//! returning it to the WebView, which cannot carry an unbounded live FLV stream.
//! Streaming raw FLV chunks over Tauri's `ipc://` channel avoids relaxing CSP
//! (`connect-src`) while reusing the same strict URL/DNS/redirect/proxy/header
//! security policy as [`crate::media_fetch`] and [`crate::media_referer`].

use crate::media_referer::{
    can_retry_without_referer, forget_no_referer, is_inline_media_url,
    propagate_redirect_headers, remember_no_referer, resolve_media_headers, ResolvedMediaHeaders,
};
use crate::net::{
    base as net_base, client_for_dns, err_text, heal_client, is_proxy_error, mark_public_dns,
    prefers_public_dns,
};
use crate::network_policy;
use once_cell::sync::Lazy;
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::task::AbortHandle;
use url::Url;

const MAX_ACTIVE_STREAMS: usize = 8;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
// Override the pooled reqwest::Client's 20s default total timeout (net_pool.rs)
// so live streams stay open continuously while per-chunk stalls still trip CHUNK_IDLE_TIMEOUT.
const LIVE_BODY_TIMEOUT: Duration = Duration::from_secs(24 * 3600);
const MAX_REDIRECTS: usize = 5;
const COALESCE_FLUSH_BYTES: usize = 48 * 1024;
const COALESCE_MAX_WAIT: Duration = Duration::from_millis(80);
const MAX_FRAME_BYTES: usize = 256 * 1024;

const FRAME_DATA: u8 = 1;
const FRAME_EOF: u8 = 2;
const FRAME_ERROR: u8 = 3;

struct ActiveStream {
    abort: AbortHandle,
    started_at: Instant,
}

static NEXT_STREAM_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_STREAMS: Lazy<Mutex<HashMap<u64, ActiveStream>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn lock_streams() -> std::sync::MutexGuard<'static, HashMap<u64, ActiveStream>> {
    ACTIVE_STREAMS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

struct StreamGuard {
    id: u64,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        let mut map = lock_streams();
        map.remove(&self.id);
    }
}

/// Abort all active live FLV streams (invoked on source/line/proxy switch or cache clear).
pub(crate) fn close_all() {
    let handles: Vec<AbortHandle> = {
        let mut map = lock_streams();
        map.drain().map(|(_, entry)| entry.abort).collect()
    };
    for handle in handles {
        handle.abort();
    }
}

fn encode_error_frame(code: &str, status: Option<u16>) -> Vec<u8> {
    let payload = json!({
        "code": code,
        "status": status,
    })
    .to_string();
    let mut frame = Vec::with_capacity(1 + payload.len());
    frame.push(FRAME_ERROR);
    frame.extend_from_slice(payload.as_bytes());
    frame
}

fn send_error(channel: &Channel<InvokeResponseBody>, code: &str, status: Option<u16>) {
    let _ = channel.send(InvokeResponseBody::Raw(encode_error_frame(code, status)));
}

fn send_eof(channel: &Channel<InvokeResponseBody>) {
    let _ = channel.send(InvokeResponseBody::Raw(vec![FRAME_EOF]));
}

fn flush_data(channel: &Channel<InvokeResponseBody>, buf: &mut Vec<u8>) -> bool {
    if buf.len() <= 1 {
        return true;
    }
    let chunk = std::mem::replace(buf, Vec::with_capacity(COALESCE_FLUSH_BYTES + 1));
    buf.push(FRAME_DATA);
    channel.send(InvokeResponseBody::Raw(chunk)).is_ok()
}

/// Send an upstream GET for an unbounded live stream: bounds connect + response
/// headers with `CONNECT_TIMEOUT` and overrides the pooled client's 20s default
/// total timeout with `LIVE_BODY_TIMEOUT` so streaming chunks are governed by
/// `CHUNK_IDLE_TIMEOUT` instead of terminating after 20 seconds.
async fn send_live_get(
    raw: &str,
    headers: &ResolvedMediaHeaders,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    tokio::time::timeout(CONNECT_TIMEOUT, async {
        let mut next = network_policy::parse_target(raw)?;
        let mut headers = std::borrow::Cow::Borrowed(headers);
        for hop in 0..=MAX_REDIRECTS {
            let (target, http) = client_for_dns(next.as_str(), public_dns).await?;
            let mut request = http.get(target.clone()).timeout(LIVE_BODY_TIMEOUT);
            request = headers.apply(request, &target);
            let response = request.send().await.map_err(|e| err_text(&e))?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == MAX_REDIRECTS {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or("NET_REDIRECT_MISSING_LOCATION")?;
            next = network_policy::redirect_target(&target, location)?;
            ResolvedMediaHeaders::redirect(&mut headers, &target, &next);
        }
        Err("NET_REDIRECT_LIMIT".into())
    })
    .await
    .map_err(|_| "NET_TIMEOUT".to_string())?
}

async fn open_live_with_fallbacks(url: &str) -> Result<reqwest::Response, (String, Option<u16>)> {
    let base_origin = net_base();
    let initial_target = Url::parse(url).ok();
    let host = initial_target
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut resolved = resolve_media_headers(&base_origin, url, initial_target.as_ref());
    resolved.identity_encoding = true;

    let mut use_public_dns = !host.is_empty() && prefers_public_dns(&host);
    let mut last_err = String::new();

    for attempt in 0..2u8 {
        match send_live_get(url, &resolved, use_public_dns).await {
            Ok(mut resp) => {
                if !resolved.custom_referer
                    && can_retry_without_referer(
                        &base_origin,
                        Some(resp.url()),
                        resolved.referer.is_some(),
                        resp.status().as_u16(),
                    )
                {
                    let without_ref = resolved.without_referer();
                    if let Ok(retry_resp) = send_live_get(url, &without_ref, use_public_dns).await {
                        if retry_resp.status().is_success() {
                            remember_no_referer(&base_origin, initial_target.as_ref());
                            remember_no_referer(&base_origin, Some(retry_resp.url()));
                        }
                        resp = retry_resp;
                    }
                } else if !resolved.custom_referer
                    && resolved.referer.is_none()
                    && resp.status().as_u16() == 403
                {
                    forget_no_referer(&base_origin, initial_target.as_ref());
                    forget_no_referer(&base_origin, Some(resp.url()));
                }

                propagate_redirect_headers(url, initial_target.as_ref(), resp.url());
                let status = resp.status().as_u16();
                if resp.status().is_success() {
                    if use_public_dns && !host.is_empty() {
                        mark_public_dns(&host, true);
                    }
                    return Ok(resp);
                }
                return Err((format!("HTTP {status}"), Some(status)));
            }
            Err(err) => {
                if use_public_dns && !host.is_empty() {
                    mark_public_dns(&host, false);
                } else if attempt == 0
                    && initial_target
                        .as_ref()
                        .is_some_and(|t| crate::media_dns::eligible(t, &err))
                {
                    use_public_dns = true;
                    last_err = err;
                    continue;
                }
                if is_proxy_error(&err) {
                    heal_client(&err);
                } else if !host.is_empty() {
                    crate::net_pool::heal_host_for_error(&err, &host);
                }
                last_err = err;
                break;
            }
        }
    }

    Err((last_err, None))
}

async fn pump_flv_stream(stream_id: u64, url: String, channel: Channel<InvokeResponseBody>) {
    let _guard = StreamGuard { id: stream_id };
    let started = crate::playback_log::enabled().then(Instant::now);
    let resource = started.map(|_| crate::playback_log::resource_id(&url));
    if let Some(ref res_id) = resource {
        crate::playback_log::record("flv.open", json!({"resource": res_id}));
    }

    let mut resp = match open_live_with_fallbacks(&url).await {
        Ok(resp) => resp,
        Err((err, status)) => {
            let code = status
                .map(|s| format!("HTTP_{s}"))
                .unwrap_or_else(|| crate::media_range::media_error_code(&err).to_string());
            send_error(&channel, &code, status);
            if let (Some(started), Some(res_id)) = (started, resource) {
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "flv.end",
                        json!({
                            "resource": res_id,
                            "status": status,
                            "media_error_code": code,
                            "elapsed_ms": started.elapsed().as_millis() as u64,
                        }),
                    );
                }
            }
            return;
        }
    };

    let mut total_bytes: u64 = 0;
    let mut first_flushed = false;
    let mut last_flush = Instant::now();
    let mut pending = Vec::with_capacity(COALESCE_FLUSH_BYTES + 1);
    pending.push(FRAME_DATA);

    let end_code: Option<&str> = loop {
        match tokio::time::timeout(CHUNK_IDLE_TIMEOUT, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                if chunk.is_empty() {
                    continue;
                }
                total_bytes = total_bytes.saturating_add(chunk.len() as u64);
                crate::media_stats::record_rx(chunk.len() as u64);

                let mut offset = 0usize;
                while offset < chunk.len() {
                    let avail = MAX_FRAME_BYTES.saturating_sub(pending.len().saturating_sub(1));
                    if avail == 0 {
                        if !flush_data(&channel, &mut pending) {
                            break;
                        }
                        first_flushed = true;
                        last_flush = Instant::now();
                        continue;
                    }
                    let take = avail.min(chunk.len() - offset);
                    pending.extend_from_slice(&chunk[offset..offset + take]);
                    offset += take;
                    if !first_flushed
                        || pending.len() - 1 >= COALESCE_FLUSH_BYTES
                        || last_flush.elapsed() >= COALESCE_MAX_WAIT
                    {
                        if !flush_data(&channel, &mut pending) {
                            break;
                        }
                        first_flushed = true;
                        last_flush = Instant::now();
                    }
                }
                if offset < chunk.len() {
                    break None;
                }
            }
            Ok(Ok(None)) => {
                let _ = flush_data(&channel, &mut pending);
                send_eof(&channel);
                break None;
            }
            Ok(Err(err)) => {
                let _ = flush_data(&channel, &mut pending);
                let text = err_text(&err);
                let code = crate::media_range::media_error_code(&text);
                send_error(&channel, code, None);
                break Some(code);
            }
            Err(_) => {
                let _ = flush_data(&channel, &mut pending);
                send_error(&channel, "NET_TIMEOUT", None);
                break Some("NET_TIMEOUT");
            }
        }
    };

    if let (Some(started), Some(res_id)) = (started, resource) {
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "flv.end",
                json!({
                    "resource": res_id,
                    "bytes": total_bytes,
                    "media_error_code": end_code,
                    "elapsed_ms": started.elapsed().as_millis() as u64,
                }),
            );
        }
    }
}

/// Open a live HTTP-FLV stream and push raw binary frames over `on_chunk`.
#[tauri::command]
pub async fn media_flv_open(
    url: String,
    on_chunk: Channel<InvokeResponseBody>,
) -> Result<u64, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || is_inline_media_url(trimmed) {
        return Err("SEC_POLICY_INVALID_URL".into());
    }
    // Validate URL scheme/host eagerly so invalid targets fail synchronously before spawning.
    network_policy::parse_target(trimmed)?;

    let stream_id = NEXT_STREAM_ID.fetch_add(1, Ordering::Relaxed);
    let url_owned = trimmed.to_string();

    let evicted: Option<AbortHandle> = {
        let mut map = lock_streams();
        let evicted = if map.len() >= MAX_ACTIVE_STREAMS {
            map.iter()
                .min_by_key(|(_, entry)| entry.started_at)
                .map(|(id, _)| *id)
                .and_then(|oldest| map.remove(&oldest))
                .map(|entry| entry.abort)
        } else {
            None
        };
        let handle = tokio::spawn(pump_flv_stream(stream_id, url_owned, on_chunk));
        map.insert(
            stream_id,
            ActiveStream {
                abort: handle.abort_handle(),
                started_at: Instant::now(),
            },
        );
        evicted
    };
    if let Some(abort) = evicted {
        abort.abort();
    }
    Ok(stream_id)
}

/// Close and abort an active live HTTP-FLV stream immediately.
#[tauri::command]
pub fn media_flv_close(stream_id: u64) -> Result<(), String> {
    let entry = {
        let mut map = lock_streams();
        map.remove(&stream_id)
    };
    if let Some(active) = entry {
        active.abort.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_frame_encodes_tag_and_json() {
        let frame = encode_error_frame("HTTP_403", Some(403));
        assert_eq!(frame[0], FRAME_ERROR);
        let parsed: serde_json::Value = serde_json::from_slice(&frame[1..]).expect("valid json");
        assert_eq!(parsed["code"], "HTTP_403");
        assert_eq!(parsed["status"], 403);
    }

    #[test]
    fn close_unknown_stream_is_ok() {
        assert!(media_flv_close(u64::MAX).is_ok());
    }
}
