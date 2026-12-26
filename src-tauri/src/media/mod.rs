//! 媒体层：封面解密 + HLS 代理。
//!
//! 当活动视频源通过 `manifest.media.imageDecrypt` 声明封面解密参数时在此解密，m3u8 内部分片/key 又可能被 WebView 的 CORS 拦住，
//! 所以图片与视频统一走本地自定义协议（Windows/Android 为 `http://hg.localhost`，
//! macOS 为 `hg://localhost`，见 [`LOCAL_ORIGIN`]）。

mod hls;
mod image;
mod response;
mod segment;

use crate::media_range::{respond_body, respond_error, serve_cached_body, serve_segment, MediaBody, MediaProxyDiagnostic};
use tauri::http::Response;

#[cfg(test)]
pub(crate) use response::fixture_response;
use hls::{dec, load_playlist};
pub(crate) use hls::rewrite_playlist;
use image::load_image;
pub(crate) use segment::{get_cached_segment, is_cached_segment, load_segment, load_segment_raw, load_segment_raw_with_unwrap};
use response::PROXIED_IMAGE_CACHE_CONTROL;
pub(crate) use response::{apply_byte_range, respond, segment_response, PROXIED_MEDIA_CACHE_CONTROL};
pub(super) fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

/// 本平台自定义协议的完整基址。
///
/// Tauri 的自定义协议地址随平台不同：Windows / Android 是 `http://<scheme>.localhost`，
/// macOS / iOS / Linux 是 `<scheme>://localhost`。m3u8 里的分片与 key 地址按它改写。
/// 前端 `src/shared/api/api.ts` 的 `LOCAL` 必须与此一致，否则封面与视频全部加载失败。
#[cfg(any(target_os = "windows", target_os = "android"))]
pub const LOCAL_ORIGIN: &str = "http://hg.localhost";
/// Linux 走 loopback HTTP：WebKitGTK 的播放器是 GStreamer，它拿不到自定义 scheme。
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
pub const LOCAL_ORIGIN: &str = crate::linux_http::ORIGIN;
#[cfg(not(any(target_os = "windows", target_os = "android", all(target_os = "linux", not(target_env = "ohos")))))]
pub const LOCAL_ORIGIN: &str = "hg://localhost";

/// 清空封面 / 播放列表 / Key / 分片与直链范围内存缓存
pub fn clear_caches() { clear_stream_caches(); image::clear_cache(); }
pub fn clear_stream_caches() {
    crate::media_flv::close_all(); crate::media_prefetch::clear();
    crate::media_referer::clear();
    crate::media_cenc::clear_cache();
    hls::clear_cache();
    segment::clear_cache();
    crate::media_range::clear_range_cache();
}

pub fn cache_stats() -> (usize, usize, usize, u64, u64) {
    let (ic, ib, il) = image::stats();
    let (sc, sb, sl) = segment::stats();
    let (rc, rb, rl) = crate::media_range::range_cache_stats();
    let (pc, pb, pl) = hls::stats();
    (ic, sc + rc, pc, (ib + sb + rb + pb) as u64, (il + sl + rl + pl) as u64)
}

pub fn apply_cache_limits(l: &crate::cache::CacheBucketLimits) {
    image::set_limits(l.img_items, l.img_bytes);
    segment::set_limits(l);
    hls::set_limits(l.pl_items, l.pl_bytes);
    crate::media_range::set_range_cache_limits(l.seg_bytes);
}

pub(crate) fn proxy_err_status(err: &str) -> u16 {
    if err.contains("NET_TIMEOUT")
        || err.contains("超时")
        || crate::media_prefetch::contains_ascii_icase(err, b"timeout")
        || crate::media_prefetch::contains_ascii_icase(err, b"timed out")
    {
        return 504;
    }
    match err.strip_prefix("HTTP ").and_then(|s| s.split_whitespace().next()) { Some("403") => 403, Some("404") => 404, Some("410") => 410, Some("451") => 451, _ => 502 }
}

/// 统一入口：`<LOCAL_ORIGIN>/img?u=` / `hls?u=` / `seg?u=`
///
/// `origin` 是本平台自定义协议的完整基址，见 [`LOCAL_ORIGIN`]；用于改写 m3u8 里的
/// 分片与 key 地址。正常情况下调用方直接传 [`LOCAL_ORIGIN`]。
pub async fn handle(path: &str, query: &str, origin: &str, range: Option<&str>) -> Response<std::borrow::Cow<'static, [u8]>> {
    let (parts, body) = handle_body(path, query, origin, range).await.into_parts();
    Response::from_parts(parts, body.into_cow_async().await)
}

pub(crate) async fn handle_body(path: &str, query: &str, origin: &str, range: Option<&str>) -> Response<MediaBody> {
    let (mut raw_u, mut preheat, mut skip_init, mut stop_prefetch) = (None, false, false, false);
    for kv in query.split('&') {
        if raw_u.is_none() {
            if let Some(u) = kv.strip_prefix("u=") {
                raw_u = Some(u);
                continue;
            }
        }
        match kv {
            "preheat=1" => preheat = true,
            "skip_init=1" => skip_init = true,
            "stop_prefetch=1" => stop_prefetch = true,
            _ => {}
        }
    }
    let target = raw_u.map(dec).unwrap_or_default();
    if target.is_empty() {
        return respond_body(400, "text/plain", MediaBody::Static(b"missing u"), "no-store");
    }
    let started = crate::playback_log::enabled().then(std::time::Instant::now);
    let route = match path { "/img" => "image", "/hls" => "playlist", "/seg" => "segment_or_key", _ => "unknown" };
    if started.is_some() {
        crate::playback_log::record("proxy.begin", serde_json::json!({"route": route, "resource": crate::playback_log::resource_id(&target)}));
    }
    let response = match path {
        "/img" => if crate::media_referer::is_inline_media_url(&target) {
            respond_body(404, "text/plain", MediaBody::Static(b"not found"), "no-store")
        } else {
            match load_image(&target, crate::media_referer::extract_query_sid(query)).await {
                Ok((kind, bytes)) => serve_cached_body(&kind, bytes, range, PROXIED_IMAGE_CACHE_CONTROL),
                Err(e) => respond_error(proxy_err_status(&e), e),
            }
        },
        "/hls" => if stop_prefetch {
            crate::media_prefetch::pause_playlist(&target);
            respond_body(204, "text/plain", MediaBody::Static(b""), "no-store")
        } else {
            match load_playlist(&target, origin, preheat, skip_init).await {
                Ok(text) => respond_body(200, "application/vnd.apple.mpegurl", MediaBody::SharedStr(text), "no-store"),
                Err(e) => respond_error(proxy_err_status(&e), e),
            }
        },
        "/seg" => serve_segment(&target, range, origin, preheat).await,
        _ => respond_body(404, "text/plain", MediaBody::Static(b"not found"), "no-store"),
    };
    if let Some(started) = started.filter(|_| crate::playback_log::enabled()) {
        let diagnostic = response.extensions().get::<MediaProxyDiagnostic>().copied().unwrap_or_default();
        crate::playback_log::record(
            "proxy.end",
            serde_json::json!({
                "route": route, "resource": crate::playback_log::resource_id(&target), "status": response.status().as_u16(), "bytes": response.body().len(),
                "content_type": response.headers().get("Content-Type").and_then(|v| v.to_str().ok()),
                "content_range": response.headers().get("Content-Range").and_then(|v| v.to_str().ok()),
                "elapsed_ms": started.elapsed().as_millis() as u64, "transport": "buffered", "cache": diagnostic.cache, "media_error_code": diagnostic.error_code,
            }),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::hls::enc;
    use super::*;
    use crate::net::fetch_bytes;

    /// 联网测试：默认跳过，需要 HGHUBX_TEST_HLS_URL 传入真实 m3u8 地址。
    #[tokio::test]
    #[ignore = "联网测试：需要 HGHUBX_TEST_HLS_URL，手动用 --ignored 运行"]
    async fn live_play_chain() {
        let url = crate::env::var("TEST_HLS_URL").expect("需要设置 HGHUBX_TEST_HLS_URL");
        println!("play url: {}", &url[..url.len().min(90)]);
        let (_, _, bytes) = fetch_bytes(&url).await.expect("fetch playlist");
        let text = String::from_utf8_lossy(&bytes);
        println!(
            "raw playlist len={} head={}",
            text.len(),
            &text[..text.len().min(160)]
        );
        let q = format!("u={}", enc(&url));
        let resp = handle("/hls", &q, LOCAL_ORIGIN, None).await;
        let body = String::from_utf8_lossy(resp.body()).to_string();
        println!("proxied status={} len={}", resp.status(), body.len());
        assert!(body.contains("#EXTM3U"));
        // 取一个分片验证
        let seg_line = body
            .lines()
            .find(|l| !l.starts_with('#') && l.contains("/seg?u="))
            .expect("seg line")
            .to_string();
        println!("seg line: {}", &seg_line[..seg_line.len().min(120)]);
        let seg_q = seg_line.split("?u=").nth(1).unwrap();
        let seg = handle("/seg", &format!("u={seg_q}"), LOCAL_ORIGIN, None).await;
        println!("segment status={} len={}", seg.status(), seg.body().len());
        assert_eq!(seg.status(), 200);
        assert!(seg.body().len() > 1000);
    }
}
