//! Cross-origin media `Referer` fallback, short-lived per-host memory,
//! whitelisted per-stream playback headers (`Referer` / `User-Agent` / `Origin`),
//! manifest-scoped `/img` hotlink headers, and bounded in-memory inline HLS
//! playlists & single-stream `#EXT-X-KEY` material.
//!
//! Some upstream media CDNs require the active site's `Referer` for hotlink
//! protection, while third-party CDNs hosted outside the active site origin
//! reject foreign `Referer` headers with HTTP 403 (browsers normally suppress
//! `Referer` via `no-referrer`). Keep sending `Referer: <base>/` by default,
//! and when a cross-origin media request receives HTTP 403 with `Referer`,
//! retry once without `Referer` and remember `(base_origin, media_host)` for
//! the current transport scope.
//!
//! When a source plugin returns optional `PlayInfo.headers`, only validated
//! `Referer` (strict HTTPS URL, no control chars/userinfo/local hosts),
//! `User-Agent` (single-line printable ASCII <= 256 bytes), and `Origin`
//! (strict RFC 6454 `http(s)` origin, no path/query/userinfo/local hosts) are
//! stored in a short-lived bounded cache cleared on line/proxy/source change.
//! Inline HLS playlists, `#EXT-X-KEY` key bytes, and unified per-stream
//! `PlayInfo.decrypt` plans are stored strictly in memory under unguessable
//! tokens / scoped IDs bound to the active source and request scope, never
//! logged or persisted to disk, and cleared with caches.

use once_cell::sync::Lazy;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const NO_REFERER_TTL: Duration = Duration::from_secs(600);
const MAX_NO_REFERER_ENTRIES: usize = 64;
const STREAM_HEADERS_TTL: Duration = Duration::from_secs(600);
const MAX_STREAM_HEADER_ENTRIES: usize = 128;
const MAX_REFERER_BYTES: usize = 2048;
const MAX_USER_AGENT_BYTES: usize = 256;
const MAX_ORIGIN_BYTES: usize = 512;
const MAX_PROPAGATED_HLS_HOSTS: usize = 16;

pub(crate) const INLINE_PLAYLIST_PREFIX: &str = "hg-inline://playlist/";
pub(crate) const INLINE_KEY_PREFIX: &str = "hg-inline://key/";
pub(crate) const INLINE_KEY_PLACEHOLDER: &str = "hg-inline://key";
const INLINE_MEDIA_TTL: Duration = Duration::from_secs(1800);
const MAX_INLINE_PLAYLISTS: usize = 96;
const MAX_INLINE_PLAYLIST_BYTES: usize = 1024 * 1024;
const MAX_INLINE_PLAYLIST_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_INLINE_CHILD_PLAYLISTS: usize = 16;
const MAX_INLINE_CHILD_PLAYLIST_KEY_LEN: usize = 64;
const MAX_INLINE_CHILD_PLAYLIST_BYTES: usize = 512 * 1024;
const MAX_INLINE_CHILD_PLAYLIST_TOTAL_BYTES: usize = 2 * 1024 * 1024;
const MAX_INLINE_KEYS: usize = 64;
const MAX_STREAM_INLINE_KEYS: usize = 128;
const MAX_DECRYPT_PLANS: usize = 32;
const MAX_DECRYPT_BY_URL: usize = 128;
const MAX_DECRYPT_SEG_INDEX: usize = 4096;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StreamHeaders {
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub origin: Option<String>,
}

impl StreamHeaders {
    pub(crate) fn is_empty(&self) -> bool {
        self.referer.is_none() && self.user_agent.is_none() && self.origin.is_none()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedMediaHeaders {
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub origin: Option<String>,
    pub custom_referer: bool,
    pub image_allowed_origins: Option<Arc<Vec<String>>>,
    pub identity_encoding: bool,
}

impl ResolvedMediaHeaders {
    pub(crate) fn from_referer(referer: Option<&str>) -> Self {
        Self {
            referer: referer.map(str::to_owned),
            user_agent: None,
            origin: None,
            custom_referer: false,
            image_allowed_origins: None,
            identity_encoding: false,
        }
    }

    pub(crate) fn without_referer(&self) -> Self {
        Self {
            referer: None,
            user_agent: self.user_agent.clone(),
            origin: self.origin.clone(),
            custom_referer: false,
            image_allowed_origins: self.image_allowed_origins.clone(),
            identity_encoding: self.identity_encoding,
        }
    }

    pub(crate) fn apply(
        &self,
        mut request: reqwest::RequestBuilder,
        target: &url::Url,
    ) -> reqwest::RequestBuilder {
        if self.identity_encoding {
            request = request.header(reqwest::header::ACCEPT_ENCODING, "identity");
        }
        if let Some(ref allowed) = self.image_allowed_origins {
            // Re-verify target on every hop so redirects outside allowed image origins
            // never receive manifest-declared hotlink headers.
            if !image_target_allowed(target, allowed) {
                return request;
            }
        }
        if let Some(ref value) = self.referer {
            request = request.header(reqwest::header::REFERER, value);
        }
        if let Some(ref value) = self.user_agent {
            request = request.header(reqwest::header::USER_AGENT, value);
        }
        if let Some(ref value) = self.origin {
            request = request.header(reqwest::header::ORIGIN, value);
        }
        request
    }
}

#[derive(Clone)]
struct InlinePlaylistEntry {
    text: Arc<String>,
    base_url: Option<String>,
    source_id: Option<String>,
    req_scope: crate::net::RequestScope,
    expires_at: Instant,
    last_used: Instant,
    bytes: usize,
}

#[derive(Clone)]
struct InlineKeyEntry {
    id: u64,
    bytes: Arc<Vec<u8>>,
    iv: Option<String>,
    match_uri: Option<String>,
    source_id: Option<String>,
    req_scope: crate::net::RequestScope,
    expires_at: Instant,
    last_used: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScopedInlineKey {
    pub id: u64,
    pub uri: String,
    pub iv: Option<String>,
    pub match_uri: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DecryptUrlRole {
    Direct,
    ChildPlaylist,
    Segment,
}

#[derive(Clone)]
struct StreamDecryptEntry {
    plan: Arc<crate::media_decrypt::StreamDecryptPlan>,
    source_id: Option<String>,
    req_scope: crate::net::RequestScope,
    expires_at: Instant,
    last_used: Instant,
}

static NO_REFERER_HOSTS: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static NO_REFERER_HOSTS_LEN: AtomicUsize = AtomicUsize::new(0);
static STREAM_HEADERS_BY_URL: Lazy<Mutex<HashMap<String, (StreamHeaders, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_HEADERS_BY_URL_LEN: AtomicUsize = AtomicUsize::new(0);
static STREAM_HEADERS_BY_HOST: Lazy<Mutex<HashMap<String, (StreamHeaders, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_HEADERS_BY_HOST_LEN: AtomicUsize = AtomicUsize::new(0);
static INLINE_PLAYLISTS: Lazy<Mutex<HashMap<String, InlinePlaylistEntry>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static INLINE_KEYS: Lazy<Mutex<HashMap<String, InlineKeyEntry>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_INLINE_KEYS: Lazy<Mutex<HashMap<String, (Vec<String>, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_INLINE_KEYS_LEN: AtomicUsize = AtomicUsize::new(0);
static NEXT_INLINE_KEY_ID: AtomicU64 = AtomicU64::new(1);
static STREAM_DECRYPT_PLANS: Lazy<Mutex<HashMap<u64, StreamDecryptEntry>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_DECRYPT_BY_URL: Lazy<Mutex<HashMap<String, (u64, DecryptUrlRole, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_DECRYPT_SEG_INDEX: Lazy<Mutex<HashMap<u64, (u64, Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static STREAM_DECRYPT_LEN: AtomicUsize = AtomicUsize::new(0);
static NEXT_DECRYPT_PLAN_ID: AtomicU64 = AtomicU64::new(1);

fn lock_hosts() -> MutexGuard<'static, HashMap<String, Instant>> {
    NO_REFERER_HOSTS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_stream_urls() -> MutexGuard<'static, HashMap<String, (StreamHeaders, Instant)>> {
    STREAM_HEADERS_BY_URL
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_stream_hosts() -> MutexGuard<'static, HashMap<String, (StreamHeaders, Instant)>> {
    STREAM_HEADERS_BY_HOST
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_inline_playlists() -> MutexGuard<'static, HashMap<String, InlinePlaylistEntry>> {
    INLINE_PLAYLISTS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_inline_keys() -> MutexGuard<'static, HashMap<String, InlineKeyEntry>> {
    INLINE_KEYS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_stream_inline_keys() -> MutexGuard<'static, HashMap<String, (Vec<String>, Instant)>> {
    STREAM_INLINE_KEYS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_decrypt_plans() -> MutexGuard<'static, HashMap<u64, StreamDecryptEntry>> {
    STREAM_DECRYPT_PLANS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_decrypt_by_url() -> MutexGuard<'static, HashMap<String, (u64, DecryptUrlRole, Instant)>> {
    STREAM_DECRYPT_BY_URL
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn lock_decrypt_seg_index() -> MutexGuard<'static, HashMap<u64, (u64, Instant)>> {
    STREAM_DECRYPT_SEG_INDEX
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn cache_key(base_origin: &str, host: &str) -> String {
    format!(
        "{}\0{}",
        base_origin.trim_end_matches('/').to_ascii_lowercase(),
        host.to_ascii_lowercase()
    )
}

fn url_cache_key(url: &str) -> String {
    url.trim().split('#').next().unwrap_or("").to_string()
}

fn host_cache_key(target: &url::Url) -> Option<String> {
    let host = target.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(match target.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

fn insert_bounded_headers(
    map: &mut HashMap<String, (StreamHeaders, Instant)>,
    len: &AtomicUsize,
    key: String,
    headers: StreamHeaders,
    now: Instant,
) {
    map.retain(|_, (_, expires)| now < *expires);
    if !map.contains_key(&key) && map.len() >= MAX_STREAM_HEADER_ENTRIES {
        let oldest = map
            .iter()
            .min_by_key(|(_, (_, expires))| *expires)
            .map(|(k, _)| k.clone());
        if let Some(oldest) = oldest {
            map.remove(&oldest);
        }
    }
    map.insert(key, (headers, now + STREAM_HEADERS_TTL));
    len.store(map.len(), Ordering::Release);
}

pub(crate) fn validate_stream_referer(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_REFERER_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    let parsed = crate::network_policy::parse_target_with_mode(trimmed, true).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    reqwest::header::HeaderValue::from_str(trimmed).ok()?;
    Some(trimmed.to_string())
}

pub(crate) fn validate_stream_user_agent(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_USER_AGENT_BYTES
        || !trimmed.bytes().all(|b| (0x20..=0x7e).contains(&b))
    {
        return None;
    }
    reqwest::header::HeaderValue::from_str(trimmed).ok()?;
    Some(trimmed.to_string())
}

pub(crate) fn validate_stream_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_ORIGIN_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    let after_scheme = trimmed.split_once("://")?.1;
    if after_scheme.contains('/') || after_scheme.contains('?') || after_scheme.contains('#') {
        return None;
    }
    let parsed = crate::network_policy::parse_target_with_mode(trimmed, true).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.path() != "/"
    {
        return None;
    }
    let origin = parsed.origin().ascii_serialization();
    if origin == "null" || origin.len() > MAX_ORIGIN_BYTES {
        return None;
    }
    reqwest::header::HeaderValue::from_str(&origin).ok()?;
    Some(origin)
}

/// Strictly whitelist ONLY `Referer`, `User-Agent`, and `Origin`; ignore `Cookie`, `Authorization`, and all other headers.
pub(crate) fn sanitize_play_headers(raw: &Value) -> StreamHeaders {
    let mut out = StreamHeaders::default();
    let Some(obj) = raw.as_object() else {
        return out;
    };
    for (k, v) in obj {
        let Some(val) = v.as_str() else {
            continue;
        };
        let key = k.trim();
        if key.eq_ignore_ascii_case("referer") && out.referer.is_none() {
            out.referer = validate_stream_referer(val);
        } else if key.eq_ignore_ascii_case("user-agent") && out.user_agent.is_none() {
            out.user_agent = validate_stream_user_agent(val);
        } else if key.eq_ignore_ascii_case("origin") && out.origin.is_none() {
            out.origin = validate_stream_origin(val);
        }
    }
    out
}

pub(crate) fn sanitize_play_headers_json(raw: &Value) -> Option<Value> {
    let clean = sanitize_play_headers(raw);
    if clean.is_empty() {
        return None;
    }
    let mut map = Map::new();
    if let Some(referer) = clean.referer {
        map.insert("Referer".into(), Value::String(referer));
    }
    if let Some(user_agent) = clean.user_agent {
        map.insert("User-Agent".into(), Value::String(user_agent));
    }
    if let Some(origin) = clean.origin {
        map.insert("Origin".into(), Value::String(origin));
    }
    Some(Value::Object(map))
}

fn remember_stream_host(host_key: String, headers: &StreamHeaders) {
    if headers.is_empty() || host_key.is_empty() {
        return;
    }
    let now = Instant::now();
    insert_bounded_headers(
        &mut lock_stream_hosts(),
        &STREAM_HEADERS_BY_HOST_LEN,
        host_key,
        headers.clone(),
        now,
    );
}

pub(crate) fn remember_stream_headers(url: &str, headers: &StreamHeaders) {
    if headers.is_empty() {
        return;
    }
    let now = Instant::now();
    let url_key = url_cache_key(url);
    if !url_key.is_empty() {
        insert_bounded_headers(
            &mut lock_stream_urls(),
            &STREAM_HEADERS_BY_URL_LEN,
            url_key,
            headers.clone(),
            now,
        );
    }
    if let Ok(parsed) = url::Url::parse(url) {
        if matches!(parsed.scheme(), "http" | "https") {
            if let Some(host_key) = host_cache_key(&parsed) {
                insert_bounded_headers(
                    &mut lock_stream_hosts(),
                    &STREAM_HEADERS_BY_HOST_LEN,
                    host_key,
                    headers.clone(),
                    now,
                );
            }
        }
    }
}

fn forget_stream_headers(url: &str) {
    if STREAM_HEADERS_BY_URL_LEN.load(Ordering::Acquire) > 0 {
        let key = url_cache_key(url);
        if !key.is_empty() {
            let mut urls = lock_stream_urls();
            if urls.remove(&key).is_some() {
                STREAM_HEADERS_BY_URL_LEN.store(urls.len(), Ordering::Release);
            }
        }
    }
    if STREAM_HEADERS_BY_HOST_LEN.load(Ordering::Acquire) > 0 {
        if let Ok(parsed) = url::Url::parse(url) {
            if matches!(parsed.scheme(), "http" | "https") {
                if let Some(host_key) = host_cache_key(&parsed) {
                    let mut hosts = lock_stream_hosts();
                    if hosts.remove(&host_key).is_some() {
                        STREAM_HEADERS_BY_HOST_LEN.store(hosts.len(), Ordering::Release);
                    }
                }
            }
        }
    }
}

pub(crate) fn is_inline_media_url(url: &str) -> bool {
    url.starts_with("hg-inline://")
}

pub(crate) fn is_inline_playlist_url(url: &str) -> bool {
    extract_inline_playlist_token(url).is_some()
}

pub(crate) fn is_registered_inline_playlist(url: &str) -> bool {
    let Some(token) = extract_inline_playlist_token(url) else {
        return false;
    };
    let now = Instant::now();
    let active_source = crate::source::active_source_id_opt();
    let req_scope = crate::net::request_scope();
    let map = lock_inline_playlists();
    map.get(token).is_some_and(|entry| {
        now < entry.expires_at
            && entry.source_id == active_source
            && entry.req_scope == req_scope
    })
}

fn is_valid_inline_playlist_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_INLINE_CHILD_PLAYLIST_KEY_LEN
        && key != "."
        && key != ".."
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn rewrite_inline_child_refs(text: &str, child_map: &HashMap<String, String>) -> String {
    if child_map.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len().saturating_add(256));
    for raw in text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            out.push('\n');
            continue;
        }
        if line.starts_with('#') {
            if line.contains('"')
                && crate::media_prefetch::contains_ascii_icase(line, b"URI")
            {
                if let Some((tag, attributes)) = crate::media_range::hls_attributes(line) {
                    out.push_str(tag);
                    out.push(':');
                    for (i, attribute) in attributes.into_iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        if let Some((key, value)) = attribute.split_once('=') {
                            let k = key.trim();
                            let k_bytes = k.as_bytes();
                            let is_uri_attr = k_bytes.len() >= 3
                                && k_bytes[k_bytes.len() - 3..].eq_ignore_ascii_case(b"URI");
                            if is_uri_attr {
                                if let Some(uri) = value
                                    .trim()
                                    .strip_prefix('"')
                                    .and_then(|v| v.strip_suffix('"'))
                                {
                                    if let Some(mapped) = child_map.get(uri.trim()) {
                                        out.push_str(k);
                                        out.push_str("=\"");
                                        out.push_str(mapped);
                                        out.push('"');
                                        continue;
                                    }
                                }
                            }
                        }
                        out.push_str(attribute);
                    }
                    out.push('\n');
                    continue;
                }
            }
            out.push_str(line);
            out.push('\n');
            continue;
        }
        if let Some(mapped) = child_map.get(line.trim()) {
            out.push_str(mapped);
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

fn is_valid_hex_token(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn generate_inline_token() -> Option<String> {
    let mut raw = [0u8; 16];
    SystemRandom::new().fill(&mut raw).ok()?;
    let mut out = String::with_capacity(32);
    for b in raw {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    Some(out)
}

fn extract_inline_playlist_token(url: &str) -> Option<&str> {
    let rest = url.strip_prefix(INLINE_PLAYLIST_PREFIX)?;
    let token = rest.strip_suffix(".m3u8")?;
    is_valid_hex_token(token).then_some(token)
}

fn extract_inline_key_token(url: &str) -> Option<&str> {
    let rest = url.strip_prefix(INLINE_KEY_PREFIX)?;
    let token = rest.strip_suffix(".key")?;
    is_valid_hex_token(token).then_some(token)
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn register_inline_playlist(text: String, base_url: Option<String>) -> Option<String> {
    if text.len() > MAX_INLINE_PLAYLIST_BYTES {
        return None;
    }
    if !text
        .trim_start_matches('\u{feff}')
        .trim_start()
        .starts_with("#EXTM3U")
    {
        return None;
    }
    let token = generate_inline_token()?;
    let now = Instant::now();
    let bytes = text.len();
    let entry = InlinePlaylistEntry {
        text: Arc::new(text),
        base_url,
        source_id: crate::source::active_source_id_opt(),
        req_scope: crate::net::request_scope(),
        expires_at: now + INLINE_MEDIA_TTL,
        last_used: now,
        bytes,
    };
    let mut map = lock_inline_playlists();
    map.retain(|_, e| now < e.expires_at);
    let mut total_bytes: usize = map.values().map(|e| e.bytes).sum();
    while map.len() >= MAX_INLINE_PLAYLISTS
        || total_bytes.saturating_add(bytes) > MAX_INLINE_PLAYLIST_TOTAL_BYTES
    {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, e)| e.last_used)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        if let Some(removed) = map.remove(&oldest) {
            total_bytes = total_bytes.saturating_sub(removed.bytes);
        }
    }
    map.insert(token.clone(), entry);
    Some(format!("{INLINE_PLAYLIST_PREFIX}{token}.m3u8"))
}

fn register_inline_key(
    key_bytes: Vec<u8>,
    iv: Option<String>,
    match_uri: Option<String>,
) -> Option<String> {
    if key_bytes.len() != 16 {
        return None;
    }
    let token = generate_inline_token()?;
    let now = Instant::now();
    let id = NEXT_INLINE_KEY_ID.fetch_add(1, Ordering::Relaxed);
    let entry = InlineKeyEntry {
        id,
        bytes: Arc::new(key_bytes),
        iv,
        match_uri,
        source_id: crate::source::active_source_id_opt(),
        req_scope: crate::net::request_scope(),
        expires_at: now + INLINE_MEDIA_TTL,
        last_used: now,
    };
    let mut map = lock_inline_keys();
    map.retain(|_, e| now < e.expires_at);
    while map.len() >= MAX_INLINE_KEYS {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, e)| e.last_used)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        map.remove(&oldest);
    }
    map.insert(token.clone(), entry);
    Some(token)
}

fn bind_stream_inline_keys(stream_url: &str, key_tokens: &[String]) {
    let key = url_cache_key(stream_url);
    if key.is_empty() || key_tokens.is_empty() {
        return;
    }
    let now = Instant::now();
    let mut map = lock_stream_inline_keys();
    map.retain(|_, (_, exp)| now < *exp);
    if !map.contains_key(&key) && map.len() >= MAX_STREAM_INLINE_KEYS {
        if let Some(oldest) = map
            .iter()
            .min_by_key(|(_, (_, exp))| *exp)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest);
        }
    }
    map.insert(key, (key_tokens.to_vec(), now + INLINE_MEDIA_TTL));
    STREAM_INLINE_KEYS_LEN.store(map.len(), Ordering::Release);
}

fn unbind_stream_inline_keys(stream_url: &str) {
    if STREAM_INLINE_KEYS_LEN.load(Ordering::Acquire) == 0 {
        return;
    }
    let key = url_cache_key(stream_url);
    if !key.is_empty() {
        let mut map = lock_stream_inline_keys();
        if map.remove(&key).is_some() {
            STREAM_INLINE_KEYS_LEN.store(map.len(), Ordering::Release);
        }
    }
}

pub(crate) fn resolve_inline_playlist(url: &str) -> Option<(Arc<String>, Option<String>)> {
    let token = extract_inline_playlist_token(url)?;
    let now = Instant::now();
    let active_source = crate::source::active_source_id_opt();
    let req_scope = crate::net::request_scope();
    let mut map = lock_inline_playlists();
    let entry = map.get_mut(token)?;
    if now >= entry.expires_at || entry.source_id != active_source || entry.req_scope != req_scope {
        return None;
    }
    entry.last_used = now;
    Some((Arc::clone(&entry.text), entry.base_url.clone()))
}

pub(crate) fn resolve_inline_key(url: &str) -> Option<Arc<Vec<u8>>> {
    let token = extract_inline_key_token(url)?;
    let now = Instant::now();
    let active_source = crate::source::active_source_id_opt();
    let req_scope = crate::net::request_scope();
    let mut map = lock_inline_keys();
    let entry = map.get_mut(token)?;
    if now >= entry.expires_at || entry.source_id != active_source || entry.req_scope != req_scope {
        return None;
    }
    entry.last_used = now;
    Some(Arc::clone(&entry.bytes))
}

pub(crate) fn lookup_stream_inline_keys(playlist_url: &str) -> Vec<ScopedInlineKey> {
    if STREAM_INLINE_KEYS_LEN.load(Ordering::Acquire) == 0 {
        return Vec::new();
    }
    let key = url_cache_key(playlist_url);
    if key.is_empty() {
        return Vec::new();
    }
    let now = Instant::now();
    let Some(tokens) = ({
        let map = lock_stream_inline_keys();
        map.get(&key)
            .filter(|(_, exp)| now < *exp)
            .map(|(t, _)| t.clone())
    }) else {
        return Vec::new();
    };
    let active_source = crate::source::active_source_id_opt();
    let req_scope = crate::net::request_scope();
    let mut keys = lock_inline_keys();
    let mut out = Vec::with_capacity(tokens.len());
    for token in tokens {
        let Some(entry) = keys.get_mut(&token) else {
            continue;
        };
        if now >= entry.expires_at
            || entry.source_id != active_source
            || entry.req_scope != req_scope
        {
            continue;
        }
        entry.last_used = now;
        out.push(ScopedInlineKey {
            id: entry.id,
            uri: format!("{INLINE_KEY_PREFIX}{token}.key"),
            iv: entry.iv.clone(),
            match_uri: entry.match_uri.clone(),
        });
    }
    out
}

pub(crate) fn scoped_inline_key_id(playlist_url: &str) -> u64 {
    let keys = lookup_stream_inline_keys(playlist_url);
    match keys.as_slice() {
        [] => 0,
        [single] => single.id,
        many => {
            let mut h: u64 = 0xcbf2_9ce4_8422_2325;
            for k in many {
                for b in k.id.to_le_bytes() {
                    h ^= b as u64;
                    h = h.wrapping_mul(0x0000_0100_0000_01b3);
                }
            }
            if h == 0 { 1 } else { h }
        }
    }
}

pub(crate) fn propagate_stream_inline_keys(parent_url: &str, child_url: &str) {
    if STREAM_INLINE_KEYS_LEN.load(Ordering::Acquire) == 0 {
        return;
    }
    let parent_key = url_cache_key(parent_url);
    if parent_key.is_empty() {
        return;
    }
    let now = Instant::now();
    let tokens = {
        let map = lock_stream_inline_keys();
        map.get(&parent_key)
            .filter(|(_, exp)| now < *exp)
            .map(|(t, _)| t.clone())
    };
    if let Some(tokens) = tokens {
        bind_stream_inline_keys(child_url, &tokens);
    }
}

fn register_decrypt_plan(plan: Arc<crate::media_decrypt::StreamDecryptPlan>) -> u64 {
    let id = plan.id;
    let now = Instant::now();
    let entry = StreamDecryptEntry {
        plan,
        source_id: crate::source::active_source_id_opt(),
        req_scope: crate::net::request_scope(),
        expires_at: now + INLINE_MEDIA_TTL,
        last_used: now,
    };
    let mut plans = lock_decrypt_plans();
    plans.retain(|_, e| now < e.expires_at);
    while plans.len() >= MAX_DECRYPT_PLANS {
        let Some(oldest) = plans
            .iter()
            .min_by_key(|(_, e)| e.last_used)
            .map(|(k, _)| *k)
        else {
            break;
        };
        plans.remove(&oldest);
    }
    plans.insert(id, entry);
    STREAM_DECRYPT_LEN.store(plans.len(), Ordering::Release);
    id
}

fn bind_stream_decrypt_url(stream_url: &str, plan_id: u64, role: DecryptUrlRole) {
    let url_key = url_cache_key(stream_url);
    if url_key.is_empty() {
        return;
    }
    let now = Instant::now();
    let mut map = lock_decrypt_by_url();
    map.retain(|_, (_, _, exp)| now < *exp);
    if !map.contains_key(&url_key) && map.len() >= MAX_DECRYPT_BY_URL {
        if let Some(oldest) = map
            .iter()
            .min_by_key(|(_, (_, _, exp))| *exp)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest);
        }
    }
    map.insert(url_key, (plan_id, role, now + INLINE_MEDIA_TTL));
}

fn bind_stream_decrypt_segment(seg_url: &str, plan_id: u64) {
    let url_key = url_cache_key(seg_url);
    if url_key.is_empty() {
        return;
    }
    let hash = fnv1a_64(url_key.as_bytes());
    let now = Instant::now();
    let mut map = lock_decrypt_seg_index();
    if map.len() >= MAX_DECRYPT_SEG_INDEX {
        map.retain(|_, (_, exp)| now < *exp);
        if !map.contains_key(&hash) && map.len() >= MAX_DECRYPT_SEG_INDEX {
            // Drop expired or oldest ~25% batch to avoid O(N) eviction on every segment.
            let target_keep = MAX_DECRYPT_SEG_INDEX * 3 / 4;
            let mut entries: Vec<(u64, Instant)> = map.iter().map(|(&k, &(_, exp))| (k, exp)).collect();
            entries.sort_unstable_by_key(|&(_, exp)| exp);
            let remove_count = map.len().saturating_sub(target_keep);
            for (k, _) in entries.into_iter().take(remove_count) {
                map.remove(&k);
            }
        }
    }
    map.insert(hash, (plan_id, now + INLINE_MEDIA_TTL));
}

fn unbind_stream_decrypt_url(stream_url: &str) {
    if STREAM_DECRYPT_LEN.load(Ordering::Acquire) == 0 {
        return;
    }
    let url_key = url_cache_key(stream_url);
    if url_key.is_empty() {
        return;
    }
    lock_decrypt_by_url().remove(&url_key);
    let hash = fnv1a_64(url_key.as_bytes());
    lock_decrypt_seg_index().remove(&hash);
}

pub(crate) fn lookup_stream_decrypt_with_role(
    url: &str,
) -> Option<(Arc<crate::media_decrypt::StreamDecryptPlan>, DecryptUrlRole)> {
    if STREAM_DECRYPT_LEN.load(Ordering::Acquire) == 0 {
        return None;
    }
    let url_key = url_cache_key(url);
    if url_key.is_empty() {
        return None;
    }
    let now = Instant::now();
    let hit = {
        let map = lock_decrypt_by_url();
        map.get(&url_key)
            .filter(|(_, _, exp)| now < *exp)
            .map(|&(id, role, _)| (id, role))
    }
    .or_else(|| {
        let hash = fnv1a_64(url_key.as_bytes());
        let map = lock_decrypt_seg_index();
        map.get(&hash)
            .filter(|(_, exp)| now < *exp)
            .map(|&(id, _)| (id, DecryptUrlRole::Segment))
    })?;

    let active_source = crate::source::active_source_id_opt();
    let req_scope = crate::net::request_scope();
    let mut plans = lock_decrypt_plans();
    let entry = plans.get_mut(&hit.0)?;
    if now >= entry.expires_at || entry.source_id != active_source || entry.req_scope != req_scope {
        return None;
    }
    entry.last_used = now;
    Some((Arc::clone(&entry.plan), hit.1))
}

pub(crate) fn lookup_stream_decrypt_plan(
    url: &str,
) -> Option<Arc<crate::media_decrypt::StreamDecryptPlan>> {
    lookup_stream_decrypt_with_role(url).map(|(plan, _)| plan)
}

pub(crate) fn scoped_decrypt_plan_id(url: &str) -> u64 {
    lookup_stream_decrypt_with_role(url).map_or(0, |(p, _)| p.id)
}

pub(crate) fn should_bypass_stream_for_decrypt(url: &str, head: bool) -> bool {
    let Some((plan, role)) = lookup_stream_decrypt_with_role(url) else {
        return false;
    };
    if role == DecryptUrlRole::ChildPlaylist {
        return true;
    }
    if !plan.has_segment_transform() {
        return false;
    }
    if head {
        !plan.preserves_length()
    } else {
        !plan.is_range_compatible()
    }
}

pub(crate) fn propagate_stream_decrypt_child(
    parent_url: &str,
    child_url: &str,
    role: DecryptUrlRole,
) {
    if STREAM_DECRYPT_LEN.load(Ordering::Acquire) == 0 {
        return;
    }
    let Some((plan, _)) = lookup_stream_decrypt_with_role(parent_url) else {
        return;
    };
    match role {
        DecryptUrlRole::Segment => bind_stream_decrypt_segment(child_url, plan.id),
        DecryptUrlRole::Direct | DecryptUrlRole::ChildPlaylist => {
            bind_stream_decrypt_url(child_url, plan.id, role);
        }
    }
}

fn propagate_stream_decrypt_redirect(initial_url: &str, final_url: &str) {
    if STREAM_DECRYPT_LEN.load(Ordering::Acquire) == 0 {
        return;
    }
    let Some((plan, role)) = lookup_stream_decrypt_with_role(initial_url) else {
        return;
    };
    match role {
        DecryptUrlRole::Segment => bind_stream_decrypt_segment(final_url, plan.id),
        DecryptUrlRole::Direct | DecryptUrlRole::ChildPlaylist => {
            bind_stream_decrypt_url(final_url, plan.id, role);
        }
    }
}

fn collect_play_info_urls(obj: &Map<String, Value>) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    let mut push_unique = |raw: &str| {
        let u = raw.trim();
        if !u.is_empty() && !urls.iter().any(|existing| existing == u) {
            urls.push(u.to_string());
        }
    };
    for key in ["video_url", "video_url_hevc"] {
        if let Some(u) = obj.get(key).and_then(Value::as_str) {
            push_unique(u);
        }
    }
    if let Some(streams) = obj.get("streams").and_then(Value::as_object) {
        for key in ["main", "hevc", "preview"] {
            if let Some(u) = streams.get(key).and_then(Value::as_str) {
                push_unique(u);
            }
        }
    }
    if let Some(qualities) = obj.get("qualities").and_then(Value::as_array) {
        for q in qualities {
            if let Some(u) = q.as_object().and_then(|m| m.get("url")).and_then(Value::as_str) {
                push_unique(u);
            }
        }
    }
    urls
}

fn parse_validated_base_url(raw: Option<&Value>) -> Option<String> {
    raw.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| crate::network_policy::parse_target(s).ok())
        .map(|u| u.to_string())
}

/// Register per-stream headers, optional inline/decrypted HLS playlists
/// (`playlist`, `playlistHevc`, `inlinePlaylists`, and per-quality `playlist`),
/// and unified `PlayInfo.decrypt` rules (plus backwards-compatible `hlsKey`).
/// Strips all raw inline playlist and secret fields before returning over IPC.
pub(crate) fn register_play_info_media(info: &mut Value) {
    let Some(obj) = info.as_object_mut() else {
        return;
    };
    let raw_inline_playlists = obj.remove("inlinePlaylists");
    let raw_playlist = obj.remove("playlist");
    let raw_playlist_hevc = obj.remove("playlistHevc");
    let raw_playlist_base = obj.remove("playlistBaseUrl");
    let raw_hls_key = obj.remove("hlsKey");
    let raw_decrypt = obj.remove("decrypt");
    let _ = obj.remove("mp4CencKey");

    let prior_urls = collect_play_info_urls(obj);
    let explicit_base = parse_validated_base_url(raw_playlist_base.as_ref());
    let fallback_base = prior_urls
        .iter()
        .find(|u| crate::network_policy::parse_target(u).is_ok())
        .cloned();
    let default_base = explicit_base.or(fallback_base);
    let mut extra_base_urls: Vec<String> = Vec::new();
    let mut record_base_for_headers = |b: &Option<String>| {
        if let Some(ref s) = b {
            if !extra_base_urls.iter().any(|e| e == s) {
                extra_base_urls.push(s.clone());
            }
        }
    };

    // 1. Register optional child `inlinePlaylists` first so master playlists can reference them.
    let mut child_map: HashMap<String, String> = HashMap::new();
    let mut registered_child_urls: Vec<String> = Vec::new();
    if let Some(entries) = raw_inline_playlists.as_ref().and_then(Value::as_object) {
        let mut total_child_bytes = 0usize;
        for (key, val) in entries {
            if child_map.len() >= MAX_INLINE_CHILD_PLAYLISTS {
                break;
            }
            if !is_valid_inline_playlist_key(key) {
                continue;
            }
            let Some(text) = val.as_str() else {
                continue;
            };
            if text.len() > MAX_INLINE_CHILD_PLAYLIST_BYTES {
                continue;
            }
            if total_child_bytes.saturating_add(text.len()) > MAX_INLINE_CHILD_PLAYLIST_TOTAL_BYTES {
                continue;
            }
            if let Some(inline_url) = register_inline_playlist(text.to_string(), default_base.clone())
            {
                total_child_bytes = total_child_bytes.saturating_add(text.len());
                child_map.insert(key.clone(), inline_url.clone());
                registered_child_urls.push(inline_url);
                record_base_for_headers(&default_base);
            }
        }
    }

    // Deduplicate identical master inline playlists within a single PlayInfo response
    // (e.g. when `playlist` and `qualities[0].playlist` or `playlistHevc` carry the same text).
    let mut dedup_masters: HashMap<(String, Option<String>), String> = HashMap::new();
    let mut register_master_playlist =
        |raw_text: String, base_url: Option<String>| -> Option<String> {
            let rewritten = rewrite_inline_child_refs(&raw_text, &child_map);
            let dedup_key = (rewritten.clone(), base_url.clone());
            if let Some(existing) = dedup_masters.get(&dedup_key) {
                return Some(existing.clone());
            }
            let inline_url = register_inline_playlist(rewritten, base_url)?;
            dedup_masters.insert(dedup_key, inline_url.clone());
            Some(inline_url)
        };

    // 2. Register top-level `playlist` (main slot) and `playlistHevc` (hevc slot).
    if let Some(playlist_text) = raw_playlist.and_then(|v| match v {
        Value::String(s) => Some(s),
        _ => None,
    }) {
        if let Some(inline_url) = register_master_playlist(playlist_text, default_base.clone()) {
            record_base_for_headers(&default_base);
            obj.insert("video_url".into(), Value::String(inline_url.clone()));
            if let Some(streams) = obj.get_mut("streams").and_then(Value::as_object_mut) {
                streams.insert("main".into(), Value::String(inline_url));
            }
        }
    }

    if let Some(hevc_text) = raw_playlist_hevc.and_then(|v| match v {
        Value::String(s) => Some(s),
        _ => None,
    }) {
        if let Some(inline_url) = register_master_playlist(hevc_text, default_base.clone()) {
            record_base_for_headers(&default_base);
            obj.insert("video_url_hevc".into(), Value::String(inline_url.clone()));
            if let Some(streams) = obj.get_mut("streams").and_then(Value::as_object_mut) {
                streams.insert("hevc".into(), Value::String(inline_url));
            }
        }
    }

    // 3. Register per-quality inline playlists and strip raw `playlist`/`playlistBaseUrl`.
    if let Some(Value::Array(mut qualities)) = obj.remove("qualities") {
        let mut clean_qualities: Vec<Value> = Vec::with_capacity(qualities.len());
        for entry in qualities.drain(..) {
            let Value::Object(mut q) = entry else {
                continue;
            };
            let q_playlist = q.remove("playlist");
            let q_base_raw = q.remove("playlistBaseUrl");
            let mut registered_for_item = false;
            if let Some(playlist_text) = q_playlist.and_then(|v| match v {
                Value::String(s) => Some(s),
                _ => None,
            }) {
                let item_existing_base = q
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && !is_inline_media_url(s))
                    .and_then(|s| crate::network_policy::parse_target(s).ok())
                    .map(|u| u.to_string());
                let resolved_q_base = parse_validated_base_url(q_base_raw.as_ref())
                    .or(item_existing_base)
                    .or_else(|| default_base.clone());
                if let Some(inline_url) =
                    register_master_playlist(playlist_text, resolved_q_base.clone())
                {
                    record_base_for_headers(&resolved_q_base);
                    q.insert("url".into(), Value::String(inline_url));
                    registered_for_item = true;
                }
            }
            let valid_url = q
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .is_some_and(|u| {
                    !u.is_empty()
                        && (registered_for_item
                            || (!is_inline_media_url(u)
                                && (u.starts_with("http://") || u.starts_with("https://"))))
                });
            if valid_url {
                clean_qualities.push(Value::Object(q));
            }
        }
        if !clean_qualities.is_empty() {
            obj.insert("qualities".into(), Value::Array(clean_qualities));
        }
    }

    // 4. Backfill `video_url`/`streams.main` and `video_url_hevc`/`streams.hevc`
    //    from finalized `qualities[]` (and copy `video_url_hevc` -> `video_url` if still empty).
    crate::source::commands::backfill_streams_from_qualities(obj);
    let main_empty = obj
        .get("video_url")
        .and_then(Value::as_str)
        .is_none_or(|s| s.trim().is_empty());
    if main_empty {
        if let Some(hevc) = obj
            .get("video_url_hevc")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
        {
            obj.insert("video_url".into(), Value::String(hevc));
        }
    }

    let current_urls = collect_play_info_urls(obj);

    let mut parsed_decrypt = raw_decrypt
        .as_ref()
        .map(crate::media_decrypt::parse_play_decrypt)
        .unwrap_or(crate::media_decrypt::ParsedPlayDecrypt {
            hls_keys: Vec::new(),
            mp4_cenc: None,
            playlist_steps: Vec::new(),
            segment_steps: Vec::new(),
        });
    if let Some(legacy_key) = raw_hls_key
        .as_ref()
        .and_then(crate::media_decrypt::parse_legacy_hls_key)
    {
        if parsed_decrypt.hls_keys.len() < 8 {
            parsed_decrypt.hls_keys.push(legacy_key);
        }
    }

    let mut key_tokens = Vec::with_capacity(parsed_decrypt.hls_keys.len());
    for entry in parsed_decrypt.hls_keys {
        if let Some(token) = register_inline_key(entry.bytes, entry.iv, entry.match_uri) {
            key_tokens.push(token);
        }
    }
    if !key_tokens.is_empty() {
        for u in current_urls.iter().chain(registered_child_urls.iter()) {
            bind_stream_inline_keys(u, &key_tokens);
        }
    } else {
        for u in current_urls.iter().chain(registered_child_urls.iter()) {
            unbind_stream_inline_keys(u);
        }
    }

    let has_plan = parsed_decrypt.mp4_cenc.is_some()
        || !parsed_decrypt.playlist_steps.is_empty()
        || !parsed_decrypt.segment_steps.is_empty();
    if has_plan {
        let id = NEXT_DECRYPT_PLAN_ID.fetch_add(1, Ordering::Relaxed);
        let plan = Arc::new(crate::media_decrypt::StreamDecryptPlan {
            id,
            mp4_cenc: parsed_decrypt.mp4_cenc.map(Arc::new),
            playlist_bytes: (!parsed_decrypt.playlist_steps.is_empty()).then(|| {
                Arc::new(crate::media_decrypt::ByteTransformPipeline {
                    steps: parsed_decrypt.playlist_steps,
                })
            }),
            segment_bytes: (!parsed_decrypt.segment_steps.is_empty()).then(|| {
                Arc::new(crate::media_decrypt::ByteTransformPipeline {
                    steps: parsed_decrypt.segment_steps,
                })
            }),
        });
        register_decrypt_plan(plan);
        for u in &current_urls {
            if is_inline_media_url(u)
                || url::Url::parse(u)
                    .is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https"))
            {
                bind_stream_decrypt_url(u, id, DecryptUrlRole::Direct);
            }
        }
        for u in &registered_child_urls {
            bind_stream_decrypt_url(u, id, DecryptUrlRole::ChildPlaylist);
        }
    } else {
        for u in current_urls.iter().chain(registered_child_urls.iter()) {
            unbind_stream_decrypt_url(u);
        }
    }

    let headers = obj
        .get("headers")
        .map(sanitize_play_headers)
        .unwrap_or_default();
    if headers.is_empty() {
        for u in current_urls
            .iter()
            .chain(registered_child_urls.iter())
            .chain(extra_base_urls.iter())
            .chain(prior_urls.iter())
        {
            forget_stream_headers(u);
        }
        return;
    }
    for u in current_urls.iter().chain(registered_child_urls.iter()) {
        if is_inline_media_url(u)
            || url::Url::parse(u).is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https"))
        {
            remember_stream_headers(u, &headers);
        }
    }
    for base in &extra_base_urls {
        remember_stream_headers(base, &headers);
    }
}

#[allow(dead_code)]
pub(crate) fn register_play_info_headers(info: &Value) {
    let Some(obj) = info.as_object() else {
        return;
    };
    let headers = obj
        .get("headers")
        .map(sanitize_play_headers)
        .unwrap_or_default();
    let urls = collect_play_info_urls(obj);
    if headers.is_empty() {
        for u in &urls {
            forget_stream_headers(u);
        }
        return;
    }
    for u in &urls {
        if is_inline_media_url(u)
            || url::Url::parse(u).is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https"))
        {
            remember_stream_headers(u, &headers);
        }
    }
}

fn ends_with_dot_suffix_ascii_icase(host: &str, suffix: &str) -> bool {
    let bytes = host.as_bytes();
    let sbytes = suffix.as_bytes();
    bytes.eq_ignore_ascii_case(sbytes)
        || (bytes.len() > sbytes.len()
            && bytes[bytes.len() - sbytes.len() - 1] == b'.'
            && bytes[bytes.len() - sbytes.len()..].eq_ignore_ascii_case(sbytes))
}

fn strict_https_target_ok(target: &url::Url) -> bool {
    if target.scheme() != "https"
        || !target.username().is_empty()
        || target.password().is_some()
        || target.as_str().chars().any(char::is_control)
    {
        return false;
    }
    match target.host() {
        Some(url::Host::Ipv4(ip)) => crate::network_policy::allowed_ip(ip.into()),
        Some(url::Host::Ipv6(ip)) => crate::network_policy::allowed_ip(ip.into()),
        Some(url::Host::Domain(name)) => {
            if name.contains('*') {
                return false;
            }
            let trimmed = name.trim_end_matches('.');
            !crate::network_policy::is_internal_webview_host(trimmed)
                && !["localhost", "local", "internal", "home.arpa"]
                    .iter()
                    .any(|suffix| ends_with_dot_suffix_ascii_icase(trimmed, suffix))
        }
        None => false,
    }
}

fn image_target_allowed(target: &url::Url, allowed_origins: &[String]) -> bool {
    if allowed_origins.is_empty() || !strict_https_target_ok(target) {
        return false;
    }
    allowed_origins
        .iter()
        .any(|entry| crate::source::manifest::origin_entry_matches(target, entry))
}

pub(crate) fn extract_query_sid(query: &str) -> Option<String> {
    for kv in query.split('&') {
        if let Some(raw) = kv.strip_prefix("sid=") {
            let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy();
            let trimmed = decoded.trim();
            if !trimmed.is_empty() && trimmed.len() <= 128 {
                return Some(trimmed.to_string());
            }
            return None;
        }
    }
    None
}

pub(crate) fn resolve_image_headers(
    base_origin: &str,
    url: &str,
    target: Option<&url::Url>,
) -> ResolvedMediaHeaders {
    resolve_image_headers_with_policy(base_origin, url, target, crate::source::active_image_headers())
}

fn resolve_image_headers_with_policy(
    base_origin: &str,
    _url: &str,
    target: Option<&url::Url>,
    policy: Option<crate::source::manifest::ImageHeadersPolicy>,
) -> ResolvedMediaHeaders {
    if let Some(policy) = policy {
        if target.is_some_and(|t| image_target_allowed(t, &policy.allowed_origins)) {
            let allowed = Some(Arc::new(policy.allowed_origins));
            if policy.referer.is_some() {
                return ResolvedMediaHeaders {
                    referer: policy.referer,
                    user_agent: policy.user_agent,
                    origin: None,
                    custom_referer: true,
                    image_allowed_origins: allowed,
                    identity_encoding: false,
                };
            }
            return ResolvedMediaHeaders {
                referer: initial_referer(base_origin, target),
                user_agent: policy.user_agent,
                origin: None,
                custom_referer: false,
                image_allowed_origins: allowed,
                identity_encoding: false,
            };
        }
    }
    ResolvedMediaHeaders {
        referer: initial_referer(base_origin, target),
        user_agent: None,
        origin: None,
        custom_referer: false,
        image_allowed_origins: None,
        identity_encoding: false,
    }
}

fn lookup_stream_headers(url: &str, target: Option<&url::Url>) -> Option<StreamHeaders> {
    let has_urls = STREAM_HEADERS_BY_URL_LEN.load(Ordering::Acquire) > 0;
    let has_hosts = STREAM_HEADERS_BY_HOST_LEN.load(Ordering::Acquire) > 0;
    if !has_urls && !has_hosts {
        return None;
    }
    let now = Instant::now();
    if has_urls {
        let url_key = url_cache_key(url);
        if !url_key.is_empty() {
            let hit = lock_stream_urls()
                .get(&url_key)
                .filter(|(_, expires)| now < *expires)
                .map(|(h, _)| h.clone());
            if hit.is_some() {
                return hit;
            }
        }
    }
    if has_hosts {
        return target.and_then(host_cache_key).and_then(|host_key| {
            lock_stream_hosts()
                .get(&host_key)
                .filter(|(_, expires)| now < *expires)
                .map(|(h, _)| h.clone())
        });
    }
    None
}

pub(crate) fn resolve_media_headers(
    base_origin: &str,
    url: &str,
    target: Option<&url::Url>,
) -> ResolvedMediaHeaders {
    let custom = lookup_stream_headers(url, target);
    if let Some(custom_ref) = custom.as_ref().and_then(|h| h.referer.clone()) {
        return ResolvedMediaHeaders {
            referer: Some(custom_ref),
            user_agent: custom.as_ref().and_then(|h| h.user_agent.clone()),
            origin: custom.and_then(|h| h.origin),
            custom_referer: true,
            image_allowed_origins: None,
            identity_encoding: false,
        };
    }
    ResolvedMediaHeaders {
        referer: initial_referer(base_origin, target),
        user_agent: custom.as_ref().and_then(|h| h.user_agent.clone()),
        origin: custom.and_then(|h| h.origin),
        custom_referer: false,
        image_allowed_origins: None,
        identity_encoding: false,
    }
}

pub(crate) fn propagate_redirect_headers(
    initial_url: &str,
    initial_target: Option<&url::Url>,
    final_url: &url::Url,
) {
    if final_url.as_str() == initial_url {
        return;
    }
    if let Some(headers) = lookup_stream_headers(initial_url, initial_target) {
        remember_stream_headers(final_url.as_str(), &headers);
    }
    propagate_stream_inline_keys(initial_url, final_url.as_str());
    propagate_stream_decrypt_redirect(initial_url, final_url.as_str());
}

fn is_same_host_relative(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() || s.starts_with("//") || s.bytes().any(|b| b < 0x20 || b == b'\\') {
        return false;
    }
    for b in s.bytes() {
        match b {
            b'/' | b'?' | b'#' => return true,
            b':' => return false,
            _ => {}
        }
    }
    true
}

/// Active single-pass HLS header propagator so playlist rewrite/indexing does not
/// re-scan and re-parse every segment URL a second time.
pub(crate) struct HlsHeaderPropagator {
    headers: StreamHeaders,
    seen_hosts: HashSet<String>,
    base_prefix: Option<String>,
    added: usize,
}

impl HlsHeaderPropagator {
    pub(crate) fn for_playlist(playlist_url: &str, parsed_base: Option<&url::Url>) -> Option<Self> {
        let headers = lookup_stream_headers(playlist_url, parsed_base)?;
        let mut seen_hosts = HashSet::new();
        if let Some(base_host) = parsed_base.and_then(host_cache_key) {
            seen_hosts.insert(base_host);
        }
        let base_prefix = parsed_base.and_then(|u| {
            if !matches!(u.scheme(), "http" | "https") {
                return None;
            }
            let host = u.host_str()?;
            if host.is_empty() {
                return None;
            }
            Some(match u.port() {
                Some(port) => format!("{}://{host}:{port}/", u.scheme()),
                None => format!("{}://{host}/", u.scheme()),
            })
        });
        Some(Self {
            headers,
            seen_hosts,
            base_prefix,
            added: 0,
        })
    }

    pub(crate) fn note_parsed_url(&mut self, target: &url::Url) {
        if self.added >= MAX_PROPAGATED_HLS_HOSTS {
            return;
        }
        if !matches!(target.scheme(), "http" | "https") {
            return;
        }
        let Some(host_key) = host_cache_key(target) else {
            return;
        };
        if self.seen_hosts.insert(host_key.clone()) {
            remember_stream_host(host_key, &self.headers);
            self.added += 1;
        }
    }

    pub(crate) fn note_url(&mut self, url_str: &str) {
        if self.added >= MAX_PROPAGATED_HLS_HOSTS {
            return;
        }
        if self
            .base_prefix
            .as_deref()
            .is_some_and(|prefix| url_str.starts_with(prefix))
        {
            return;
        }
        let Ok(target) = url::Url::parse(url_str) else {
            return;
        };
        self.note_parsed_url(&target);
    }

    pub(crate) fn note_playlist_url(
        &mut self,
        raw_uri: &str,
        abs_url: &str,
        has_parsed_base: bool,
    ) {
        if self.added >= MAX_PROPAGATED_HLS_HOSTS {
            return;
        }
        if has_parsed_base && is_same_host_relative(raw_uri) {
            return;
        }
        self.note_url(abs_url);
    }
}

pub(crate) fn propagate_hls_headers(playlist_url: &str, text: &str) {
    let parsed_base = url::Url::parse(playlist_url).ok();
    let Some(mut prop) = HlsHeaderPropagator::for_playlist(playlist_url, parsed_base.as_ref()) else {
        return;
    };
    let mut candidates: Vec<&str> = Vec::new();
    for raw in text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim();
        if line.is_empty()
            || line.starts_with("#EXT-X-CONTENT-STEERING:")
            || line.starts_with("#EXT-X-DATERANGE:")
        {
            continue;
        }
        candidates.clear();
        if line.starts_with('#') {
            if !line.contains('"') {
                continue;
            }
            let upper = line.to_ascii_uppercase();
            let mut offset = 0usize;
            while let Some(pos) = upper[offset..].find("URI=\"") {
                let start = offset + pos + 5;
                if let Some(end) = line[start..].find('"') {
                    let uri = line[start..start + end].trim();
                    if !uri.is_empty() {
                        candidates.push(uri);
                    }
                    offset = start + end + 1;
                } else {
                    break;
                }
            }
        } else {
            candidates.push(line);
        }
        for uri in &candidates {
            if prop.added >= MAX_PROPAGATED_HLS_HOSTS {
                return;
            }
            if parsed_base.is_some() && is_same_host_relative(uri) {
                continue;
            }
            if uri.starts_with("http://") || uri.starts_with("https://") {
                prop.note_url(uri);
            } else if let Some(target) = parsed_base.as_ref().and_then(|b| b.join(uri).ok()) {
                prop.note_parsed_url(&target);
            }
        }
    }
}

fn is_cross_origin(base_origin: &str, target: &url::Url) -> bool {
    if base_origin.is_empty() {
        return false;
    }
    url::Url::parse(base_origin)
        .ok()
        .is_some_and(|base_url| base_url.origin() != target.origin())
}

fn omits_referer(base_origin: &str, host: &str, now: Instant) -> bool {
    if NO_REFERER_HOSTS_LEN.load(Ordering::Acquire) == 0 {
        return false;
    }
    let key = cache_key(base_origin, host);
    lock_hosts().get(&key).is_some_and(|expires| now < *expires)
}

pub(crate) fn initial_referer(base_origin: &str, target: Option<&url::Url>) -> Option<String> {
    if base_origin.is_empty() {
        return None;
    }
    if NO_REFERER_HOSTS_LEN.load(Ordering::Acquire) > 0 {
        if let Some(target_url) = target {
            if is_cross_origin(base_origin, target_url)
                && target_url
                    .host_str()
                    .is_some_and(|host| omits_referer(base_origin, host, Instant::now()))
            {
                return None;
            }
        }
    }
    Some(format!("{base_origin}/"))
}

pub(crate) fn can_retry_without_referer(
    base_origin: &str,
    target: Option<&url::Url>,
    sent_referer: bool,
    status: u16,
) -> bool {
    status == 403
        && sent_referer
        && target.is_some_and(|target_url| is_cross_origin(base_origin, target_url))
}

pub(crate) fn remember_no_referer(base_origin: &str, target: Option<&url::Url>) {
    if base_origin.is_empty() {
        return;
    }
    let Some(target_url) = target else {
        return;
    };
    if !is_cross_origin(base_origin, target_url) {
        return;
    }
    let Some(host) = target_url.host_str() else {
        return;
    };
    let now = Instant::now();
    let mut hosts = lock_hosts();
    let key = cache_key(base_origin, host);
    hosts.retain(|_, expires| now < *expires);
    if !hosts.contains_key(&key) && hosts.len() >= MAX_NO_REFERER_ENTRIES {
        if let Some(oldest) = hosts
            .iter()
            .min_by_key(|(_, expires)| *expires)
            .map(|(k, _)| k.clone())
        {
            hosts.remove(&oldest);
        }
    }
    hosts.insert(key, now + NO_REFERER_TTL);
    NO_REFERER_HOSTS_LEN.store(hosts.len(), Ordering::Release);
}

pub(crate) fn forget_no_referer(base_origin: &str, target: Option<&url::Url>) {
    if base_origin.is_empty() || NO_REFERER_HOSTS_LEN.load(Ordering::Acquire) == 0 {
        return;
    }
    let Some(host) = target.and_then(|target_url| target_url.host_str()) else {
        return;
    };
    let mut hosts = lock_hosts();
    if hosts.remove(&cache_key(base_origin, host)).is_some() {
        NO_REFERER_HOSTS_LEN.store(hosts.len(), Ordering::Release);
    }
}

pub(crate) fn clear() {
    {
        let mut hosts = lock_hosts();
        hosts.clear();
        NO_REFERER_HOSTS_LEN.store(0, Ordering::Release);
    }
    {
        let mut urls = lock_stream_urls();
        urls.clear();
        STREAM_HEADERS_BY_URL_LEN.store(0, Ordering::Release);
    }
    {
        let mut hosts = lock_stream_hosts();
        hosts.clear();
        STREAM_HEADERS_BY_HOST_LEN.store(0, Ordering::Release);
    }
    lock_inline_playlists().clear();
    lock_inline_keys().clear();
    {
        let mut keys = lock_stream_inline_keys();
        keys.clear();
        STREAM_INLINE_KEYS_LEN.store(0, Ordering::Release);
    }
    {
        let mut plans = lock_decrypt_plans();
        plans.clear();
        STREAM_DECRYPT_LEN.store(0, Ordering::Release);
    }
    lock_decrypt_by_url().clear();
    lock_decrypt_seg_index().clear();
}

#[allow(dead_code)]
pub(crate) async fn get_with_fallback(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    get_with_fallback_for(url, resource, attempt, timeout, deadline, public_dns, false, false).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn get_with_fallback_for(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
    is_image: bool,
    identity_encoding: bool,
) -> Result<reqwest::Response, String> {
    get_with_fallback_for_range(
        url,
        resource,
        attempt,
        timeout,
        deadline,
        public_dns,
        is_image,
        identity_encoding,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn get_with_fallback_for_range(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
    is_image: bool,
    identity_encoding: bool,
    range: Option<&str>,
    if_range: Option<&str>,
) -> Result<reqwest::Response, String> {
    get_with_fallback_inner(
        url,
        resource,
        attempt,
        timeout,
        deadline,
        public_dns,
        is_image,
        identity_encoding,
        range,
        if_range,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn get_image_with_fallback_for_source(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
    base_origin: &str,
    image_policy: Option<crate::source::manifest::ImageHeadersPolicy>,
) -> Result<reqwest::Response, String> {
    get_with_fallback_inner(
        url,
        resource,
        attempt,
        timeout,
        deadline,
        public_dns,
        true,
        true,
        None,
        None,
        Some(base_origin),
        Some(image_policy),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn get_with_fallback_inner(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
    is_image: bool,
    identity_encoding: bool,
    range: Option<&str>,
    if_range: Option<&str>,
    base_origin_override: Option<&str>,
    image_policy_override: Option<Option<crate::source::manifest::ImageHeadersPolicy>>,
) -> Result<reqwest::Response, String> {
    let base_origin = match base_origin_override {
        Some(origin) => origin.to_string(),
        None => crate::net::base(),
    };
    let initial_target = url::Url::parse(url).ok();
    let mut resolved = if is_image {
        match image_policy_override {
            Some(policy) => resolve_image_headers_with_policy(&base_origin, url, initial_target.as_ref(), policy),
            None => resolve_image_headers(&base_origin, url, initial_target.as_ref()),
        }
    } else {
        resolve_media_headers(&base_origin, url, initial_target.as_ref())
    };
    resolved.identity_encoding = identity_encoding;
    let mut resp = crate::media_fetch::get_with_dns_headers(
        url,
        timeout,
        None,
        &resolved,
        public_dns,
        range,
        if_range,
    )
    .await?;
    if !resolved.custom_referer
        && can_retry_without_referer(
            &base_origin,
            Some(resp.url()),
            resolved.referer.is_some(),
            resp.status().as_u16(),
        )
    {
        if crate::playback_log::enabled() {
            let res_id = if resource.is_empty() {
                crate::playback_log::resource_id(url)
            } else {
                resource.to_string()
            };
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": res_id, "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(if is_image { 6 } else { 11 }));
            let without_ref = resolved.without_referer();
            let retry_resp = crate::media_fetch::get_with_dns_headers(
                url,
                retry_timeout,
                None,
                &without_ref,
                public_dns,
                range,
                if_range,
            )
            .await?;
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
    if !is_image {
        propagate_redirect_headers(url, initial_target.as_ref(), resp.url());
    }
    Ok(resp)
}

#[cfg(test)]
mod stream_decrypt_bypass_tests {
    use super::*;

    #[test]
    fn should_bypass_stream_for_decrypt_allows_range_safe_and_bypasses_non_random_access() {
        let cenc_url = "https://stream-bypass-test.example/cenc.mp4";
        let mut cenc_info = json!({
            "video_url": cenc_url,
            "decrypt": {
                "kind": "mp4-cenc",
                "key": "00112233445566778899aabbccddeeff",
                "encoding": "hex"
            }
        });
        register_play_info_media(&mut cenc_info);
        assert!(!should_bypass_stream_for_decrypt(cenc_url, false));
        assert!(!should_bypass_stream_for_decrypt(cenc_url, true));

        let xor_cenc_url = "https://stream-bypass-test.example/xor-cenc.mp4";
        let mut xor_cenc_info = json!({
            "video_url": xor_cenc_url,
            "decrypt": [
                {
                    "kind": "bytes",
                    "target": "segment",
                    "steps": [{ "op": "xor", "key": "aabbccdd", "encoding": "hex" }]
                },
                {
                    "kind": "mp4-cenc",
                    "key": "00112233445566778899aabbccddeeff",
                    "encoding": "hex"
                }
            ]
        });
        register_play_info_media(&mut xor_cenc_info);
        assert!(!should_bypass_stream_for_decrypt(xor_cenc_url, false));
        assert!(!should_bypass_stream_for_decrypt(xor_cenc_url, true));

        let strip_url = "https://stream-bypass-test.example/strip.mp4";
        let mut strip_info = json!({
            "video_url": strip_url,
            "decrypt": {
                "kind": "bytes",
                "target": "segment",
                "steps": [{ "op": "strip-prefix", "bytes": 16 }]
            }
        });
        register_play_info_media(&mut strip_info);
        assert!(should_bypass_stream_for_decrypt(strip_url, false));
        assert!(should_bypass_stream_for_decrypt(strip_url, true));

        let child_url = "https://stream-bypass-test.example/child.m3u8";
        propagate_stream_decrypt_child(cenc_url, child_url, DecryptUrlRole::ChildPlaylist);
        assert!(should_bypass_stream_for_decrypt(child_url, false));
    }
}
