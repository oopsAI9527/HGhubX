//! LAN Interconnect v2 data contracts, catalog diff classification, local-only package import,
//! payload sanitization, line origin validation, and handoff validation.

use super::super::manifest::{
    decode_package_input, is_safe_id, semver_gt, validate_package, MAX_PACKAGE_JSON_BYTES,
};
use super::super::runtime::invoke_source;
use super::super::store::{
    code_sha256_hex, CatalogSourceRecord, InstalledSourceSummary, SourceStore,
};
use super::super::verify::verify_package;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub(crate) const MAX_SYNC_ITEMS: usize = 5000;
pub(crate) const MAX_BLOCKED_TAGS: usize = 200;
pub(crate) const MAX_PINNED_TAGS: usize = 24;
pub(crate) const MAX_TAG_CHARS: usize = 64;
const MAX_LIBRARY_SOURCES: usize = 64;
const MAX_ORG_SOURCES: usize = 128;

/* ───────────────────── Shared legacy + v2 sync records ───────────────────── */

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TvSyncHistoryItem {
    pub id: i64,
    pub ep: i64,
    pub t: f64,
    pub dur: f64,
    pub at: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TvSyncContentPrefs {
    pub blocked_tags: Vec<String>,
    pub pinned_tags: Vec<String>,
    pub paused: bool,
    pub hide_untagged: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TvSyncData {
    pub favs: Vec<i64>,
    pub post_favs: Vec<i64>,
    pub history: Vec<TvSyncHistoryItem>,
    pub content_preferences: Option<TvSyncContentPrefs>,
    pub prefer_hevc: Option<bool>,
    pub auto_line: Option<bool>,
    pub line_base: Option<String>,
}

/* ───────────────────── Locked v2 IPC & Event Structs ───────────────────── */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSessionInfo {
    pub device_id: String,
    pub device_name: String,
    pub device_kind: String,
    pub edition: String,
    pub discoverable: bool,
    pub allow_background: bool,
    pub ip: String,
    pub ips: Vec<String>,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_network_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanDiscoveredPeer {
    pub device_id: String,
    pub name: String,
    pub kind: String,
    pub edition: String,
    pub app_version: String,
    pub ip: String,
    pub port: u16,
    pub protocol_version: u8,
    pub paired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_id: Option<String>,
    pub last_seen_at: u64,
    pub online: bool,
    pub caps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanConnectResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer: Option<LanDiscoveredPeer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sas: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanIncomingRequest {
    pub req_id: String,
    pub from_device_id: String,
    pub from_name: String,
    pub from_kind: String,
    pub from_edition: String,
    pub ip: String,
    pub sas: String,
    pub want_remember: bool,
    pub expires_in_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanOutgoingSas {
    pub req_id: String,
    pub peer_name: String,
    pub sas: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSessionConnectedEvent {
    pub session_id: String,
    pub peer: LanDiscoveredPeer,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sas: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSessionClosedEvent {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanCatalogItem {
    pub id: String,
    pub name: String,
    pub version: String,
    pub code_sha256: String,
    pub active: bool,
    pub is_demo: bool,
    pub status_with_peer: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerCatalog {
    pub peer_device_id: String,
    pub peer_name: String,
    pub peer_kind: String,
    pub peer_edition: String,
    pub local_sources: Vec<LanCatalogItem>,
    pub peer_sources: Vec<LanCatalogItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSourceTransferFailure {
    pub id: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSourceTransferReport {
    pub ok: bool,
    pub imported: Vec<InstalledSourceSummary>,
    pub skipped: Vec<String>,
    pub failed: Vec<LanSourceTransferFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSourcesReceivedEvent {
    pub from_device_id: String,
    pub from_name: String,
    pub imported: Vec<InstalledSourceSummary>,
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanCookiePushReport {
    pub source_id: String,
    pub cookie_count: usize,
    pub origin_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCookiesUpdatedEvent {
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    pub from_lan: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_name: Option<String>,
    pub cookie_count: usize,
    pub origin_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LanSourceLibraryBucket {
    pub favorites_known: bool,
    pub favs: Vec<i64>,
    pub post_favs: Vec<i64>,
    pub history: Vec<TvSyncHistoryItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LanContentPrefsPayload {
    pub blocked_tags: Vec<String>,
    pub pinned_tags: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LanSourceOrgEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LanPlaybackPrefsPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefer_hevc: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_line: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_by_source: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LanSyncPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub libraries: Option<HashMap<String, LanSourceLibraryBucket>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_prefs: Option<LanContentPrefsPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_org: Option<HashMap<String, LanSourceOrgEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playback_prefs: Option<LanPlaybackPrefsPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncStateResult {
    pub ok: bool,
    pub remote_payload: LanSyncPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncReceivedEvent {
    pub from_device_id: String,
    pub from_name: String,
    pub payload: LanSyncPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanHandoffPayload {
    pub source_id: String,
    pub kind: String,
    pub id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ep: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_secs: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanHandoffResult {
    pub ok: bool,
    pub source_installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanHandoffEvent {
    pub from_device_id: String,
    pub from_name: String,
    pub from_kind: String,
    pub payload: LanHandoffPayload,
    pub source_installed: bool,
}

/// Wire catalog descriptor exchanged over encrypted `/v2/catalog`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireCatalogEntry {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) code_sha256: String,
    pub(crate) active: bool,
    pub(crate) is_demo: bool,
}

impl From<&CatalogSourceRecord> for WireCatalogEntry {
    fn from(r: &CatalogSourceRecord) -> Self {
        Self {
            id: r.id.clone(),
            name: r.name.clone(),
            version: r.version.clone(),
            code_sha256: r.code_sha256.clone(),
            active: r.active,
            is_demo: r.is_demo,
        }
    }
}

/* ───────────────────── Catalog Diff Classification ───────────────────── */

/// Classifies `subject` relative to `other` (`new` / `upgrade` / `same` / `older` / `conflict`).
pub(crate) fn classify_catalog_status(
    subject_version: &str,
    subject_sha256: &str,
    other: Option<(&str, &str)>,
) -> &'static str {
    let Some((other_ver, other_sha)) = other else {
        return "new";
    };
    if semver_gt(subject_version, other_ver) {
        "upgrade"
    } else if semver_gt(other_ver, subject_version) {
        "older"
    } else if subject_sha256.eq_ignore_ascii_case(other_sha) {
        "same"
    } else {
        "conflict"
    }
}

pub(crate) fn build_peer_catalog(
    peer_device_id: String,
    peer_name: String,
    peer_kind: String,
    peer_edition: String,
    local: &[CatalogSourceRecord],
    remote: &[WireCatalogEntry],
) -> LanPeerCatalog {
    let remote_map: HashMap<&str, (&str, &str)> = remote
        .iter()
        .map(|r| (r.id.as_str(), (r.version.as_str(), r.code_sha256.as_str())))
        .collect();
    let local_map: HashMap<&str, (&str, &str)> = local
        .iter()
        .map(|l| (l.id.as_str(), (l.version.as_str(), l.code_sha256.as_str())))
        .collect();

    let local_sources = local
        .iter()
        .map(|l| LanCatalogItem {
            id: l.id.clone(),
            name: l.name.clone(),
            version: l.version.clone(),
            code_sha256: l.code_sha256.clone(),
            active: l.active,
            is_demo: l.is_demo,
            status_with_peer: classify_catalog_status(
                &l.version,
                &l.code_sha256,
                remote_map.get(l.id.as_str()).copied(),
            )
            .to_string(),
        })
        .collect();

    let peer_sources = remote
        .iter()
        .map(|r| LanCatalogItem {
            id: r.id.clone(),
            name: r.name.clone(),
            version: r.version.clone(),
            code_sha256: r.code_sha256.clone(),
            active: r.active,
            is_demo: r.is_demo,
            status_with_peer: classify_catalog_status(
                &r.version,
                &r.code_sha256,
                local_map.get(r.id.as_str()).copied(),
            )
            .to_string(),
        })
        .collect();

    LanPeerCatalog {
        peer_device_id,
        peer_name,
        peer_kind,
        peer_edition,
        local_sources,
        peer_sources,
    }
}

/* ───────────────────── Sanitization & Validation ───────────────────── */

pub(crate) fn sanitize_ids(items: Vec<i64>) -> Vec<i64> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len().min(MAX_SYNC_ITEMS));
    for id in items {
        if id > 0 && seen.insert(id) {
            out.push(id);
            if out.len() >= MAX_SYNC_ITEMS {
                break;
            }
        }
    }
    out
}

pub(crate) fn sanitize_tags(items: Vec<String>, max_count: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len().min(max_count));
    for raw in items {
        let trimmed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if trimmed.is_empty() || trimmed.chars().count() > MAX_TAG_CHARS {
            continue;
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            out.push(trimmed);
            if out.len() >= max_count {
                break;
            }
        }
    }
    out
}

pub(crate) fn sanitize_history(items: Vec<TvSyncHistoryItem>) -> Vec<TvSyncHistoryItem> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len().min(MAX_SYNC_ITEMS));
    for row in items {
        if row.id > 0
            && row.ep >= 1
            && row.t.is_finite()
            && row.t >= 0.0
            && row.dur.is_finite()
            && row.dur >= 0.0
            && row.at.is_finite()
            && row.at >= 0.0
            && seen.insert(row.id)
        {
            out.push(row);
            if out.len() >= MAX_SYNC_ITEMS {
                break;
            }
        }
    }
    out
}

pub(crate) fn sanitize_legacy_sync_data(data: TvSyncData, store: &SourceStore) -> TvSyncData {
    let favs = sanitize_ids(data.favs);
    let post_favs = sanitize_ids(data.post_favs);
    let history = sanitize_history(data.history);
    let content_preferences = data.content_preferences.map(|p| TvSyncContentPrefs {
        blocked_tags: sanitize_tags(p.blocked_tags, MAX_BLOCKED_TAGS),
        pinned_tags: sanitize_tags(p.pinned_tags, MAX_PINNED_TAGS),
        paused: p.paused,
        hide_untagged: p.hide_untagged,
    });
    let active_id = store.snapshot().active_source_id;
    let line_base = data
        .line_base
        .as_deref()
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && match active_id.as_deref() {
                    Some(sid) => is_valid_line_for_source(store, sid, s),
                    None => crate::network_policy::parse_target(s).is_ok(),
                }
        })
        .map(str::to_string);
    TvSyncData {
        favs,
        post_favs,
        history,
        content_preferences,
        prefer_hevc: data.prefer_hevc,
        auto_line: data.auto_line,
        line_base,
    }
}

fn clean_short_text(raw: &str, max_chars: usize) -> Option<String> {
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect();
    (!clean.is_empty()).then_some(clean)
}

/// Resolves authorized HTTPS cookie origin patterns/origins for a locally installed source
/// (`manifest.network.origins` including valid wildcard patterns, plus active custom line /
/// trusted mirrors when matching the manifest allowlist).
pub(crate) fn resolve_authorized_cookie_origins_for_lan(
    store: &SourceStore,
    source_id: &str,
    pkg: &super::super::manifest::SourcePackage,
    apply_global_side_effects: bool,
) -> Vec<String> {
    fn push_fixed_if_valid(raw: &str, seen: &mut HashSet<String>, out: &mut Vec<String>) {
        if super::super::manifest::is_wildcard_origin(raw) {
            return;
        }
        if let Ok(parsed) = crate::network_policy::parse_target(raw) {
            if parsed.scheme() == "https" {
                let origin = parsed.origin().ascii_serialization();
                let key = origin.to_ascii_lowercase();
                if seen.insert(key) {
                    out.push(origin);
                }
            }
        }
    }

    let mut out = Vec::new();
    let mut seen = HashSet::new();

    if apply_global_side_effects && store.snapshot().active_source_id.as_deref() == Some(source_id) {
        let current = crate::net::base();
        if !current.is_empty() {
            if let Ok(parsed) = crate::network_policy::parse_target(&current) {
                if parsed.scheme() == "https"
                    && pkg
                        .manifest
                        .network
                        .origins
                        .iter()
                        .any(|entry| super::super::manifest::origin_entry_matches(&parsed, entry))
                {
                    push_fixed_if_valid(parsed.as_str(), &mut seen, &mut out);
                }
            }
        }
        for mirror in crate::lines::trusted_mirrors_snapshot() {
            if let Ok(parsed) = crate::network_policy::parse_target(&mirror) {
                if parsed.scheme() == "https"
                    && pkg
                        .manifest
                        .network
                        .origins
                        .iter()
                        .any(|entry| super::super::manifest::origin_entry_matches(&parsed, entry))
                {
                    push_fixed_if_valid(parsed.as_str(), &mut seen, &mut out);
                }
            }
        }
    }

    for raw in &pkg.manifest.network.origins {
        if super::super::manifest::is_wildcard_origin(raw) {
            let norm = raw.trim().trim_end_matches('/').to_ascii_lowercase();
            if seen.insert(norm.clone()) {
                out.push(norm);
            }
        } else {
            push_fixed_if_valid(raw, &mut seen, &mut out);
        }
    }
    out
}

/// Validates a line URL against `network_policy::parse_target` AND the target source's
/// `manifest.network.origins` whitelist (never allowing arbitrary unapproved hosts).
pub(crate) fn is_valid_line_for_source(store: &SourceStore, source_id: &str, raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return false;
    }
    if crate::network_policy::parse_target(trimmed).is_err() {
        return false;
    }
    let Some(norm_url) = crate::net::normalize_base(trimmed) else {
        return false;
    };
    let Some(pkg) = store.get_package(source_id) else {
        return false;
    };
    pkg.manifest.network.origins.iter().any(|origin| {
        if crate::source::manifest::is_wildcard_origin(origin) {
            return false;
        }
        crate::net::normalize_base(origin)
            .map(|o| o.eq_ignore_ascii_case(&norm_url))
            .unwrap_or_else(|| origin.trim_end_matches('/').eq_ignore_ascii_case(&norm_url))
    })
}

pub(crate) fn sanitize_lan_sync_payload(
    payload: LanSyncPayload,
    store: &SourceStore,
) -> LanSyncPayload {
    let libraries = payload.libraries.map(|map| {
        let mut out = HashMap::new();
        for (source_id, bucket) in map.into_iter().take(MAX_LIBRARY_SOURCES) {
            let sid = source_id.trim().to_string();
            if !is_safe_id(&sid) {
                continue;
            }
            let (favs, post_favs) = if bucket.favorites_known {
                (sanitize_ids(bucket.favs), sanitize_ids(bucket.post_favs))
            } else {
                // Invariant 1: unknown favorites MUST NOT carry fabricated empty/partial lists.
                (Vec::new(), Vec::new())
            };
            out.insert(
                sid,
                LanSourceLibraryBucket {
                    favorites_known: bucket.favorites_known,
                    favs,
                    post_favs,
                    history: sanitize_history(bucket.history),
                },
            );
        }
        out
    });

    let content_prefs = payload.content_prefs.map(|p| LanContentPrefsPayload {
        blocked_tags: sanitize_tags(p.blocked_tags, MAX_BLOCKED_TAGS),
        pinned_tags: sanitize_tags(p.pinned_tags, MAX_PINNED_TAGS),
    });

    let source_org = payload.source_org.map(|map| {
        let mut out = HashMap::new();
        for (source_id, entry) in map.into_iter().take(MAX_ORG_SOURCES) {
            let sid = source_id.trim().to_string();
            if !is_safe_id(&sid) {
                continue;
            }
            let mut seen = HashSet::new();
            let groups: Vec<_> = entry
                .group
                .into_iter()
                .chain(entry.groups)
                .filter_map(|name| clean_short_text(&name, 32))
                .filter(|name| seen.insert(name.to_lowercase()))
                .take(MAX_SYNC_ITEMS)
                .collect();
            out.insert(
                sid,
                LanSourceOrgEntry {
                    alias: entry.alias.as_deref().and_then(|s| clean_short_text(s, 40)),
                    group: groups.first().cloned(),
                    groups: if groups.len() > 1 { groups } else { Vec::new() },
                    note: entry.note.as_deref().and_then(|s| clean_short_text(s, 240)),
                    pinned: entry.pinned,
                },
            );
        }
        out
    });

    let playback_prefs = payload.playback_prefs.map(|p| {
        let line_by_source = p.line_by_source.map(|lines| {
            let mut valid = HashMap::new();
            for (sid, url) in lines.into_iter().take(MAX_LIBRARY_SOURCES) {
                let sid_clean = sid.trim().to_string();
                let url_clean = url.trim().to_string();
                if is_safe_id(&sid_clean) && is_valid_line_for_source(store, &sid_clean, &url_clean) {
                    valid.insert(sid_clean, url_clean);
                }
            }
            valid
        });
        LanPlaybackPrefsPayload {
            prefer_hevc: p.prefer_hevc,
            auto_line: p.auto_line,
            line_by_source,
        }
    });

    LanSyncPayload {
        libraries,
        content_prefs,
        source_org,
        playback_prefs,
    }
}

pub(crate) fn validate_handoff_payload(payload: &LanHandoffPayload) -> Result<LanHandoffPayload, String> {
    let source_id = payload.source_id.trim().to_string();
    if source_id.is_empty() || !is_safe_id(&source_id) {
        return Err(crate::i18n_err::key("error.lanHandoffInvalidPayload"));
    }
    let kind = payload.kind.trim().to_ascii_lowercase();
    if kind != "video" && kind != "post" {
        return Err(crate::i18n_err::key("error.lanHandoffInvalidPayload"));
    }
    if payload.id <= 0 {
        return Err(crate::i18n_err::key("error.lanHandoffInvalidPayload"));
    }
    if let Some(ep) = payload.ep {
        if ep < 1 {
            return Err(crate::i18n_err::key("error.lanHandoffInvalidPayload"));
        }
    }
    if let Some(pos) = payload.position_secs {
        if !pos.is_finite() || pos < 0.0 {
            return Err(crate::i18n_err::key("error.lanHandoffInvalidPayload"));
        }
    }
    let title = payload
        .title
        .as_deref()
        .and_then(|s| clean_short_text(s, 200));

    Ok(LanHandoffPayload {
        source_id,
        kind,
        id: payload.id,
        title,
        ep: payload.ep,
        position_secs: payload.position_secs,
    })
}

/* ───────────────────── Direct Local-Only Source Package Importer ───────────────────── */

pub(crate) enum LocalImportOutcome {
    Imported(Box<InstalledSourceSummary>),
    Skipped(String),
}

/// Imports a source package received directly from a LAN peer.
///
/// Security boundary:
/// - NEVER calls `resolve_raw_input` (remote `http(s)://` URLs are rejected unconditionally).
/// - Validates schema, verifies Ed25519 signature integrity, and runs QuickJS `init()` before install.
/// - Never touches per-source KV `state.json`.
pub(crate) async fn import_source_package_local(
    store: Arc<SourceStore>,
    raw: &str,
    overwrite_conflicts: bool,
    activate_if_none: bool,
    apply_runtime_side_effects: bool,
) -> Result<LocalImportOutcome, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.lanEmptyContent"));
    }
    if trimmed.len() > MAX_PACKAGE_JSON_BYTES {
        return Err(crate::i18n_err::key("error.lanBodyTooLarge"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("hghubx://") {
        return Err(crate::i18n_err::key("error.lanRemoteUrlRejected"));
    }

    let pkg = Arc::new(decode_package_input(trimmed)?);
    validate_package(&pkg)?;

    let incoming_sha = code_sha256_hex(&pkg.code);
    if let Some(existing) = store.get_package(&pkg.manifest.id) {
        let existing_sha = code_sha256_hex(&existing.code);
        let status = classify_catalog_status(
            &pkg.manifest.version,
            &incoming_sha,
            Some((&existing.manifest.version, &existing_sha)),
        );
        match status {
            "same" => return Ok(LocalImportOutcome::Skipped(pkg.manifest.id.clone())),
            "older" | "conflict" if !overwrite_conflicts => {
                return Ok(LocalImportOutcome::Skipped(pkg.manifest.id.clone()));
            }
            _ => {}
        }
    }

    let sig_info = verify_package(&pkg, store.allow_untrusted())?;
    invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
    let prev_active = store.snapshot().active_source_id;
    let summary = store.install(pkg, sig_info, activate_if_none)?;
    if apply_runtime_side_effects {
        crate::source::browser_fetch::clear_for_source(None, &summary.id);
    }
    if apply_runtime_side_effects && (prev_active.is_none() && summary.active || prev_active.as_deref() == Some(summary.id.as_str())) {
        crate::source::runtime::cancel_active_source_calls();
        crate::media::clear_caches();
        let origin = store
            .active_package()
            .and_then(|p| {
                p.manifest
                    .network
                    .origins
                    .iter()
                    .find(|o| !crate::source::manifest::is_wildcard_origin(o))
                    .cloned()
            })
            .unwrap_or_default();
        crate::net::sync_base_for_source(&origin, false);
    }
    Ok(LocalImportOutcome::Imported(Box::new(summary)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_diff_classification_covers_all_five_states() {
        assert_eq!(classify_catalog_status("1.0.0", "aaa", None), "new");
        assert_eq!(
            classify_catalog_status("1.2.0", "bbb", Some(("1.1.0", "aaa"))),
            "upgrade"
        );
        assert_eq!(
            classify_catalog_status("1.0.0", "aaa", Some(("1.0.0", "AAA"))),
            "same"
        );
        assert_eq!(
            classify_catalog_status("1.0.0", "aaa", Some(("2.0.0", "bbb"))),
            "older"
        );
        assert_eq!(
            classify_catalog_status("1.0.0", "bbb", Some(("1.0.0", "aaa"))),
            "conflict"
        );

        let local = vec![
            CatalogSourceRecord {
                id: "s.new".into(),
                name: "New".into(),
                version: "1.0.0".into(),
                code_sha256: "h1".into(),
                active: true,
                is_demo: false,
            },
            CatalogSourceRecord {
                id: "s.conflict".into(),
                name: "Conflict".into(),
                version: "1.0.0".into(),
                code_sha256: "h_local".into(),
                active: false,
                is_demo: false,
            },
        ];
        let remote = vec![
            WireCatalogEntry {
                id: "s.conflict".into(),
                name: "Conflict".into(),
                version: "1.0.0".into(),
                code_sha256: "h_remote".into(),
                active: false,
                is_demo: false,
            },
            WireCatalogEntry {
                id: "s.only_remote".into(),
                name: "Remote".into(),
                version: "2.0.0".into(),
                code_sha256: "h2".into(),
                active: true,
                is_demo: false,
            },
        ];
        let cat = build_peer_catalog(
            "dev-b".into(),
            "Mac".into(),
            "desktop".into(),
            "standard".into(),
            &local,
            &remote,
        );
        assert_eq!(cat.local_sources[0].status_with_peer, "new");
        assert_eq!(cat.local_sources[1].status_with_peer, "conflict");
        assert_eq!(cat.peer_sources[0].status_with_peer, "conflict");
        assert_eq!(cat.peer_sources[1].status_with_peer, "new");
    }

    #[test]
    fn handoff_payload_validation_rejects_invalid_inputs() {
        let valid = LanHandoffPayload {
            source_id: "com.example.src".into(),
            kind: "video".into(),
            id: 42,
            title: Some("第 1 集\n测试".into()),
            ep: Some(2),
            position_secs: Some(123.5),
        };
        let cleaned = validate_handoff_payload(&valid).unwrap();
        assert_eq!(cleaned.title.as_deref(), Some("第 1 集测试"));

        // Invalid id
        let mut bad = valid.clone();
        bad.id = 0;
        assert!(validate_handoff_payload(&bad).is_err());

        // Invalid kind
        let mut bad = valid.clone();
        bad.kind = "audio".into();
        assert!(validate_handoff_payload(&bad).is_err());

        // Empty sourceId
        let mut bad = valid.clone();
        bad.source_id = "  ".into();
        assert!(validate_handoff_payload(&bad).is_err());

        // Negative or NaN positionSecs
        let mut bad = valid.clone();
        bad.position_secs = Some(-1.0);
        assert!(validate_handoff_payload(&bad).is_err());
        bad.position_secs = Some(f64::NAN);
        assert!(validate_handoff_payload(&bad).is_err());
    }
}
