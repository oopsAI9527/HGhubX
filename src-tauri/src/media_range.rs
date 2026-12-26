//! Direct-media byte-range passthrough for `/seg` requests.
//!
//! HLS segments and small assets stay in `KEY_CACHE` / `SEG_CACHE`. When an
//! uncached non-playlist resource is requested with a single HTTP `Range`
//! header (such as direct MP4 playback), this module forwards a bounded byte
//! window upstream using the same strict target checks, DNS pinning, manual
//! redirects and DoH fallback as `net::edge`, returning `206 Partial Content`
//! without buffering the entire media file into memory.

use crate::media::{
    apply_byte_range, get_cached_segment, load_segment, load_segment_raw_with_unwrap,
    proxy_err_status, rewrite_playlist, segment_response, PROXIED_MEDIA_CACHE_CONTROL,
};
use crate::net::{
    base, client_for_dns, err_text, heal_client, mark_public_dns, prefers_public_dns,
};
use crate::network_policy;
use once_cell::sync::Lazy;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tauri::http::{header, HeaderValue, Response, StatusCode};

/* ───────────── Unified rewritten-playlist cache & single-pass HLS rewrite ───────────── */

const PL_CACHE_MAX: usize = 60;
const PL_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;

struct PlaylistCacheState {
    cache: crate::cache::LruCache<Arc<String>>,
    max_items: Option<usize>,
    max_bytes: Option<usize>,
}

static PL_CACHE: Lazy<Mutex<PlaylistCacheState>> = Lazy::new(|| {
    Mutex::new(PlaylistCacheState {
        cache: crate::cache::LruCache::new(PL_CACHE_MAX, PL_CACHE_MAX_BYTES),
        max_items: Some(PL_CACHE_MAX),
        max_bytes: Some(PL_CACHE_MAX_BYTES),
    })
});
static PL_CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);
static PL_CACHE_NON_EXT_COUNT: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PlaylistCacheScope {
    pub(crate) req_scope: crate::net::RequestScope,
    pub(crate) generation: u64,
    pub(crate) hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
}

pub(crate) fn playlist_cache_scope_with(
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> PlaylistCacheScope {
    PlaylistCacheScope {
        req_scope: crate::net::request_scope(),
        generation: PL_CACHE_GENERATION.load(Ordering::Acquire),
        hls_unwrap,
    }
}

pub(crate) fn playlist_cache_scope() -> PlaylistCacheScope {
    playlist_cache_scope_with(crate::source::active_hls_unwrap())
}

pub(crate) fn playlist_cache_key(scope: PlaylistCacheScope, prefix: &str, url: &str) -> String {
    let unwrap_tag = crate::media_unwrap::scope_tag(scope.hls_unwrap);
    let key_id = crate::media_referer::scoped_inline_key_id(url);
    let dec_id = crate::media_referer::scoped_decrypt_plan_id(url);
    format!(
        "{}:{}:{}:{unwrap_tag}:{key_id}:{dec_id}:{prefix}|{url}",
        u8::from(scope.req_scope.strict),
        scope.req_scope.generation,
        scope.generation
    )
}

pub(crate) fn get_cached_playlist(key: &str) -> Option<Arc<String>> {
    PL_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cache
        .get(key)
}

pub(crate) fn is_cached_playlist(prefix: &str, url: &str) -> bool {
    let scope = playlist_cache_scope();
    let key = playlist_cache_key(scope, prefix, url);
    get_cached_playlist(&key).is_some()
}

pub(crate) fn store_cached_playlist(
    scope: PlaylistCacheScope,
    key: String,
    url: &str,
    arc: Arc<String>,
) {
    let mut state = PL_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if PL_CACHE_GENERATION.load(Ordering::Acquire) == scope.generation
        && crate::net::request_scope() == scope.req_scope
        && crate::source::active_hls_unwrap() == scope.hls_unwrap
    {
        let len = arc.len();
        state.cache.insert(key, arc, len);
        if !looks_like_playlist_url(url) {
            PL_CACHE_NON_EXT_COUNT.fetch_add(1, Ordering::Relaxed);
        }
    }
}

pub(crate) fn clear_playlist_cache() {
    PL_CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    PL_CACHE_NON_EXT_COUNT.store(0, Ordering::Relaxed);
    let old = {
        let mut state = PL_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let mut fresh = crate::cache::LruCache::new(PL_CACHE_MAX, PL_CACHE_MAX_BYTES);
        fresh.set_limits(state.max_items, state.max_bytes);
        std::mem::replace(&mut state.cache, fresh)
    };
    drop(old);
}

pub(crate) fn playlist_cache_stats() -> (usize, usize, usize) {
    PL_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cache
        .stats()
}

pub(crate) fn set_playlist_cache_limits(items: Option<usize>, bytes: Option<usize>) {
    let mut state = PL_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    state.max_items = items;
    state.max_bytes = bytes;
    state.cache.set_limits(items, bytes);
}

fn ends_with_ascii_icase(s: &str, suffix_upper: &[u8]) -> bool {
    let b = s.as_bytes();
    b.len() >= suffix_upper.len() && b[b.len() - suffix_upper.len()..].eq_ignore_ascii_case(suffix_upper)
}

fn absolutize_parsed(base: Option<&url::Url>, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if let Some(b) = base {
        if let Ok(j) = b.join(target) {
            return j.into();
        }
    }
    target.to_string()
}

fn is_http_url(s: &str) -> bool {
    s.starts_with("http://") || s.starts_with("https://")
}

/// 属性列表中的引号内可含逗号，不能直接 split(',')。
pub(crate) fn hls_attributes(line: &str) -> Option<(&str, Vec<&str>)> {
    let (tag, rest) = line.split_once(':')?;
    let mut attributes = Vec::new();
    let mut quoted = false;
    let mut start = 0;
    for (i, ch) in rest.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == ',' && !quoted {
            attributes.push(&rest[start..i]);
            start = i + 1;
        }
    }
    attributes.push(&rest[start..]);
    Some((tag, attributes))
}

/// 保守的 VOD HLS 插播广告过滤阈值（仅在开关开启且含 ENDLIST 的媒体清单生效）。
const AD_BLOCK_MIN_SECS: f64 = 5.0;
const AD_BLOCK_MAX_SECS: f64 = 30.0;
const AD_FOREIGN_MAX_SEGMENTS: usize = 10;
const AD_CLEAR_IN_AES_MIN_SECS: f64 = 8.0;
const AD_CONTENT_MIN_SECS: f64 = 120.0;
const AD_BLOCK_MAX_SHARE: f64 = 0.1;
const AD_REPEATED_MAX_SHARE: f64 = 0.25;
const AD_TOTAL_DROP_MAX_SHARE: f64 = 0.4;
const AD_SCAN_MAX_LINES: usize = 20_000;

/// 由前端设置驱动，默认关闭。仅当开关值实际变化时递增 `PL_CACHE` 代次，
/// 避免冷启动同步默认值 `false` 时无谓清空播放列表缓存。
static HLS_AD_FILTER_ENABLED: AtomicBool = AtomicBool::new(false);

pub(crate) fn hls_ad_filter_enabled() -> bool {
    HLS_AD_FILTER_ENABLED.load(Ordering::Acquire)
}

pub(crate) fn set_hls_ad_filter_enabled(enabled: bool) {
    if HLS_AD_FILTER_ENABLED.swap(enabled, Ordering::AcqRel) != enabled {
        clear_playlist_cache();
    }
}

fn starts_with_ascii_icase(s: &str, prefix_upper: &[u8]) -> bool {
    let b = s.as_bytes();
    b.len() >= prefix_upper.len()
        && b[..prefix_upper.len()].eq_ignore_ascii_case(prefix_upper)
}

fn is_segment_scoped_tag(line: &str) -> bool {
    starts_with_ascii_icase(line, b"#EXT-X-BYTERANGE:")
        || starts_with_ascii_icase(line, b"#EXT-X-PROGRAM-DATE-TIME:")
        || starts_with_ascii_icase(line, b"#EXT-X-BITRATE:")
        || starts_with_ascii_icase(line, b"#EXT-X-GAP")
        || starts_with_ascii_icase(line, b"#EXT-X-DATERANGE:")
        || starts_with_ascii_icase(line, b"#EXT-X-PART:")
        || starts_with_ascii_icase(line, b"#EXT-X-CUE-OUT")
        || starts_with_ascii_icase(line, b"#EXT-X-CUE-IN")
        || starts_with_ascii_icase(line, b"#EXT-OATCLS-SCTE35")
}

struct ParsedKeyTag {
    method_none: bool,
    is_seq_iv_method: bool,
    has_iv: bool,
    keyformat: String,
    raw_uri: Option<String>,
}

fn parse_ext_x_key(line: &str) -> Option<ParsedKeyTag> {
    let (tag, attributes) = hls_attributes(line)?;
    if !tag.eq_ignore_ascii_case("#EXT-X-KEY") {
        return None;
    }
    let mut method_none = false;
    let mut is_seq_iv_method = false;
    let mut has_iv = false;
    let mut keyformat = String::from("identity");
    let mut raw_uri: Option<String> = None;
    for attribute in attributes {
        if let Some((key, value)) = attribute.split_once('=') {
            let k = key.trim();
            let v = value.trim();
            if k.eq_ignore_ascii_case("METHOD") {
                let m = v.trim_matches('"');
                method_none = m.eq_ignore_ascii_case("NONE");
                is_seq_iv_method =
                    m.eq_ignore_ascii_case("AES-128") || m.eq_ignore_ascii_case("SAMPLE-AES");
            } else if k.eq_ignore_ascii_case("IV") {
                has_iv = !v.is_empty();
            } else if k.eq_ignore_ascii_case("KEYFORMAT") {
                let kf = v.trim_matches('"').trim();
                if !kf.is_empty() {
                    keyformat = kf.to_ascii_lowercase();
                }
            } else if k.eq_ignore_ascii_case("URI") {
                if let Some(u) = v.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                    raw_uri = Some(u.trim().to_string());
                }
            }
        }
    }
    Some(ParsedKeyTag {
        method_none,
        is_seq_iv_method,
        has_iv,
        keyformat,
        raw_uri,
    })
}

fn key_needs_media_seq_iv(
    line: &str,
    parsed_base: Option<&url::Url>,
    scoped_keys: &[crate::media_referer::ScopedInlineKey],
) -> bool {
    let Some(info) = parse_ext_x_key(line) else {
        return false;
    };
    if info.method_none
        || !info.is_seq_iv_method
        || info.has_iv
        || info.keyformat != "identity"
    {
        return false;
    }
    if !scoped_keys.is_empty() {
        if let Some(raw_uri) = info.raw_uri.as_deref() {
            let abs = absolutize_parsed(parsed_base, raw_uri);
            let matched = scoped_keys
                .iter()
                .find(|sk| {
                    sk.match_uri.as_deref() == Some(raw_uri)
                        || sk.match_uri.as_deref() == Some(abs.as_str())
                })
                .or_else(|| {
                    scoped_keys.iter().find(|sk| {
                        raw_uri == crate::media_referer::INLINE_KEY_PLACEHOLDER
                            || sk.match_uri.is_none()
                    })
                });
            if matched.and_then(|sk| sk.iv.as_deref()).is_some() {
                return false;
            }
        }
    }
    true
}

#[derive(Default)]
struct ParsedSegment<'a> {
    orig_seq: u64,
    tags: Vec<&'a str>,
    extinf: &'a str,
    duration: f64,
    uri: &'a str,
    abs_url: Option<url::Url>,
    discontinuity: bool,
    keys: Vec<(String, &'a str)>,
    map: Option<&'a str>,
}

impl<'a> ParsedSegment<'a> {
    fn is_encrypted(&self) -> bool {
        !self.keys.is_empty()
    }

    fn host(&self) -> String {
        self.abs_url
            .as_ref()
            .and_then(|u| u.host_str())
            .map(|h| h.to_ascii_lowercase())
            .unwrap_or_default()
    }

    fn dir(&self) -> &str {
        self.abs_url
            .as_ref()
            .map(|u| {
                let p = u.path();
                match p.rfind('/') {
                    Some(pos) => &p[..=pos],
                    None => "",
                }
            })
            .unwrap_or("")
    }

    fn canonical_uri(&self) -> &str {
        self.abs_url.as_ref().map(|u| u.as_str()).unwrap_or(self.uri)
    }
}

fn dominant_by_duration<K: Eq + std::hash::Hash>(
    segs: &[ParsedSegment<'_>],
    indices: &[usize],
    mut key_fn: impl FnMut(&ParsedSegment<'_>) -> K,
) -> Option<(K, f64)> {
    let mut weights: HashMap<K, f64> = HashMap::new();
    for &idx in indices {
        let s = &segs[idx];
        *weights.entry(key_fn(s)).or_insert(0.0) += s.duration.max(0.001);
    }
    weights
        .into_iter()
        .max_by(|a, b| a.1.total_cmp(&b.1))
}

/// Parse-Detect-Emit VOD HLS 插播广告过滤器。
/// - 仅在 `hls_ad_filter_enabled()` 开启时调用（关闭时外部完全跳过，零分配）。
/// - 仅对含 `#EXT-X-ENDLIST` 的非 master 媒体清单生效，保留所有非广告分片及其
///   `KEY`/`MAP`/`BYTERANGE`/时间线元数据。
/// - 融合多信号判别（异源 Host/目录短块、加密正片中的明文短块、同集重复 URI、
///   `/adjump/` 路径特征、长片中的孤立 `DISCONTINUITY` 广告短块）与 40% 总量熔断。
/// - 严格维护 RFC 8216 §5.2 隐式 IV：仅剔除前贴片时递增 `#EXT-X-MEDIA-SEQUENCE`，
///   剔除中插片时为后续位移的隐式 IV 加密分片补齐 `,IV=0x{:032x}`。
fn filter_hls_ad_segments(
    text: &str,
    parsed_base: Option<&url::Url>,
    scoped_keys: &[crate::media_referer::ScopedInlineKey],
) -> Option<String> {
    use crate::media_prefetch::contains_ascii_icase;
    use std::borrow::Cow;
    use std::fmt::Write as _;

    if !contains_ascii_icase(text, b"#EXTINF:")
        || !contains_ascii_icase(text, b"#EXT-X-ENDLIST")
        || contains_ascii_icase(text, b"#EXT-X-STREAM-INF:")
    {
        return None;
    }

    let mut header: Vec<&str> = Vec::new();
    let mut trailer: Vec<&str> = Vec::new();
    let mut segs: Vec<ParsedSegment<'_>> = Vec::new();
    let mut active_keys: Vec<(String, &str)> = Vec::new();
    let mut active_map: Option<&str> = None;
    let mut cur = ParsedSegment::default();
    let mut pending_disc = false;
    let mut seen_segment_part = false;
    let mut seen_endlist = false;
    let mut media_sequence: u64 = 0;
    let mut media_seq_header_idx: Option<usize> = None;
    let mut disc_sequence: u64 = 0;
    let mut disc_seq_header_idx: Option<usize> = None;
    let mut line_count: usize = 0;

    for raw in text.lines() {
        line_count += 1;
        if line_count > AD_SCAN_MAX_LINES {
            return None;
        }
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if seen_endlist {
            trailer.push(line);
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-ENDLIST") && line.len() == "#EXT-X-ENDLIST".len() {
            seen_endlist = true;
            trailer.push(line);
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-STREAM-INF:") {
            return None;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-KEY:") {
            if let Some(info) = parse_ext_x_key(line) {
                if info.method_none {
                    if info.keyformat == "identity" {
                        active_keys.clear();
                    } else {
                        active_keys.retain(|(kf, _)| kf != &info.keyformat);
                    }
                } else if let Some(slot) = active_keys.iter_mut().find(|(kf, _)| kf == &info.keyformat) {
                    slot.1 = line;
                } else {
                    active_keys.push((info.keyformat, line));
                }
            }
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-MAP:") {
            active_map = Some(line);
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-DISCONTINUITY-SEQUENCE:") {
            if let Some(n) = line.split_once(':').and_then(|(_, v)| v.trim().parse::<u64>().ok()) {
                disc_sequence = n;
            }
            if !seen_segment_part && segs.is_empty() {
                disc_seq_header_idx = Some(header.len());
                header.push(line);
            }
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-DISCONTINUITY")
            && line.len() == "#EXT-X-DISCONTINUITY".len()
        {
            pending_disc = true;
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXT-X-MEDIA-SEQUENCE:") {
            if let Some(n) = line.split_once(':').and_then(|(_, v)| v.trim().parse::<u64>().ok()) {
                media_sequence = n;
            }
            if !seen_segment_part && segs.is_empty() {
                media_seq_header_idx = Some(header.len());
                header.push(line);
            }
            continue;
        }
        if starts_with_ascii_icase(line, b"#EXTINF:") {
            seen_segment_part = true;
            cur.extinf = line;
            let dur = line[8..]
                .split(',')
                .next()
                .and_then(|v| v.trim().parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 86_400.0)
                .unwrap_or(0.0);
            cur.duration = dur;
            continue;
        }
        if line.starts_with('#') {
            if !seen_segment_part && segs.is_empty() && !is_segment_scoped_tag(line) {
                header.push(line);
            } else {
                seen_segment_part = true;
                cur.tags.push(line);
            }
            continue;
        }
        // 分片 URI 行
        seen_segment_part = true;
        cur.orig_seq = media_sequence.saturating_add(segs.len() as u64);
        cur.uri = line;
        cur.abs_url = if let Some(b) = parsed_base {
            b.join(line).ok().or_else(|| url::Url::parse(line).ok())
        } else {
            url::Url::parse(line).ok()
        };
        cur.discontinuity = pending_disc;
        cur.keys = active_keys.clone();
        cur.map = active_map;
        segs.push(std::mem::take(&mut cur));
        pending_disc = false;
    }

    if !seen_endlist || segs.len() < 3 {
        return None;
    }
    let total_dur: f64 = segs.iter().map(|s| s.duration).sum();
    if !total_dur.is_finite() || total_dur <= 0.0 {
        return None;
    }

    let all_idx: Vec<usize> = (0..segs.len()).collect();
    let main_host = dominant_by_duration(&segs, &all_idx, |s| s.host())
        .map(|(h, _)| h)
        .unwrap_or_default();
    let main_dir_info = dominant_by_duration(&segs, &all_idx, |s| s.dir().to_string());
    let dir_reliable = main_dir_info
        .as_ref()
        .is_some_and(|(_, dur)| *dur >= total_dur * 0.5);
    let main_dir = main_dir_info.map(|(d, _)| d).unwrap_or_default();
    let main_encrypted = dominant_by_duration(&segs, &all_idx, |s| s.is_encrypted())
        .map(|(enc, _)| enc)
        .unwrap_or(false);

    let mut drop = vec![false; segs.len()];

    // 信号 1：已知插播路径特征（如 `/video/adjump/`）。
    for (i, seg) in segs.iter().enumerate() {
        if contains_ascii_icase(seg.uri, b"adjump") {
            drop[i] = true;
        }
    }

    // 信号 2：同集内重复出现的分片 URI（同一广告贴片反复拼接在片头/中段）。
    let mut uri_positions: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, seg) in segs.iter().enumerate() {
        uri_positions.entry(seg.canonical_uri()).or_default().push(i);
    }
    let mut repeated_indices: Vec<usize> = Vec::new();
    for positions in uri_positions.values() {
        if positions.len() > 1 {
            repeated_indices.extend_from_slice(positions);
        }
    }
    if !repeated_indices.is_empty() {
        let repeated_dur: f64 = repeated_indices.iter().map(|&i| segs[i].duration).sum();
        if repeated_dur < total_dur * AD_REPEATED_MAX_SHARE {
            for i in repeated_indices {
                drop[i] = true;
            }
        }
    }

    // 按 `#EXT-X-DISCONTINUITY` 切分连续块，做跨块多信号识别。
    let mut blocks: Vec<Vec<usize>> = Vec::new();
    let mut cur_block: Vec<usize> = Vec::new();
    for i in 0..segs.len() {
        if segs[i].discontinuity && !cur_block.is_empty() {
            blocks.push(std::mem::take(&mut cur_block));
        }
        cur_block.push(i);
    }
    if !cur_block.is_empty() {
        blocks.push(cur_block);
    }

    if blocks.len() >= 2 {
        let longest_block_secs = blocks
            .iter()
            .map(|blk| blk.iter().map(|&i| segs[i].duration).sum::<f64>())
            .fold(0.0f64, f64::max);

        for blk in &blocks {
            let dur: f64 = blk.iter().map(|&i| segs[i].duration).sum();
            if !dur.is_finite() || dur <= 0.0 || dur > AD_BLOCK_MAX_SECS {
                continue;
            }
            // 信号 3：异源 Host 或异目录的 5–30s 短块（≤10 片）。
            let b_host = dominant_by_duration(&segs, blk, |s| s.host())
                .map(|(h, _)| h)
                .unwrap_or_default();
            let b_dir = dominant_by_duration(&segs, blk, |s| s.dir().to_string())
                .map(|(d, _)| d)
                .unwrap_or_default();
            let foreign = (!main_host.is_empty() && b_host != main_host)
                || (dir_reliable && !main_dir.is_empty() && b_dir != main_dir);
            if foreign && dur >= AD_BLOCK_MIN_SECS && blk.len() <= AD_FOREIGN_MAX_SEGMENTS {
                for &i in blk {
                    drop[i] = true;
                }
                continue;
            }
            // 信号 4：AES 加密正片中的 8–30s 明文短块。
            if main_encrypted
                && dur >= AD_CLEAR_IN_AES_MIN_SECS
                && blk.iter().all(|&i| !segs[i].is_encrypted())
            {
                for &i in blk {
                    drop[i] = true;
                }
                continue;
            }
            // 信号 5：长视频（最长块 ≥120s）中的孤立 5–30s 短块（≤最长块 10%），
            // 覆盖同域同目录、无加密差异且文件名不重复的赌博广告插播块，同时跳过如意类均匀短块切片。
            if longest_block_secs >= AD_CONTENT_MIN_SECS
                && dur >= AD_BLOCK_MIN_SECS
                && dur <= longest_block_secs * AD_BLOCK_MAX_SHARE
            {
                for &i in blk {
                    drop[i] = true;
                }
            }
        }
    }

    let removed_count = drop.iter().filter(|&&d| d).count();
    let removed_secs: f64 = segs
        .iter()
        .zip(drop.iter())
        .filter(|(_, &d)| d)
        .map(|(s, _)| s.duration)
        .sum();
    if removed_count == 0
        || removed_count >= segs.len()
        || !removed_secs.is_finite()
        || removed_secs > total_dur * AD_TOTAL_DROP_MAX_SHARE
    {
        return None;
    }

    let first_kept = drop.iter().position(|&d| !d)?;
    let is_prefix_only = drop[first_kept..].iter().all(|&d| !d);

    // 若被删分片之后出现依赖前片偏移的无 `@` 相对 `#EXT-X-BYTERANGE`，保守放弃过滤。
    let mut saw_dropped = false;
    for (i, seg) in segs.iter().enumerate() {
        if drop[i] {
            saw_dropped = true;
            continue;
        }
        if saw_dropped
            && seg.tags.iter().any(|t| {
                starts_with_ascii_icase(t, b"#EXT-X-BYTERANGE:") && !t.contains('@')
            })
        {
            return None;
        }
    }

    // 检查 `PlayInfo.decrypt` 注入的通配隐式 IV 密钥（原始清单保留分片无 KEY 标签时会在后续注入）。
    let any_kept_has_key = segs
        .iter()
        .zip(drop.iter())
        .any(|(s, &d)| !d && !s.keys.is_empty());
    let injects_implicit_scoped_key = !any_kept_has_key
        && scoped_keys
            .iter()
            .find(|sk| sk.match_uri.is_none())
            .is_some_and(|sk| sk.iv.is_none());
    if injects_implicit_scoped_key && !is_prefix_only {
        return None;
    }

    let any_kept_implicit_iv = injects_implicit_scoped_key
        || segs.iter().zip(drop.iter()).any(|(s, &d)| {
            !d && s
                .keys
                .iter()
                .any(|(_, k)| key_needs_media_seq_iv(k, parsed_base, scoped_keys))
        });
    let use_media_seq_bump = is_prefix_only && first_kept > 0 && any_kept_implicit_iv;
    let next_media_seq = if use_media_seq_bump {
        media_sequence.saturating_add(first_kept as u64)
    } else {
        media_sequence
    };
    let dropped_leading_discs: u64 = segs[..=first_kept]
        .iter()
        .filter(|s| s.discontinuity)
        .count() as u64;

    // Emit：按保留分片顺序重建完整合法清单。
    let mut out = String::with_capacity(text.len() + 256);
    for (idx, line) in header.iter().enumerate() {
        if use_media_seq_bump && media_seq_header_idx == Some(idx) {
            let _ = writeln!(out, "#EXT-X-MEDIA-SEQUENCE:{next_media_seq}");
        } else if dropped_leading_discs > 0 && disc_seq_header_idx == Some(idx) {
            let _ = writeln!(
                out,
                "#EXT-X-DISCONTINUITY-SEQUENCE:{}",
                disc_sequence.saturating_add(dropped_leading_discs)
            );
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    if use_media_seq_bump && media_seq_header_idx.is_none() {
        let _ = writeln!(out, "#EXT-X-MEDIA-SEQUENCE:{next_media_seq}");
    }

    let mut last_keys: Vec<(String, String)> = Vec::new();
    let mut last_map: Option<&str> = None;
    let mut emitted_count: u64 = 0;
    let mut pending_seam_disc = false;

    for (i, seg) in segs.iter().enumerate() {
        if drop[i] {
            if emitted_count > 0 {
                pending_seam_disc = true;
            }
            continue;
        }
        if emitted_count > 0 && (pending_seam_disc || seg.discontinuity) {
            out.push_str("#EXT-X-DISCONTINUITY\n");
        }
        pending_seam_disc = false;

        let new_seq = next_media_seq.saturating_add(emitted_count);
        let desired_keys: Vec<(String, Cow<'_, str>)> = seg
            .keys
            .iter()
            .map(|(kf, kline)| {
                if !use_media_seq_bump
                    && new_seq != seg.orig_seq
                    && key_needs_media_seq_iv(kline, parsed_base, scoped_keys)
                {
                    (
                        kf.clone(),
                        Cow::Owned(format!("{kline},IV=0x{:032x}", seg.orig_seq)),
                    )
                } else {
                    (kf.clone(), Cow::Borrowed(*kline))
                }
            })
            .collect();

        let keys_same = desired_keys.len() == last_keys.len()
            && desired_keys
                .iter()
                .zip(last_keys.iter())
                .all(|((kf_a, v_a), (kf_b, v_b))| kf_a == kf_b && v_a.as_ref() == v_b.as_str());
        if !keys_same {
            if desired_keys.is_empty() {
                if !last_keys.is_empty() {
                    out.push_str("#EXT-X-KEY:METHOD=NONE\n");
                }
            } else {
                let any_format_removed = last_keys
                    .iter()
                    .any(|(kf, _)| !desired_keys.iter().any(|(dkf, _)| dkf == kf));
                if any_format_removed {
                    out.push_str("#EXT-X-KEY:METHOD=NONE\n");
                }
                for (kf, line) in &desired_keys {
                    let unchanged = !any_format_removed
                        && last_keys
                            .iter()
                            .any(|(lkf, lv)| lkf == kf && lv.as_str() == line.as_ref());
                    if !unchanged {
                        out.push_str(line.as_ref());
                        out.push('\n');
                    }
                }
            }
            last_keys = desired_keys
                .into_iter()
                .map(|(kf, v)| (kf, v.into_owned()))
                .collect();
        }

        if let Some(m) = seg.map {
            if last_map != Some(m) {
                out.push_str(m);
                out.push('\n');
                last_map = Some(m);
            }
        }

        for tag in &seg.tags {
            out.push_str(tag);
            out.push('\n');
        }
        if !seg.extinf.is_empty() {
            out.push_str(seg.extinf);
            out.push('\n');
        } else {
            let _ = writeln!(out, "#EXTINF:{},", seg.duration);
        }
        out.push_str(seg.uri);
        out.push('\n');
        emitted_count += 1;
    }

    for line in trailer {
        out.push_str(line);
        out.push('\n');
    }
    Some(out)
}

/// Rewrite an HLS playlist to local `/seg?u=` URLs in a single pass; when
/// `index_prefetch` is true, simultaneously propagates stream headers and
/// indexes prefetch/byterange metadata without re-scanning or re-parsing URLs.
pub(crate) fn rewrite_playlist_core(
    request_url: &str,
    base_url: &str,
    text: &str,
    prefix: &str,
    index_prefetch: bool,
    preheat: bool,
) -> String {
    rewrite_playlist_core_inner(
        request_url,
        base_url,
        text,
        prefix,
        index_prefetch,
        preheat,
        true,
        None,
        None,
    )
}

pub(crate) fn rewrite_playlist_core_opts(
    request_url: &str,
    base_url: &str,
    text: &str,
    prefix: &str,
    index_prefetch: bool,
    preheat: bool,
    skip_init: bool,
) -> String {
    rewrite_playlist_core_inner(
        request_url,
        base_url,
        text,
        prefix,
        index_prefetch,
        preheat,
        true,
        None,
        Some(skip_init),
    )
}

#[allow(clippy::too_many_arguments)]
fn rewrite_playlist_core_inner(
    request_url: &str,
    base_url: &str,
    text: &str,
    prefix: &str,
    index_prefetch: bool,
    preheat: bool,
    allow_master_child_prefetch: bool,
    expected_active: Option<(u64, u64)>,
    explicit_skip_init: Option<bool>,
) -> String {
    use crate::media_prefetch::{contains_ascii_icase, ParsedPlaylist, MAX_SEGMENTS_PER_PLAYLIST};
    use std::fmt::Write as _;

    let parsed_base = url::Url::parse(base_url).ok();
    let session = crate::media_session::Playlist::new(request_url, parsed_base.as_ref());
    let mut propagator = if index_prefetch {
        crate::media_referer::HlsHeaderPropagator::for_playlist(request_url, parsed_base.as_ref())
            .or_else(|| {
                crate::media_referer::HlsHeaderPropagator::for_playlist(
                    base_url,
                    parsed_base.as_ref(),
                )
            })
    } else {
        None
    };
    let scoped_keys = {
        let primary = crate::media_referer::lookup_stream_inline_keys(request_url);
        if !primary.is_empty() || base_url == request_url {
            primary
        } else {
            crate::media_referer::lookup_stream_inline_keys(base_url)
        }
    };
    let has_decrypt_plan = crate::media_referer::scoped_decrypt_plan_id(request_url) != 0
        || (base_url != request_url && crate::media_referer::scoped_decrypt_plan_id(base_url) != 0);
    let trusted_inline_parent = crate::media_referer::is_inline_playlist_url(request_url);
    let mut is_master = false;
    let mut after_stream_inf = false;
    let mut master_children = Vec::new();
    let mut init_urls = Vec::new();
    let mut segments: Vec<Arc<str>> = Vec::new();
    let mut byterange_urls: Vec<Arc<str>> = Vec::new();
    let mut byterange_seen: HashSet<Arc<str>> = HashSet::new();
    let mut got_key = false;
    let mut got_map = false;
    let mut next_is_byterange = false;
    let trimmed_text = text.trim_start_matches('\u{feff}');
    // 默认关闭时仅做一次原子读、零分配跳过，对正常播放零影响。
    let filtered_storage = if hls_ad_filter_enabled() {
        filter_hls_ad_segments(trimmed_text, parsed_base.as_ref(), &scoped_keys)
    } else {
        None
    };
    let effective_text = filtered_storage.as_deref().unwrap_or(trimmed_text);
    // scoped_key 注入判定基于过滤后的有效文本，避免被删广告块的 KEY 误拦注入。
    let has_any_key_tag = !scoped_keys.is_empty()
        && effective_text
            .lines()
            .any(|line| line.trim_start().starts_with("#EXT-X-KEY:"));
    let mut injected_key = false;

    let mut out = String::with_capacity(effective_text.len().saturating_mul(3).max(512));
    for raw in effective_text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            out.push('\n');
            continue;
        }
        if line.starts_with('#') {
            // 禁用可派生 URL 的内容引导；DATERANGE 保留时间线/SCTE-35 元数据。
            if line.starts_with("#EXT-X-CONTENT-STEERING:") {
                continue;
            }
            if line.starts_with("#EXT-X-DATERANGE:") {
                if let Some((tag, attributes)) = hls_attributes(line) {
                    out.push_str(tag);
                    out.push(':');
                    let mut first = true;
                    for attribute in attributes {
                        let key = attribute.split('=').next().unwrap_or("").trim();
                        if !contains_ascii_icase(key, b"URI")
                            && !key.eq_ignore_ascii_case("X-ASSET-LIST")
                        {
                            if !first {
                                out.push(',');
                            }
                            first = false;
                            out.push_str(attribute);
                        }
                    }
                    out.push('\n');
                }
                continue;
            }
            if line.starts_with("#EXTINF:") && !is_master && !has_any_key_tag && !injected_key {
                if let Some(sk) = scoped_keys.iter().find(|k| k.match_uri.is_none()) {
                    out.push_str("#EXT-X-KEY:METHOD=AES-128,URI=\"");
                    out.push_str(prefix);
                    out.push_str("/seg?u=");
                    let _ = write!(out, "{}", utf8_percent_encode(&sk.uri, NON_ALPHANUMERIC));
                    out.push('"');
                    if let Some(ref iv) = sk.iv {
                        out.push_str(",IV=");
                        out.push_str(iv);
                    }
                    out.push('\n');
                    injected_key = true;
                }
            }
            if line.starts_with("#EXT-X-STREAM-INF:") || line.starts_with("#EXT-X-MEDIA:") {
                is_master = true;
            }
            if index_prefetch {
                if line.starts_with("#EXT-X-STREAM-INF:") {
                    after_stream_inf = true;
                } else if line.starts_with("#EXT-X-BYTERANGE:") {
                    next_is_byterange = true;
                }
            }
            if line.contains('"') && contains_ascii_icase(line, b"URI") {
                // KEY/MAP/MEDIA/SESSION-KEY/PART/PRELOAD-HINT 等 URI 都必须经过目标检查。
                if let Some((tag, attributes)) = hls_attributes(line) {
                    let is_non_none_key_line = line.starts_with("#EXT-X-KEY:")
                        && !attributes.iter().any(|attr| {
                            attr.split_once('=').is_some_and(|(k, v)| {
                                k.trim().eq_ignore_ascii_case("METHOD")
                                    && v.trim().eq_ignore_ascii_case("NONE")
                            })
                        });
                    let has_iv_attr = is_non_none_key_line
                        && attributes.iter().any(|attr| {
                            attr.split_once('=')
                                .is_some_and(|(k, _)| k.trim().eq_ignore_ascii_case("IV"))
                        });
                    let is_media_line = line.starts_with("#EXT-X-MEDIA:");
                    let is_media_tag = index_prefetch && is_media_line;
                    let is_key_tag = index_prefetch
                        && !is_master
                        && !got_key
                        && is_non_none_key_line;
                    let is_any_map_line = line.starts_with("#EXT-X-MAP:");
                    let is_map_tag = index_prefetch && !is_master && !got_map && is_any_map_line;
                    let map_has_byterange =
                        is_map_tag && contains_ascii_icase(line, b"BYTERANGE=");
                    let mut append_scoped_iv: Option<&str> = None;

                    out.push_str(tag);
                    out.push(':');
                    for (i, attribute) in attributes.into_iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        if let Some((key, value)) = attribute.split_once('=') {
                            let k = key.trim();
                            if ends_with_ascii_icase(k, b"URI") {
                                if let Some(uri) =
                                    value.trim().strip_prefix('"').and_then(|v| v.strip_suffix('"'))
                                {
                                    let raw_uri = uri.trim();
                                    let mut abs = absolutize_parsed(parsed_base.as_ref(), uri);
                                    let mut replaced_by_scoped_key = false;
                                    if is_non_none_key_line
                                        && k.eq_ignore_ascii_case("URI")
                                        && !scoped_keys.is_empty()
                                    {
                                        let matched = scoped_keys
                                            .iter()
                                            .find(|sk| {
                                                sk.match_uri.as_deref() == Some(raw_uri)
                                                    || sk.match_uri.as_deref() == Some(abs.as_str())
                                            })
                                            .or_else(|| {
                                                scoped_keys.iter().find(|sk| {
                                                    raw_uri
                                                        == crate::media_referer::INLINE_KEY_PLACEHOLDER
                                                        || sk.match_uri.is_none()
                                                })
                                            });
                                        if let Some(sk) = matched {
                                            abs = sk.uri.clone();
                                            replaced_by_scoped_key = true;
                                            if !has_iv_attr {
                                                append_scoped_iv = sk.iv.as_deref();
                                            }
                                        }
                                    }
                                    crate::media_session::Playlist::inherit(session.as_ref(), &mut abs);
                                    // Never let untrusted playlists reference arbitrary `hg-inline://` tokens;
                                    // only a trusted registered inline master playlist may reference its
                                    // registered inline child playlists on `#EXT-X-MEDIA:...,URI="..."`.
                                    let allowed_inline_child = !replaced_by_scoped_key
                                        && trusted_inline_parent
                                        && is_media_line
                                        && k.eq_ignore_ascii_case("URI")
                                        && crate::media_referer::is_registered_inline_playlist(&abs);
                                    if !replaced_by_scoped_key
                                        && !allowed_inline_child
                                        && crate::media_referer::is_inline_media_url(&abs)
                                    {
                                        abs.clear();
                                    }
                                    if index_prefetch
                                        && !raw_uri.is_empty()
                                        && (is_http_url(&abs) || allowed_inline_child)
                                    {
                                        if is_http_url(&abs) {
                                            if let Some(prop) = propagator.as_mut() {
                                                prop.note_playlist_url(
                                                    raw_uri,
                                                    &abs,
                                                    parsed_base.is_some(),
                                                );
                                            }
                                        }
                                        if is_media_tag && k.eq_ignore_ascii_case("URI") {
                                            if !master_children.contains(&abs) {
                                                master_children.push(abs.clone());
                                            }
                                            if !scoped_keys.is_empty() {
                                                crate::media_referer::propagate_stream_inline_keys(
                                                    request_url,
                                                    &abs,
                                                );
                                                if base_url != request_url {
                                                    crate::media_referer::propagate_stream_inline_keys(
                                                        base_url,
                                                        &abs,
                                                    );
                                                }
                                            }
                                            if has_decrypt_plan {
                                                crate::media_referer::propagate_stream_decrypt_child(
                                                    request_url,
                                                    &abs,
                                                    crate::media_referer::DecryptUrlRole::ChildPlaylist,
                                                );
                                                if base_url != request_url {
                                                    crate::media_referer::propagate_stream_decrypt_child(
                                                        base_url,
                                                        &abs,
                                                        crate::media_referer::DecryptUrlRole::ChildPlaylist,
                                                    );
                                                }
                                            }
                                        } else if is_key_tag && !got_key && k.eq_ignore_ascii_case("URI") {
                                            if !init_urls.contains(&abs) {
                                                init_urls.push(abs.clone());
                                            }
                                            got_key = true;
                                        } else if is_any_map_line && k.eq_ignore_ascii_case("URI") {
                                            if has_decrypt_plan {
                                                crate::media_referer::propagate_stream_decrypt_child(
                                                    request_url,
                                                    &abs,
                                                    crate::media_referer::DecryptUrlRole::Segment,
                                                );
                                                if base_url != request_url {
                                                    crate::media_referer::propagate_stream_decrypt_child(
                                                        base_url,
                                                        &abs,
                                                        crate::media_referer::DecryptUrlRole::Segment,
                                                    );
                                                }
                                            }
                                            if is_map_tag && !got_map {
                                                if map_has_byterange {
                                                    if !byterange_seen.contains(abs.as_str()) {
                                                        let arc: Arc<str> = Arc::from(abs.as_str());
                                                        byterange_seen.insert(Arc::clone(&arc));
                                                        byterange_urls.push(arc);
                                                    }
                                                } else if !init_urls.contains(&abs) {
                                                    init_urls.push(abs.clone());
                                                }
                                                got_map = true;
                                            }
                                        }
                                    }
                                    out.push_str(k);
                                    out.push_str("=\"");
                                    out.push_str(prefix);
                                    out.push_str("/seg?u=");
                                    let _ = write!(out, "{}", utf8_percent_encode(&abs, NON_ALPHANUMERIC));
                                    out.push('"');
                                    continue;
                                }
                            }
                        }
                        out.push_str(attribute);
                    }
                    if let Some(iv) = append_scoped_iv {
                        out.push_str(",IV=");
                        out.push_str(iv);
                    }
                } else {
                    out.push_str(line);
                }
            } else {
                out.push_str(line);
            }
        } else {
            let mut absolute = absolutize_parsed(parsed_base.as_ref(), line);
            crate::media_session::Playlist::inherit(session.as_ref(), &mut absolute);
            let allowed_inline_child = trusted_inline_parent
                && (is_master || after_stream_inf)
                && crate::media_referer::is_registered_inline_playlist(&absolute);
            if !allowed_inline_child && crate::media_referer::is_inline_media_url(&absolute) {
                absolute.clear();
            }
            if index_prefetch && (is_http_url(&absolute) || allowed_inline_child) {
                if is_http_url(&absolute) {
                    if let Some(prop) = propagator.as_mut() {
                        prop.note_playlist_url(line, &absolute, parsed_base.is_some());
                    }
                }
                if is_master || after_stream_inf {
                    after_stream_inf = false;
                    if !master_children.contains(&absolute) {
                        master_children.push(absolute.clone());
                    }
                    if !scoped_keys.is_empty() {
                        crate::media_referer::propagate_stream_inline_keys(request_url, &absolute);
                        if base_url != request_url {
                            crate::media_referer::propagate_stream_inline_keys(base_url, &absolute);
                        }
                    }
                    if has_decrypt_plan {
                        crate::media_referer::propagate_stream_decrypt_child(
                            request_url,
                            &absolute,
                            crate::media_referer::DecryptUrlRole::ChildPlaylist,
                        );
                        if base_url != request_url {
                            crate::media_referer::propagate_stream_decrypt_child(
                                base_url,
                                &absolute,
                                crate::media_referer::DecryptUrlRole::ChildPlaylist,
                            );
                        }
                    }
                } else {
                    if has_decrypt_plan {
                        crate::media_referer::propagate_stream_decrypt_child(
                            request_url,
                            &absolute,
                            crate::media_referer::DecryptUrlRole::Segment,
                        );
                        if base_url != request_url {
                            crate::media_referer::propagate_stream_decrypt_child(
                                base_url,
                                &absolute,
                                crate::media_referer::DecryptUrlRole::Segment,
                            );
                        }
                    }
                    if next_is_byterange {
                        next_is_byterange = false;
                        if !byterange_seen.contains(absolute.as_str()) {
                            let arc: Arc<str> = Arc::from(absolute.as_str());
                            byterange_seen.insert(Arc::clone(&arc));
                            byterange_urls.push(arc);
                        }
                    } else if segments.len() < MAX_SEGMENTS_PER_PLAYLIST {
                        segments.push(Arc::from(absolute.as_str()));
                    }
                }
            } else if next_is_byterange {
                next_is_byterange = false;
            }
            out.push_str(prefix);
            out.push_str("/seg?u=");
            let _ = write!(out, "{}", utf8_percent_encode(&absolute, NON_ALPHANUMERIC));
        }
        out.push('\n');
    }

    if index_prefetch {
        crate::media_prefetch::on_parsed_playlist_with_context(
            request_url,
            base_url,
            allow_master_child_prefetch.then_some(prefix),
            ParsedPlaylist {
                is_master,
                master_children,
                init_urls,
                segments,
                byterange_urls,
            },
            preheat,
            expected_active,
            explicit_skip_init,
        );
    }

    out
}

/// Zero-copy response body wrapper so loopback HTTP servers (`linux_http`,
/// `ios_media_http`) can stream directly from cached `Arc<Vec<u8>>` / `Arc<String>`
/// without cloning 1–4 MiB buffers, while custom URI protocols slice only the
/// requested byte range when converting to `Vec<u8>`.
pub(crate) enum MediaBody {
    Owned(Vec<u8>),
    Static(&'static [u8]),
    Shared {
        data: Arc<Vec<u8>>,
        start: usize,
        end: usize,
    },
    SharedStr(Arc<String>),
}

impl MediaBody {
    pub(crate) fn shared(data: Arc<Vec<u8>>) -> Self {
        let end = data.len();
        Self::Shared { data, start: 0, end }
    }

    pub(crate) fn shared_slice(data: Arc<Vec<u8>>, start: usize, end: usize) -> Self {
        let end = end.min(data.len());
        let start = start.min(end);
        Self::Shared { data, start, end }
    }

    pub(crate) fn as_slice(&self) -> &[u8] {
        match self {
            Self::Owned(v) => v.as_slice(),
            Self::Static(s) => s,
            Self::Shared { data, start, end } => &data[*start..*end],
            Self::SharedStr(s) => s.as_bytes(),
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.as_slice().len()
    }

    pub(crate) fn into_vec(self) -> Vec<u8> {
        match self {
            Self::Owned(v) => v,
            Self::Static(s) => {
                if s.is_empty() {
                    Vec::new()
                } else {
                    s.to_vec()
                }
            }
            Self::Shared { data, start, end } => {
                if start == 0 && end == data.len() {
                    Arc::try_unwrap(data).unwrap_or_else(|arc| arc.as_ref().clone())
                } else {
                    match Arc::try_unwrap(data) {
                        Ok(mut v) if (end - start).saturating_mul(2) >= v.capacity() => {
                            v.truncate(end);
                            if start > 0 {
                                v.drain(..start);
                            }
                            v
                        }
                        Ok(v) => v[start..end].to_vec(),
                        Err(arc) => arc[start..end].to_vec(),
                    }
                }
            }
            Self::SharedStr(s) => Arc::try_unwrap(s)
                .map(String::into_bytes)
                .unwrap_or_else(|arc| arc.as_bytes().to_vec()),
        }
    }

    /// Convert to `Cow<'static, [u8]>` without copying `MediaBody::Static` slices.
    pub(crate) fn into_cow(self) -> std::borrow::Cow<'static, [u8]> {
        match self {
            Self::Static(s) => std::borrow::Cow::Borrowed(s),
            other => std::borrow::Cow::Owned(other.into_vec()),
        }
    }

    /// Async `Cow` conversion for `hg://` custom-protocol responses: borrows
    /// `Static` zero-copy, moves owned/unique buffers inline, and offloads
    /// `>256 KiB` shared-cache clones onto Tokio's blocking pool so multi-MiB
    /// copies do not stall async network workers.
    pub(crate) async fn into_cow_async(self) -> std::borrow::Cow<'static, [u8]> {
        const OFFLOAD_COPY_THRESHOLD: usize = 256 * 1024;
        match self {
            Self::Static(s) => std::borrow::Cow::Borrowed(s),
            Self::Owned(v) => std::borrow::Cow::Owned(v),
            Self::Shared { data, start, end }
                if end.saturating_sub(start) > OFFLOAD_COPY_THRESHOLD
                    && (Arc::strong_count(&data) > 1 || !(start == 0 && end == data.len())) =>
            {
                let body = Self::Shared { data, start, end };
                tokio::task::spawn_blocking(move || body.into_cow())
                    .await
                    .unwrap_or(std::borrow::Cow::Borrowed(&[]))
            }
            Self::SharedStr(s)
                if s.len() > OFFLOAD_COPY_THRESHOLD && Arc::strong_count(&s) > 1 =>
            {
                let body = Self::SharedStr(s);
                tokio::task::spawn_blocking(move || body.into_cow())
                    .await
                    .unwrap_or(std::borrow::Cow::Borrowed(&[]))
            }
            other => other.into_cow(),
        }
    }
}

pub(crate) fn respond_body(
    status: u16,
    ctype: &str,
    body: MediaBody,
    cache: &str,
) -> Response<MediaBody> {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header(header::CONTENT_TYPE, ctype)
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(
                "Content-Length, Content-Type, Accept-Ranges, Content-Range, X-HG-Error-Code",
            ),
        )
        .header(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"))
        .header(header::CACHE_CONTROL, cache);
    if status != 204 {
        builder = builder.header(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(MediaBody::Static(b"")))
}

/// 将媒体代理上游错误映射为脱敏结构化错误码，通过 `X-HG-Error-Code` 透传给前端播放器。
pub(crate) fn media_error_code(err: &str) -> &'static str {
    if err.contains("SEC_POLICY_HTTPS_DOWNGRADE") {
        return "SEC_POLICY_HTTPS_DOWNGRADE";
    }
    if err.contains("SEC_POLICY_HTTPS_ONLY") {
        return "SEC_POLICY_HTTPS_ONLY";
    }
    if err.contains("SEC_POLICY_PRIVATE_ADDR") || err.contains("SEC_POLICY_LOCAL_HOST") {
        return "SEC_POLICY_PRIVATE_ADDR";
    }
    if err.contains("SEC_POLICY_ALLOWLIST") {
        return "SEC_POLICY_ALLOWLIST";
    }
    if err.contains("SEC_POLICY_") {
        return "SEC_POLICY";
    }
    if let Some(code) = err
        .strip_prefix("HTTP ")
        .and_then(|s| s.split_whitespace().next())
    {
        match code {
            "401" => return "HTTP_401",
            "403" => return "HTTP_403",
            "404" => return "HTTP_404",
            "410" => return "HTTP_410",
            "429" => return "HTTP_429",
            "451" => return "HTTP_451",
            "500" => return "HTTP_500",
            "502" => return "HTTP_502",
            "503" => return "HTTP_503",
            "504" => return "HTTP_504",
            _ => {}
        }
    }
    if err.contains("MP4 CENC")
        || err.contains("MP4 encryption")
        || err.contains("MP4 senc")
        || err.contains("MP4 saio")
        || err.contains("MP4 saiz")
        || err.contains("MP4 moov")
        || err.contains("CENC MP4")
        || err.contains("stream decrypt")
    {
        return "MEDIA_DECRYPT";
    }
    if err.contains("PNG playlist")
        || err.contains("PNG segment unwrap")
        || err.contains("segment unwrap")
        || err.contains("unwrap worker")
    {
        return "MEDIA_UNWRAP_FAILED";
    }
    if err.contains("not an HLS playlist")
        && (crate::media_prefetch::contains_ascii_icase(err, b"text/html")
            || crate::media_prefetch::contains_ascii_icase(err, b"3c21444f")
            || crate::media_prefetch::contains_ascii_icase(err, b"3c68746d")
            || crate::media_prefetch::contains_ascii_icase(err, b"3c48544d"))
    {
        return "MEDIA_PLAYLIST_HTML";
    }
    if err.contains("not an HLS playlist")
        || err.contains("not valid UTF-8")
        || err.contains("invalid playlist encoding")
    {
        return "MEDIA_PLAYLIST_INVALID";
    }
    if err.contains("NET_REDIRECT_CROSS_ORIGIN") {
        return "NET_REDIRECT_CROSS_ORIGIN";
    }
    if err.contains("NET_REDIRECT_") {
        return "NET_REDIRECT";
    }
    if crate::net::is_proxy_error(err) {
        return "NET_PROXY";
    }
    if err.contains("NET_TIMEOUT")
        || err.contains("超时")
        || crate::media_prefetch::contains_ascii_icase(err, b"timeout")
        || crate::media_prefetch::contains_ascii_icase(err, b"timed out")
    {
        return "NET_TIMEOUT";
    }
    if err.contains("NET_DNS")
        || crate::media_prefetch::contains_ascii_icase(err, b"dns error")
        || crate::media_prefetch::contains_ascii_icase(err, b"failed to lookup")
        || crate::media_prefetch::contains_ascii_icase(err, b"name or service not known")
        || crate::media_prefetch::contains_ascii_icase(err, b"no such host")
    {
        return "NET_DNS";
    }
    if crate::media_prefetch::contains_ascii_icase(err, b"tls")
        || crate::media_prefetch::contains_ascii_icase(err, b"ssl")
        || crate::media_prefetch::contains_ascii_icase(err, b"handshake")
        || crate::media_prefetch::contains_ascii_icase(err, b"certificate")
        || crate::media_prefetch::contains_ascii_icase(err, b"webpki")
        || crate::media_prefetch::contains_ascii_icase(err, b"invalidcontenttype")
    {
        return "NET_TLS";
    }
    "MEDIA_NET"
}

/// Response-local diagnostic metadata: never reflected as a request or upstream header.
#[derive(Clone, Copy, Default)]
pub(crate) struct MediaProxyDiagnostic {
    pub(crate) error_code: Option<&'static str>,
    pub(crate) cache: Option<&'static str>,
}

fn with_media_cache_hit(mut response: Response<MediaBody>, cache: &'static str) -> Response<MediaBody> {
    if crate::playback_log::enabled() {
        if let Some(diagnostic) = response.extensions_mut().get_mut::<MediaProxyDiagnostic>() {
            diagnostic.cache = Some(cache);
        } else {
            response.extensions_mut().insert(MediaProxyDiagnostic {
                cache: Some(cache),
                ..MediaProxyDiagnostic::default()
            });
        }
    }
    response
}

pub(crate) fn respond_error(status: u16, err: String) -> Response<MediaBody> {
    let code = media_error_code(&err);
    let mut response = respond_body(
        status,
        "text/plain",
        MediaBody::Owned(err.into_bytes()),
        "no-store",
    );
    response.headers_mut().insert(
        header::HeaderName::from_static("x-hg-error-code"),
        HeaderValue::from_static(code),
    );
    if crate::playback_log::enabled() {
        response.extensions_mut().insert(MediaProxyDiagnostic {
            error_code: Some(code),
            cache: None,
        });
    }
    response
}

fn content_range_header(start: u64, end: u64, total: Option<u64>) -> Option<HeaderValue> {
    use std::io::Write as _;
    let mut buf = [0u8; 72];
    let mut cur = std::io::Cursor::new(&mut buf[..]);
    match total {
        Some(t) => write!(cur, "bytes {start}-{end}/{t}").ok()?,
        None => write!(cur, "bytes {start}-{end}/*").ok()?,
    }
    let n = cur.position() as usize;
    HeaderValue::from_bytes(&buf[..n]).ok()
}

fn unsatisfiable_range_header(total: u64) -> Option<HeaderValue> {
    use std::io::Write as _;
    let mut buf = [0u8; 40];
    let mut cur = std::io::Cursor::new(&mut buf[..]);
    write!(cur, "bytes */{total}").ok()?;
    let n = cur.position() as usize;
    HeaderValue::from_bytes(&buf[..n]).ok()
}

enum CachedRange {
    Full,
    Partial(usize, usize),
    Unsatisfiable,
}

fn parse_cached_byte_range(range: Option<&str>, len: usize) -> CachedRange {
    let Some((first, last)) = range
        .and_then(|v| v.trim().strip_prefix("bytes="))
        .and_then(|v| v.split_once('-'))
    else {
        return CachedRange::Full;
    };
    let number = |s: &str| -> Option<usize> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            None
        } else {
            s.parse().ok()
        }
    };
    let bounds = if first.is_empty() {
        let Some(suffix) = number(last) else {
            return CachedRange::Full;
        };
        (suffix > 0 && len > 0).then(|| (len.saturating_sub(suffix), len - 1))
    } else {
        let Some(start) = number(first) else {
            return CachedRange::Full;
        };
        let end = if last.is_empty() {
            len.saturating_sub(1)
        } else {
            let Some(end) = number(last) else {
                return CachedRange::Full;
            };
            if end < start {
                return CachedRange::Full;
            }
            end
        };
        (start < len).then(|| (start, end.min(len - 1)))
    };
    match bounds {
        Some((start, end)) => CachedRange::Partial(start, end),
        None => CachedRange::Unsatisfiable,
    }
}

/// Serve a cached `Arc<Vec<u8>>` with zero-copy Range slicing.
pub(crate) fn serve_cached_body(
    ctype: &str,
    bytes: Arc<Vec<u8>>,
    range: Option<&str>,
    cache: &str,
) -> Response<MediaBody> {
    let len = bytes.len();
    match parse_cached_byte_range(range, len) {
        CachedRange::Full => {
            let mut resp = respond_body(200, ctype, MediaBody::shared(bytes), cache);
            resp.headers_mut()
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            resp
        }
        CachedRange::Partial(start, end) => {
            let mut resp = respond_body(
                206,
                ctype,
                MediaBody::shared_slice(bytes, start, end + 1),
                cache,
            );
            resp.headers_mut()
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if let Some(value) = content_range_header(start as u64, end as u64, Some(len as u64)) {
                resp.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            resp
        }
        CachedRange::Unsatisfiable => {
            let mut resp = respond_body(416, ctype, MediaBody::Static(b""), "no-store");
            resp.headers_mut()
                .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            if let Some(value) = unsatisfiable_range_header(len as u64) {
                resp.headers_mut().insert(header::CONTENT_RANGE, value);
            }
            resp
        }
    }
}

/// Initial open-ended `bytes=0-` window (512 KiB): holds fast-start MP4 `moov`
/// plus opening frames while cutting wasted bytes and TTFF 4× on EOF-`moov` MP4s.
const INITIAL_OPEN_RANGE_CHUNK_BYTES: usize = 512 * 1024;
/// Maximum byte window requested per upstream `Range` call (2 MiB).
const MAX_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Maximum sample-aligned window for `cbc1`/`cbcs` Range or streaming decryption
/// (lets a 2 MiB window expand across boundary IDR frames without buffering whole files).
const MAX_CBC_ALIGNED_WINDOW_BYTES: usize = MAX_RANGE_CHUNK_BYTES + 4 * 1024 * 1024;
/// Extra safety margin above `MAX_RANGE_CHUNK_BYTES` when reading a 206 body.
const MAX_RANGE_RESPONSE_BYTES: usize = MAX_RANGE_CHUNK_BYTES + 64 * 1024;
/// Ceiling when an upstream ignores `Range` and replies with a full `200 OK`.
const MAX_FULL_FALLBACK_BYTES: usize = 64 * 1024 * 1024;
/// Minimum cached slice length required to serve an open-ended `bytes=start-`
/// request from a cached head chunk without reaching EOF (avoids returning tiny
/// `0-1` probe chunks to a subsequent `bytes=0-` playback request).
const MIN_OPEN_ENDED_SLICE_HIT_BYTES: usize = 64 * 1024;
/// Default bounded LRU budget for direct-media head/tail/small range chunks.
const RANGE_CACHE_DEFAULT_ITEMS: usize = 32;
const RANGE_CACHE_DEFAULT_BYTES: usize = 8 * 1024 * 1024;
/// Sliding block size & bounded LRU budget for recent direct-media stream windows
/// (absorbs iOS/Linux native player playback-rate re-anchor and short replay ranges
/// without evicting pinned head/tail `moov` chunks from `RANGE_CACHE`).
const STREAM_WINDOW_CHUNK_BYTES: usize = 256 * 1024;
const MIN_STREAM_WINDOW_HIT_BYTES: usize = 128 * 1024;
const MAX_STREAM_CACHE_SERVE_BYTES: usize = 4 * 1024 * 1024;
const STREAM_CACHE_DEFAULT_ITEMS: usize = 16;
const STREAM_CACHE_DEFAULT_BYTES: usize = 4 * 1024 * 1024;
/// Keep total fetch+retry wall-clock strictly below Android wry's 30s channel timeout.
const WALL_DEADLINE_SECS: u64 = 22;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RangeCacheScope {
    req_scope: crate::net::RequestScope,
    generation: u64,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
}

#[derive(Clone)]
struct CachedRangeChunk {
    mime: String,
    start: u64,
    end: u64,
    total: Option<u64>,
    bytes: Arc<Vec<u8>>,
}

struct RangeCacheHit {
    mime: String,
    start: u64,
    end: u64,
    total: Option<u64>,
    bytes: Arc<Vec<u8>>,
    slice_start: usize,
    slice_end: usize,
}

struct RangeLruNode {
    key: Arc<str>,
    value: CachedRangeChunk,
    bytes: usize,
    prev: Option<usize>,
    next: Option<usize>,
}

/// Compact O(1) bounded LRU cache for direct-media range chunks whose mutation
/// methods return evicted entries so large `Arc<Vec<u8>>` buffers are always
/// dropped outside the mutex.
struct RangeLruCache {
    index: HashMap<Arc<str>, usize>,
    nodes: Vec<Option<RangeLruNode>>,
    free: Vec<usize>,
    head: Option<usize>,
    tail: Option<usize>,
    total_bytes: usize,
    max_items: usize,
    max_bytes: usize,
}

impl RangeLruCache {
    fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            index: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            total_bytes: 0,
            max_items,
            max_bytes,
        }
    }

    fn detach(&mut self, idx: usize) {
        let (prev, next) = {
            let Some(node) = self.nodes[idx].as_mut() else {
                return;
            };
            (node.prev.take(), node.next.take())
        };
        match prev {
            Some(p) => {
                if let Some(prev_node) = self.nodes[p].as_mut() {
                    prev_node.next = next;
                }
            }
            None => self.head = next,
        }
        match next {
            Some(n) => {
                if let Some(next_node) = self.nodes[n].as_mut() {
                    next_node.prev = prev;
                }
            }
            None => self.tail = prev,
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = old_head;
        }
        match old_head {
            Some(h) => {
                if let Some(head_node) = self.nodes[h].as_mut() {
                    head_node.prev = Some(idx);
                }
            }
            None => self.tail = Some(idx),
        }
        self.head = Some(idx);
    }

    fn move_to_front(&mut self, idx: usize) {
        if self.head == Some(idx) {
            return;
        }
        self.detach(idx);
        self.push_front(idx);
    }

    fn pop_lru(&mut self) -> Option<CachedRangeChunk> {
        let idx = self.tail?;
        self.detach(idx);
        let evicted = self.nodes[idx].take().map(|node| {
            self.index.remove(&node.key);
            self.total_bytes = self.total_bytes.saturating_sub(node.bytes);
            node.value
        });
        self.free.push(idx);
        evicted
    }

    fn evict_excess(
        &mut self,
        reserve_slot: bool,
        incoming_bytes: usize,
        evicted: &mut Vec<CachedRangeChunk>,
    ) {
        let slot = usize::from(reserve_slot);
        while !self.index.is_empty()
            && (self.index.len().saturating_add(slot) > self.max_items
                || self.total_bytes.saturating_add(incoming_bytes) > self.max_bytes)
        {
            match self.pop_lru() {
                Some(val) => evicted.push(val),
                None => break,
            }
        }
    }

    fn peek(&self, key: &str) -> Option<&CachedRangeChunk> {
        let &idx = self.index.get(key)?;
        self.nodes[idx].as_ref().map(|n| &n.value)
    }

    fn touch_and_match(
        &mut self,
        key: &str,
        req_range: &UpstreamRange,
    ) -> Option<RangeCacheHit> {
        let idx = *self.index.get(key)?;
        let hit = self
            .nodes[idx]
            .as_ref()
            .and_then(|node| slice_cached_chunk(&node.value, req_range))?;
        self.move_to_front(idx);
        Some(hit)
    }

    fn insert(&mut self, key: String, value: CachedRangeChunk) -> Vec<CachedRangeChunk> {
        let bytes = value.bytes.len();
        let mut evicted = Vec::new();
        if self.max_items == 0 || bytes == 0 || bytes > self.max_bytes {
            return evicted;
        }
        if let Some(old_idx) = self.index.remove(key.as_str()) {
            self.detach(old_idx);
            if let Some(old) = self.nodes[old_idx].take() {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
                evicted.push(old.value);
            }
            self.free.push(old_idx);
        }
        self.evict_excess(true, bytes, &mut evicted);
        let key_arc: Arc<str> = Arc::from(key);
        let node = RangeLruNode {
            key: Arc::clone(&key_arc),
            value,
            bytes,
            prev: None,
            next: None,
        };
        let idx = if let Some(slot) = self.free.pop() {
            self.nodes[slot] = Some(node);
            slot
        } else {
            let slot = self.nodes.len();
            self.nodes.push(Some(node));
            slot
        };
        self.push_front(idx);
        self.index.insert(key_arc, idx);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        evicted
    }

    fn set_limits(&mut self, max_items: usize, max_bytes: usize) -> Vec<CachedRangeChunk> {
        self.max_items = max_items;
        self.max_bytes = max_bytes;
        let mut evicted = Vec::new();
        self.evict_excess(false, 0, &mut evicted);
        if self.index.is_empty() {
            self.nodes.clear();
            self.free.clear();
        }
        evicted
    }

    fn clear(&mut self) -> Vec<CachedRangeChunk> {
        self.index.clear();
        self.free.clear();
        self.head = None;
        self.tail = None;
        self.total_bytes = 0;
        self.nodes
            .drain(..)
            .flatten()
            .map(|node| node.value)
            .collect()
    }

    fn stats(&self) -> (usize, usize, usize) {
        (self.index.len(), self.total_bytes, self.max_bytes)
    }
}

static RANGE_CACHE: Lazy<Mutex<RangeLruCache>> = Lazy::new(|| {
    Mutex::new(RangeLruCache::new(
        RANGE_CACHE_DEFAULT_ITEMS,
        RANGE_CACHE_DEFAULT_BYTES,
    ))
});
static RANGE_CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);
static RANGE_CACHE_LEN: AtomicUsize = AtomicUsize::new(0);
static STREAM_WINDOW_CACHE: Lazy<Mutex<RangeLruCache>> = Lazy::new(|| {
    Mutex::new(RangeLruCache::new(
        STREAM_CACHE_DEFAULT_ITEMS,
        STREAM_CACHE_DEFAULT_BYTES,
    ))
});
static STREAM_WINDOW_CACHE_LEN: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone)]
enum RangeFlightOutcome {
    Partial {
        mime: String,
        parsed: ParsedContentRange,
        bytes: Arc<Vec<u8>>,
        slice_start: usize,
        slice_end: usize,
    },
    Unsatisfiable {
        content_range: String,
    },
    FullBody {
        mime: String,
        bytes: Arc<Vec<u8>>,
    },
    FallbackToSegment,
    Error {
        status: u16,
        message: String,
    },
}

type RangeFlightCell = tokio::sync::OnceCell<RangeFlightOutcome>;
static RANGE_LOADING: Lazy<Mutex<HashMap<String, Weak<RangeFlightCell>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn range_cache_scope_with(
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> RangeCacheScope {
    RangeCacheScope {
        req_scope: crate::net::request_scope(),
        generation: RANGE_CACHE_GENERATION.load(Ordering::Acquire),
        hls_unwrap,
    }
}

fn range_cache_scope() -> RangeCacheScope {
    range_cache_scope_with(crate::source::active_hls_unwrap())
}

fn range_key_prefix(scope: RangeCacheScope, url: &str) -> String {
    let unwrap_tag = crate::media_unwrap::scope_tag(scope.hls_unwrap);
    let dec_id = crate::media_referer::scoped_decrypt_plan_id(url);
    format!(
        "{}:{}:{}:{unwrap_tag}:{dec_id}:{url}|",
        u8::from(scope.req_scope.strict),
        scope.req_scope.generation,
        scope.generation
    )
}

pub(crate) fn clear_range_cache() {
    RANGE_CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    let evicted = {
        let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.clear();
        RANGE_CACHE_LEN.store(0, Ordering::Release);
        evicted
    };
    let stream_evicted = {
        let mut cache = STREAM_WINDOW_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.clear();
        STREAM_WINDOW_CACHE_LEN.store(0, Ordering::Release);
        evicted
    };
    let stale_flights = {
        let mut loading = RANGE_LOADING.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *loading)
    };
    drop(evicted);
    drop(stream_evicted);
    drop(stale_flights);
}

pub(crate) fn range_cache_stats() -> (usize, usize, usize) {
    let (rc, rb, rl) = RANGE_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .stats();
    let (sc, sb, sl) = STREAM_WINDOW_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .stats();
    (rc + sc, rb + sb, rl + sl)
}

pub(crate) fn set_range_cache_limits(seg_bytes: Option<usize>) {
    let (max_items, max_bytes) = match seg_bytes {
        Some(sb) => {
            let bytes = (sb / 8).clamp(2 * 1024 * 1024, 16 * 1024 * 1024);
            let items = (bytes / (256 * 1024)).clamp(8, 64);
            (items, bytes)
        }
        None => (64, 32 * 1024 * 1024),
    };
    let (stream_items, stream_bytes) = match seg_bytes {
        Some(sb) => {
            let bytes = (sb / 16).clamp(1 * 1024 * 1024, 6 * 1024 * 1024);
            let items = (bytes / STREAM_WINDOW_CHUNK_BYTES).clamp(4, 24);
            (items, bytes)
        }
        None => (32, 8 * 1024 * 1024),
    };
    let evicted = {
        let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.set_limits(max_items, max_bytes);
        RANGE_CACHE_LEN.store(cache.index.len(), Ordering::Release);
        evicted
    };
    let stream_evicted = {
        let mut cache = STREAM_WINDOW_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let evicted = cache.set_limits(stream_items, stream_bytes);
        STREAM_WINDOW_CACHE_LEN.store(cache.index.len(), Ordering::Release);
        evicted
    };
    drop(evicted);
    drop(stream_evicted);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ClampedRangeKind {
    Bounded { start: u64, end: u64 },
    OpenEnded { start: u64, end: u64 },
    Suffix { suffix: u64 },
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct UpstreamRange {
    header: String,
    starts_at_zero: bool,
    kind: ClampedRangeKind,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ParsedContentRange {
    start: u64,
    end: u64,
    total: Option<u64>,
    len: u64,
}

fn slice_cached_chunk(chunk: &CachedRangeChunk, req_range: &UpstreamRange) -> Option<RangeCacheHit> {
    let chunk_len = chunk.bytes.len() as u64;
    if chunk_len == 0
        || chunk
            .end
            .checked_sub(chunk.start)
            .and_then(|d| d.checked_add(1))
            != Some(chunk_len)
    {
        return None;
    }
    match req_range.kind {
        ClampedRangeKind::Bounded { start, end } => {
            if chunk.total.is_some_and(|t| start >= t) {
                return None;
            }
            let target_end = chunk.total.map_or(end, |t| end.min(t.saturating_sub(1)));
            if start < chunk.start || target_end > chunk.end || start > target_end {
                return None;
            }
            let slice_start = usize::try_from(start - chunk.start).ok()?;
            let slice_end = usize::try_from(target_end - chunk.start + 1).ok()?;
            if slice_end > chunk.bytes.len() {
                return None;
            }
            Some(RangeCacheHit {
                mime: chunk.mime.clone(),
                start,
                end: target_end,
                total: chunk.total,
                bytes: Arc::clone(&chunk.bytes),
                slice_start,
                slice_end,
            })
        }
        ClampedRangeKind::OpenEnded { start, end } => {
            if chunk.total.is_some_and(|t| start >= t) {
                return None;
            }
            if start < chunk.start || start > chunk.end {
                return None;
            }
            let target_end = chunk.total.map_or(end, |t| end.min(t.saturating_sub(1)));
            let serve_end = chunk.end.min(target_end);
            if serve_end < start {
                return None;
            }
            let avail = serve_end - start + 1;
            let reaches_eof = chunk.total.is_some_and(|t| serve_end + 1 == t);
            let covers_window = serve_end >= target_end;
            let substantial_head =
                chunk.start == 0 && avail >= MIN_OPEN_ENDED_SLICE_HIT_BYTES as u64;
            if !(reaches_eof || covers_window || substantial_head) {
                return None;
            }
            let slice_start = usize::try_from(start - chunk.start).ok()?;
            let slice_end = usize::try_from(serve_end - chunk.start + 1).ok()?;
            if slice_end > chunk.bytes.len() {
                return None;
            }
            Some(RangeCacheHit {
                mime: chunk.mime.clone(),
                start,
                end: serve_end,
                total: chunk.total,
                bytes: Arc::clone(&chunk.bytes),
                slice_start,
                slice_end,
            })
        }
        ClampedRangeKind::Suffix { suffix } => {
            let total = chunk.total?;
            if total == 0 || chunk.end.checked_add(1) != Some(total) {
                return None;
            }
            let start = total.saturating_sub(suffix);
            let end = total - 1;
            if start < chunk.start || end > chunk.end {
                return None;
            }
            let slice_start = usize::try_from(start - chunk.start).ok()?;
            let slice_end = usize::try_from(end - chunk.start + 1).ok()?;
            if slice_end > chunk.bytes.len() {
                return None;
            }
            Some(RangeCacheHit {
                mime: chunk.mime.clone(),
                start,
                end,
                total: Some(total),
                bytes: Arc::clone(&chunk.bytes),
                slice_start,
                slice_end,
            })
        }
    }
}

fn lookup_cached_range(
    scope: RangeCacheScope,
    url: &str,
    req_range: &UpstreamRange,
) -> Option<RangeCacheHit> {
    if RANGE_CACHE_LEN.load(Ordering::Acquire) == 0 {
        return None;
    }
    let mut key_buf = range_key_prefix(scope, url);
    let prefix_len = key_buf.len();
    let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.index.is_empty() {
        return None;
    }
    key_buf.push('H');
    if let Some(hit) = cache.touch_and_match(&key_buf, req_range) {
        return Some(hit);
    }
    key_buf.truncate(prefix_len);
    key_buf.push('T');
    if let Some(hit) = cache.touch_and_match(&key_buf, req_range) {
        return Some(hit);
    }
    key_buf.truncate(prefix_len);
    key_buf.push_str(&req_range.header);
    cache.touch_and_match(&key_buf, req_range)
}

fn store_cached_range(
    scope: RangeCacheScope,
    url: &str,
    req_header: &str,
    mime: &str,
    parsed: ParsedContentRange,
    bytes: Arc<Vec<u8>>,
) {
    let len = bytes.len();
    if len == 0 {
        return;
    }
    let max_item = crate::cache::max_segment_item_bytes();
    let is_head = parsed.start == 0;
    let is_tail = parsed.total.is_some_and(|t| parsed.end.checked_add(1) == Some(t));
    if len > max_item || len > MAX_RANGE_CHUNK_BYTES {
        return;
    }
    if !(len <= INITIAL_OPEN_RANGE_CHUNK_BYTES || is_head || is_tail) {
        return;
    }
    let mut key = range_key_prefix(scope, url);
    if is_head {
        key.push('H');
    } else if is_tail {
        key.push('T');
    } else {
        key.push_str(req_header);
    }
    let chunk = CachedRangeChunk {
        mime: mime.to_owned(),
        start: parsed.start,
        end: parsed.end,
        total: parsed.total,
        bytes,
    };
    let evicted = {
        let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if range_cache_scope() != scope {
            return;
        }
        if is_head
            && cache
                .peek(&key)
                .is_some_and(|old| old.total == parsed.total && parsed.end < old.end)
        {
            return;
        }
        if !is_head
            && is_tail
            && cache
                .peek(&key)
                .is_some_and(|old| old.total == parsed.total && parsed.start > old.start)
        {
            return;
        }
        let evicted = cache.insert(key, chunk);
        RANGE_CACHE_LEN.store(cache.index.len(), Ordering::Release);
        evicted
    };
    drop(evicted);
}

#[derive(Clone, Copy, Debug)]
enum WindowQuery {
    Bounded {
        start: u64,
        end: u64,
        allow_streaming_prefix: bool,
    },
    OpenEnded {
        start: u64,
        max_end: Option<u64>,
    },
    Suffix {
        suffix: u64,
    },
}

struct StreamWindowHit {
    mime: String,
    start: u64,
    end: u64,
    total: Option<u64>,
    body: MediaBody,
}

struct MatchedSpanParts {
    mime: String,
    start: u64,
    end: u64,
    total: Option<u64>,
    parts: Vec<(Arc<Vec<u8>>, usize, usize)>,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn match_single_window_chunk(
    chunk: &CachedRangeChunk,
    query: WindowQuery,
) -> Option<StreamWindowHit> {
    let chunk_len = chunk.bytes.len() as u64;
    if chunk_len == 0
        || chunk
            .end
            .checked_sub(chunk.start)
            .and_then(|d| d.checked_add(1))
            != Some(chunk_len)
    {
        return None;
    }
    let (start, serve_end) = match query {
        WindowQuery::Bounded {
            start,
            end,
            allow_streaming_prefix,
        } => {
            if chunk.total.is_some_and(|t| start >= t)
                || start < chunk.start
                || start > chunk.end
            {
                return None;
            }
            let target_end = chunk.total.map_or(end, |t| end.min(t.saturating_sub(1)));
            if start > target_end {
                return None;
            }
            let serve_end = chunk.end.min(target_end);
            let avail = serve_end - start + 1;
            let full_hit = serve_end >= target_end;
            let reaches_eof = chunk
                .total
                .is_some_and(|t| serve_end.checked_add(1) == Some(t));
            let requested_len = target_end.saturating_sub(start).saturating_add(1);
            let streaming_prefix = allow_streaming_prefix
                && requested_len > MAX_RANGE_CHUNK_BYTES as u64
                && (reaches_eof
                    || (start == 0 && avail >= MIN_OPEN_ENDED_SLICE_HIT_BYTES as u64)
                    || avail >= MIN_STREAM_WINDOW_HIT_BYTES as u64);
            if !(full_hit || streaming_prefix) {
                return None;
            }
            (start, serve_end)
        }
        WindowQuery::OpenEnded { start, max_end } => {
            if chunk.total.is_some_and(|t| start >= t)
                || start < chunk.start
                || start > chunk.end
            {
                return None;
            }
            let mut cap_end = max_end.unwrap_or_else(|| {
                start.saturating_add(MAX_STREAM_CACHE_SERVE_BYTES as u64 - 1)
            });
            if let Some(t) = chunk.total {
                cap_end = cap_end.min(t.saturating_sub(1));
            }
            let serve_end = chunk.end.min(cap_end);
            if serve_end < start {
                return None;
            }
            let avail = serve_end - start + 1;
            let reaches_eof = chunk
                .total
                .is_some_and(|t| serve_end.checked_add(1) == Some(t));
            let covers_window = max_end.is_some_and(|_| serve_end >= cap_end);
            let min_bytes = if start == 0 {
                MIN_OPEN_ENDED_SLICE_HIT_BYTES as u64
            } else {
                MIN_STREAM_WINDOW_HIT_BYTES as u64
            };
            if !(reaches_eof || covers_window || avail >= min_bytes) {
                return None;
            }
            (start, serve_end)
        }
        WindowQuery::Suffix { suffix } => {
            let total = chunk.total?;
            if total == 0 || suffix == 0 || chunk.end.checked_add(1) != Some(total) {
                return None;
            }
            let start = total.saturating_sub(suffix);
            let end = total - 1;
            if start < chunk.start || end > chunk.end {
                return None;
            }
            (start, end)
        }
    };
    let slice_start = usize::try_from(start - chunk.start).ok()?;
    let slice_end = usize::try_from(serve_end - chunk.start + 1).ok()?;
    if slice_end > chunk.bytes.len() {
        return None;
    }
    Some(StreamWindowHit {
        mime: chunk.mime.clone(),
        start,
        end: serve_end,
        total: chunk.total,
        body: MediaBody::shared_slice(Arc::clone(&chunk.bytes), slice_start, slice_end),
    })
}

fn collect_contiguous_span(
    cache: &mut RangeLruCache,
    prefix: &str,
    query: WindowQuery,
) -> Option<MatchedSpanParts> {
    let mut candidates: Vec<(usize, u64, u64, u64)> = Vec::new();
    for (key, &idx) in &cache.index {
        if !key.starts_with(prefix) {
            continue;
        }
        let Some(node) = cache.nodes[idx].as_ref() else {
            continue;
        };
        let c = &node.value;
        let Some(total) = c.total.filter(|&t| t > 0) else {
            continue;
        };
        let chunk_len = c.bytes.len() as u64;
        if chunk_len == 0
            || c.end >= total
            || c.end
                .checked_sub(c.start)
                .and_then(|d| d.checked_add(1))
                != Some(chunk_len)
        {
            continue;
        }
        candidates.push((idx, c.start, c.end, total));
    }
    if candidates.is_empty() {
        return None;
    }
    let total = candidates[0].3;
    if candidates.iter().any(|c| c.3 != total) {
        return None;
    }
    candidates.sort_unstable_by(|a, b| a.1.cmp(&b.1).then_with(|| b.2.cmp(&a.2)));

    let (req_start, cap_end) = match query {
        WindowQuery::Bounded { start, end, .. } => {
            if start >= total {
                return None;
            }
            let target_end = end.min(total - 1);
            if start > target_end {
                return None;
            }
            let max_serve = start.saturating_add(MAX_STREAM_CACHE_SERVE_BYTES as u64 - 1);
            (start, target_end.min(max_serve))
        }
        WindowQuery::OpenEnded { start, max_end } => {
            if start >= total {
                return None;
            }
            let max_serve = start.saturating_add(MAX_STREAM_CACHE_SERVE_BYTES as u64 - 1);
            let cap = max_end.map_or(max_serve, |m| m.min(max_serve)).min(total - 1);
            if start > cap {
                return None;
            }
            (start, cap)
        }
        WindowQuery::Suffix { suffix } => {
            if suffix == 0 {
                return None;
            }
            let start = total.saturating_sub(suffix);
            let end = total - 1;
            if end.saturating_sub(start).saturating_add(1) > MAX_STREAM_CACHE_SERVE_BYTES as u64 {
                return None;
            }
            (start, end)
        }
    };

    let mut matched: Vec<(usize, u64, u64, u64)> = Vec::new();
    let mut cursor = req_start;
    for &(idx, c_start, c_end, _) in &candidates {
        if c_end < cursor {
            continue;
        }
        if c_start > cursor {
            break;
        }
        let take_end = c_end.min(cap_end);
        matched.push((idx, c_start, cursor, take_end));
        cursor = take_end.saturating_add(1);
        if take_end >= cap_end {
            break;
        }
    }
    if matched.is_empty() || cursor <= req_start {
        return None;
    }
    let serve_end = cursor - 1;
    let avail = serve_end - req_start + 1;
    let reaches_eof = serve_end.checked_add(1) == Some(total);

    let accepted = match query {
        WindowQuery::Bounded {
            start,
            end,
            allow_streaming_prefix,
        } => {
            let target_end = end.min(total - 1);
            let full_hit = serve_end >= target_end;
            let requested_len = target_end.saturating_sub(start).saturating_add(1);
            let streaming_prefix = allow_streaming_prefix
                && requested_len > MAX_RANGE_CHUNK_BYTES as u64
                && (reaches_eof
                    || (start == 0 && avail >= MIN_OPEN_ENDED_SLICE_HIT_BYTES as u64)
                    || avail >= MIN_STREAM_WINDOW_HIT_BYTES as u64);
            full_hit || streaming_prefix
        }
        WindowQuery::OpenEnded { start, max_end } => {
            let covers_window = max_end.is_some_and(|_| serve_end >= cap_end);
            let min_bytes = if start == 0 {
                MIN_OPEN_ENDED_SLICE_HIT_BYTES as u64
            } else {
                MIN_STREAM_WINDOW_HIT_BYTES as u64
            };
            reaches_eof || covers_window || avail >= min_bytes
        }
        WindowQuery::Suffix { .. } => reaches_eof,
    };
    if !accepted {
        return None;
    }

    let mime = cache.nodes[matched[0].0].as_ref()?.value.mime.clone();
    let mut parts = Vec::with_capacity(matched.len());
    for (idx, c_start, take_start, take_end) in matched {
        cache.move_to_front(idx);
        let node = cache.nodes[idx].as_ref()?;
        let s = usize::try_from(take_start - c_start).ok()?;
        let e = usize::try_from(take_end - c_start + 1).ok()?;
        if e > node.value.bytes.len() {
            return None;
        }
        parts.push((Arc::clone(&node.value.bytes), s, e));
    }
    Some(MatchedSpanParts {
        mime,
        start: req_start,
        end: serve_end,
        total: Some(total),
        parts,
    })
}

fn assemble_window_hit(matched: MatchedSpanParts) -> StreamWindowHit {
    let body = if matched.parts.len() == 1 {
        let (bytes, s, e) = matched.parts.into_iter().next().unwrap();
        MediaBody::shared_slice(bytes, s, e)
    } else {
        let total_len: usize = matched.parts.iter().map(|(_, s, e)| e - s).sum();
        let mut out = Vec::with_capacity(total_len);
        for (bytes, s, e) in matched.parts {
            out.extend_from_slice(&bytes[s..e]);
        }
        MediaBody::Owned(out)
    };
    StreamWindowHit {
        mime: matched.mime,
        start: matched.start,
        end: matched.end,
        total: matched.total,
        body,
    }
}

fn lookup_stream_window_cache(
    scope: RangeCacheScope,
    url: &str,
    query: WindowQuery,
) -> Option<StreamWindowHit> {
    if STREAM_WINDOW_CACHE_LEN.load(Ordering::Acquire) == 0 {
        return None;
    }
    let prefix = range_key_prefix(scope, url);
    let matched = {
        let mut cache = STREAM_WINDOW_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.index.is_empty() {
            return None;
        }
        collect_contiguous_span(&mut cache, &prefix, query)
    }?;
    Some(assemble_window_hit(matched))
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn lookup_stream_cached_range(
    scope: RangeCacheScope,
    url: &str,
    req_range: &StreamRange,
) -> Option<StreamWindowHit> {
    let query = match req_range.kind {
        StreamRangeKind::Open { start } => WindowQuery::OpenEnded {
            start,
            max_end: None,
        },
        StreamRangeKind::Bounded { start, end } => WindowQuery::Bounded {
            start,
            end,
            allow_streaming_prefix: true,
        },
        StreamRangeKind::Suffix { suffix } => WindowQuery::Suffix { suffix },
    };
    // Prefer recent sliding stream window first so contiguous multi-block hits up to 4 MiB
    // return immediately in one response; fall back to pinned head/tail `RANGE_CACHE`.
    if let Some(hit) = lookup_stream_window_cache(scope, url, query) {
        return Some(hit);
    }
    if RANGE_CACHE_LEN.load(Ordering::Acquire) == 0 {
        return None;
    }
    let mut key_buf = range_key_prefix(scope, url);
    let prefix_len = key_buf.len();
    let mut cache = RANGE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.index.is_empty() {
        return None;
    }
    for suffix_tag in ["H", "T", req_range.header.as_str()] {
        key_buf.truncate(prefix_len);
        key_buf.push_str(suffix_tag);
        if let Some(&idx) = cache.index.get(key_buf.as_str()) {
            if let Some(hit) = cache.nodes[idx]
                .as_ref()
                .and_then(|node| match_single_window_chunk(&node.value, query))
            {
                cache.move_to_front(idx);
                return Some(hit);
            }
        }
    }
    None
}

fn store_stream_window_chunk(
    scope: RangeCacheScope,
    url: &str,
    plan_id: u64,
    mime: &str,
    start: u64,
    total: u64,
    bytes: Arc<Vec<u8>>,
) {
    use std::fmt::Write as _;

    let len = bytes.len();
    if len == 0 || total == 0 || len > MAX_RANGE_CHUNK_BYTES {
        return;
    }
    let Some(end) = start.checked_add(len as u64 - 1) else {
        return;
    };
    if end >= total || plan_id != crate::media_referer::scoped_decrypt_plan_id(url) {
        return;
    }
    if len > crate::cache::max_segment_item_bytes() {
        return;
    }
    let mut key = range_key_prefix(scope, url);
    let _ = write!(&mut key, "W:{start}-{end}");
    let chunk = CachedRangeChunk {
        mime: mime.to_owned(),
        start,
        end,
        total: Some(total),
        bytes: Arc::clone(&bytes),
    };
    let evicted = {
        let mut cache = STREAM_WINDOW_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if range_cache_scope() != scope {
            return;
        }
        let evicted = cache.insert(key, chunk);
        STREAM_WINDOW_CACHE_LEN.store(cache.index.len(), Ordering::Release);
        evicted
    };
    drop(evicted);

    if (start == 0 || end.checked_add(1) == Some(total))
        && len <= INITIAL_OPEN_RANGE_CHUNK_BYTES
    {
        let parsed = ParsedContentRange {
            start,
            end,
            total: Some(total),
            len: len as u64,
        };
        store_cached_range(scope, url, "", mime, parsed, bytes);
    }
}

fn store_stream_window_bytes(
    scope: RangeCacheScope,
    url: &str,
    plan_id: u64,
    mime: &str,
    start: u64,
    total: u64,
    bytes: &[u8],
) {
    if bytes.is_empty()
        || total == 0
        || plan_id != crate::media_referer::scoped_decrypt_plan_id(url)
    {
        return;
    }
    let mut offset = start;
    for piece in bytes.chunks(STREAM_WINDOW_CHUNK_BYTES) {
        store_stream_window_chunk(
            scope,
            url,
            plan_id,
            mime,
            offset,
            total,
            Arc::new(piece.to_vec()),
        );
        offset = offset.saturating_add(piece.len() as u64);
    }
}

enum RangeOutcome {
    Partial {
        ctype: Option<String>,
        parsed: ParsedContentRange,
        bytes: Vec<u8>,
    },
    Unsatisfiable {
        content_range: String,
    },
    FullBody {
        ctype: Option<String>,
        bytes: Vec<u8>,
    },
    FallbackToSegment,
}

enum RangeError {
    Retryable(String),
    Fatal(String),
}

impl RangeError {
    fn text(&self) -> &str {
        match self {
            Self::Retryable(msg) | Self::Fatal(msg) => msg,
        }
    }
}

fn url_path_slice(url: &str) -> &str {
    let before_qf = url.split(['?', '#']).next().unwrap_or(url);
    if let Some(after_scheme) = before_qf.find("://").map(|i| &before_qf[i + 3..]) {
        after_scheme.find('/').map(|i| &after_scheme[i..]).unwrap_or("")
    } else {
        before_qf
    }
}

pub(crate) fn looks_like_playlist_url(url: &str) -> bool {
    let path = url_path_slice(url);
    ends_with_ascii_icase(path, b".M3U8") || ends_with_ascii_icase(path, b".M3U")
}

fn looks_like_playlist_prefix(bytes: &[u8]) -> bool {
    const PLAIN: &[u8] = b"#EXTM3U";
    const BOM: &[u8] = b"\xef\xbb\xbf#EXTM3U";
    if bytes.is_empty() {
        return false;
    }
    if bytes.starts_with(PLAIN) || bytes.starts_with(BOM) {
        return true;
    }
    bytes.len() < BOM.len() && (PLAIN.starts_with(bytes) || BOM.starts_with(bytes))
}

pub(crate) fn is_nested_playlist(ctype: Option<&str>, bytes: &[u8]) -> bool {
    is_playlist_mime(ctype) || bytes.starts_with(b"#EXTM3U") || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U")
}

fn is_playlist_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| crate::media_prefetch::contains_ascii_icase(v, b"mpegurl"))
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn is_direct_video_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| {
        let trimmed = v.trim().as_bytes();
        trimmed
            .get(..6)
            .is_some_and(|p| p.eq_ignore_ascii_case(b"video/") || p.eq_ignore_ascii_case(b"audio/"))
    })
}

fn infer_mime(url: &str, ctype: Option<&str>) -> String {
    if let Some(value) = ctype
        .map(str::trim)
        .filter(|s| !s.is_empty() && HeaderValue::from_str(s).is_ok())
    {
        return value.to_string();
    }
    let path = url_path_slice(url);
    if ends_with_ascii_icase(path, b".TS") {
        "video/mp2t".into()
    } else if ends_with_ascii_icase(path, b".M4S")
        || ends_with_ascii_icase(path, b".MP4")
        || ends_with_ascii_icase(path, b".M4V")
    {
        "video/mp4".into()
    } else if ends_with_ascii_icase(path, b".WEBM") {
        "video/webm".into()
    } else if ends_with_ascii_icase(path, b".MOV") {
        "video/quicktime".into()
    } else if ends_with_ascii_icase(path, b".OGV") {
        "video/ogg".into()
    } else if ends_with_ascii_icase(path, b".FLV") {
        "video/x-flv".into()
    } else {
        "application/octet-stream".into()
    }
}

fn parse_u64_digits(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        None
    } else {
        s.parse().ok()
    }
}

fn parse_and_clamp_range(raw: &str) -> Option<UpstreamRange> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let max_window = MAX_RANGE_CHUNK_BYTES as u64;
    if first.is_empty() {
        let suffix = parse_u64_digits(last)?;
        if suffix == 0 || suffix > max_window {
            return None;
        }
        return Some(UpstreamRange {
            header: format!("bytes=-{suffix}"),
            starts_at_zero: false,
            kind: ClampedRangeKind::Suffix { suffix },
        });
    }
    let start = parse_u64_digits(first)?;
    if last.is_empty() {
        let open_window = if start == 0 {
            INITIAL_OPEN_RANGE_CHUNK_BYTES as u64
        } else {
            max_window
        };
        let end = start.saturating_add(open_window - 1);
        return Some(UpstreamRange {
            header: format!("bytes={start}-{end}"),
            starts_at_zero: start == 0,
            kind: ClampedRangeKind::OpenEnded { start, end },
        });
    }
    let requested = parse_u64_digits(last)?;
    if requested < start {
        return None;
    }
    let max_end = start.saturating_add(max_window - 1);
    let end = requested.min(max_end);
    Some(UpstreamRange {
        header: format!("bytes={start}-{end}"),
        starts_at_zero: start == 0,
        kind: ClampedRangeKind::Bounded { start, end },
    })
}

fn parse_content_range(header: &str) -> Option<ParsedContentRange> {
    let trimmed = header.trim();
    if !trimmed.is_ascii() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    trimmed.get(..6).filter(|p| p.eq_ignore_ascii_case("bytes "))?;
    let body = trimmed[6..].trim();
    let (span, total_str) = body.split_once('/')?;
    let (first_s, last_s) = span.split_once('-')?;
    let start = parse_u64_digits(first_s)?;
    let end = parse_u64_digits(last_s)?;
    if end < start {
        return None;
    }
    let total = if total_str == "*" {
        None
    } else {
        let complete = parse_u64_digits(total_str)?;
        if end >= complete {
            return None;
        }
        Some(complete)
    };
    let len = end.checked_sub(start)?.checked_add(1)?;
    Some(ParsedContentRange {
        start,
        end,
        total,
        len,
    })
}

fn sanitize_unsatisfiable_range(header: Option<&str>) -> String {
    if let Some(raw) = header {
        let trimmed = raw.trim();
        if trimmed.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("bytes ")) {
            let rest = trimmed[6..].trim();
            if let Some(total) = rest.strip_prefix("*/").and_then(parse_u64_digits) {
                return format!("bytes */{total}");
            }
        }
    }
    "bytes */0".into()
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 425 | 429 | 500..=599)
}

fn is_retryable_error(error: &str) -> bool {
    !matches!(
        crate::playback_log::error_kind(error),
        "https_downgrade_denied"
            | "private_address_denied"
            | "target_policy_denied"
            | "redirect_error"
    )
}

async fn send_upstream_attempt(
    method: reqwest::Method,
    raw: &str,
    range_header: Option<&str>,
    headers: &crate::media_referer::ResolvedMediaHeaders,
    public_dns: bool,
    timeouts: (Duration, Duration),
) -> Result<reqwest::Response, RangeError> {
    let (connect_timeout, body_timeout) = timeouts;
    let inner = tokio::time::timeout(connect_timeout, async {
        let mut next = network_policy::parse_target(raw).map_err(RangeError::Fatal)?;
        let mut headers = std::borrow::Cow::Borrowed(headers);
        for hop in 0..=5 {
            let (target, http) = client_for_dns(next.as_str(), public_dns)
                .await
                .map_err(|e| {
                    if is_retryable_error(&e) {
                        RangeError::Retryable(e)
                    } else {
                        RangeError::Fatal(e)
                    }
                })?;
            let mut request = http
                .request(method.clone(), target.clone())
                .timeout(body_timeout)
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(range) = range_header {
                request = request.header(reqwest::header::RANGE, range);
            }
            request = headers.apply(request, &target);
            let response = request.send().await.map_err(|e| {
                let text = err_text(&e);
                if is_retryable_error(&text) {
                    RangeError::Retryable(text)
                } else {
                    RangeError::Fatal(text)
                }
            })?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == 5 {
                return Err(RangeError::Fatal("NET_REDIRECT_LIMIT".into()));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or_else(|| RangeError::Fatal("NET_REDIRECT_MISSING_LOCATION".into()))?;
            next = network_policy::redirect_target(&target, location).map_err(RangeError::Fatal)?;
            crate::media_referer::ResolvedMediaHeaders::redirect(&mut headers, &target, &next);
        }
        Err(RangeError::Fatal("NET_REDIRECT_LIMIT".into()))
    })
    .await;
    match inner {
        Ok(result) => result,
        Err(_) => Err(RangeError::Retryable("NET_TIMEOUT".into())),
    }
}

async fn send_range_attempt(
    raw: &str,
    range_header: &str,
    headers: &crate::media_referer::ResolvedMediaHeaders,
    public_dns: bool,
    timeout: Duration,
) -> Result<reqwest::Response, RangeError> {
    send_upstream_attempt(
        reqwest::Method::GET,
        raw,
        Some(range_header),
        headers,
        public_dns,
        (timeout, timeout),
    )
    .await
}

async fn fetch_range_once(
    url: &str,
    req_range: &UpstreamRange,
    attempt: u32,
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    deadline: Instant,
) -> Result<RangeOutcome, RangeError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining < Duration::from_secs(2) {
        return Err(RangeError::Retryable("NET_TIMEOUT".into()));
    }
    let attempt_timeout = remaining.min(Duration::from_secs(11));
    let base_origin = base();
    let initial_target = url::Url::parse(url).ok();
    let resolved =
        crate::media_referer::resolve_media_headers(&base_origin, url, initial_target.as_ref());
    let mut resp = send_range_attempt(
        url,
        &req_range.header,
        &resolved,
        public_dns,
        attempt_timeout,
    )
    .await?;
    if !resolved.custom_referer
        && crate::media_referer::can_retry_without_referer(
            &base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": crate::playback_log::resource_id(url), "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(11));
            let without_ref = resolved.without_referer();
            let retry_resp = send_range_attempt(
                url,
                &req_range.header,
                &without_ref,
                public_dns,
                retry_timeout,
            )
            .await?;
            if retry_resp.status().is_success() {
                crate::media_referer::remember_no_referer(&base_origin, initial_target.as_ref());
                crate::media_referer::remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if !resolved.custom_referer
        && resolved.referer.is_none()
        && resp.status().as_u16() == 403
    {
        crate::media_referer::forget_no_referer(&base_origin, initial_target.as_ref());
        crate::media_referer::forget_no_referer(&base_origin, Some(resp.url()));
    }
    crate::media_referer::propagate_redirect_headers(url, initial_target.as_ref(), resp.url());
    let status = resp.status().as_u16();
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if status == 416 {
        let cr = sanitize_unsatisfiable_range(
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
        );
        return Ok(RangeOutcome::Unsatisfiable { content_range: cr });
    }

    if status == 206 {
        if is_playlist_mime(ctype.as_deref())
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        let Some(content_range) = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
        else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        let Some(parsed) = parse_content_range(content_range) else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        if parsed.len > MAX_RANGE_RESPONSE_BYTES as u64 {
            return Err(RangeError::Fatal("upstream range response exceeded safety limit".into()));
        }
        let mut bytes = Vec::with_capacity((parsed.len as usize).min(MAX_RANGE_RESPONSE_BYTES));
        let body_budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        tokio::time::timeout(body_budget, async {
            while let Some(chunk) = resp.chunk().await.map_err(|e| RangeError::Retryable(err_text(&e)))? {
                if bytes.len() + chunk.len() > MAX_RANGE_RESPONSE_BYTES {
                    return Err(RangeError::Fatal("upstream range response exceeded safety limit".into()));
                }
                crate::media_stats::record_rx(chunk.len() as u64);
                bytes.extend_from_slice(&chunk);
            }
            Ok::<(), RangeError>(())
        })
        .await
        .map_err(|_| RangeError::Retryable("NET_TIMEOUT".into()))??;

        if bytes.len() as u64 != parsed.len {
            return Err(RangeError::Retryable("incomplete range response".into()));
        }
        if req_range.starts_at_zero
            && (looks_like_playlist_prefix(&bytes)
                || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &bytes))
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        return Ok(RangeOutcome::Partial {
            ctype,
            parsed,
            bytes,
        });
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref())
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        if resp
            .content_length()
            .is_some_and(|n| n > MAX_FULL_FALLBACK_BYTES as u64)
        {
            return Err(RangeError::Fatal("media file too large and upstream does not support Range requests".into()));
        }
        let cap = resp
            .content_length()
            .and_then(|n| usize::try_from(n).ok())
            .map_or(0, |n| n.min(4 * 1024 * 1024));
        let mut bytes = Vec::with_capacity(cap);
        let body_budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        tokio::time::timeout(body_budget, async {
            while let Some(chunk) = resp.chunk().await.map_err(|e| RangeError::Retryable(err_text(&e)))? {
                if bytes.len() + chunk.len() > MAX_FULL_FALLBACK_BYTES {
                    return Err(RangeError::Fatal("media file too large and upstream does not support Range requests".into()));
                }
                crate::media_stats::record_rx(chunk.len() as u64);
                bytes.extend_from_slice(&chunk);
            }
            Ok::<(), RangeError>(())
        })
        .await
        .map_err(|_| RangeError::Retryable("NET_TIMEOUT".into()))??;
        if looks_like_playlist_prefix(&bytes)
            || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &bytes)
        {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        return Ok(RangeOutcome::FullBody { ctype, bytes });
    }

    let msg = format!("HTTP {}", resp.status());
    if is_retryable_status(status) {
        Err(RangeError::Retryable(msg))
    } else {
        Err(RangeError::Fatal(msg))
    }
}

fn build_partial_body_response(
    mime: &str,
    start: u64,
    end: u64,
    total: Option<u64>,
    body: MediaBody,
) -> Response<MediaBody> {
    let mut resp = respond_body(206, mime, body, PROXIED_MEDIA_CACHE_CONTROL);
    resp.headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(value) = content_range_header(start, end, total) {
        resp.headers_mut().insert(header::CONTENT_RANGE, value);
    }
    resp
}

fn build_unsatisfiable_body_response(content_range: &str) -> Response<MediaBody> {
    let mut resp = respond_body(416, "text/plain", MediaBody::Static(b""), "no-store");
    resp.headers_mut()
        .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(content_range) {
        resp.headers_mut().insert(header::CONTENT_RANGE, value);
    }
    resp
}

enum CencIndexResolution {
    Ready(Arc<crate::media_cenc::Mp4CencIndex>),
    SkipTinyHeadProbe,
    FallbackToSegment,
}

#[allow(clippy::too_many_arguments)]
async fn fetch_cenc_bytes_window(
    url: &str,
    start: u64,
    end_exclusive: u64,
    seg_pipe: Option<&Arc<crate::media_decrypt::ByteTransformPipeline>>,
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    deadline: Instant,
) -> Result<(Vec<u8>, Option<u64>), RangeError> {
    let want_len = end_exclusive.saturating_sub(start);
    if want_len == 0 || want_len > crate::media_cenc::MAX_CENC_MOOV_BYTES as u64 {
        return Err(RangeError::Fatal(
            "MP4 moov box exceeds safety size limit".into(),
        ));
    }
    let mut out = Vec::with_capacity((want_len as usize).min(2 * 1024 * 1024));
    let mut cur = start;
    let mut total: Option<u64> = None;
    while cur < end_exclusive && out.len() < crate::media_cenc::MAX_CENC_MOOV_BYTES {
        let chunk_end = end_exclusive
            .min(cur.saturating_add(MAX_RANGE_CHUNK_BYTES as u64))
            .saturating_sub(1);
        let req = UpstreamRange {
            header: format!("bytes={cur}-{chunk_end}"),
            starts_at_zero: cur == 0,
            kind: ClampedRangeKind::Bounded {
                start: cur,
                end: chunk_end,
            },
        };
        match fetch_range_once(url, &req, 1, public_dns, hls_unwrap, deadline).await? {
            RangeOutcome::Partial { parsed, bytes, .. } => {
                if parsed.start != cur {
                    return Err(RangeError::Fatal(
                        "MP4 CENC moov range start mismatch".into(),
                    ));
                }
                total = total.or(parsed.total);
                let got = bytes.len();
                if out.len().saturating_add(got) > crate::media_cenc::MAX_CENC_MOOV_BYTES {
                    return Err(RangeError::Fatal(
                        "MP4 moov box exceeds safety size limit".into(),
                    ));
                }
                out.extend_from_slice(&bytes);
                cur = parsed.end.saturating_add(1);
                if got == 0 || total.is_some_and(|t| cur >= t) {
                    break;
                }
            }
            RangeOutcome::FullBody { bytes, .. } => {
                let full_len = bytes.len() as u64;
                total = Some(full_len);
                let s = usize::try_from(start).unwrap_or(bytes.len()).min(bytes.len());
                let e = usize::try_from(end_exclusive)
                    .unwrap_or(bytes.len())
                    .min(bytes.len());
                let mut slice = bytes[s..e].to_vec();
                if let Some(pipe) = seg_pipe {
                    slice = crate::media_decrypt::transform_window_async(
                        Arc::clone(pipe),
                        start,
                        slice,
                    )
                    .await
                    .map_err(RangeError::Fatal)?;
                }
                return Ok((slice, total));
            }
            RangeOutcome::Unsatisfiable { .. } | RangeOutcome::FallbackToSegment => {
                return Err(RangeError::Fatal(
                    "MP4 CENC moov range unavailable".into(),
                ));
            }
        }
    }
    if let Some(pipe) = seg_pipe {
        out = crate::media_decrypt::transform_window_async(Arc::clone(pipe), start, out)
            .await
            .map_err(RangeError::Fatal)?;
    }
    Ok((out, total))
}

#[allow(clippy::too_many_arguments)]
async fn ensure_cenc_index(
    url: &str,
    scope: RangeCacheScope,
    plan_id: u64,
    keyset: Arc<crate::media_cenc::Mp4CencKeySet>,
    seg_pipe: Option<&Arc<crate::media_decrypt::ByteTransformPipeline>>,
    parsed: ParsedContentRange,
    current_bytes: &[u8],
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    deadline: Instant,
) -> Result<CencIndexResolution, RangeError> {
    if parsed.start == 0 && parsed.end < 8 {
        return Ok(CencIndexResolution::SkipTinyHeadProbe);
    }
    let cache_key = format!(
        "{}:{}:{}:{}:{url}",
        u8::from(scope.req_scope.strict),
        scope.req_scope.generation,
        scope.generation,
        plan_id
    );
    if let Some(hit) = crate::media_cenc::get_cached_index(&cache_key) {
        return Ok(CencIndexResolution::Ready(hit));
    }

    let mut fetched_head: Option<Vec<u8>> = None;
    let mut head_total_opt = parsed.total;
    let mut using_current = parsed.start == 0 && current_bytes.len() >= 12;
    let mut layout = if using_current {
        crate::media_cenc::inspect_top_level_boxes(current_bytes, head_total_opt)
    } else {
        let head_end = head_total_opt
            .map_or(INITIAL_OPEN_RANGE_CHUNK_BYTES as u64, |t| {
                t.min(INITIAL_OPEN_RANGE_CHUNK_BYTES as u64)
            });
        let (buf, head_total) = fetch_cenc_bytes_window(
            url,
            0,
            head_end,
            seg_pipe,
            public_dns,
            hls_unwrap,
            deadline,
        )
        .await?;
        head_total_opt = head_total.or(head_total_opt);
        let slot = fetched_head.insert(buf);
        crate::media_cenc::inspect_top_level_boxes(slot.as_slice(), head_total_opt)
    };

    if matches!(layout, crate::media_cenc::TopLevelLayout::NeedMoreHead { .. })
        && using_current
        && current_bytes.len() < INITIAL_OPEN_RANGE_CHUNK_BYTES
        && head_total_opt.is_none_or(|t| (current_bytes.len() as u64) < t)
    {
        let head_end = head_total_opt
            .map_or(INITIAL_OPEN_RANGE_CHUNK_BYTES as u64, |t| {
                t.min(INITIAL_OPEN_RANGE_CHUNK_BYTES as u64)
            });
        let (buf, head_total) = fetch_cenc_bytes_window(
            url,
            0,
            head_end,
            seg_pipe,
            public_dns,
            hls_unwrap,
            deadline,
        )
        .await?;
        head_total_opt = head_total.or(head_total_opt);
        using_current = false;
        let slot = fetched_head.insert(buf);
        layout = crate::media_cenc::inspect_top_level_boxes(slot.as_slice(), head_total_opt);
    }

    let head_slice: &[u8] = if using_current {
        current_bytes
    } else {
        fetched_head.as_deref().unwrap_or(&[])
    };
    let total_size = head_total_opt;

    let parsed_moov = match layout {
        crate::media_cenc::TopLevelLayout::MoovComplete {
            moov_start,
            moov_end,
        } => {
            let s = moov_start as usize;
            let e = moov_end as usize;
            crate::media_cenc::parse_moov_in_region_async(
                head_slice[s..e].to_vec(),
                moov_start,
                keyset,
            )
            .await
            .map_err(RangeError::Fatal)?
        }
        crate::media_cenc::TopLevelLayout::NeedMoovRange { start, end } => {
            let target_end = match end {
                Some(e) => e,
                None => start.saturating_add(crate::media_cenc::MAX_CENC_MOOV_BYTES as u64),
            };
            if target_end <= start
                || target_end - start > crate::media_cenc::MAX_CENC_MOOV_BYTES as u64
            {
                return Err(RangeError::Fatal(
                    "MP4 moov box exceeds safety size limit".into(),
                ));
            }
            let region = if parsed.start <= start && parsed.end.saturating_add(1) >= target_end {
                let s = (start - parsed.start) as usize;
                let e = (target_end - parsed.start) as usize;
                current_bytes[s..e].to_vec()
            } else {
                let (buf, _) = fetch_cenc_bytes_window(
                    url,
                    start,
                    target_end,
                    seg_pipe,
                    public_dns,
                    hls_unwrap,
                    deadline,
                )
                .await?;
                buf
            };
            crate::media_cenc::parse_moov_in_region_async(region, start, keyset)
                .await
                .map_err(RangeError::Fatal)?
        }
        crate::media_cenc::TopLevelLayout::NeedMoreHead { next_offset } => {
            let probe_end = total_size
                .map(|t| t.min(next_offset.saturating_add(MAX_RANGE_CHUNK_BYTES as u64)))
                .unwrap_or_else(|| next_offset.saturating_add(MAX_RANGE_CHUNK_BYTES as u64));
            if probe_end <= next_offset
                || probe_end - next_offset > crate::media_cenc::MAX_CENC_MOOV_BYTES as u64
            {
                return Ok(CencIndexResolution::Ready(Arc::new(
                    crate::media_cenc::Mp4CencIndex::passthrough(),
                )));
            }
            let (region, _) = fetch_cenc_bytes_window(
                url,
                next_offset,
                probe_end,
                seg_pipe,
                public_dns,
                hls_unwrap,
                deadline,
            )
            .await?;
            crate::media_cenc::parse_moov_in_region_async(region, next_offset, keyset)
                .await
                .map_err(RangeError::Fatal)?
        }
        crate::media_cenc::TopLevelLayout::Fragmented => {
            return Ok(CencIndexResolution::FallbackToSegment);
        }
        crate::media_cenc::TopLevelLayout::NotMp4 => {
            let idx = Arc::new(crate::media_cenc::Mp4CencIndex::passthrough());
            let definite =
                head_slice.len() >= 64 || total_size.is_some_and(|t| head_slice.len() as u64 >= t);
            if definite
                && range_cache_scope() == scope
                && crate::media_referer::scoped_decrypt_plan_id(url) == plan_id
            {
                crate::media_cenc::store_cached_index(cache_key, Arc::clone(&idx));
            }
            return Ok(CencIndexResolution::Ready(idx));
        }
    };

    match parsed_moov {
        crate::media_cenc::ParsedMoov::Fragmented { .. } => {
            Ok(CencIndexResolution::FallbackToSegment)
        }
        crate::media_cenc::ParsedMoov::Indexed(index) => {
            let arc = Arc::new(index);
            if range_cache_scope() == scope
                && crate::media_referer::scoped_decrypt_plan_id(url) == plan_id
            {
                crate::media_cenc::store_cached_index(cache_key, Arc::clone(&arc));
            }
            Ok(CencIndexResolution::Ready(arc))
        }
    }
}

fn window_query_from_upstream(req_range: &UpstreamRange) -> WindowQuery {
    match req_range.kind {
        ClampedRangeKind::Bounded { start, end } => WindowQuery::Bounded {
            start,
            end,
            allow_streaming_prefix: false,
        },
        ClampedRangeKind::OpenEnded { start, end } => WindowQuery::OpenEnded {
            start,
            max_end: Some(end),
        },
        ClampedRangeKind::Suffix { suffix } => WindowQuery::Suffix { suffix },
    }
}

async fn fetch_range_with_retries(
    url: &str,
    req_range: &UpstreamRange,
    scope: RangeCacheScope,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
) -> RangeFlightOutcome {
    if let Some(hit) = lookup_cached_range(scope, url, req_range) {
        return RangeFlightOutcome::Partial {
            mime: hit.mime,
            parsed: ParsedContentRange {
                start: hit.start,
                end: hit.end,
                total: hit.total,
                len: (hit.end - hit.start) + 1,
            },
            bytes: hit.bytes,
            slice_start: hit.slice_start,
            slice_end: hit.slice_end,
        };
    }
    if let Some(hit) =
        lookup_stream_window_cache(scope, url, window_query_from_upstream(req_range))
    {
        let (bytes, slice_start, slice_end) = match hit.body {
            MediaBody::Shared { data, start, end } => (data, start, end),
            MediaBody::Owned(buf) => {
                let len = buf.len();
                (Arc::new(buf), 0, len)
            }
            MediaBody::Static(buf) => {
                let len = buf.len();
                (Arc::new(buf.to_vec()), 0, len)
            }
            MediaBody::SharedStr(s) => {
                let len = s.len();
                (Arc::new(s.as_bytes().to_vec()), 0, len)
            }
        };
        return RangeFlightOutcome::Partial {
            mime: hit.mime,
            parsed: ParsedContentRange {
                start: hit.start,
                end: hit.end,
                total: hit.total,
                len: (hit.end - hit.start) + 1,
            },
            bytes,
            slice_start,
            slice_end,
        };
    }

    let plan = crate::media_referer::lookup_stream_decrypt_with_role(url).and_then(|(p, role)| {
        (role != crate::media_referer::DecryptUrlRole::ChildPlaylist).then_some(p)
    });
    let plan_id = plan.as_deref().map_or(0, |p| p.id);
    let parsed_url = url::Url::parse(url).ok();
    let host = parsed_url
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(prefers_public_dns(&host));
    let deadline = Instant::now() + Duration::from_secs(WALL_DEADLINE_SECS);

    let mut last_err = String::from("network error");
    for attempt in 0u32..3 {
        let using_public_dns = public_dns.load(Ordering::Relaxed);
        match fetch_range_once(
            url,
            req_range,
            attempt + 1,
            using_public_dns,
            hls_unwrap,
            deadline,
        )
        .await
        {
            Ok(outcome) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                return match outcome {
                    RangeOutcome::Partial {
                        ctype,
                        parsed,
                        mut bytes,
                    } => {
                        let mut mime = infer_mime(url, ctype.as_deref());
                        if let Some(ref plan) = plan {
                            if let Some(ref pipe) = plan.segment_bytes {
                                bytes = match crate::media_decrypt::transform_window_async(
                                    Arc::clone(pipe),
                                    parsed.start,
                                    bytes,
                                )
                                .await
                                {
                                    Ok(dec) => dec,
                                    Err(message) => {
                                        return RangeFlightOutcome::Error {
                                            status: 502,
                                            message,
                                        };
                                    }
                                };
                                if parsed.start == 0 {
                                    if looks_like_playlist_prefix(&bytes) {
                                        return RangeFlightOutcome::FallbackToSegment;
                                    }
                                    if mime == "application/octet-stream" {
                                        let sniffed =
                                            crate::media_unwrap::sniff_unwrapped_mime(&bytes);
                                        if sniffed != "application/octet-stream" {
                                            mime = sniffed.to_string();
                                        }
                                    }
                                }
                            }
                            if let Some(ref keyset) = plan.mp4_cenc {
                                match ensure_cenc_index(
                                    url,
                                    scope,
                                    plan.id,
                                    Arc::clone(keyset),
                                    plan.segment_bytes.as_ref(),
                                    parsed,
                                    &bytes,
                                    using_public_dns,
                                    hls_unwrap,
                                    deadline,
                                )
                                .await
                                {
                                    Ok(CencIndexResolution::Ready(index)) => {
                                        let decrypted = !index.is_passthrough();
                                        let need_cbc_expand = if index.has_cbc() {
                                            let (a_start, raw_end) =
                                                index.expand_cbc_window(parsed.start, parsed.end);
                                            let a_end = parsed
                                                .total
                                                .map_or(raw_end, |t| raw_end.min(t.saturating_sub(1)));
                                            (a_start < parsed.start || a_end > parsed.end)
                                                .then_some((a_start, a_end))
                                        } else {
                                            None
                                        };
                                        if let Some((a_start, a_end)) = need_cbc_expand {
                                            let aligned_len = a_end
                                                .saturating_sub(a_start)
                                                .saturating_add(1);
                                            if aligned_len > MAX_CBC_ALIGNED_WINDOW_BYTES as u64 {
                                                return RangeFlightOutcome::FallbackToSegment;
                                            }
                                            let (aligned_raw, _) = match fetch_cenc_bytes_window(
                                                url,
                                                a_start,
                                                a_end.saturating_add(1),
                                                plan.segment_bytes.as_ref(),
                                                using_public_dns,
                                                hls_unwrap,
                                                deadline,
                                            )
                                            .await
                                            {
                                                Ok(v) => v,
                                                Err(err) => {
                                                    let message = err.text().to_string();
                                                    return RangeFlightOutcome::Error {
                                                        status: proxy_err_status(&message),
                                                        message,
                                                    };
                                                }
                                            };
                                            if aligned_raw.len() as u64 != aligned_len {
                                                return RangeFlightOutcome::FallbackToSegment;
                                            }
                                            let aligned_dec =
                                                match crate::media_cenc::decrypt_window_async(
                                                    index,
                                                    a_start,
                                                    aligned_raw,
                                                )
                                                .await
                                                {
                                                    Ok(dec) => dec,
                                                    Err(message) => {
                                                        return RangeFlightOutcome::Error {
                                                            status: 502,
                                                            message,
                                                        };
                                                    }
                                                };
                                            let cut_s = (parsed.start - a_start) as usize;
                                            let cut_e =
                                                cut_s + (parsed.end - parsed.start + 1) as usize;
                                            if cut_e > aligned_dec.len() {
                                                return RangeFlightOutcome::FallbackToSegment;
                                            }
                                            bytes = aligned_dec[cut_s..cut_e].to_vec();
                                        } else {
                                            match crate::media_cenc::decrypt_window_async(
                                                index,
                                                parsed.start,
                                                bytes,
                                            )
                                            .await
                                            {
                                                Ok(dec) => bytes = dec,
                                                Err(message) => {
                                                    return RangeFlightOutcome::Error {
                                                        status: 502,
                                                        message,
                                                    };
                                                }
                                            }
                                        }
                                        if decrypted && mime == "application/octet-stream" {
                                            mime = "video/mp4".into();
                                        }
                                    }
                                    Ok(CencIndexResolution::SkipTinyHeadProbe) => {}
                                    Ok(CencIndexResolution::FallbackToSegment) => {
                                        return RangeFlightOutcome::FallbackToSegment;
                                    }
                                    Err(err) => {
                                        let message = err.text().to_string();
                                        return RangeFlightOutcome::Error {
                                            status: proxy_err_status(&message),
                                            message,
                                        };
                                    }
                                }
                            }
                        }
                        let len = bytes.len();
                        let arc = Arc::new(bytes);
                        if plan_id == crate::media_referer::scoped_decrypt_plan_id(url) {
                            store_cached_range(
                                scope,
                                url,
                                &req_range.header,
                                &mime,
                                parsed,
                                Arc::clone(&arc),
                            );
                            let is_head = parsed.start == 0;
                            let is_tail = parsed
                                .total
                                .is_some_and(|t| parsed.end.checked_add(1) == Some(t));
                            if !is_head && !is_tail && len > INITIAL_OPEN_RANGE_CHUNK_BYTES {
                                if let Some(total) = parsed.total {
                                    store_stream_window_bytes(
                                        scope,
                                        url,
                                        plan_id,
                                        &mime,
                                        parsed.start,
                                        total,
                                        &arc,
                                    );
                                }
                            }
                        }
                        RangeFlightOutcome::Partial {
                            mime,
                            parsed,
                            bytes: arc,
                            slice_start: 0,
                            slice_end: len,
                        }
                    }
                    RangeOutcome::Unsatisfiable { content_range } => {
                        RangeFlightOutcome::Unsatisfiable { content_range }
                    }
                    RangeOutcome::FullBody { ctype, mut bytes } => {
                        let mut mime = infer_mime(url, ctype.as_deref());
                        if let Some(ref plan) = plan {
                            if plan.has_segment_transform() {
                                match crate::media_decrypt::decrypt_segment_buffer_async(
                                    mime,
                                    bytes,
                                    Arc::clone(plan),
                                )
                                .await
                                {
                                    Ok((dec, new_mime)) => {
                                        bytes = dec;
                                        mime = new_mime;
                                    }
                                    Err(message) => {
                                        return RangeFlightOutcome::Error {
                                            status: 502,
                                            message,
                                        };
                                    }
                                }
                            }
                        }
                        let len = bytes.len() as u64;
                        let arc = Arc::new(bytes);
                        if len > 0 && plan_id == crate::media_referer::scoped_decrypt_plan_id(url) {
                            store_cached_range(
                                scope,
                                url,
                                &req_range.header,
                                &mime,
                                ParsedContentRange {
                                    start: 0,
                                    end: len - 1,
                                    total: Some(len),
                                    len,
                                },
                                Arc::clone(&arc),
                            );
                        }
                        RangeFlightOutcome::FullBody { mime, bytes: arc }
                    }
                    RangeOutcome::FallbackToSegment => RangeFlightOutcome::FallbackToSegment,
                };
            }
            Err(err) => {
                let text = err.text().to_string();
                if using_public_dns {
                    mark_public_dns(&host, false);
                } else if parsed_url
                    .as_ref()
                    .is_some_and(|t| crate::media_dns::eligible(t, &text))
                {
                    public_dns.store(true, Ordering::Relaxed);
                }
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "media_range.attempt_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(url),
                            "attempt": attempt + 1,
                            "error_kind": crate::playback_log::error_kind(&text),
                            "media_error_code": media_error_code(&text),
                            "transport": "buffered",
                        }),
                    );
                }
                last_err = text;
                if matches!(err, RangeError::Fatal(_)) {
                    break;
                }
                if crate::net::is_proxy_error(&last_err) {
                    heal_client(&last_err);
                } else {
                    crate::net_pool::heal_host_for_error(&last_err, &host);
                }
                if attempt + 1 < 3 {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }

    RangeFlightOutcome::Error {
        status: proxy_err_status(&last_err),
        message: last_err,
    }
}

async fn coalesce_range<F, Fut>(key: String, fetch: F) -> RangeFlightOutcome
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = RangeFlightOutcome>,
{
    let load = {
        let mut requests = RANGE_LOADING.lock().unwrap_or_else(|e| e.into_inner());
        requests.retain(|_, req| req.strong_count() > 0);
        if let Some(existing) = requests.get(&key).and_then(Weak::upgrade) {
            existing
        } else {
            let cell = Arc::new(RangeFlightCell::new());
            requests.insert(key.clone(), Arc::downgrade(&cell));
            cell
        }
    };
    let result = load.get_or_init(fetch).await.clone();
    {
        let mut requests = RANGE_LOADING.lock().unwrap_or_else(|e| e.into_inner());
        let should_remove =
            matches!(result, RangeFlightOutcome::Error { .. }) || Arc::strong_count(&load) == 1;
        if should_remove
            && requests
                .get(&key)
                .and_then(Weak::upgrade)
                .is_some_and(|req| Arc::ptr_eq(&req, &load))
        {
            requests.remove(&key);
        }
    }
    drop(load);
    result
}

fn preheat_empty_response() -> Response<MediaBody> {
    respond_body(
        204,
        "application/octet-stream",
        MediaBody::Static(b""),
        "no-store",
    )
}

async fn try_range(
    url: &str,
    range: Option<&str>,
    origin: &str,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    preheat: bool,
) -> Option<Response<MediaBody>> {
    let raw_range = range?;
    if looks_like_playlist_url(url)
        || crate::media_prefetch::is_tracked_segment(url)
        || crate::media_unwrap::should_bypass_range(hls_unwrap, url)
        || crate::media_referer::lookup_stream_decrypt_with_role(url).is_some_and(|(plan, role)| {
            role == crate::media_referer::DecryptUrlRole::ChildPlaylist || !plan.is_range_compatible()
        })
    {
        return None;
    }
    let req_range = parse_and_clamp_range(raw_range)?;
    if !preheat {
        crate::media_prefetch::on_segment_access(url);
    }

    let scope = range_cache_scope_with(hls_unwrap);
    if let Some(hit) = lookup_cached_range(scope, url, &req_range) {
        let response = if preheat {
            preheat_empty_response()
        } else {
            build_partial_body_response(
                &hit.mime,
                hit.start,
                hit.end,
                hit.total,
                MediaBody::shared_slice(hit.bytes, hit.slice_start, hit.slice_end),
            )
        };
        return Some(with_media_cache_hit(response, "range"));
    }
    if let Some(hit) =
        lookup_stream_window_cache(scope, url, window_query_from_upstream(&req_range))
    {
        let response = if preheat {
            preheat_empty_response()
        } else {
            build_partial_body_response(&hit.mime, hit.start, hit.end, hit.total, hit.body)
        };
        return Some(with_media_cache_hit(response, "range"));
    }

    let mut flight_key = range_key_prefix(scope, url);
    flight_key.push_str(&req_range.header);
    match coalesce_range(flight_key, || {
        fetch_range_with_retries(url, &req_range, scope, hls_unwrap)
    })
    .await
    {
        RangeFlightOutcome::Partial { .. } | RangeFlightOutcome::FullBody { .. } if preheat => {
            Some(preheat_empty_response())
        }
        RangeFlightOutcome::Partial {
            mime,
            parsed,
            bytes,
            slice_start,
            slice_end,
        } => Some(build_partial_body_response(
            &mime,
            parsed.start,
            parsed.end,
            parsed.total,
            MediaBody::shared_slice(bytes, slice_start, slice_end),
        )),
        RangeFlightOutcome::Unsatisfiable { content_range } => {
            Some(build_unsatisfiable_body_response(&content_range))
        }
        RangeFlightOutcome::FullBody { mime, bytes } => match Arc::try_unwrap(bytes) {
            Ok(owned) => Some(
                apply_byte_range(segment_response(url, Some(&mime), owned, origin), range)
                    .map(MediaBody::Owned),
            ),
            Err(shared) => Some(serve_cached_body(
                &mime,
                shared,
                range,
                PROXIED_MEDIA_CACHE_CONTROL,
            )),
        },
        RangeFlightOutcome::FallbackToSegment => None,
        RangeFlightOutcome::Error { status, message } => Some(respond_error(status, message)),
    }
}

/// Prefetch, rewrite, and index the sole child playlist of a single-variant master
/// playlist via `load_segment_raw` so an incoming `/seg?u=<child>` coalesces in
/// `SEG_LOADING` with zero duplicate upstream fetch and immediately warms key/init/seg0..1.
pub(crate) async fn prefetch_variant_playlist(
    url: &str,
    prefix: &str,
    clear_epoch: u64,
    group_id: u64,
    skip_init: bool,
) {
    let pl_scope = playlist_cache_scope();
    if crate::media_referer::is_inline_media_url(url) {
        let Some((text, base_url)) = crate::media_referer::resolve_inline_playlist(url) else {
            return;
        };
        if playlist_cache_scope() != pl_scope
            || !crate::media_prefetch::is_group_active(clear_epoch, group_id)
        {
            return;
        }
        let base = base_url.as_deref().unwrap_or("");
        let _ = rewrite_playlist_core_inner(
            url,
            base,
            &text,
            prefix,
            true,
            false,
            false,
            Some((clear_epoch, group_id)),
            Some(skip_init),
        );
        return;
    }
    let pl_key = playlist_cache_key(pl_scope, prefix, url);
    if get_cached_playlist(&pl_key).is_some() {
        return;
    }
    let Ok((ctype, bytes, base)) = load_segment_raw_with_unwrap(url, pl_scope.hls_unwrap).await else {
        return;
    };
    if playlist_cache_scope() != pl_scope
        || !crate::media_prefetch::is_group_active(clear_epoch, group_id)
    {
        return;
    }
    let is_playlist = is_nested_playlist(ctype.as_deref(), &bytes);
    if !is_playlist {
        return;
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return;
    };
    let rewritten = rewrite_playlist_core_inner(
        url,
        base.as_deref().unwrap_or(url),
        text,
        prefix,
        true,
        false,
        false,
        Some((clear_epoch, group_id)),
        Some(skip_init),
    );
    store_cached_playlist(pl_scope, pl_key, url, Arc::new(rewritten));
}

/// Unified `/seg` dispatcher: serves bounded upstream byte ranges for uncached
/// direct media, or falls back to the cached HLS segment/sub-playlist pipeline.
/// Rewritten nested variant playlists are cached in `PL_CACHE` as zero-copy `SharedStr`.
/// When `preheat` is true, warms the Rust cache (`SEG_CACHE` or bounded `RANGE_CACHE`
/// when `Range` is supplied) without cancelling active playback lookahead, returning
/// `204 No Content` for binary payloads to avoid copying 1–4 MiB over IPC, while still
/// returning rewritten `200 OK` text for nested variant playlists.
pub(crate) async fn serve_segment(
    url: &str,
    range: Option<&str>,
    origin: &str,
    preheat: bool,
) -> Response<MediaBody> {
    if crate::media_referer::is_inline_media_url(url) {
        if let Some((text, base_url)) = crate::media_referer::resolve_inline_playlist(url) {
            let base = base_url.as_deref().unwrap_or("");
            let rewritten = rewrite_playlist_core(url, base, &text, origin, true, preheat);
            return respond_body(
                200,
                "application/vnd.apple.mpegurl",
                MediaBody::SharedStr(Arc::new(rewritten)),
                "no-store",
            );
        }
        return match crate::media_referer::resolve_inline_key(url) {
            Some(_) if preheat => {
                respond_body(204, "application/octet-stream", MediaBody::Static(b""), "no-store")
            }
            Some(bytes) => serve_cached_body("application/octet-stream", bytes, range, "no-store"),
            None => respond_body(404, "text/plain", MediaBody::Static(b"not found"), "no-store"),
        };
    }
    let hls_unwrap = crate::source::active_hls_unwrap();
    let pl_scope = playlist_cache_scope_with(hls_unwrap);
    let may_be_cached_pl =
        looks_like_playlist_url(url) || PL_CACHE_NON_EXT_COUNT.load(Ordering::Relaxed) > 0;
    let pl_key = may_be_cached_pl.then(|| playlist_cache_key(pl_scope, origin, url));
    if let Some(ref key) = pl_key {
        if let Some(hit) = get_cached_playlist(key) {
            if !preheat {
                crate::media_prefetch::activate_playlist(url);
            }
            let response = respond_body(
                200,
                "application/vnd.apple.mpegurl",
                MediaBody::SharedStr(hit),
                PROXIED_MEDIA_CACHE_CONTROL,
            );
            return with_media_cache_hit(response, "playlist");
        }
    }
    let cached = get_cached_segment(url, hls_unwrap);
    let cache_hit = cached.is_some();
    let finish = |response| {
        if cache_hit {
            with_media_cache_hit(response, "segment")
        } else {
            response
        }
    };
    let loaded = if let Some((ctype, bytes)) = cached {
        if !preheat {
            crate::media_prefetch::on_segment_access(url);
        }
        Ok((Some(ctype), bytes, None))
    } else {
        if let Some(resp) = try_range(url, range, origin, hls_unwrap, preheat).await {
            return resp;
        }
        if preheat && range.is_some() {
            return preheat_empty_response();
        }
        if preheat {
            load_segment_raw_with_unwrap(url, hls_unwrap).await
        } else {
            load_segment(url, hls_unwrap).await
        }
    };
    match loaded {
        Ok((ctype, bytes, base)) => {
            let is_playlist = is_nested_playlist(ctype.as_deref(), &bytes);
            if is_playlist {
                return finish(match std::str::from_utf8(&bytes) {
                    Ok(text) => {
                        let still_current = playlist_cache_scope() == pl_scope;
                        let pl_key = pl_key.unwrap_or_else(|| playlist_cache_key(pl_scope, origin, url));
                        let rewritten = if !still_current || preheat || base.is_some() {
                            rewrite_playlist_core(url, base.as_deref().unwrap_or(url), text, origin, still_current, preheat)
                        } else {
                            rewrite_playlist(url, text, origin)
                        };
                        let arc = Arc::new(rewritten);
                        store_cached_playlist(pl_scope, pl_key, url, arc.clone());
                        respond_body(
                            200,
                            "application/vnd.apple.mpegurl",
                            MediaBody::SharedStr(arc),
                            PROXIED_MEDIA_CACHE_CONTROL,
                        )
                    }
                    Err(_) => {
                        let msg = crate::media_unwrap::playlist_error(
                            "segment_or_key",
                            url,
                            "invalid_utf8",
                            "invalid playlist encoding",
                            ctype.as_deref(),
                            &bytes,
                        );
                        respond_error(502, msg)
                    }
                });
            }
            if preheat {
                return finish(respond_body(
                    204,
                    "application/octet-stream",
                    MediaBody::Static(b""),
                    "no-store",
                ));
            }
            finish(serve_cached_body(
                ctype.as_deref().unwrap_or("application/octet-stream"),
                bytes,
                range,
                PROXIED_MEDIA_CACHE_CONTROL,
            ))
        }
        Err(e) => respond_error(proxy_err_status(&e), e),
    }
}

/* ───────────── Loopback direct-media streaming passthrough (Linux / iOS / HarmonyOS) ───────────── */

#[cfg(any(target_os = "linux", target_os = "ios", test))]
const STREAM_BODY_TIMEOUT: Duration = Duration::from_secs(6 * 3600);
#[cfg(any(target_os = "linux", target_os = "ios", test))]
const STREAM_CHUNK_TIMEOUT: Duration = Duration::from_secs(20);
#[cfg(any(target_os = "linux", target_os = "ios", test))]
const STREAM_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(any(target_os = "linux", target_os = "ios", test))]
const MAX_UNBOUNDED_STREAM_BYTES: u64 = 512 * 1024 * 1024;

#[cfg(any(target_os = "linux", target_os = "ios", test))]
struct StreamDecryptState {
    seg_pipe: Option<Arc<crate::media_decrypt::ByteTransformPipeline>>,
    cenc: Option<Arc<crate::media_cenc::Mp4CencIndex>>,
    base_offset: u64,
    first_chunk_seg_transformed: bool,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
struct StreamCacheRecorder {
    scope: RangeCacheScope,
    url: Arc<str>,
    plan_id: u64,
    mime: String,
    total: u64,
    pending_start: u64,
    pending: Vec<u8>,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
impl StreamCacheRecorder {
    fn new(
        scope: RangeCacheScope,
        url: Arc<str>,
        plan_id: u64,
        mime: String,
        total: u64,
        start_offset: u64,
    ) -> Self {
        Self {
            scope,
            url,
            plan_id,
            mime,
            total,
            pending_start: start_offset,
            pending: Vec::new(),
        }
    }

    fn flush_pending(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let bytes = std::mem::take(&mut self.pending);
        let start = self.pending_start;
        self.pending_start = start.saturating_add(bytes.len() as u64);
        store_stream_window_chunk(
            self.scope,
            &self.url,
            self.plan_id,
            &self.mime,
            start,
            self.total,
            Arc::new(bytes),
        );
    }

    fn push(&mut self, mut offset: u64, mut data: &[u8]) {
        if data.is_empty() || self.total == 0 {
            return;
        }
        if !self.pending.is_empty()
            && self
                .pending_start
                .saturating_add(self.pending.len() as u64)
                != offset
        {
            self.flush_pending();
        }
        if self.pending.is_empty() {
            self.pending_start = offset;
        }
        while !data.is_empty() {
            let space = STREAM_WINDOW_CHUNK_BYTES.saturating_sub(self.pending.len());
            if space == 0 {
                self.flush_pending();
                self.pending_start = offset;
                continue;
            }
            let take = data.len().min(space);
            if self.pending.capacity() == 0 {
                let cap = if data.len() >= STREAM_WINDOW_CHUNK_BYTES {
                    STREAM_WINDOW_CHUNK_BYTES
                } else {
                    data.len().max(16 * 1024).min(STREAM_WINDOW_CHUNK_BYTES)
                };
                self.pending.reserve(cap);
            }
            self.pending.extend_from_slice(&data[..take]);
            data = &data[take..];
            offset = offset.saturating_add(take as u64);
            if self.pending.len() >= STREAM_WINDOW_CHUNK_BYTES {
                self.flush_pending();
                self.pending_start = offset;
            }
        }
    }

    fn finish(&mut self) {
        self.flush_pending();
    }
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
impl Drop for StreamCacheRecorder {
    fn drop(&mut self) {
        self.flush_pending();
    }
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
pub(crate) struct StreamedSegment {
    pub(crate) status: StatusCode,
    pub(crate) mime: String,
    pub(crate) content_length: Option<u64>,
    pub(crate) content_range: Option<String>,
    pub(crate) accept_ranges: bool,
    first_chunk: Vec<u8>,
    upstream: Option<reqwest::Response>,
    decrypt: Option<StreamDecryptState>,
    cache: Option<StreamCacheRecorder>,
    resource: Option<String>,
    started: Option<Instant>,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
pub(crate) enum StreamDecision {
    FallbackToBuffered,
    Buffered(Response<MediaBody>),
    Stream(StreamedSegment),
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
enum StreamOpenOutcome {
    Stream(Box<StreamedSegment>),
    FallbackToBuffered,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
#[derive(Clone, Copy)]
enum StreamRangeKind {
    Open { start: u64 },
    Bounded { start: u64, end: u64 },
    Suffix { suffix: u64 },
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
struct StreamRange {
    header: String,
    starts_at_zero: bool,
    kind: StreamRangeKind,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
impl StreamRange {
    /// Compute a bounded `MAX_RANGE_CHUNK_BYTES` (2 MiB) fallback Range header
    /// when a chunk-capped CDN rejects an unbounded or oversized GET with 403.
    fn bounded_fallback_for(req_range: Option<&StreamRange>) -> Option<(String, bool)> {
        let max_chunk = MAX_RANGE_CHUNK_BYTES as u64;
        match req_range.map(|r| r.kind) {
            None => Some((format!("bytes=0-{}", max_chunk - 1), true)),
            Some(StreamRangeKind::Open { start }) => {
                let end = start.saturating_add(max_chunk - 1);
                Some((format!("bytes={start}-{end}"), start == 0))
            }
            Some(StreamRangeKind::Bounded { start, end })
                if end.saturating_sub(start).saturating_add(1) > max_chunk =>
            {
                let clamped = start.saturating_add(max_chunk - 1);
                Some((format!("bytes={start}-{clamped}"), start == 0))
            }
            Some(StreamRangeKind::Bounded { .. } | StreamRangeKind::Suffix { .. }) => None,
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn parse_stream_range(raw: &str) -> Option<StreamRange> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    if first.is_empty() {
        let suffix = parse_u64_digits(last)?;
        if suffix == 0 {
            return None;
        }
        return Some(StreamRange {
            header: format!("bytes=-{suffix}"),
            starts_at_zero: false,
            kind: StreamRangeKind::Suffix { suffix },
        });
    }
    let start = parse_u64_digits(first)?;
    if last.is_empty() {
        return Some(StreamRange {
            header: format!("bytes={start}-"),
            starts_at_zero: start == 0,
            kind: StreamRangeKind::Open { start },
        });
    }
    let end = parse_u64_digits(last)?;
    if end < start {
        return None;
    }
    Some(StreamRange {
        header: format!("bytes={start}-{end}"),
        starts_at_zero: start == 0,
        kind: StreamRangeKind::Bounded { start, end },
    })
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn header_content_length(resp: &reqwest::Response) -> Option<u64> {
    resp.headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| parse_u64_digits(v.trim()))
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn upstream_accepts_ranges(resp: &reqwest::Response) -> bool {
    !resp
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("none"))
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
async fn read_first_chunk(
    resp: &mut reqwest::Response,
    deadline: Instant,
) -> Result<Vec<u8>, RangeError> {
    loop {
        let budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        let next = tokio::time::timeout(budget, resp.chunk())
            .await
            .map_err(|_| RangeError::Retryable("NET_TIMEOUT".into()))?
            .map_err(|e| {
                let text = err_text(&e);
                if is_retryable_error(&text) {
                    RangeError::Retryable(text)
                } else {
                    RangeError::Fatal(text)
                }
            })?;
        match next {
            Some(chunk) if chunk.is_empty() => continue,
            Some(chunk) => return Ok(Vec::from(chunk)),
            None => return Ok(Vec::new()),
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
enum StreamDecryptPrep {
    Ready {
        first_chunk: Vec<u8>,
        stream_eof: bool,
        decrypt: Option<StreamDecryptState>,
    },
    FallbackToBuffered,
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
#[allow(clippy::too_many_arguments)]
async fn prepare_stream_decrypt(
    url: &str,
    plan: &Arc<crate::media_decrypt::StreamDecryptPlan>,
    is_partial: bool,
    base_offset: u64,
    expected_len: Option<u64>,
    total_size: Option<u64>,
    is_tiny_head_probe: bool,
    mut first_chunk: Vec<u8>,
    resp: &mut reqwest::Response,
    mime: &mut String,
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    deadline: Instant,
) -> Result<StreamDecryptPrep, RangeError> {
    if let Some(ref pipe) = plan.segment_bytes {
        first_chunk = crate::media_decrypt::transform_window_async(
            Arc::clone(pipe),
            base_offset,
            first_chunk,
        )
        .await
        .map_err(RangeError::Fatal)?;
    }
    if base_offset == 0 {
        if looks_like_playlist_prefix(&first_chunk)
            || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &first_chunk)
        {
            return Ok(StreamDecryptPrep::FallbackToBuffered);
        }
        if plan.segment_bytes.is_some() && *mime == "application/octet-stream" {
            let sniffed = crate::media_unwrap::sniff_unwrapped_mime(&first_chunk);
            if sniffed != "application/octet-stream" {
                *mime = sniffed.to_string();
            }
        }
    }

    if let Some(ref keyset) = plan.mp4_cenc {
        if !is_tiny_head_probe {
            let scope = range_cache_scope_with(hls_unwrap);
            let cache_key = format!(
                "{}:{}:{}:{}:{url}",
                u8::from(scope.req_scope.strict),
                scope.req_scope.generation,
                scope.generation,
                plan.id
            );
            let mut head_buf = first_chunk;
            let mut stream_eof =
                head_buf.is_empty() || expected_len.is_some_and(|l| head_buf.len() as u64 >= l);
            let index = if let Some(hit) = crate::media_cenc::get_cached_index(&cache_key) {
                hit
            } else {
                if base_offset == 0 {
                    // For fast-start MP4s, pull `moov` directly off the open upstream
                    // connection instead of opening a redundant Range request.
                    loop {
                        if stream_eof
                            || head_buf.len() >= crate::media_cenc::MAX_CENC_MOOV_BYTES
                            || expected_len.is_some_and(|l| head_buf.len() as u64 >= l)
                        {
                            break;
                        }
                        let need_more = if head_buf.len() < 12 {
                            true
                        } else {
                            match crate::media_cenc::inspect_top_level_boxes(&head_buf, total_size)
                            {
                                crate::media_cenc::TopLevelLayout::MoovComplete { .. }
                                | crate::media_cenc::TopLevelLayout::Fragmented
                                | crate::media_cenc::TopLevelLayout::NotMp4 => false,
                                crate::media_cenc::TopLevelLayout::NeedMoreHead { next_offset } => {
                                    next_offset < INITIAL_OPEN_RANGE_CHUNK_BYTES as u64
                                        && (head_buf.len() as u64)
                                            < INITIAL_OPEN_RANGE_CHUNK_BYTES as u64
                                }
                                crate::media_cenc::TopLevelLayout::NeedMoovRange { start, end } => {
                                    match end {
                                        Some(target_end) => {
                                            start <= head_buf.len() as u64
                                                && target_end
                                                    <= crate::media_cenc::MAX_CENC_MOOV_BYTES as u64
                                                && (head_buf.len() as u64) < target_end
                                                && expected_len.is_none_or(|l| target_end <= l)
                                        }
                                        None => false,
                                    }
                                }
                            }
                        };
                        if !need_more {
                            break;
                        }
                        let mut next = read_first_chunk(resp, deadline).await?;
                        if next.is_empty() {
                            stream_eof = true;
                            break;
                        }
                        crate::media_stats::record_rx(next.len() as u64);
                        let chunk_off = head_buf.len() as u64;
                        if let Some(limit) = expected_len {
                            let rem = limit.saturating_sub(chunk_off);
                            if next.len() as u64 > rem {
                                if is_partial {
                                    return Err(RangeError::Retryable(
                                        "upstream range response exceeded content-range".into(),
                                    ));
                                }
                                next.truncate(rem as usize);
                                stream_eof = true;
                            }
                        }
                        if let Some(ref pipe) = plan.segment_bytes {
                            next = crate::media_decrypt::transform_window_async(
                                Arc::clone(pipe),
                                chunk_off,
                                next,
                            )
                            .await
                            .map_err(RangeError::Fatal)?;
                        }
                        head_buf.extend_from_slice(&next);
                    }
                }
                let synthetic_end = if head_buf.is_empty() {
                    base_offset
                } else {
                    base_offset.saturating_add(head_buf.len() as u64 - 1)
                };
                let synthetic_parsed = ParsedContentRange {
                    start: base_offset,
                    end: synthetic_end,
                    total: total_size,
                    len: head_buf.len() as u64,
                };
                match ensure_cenc_index(
                    url,
                    scope,
                    plan.id,
                    Arc::clone(keyset),
                    plan.segment_bytes.as_ref(),
                    synthetic_parsed,
                    &head_buf,
                    public_dns,
                    hls_unwrap,
                    deadline,
                )
                .await?
                {
                    CencIndexResolution::Ready(idx) => idx,
                    CencIndexResolution::SkipTinyHeadProbe => {
                        Arc::new(crate::media_cenc::Mp4CencIndex::passthrough())
                    }
                    CencIndexResolution::FallbackToSegment => {
                        return Ok(StreamDecryptPrep::FallbackToBuffered);
                    }
                }
            };

            if index.has_cbc() {
                let req_end = expected_len
                    .filter(|&l| l > 0)
                    .map(|l| base_offset.saturating_add(l - 1))
                    .or_else(|| total_size.filter(|&t| t > 0).map(|t| t - 1));
                let cbc_unaligned = match req_end {
                    Some(end_inc) => {
                        let (a_start, raw_end) = index.expand_cbc_window(base_offset, end_inc);
                        let a_end = total_size
                            .map_or(raw_end, |t| raw_end.min(t.saturating_sub(1)));
                        a_start < base_offset || (is_partial && a_end > end_inc)
                    }
                    None => base_offset > 0,
                };
                if cbc_unaligned {
                    return Ok(StreamDecryptPrep::FallbackToBuffered);
                }
            }
            if !index.is_passthrough() && *mime == "application/octet-stream" {
                *mime = "video/mp4".into();
            }
            return Ok(StreamDecryptPrep::Ready {
                first_chunk: head_buf,
                stream_eof,
                decrypt: Some(StreamDecryptState {
                    seg_pipe: plan.segment_bytes.clone(),
                    cenc: Some(index),
                    base_offset,
                    first_chunk_seg_transformed: true,
                }),
            });
        }
    }

    let stream_eof =
        first_chunk.is_empty() || expected_len.is_some_and(|l| first_chunk.len() as u64 >= l);
    let decrypt = plan.segment_bytes.as_ref().map(|pipe| StreamDecryptState {
        seg_pipe: Some(Arc::clone(pipe)),
        cenc: None,
        base_offset,
        first_chunk_seg_transformed: true,
    });
    Ok(StreamDecryptPrep::Ready {
        first_chunk,
        stream_eof,
        decrypt,
    })
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
#[allow(clippy::too_many_arguments)]
async fn send_stream_attempt_with_referer_fallback(
    method: reqwest::Method,
    url: &str,
    range_header: Option<&str>,
    base_origin: &str,
    initial_target: Option<&url::Url>,
    resolved: &crate::media_referer::ResolvedMediaHeaders,
    attempt: u32,
    public_dns: bool,
    short_body_timeout: bool,
    forget_on_403: bool,
    deadline: Instant,
) -> Result<reqwest::Response, RangeError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining < Duration::from_secs(2) {
        return Err(RangeError::Retryable("NET_TIMEOUT".into()));
    }
    let attempt_timeout = remaining.min(Duration::from_secs(11));
    let body_timeout = if short_body_timeout {
        attempt_timeout
    } else {
        STREAM_BODY_TIMEOUT
    };
    let mut resp = send_upstream_attempt(
        method.clone(),
        url,
        range_header,
        resolved,
        public_dns,
        (attempt_timeout, body_timeout),
    )
    .await?;
    if !resolved.custom_referer
        && crate::media_referer::can_retry_without_referer(
            base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": crate::playback_log::resource_id(url), "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(11));
            let retry_body = if short_body_timeout {
                retry_timeout
            } else {
                STREAM_BODY_TIMEOUT
            };
            let without_ref = resolved.without_referer();
            let retry_resp = send_upstream_attempt(
                method,
                url,
                range_header,
                &without_ref,
                public_dns,
                (retry_timeout, retry_body),
            )
            .await?;
            if retry_resp.status().is_success() {
                crate::media_referer::remember_no_referer(base_origin, initial_target);
                crate::media_referer::remember_no_referer(base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if forget_on_403
        && !resolved.custom_referer
        && resolved.referer.is_none()
        && resp.status().as_u16() == 403
    {
        crate::media_referer::forget_no_referer(base_origin, initial_target);
        crate::media_referer::forget_no_referer(base_origin, Some(resp.url()));
    }
    crate::media_referer::propagate_redirect_headers(url, initial_target, resp.url());
    Ok(resp)
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
#[allow(clippy::too_many_arguments)]
async fn open_stream_once(
    url: &str,
    scope: RangeCacheScope,
    req_range: Option<&StreamRange>,
    head: bool,
    attempt: u32,
    public_dns: bool,
    hls_unwrap: Option<crate::source::manifest::HlsUnwrapSpec>,
    decrypt_plan: Option<&Arc<crate::media_decrypt::StreamDecryptPlan>>,
    deadline: Instant,
) -> Result<StreamOpenOutcome, RangeError> {
    let method = if head {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };
    let range_header = req_range.map(|r| r.header.as_str());
    let base_origin = base();
    let initial_target = url::Url::parse(url).ok();
    let resolved =
        crate::media_referer::resolve_media_headers(&base_origin, url, initial_target.as_ref());
    let bounded_fallback = (!head)
        .then(|| StreamRange::bounded_fallback_for(req_range))
        .flatten();
    let mut resp = send_stream_attempt_with_referer_fallback(
        method,
        url,
        range_header,
        &base_origin,
        initial_target.as_ref(),
        &resolved,
        attempt,
        public_dns,
        head,
        !head && bounded_fallback.is_none(),
        deadline,
    )
    .await?;

    let mut status = resp.status().as_u16();
    let mut ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if head {
        if status == 200 {
            if is_playlist_mime(ctype.as_deref())
                || (hls_unwrap.is_some() && !is_direct_video_mime(ctype.as_deref()))
            {
                return Ok(StreamOpenOutcome::FallbackToBuffered);
            }
            return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
                status: StatusCode::OK,
                mime: infer_mime(url, ctype.as_deref()),
                content_length: header_content_length(&resp),
                content_range: None,
                accept_ranges: upstream_accepts_ranges(&resp),
                first_chunk: Vec::new(),
                upstream: None,
                decrypt: None,
                cache: None,
                resource: None,
                started: None,
            })));
        }
        if matches!(status, 400 | 403 | 405 | 501) {
            // Probe 1 byte via GET + Range: bytes=0-0 so CDNs rejecting HEAD
            // synthesize 200 OK metadata instead of triggering a full-file buffered download.
            if let Ok(mut probe_resp) = send_stream_attempt_with_referer_fallback(
                reqwest::Method::GET,
                url,
                Some("bytes=0-0"),
                &base_origin,
                initial_target.as_ref(),
                &resolved,
                attempt,
                public_dns,
                true,
                true,
                deadline,
            )
            .await
            {
                let probe_status = probe_resp.status().as_u16();
                let probe_ctype = probe_resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                if probe_status == 206 {
                    if is_playlist_mime(probe_ctype.as_deref())
                        || crate::media_unwrap::looks_like_wrapped_mime(
                            hls_unwrap,
                            probe_ctype.as_deref(),
                        )
                        || (hls_unwrap.is_some() && !is_direct_video_mime(probe_ctype.as_deref()))
                    {
                        return Ok(StreamOpenOutcome::FallbackToBuffered);
                    }
                    if let Some(parsed) = probe_resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_content_range)
                    {
                        if parsed.len <= 16 {
                            if let Ok(first) = read_first_chunk(&mut probe_resp, deadline).await {
                                crate::media_stats::record_rx(first.len() as u64);
                                if !is_direct_video_mime(probe_ctype.as_deref())
                                    && looks_like_playlist_prefix(&first)
                                {
                                    return Ok(StreamOpenOutcome::FallbackToBuffered);
                                }
                            }
                        }
                        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
                            status: StatusCode::OK,
                            mime: infer_mime(url, probe_ctype.as_deref()),
                            content_length: parsed.total,
                            content_range: None,
                            accept_ranges: true,
                            first_chunk: Vec::new(),
                            upstream: None,
                            decrypt: None,
                            cache: None,
                            resource: None,
                            started: None,
                        })));
                    }
                }
            }
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
    }

    let mut effective_starts_at_zero = req_range.is_some_and(|r| r.starts_at_zero);
    if !head && status == 403 {
        if let Some((bounded_header, bounded_starts_at_zero)) = bounded_fallback {
            resp = send_stream_attempt_with_referer_fallback(
                reqwest::Method::GET,
                url,
                Some(&bounded_header),
                &base_origin,
                initial_target.as_ref(),
                &resolved,
                attempt,
                public_dns,
                false,
                true,
                deadline,
            )
            .await?;
            status = resp.status().as_u16();
            ctype = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            effective_starts_at_zero = bounded_starts_at_zero;
        }
    }

    if status == 416 {
        let cr = sanitize_unsatisfiable_range(
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
        );
        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
            status: StatusCode::RANGE_NOT_SATISFIABLE,
            mime: "text/plain".into(),
            content_length: Some(0),
            content_range: Some(cr),
            accept_ranges: true,
            first_chunk: Vec::new(),
            upstream: None,
            decrypt: None,
            cache: None,
            resource: None,
            started: None,
        })));
    }

    if status == 206 {
        if is_playlist_mime(ctype.as_deref())
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        let Some(content_range) = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
        else {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        };
        let Some(parsed) = parse_content_range(&content_range) else {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        };
        let expected_len = parsed.len;
        let mut first_chunk = read_first_chunk(&mut resp, deadline).await?;
        if first_chunk.len() as u64 > expected_len {
            return Err(RangeError::Retryable("upstream range response exceeded content-range".into()));
        }
        crate::media_stats::record_rx(first_chunk.len() as u64);
        let mut mime = infer_mime(url, ctype.as_deref());
        let mut stream_eof = first_chunk.len() as u64 >= expected_len;
        let decrypt = if let Some(plan) = decrypt_plan {
            let is_tiny_head_probe = parsed.start == 0 && parsed.end < 8;
            match prepare_stream_decrypt(
                url,
                plan,
                true,
                parsed.start,
                Some(expected_len),
                parsed.total,
                is_tiny_head_probe,
                first_chunk,
                &mut resp,
                &mut mime,
                public_dns,
                hls_unwrap,
                deadline,
            )
            .await?
            {
                StreamDecryptPrep::Ready {
                    first_chunk: prepared,
                    stream_eof: eof,
                    decrypt,
                } => {
                    first_chunk = prepared;
                    stream_eof = eof;
                    decrypt
                }
                StreamDecryptPrep::FallbackToBuffered => {
                    return Ok(StreamOpenOutcome::FallbackToBuffered);
                }
            }
        } else {
            if effective_starts_at_zero
                && (looks_like_playlist_prefix(&first_chunk)
                    || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &first_chunk))
            {
                return Ok(StreamOpenOutcome::FallbackToBuffered);
            }
            None
        };
        let whole_file_from_unranged =
            req_range.is_none() && parsed.start == 0 && parsed.total == Some(expected_len);
        let plan_id = decrypt_plan.map_or(0, |p| p.id);
        let is_tiny_cenc_probe =
            decrypt_plan.is_some_and(|p| p.mp4_cenc.is_some()) && parsed.start == 0 && parsed.end < 8;
        let cache = (!is_tiny_cenc_probe)
            .then(|| {
                parsed.total.filter(|&t| t > 0).map(|t| {
                    StreamCacheRecorder::new(
                        scope,
                        Arc::from(url),
                        plan_id,
                        mime.clone(),
                        t,
                        parsed.start,
                    )
                })
            })
            .flatten();
        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
            status: if whole_file_from_unranged {
                StatusCode::OK
            } else {
                StatusCode::PARTIAL_CONTENT
            },
            mime,
            content_length: Some(expected_len),
            content_range: (!whole_file_from_unranged).then_some(content_range),
            accept_ranges: true,
            first_chunk,
            upstream: (!stream_eof).then_some(resp),
            decrypt,
            cache,
            resource: None,
            started: None,
        })));
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref())
            || req_range.is_some()
            || crate::media_unwrap::looks_like_wrapped_mime(hls_unwrap, ctype.as_deref())
        {
            return Ok(StreamOpenOutcome::FallbackToBuffered);
        }
        let content_length = header_content_length(&resp).or_else(|| resp.content_length());
        let accept_ranges = upstream_accepts_ranges(&resp);
        let mut first_chunk = read_first_chunk(&mut resp, deadline).await?;
        crate::media_stats::record_rx(first_chunk.len() as u64);
        let mut mime = infer_mime(url, ctype.as_deref());
        let mut stream_eof = first_chunk.is_empty()
            || content_length.is_some_and(|l| first_chunk.len() as u64 >= l);
        let decrypt = if let Some(plan) = decrypt_plan {
            match prepare_stream_decrypt(
                url,
                plan,
                false,
                0,
                content_length,
                content_length,
                false,
                first_chunk,
                &mut resp,
                &mut mime,
                public_dns,
                hls_unwrap,
                deadline,
            )
            .await?
            {
                StreamDecryptPrep::Ready {
                    first_chunk: prepared,
                    stream_eof: eof,
                    decrypt,
                } => {
                    first_chunk = prepared;
                    stream_eof = eof;
                    decrypt
                }
                StreamDecryptPrep::FallbackToBuffered => {
                    return Ok(StreamOpenOutcome::FallbackToBuffered);
                }
            }
        } else {
            if looks_like_playlist_prefix(&first_chunk)
                || crate::media_unwrap::looks_like_wrapped_prefix(hls_unwrap, &first_chunk)
            {
                return Ok(StreamOpenOutcome::FallbackToBuffered);
            }
            None
        };
        let plan_id = decrypt_plan.map_or(0, |p| p.id);
        let cache = content_length.filter(|&t| t > 0).map(|t| {
            StreamCacheRecorder::new(scope, Arc::from(url), plan_id, mime.clone(), t, 0)
        });
        return Ok(StreamOpenOutcome::Stream(Box::new(StreamedSegment {
            status: StatusCode::OK,
            mime,
            content_length,
            content_range: None,
            accept_ranges,
            first_chunk,
            upstream: (!stream_eof).then_some(resp),
            decrypt,
            cache,
            resource: None,
            started: None,
        })));
    }

    let msg = format!("HTTP {}", resp.status());
    if is_retryable_status(status) {
        Err(RangeError::Retryable(msg))
    } else {
        Err(RangeError::Fatal(msg))
    }
}

/// Open an uncached direct-media `/seg` upstream stream for loopback HTTP servers
/// (`linux_http`, `ios_media_http`) without buffering entire MP4 files in memory.
/// Cached assets, HLS playlists, tracked HLS segments, and preheat requests fall back
/// to the standard buffered/cached `media::handle_body` pipeline untouched.
#[cfg(any(target_os = "linux", target_os = "ios", test))]
pub(crate) async fn open_stream_segment(
    query: &str,
    range: Option<&str>,
    head: bool,
) -> StreamDecision {
    let (mut raw_u, mut preheat) = (None, false);
    for kv in query.split('&') {
        if raw_u.is_none() {
            if let Some(u) = kv.strip_prefix("u=") {
                raw_u = Some(u);
                continue;
            }
        }
        if kv == "preheat=1" {
            preheat = true;
        }
    }
    let target = raw_u
        .map(|raw| percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned())
        .unwrap_or_default();
    if target.is_empty() || preheat || crate::media_referer::is_inline_media_url(&target) {
        return StreamDecision::FallbackToBuffered;
    }
    let hls_unwrap = crate::source::active_hls_unwrap();
    let unwrap_active = hls_unwrap.is_some();
    if let Some((ctype, bytes)) = get_cached_segment(&target, hls_unwrap) {
        let is_playlist = is_playlist_mime(Some(&ctype))
            || bytes.starts_with(b"#EXTM3U")
            || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U");
        if is_playlist {
            return StreamDecision::FallbackToBuffered;
        }
        crate::media_prefetch::on_segment_access(&target);
        let resp = serve_cached_body(&ctype, bytes, range, PROXIED_MEDIA_CACHE_CONTROL);
        if crate::playback_log::enabled() {
            let res_id = crate::playback_log::resource_id(&target);
            crate::playback_log::record(
                "proxy.begin",
                json!({"route": "segment_or_key", "resource": res_id}),
            );
            crate::playback_log::record(
                "proxy.end",
                json!({
                    "route": "segment_or_key",
                    "resource": res_id,
                    "status": resp.status().as_u16(),
                    "bytes": resp.body().len(),
                    "content_type": resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
                    "content_range": resp.headers().get(header::CONTENT_RANGE).and_then(|v| v.to_str().ok()),
                    "elapsed_ms": 0u64,
                    "transport": "buffered",
                    "cache": "segment",
                }),
            );
        }
        return StreamDecision::Buffered(resp);
    }
    if looks_like_playlist_url(&target)
        || crate::media_prefetch::is_tracked_segment(&target)
        || unwrap_active
        || crate::media_referer::should_bypass_stream_for_decrypt(&target, head)
    {
        return StreamDecision::FallbackToBuffered;
    }

    let decrypt_plan = if head {
        None
    } else {
        let plan = crate::media_referer::lookup_stream_decrypt_with_role(&target).and_then(
            |(p, role)| {
                (role != crate::media_referer::DecryptUrlRole::ChildPlaylist
                    && p.has_segment_transform())
                .then_some(p)
            },
        );
        if plan.as_ref().is_some_and(|p| !p.is_range_compatible()) {
            return StreamDecision::FallbackToBuffered;
        }
        plan
    };

    let req_range = if head {
        None
    } else {
        range.and_then(parse_stream_range)
    };
    let scope = range_cache_scope_with(hls_unwrap);
    if let Some(ref r) = req_range {
        if let Some(hit) = lookup_stream_cached_range(scope, &target, r) {
            let resp = build_partial_body_response(&hit.mime, hit.start, hit.end, hit.total, hit.body);
            if crate::playback_log::enabled() {
                let res_id = crate::playback_log::resource_id(&target);
                crate::playback_log::record(
                    "proxy.begin",
                    json!({"route": "segment_or_key", "resource": res_id}),
                );
                crate::playback_log::record(
                    "proxy.end",
                    json!({
                        "route": "segment_or_key",
                        "resource": res_id,
                        "status": resp.status().as_u16(),
                        "bytes": resp.body().len(),
                        "content_type": resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
                        "content_range": resp.headers().get(header::CONTENT_RANGE).and_then(|v| v.to_str().ok()),
                        "elapsed_ms": 0u64,
                        "transport": "buffered",
                        "cache": "range",
                    }),
                );
            }
            return StreamDecision::Buffered(resp);
        }
        // If a CBC CENC index is already cached and this Range is sample-unaligned,
        // skip opening a doomed upstream stream and delegate straight to `try_range()`.
        if let Some(plan) = decrypt_plan.as_ref().filter(|p| p.mp4_cenc.is_some()) {
            let is_tiny_head_probe = matches!(
                r.kind,
                StreamRangeKind::Bounded { start: 0, end } if end < 8
            );
            if !is_tiny_head_probe {
                let cenc_key = format!(
                    "{}:{}:{}:{}:{target}",
                    u8::from(scope.req_scope.strict),
                    scope.req_scope.generation,
                    scope.generation,
                    plan.id
                );
                if let Some(index) = crate::media_cenc::get_cached_index(&cenc_key) {
                    if index.has_cbc() {
                        let unaligned = match r.kind {
                            StreamRangeKind::Bounded { start, end } => {
                                let (a_start, a_end) = index.expand_cbc_window(start, end);
                                a_start < start || a_end > end
                            }
                            StreamRangeKind::Open { start } => {
                                let (a_start, _) = index.expand_cbc_window(start, start);
                                a_start < start
                            }
                            StreamRangeKind::Suffix { .. } => true,
                        };
                        if unaligned {
                            return StreamDecision::FallbackToBuffered;
                        }
                    }
                }
            }
        }
    }
    let started = crate::playback_log::enabled().then(Instant::now);
    let resource = started.map(|_| crate::playback_log::resource_id(&target));

    let parsed = url::Url::parse(&target).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(prefers_public_dns(&host));
    let deadline = Instant::now() + Duration::from_secs(WALL_DEADLINE_SECS);

    let mut last_err = String::from("network error");
    for attempt in 0u32..3 {
        let using_public_dns = public_dns.load(Ordering::Relaxed);
        match open_stream_once(
            &target,
            scope,
            req_range.as_ref(),
            head,
            attempt + 1,
            using_public_dns,
            hls_unwrap,
            decrypt_plan.as_ref(),
            deadline,
        )
        .await
        {
            Ok(StreamOpenOutcome::Stream(mut seg)) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                if let Some(res_id) = resource.as_deref().filter(|_| crate::playback_log::enabled()) {
                    crate::playback_log::record(
                        "proxy.begin",
                        json!({"route": "segment_or_key", "resource": res_id, "streamed": true}),
                    );
                }
                seg.resource = resource;
                seg.started = started;
                return StreamDecision::Stream(*seg);
            }
            Ok(StreamOpenOutcome::FallbackToBuffered) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                return StreamDecision::FallbackToBuffered;
            }
            Err(err) => {
                let text = err.text().to_string();
                if using_public_dns {
                    mark_public_dns(&host, false);
                } else if parsed
                    .as_ref()
                    .is_some_and(|t| crate::media_dns::eligible(t, &text))
                {
                    public_dns.store(true, Ordering::Relaxed);
                }
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "media_range.attempt_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(&target),
                            "attempt": attempt + 1,
                            "error_kind": crate::playback_log::error_kind(&text),
                            "media_error_code": media_error_code(&text),
                            "transport": "stream",
                        }),
                    );
                }
                last_err = text;
                if matches!(err, RangeError::Fatal(_)) {
                    break;
                }
                if crate::net::is_proxy_error(&last_err) {
                    heal_client(&last_err);
                } else {
                    crate::net_pool::heal_host_for_error(&last_err, &host);
                }
                if attempt + 1 < 3 {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }

    let status = proxy_err_status(&last_err);
    let response = respond_error(status, last_err);
    if let Some((started, res_id)) = started
        .zip(resource)
        .filter(|_| crate::playback_log::enabled())
    {
        crate::playback_log::record(
            "proxy.begin",
            json!({"route": "segment_or_key", "resource": res_id, "streamed": true}),
        );
        crate::playback_log::record(
            "proxy.end",
            json!({
                "route": "segment_or_key",
                "resource": res_id,
                "status": status,
                "bytes": response.body().len(),
                "content_type": "text/plain",
                "content_range": null,
                "elapsed_ms": started.elapsed().as_millis() as u64,
                "streamed": true,
                "transport": "stream",
                "media_error_code": response.extensions().get::<MediaProxyDiagnostic>().and_then(|diagnostic| diagnostic.error_code),
            }),
        );
    }
    StreamDecision::Buffered(response)
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn is_client_disconnect(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::UnexpectedEof
    )
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
fn record_stream_end(segment: &StreamedSegment, bytes: u64) {
    if let Some((started, res_id)) = segment
        .started
        .zip(segment.resource.as_deref())
        .filter(|_| crate::playback_log::enabled())
    {
        crate::playback_log::record(
            "proxy.end",
            json!({
                "route": "segment_or_key",
                "resource": res_id,
                "status": segment.status.as_u16(),
                "bytes": bytes,
                "content_type": segment.mime,
                "content_range": segment.content_range,
                "elapsed_ms": started.elapsed().as_millis() as u64,
                "streamed": true,
                "transport": "stream",
            }),
        );
    }
}

/// Write HTTP headers and an initial body slice in a single scatter-gather
/// `writev` syscall without copying either buffer, avoiding split TCP segments
/// on `TCP_NODELAY` loopback sockets.
#[cfg(any(target_os = "linux", target_os = "ios", test))]
pub(crate) async fn write_all_vectored(
    stream: &mut tokio::net::TcpStream,
    mut head: &[u8],
    mut body: &[u8],
) -> std::io::Result<()> {
    use std::io::IoSlice;
    use tokio::io::AsyncWriteExt as _;

    while !head.is_empty() {
        if body.is_empty() {
            return stream.write_all(head).await;
        }
        let slices = [IoSlice::new(head), IoSlice::new(body)];
        let n = stream.write_vectored(&slices).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "failed to write whole buffer",
            ));
        }
        if n >= head.len() {
            body = &body[n - head.len()..];
            head = &[];
        } else {
            head = &head[n..];
        }
    }
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    Ok(())
}

/// Write an HTTP/1.1 response header block and stream body chunks directly to a loopback
/// `TcpStream`. Returns `Ok(true)` only when the stream completed with exact framing and
/// the connection may safely stay open for HTTP/1.1 keep-alive.
#[cfg(any(target_os = "linux", target_os = "ios", test))]
pub(crate) async fn pump_stream_segment(
    stream: &mut tokio::net::TcpStream,
    head_bytes: &[u8],
    mut segment: StreamedSegment,
    head: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    use tokio::io::AsyncWriteExt as _;

    let no_body = head
        || segment.status == StatusCode::NO_CONTENT
        || segment.status == StatusCode::RANGE_NOT_SATISFIABLE;
    let expected = segment.content_length;
    let mut truncated = false;
    let mut errored = false;

    if no_body {
        match tokio::time::timeout(STREAM_WRITE_TIMEOUT, stream.write_all(head_bytes)).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) if is_client_disconnect(&err) => {
                record_stream_end(&segment, 0);
                return Ok(false);
            }
            Ok(Err(err)) => {
                record_stream_end(&segment, 0);
                return Err(err);
            }
            Err(_) => {
                record_stream_end(&segment, 0);
                let _ = stream.shutdown().await;
                return Ok(false);
            }
        }
        record_stream_end(&segment, 0);
        if keep_alive {
            stream.flush().await?;
            return Ok(true);
        }
        let _ = stream.shutdown().await;
        return Ok(false);
    }

    if let Some(decrypt) = segment.decrypt.take() {
        return pump_decrypted_stream_segment(stream, head_bytes, segment, decrypt, keep_alive)
            .await;
    }

    let mut cache = segment.cache.take();
    let base_offset = cache.as_ref().map_or(0, |c| c.pending_start);

    let first_slice = if !segment.first_chunk.is_empty() {
        let mut slice = segment.first_chunk.as_slice();
        if let Some(limit) = expected.filter(|&limit| slice.len() as u64 > limit) {
            slice = &slice[..limit as usize];
            truncated = true;
        }
        slice
    } else {
        &[]
    };
    if let Some(ref mut rec) = cache {
        rec.push(base_offset, first_slice);
    }

    let mut written: u64 = match tokio::time::timeout(
        STREAM_WRITE_TIMEOUT,
        write_all_vectored(stream, head_bytes, first_slice),
    )
    .await
    {
        Ok(Ok(())) => first_slice.len() as u64,
        Ok(Err(err)) if is_client_disconnect(&err) => {
            if let Some(ref mut rec) = cache {
                rec.finish();
            }
            record_stream_end(&segment, 0);
            return Ok(false);
        }
        Ok(Err(err)) => {
            if let Some(ref mut rec) = cache {
                rec.finish();
            }
            record_stream_end(&segment, 0);
            return Err(err);
        }
        Err(_) => {
            if let Some(ref mut rec) = cache {
                rec.finish();
            }
            record_stream_end(&segment, 0);
            let _ = stream.shutdown().await;
            return Ok(false);
        }
    };

    if let Some(mut upstream) = (!truncated && expected.is_none_or(|limit| written < limit))
        .then(|| segment.upstream.take())
        .flatten()
    {
        loop {
            let next = match tokio::time::timeout(STREAM_CHUNK_TIMEOUT, upstream.chunk()).await {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(_)) | Err(_) => {
                    errored = true;
                    break;
                }
            };
            let Some(chunk) = next else {
                break;
            };
            if chunk.is_empty() {
                continue;
            }
            crate::media_stats::record_rx(chunk.len() as u64);
            let mut slice = chunk.as_ref();
            if let Some(limit) = expected {
                let rem = limit.saturating_sub(written);
                if rem == 0 {
                    truncated = true;
                    break;
                }
                if slice.len() as u64 > rem {
                    slice = &slice[..rem as usize];
                    truncated = true;
                }
            } else if written.saturating_add(slice.len() as u64) > MAX_UNBOUNDED_STREAM_BYTES {
                truncated = true;
                break;
            }
            if let Some(ref mut rec) = cache {
                rec.push(base_offset.saturating_add(written), slice);
            }
            match tokio::time::timeout(STREAM_WRITE_TIMEOUT, stream.write_all(slice)).await {
                Ok(Ok(())) => {
                    written = written.saturating_add(slice.len() as u64);
                    if truncated || expected.is_some_and(|limit| written >= limit) {
                        break;
                    }
                }
                Ok(Err(err)) if is_client_disconnect(&err) => {
                    if let Some(ref mut rec) = cache {
                        rec.finish();
                    }
                    record_stream_end(&segment, written);
                    return Ok(false);
                }
                Ok(Err(err)) => {
                    if let Some(ref mut rec) = cache {
                        rec.finish();
                    }
                    record_stream_end(&segment, written);
                    return Err(err);
                }
                Err(_) => {
                    if let Some(ref mut rec) = cache {
                        rec.finish();
                    }
                    record_stream_end(&segment, written);
                    let _ = stream.shutdown().await;
                    return Ok(false);
                }
            }
        }
    }

    if let Some(ref mut rec) = cache {
        rec.finish();
    }
    record_stream_end(&segment, written);
    let complete = expected.is_none_or(|limit| written == limit);
    let can_keep_alive = keep_alive && expected.is_some() && complete && !errored && !truncated;
    if can_keep_alive {
        stream.flush().await?;
        Ok(true)
    } else {
        let _ = stream.shutdown().await;
        Ok(false)
    }
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
async fn write_stream_output(
    stream: &mut tokio::net::TcpStream,
    head_bytes: &[u8],
    head_sent: &mut bool,
    data: &[u8],
) -> std::io::Result<bool> {
    use tokio::io::AsyncWriteExt as _;

    let res = if !*head_sent {
        *head_sent = true;
        tokio::time::timeout(STREAM_WRITE_TIMEOUT, write_all_vectored(stream, head_bytes, data))
            .await
    } else if data.is_empty() {
        return Ok(true);
    } else {
        tokio::time::timeout(STREAM_WRITE_TIMEOUT, stream.write_all(data)).await
    };
    match res {
        Ok(Ok(())) => Ok(true),
        Ok(Err(err)) if is_client_disconnect(&err) => Ok(false),
        Ok(Err(err)) => Err(err),
        Err(_) => {
            let _ = stream.shutdown().await;
            Ok(false)
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "ios", test))]
async fn pump_decrypted_stream_segment(
    stream: &mut tokio::net::TcpStream,
    head_bytes: &[u8],
    mut segment: StreamedSegment,
    decrypt: StreamDecryptState,
    keep_alive: bool,
) -> std::io::Result<bool> {
    use tokio::io::AsyncWriteExt as _;

    let expected = segment.content_length;
    let has_cbc = decrypt.cenc.as_ref().is_some_and(|c| c.has_cbc());
    let mut cache = segment.cache.take();
    let mut head_sent = false;
    let mut written: u64 = 0;
    let mut consumed: u64 = 0;
    let mut truncated = false;
    let mut errored = false;
    let mut cbc_pending: Vec<u8> = Vec::new();
    let mut cbc_pending_offset: u64 = decrypt.base_offset;

    let mut upstream = segment.upstream.take();
    let mut initial = Some(std::mem::take(&mut segment.first_chunk));

    loop {
        let (mut buf, already_seg_transformed) = if let Some(first) = initial.take() {
            if first.is_empty() {
                if upstream.is_none() {
                    break;
                }
                continue;
            }
            (first, decrypt.first_chunk_seg_transformed)
        } else {
            if truncated || expected.is_some_and(|limit| consumed >= limit) {
                break;
            }
            let Some(ref mut up) = upstream else {
                break;
            };
            let next = match tokio::time::timeout(STREAM_CHUNK_TIMEOUT, up.chunk()).await {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(_)) | Err(_) => {
                    errored = true;
                    break;
                }
            };
            let Some(chunk) = next else {
                break;
            };
            if chunk.is_empty() {
                continue;
            }
            crate::media_stats::record_rx(chunk.len() as u64);
            (Vec::from(chunk), false)
        };

        if let Some(limit) = expected {
            let rem = limit.saturating_sub(consumed);
            if rem == 0 {
                truncated = true;
                break;
            }
            if buf.len() as u64 > rem {
                buf.truncate(rem as usize);
                truncated = true;
            }
        } else if consumed.saturating_add(buf.len() as u64) > MAX_UNBOUNDED_STREAM_BYTES {
            truncated = true;
            break;
        }

        let chunk_offset = decrypt.base_offset.saturating_add(consumed);
        let chunk_len = buf.len() as u64;
        consumed = consumed.saturating_add(chunk_len);

        if !already_seg_transformed {
            if let Some(ref pipe) = decrypt.seg_pipe {
                match crate::media_decrypt::transform_window_async(
                    Arc::clone(pipe),
                    chunk_offset,
                    buf,
                )
                .await
                {
                    Ok(dec) => buf = dec,
                    Err(_) => {
                        errored = true;
                        break;
                    }
                }
            }
        }

        if !has_cbc {
            if let Some(ref idx) = decrypt.cenc {
                match crate::media_cenc::decrypt_window_async(Arc::clone(idx), chunk_offset, buf)
                    .await
                {
                    Ok(dec) => buf = dec,
                    Err(_) => {
                        errored = true;
                        break;
                    }
                }
            }
            if let Some(ref mut rec) = cache {
                rec.push(chunk_offset, &buf);
            }
            match write_stream_output(stream, head_bytes, &mut head_sent, &buf).await {
                Ok(true) => written = written.saturating_add(buf.len() as u64),
                Ok(false) => {
                    if let Some(ref mut rec) = cache {
                        rec.finish();
                    }
                    record_stream_end(&segment, written);
                    return Ok(false);
                }
                Err(err) => {
                    if let Some(ref mut rec) = cache {
                        rec.finish();
                    }
                    record_stream_end(&segment, written);
                    return Err(err);
                }
            }
        } else if let Some(ref idx) = decrypt.cenc {
            if cbc_pending.is_empty() {
                cbc_pending_offset = chunk_offset;
            }
            cbc_pending.extend_from_slice(&buf);
            let pending_end = cbc_pending_offset.saturating_add(cbc_pending.len() as u64);
            let safe_end = idx.cbc_flushable_end(cbc_pending_offset, pending_end);
            if safe_end > cbc_pending_offset {
                let flush_start = cbc_pending_offset;
                let flush_len = (safe_end - flush_start) as usize;
                let to_flush = if flush_len == cbc_pending.len() {
                    std::mem::take(&mut cbc_pending)
                } else {
                    let rest = cbc_pending.split_off(flush_len);
                    std::mem::replace(&mut cbc_pending, rest)
                };
                let dec = match crate::media_cenc::decrypt_window_async(
                    Arc::clone(idx),
                    flush_start,
                    to_flush,
                )
                .await
                {
                    Ok(dec) => dec,
                    Err(_) => {
                        errored = true;
                        break;
                    }
                };
                cbc_pending_offset = safe_end;
                if let Some(ref mut rec) = cache {
                    rec.push(flush_start, &dec);
                }
                match write_stream_output(stream, head_bytes, &mut head_sent, &dec).await {
                    Ok(true) => written = written.saturating_add(dec.len() as u64),
                    Ok(false) => {
                        if let Some(ref mut rec) = cache {
                            rec.finish();
                        }
                        record_stream_end(&segment, written);
                        return Ok(false);
                    }
                    Err(err) => {
                        if let Some(ref mut rec) = cache {
                            rec.finish();
                        }
                        record_stream_end(&segment, written);
                        return Err(err);
                    }
                }
            }
            if cbc_pending.len() > MAX_CBC_ALIGNED_WINDOW_BYTES {
                errored = true;
                break;
            }
        }
    }

    if !errored && !cbc_pending.is_empty() {
        if let Some(ref idx) = decrypt.cenc {
            let flush_start = cbc_pending_offset;
            match crate::media_cenc::decrypt_window_async(
                Arc::clone(idx),
                flush_start,
                std::mem::take(&mut cbc_pending),
            )
            .await
            {
                Ok(dec) => {
                    if let Some(ref mut rec) = cache {
                        rec.push(flush_start, &dec);
                    }
                    match write_stream_output(stream, head_bytes, &mut head_sent, &dec).await {
                        Ok(true) => written = written.saturating_add(dec.len() as u64),
                        Ok(false) => {
                            if let Some(ref mut rec) = cache {
                                rec.finish();
                            }
                            record_stream_end(&segment, written);
                            return Ok(false);
                        }
                        Err(err) => {
                            if let Some(ref mut rec) = cache {
                                rec.finish();
                            }
                            record_stream_end(&segment, written);
                            return Err(err);
                        }
                    }
                }
                Err(_) => errored = true,
            }
        }
    }

    if !head_sent && !errored {
        match write_stream_output(stream, head_bytes, &mut head_sent, &[]).await {
            Ok(true) => {}
            Ok(false) => {
                if let Some(ref mut rec) = cache {
                    rec.finish();
                }
                record_stream_end(&segment, written);
                return Ok(false);
            }
            Err(err) => {
                if let Some(ref mut rec) = cache {
                    rec.finish();
                }
                record_stream_end(&segment, written);
                return Err(err);
            }
        }
    }

    if let Some(ref mut rec) = cache {
        rec.finish();
    }
    record_stream_end(&segment, written);
    let complete = expected.is_none_or(|limit| written == limit);
    let can_keep_alive =
        keep_alive && head_sent && expected.is_some() && complete && !errored && !truncated;
    if can_keep_alive {
        stream.flush().await?;
        Ok(true)
    } else {
        let _ = stream.shutdown().await;
        Ok(false)
    }
}

#[cfg(test)]
mod hls_ad_filter_tests {
    use super::*;
    use crate::media::LOCAL_ORIGIN;

    static AD_FILTER_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn with_ad_filter(enabled: bool, run: impl FnOnce()) {
        let _guard = AD_FILTER_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        set_hls_ad_filter_enabled(enabled);
        run();
        set_hls_ad_filter_enabled(false);
    }

    #[test]
    fn disabled_filter_is_strict_noop_and_keeps_ad_blocks_untouched() {
        with_ad_filter(false, || {
            let base = "https://cdn.example/vod/abc/abc.m3u8";
            let mut text = String::from(
                "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n",
            );
            for i in 0..5 {
                text.push_str(&format!("#EXTINF:5,\nad-{i}.ts\n"));
            }
            text.push_str("#EXT-X-DISCONTINUITY\n");
            for i in 0..3 {
                text.push_str(&format!("#EXTINF:100,\nmain-{i}.ts\n"));
            }
            text.push_str("#EXT-X-ENDLIST\n");

            let gen_before = PL_CACHE_GENERATION.load(Ordering::Acquire);
            set_hls_ad_filter_enabled(false);
            assert_eq!(
                PL_CACHE_GENERATION.load(Ordering::Acquire),
                gen_before,
                "no-op set_hls_ad_filter_enabled(false) must not bump PL_CACHE generation"
            );

            let out = rewrite_playlist(base, &text, LOCAL_ORIGIN);
            assert_eq!(out.matches("#EXTINF:").count(), 8);
            assert!(out.contains("ad%2D0%2Ets"));
        });
    }

    #[test]
    fn drops_preroll_and_midroll_ads_cleans_headers_byterange_and_leading_discontinuities() {
        with_ad_filter(true, || {
            let base = "https://cdn.example/vod/abc/abc.m3u8?auth_key=9999999999-0-0-deadbeef";
            // 连续两块前贴广告（首片带 BYTERANGE/PROGRAM-DATE-TIME + 死广告 KEY）+ 正文 A + 中插广告 + 正文 B
            let mut text = String::from(
                "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI=\"dead-ad.key\",IV=0x00000000000000000000000000000001\n#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:00:00Z\n#EXT-X-BYTERANGE:102400@0\n",
            );
            for i in 0..3 {
                text.push_str(&format!("#EXTINF:5,\nad-lead1-{i}.ts\n"));
            }
            text.push_str("#EXT-X-DISCONTINUITY\n");
            for i in 0..3 {
                text.push_str(&format!("#EXTINF:5,\nad-lead2-{i}.ts\n"));
            }
            text.push_str("#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=NONE\n");
            for i in 0..3 {
                text.push_str(&format!("#EXTINF:100,\nmain-a-{i}.ts\n"));
            }
            text.push_str("#EXT-X-DISCONTINUITY\n");
            for i in 0..5 {
                text.push_str(&format!("#EXTINF:5,\nad-mid-{i}.ts\n"));
            }
            text.push_str("#EXT-X-DISCONTINUITY\n");
            for i in 0..4 {
                text.push_str(&format!("#EXTINF:100,\nmain-b-{i}.ts\n"));
            }
            text.push_str("#EXT-X-ENDLIST\n");

            let out = rewrite_playlist(base, &text, LOCAL_ORIGIN);
            assert_eq!(out.matches("#EXTINF:").count(), 7, "unexpected segs: {out}");
            assert!(!out.contains("ad%2D"), "ad kept: {out}");
            assert!(!out.contains("dead%2Dad%2Ekey"), "dead header key leaked: {out}");
            assert!(!out.contains("#EXT-X-BYTERANGE:"), "ad byterange leaked: {out}");
            assert!(
                !out.contains("#EXT-X-PROGRAM-DATE-TIME:"),
                "ad program-date-time leaked: {out}"
            );
            assert!(out.contains("main%2Da%2D0%2Ets"));
            assert!(out.contains("main%2Db%2D3%2Ets"));
            assert!(out.contains("#EXT-X-ENDLIST"));
            // 仅保留正文 A 与正文 B 之间的 1 条分隔符，无任何前导 DISCONTINUITY
            assert_eq!(out.matches("#EXT-X-DISCONTINUITY").count(), 1, "bad seams: {out}");
            let first_inf = out.find("#EXTINF:").unwrap();
            assert!(
                !out[..first_inf].contains("#EXT-X-DISCONTINUITY"),
                "leading discontinuity remained: {out}"
            );
        });
    }

    #[test]
    fn multi_signal_catches_foreign_host_adjump_repeated_uri_and_preserves_implicit_iv_aes() {
        with_ad_filter(true, || {
            let base = "https://main.example/2026/ep1/index.m3u8";

            // 1) 异源 Host + /adjump/ + 同集重复 URI
            let mut mixed = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:10\n");
            for i in 0..10 {
                mixed.push_str(&format!("#EXTINF:5,\nseg-{i}.ts\n"));
            }
            mixed.push_str("#EXT-X-DISCONTINUITY\n");
            for i in 0..3 {
                mixed.push_str(&format!(
                    "#EXTINF:5,\nhttps://ads.other.example/promo/p-{i}.ts\n"
                ));
            }
            mixed.push_str("#EXT-X-DISCONTINUITY\n#EXTINF:4,\nhttps://main.example/video/adjump/a.ts\n");
            mixed.push_str("#EXTINF:3,\nrepeat-promo.ts\n");
            for i in 10..20 {
                mixed.push_str(&format!("#EXTINF:5,\nseg-{i}.ts\n"));
            }
            mixed.push_str("#EXTINF:3,\nrepeat-promo.ts\n#EXT-X-ENDLIST\n");
            let out_mixed = rewrite_playlist(base, &mixed, LOCAL_ORIGIN);
            assert_eq!(out_mixed.matches("#EXTINF:").count(), 20, "{out_mixed}");
            assert!(!out_mixed.contains("ads%2Eother"));
            assert!(!out_mixed.contains("adjump"));
            assert!(!out_mixed.contains("repeat%2Dpromo"));

            // 2) 仅前贴广告 + 隐式 IV AES-128：递增 MEDIA-SEQUENCE 保 IV
            let mut lead_aes = String::from(
                "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:10\n",
            );
            for i in 0..4 {
                lead_aes.push_str(&format!(
                    "#EXTINF:5,\nhttps://ads.other.example/pre/p-{i}.ts\n"
                ));
            }
            lead_aes.push_str("#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n");
            for i in 0..10 {
                lead_aes.push_str(&format!("#EXTINF:10,\nenc-{i}.ts\n"));
            }
            lead_aes.push_str("#EXT-X-ENDLIST\n");
            let out_lead = rewrite_playlist(base, &lead_aes, LOCAL_ORIGIN);
            assert_eq!(out_lead.matches("#EXTINF:").count(), 10, "{out_lead}");
            assert!(
                out_lead.contains("#EXT-X-MEDIA-SEQUENCE:14\n"),
                "MEDIA-SEQUENCE not bumped for prefix drop: {out_lead}"
            );
            assert!(!out_lead.contains("ads%2Eother"));

            // 3) AES 正片内中插明文短块（无 IV=）：剔除明文广告并为位移正片补齐显式 IV=0x...
            let mut mid_aes = String::from(
                "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n",
            );
            for i in 0..10 {
                mid_aes.push_str(&format!("#EXTINF:5,\nenc-a-{i}.ts\n"));
            }
            mid_aes.push_str("#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=NONE\n");
            for i in 0..3 {
                mid_aes.push_str(&format!("#EXTINF:5,\nclear-ad-{i}.ts\n"));
            }
            mid_aes.push_str("#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n");
            for i in 0..10 {
                mid_aes.push_str(&format!("#EXTINF:5,\nenc-b-{i}.ts\n"));
            }
            mid_aes.push_str("#EXT-X-ENDLIST\n");
            let out_mid = rewrite_playlist(base, &mid_aes, LOCAL_ORIGIN);
            assert_eq!(out_mid.matches("#EXTINF:").count(), 20, "{out_mid}");
            assert!(!out_mid.contains("clear%2Dad"));
            assert!(!out_mid.contains("METHOD=NONE"), "clear ad key leaked: {out_mid}");
            // enc-b-0 原序号为 10 + 3 = 13 (0x0d)，enc-b-9 原序号为 22 (0x16)
            assert!(
                out_mid.contains(",IV=0x0000000000000000000000000000000d\n"),
                "shifted segment missing exact RFC 8216 IV: {out_mid}"
            );
            assert!(
                out_mid.contains(",IV=0x00000000000000000000000000000016\n"),
                "last shifted segment missing exact RFC 8216 IV: {out_mid}"
            );
        });
    }

    #[test]
    fn guards_keep_uniform_discontinuity_short_vod_live_master_and_over40pct_untouched() {
        with_ad_filter(true, || {
            let base = "https://cdn.example/vod/abc/index.m3u8";

            // 如意风格：同源每 5 片切一次 DISCONTINUITY（无广告）
            let mut ruyi = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:6\n");
            for blk in 0..8 {
                if blk > 0 {
                    ruyi.push_str("#EXT-X-DISCONTINUITY\n");
                }
                for j in 0..5 {
                    ruyi.push_str(&format!("#EXTINF:5,\nseg-{}-{j}.ts\n", blk));
                }
            }
            ruyi.push_str("#EXT-X-ENDLIST\n");
            assert_eq!(rewrite_playlist(base, &ruyi, LOCAL_ORIGIN).matches("#EXTINF:").count(), 40);

            // 短片 VOD
            let short_vod = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:25,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:30,\nb.ts\n#EXT-X-ENDLIST\n";
            assert_eq!(rewrite_playlist(base, short_vod, LOCAL_ORIGIN).matches("#EXTINF:").count(), 2);

            // 直播流（无 ENDLIST）
            let live = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:5,\nhttps://ads.other.example/a.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:600,\nlive-b.ts\n";
            assert_eq!(rewrite_playlist(base, live, LOCAL_ORIGIN).matches("#EXTINF:").count(), 2);

            // Master 清单
            let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nv0.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1400000\nv1.m3u8\n";
            assert_eq!(rewrite_playlist(base, master, LOCAL_ORIGIN).matches("#EXT-X-STREAM-INF:").count(), 2);

            // 超过 40% 总时长熔断
            let over_cap = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:5,\nhttps://ads.other.example/a0.ts\n#EXTINF:5,\nhttps://ads.other.example/a1.ts\n#EXTINF:5,\nhttps://ads.other.example/a2.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:5,\nm0.ts\n#EXTINF:5,\nm1.ts\n#EXTINF:5,\nm2.ts\n#EXT-X-ENDLIST\n";
            assert_eq!(rewrite_playlist(base, over_cap, LOCAL_ORIGIN).matches("#EXTINF:").count(), 6);
        });
    }
}

#[cfg(test)]
mod streaming_decrypt_tests {
    use super::*;
    use crate::media_cenc::{CencScheme, Mp4CencIndex};
    use crate::media_decrypt::{ByteTransformPipeline, ByteTransformStep};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn spawn_chunked_upstream(body: Vec<u8>, chunk_size: usize) -> std::net::SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind upstream");
        let addr = listener.local_addr().expect("upstream addr");
        tokio::spawn(async move {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let mut req_buf = [0u8; 512];
            let _ = sock.read(&mut req_buf).await;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(head.as_bytes()).await;
            for piece in body.chunks(chunk_size) {
                if sock.write_all(piece).await.is_err() {
                    break;
                }
                let _ = sock.flush().await;
                tokio::task::yield_now().await;
            }
        });
        addr
    }

    async fn run_pump(
        first_chunk: Vec<u8>,
        tail_body: Vec<u8>,
        total_len: u64,
        decrypt: StreamDecryptState,
    ) -> (Vec<u8>, bool) {
        let up_addr = spawn_chunked_upstream(tail_body, 19).await;
        let client = reqwest::Client::builder()
            .tls_backend_preconfigured(crate::net_pool::rustls_client_config().expect("tls config"))
            .no_proxy()
            .build()
            .expect("reqwest client");
        let resp = client
            .get(format!("http://{up_addr}/seg"))
            .send()
            .await
            .expect("upstream send");

        let sink_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind sink");
        let sink_addr = sink_listener.local_addr().expect("sink addr");
        let reader = tokio::spawn(async move {
            let mut conn = TcpStream::connect(sink_addr).await.expect("connect sink");
            let mut out = Vec::new();
            conn.read_to_end(&mut out).await.expect("read sink");
            out
        });
        let (mut server_stream, _) = sink_listener.accept().await.expect("accept sink");

        let segment = StreamedSegment {
            status: StatusCode::OK,
            mime: "video/mp4".into(),
            content_length: Some(total_len),
            content_range: None,
            accept_ranges: true,
            first_chunk,
            upstream: Some(resp),
            decrypt: Some(decrypt),
            cache: None,
            resource: None,
            started: None,
        };
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {total_len}\r\nConnection: keep-alive\r\n\r\n"
        );
        let keep = pump_stream_segment(&mut server_stream, head.as_bytes(), segment, false, true)
            .await
            .expect("pump_stream_segment");
        drop(server_stream);
        let raw = reader.await.expect("join reader");
        let body_start = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("http header terminator")
            + 4;
        (raw[body_start..].to_vec(), keep)
    }

    #[tokio::test]
    async fn pump_decrypted_stream_segment_decrypts_cenc_xor_and_cbcs_across_split_chunks() {
        assert!(MAX_CBC_ALIGNED_WINDOW_BYTES >= MAX_RANGE_CHUNK_BYTES + 4 * 1024 * 1024);

        let key = [0x42u8; 16];
        let iv0 = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0, 0, 0, 0, 0, 0, 0, 0];
        let iv1 = [0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0, 0, 0, 0, 0, 0, 0, 0];
        let plaintext: Vec<u8> = (0u32..320).map(|i| ((i * 37 + 13) & 0xff) as u8).collect();

        // 1) Chained XOR + CENC (AES-128-CTR) across split 19-byte chunks.
        let cenc_idx = Arc::new(Mp4CencIndex::test_fixture(
            CencScheme::Cenc,
            key,
            vec![(64, 96, iv0), (160, 128, iv1)],
        ));
        let xor_pipe = Arc::new(ByteTransformPipeline {
            steps: vec![ByteTransformStep::Xor {
                key: vec![0x5a, 0xa5, 0x3c, 0xc3],
                offset: 0,
                limit: None,
            }],
        });
        let mut wire_cenc = plaintext.clone();
        cenc_idx.decrypt_window(0, &mut wire_cenc); // AES-CTR is symmetric
        let first_cenc = wire_cenc[..75].to_vec(); // splits sample #0 (64..160)
        // Upstream tail is XOR-encrypted on the wire; `first_chunk` is already XOR-transformed by prepare_stream_decrypt.
        let mut tail_cenc = wire_cenc[75..].to_vec();
        xor_pipe.transform_window(75, &mut tail_cenc);
        let (got_cenc, keep_cenc) = run_pump(
            first_cenc,
            tail_cenc,
            plaintext.len() as u64,
            StreamDecryptState {
                seg_pipe: Some(xor_pipe),
                cenc: Some(cenc_idx),
                base_offset: 0,
                first_chunk_seg_transformed: true,
            },
        )
        .await;
        assert!(keep_cenc);
        assert_eq!(got_cenc, plaintext);

        // 2) CBCS (AES-128-CBC) where both first_chunk and 19-byte tail chunks cut mid-sample.
        let cbcs_idx = Arc::new(Mp4CencIndex::test_fixture(
            CencScheme::Cbcs,
            key,
            vec![(64, 48, iv0), (112, 80, iv1), (192, 64, iv0)],
        ));
        let mut wire_cbcs = plaintext.clone();
        Mp4CencIndex::test_encrypt_cbc_sample(key, iv0, &mut wire_cbcs[64..112]);
        Mp4CencIndex::test_encrypt_cbc_sample(key, iv1, &mut wire_cbcs[112..192]);
        Mp4CencIndex::test_encrypt_cbc_sample(key, iv0, &mut wire_cbcs[192..256]);
        let (got_cbcs, keep_cbcs) = run_pump(
            wire_cbcs[..82].to_vec(), // splits sample #0 (64..112)
            wire_cbcs[82..].to_vec(),
            plaintext.len() as u64,
            StreamDecryptState {
                seg_pipe: None,
                cenc: Some(cbcs_idx),
                base_offset: 0,
                first_chunk_seg_transformed: true,
            },
        )
        .await;
        assert!(keep_cbcs);
        assert_eq!(got_cbcs, plaintext);
    }
}
