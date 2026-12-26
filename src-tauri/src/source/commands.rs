//! Tauri commands and active-source dispatch helpers.

use super::manifest::{
    decode_package_input, decode_share_bundle_entry,
    encode_share_bundle_chunks_from_raw_with_progress, encode_share_code_from_raw_json,
    semver_gt, validate_package, DecodedShareBundle, ShareBundleIndex, SourceCapabilities,
    SourcePackage, MAX_IMPORT_PAYLOAD_BYTES, MAX_SHARE_BUNDLE_SOURCES, SHARE_BUNDLE_PREFIX,
    SHARE_CODE_PREFIX,
};
use super::runtime::{
    host_http_request, invoke_source, invoke_source_for_check, invoke_source_init_ephemeral,
};
use super::share_link::emit_transfer_progress;
use super::store::{CatalogSourceRecord, InstalledSourceSummary, SourceStateSnapshot};
use super::subscription::{
    build_maccms_package, parse_subscription, probe_maccms_channels, probe_maccms_site,
    SubscriptionPreview, SubscriptionProbeResult, SubscriptionSiteInput, MAX_SUBSCRIPTION_ITEMS,
};
use super::verify::{verify_package, SignatureInfo};
use super::store_arc;
use once_cell::sync::Lazy;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

static PENDING_DEEP_LINK: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

const PREVIEW_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_STAGED_PREVIEWS: usize = 4;
const MAX_STAGED_TOTAL_BYTES: usize = 24 * 1024 * 1024;

struct StagedPreviewEntry {
    created_at: Instant,
    approx_bytes: usize,
    packages: Vec<Arc<SourcePackage>>,
}

static STAGED_PREVIEWS: Lazy<Mutex<HashMap<String, StagedPreviewEntry>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static NEXT_PREVIEW_SEQ: AtomicU64 = AtomicU64::new(1);

fn generate_preview_id() -> String {
    let seq = NEXT_PREVIEW_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut buf = [0u8; 12];
    let rng = SystemRandom::new();
    let _ = rng.fill(&mut buf);
    let mut out = String::with_capacity(32);
    use std::fmt::Write as _;
    let _ = write!(&mut out, "p{seq:x}_");
    for b in buf {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn approx_package_bytes(pkg: &SourcePackage) -> usize {
    pkg.code
        .len()
        .saturating_add(pkg.manifest.id.len())
        .saturating_add(pkg.manifest.name.len())
        .saturating_add(pkg.manifest.description.len())
        .saturating_add(pkg.manifest.author.len())
        .saturating_add(
            pkg.manifest
                .network
                .origins
                .iter()
                .map(String::len)
                .sum::<usize>(),
        )
        .saturating_add(512)
}

fn stage_preview_packages(packages: Vec<Arc<SourcePackage>>) -> String {
    let approx_bytes: usize = packages
        .iter()
        .map(|p| approx_package_bytes(p))
        .fold(0usize, usize::saturating_add);
    let id = generate_preview_id();
    let now = Instant::now();
    let mut guard = STAGED_PREVIEWS.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, entry| now.saturating_duration_since(entry.created_at) < PREVIEW_TTL);
    loop {
        let total: usize = guard
            .values()
            .map(|e| e.approx_bytes)
            .fold(0usize, usize::saturating_add);
        let over_count = guard.len() >= MAX_STAGED_PREVIEWS;
        let over_mem =
            !guard.is_empty() && total.saturating_add(approx_bytes) > MAX_STAGED_TOTAL_BYTES;
        if !over_count && !over_mem {
            break;
        }
        let Some(oldest_key) = guard
            .iter()
            .min_by_key(|(_, e)| e.created_at)
            .map(|(k, _)| k.clone())
        else {
            break;
        };
        guard.remove(&oldest_key);
    }
    guard.insert(
        id.clone(),
        StagedPreviewEntry {
            created_at: now,
            approx_bytes,
            packages,
        },
    );
    id
}

fn get_staged_preview_packages(preview_id: &str) -> Option<Vec<Arc<SourcePackage>>> {
    let now = Instant::now();
    let mut guard = STAGED_PREVIEWS.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|_, entry| now.saturating_duration_since(entry.created_at) < PREVIEW_TTL);
    guard.get(preview_id).map(|e| e.packages.clone())
}

fn remove_staged_preview(preview_id: &str) {
    let mut guard = STAGED_PREVIEWS.lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(preview_id);
}

fn extract_source_host(input: &str) -> Option<String> {
    let urls = expand_import_urls(input.trim())?;
    let first = urls.first()?;
    let parsed = url::Url::parse(first).ok()?;
    parsed.host_str().map(str::to_ascii_lowercase)
}

#[cfg(not(target_os = "android"))]
pub(crate) fn set_pending_deep_link(url: String) {
    if let Ok(mut guard) = PENDING_DEEP_LINK.lock() {
        *guard = Some(url);
    }
}

#[tauri::command]
pub fn source_take_deep_link() -> Option<String> {
    PENDING_DEEP_LINK
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceUpdateOutcome {
    pub updated: bool,
    pub from_version: String,
    pub to_version: String,
    pub summary: InstalledSourceSummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTestOutcome {
    pub ok: bool,
    pub ms: u64,
    pub method: String,
    pub item_count: usize,
    pub sample_title: Option<String>,
    pub error: Option<String>,
}

fn parse_deep_link_target(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    if !parsed.scheme().eq_ignore_ascii_case("hghubx") {
        return None;
    }
    let host = parsed.host_str().unwrap_or("");
    let path = parsed.path().trim_matches('/');
    if !host.eq_ignore_ascii_case("import") && !path.eq_ignore_ascii_case("import") {
        return None;
    }
    for (k, v) in parsed.query_pairs() {
        if matches!(k.as_ref(), "url" | "src" | "code") && !v.trim().is_empty() {
            return Some(v.trim().to_string());
        }
    }
    None
}

fn expand_import_urls(trimmed: &str) -> Option<Vec<String>> {
    if let Some(inner) = parse_deep_link_target(trimmed) {
        return expand_import_urls(&inner);
    }
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(vec![trimmed.to_string()]);
    }
    // Bare host/path shorthand (e.g. `example.com/source.json`)
    if !trimmed.starts_with('{')
        && !trimmed.starts_with(SHARE_CODE_PREFIX)
        && !trimmed.starts_with(SHARE_BUNDLE_PREFIX)
        && !trimmed.chars().any(char::is_whitespace)
    {
        if let Some((host, path)) = trimmed.split_once('/') {
            if host.contains('.') && !host.contains(':') && !path.is_empty() {
                return Some(vec![format!("https://{trimmed}")]);
            }
        }
    }
    None
}

async fn resolve_raw_input_with_progress(
    input: &str,
    app: Option<&tauri::AppHandle>,
) -> Result<String, String> {
    let trimmed = input.trim();
    if let Some(inner) = parse_deep_link_target(trimmed) {
        if !inner.starts_with("http://")
            && !inner.starts_with("https://")
            && expand_import_urls(&inner).is_none()
        {
            return Ok(inner);
        }
    }
    if let Some(urls) = expand_import_urls(trimmed) {
        if let Some(handle) = app {
            emit_transfer_progress(handle, "import", "fetching", 0, 1, None);
        }
        let mut last_err = crate::i18n_err::key("error.sourceFetchRemoteFailed");
        for url in urls {
            match host_http_request(
                "GET",
                &url,
                &HashMap::new(),
                None,
                None,
                MAX_IMPORT_PAYLOAD_BYTES,
                30,
            )
            .await
            {
                Ok(resp) => {
                    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
                    if (200..300).contains(&status) {
                        let text = resp
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let ct = resp
                            .get("headers")
                            .and_then(|h| h.get("content-type"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        let head = text.trim_start().as_bytes();
                        let looks_html = ct.starts_with("text/html")
                            || head.get(..14).is_some_and(|b| b.eq_ignore_ascii_case(b"<!doctype html"))
                            || head.get(..5).is_some_and(|b| b.eq_ignore_ascii_case(b"<html"));
                        if looks_html {
                            return Err("SOURCE_IMPORT_HTML_PAGE".into());
                        }
                        return Ok(text.to_string());
                    }
                    last_err = format!("SOURCE_IMPORT_HTTP:{status}");
                }
                Err(e) => last_err = e,
            }
        }
        return Err(last_err);
    }
    Ok(trimmed.to_string())
}

async fn resolve_raw_input(input: &str) -> Result<String, String> {
    resolve_raw_input_with_progress(input, None).await
}

pub(crate) async fn import_source_raw(
    input: &str,
    activate: bool,
) -> Result<InstalledSourceSummary, String> {
    let raw = resolve_raw_input(input).await?;
    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let (pkg, sig_info) = tokio::task::spawn_blocking(move || {
        if parse_subscription(&raw, &HashSet::new())?.is_some() {
            return Err(crate::i18n_err::key("error.sourceSubscriptionNotSupportedDirect"));
        }
        if decode_share_bundle_entry(&raw)?.is_some() {
            return Err(crate::i18n_err::key("error.sourceBundleNotSupportedDirect"));
        }
        let pkg = Arc::new(decode_package_input(&raw)?);
        validate_package(&pkg)?;
        let sig_info = verify_package(&pkg, allow_untrusted)?;
        Ok((pkg, sig_info))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    // Smoke-test loading & optional init() inside QuickJS before installing!
    invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
    let install_store = store.clone();
    let summary = tokio::task::spawn_blocking(move || -> Result<InstalledSourceSummary, String> {
        let mut summary = install_store.install(pkg, sig_info, activate)?;
        if activate && !summary.active {
            let _ = install_store.activate(Some(summary.id.clone()));
            summary.active = true;
        }
        Ok(summary)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    super::browser_fetch::clear_for_source(None, &summary.id);
    sync_active_source_side_effects(true).await;
    Ok(summary)
}

#[tauri::command]
pub async fn source_state() -> Result<SourceStateSnapshot, String> {
    Ok(store_arc().snapshot())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportFailure {
    pub id: String,
    pub name: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SourceResolveResult {
    Imported {
        summary: Box<InstalledSourceSummary>,
    },
    #[serde(rename_all = "camelCase")]
    BundleImported {
        imported: Vec<InstalledSourceSummary>,
        failed: Vec<BundleImportFailure>,
        active_source_id: Option<String>,
    },
    Subscription {
        preview: SubscriptionPreview,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionImportFailure {
    pub name: String,
    pub api: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionImportOutcome {
    pub imported: Vec<InstalledSourceSummary>,
    pub failed: Vec<SubscriptionImportFailure>,
    pub active_source_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePreviewItem {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub author: String,
    pub origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_mode: Option<String>,
    pub capabilities: SourceCapabilities,
    pub signature: SignatureInfo,
    pub code_bytes: usize,
    pub has_update_urls: bool,
    /// `"new"` | `"upgrade"` | `"same"` | `"downgrade"` | `"conflict"`
    pub install_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    pub installed_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SourceImportPreview {
    #[serde(rename_all = "camelCase")]
    Single {
        preview_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        source_host: Option<String>,
        item: Box<SourcePreviewItem>,
    },
    #[serde(rename_all = "camelCase")]
    Bundle {
        preview_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        source_host: Option<String>,
        items: Vec<SourcePreviewItem>,
        invalid: Vec<BundleImportFailure>,
    },
    #[serde(rename_all = "camelCase")]
    Subscription {
        #[serde(skip_serializing_if = "Option::is_none")]
        source_host: Option<String>,
        preview: SubscriptionPreview,
    },
}

fn build_preview_item(
    pkg: &SourcePackage,
    signature: SignatureInfo,
    installed: Option<&CatalogSourceRecord>,
) -> SourcePreviewItem {
    let m = &pkg.manifest;
    let (install_status, installed_version, installed_active) = match installed {
        None => ("new", None, false),
        Some(rec) => {
            let status = if semver_gt(&m.version, &rec.version) {
                "upgrade"
            } else if semver_gt(&rec.version, &m.version) {
                "downgrade"
            } else if pkg.code_sha256().eq_ignore_ascii_case(&rec.code_sha256) {
                "same"
            } else {
                "conflict"
            };
            (status, Some(rec.version.clone()), rec.active)
        }
    };
    SourcePreviewItem {
        id: m.id.clone(),
        name: m.name.clone(),
        version: m.version.clone(),
        description: m.description.clone(),
        author: m.author.clone(),
        origins: m.network.origins.clone(),
        network_mode: m.network.normalized_mode().map(str::to_string),
        capabilities: m.capabilities.clone(),
        signature,
        code_bytes: pkg.code.len(),
        has_update_urls: !pkg.update_urls.is_empty(),
        install_status: install_status.to_string(),
        installed_version,
        installed_active,
    }
}

async fn import_bundle_packages(
    app: &tauri::AppHandle,
    pkgs: Vec<SourcePackage>,
    activate_first: bool,
    base_pct: u8,
) -> Result<SourceResolveResult, String> {
    let arc_pkgs = pkgs.into_iter().map(Arc::new).collect();
    import_arc_packages(app, arc_pkgs, activate_first, base_pct).await
}

async fn import_arc_packages(
    app: &tauri::AppHandle,
    pkgs: Vec<Arc<SourcePackage>>,
    activate_first: bool,
    base_pct: u8,
) -> Result<SourceResolveResult, String> {
    let mut unique = Vec::with_capacity(pkgs.len());
    let mut seen = HashSet::with_capacity(pkgs.len());
    for pkg in pkgs {
        let id = pkg.manifest.id.trim();
        if id.is_empty() || seen.insert(id.to_string()) {
            unique.push(pkg);
        }
    }
    if unique.len() == 1 {
        emit_transfer_progress(app, "import", "installing", 1, 1, None);
        let pkg = unique.into_iter().next().expect("checked non-empty");
        validate_package(&pkg)?;
        let store = store_arc();
        let sig_info = verify_package(&pkg, store.allow_untrusted())?;
        invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
        let install_store = store.clone();
        let summary = tokio::task::spawn_blocking(move || -> Result<InstalledSourceSummary, String> {
            let mut summary = install_store.install(pkg, sig_info, activate_first)?;
            if activate_first && !summary.active {
                let _ = install_store.activate(Some(summary.id.clone()));
                summary.active = true;
            }
            Ok(summary)
        })
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
        emit_transfer_progress(app, "import", "installing", 1, 1, Some(100));
        super::browser_fetch::clear_for_source(Some(app), &summary.id);
        sync_active_source_side_effects(true).await;
        return Ok(SourceResolveResult::Imported {
            summary: Box::new(summary),
        });
    }

    let total = unique.len();
    emit_transfer_progress(app, "import", "installing", 0, total, Some(base_pct));
    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let concurrency = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(4, 8);
    let sem = Arc::new(Semaphore::new(concurrency));
    let mut join_set = JoinSet::new();
    for (idx, pkg) in unique.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        let store_ref = store.clone();
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let id = pkg.manifest.id.clone();
            let display = if !pkg.manifest.name.trim().is_empty() {
                pkg.manifest.name.trim().to_string()
            } else if !id.trim().is_empty() {
                id.trim().to_string()
            } else {
                format!("#{}", idx + 1)
            };
            if let Err(error) = validate_package(&pkg) {
                return (idx, Err(BundleImportFailure { id, name: display, error }));
            }
            let sig_info = match verify_package(&pkg, allow_untrusted) {
                Ok(s) => s,
                Err(error) => return (idx, Err(BundleImportFailure { id, name: display, error })),
            };
            if let Err(error) =
                invoke_source_init_ephemeral(store_ref, Arc::clone(&pkg), Some(6)).await
            {
                return (idx, Err(BundleImportFailure { id, name: display, error }));
            }
            (idx, Ok((pkg, sig_info, display)))
        });
    }

    let mut outcomes = Vec::with_capacity(total);
    let mut done = 0usize;
    let mut last_emit = Instant::now();
    let span = 95u8.saturating_sub(base_pct) as usize;
    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            outcomes.push(entry);
        }
        done += 1;
        if done == total || total <= 25 || last_emit.elapsed() >= std::time::Duration::from_millis(50) {
            let pct = base_pct + ((done * span) / total.max(1)) as u8;
            emit_transfer_progress(app, "import", "installing", done, total, Some(pct));
            last_emit = Instant::now();
        }
    }
    outcomes.sort_by_key(|(idx, _)| *idx);

    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let mut ready = Vec::new();
    let mut ready_displays = Vec::new();
    for (_, outcome) in outcomes {
        match outcome {
            Ok((pkg, sig_info, display)) => {
                ready.push((pkg, sig_info));
                ready_displays.push(display);
            }
            Err(failure) => failed.push(failure),
        }
    }
    if !ready.is_empty() {
        let install_store = store.clone();
        let batch_outcomes =
            tokio::task::spawn_blocking(move || install_store.install_many(ready, activate_first))
                .await
                .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
        for ((id, res), display) in batch_outcomes.into_iter().zip(ready_displays) {
            match res {
                Ok(summary) => imported.push(summary),
                Err(error) => failed.push(BundleImportFailure { id, name: display, error }),
            }
        }
    }

    if !imported.is_empty() {
        for summary in &imported {
            super::browser_fetch::clear_for_source(Some(app), &summary.id);
        }
        sync_active_source_side_effects(true).await;
    }
    emit_transfer_progress(app, "import", "installing", total, total, Some(100));
    let active_source_id = store.snapshot().active_source_id;
    Ok(SourceResolveResult::BundleImported {
        imported,
        failed,
        active_source_id,
    })
}

async fn fetch_share_bundle_index_packages(
    app: &tauri::AppHandle,
    index: ShareBundleIndex,
) -> Result<Vec<SourcePackage>, String> {
    let total_parts = index.parts.len();
    emit_transfer_progress(app, "import", "fetchingParts", 0, total_parts, Some(5));
    let sem = Arc::new(Semaphore::new(4));
    let mut join_set = JoinSet::new();
    for (idx, url) in index.parts.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let raw = super::share_link::fetch_share_part(&url, idx + 1, total_parts).await?;
            let pkgs = tokio::task::spawn_blocking(move || match decode_share_bundle_entry(&raw)? {
                Some(DecodedShareBundle::Sources(pkgs)) => Ok(pkgs),
                Some(DecodedShareBundle::Index(_)) => Err(crate::i18n_err::key(
                    "error.sourceShareBundleNestedNotAllowed",
                )),
                None => Ok(vec![decode_package_input(&raw)?]),
            })
            .await
            .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))??;
            Ok::<(usize, Vec<SourcePackage>), String>((idx, pkgs))
        });
    }

    let mut fetched: Vec<(usize, Vec<SourcePackage>)> = Vec::with_capacity(total_parts);
    let mut done_parts = 0usize;
    while let Some(res) = join_set.join_next().await {
        match res {
            Ok(Ok(part)) => {
                fetched.push(part);
                done_parts += 1;
                let pct = 5 + ((done_parts * 30) / total_parts.max(1)) as u8;
                emit_transfer_progress(app, "import", "fetchingParts", done_parts, total_parts, Some(pct));
            }
            Ok(Err(err)) => {
                join_set.abort_all();
                return Err(err);
            }
            Err(_) => {
                join_set.abort_all();
                return Err(crate::i18n_err::key("error.sourceFetchRemoteFailed"));
            }
        }
    }

    fetched.sort_by_key(|(idx, _)| *idx);
    let mut all_pkgs = Vec::new();
    for (_, pkgs) in fetched {
        if all_pkgs.len().saturating_add(pkgs.len()) > MAX_SHARE_BUNDLE_SOURCES {
            return Err(crate::i18n_err::fmt1(
                "error.sourceShareBundleTooMany",
                MAX_SHARE_BUNDLE_SOURCES,
            ));
        }
        all_pkgs.extend(pkgs);
    }
    if all_pkgs.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    Ok(all_pkgs)
}

async fn resolve_share_bundle_index(
    app: &tauri::AppHandle,
    index: ShareBundleIndex,
    activate: bool,
) -> Result<SourceResolveResult, String> {
    let all_pkgs = fetch_share_bundle_index_packages(app, index).await?;
    import_bundle_packages(app, all_pkgs, activate, 35).await
}

#[tauri::command]
pub async fn source_import(input: String, activate: Option<bool>) -> Result<InstalledSourceSummary, String> {
    import_source_raw(&input, activate.unwrap_or(false)).await
}

enum ParsedImportPayload {
    Subscription(Box<SubscriptionPreview>),
    Bundle(DecodedShareBundle),
    Single(Arc<SourcePackage>),
}

async fn resolve_import_raw(
    app: &tauri::AppHandle,
    raw: Arc<String>,
    activate: bool,
) -> Result<SourceResolveResult, String> {
    emit_transfer_progress(app, "import", "parsing", 0, 0, None);
    let installed_ids: HashSet<String> = store_arc()
        .snapshot()
        .sources
        .into_iter()
        .map(|s| s.id)
        .collect();
    let parsed = tokio::task::spawn_blocking(move || -> Result<ParsedImportPayload, String> {
        let text = raw.as_str();
        if let Some(preview) = parse_subscription(text, &installed_ids)? {
            return Ok(ParsedImportPayload::Subscription(Box::new(preview)));
        }
        if let Some(bundle) = decode_share_bundle_entry(text)? {
            return Ok(ParsedImportPayload::Bundle(bundle));
        }
        Ok(ParsedImportPayload::Single(Arc::new(decode_package_input(text)?)))
    })
    .await
    .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))??;

    let pkg = match parsed {
        ParsedImportPayload::Subscription(preview) => {
            return Ok(SourceResolveResult::Subscription { preview: *preview });
        }
        ParsedImportPayload::Bundle(DecodedShareBundle::Sources(bundle_pkgs)) => {
            return import_bundle_packages(app, bundle_pkgs, activate, 5).await;
        }
        ParsedImportPayload::Bundle(DecodedShareBundle::Index(index)) => {
            return resolve_share_bundle_index(app, index, activate).await;
        }
        ParsedImportPayload::Single(pkg) => pkg,
    };
    emit_transfer_progress(app, "import", "installing", 1, 1, None);
    validate_package(&pkg)?;
    let store = store_arc();
    let sig_info = verify_package(&pkg, store.allow_untrusted())?;
    invoke_source(store.clone(), Arc::clone(&pkg), "init", json!({}), Some(6)).await?;
    let install_store = store.clone();
    let summary = tokio::task::spawn_blocking(move || -> Result<InstalledSourceSummary, String> {
        let mut summary = install_store.install(pkg, sig_info, activate)?;
        if activate && !summary.active {
            let _ = install_store.activate(Some(summary.id.clone()));
            summary.active = true;
        }
        Ok(summary)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    emit_transfer_progress(app, "import", "installing", 1, 1, Some(100));
    super::browser_fetch::clear_for_source(Some(app), &summary.id);
    sync_active_source_side_effects(true).await;
    Ok(SourceResolveResult::Imported { summary: Box::new(summary) })
}

#[tauri::command]
pub async fn source_resolve_import(
    app: tauri::AppHandle,
    input: String,
    activate: Option<bool>,
) -> Result<SourceResolveResult, String> {
    let raw = resolve_raw_input_with_progress(&input, Some(&app)).await?;
    resolve_import_raw(&app, Arc::new(raw), activate.unwrap_or(false)).await
}

#[tauri::command]
pub async fn source_preview_import(
    app: tauri::AppHandle,
    input: String,
) -> Result<SourceImportPreview, String> {
    let source_host = extract_source_host(&input);
    let raw = Arc::new(resolve_raw_input_with_progress(&input, Some(&app)).await?);
    emit_transfer_progress(&app, "import", "parsing", 0, 0, None);
    let installed_ids: HashSet<String> = store_arc()
        .snapshot()
        .sources
        .into_iter()
        .map(|s| s.id)
        .collect();
    let parsed = tokio::task::spawn_blocking(move || -> Result<ParsedImportPayload, String> {
        let text = raw.as_str();
        if let Some(preview) = parse_subscription(text, &installed_ids)? {
            return Ok(ParsedImportPayload::Subscription(Box::new(preview)));
        }
        if let Some(bundle) = decode_share_bundle_entry(text)? {
            return Ok(ParsedImportPayload::Bundle(bundle));
        }
        Ok(ParsedImportPayload::Single(Arc::new(decode_package_input(text)?)))
    })
    .await
    .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))??;

    let (raw_pkgs, was_bundle) = match parsed {
        ParsedImportPayload::Subscription(preview) => {
            return Ok(SourceImportPreview::Subscription {
                source_host,
                preview: *preview,
            });
        }
        ParsedImportPayload::Single(pkg) => (vec![pkg], false),
        ParsedImportPayload::Bundle(DecodedShareBundle::Sources(pkgs)) => {
            (pkgs.into_iter().map(Arc::new).collect(), true)
        }
        ParsedImportPayload::Bundle(DecodedShareBundle::Index(index)) => {
            let pkgs = fetch_share_bundle_index_packages(&app, index).await?;
            (pkgs.into_iter().map(Arc::new).collect(), true)
        }
    };

    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let (valid_pkgs, items, invalid) = tokio::task::spawn_blocking(
        move || -> Result<(Vec<Arc<SourcePackage>>, Vec<SourcePreviewItem>, Vec<BundleImportFailure>), String> {
            let mut unique = Vec::with_capacity(raw_pkgs.len());
            let mut seen = HashSet::with_capacity(raw_pkgs.len());
            for pkg in raw_pkgs {
                let id = pkg.manifest.id.trim();
                if id.is_empty() || seen.insert(id.to_string()) {
                    unique.push(pkg);
                }
            }
            let catalog = store.catalog_records();
            let installed_map: HashMap<&str, &CatalogSourceRecord> = catalog
                .iter()
                .map(|rec| (rec.id.as_str(), rec))
                .collect();

            if !was_bundle || unique.len() == 1 {
                let Some(pkg) = unique.into_iter().next() else {
                    return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
                };
                validate_package(&pkg)?;
                let sig_info = verify_package(&pkg, allow_untrusted)?;
                let item = build_preview_item(
                    &pkg,
                    sig_info,
                    installed_map.get(pkg.manifest.id.as_str()).copied(),
                );
                return Ok((vec![pkg], vec![item], Vec::new()));
            }

            let mut valid_pkgs = Vec::with_capacity(unique.len());
            let mut items = Vec::with_capacity(unique.len());
            let mut invalid = Vec::new();
            for (idx, pkg) in unique.into_iter().enumerate() {
                let id = pkg.manifest.id.clone();
                let display = if !pkg.manifest.name.trim().is_empty() {
                    pkg.manifest.name.trim().to_string()
                } else if !id.trim().is_empty() {
                    id.trim().to_string()
                } else {
                    format!("#{}", idx + 1)
                };
                if let Err(error) = validate_package(&pkg) {
                    invalid.push(BundleImportFailure { id, name: display, error });
                    continue;
                }
                let sig_info = match verify_package(&pkg, allow_untrusted) {
                    Ok(s) => s,
                    Err(error) => {
                        invalid.push(BundleImportFailure { id, name: display, error });
                        continue;
                    }
                };
                let item = build_preview_item(
                    &pkg,
                    sig_info,
                    installed_map.get(pkg.manifest.id.as_str()).copied(),
                );
                valid_pkgs.push(pkg);
                items.push(item);
            }
            if valid_pkgs.is_empty() {
                let first_err = invalid
                    .first()
                    .map(|f| f.error.clone())
                    .unwrap_or_else(|| crate::i18n_err::key("error.sourceShareBundleEmpty"));
                return Err(first_err);
            }
            Ok((valid_pkgs, items, invalid))
        },
    )
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;

    let preview_id = stage_preview_packages(valid_pkgs);
    if !was_bundle || (items.len() == 1 && invalid.is_empty()) {
        let item = items.into_iter().next().expect("checked non-empty");
        return Ok(SourceImportPreview::Single {
            preview_id,
            source_host,
            item: Box::new(item),
        });
    }
    Ok(SourceImportPreview::Bundle {
        preview_id,
        source_host,
        items,
        invalid,
    })
}

#[tauri::command]
pub async fn source_commit_preview(
    app: tauri::AppHandle,
    preview_id: String,
    selected_ids: Option<Vec<String>>,
    activate: Option<bool>,
) -> Result<SourceResolveResult, String> {
    let staged = get_staged_preview_packages(&preview_id)
        .ok_or_else(|| crate::i18n_err::key("error.sourceImportPreviewExpired"))?;
    let chosen: Vec<Arc<SourcePackage>> = match selected_ids {
        Some(ids) => {
            let wanted: HashSet<String> = ids
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if wanted.is_empty() {
                return Err(crate::i18n_err::key("error.sourceSelectAtLeastOne"));
            }
            let filtered: Vec<Arc<SourcePackage>> = staged
                .into_iter()
                .filter(|pkg| wanted.contains(pkg.manifest.id.trim()))
                .collect();
            if filtered.is_empty() {
                return Err(crate::i18n_err::key("error.sourceSelectAtLeastOne"));
            }
            filtered
        }
        None => staged,
    };
    let res = import_arc_packages(&app, chosen, activate.unwrap_or(false), 5).await?;
    let should_clear = match &res {
        SourceResolveResult::Imported { .. } => true,
        SourceResolveResult::BundleImported { imported, .. } => !imported.is_empty(),
        SourceResolveResult::Subscription { .. } => true,
    };
    if should_clear {
        remove_staged_preview(&preview_id);
    }
    Ok(res)
}

#[tauri::command]
pub fn source_discard_preview(preview_id: String) {
    remove_staged_preview(&preview_id);
}

#[tauri::command]
pub async fn source_resolve_file_import(
    app: tauri::AppHandle,
    id: String,
    activate: Option<bool>,
) -> Result<SourceResolveResult, String> {
    emit_transfer_progress(&app, "import", "parsing", 0, 0, None);
    let raw = super::file_import::read_payload_for_import(&app, &id).await?;
    resolve_import_raw(&app, raw, activate.unwrap_or(false)).await
}

#[tauri::command]
pub async fn source_probe_subscription(
    items: Vec<SubscriptionSiteInput>,
) -> Result<Vec<SubscriptionProbeResult>, String> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    if items.len() > MAX_SUBSCRIPTION_ITEMS {
        return Err(crate::i18n_err::fmt1(
            "error.sourceProbeLimitExceeded",
            MAX_SUBSCRIPTION_ITEMS,
        ));
    }
    let sem = Arc::new(Semaphore::new(6));
    let mut join_set = JoinSet::new();
    for (idx, site) in items.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        let id = site.id.unwrap_or_else(|| site.api.clone());
        let api = site.api;
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            (idx, probe_maccms_site(id, &api).await)
        });
    }
    let mut out = Vec::new();
    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            out.push(entry);
        }
    }
    out.sort_by_key(|(idx, _)| *idx);
    Ok(out.into_iter().map(|(_, r)| r).collect())
}

#[tauri::command]
pub async fn source_import_subscription(
    app: tauri::AppHandle,
    items: Vec<SubscriptionSiteInput>,
    activate_first: Option<bool>,
) -> Result<SubscriptionImportOutcome, String> {
    if items.is_empty() {
        return Err(crate::i18n_err::key("error.sourceSelectAtLeastOneSite"));
    }
    if items.len() > MAX_SUBSCRIPTION_ITEMS {
        return Err(crate::i18n_err::fmt1(
            "error.sourceImportLimitExceeded",
            MAX_SUBSCRIPTION_ITEMS,
        ));
    }

    let total = items.len();
    emit_transfer_progress(&app, "import", "parsing", 0, total, Some(2));
    // Probe each selected site's MacCMS categories concurrently (bounded) so category shelves
    // appear immediately; timeouts fall back cleanly to `catalog: None`.
    let sem = Arc::new(Semaphore::new(4));
    let mut join_set = JoinSet::new();
    for (idx, site) in items.into_iter().enumerate() {
        let permit_sem = Arc::clone(&sem);
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let catalog = match crate::network_policy::parse_target(site.api.trim()) {
                Ok(parsed) if parsed.scheme() == "https" => {
                    let origin = parsed.origin().ascii_serialization();
                    probe_maccms_channels(site.api.trim(), &origin).await
                }
                _ => None,
            };
            (idx, site, catalog)
        });
    }

    let mut probed = Vec::with_capacity(total);
    let mut probed_done = 0usize;
    while let Some(res) = join_set.join_next().await {
        if let Ok(entry) = res {
            probed.push(entry);
        }
        probed_done += 1;
        let pct = 2 + ((probed_done * 43) / total.max(1)) as u8;
        emit_transfer_progress(&app, "import", "parsing", probed_done, total, Some(pct));
    }
    probed.sort_by_key(|(idx, _, _)| *idx);

    let store = store_arc();
    let allow_untrusted = store.allow_untrusted();
    let should_activate_first = activate_first.unwrap_or(true);
    emit_transfer_progress(&app, "import", "installing", 0, total, Some(45));

    // Built-in MacCMS packages share the static pure adapter script whose `init()` is a constant
    // no-op (`return { ok: true, protocol: "maccms-v10" }`), so batch-build, verify, write
    // `package.json` in parallel off the async worker, and persist `registry.json` once atomically.
    let install_store = store.clone();
    let (imported, failed) = tokio::task::spawn_blocking(
        move || -> Result<(Vec<InstalledSourceSummary>, Vec<SubscriptionImportFailure>), String> {
            let mut imported = Vec::new();
            let mut failed = Vec::new();
            let mut ready = Vec::with_capacity(probed.len());
            let mut ready_sites: Vec<(String, String)> = Vec::with_capacity(probed.len());

            for (_, site, catalog) in probed {
                let pkg = match build_maccms_package(&site, catalog) {
                    Ok(p) => Arc::new(p),
                    Err(error) => {
                        failed.push(SubscriptionImportFailure {
                            name: site.name,
                            api: site.api,
                            error,
                        });
                        continue;
                    }
                };
                let sig_info = match verify_package(&pkg, allow_untrusted) {
                    Ok(s) => s,
                    Err(error) => {
                        failed.push(SubscriptionImportFailure {
                            name: site.name,
                            api: site.api,
                            error,
                        });
                        continue;
                    }
                };
                ready.push((pkg, sig_info));
                ready_sites.push((site.name, site.api));
            }

            if !ready.is_empty() {
                let batch_outcomes = install_store.install_many(ready, should_activate_first)?;
                for ((_, res), (name, api)) in batch_outcomes.into_iter().zip(ready_sites) {
                    match res {
                        Ok(summary) => imported.push(summary),
                        Err(error) => failed.push(SubscriptionImportFailure { name, api, error }),
                    }
                }
            }
            Ok((imported, failed))
        },
    )
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;

    emit_transfer_progress(&app, "import", "installing", total, total, Some(100));
    if imported.is_empty() {
        let first_err = failed
            .first()
            .map(|f| f.error.clone())
            .unwrap_or_else(|| crate::i18n_err::key("error.sourceImportFailed"));
        return Err(first_err);
    }

    sync_active_source_side_effects(true).await;
    let active_source_id = store.snapshot().active_source_id;
    Ok(SubscriptionImportOutcome {
        imported,
        failed,
        active_source_id,
    })
}

async fn sync_active_source_side_effects(clear_images: bool) {
    super::runtime::cancel_active_source_calls();
    if clear_images {
        crate::media::clear_caches();
    } else {
        crate::media::clear_stream_caches();
    }
    let origin = active_default_origin();
    let _ = tokio::task::spawn_blocking(move || {
        crate::net::sync_base_for_source(&origin, false);
    })
    .await;
}

#[tauri::command]
pub async fn source_activate(
    app: tauri::AppHandle,
    id: Option<String>,
) -> Result<SourceStateSnapshot, String> {
    let started = Instant::now();
    let prev_active = active_source_id();
    let store = store_arc();
    let snap = tokio::task::spawn_blocking(move || store.activate(id))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    let stored = Instant::now();
    let changed = snap.active_source_id.as_deref().unwrap_or("") != prev_active.as_str();
    let browser_clear_returned = if changed {
        super::browser_fetch::clear_all(Some(&app));
        let ts = Instant::now();
        sync_active_source_side_effects(false).await;
        ts
    } else {
        stored
    };
    if crate::playback_log::enabled() {
        crate::playback_log::record(
            "source.activate",
            json!({
                "store_ms": (stored - started).as_millis(),
                "browser_clear_ms": (browser_clear_returned - stored).as_millis(),
                "media_and_line_ms": browser_clear_returned.elapsed().as_millis(),
                "elapsed_ms": started.elapsed().as_millis(),
            }),
        );
    }
    Ok(snap)
}

#[tauri::command]
pub async fn source_rollback(id: String) -> Result<InstalledSourceSummary, String> {
    let store = store_arc();
    let res = tokio::task::spawn_blocking(move || store.rollback(&id))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    super::browser_fetch::clear_for_source(None, &res.id);
    sync_active_source_side_effects(true).await;
    Ok(res)
}

#[tauri::command]
pub async fn source_remove(app: tauri::AppHandle, id: String) -> Result<SourceStateSnapshot, String> {
    use tauri::Manager;
    let store = store_arc();
    let session = app
        .try_state::<Arc<crate::session::SessionStore>>()
        .map(|s| Arc::clone(&*s));
    let removed_id = id.clone();
    let (snap, removed) = tokio::task::spawn_blocking(move || -> Result<(SourceStateSnapshot, bool), String> {
        let snap = store.remove(&id)?;
        let removed = !snap.sources.iter().any(|s| s.id == id);
        if removed {
            if let Some(session) = session {
                session.remove_source(&id);
            }
        }
        Ok((snap, removed))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    if removed {
        super::browser_fetch::clear_for_source(Some(&app), &removed_id);
        let _ = super::clearance::clear_all_for_source(&removed_id);
        emit_source_cookies_updated(&app, Some(&removed_id), false, 0, 0);
    }
    sync_active_source_side_effects(true).await;
    Ok(snap)
}

#[tauri::command]
pub async fn source_remove_many(
    app: tauri::AppHandle,
    ids: Vec<String>,
) -> Result<SourceStateSnapshot, String> {
    use tauri::Manager;
    let store = store_arc();
    let session = app
        .try_state::<Arc<crate::session::SessionStore>>()
        .map(|s| Arc::clone(&*s));
    let removed_ids = ids.clone();
    let snap = tokio::task::spawn_blocking(move || -> Result<SourceStateSnapshot, String> {
        let mut before_ids: HashSet<String> = store
            .snapshot()
            .sources
            .into_iter()
            .map(|s| s.id)
            .collect();
        let (snap, _) = store.remove_many(&ids)?;
        if let Some(session) = session {
            let remaining: HashSet<&str> = snap.sources.iter().map(|s| s.id.as_str()).collect();
            for id in &ids {
                if before_ids.remove(id) && !remaining.contains(id.as_str()) {
                    session.remove_source(id);
                }
            }
        }
        Ok(snap)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    for removed_id in &removed_ids {
        super::browser_fetch::clear_for_source(Some(&app), removed_id);
        let _ = super::clearance::clear_all_for_source(removed_id);
    }
    if !removed_ids.is_empty() {
        emit_source_cookies_updated(&app, None, false, 0, 0);
    }
    sync_active_source_side_effects(true).await;
    Ok(snap)
}

#[tauri::command]
pub async fn source_set_allow_untrusted(allow: bool) -> Result<SourceStateSnapshot, String> {
    let store = store_arc();
    tokio::task::spawn_blocking(move || store.set_allow_untrusted(allow))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
}

#[tauri::command]
pub async fn source_create_share_link(
    app: tauri::AppHandle,
    ids: Vec<String>,
) -> Result<String, String> {
    let mut unique_ids = Vec::with_capacity(ids.len());
    let mut seen = HashSet::with_capacity(ids.len());
    for id in ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            unique_ids.push(trimmed.to_string());
        }
    }
    if unique_ids.is_empty() {
        return Err(crate::i18n_err::key("error.sourceSelectAtLeastOne"));
    }
    if unique_ids.len() > MAX_SHARE_BUNDLE_SOURCES {
        return Err(crate::i18n_err::fmt1(
            "error.sourceShareLimitExceeded",
            MAX_SHARE_BUNDLE_SOURCES,
        ));
    }
    let store = store_arc();
    let total_sources = unique_ids.len();
    if total_sources == 1 {
        emit_transfer_progress(&app, "export", "packing", 0, 1, None);
        let payload = tokio::task::spawn_blocking(move || {
            let raw_list = store.read_package_json_bytes_for_share(&unique_ids, |_, _, _| {})?;
            encode_share_code_from_raw_json(&raw_list[0])
        })
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))??;
        emit_transfer_progress(&app, "export", "uploading", 1, 1, None);
        let url = super::share_link::upload_share_link(&payload).await?;
        emit_transfer_progress(&app, "export", "uploading", 1, 1, Some(100));
        return Ok(url);
    }
    let pack_app = app.clone();
    let chunks = tokio::task::spawn_blocking(move || {
        let raw_list = store.read_package_json_bytes_for_share(&unique_ids, |current, total, pct| {
            emit_transfer_progress(&pack_app, "export", "packing", current, total, Some(pct));
        })?;
        encode_share_bundle_chunks_from_raw_with_progress(&raw_list, |current, total, pct| {
            emit_transfer_progress(&pack_app, "export", "packing", current, total, Some(pct));
        })
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))??;
    super::share_link::upload_share_chunks(&app, chunks, total_sources).await
}

#[tauri::command]
pub async fn source_check_update(id: String) -> Result<SourceUpdateOutcome, String> {
    let store = store_arc();
    let current = {
        let read_store = store.clone();
        let read_id = id.clone();
        tokio::task::spawn_blocking(move || read_store.get_package(&read_id))
            .await
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
            .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?
    };
    if current.update_urls.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNoUpdateUrls"));
    }
    let from_version = current.manifest.version.clone();
    let allow_untrusted = store.allow_untrusted();
    let mut last_err = crate::i18n_err::key("error.sourceAllUpdateUrlsUnavailable");
    for url in &current.update_urls {
        match resolve_raw_input(url).await {
            Ok(raw) => {
                let expected_id = id.clone();
                let parsed = tokio::task::spawn_blocking(move || {
                    let candidate = Arc::new(decode_package_input(&raw)?);
                    if candidate.manifest.id != expected_id {
                        return Err(crate::i18n_err::key("error.sourceUpdateIdMismatch"));
                    }
                    validate_package(&candidate)?;
                    let sig_info = verify_package(&candidate, allow_untrusted)?;
                    Ok((candidate, sig_info))
                })
                .await
                .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
                let (candidate, sig_info) = match parsed {
                    Ok(pair) => pair,
                    Err(e) => { last_err = e; continue; }
                };
                if !store.is_newer_than_installed(&id, &candidate.manifest.version) {
                    let snap = store.snapshot();
                    let summary = snap
                        .sources
                        .into_iter()
                        .find(|s| s.id == id)
                        .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;
                    return Ok(SourceUpdateOutcome {
                        updated: false,
                        from_version: from_version.clone(),
                        to_version: from_version,
                        summary,
                    });
                }
                if let Err(e) = invoke_source(store.clone(), Arc::clone(&candidate), "init", json!({}), Some(6)).await {
                    last_err = crate::i18n_err::fmt1("error.sourceUpdateInitFailed", e);
                    continue;
                }
                let origins_changed = current.manifest.network.origins != candidate.manifest.network.origins;
                let to_version = candidate.manifest.version.clone();
                let install_store = store.clone();
                let summary = tokio::task::spawn_blocking(move || install_store.install(candidate, sig_info, false))
                    .await
                    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
                super::browser_fetch::clear_for_source(None, &id);
                if summary.active {
                    super::runtime::cancel_active_source_calls();
                    crate::media::clear_caches();
                    if origins_changed || crate::net::base().is_empty() {
                        let origin = active_default_origin();
                        let _ = tokio::task::spawn_blocking(move || {
                            crate::net::sync_base_for_source(&origin, false);
                        })
                        .await;
                    }
                }
                return Ok(SourceUpdateOutcome {
                    updated: true,
                    from_version,
                    to_version,
                    summary,
                });
            }
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

#[tauri::command]
pub async fn source_test(id: String, query: Option<String>) -> Result<SourceTestOutcome, String> {
    let store = store_arc();
    let pkg = {
        let read_store = store.clone();
        let read_id = id.clone();
        tokio::task::spawn_blocking(move || read_store.get_package(&read_id))
            .await
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
            .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?
    };
    let started = Instant::now();
    let q = query.unwrap_or_default().trim().to_string();
    let caps = &pkg.manifest.capabilities;
    let is_posts_only = caps.posts
        && !caps.home
        && !caps.detail.episodes
        && !caps.playback.hls
        && !caps.playback.mp4
        && !caps.playback.flv;
    let search_kind = if is_posts_only { "post" } else { "video" };
    let (method, input) = if !q.is_empty() {
        ("search", json!({ "q": q, "page": 1, "size": 5, "kind": search_kind }))
    } else if caps.home {
        ("home", json!({ "page": 1, "size": 5 }))
    } else if caps.posts {
        ("posts", json!({ "page": 1, "size": 5 }))
    } else if caps.catalog.tags {
        ("hotTags", json!({}))
    } else if caps.catalog.rankings {
        ("rank", json!({ "kind": "hot" }))
    } else {
        ("search", json!({ "q": "", "page": 1, "size": 5, "kind": search_kind }))
    };
    let result = invoke_source_for_check(store, pkg, method, input).await.and_then(|val| {
        let items = val.get("items").and_then(Value::as_array)
            .ok_or_else(|| crate::i18n_err::key("error.sourceMissingItemsList"))?;
        if method != "search" && items.is_empty() {
            return Err(crate::i18n_err::key("error.sourceEmptyItemsList"));
        }
        let sample_title = items.first()
            .and_then(|v| v.get("title").or_else(|| v.get("name")))
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok((items.len(), sample_title))
    });
    // Tear down any hidden browser_fetch WebView spun up while testing a non-active source so
    // testing inactive browser-mode sources never leaks idle renderer processes. Keep the active
    // source's session intact so solved challenge cookies (e.g. Turnstile) are not lost.
    if active_source_id_opt().as_deref() != Some(id.as_str()) {
        super::browser_fetch::clear_if_touched(None, &id);
    }
    let ok = result.is_ok();
    let (item_count, sample_title, error) = match result {
        Ok((count, title)) => (count, title, None),
        Err(e) => (0, None, Some(e)),
    };
    Ok(SourceTestOutcome {
        ok,
        ms: started.elapsed().as_millis() as u64,
        method: method.into(),
        item_count,
        sample_title,
        error,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSiteVerifyResult {
    pub verified: bool,
    pub native_verified: bool,
    pub status: super::clearance::SourceCookieStatus,
}

pub(crate) fn resolve_site_access_fixed_origins(source_id: &str, pkg: &SourcePackage) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push_if_valid = |raw: &str| {
        if super::manifest::is_wildcard_origin(raw) {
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
    };

    if active_source_id_opt().as_deref() == Some(source_id) {
        let current = crate::net::base();
        if !current.is_empty() {
            if let Ok(parsed) = crate::network_policy::parse_target(&current) {
                if parsed.scheme() == "https"
                    && pkg
                        .manifest
                        .network
                        .origins
                        .iter()
                        .any(|entry| super::manifest::origin_entry_matches(&parsed, entry))
                {
                    push_if_valid(parsed.as_str());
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
                        .any(|entry| super::manifest::origin_entry_matches(&parsed, entry))
                {
                    push_if_valid(parsed.as_str());
                }
            }
        }
    }

    for raw in &pkg.manifest.network.origins {
        push_if_valid(raw);
    }
    out
}

fn emit_source_cookies_updated(
    app: &tauri::AppHandle,
    source_id: Option<&str>,
    from_lan: bool,
    cookie_count: usize,
    origin_count: usize,
) {
    use tauri::Emitter;
    let _ = app.emit(
        "hg:source-cookies-updated",
        json!({
            "sourceId": source_id,
            "fromLan": from_lan,
            "cookieCount": cookie_count,
            "originCount": origin_count,
        }),
    );
}

#[tauri::command]
pub async fn source_cookie_status(
    id: String,
) -> Result<super::clearance::SourceCookieStatus, String> {
    let trimmed = id.trim().to_string();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    let store = store_arc();
    tokio::task::spawn_blocking(move || {
        if store.get_package(&trimmed).is_none() {
            return Err(crate::i18n_err::key("error.sourceNotFound"));
        }
        Ok(super::clearance::status_for_source(&trimmed))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
}

#[tauri::command]
pub async fn source_cookie_list_all(
) -> Result<Vec<super::clearance::SourceCookieOverviewItem>, String> {
    let store = store_arc();
    tokio::task::spawn_blocking(move || {
        let sources: Vec<(String, String)> = store
            .snapshot()
            .sources
            .into_iter()
            .map(|s| (s.id, s.name))
            .collect();
        Ok(super::clearance::list_all_source_cookie_statuses(&sources))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
}

#[tauri::command]
pub async fn source_import_cookies(
    app: tauri::AppHandle,
    id: String,
    raw: String,
) -> Result<super::clearance::SourceCookieStatus, String> {
    let trimmed = id.trim().to_string();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    let store = store_arc();
    let clear_id = trimmed.clone();
    let status = tokio::task::spawn_blocking(move || {
        let pkg = store
            .get_package(&trimmed)
            .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;
        let fixed_origins = resolve_site_access_fixed_origins(&trimmed, &pkg);
        super::clearance::import_manual_cookies(&trimmed, &raw, &fixed_origins)
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    if active_source_id() == clear_id {
        crate::media_session::clear();
    }
    super::browser_fetch::clear_for_source(Some(&app), &clear_id);
    emit_source_cookies_updated(
        &app,
        Some(&clear_id),
        false,
        status.cookie_count,
        status.origins.len(),
    );
    Ok(status)
}

#[tauri::command]
pub async fn source_clear_cookies(
    app: tauri::AppHandle,
    id: String,
    origin: Option<String>,
) -> Result<super::clearance::SourceCookieStatus, String> {
    let trimmed = id.trim().to_string();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    let trimmed_origin = origin
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let store = store_arc();
    let clear_id = trimmed.clone();
    let status = tokio::task::spawn_blocking(move || {
        if store.get_package(&trimmed).is_none() {
            return Err(crate::i18n_err::key("error.sourceNotFound"));
        }
        if let Some(orig) = trimmed_origin {
            super::clearance::clear_origin_for_source(&trimmed, &orig)
        } else {
            super::clearance::clear_all_for_source(&trimmed)?;
            Ok(super::clearance::status_for_source(&trimmed))
        }
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    if active_source_id() == clear_id {
        crate::media_session::clear();
    }
    super::browser_fetch::clear_for_source(Some(&app), &clear_id);
    emit_source_cookies_updated(
        &app,
        Some(&clear_id),
        false,
        status.cookie_count,
        status.origins.len(),
    );
    Ok(status)
}

#[tauri::command]
pub async fn source_clear_all_cookies(app: tauri::AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(super::clearance::clear_all_sources)
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;
    crate::media_session::clear();
    super::browser_fetch::clear_all(Some(&app));
    emit_source_cookies_updated(&app, None, false, 0, 0);
    Ok(())
}

#[tauri::command]
pub fn browser_verify_confirm() -> Result<bool, String> {
    Ok(super::browser_fetch::confirm_active_capture())
}

#[tauri::command]
pub fn browser_verify_reload() -> Result<bool, String> {
    Ok(super::browser_fetch::reload_active_capture())
}

#[tauri::command]
pub fn browser_verify_bounds(x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Ok(());
    }
    super::browser_fetch::set_embedded_bounds(x, y, width.max(0.0), height.max(0.0));
    Ok(())
}

#[tauri::command]
pub async fn source_verify_site(
    app: tauri::AppHandle,
    id: String,
) -> Result<SourceSiteVerifyResult, String> {
    let trimmed = id.trim().to_string();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    let store = store_arc();
    let read_id = trimmed.clone();
    let pkg = tokio::task::spawn_blocking(move || store.get_package(&read_id))
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;

    let fixed_origins = resolve_site_access_fixed_origins(&trimmed, &pkg);
    let Some(entry_origin) = fixed_origins.first().cloned() else {
        return Err(crate::i18n_err::key("error.sourceBrowserNoOrigin"));
    };
    let entry_url = crate::network_policy::parse_target(&entry_origin)?;

    let mut allowed_origins = pkg.manifest.network.origins.clone();
    let mut navigation_origins = pkg.manifest.network.origins.clone();
    navigation_origins.extend(pkg.manifest.network.media_origins.clone());
    let mut cookie_origins = pkg.manifest.network.origins.clone();
    for origin in &fixed_origins {
        if !allowed_origins.iter().any(|o| o.eq_ignore_ascii_case(origin)) {
            allowed_origins.push(origin.clone());
        }
        if !navigation_origins
            .iter()
            .any(|o| o.eq_ignore_ascii_case(origin))
        {
            navigation_origins.push(origin.clone());
        }
        if !cookie_origins.iter().any(|o| o.eq_ignore_ascii_case(origin)) {
            cookie_origins.push(origin.clone());
        }
    }

    // Clear stale WebView and transient routing state for this source so manual capture starts clean.
    super::clearance::clear_transient_routing_for_source(&trimmed);
    super::browser_fetch::clear_for_source(Some(&app), &trimmed);
    let existing_cookies = {
        let sid = trimmed.clone();
        let entry_for_cookies = entry_url.clone();
        let origins_for_cookies = cookie_origins.clone();
        tokio::task::spawn_blocking(move || {
            super::clearance::persisted_cookies_for_origin(
                &sid,
                &entry_for_cookies,
                &origins_for_cookies,
            )
        })
        .await
        .unwrap_or_default()
    };
    let bf_req = super::browser_fetch::BrowserFetchRequest {
        trace: None,
        source_id: trimmed.clone(),
        source_name: pkg.manifest.name.clone(),
        url: entry_url.as_str().to_string(),
        headers: HashMap::new(),
        request_cookies: std::collections::BTreeMap::new(),
        seed_cookies: existing_cookies,
        allowed_origins: allowed_origins.clone(),
        navigation_origins,
        cookie_origins: cookie_origins.clone(),
        timeout_ms: 300_000,
        wait_for_selector: None,
        browser_ready_html: Vec::new(),
        wait_ms: 0,
        render: true,
        allow_interactive: true,
        interactive_budget: None,
        manual_capture: true,
        allow_any_https_nav: true,
        cancel_flag: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        cancel_notify: Arc::new(tokio::sync::Notify::new()),
    };

    let bf_resp = super::browser_fetch::execute(bf_req).await?;

    let final_url_authorized = url::Url::parse(&bf_resp.url)
        .ok()
        .filter(|u| u.scheme() == "https" && super::browser_fetch::origin_allowed(u, &cookie_origins));
    let final_url = final_url_authorized
        .clone()
        .unwrap_or_else(|| entry_url.clone());

    let mut captured_by_origin: std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<String, String>,
    > = std::collections::BTreeMap::new();
    for (raw_origin, map) in &bf_resp.cookies_by_origin {
        if map.is_empty() {
            continue;
        }
        let Ok(parsed) = url::Url::parse(raw_origin) else {
            continue;
        };
        if parsed.scheme() != "https" || !super::browser_fetch::origin_allowed(&parsed, &cookie_origins)
        {
            continue;
        }
        let norm_origin = parsed.origin().ascii_serialization();
        let bucket = captured_by_origin.entry(norm_origin).or_default();
        for (k, v) in map {
            bucket.insert(k.clone(), v.clone());
        }
    }
    if captured_by_origin.is_empty() && !bf_resp.cookies.is_empty() {
        if let Some(ref auth_url) = final_url_authorized {
            captured_by_origin.insert(
                auth_url.origin().ascii_serialization(),
                bf_resp.cookies.clone(),
            );
        }
    }

    let captured_total: usize = captured_by_origin
        .values()
        .map(std::collections::BTreeMap::len)
        .sum();
    if captured_total == 0 {
        return Err(crate::i18n_err::key("error.sourceSiteVerifyIncomplete"));
    }

    let persist_id = trimmed.clone();
    let persist_ua = bf_resp.user_agent.clone();
    let post_persist_status = tokio::task::spawn_blocking(move || -> Result<super::clearance::SourceCookieStatus, String> {
        for (origin, cookies) in &captured_by_origin {
            super::clearance::record_browser_cookies(
                &persist_id,
                origin,
                cookies,
                persist_ua.as_deref(),
                "browser",
                true,
            )?;
        }
        Ok(super::clearance::status_for_source(&persist_id))
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;

    if post_persist_status.cookie_count == 0 {
        return Err(crate::i18n_err::key("error.sourceSiteVerifyIncomplete"));
    }

    let probe_url = if super::browser_fetch::origin_allowed(&final_url, &allowed_origins) {
        final_url.clone()
    } else {
        entry_url.clone()
    };
    let probe_origin = probe_url.origin().ascii_serialization();
    let prepared = super::clearance::prepare_http_request(
        &trimmed,
        &probe_url,
        &cookie_origins,
        &std::collections::BTreeMap::new(),
    );
    let native_verified = super::runtime::probe_http_clearance_recheck(
        probe_url.as_str(),
        &allowed_origins,
        &cookie_origins,
        prepared.cookies,
        prepared.learned_ua.as_deref(),
    )
    .await
    .unwrap_or(false);

    if !native_verified {
        super::clearance::mark_prefer_browser(
            &trimmed,
            &probe_origin,
            prepared.sent_cf_clearance,
        );
    } else if active_source_id_opt().as_deref() != Some(trimmed.as_str()) {
        // Native HTTP already works with synced cookies; release idle WebView for inactive source.
        super::browser_fetch::clear_if_touched(Some(&app), &trimmed);
    }

    let status = super::clearance::status_for_source(&trimmed);
    emit_source_cookies_updated(
        &app,
        Some(&trimmed),
        false,
        status.cookie_count,
        status.origins.len(),
    );
    Ok(SourceSiteVerifyResult {
        verified: true,
        native_verified,
        status,
    })
}

/* ───────────────────── Pure-shell active-source dispatch ───────────────────── */

pub(crate) fn active_origins() -> Vec<String> {
    store_arc()
        .active_snapshot()
        .map(|s| s.fixed_origins.clone())
        .unwrap_or_default()
}

pub(crate) fn installed_source_origins() -> Vec<(String, Vec<String>)> {
    store_arc()
        .snapshot()
        .sources
        .into_iter()
        .map(|s| {
            let origins = s
                .origins
                .into_iter()
                .filter(|o| !super::manifest::is_wildcard_origin(o))
                .collect();
            (s.id, origins)
        })
        .collect()
}

pub(crate) fn active_allowed_origins() -> Vec<String> {
    store_arc()
        .active_snapshot()
        .map(|s| s.allowed_origins.clone())
        .unwrap_or_default()
}

pub(crate) fn active_default_origin() -> String {
    store_arc()
        .active_snapshot()
        .map(|s| s.default_origin.clone())
        .unwrap_or_default()
}

pub(crate) fn active_source_id() -> String {
    store_arc()
        .active_snapshot()
        .map(|s| s.package.manifest.id.clone())
        .unwrap_or_default()
}

pub(crate) fn active_source_id_opt() -> Option<String> {
    let id = active_source_id();
    (!id.is_empty()).then_some(id)
}

pub(crate) fn active_supports_account() -> bool {
    store_arc()
        .active_snapshot()
        .map(|s| s.package.manifest.capabilities.account)
        .unwrap_or(true)
}

pub(crate) struct PersistedLineMatch<'a> {
    pub(crate) base: &'a str,
    pub(crate) custom: bool,
    pub(crate) saved_source_id: Option<&'a str>,
    pub(crate) active_source_id: &'a str,
    pub(crate) active_supports_lines: bool,
    pub(crate) active_origins: &'a [String],
    pub(crate) inactive_origins: &'a [String],
    pub(crate) trusted_mirror: bool,
    pub(crate) boot: bool,
}

pub(crate) fn persisted_line_matches_source(ctx: &PersistedLineMatch<'_>) -> bool {
    if ctx.base.is_empty() || ctx.active_source_id.is_empty() {
        return false;
    }
    if let Some(saved) = ctx.saved_source_id {
        if saved != ctx.active_source_id {
            return false;
        }
    }
    let is_active_fixed = ctx.active_origins.iter().any(|o| o.eq_ignore_ascii_case(ctx.base));
    if !ctx.boot {
        return is_active_fixed
            || ctx.trusted_mirror
            || (ctx.active_supports_lines && ctx.saved_source_id.is_some());
    }
    if is_active_fixed || ctx.trusted_mirror || (ctx.active_supports_lines && ctx.saved_source_id.is_some()) {
        return true;
    }
    if ctx.inactive_origins.iter().any(|o| o.eq_ignore_ascii_case(ctx.base)) {
        return false;
    }
    ctx.custom || ctx.active_supports_lines
}

pub(crate) fn accepts_persisted_line(
    base: &str,
    custom: bool,
    saved_source_id: Option<&str>,
    boot: bool,
) -> bool {
    let Some(active) = store_arc().active_snapshot() else {
        return false;
    };
    let normalize = |raw: &String| crate::net::normalize_base(raw).unwrap_or_else(|| raw.trim_end_matches('/').to_string());
    let active_id = &active.package.manifest.id;
    let active_origins: Vec<String> = active.fixed_origins.iter().map(normalize).collect();
    let inactive_origins: Vec<String> = if boot && saved_source_id.is_none() {
        store_arc()
            .snapshot()
            .sources
            .into_iter()
            .filter(|s| s.id != *active_id)
            .flat_map(|s| {
                s.origins
                    .into_iter()
                    .filter(|o| !super::manifest::is_wildcard_origin(o))
                    .map(|o| normalize(&o))
            })
            .collect()
    } else {
        Vec::new()
    };
    persisted_line_matches_source(&PersistedLineMatch {
        base,
        custom,
        saved_source_id,
        active_source_id: active_id,
        active_supports_lines: active.package.manifest.capabilities.lines,
        active_origins: &active_origins,
        inactive_origins: &inactive_origins,
        trusted_mirror: crate::lines::is_trusted_mirror(base),
        boot,
    })
}

pub(crate) fn active_image_decrypt() -> Option<super::manifest::ImageDecryptSpec> {
    store_arc().active_snapshot()?.image_decrypt.clone()
}

pub(crate) fn active_image_headers() -> Option<super::manifest::ImageHeadersPolicy> {
    store_arc().active_snapshot()?.image_headers.clone()
}

pub(crate) fn active_hls_unwrap() -> Option<super::manifest::HlsUnwrapSpec> {
    store_arc().active_snapshot()?.hls_unwrap
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSessionSummary {
    pub user_id: i64,
    pub origin: String,
}

#[tauri::command]
pub fn source_sessions(
    session: tauri::State<'_, Arc<crate::session::SessionStore>>,
) -> HashMap<String, SourceSessionSummary> {
    session
        .session_summaries()
        .into_iter()
        .map(|(sid, (user_id, origin))| (sid, SourceSessionSummary { user_id, origin }))
        .collect()
}

fn is_origin_in_fixed(pkg: &super::manifest::SourcePackage, origin: &str) -> bool {
    let norm = crate::net::normalize_base(origin)
        .unwrap_or_else(|| origin.trim_end_matches('/').to_string());
    if norm.is_empty() {
        return false;
    }
    pkg.manifest.network.origins.iter().any(|entry| {
        !super::manifest::is_wildcard_origin(entry) && {
            let candidate = crate::net::normalize_base(entry)
                .unwrap_or_else(|| entry.trim_end_matches('/').to_string());
            !candidate.is_empty() && candidate.eq_ignore_ascii_case(&norm)
        }
    })
}

async fn invoke_source_read(
    session: &Arc<crate::session::SessionStore>,
    source_id: &str,
    method: &str,
    input: Value,
    require_search_cap: bool,
) -> Result<Value, String> {
    let sid = source_id.trim();
    if sid.is_empty() {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    let sid_owned = sid.to_string();
    let pkg = tokio::task::spawn_blocking(move || store_arc().get_package(&sid_owned))
        .await
        .map_err(|_| crate::i18n_err::key("error.sourceNotFound"))?
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;
    if require_search_cap && !pkg.manifest.capabilities.search {
        return Err("SRC_UNSUPPORTED".to_string());
    }
    if sid == active_source_id().as_str() {
        let origin = crate::net::base();
        let token = if !origin.is_empty() {
            session.token(sid, &origin).filter(|_| {
                !crate::network_policy::strict_security() || crate::net::trusted_auth_origin(&origin)
            })
        } else {
            None
        };
        return invoke_active_with_interaction(method, input, token, None, false).await;
    }
    let stored_origin = pkg
        .manifest
        .capabilities
        .account
        .then(|| session.stored_origin(sid))
        .flatten();
    let fixed_origin = pkg
        .manifest
        .network
        .origins
        .iter()
        .find(|entry| !super::manifest::is_wildcard_origin(entry))
        .map(|entry| {
            crate::net::normalize_base(entry)
                .unwrap_or_else(|| entry.trim_end_matches('/').to_string())
        });
    let base_override = stored_origin.clone().or(fixed_origin);
    let auth_token = if pkg.manifest.capabilities.account {
        base_override.as_ref().and_then(|origin| {
            let trusted = !crate::network_policy::strict_security()
                || is_origin_in_fixed(&pkg, origin);
            trusted.then(|| session.token(sid, origin)).flatten()
        })
    } else {
        None
    };
    super::runtime::invoke_source_with_ctx(
        store_arc(),
        pkg,
        method,
        input,
        auth_token,
        base_override,
        Some(12),
    )
    .await
}

#[tauri::command]
pub async fn source_video_detail(
    session: tauri::State<'_, Arc<crate::session::SessionStore>>,
    source_id: String,
    id: i64,
) -> Result<Value, String> {
    if id <= 0 {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    invoke_source_read(&session, &source_id, "detail", json!({ "id": id }), false).await
}

#[tauri::command]
pub async fn source_post_detail(
    session: tauri::State<'_, Arc<crate::session::SessionStore>>,
    source_id: String,
    id: i64,
) -> Result<Value, String> {
    if id <= 0 {
        return Err(crate::i18n_err::key("error.sourceNotFound"));
    }
    invoke_source_read(&session, &source_id, "post", json!({ "id": id }), false).await
}

#[tauri::command]
pub async fn source_search(
    session: tauri::State<'_, Arc<crate::session::SessionStore>>,
    source_id: String,
    q: String,
    page: u32,
    size: u32,
    kind: Option<String>,
) -> Result<Value, String> {
    let trimmed = q.trim();
    if trimmed.is_empty() {
        return Ok(json!({ "items": [], "pagination": { "page": 1, "pages": 1, "total": 0 } }));
    }
    let page = page.max(1);
    let size = size.clamp(1, 50);
    invoke_source_read(
        &session,
        &source_id,
        "search",
        json!({ "q": trimmed, "page": page, "size": size, "kind": kind }),
        true,
    )
    .await
}

pub(crate) async fn invoke_active(
    method: &str,
    input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
) -> Result<Value, String> {
    let interactive = matches!(method, "register" | "authSendCode" | "authCaptcha");
    invoke_active_with_interaction(method, input, auth_token, base_override, interactive).await
}

pub(crate) async fn invoke_active_with_interaction(
    method: &str,
    input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
    interactive: bool,
) -> Result<Value, String> {
    let active_epoch = super::runtime::active_source_epoch();
    let store = store_arc();
    let pkg = store
        .active_package()
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotImportedYet"))?;
    super::runtime::invoke_active_source_with_ctx(
        store,
        pkg,
        method,
        input,
        auth_token,
        base_override,
        None,
        active_epoch,
        interactive,
    )
    .await
}

pub(crate) async fn invoke_active_with_fallback(
    method: &str,
    input: Value,
    fallback_method: &str,
    fallback_input: Value,
    auth_token: Option<String>,
    base_override: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<Value, String> {
    let active_epoch = super::runtime::active_source_epoch();
    let store = store_arc();
    let pkg = store
        .active_package()
        .ok_or_else(|| crate::i18n_err::key("error.sourceNotImportedYet"))?;
    super::runtime::invoke_source_with_fallback(
        store,
        pkg,
        method,
        input,
        fallback_method,
        fallback_input,
        auth_token,
        base_override,
        timeout_secs,
        Some(active_epoch),
    )
    .await
}

const MAX_PLAY_QUALITIES: usize = 16;
const MAX_QUALITY_ID_LEN: usize = 48;
const MAX_QUALITY_LABEL_CHARS: usize = 32;
const MAX_QUALITY_BADGE_CHARS: usize = 16;

fn non_empty_str(v: Option<&Value>) -> Option<&Value> {
    v.filter(|x| !x.is_null() && x.as_str().is_some_and(|s| !s.trim().is_empty()))
}

fn is_valid_quality_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_QUALITY_ID_LEN
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn sanitize_quality_text(raw: &str, max_chars: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut count = 0usize;
    for ch in trimmed.chars() {
        if ch.is_control() || ch == '<' || ch == '>' {
            return None;
        }
        count += 1;
        if count > max_chars {
            return None;
        }
    }
    Some(trimmed.to_string())
}

fn positive_u64(v: Option<&Value>) -> Option<u64> {
    let v = v?;
    if let Some(n) = v.as_u64() {
        return (n > 0).then_some(n);
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f >= 1.0 && f <= (u64::MAX as f64) {
            return Some(f.round() as u64);
        }
    }
    None
}

fn is_inline_m3u8_text(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|s| {
        s.trim_start_matches('\u{feff}')
            .trim_start()
            .starts_with("#EXTM3U")
    })
}

fn normalize_play_qualities(raw: &Value) -> Vec<Value> {
    let Some(items) = raw.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len().min(MAX_PLAY_QUALITIES));
    let mut seen_ids: HashSet<String> = HashSet::new();
    for item in items {
        if out.len() >= MAX_PLAY_QUALITIES {
            break;
        }
        let Some(map) = item.as_object() else {
            continue;
        };
        let Some(id) = map
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_quality_id(s))
        else {
            continue;
        };
        let Some(label) = map
            .get("label")
            .and_then(Value::as_str)
            .and_then(|s| sanitize_quality_text(s, MAX_QUALITY_LABEL_CHARS))
        else {
            continue;
        };
        let clean_url = map
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| {
                !u.is_empty()
                    && !u.chars().any(char::is_control)
                    && !crate::media_referer::is_inline_media_url(u)
                    && (u.starts_with("http://") || u.starts_with("https://"))
            })
            .map(str::to_owned);
        let raw_playlist = map
            .get("playlist")
            .filter(|v| is_inline_m3u8_text(Some(v)))
            .cloned();
        if clean_url.is_none() && raw_playlist.is_none() {
            continue;
        }
        if !seen_ids.insert(id.to_string()) {
            continue;
        }
        let mut clean = serde_json::Map::new();
        clean.insert("id".into(), Value::String(id.to_string()));
        clean.insert("label".into(), Value::String(label));
        if let Some(url) = clean_url {
            clean.insert("url".into(), Value::String(url));
        }
        if let Some(playlist) = raw_playlist {
            clean.insert("playlist".into(), playlist);
            if let Some(base) = map
                .get("playlistBaseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
            {
                clean.insert("playlistBaseUrl".into(), Value::String(base.to_string()));
            }
        }
        if let Some(is_auto) = map.get("isAuto").and_then(Value::as_bool) {
            clean.insert("isAuto".into(), Value::Bool(is_auto));
        }
        if let Some(is_default) = map.get("default").and_then(Value::as_bool) {
            clean.insert("default".into(), Value::Bool(is_default));
        }
        if let Some(width) = positive_u64(map.get("width")) {
            clean.insert("width".into(), Value::from(width));
        }
        if let Some(height) = positive_u64(map.get("height")) {
            clean.insert("height".into(), Value::from(height));
        }
        if let Some(bandwidth) = positive_u64(map.get("bandwidth")) {
            clean.insert("bandwidth".into(), Value::from(bandwidth));
        }
        if let Some(badge) = map
            .get("badge")
            .and_then(Value::as_str)
            .and_then(|s| sanitize_quality_text(s, MAX_QUALITY_BADGE_CHARS))
        {
            clean.insert("badge".into(), Value::String(badge));
        }
        out.push(Value::Object(clean));
    }
    out
}

/// Populate missing `video_url`/`streams.main` and `video_url_hevc`/`streams.hevc`
/// from finalized `qualities[]` for full backward compatibility with legacy consumers.
pub(crate) fn backfill_streams_from_qualities(obj: &mut serde_json::Map<String, Value>) {
    let existing_main = non_empty_str(obj.get("video_url"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let need_hevc = non_empty_str(obj.get("video_url_hevc")).is_none();

    let (picked_main, picked_hevc) = {
        let Some(items) = obj.get("qualities").and_then(Value::as_array) else {
            return;
        };
        if items.is_empty() {
            return;
        }
        let playable: Vec<&serde_json::Map<String, Value>> = items
            .iter()
            .filter_map(Value::as_object)
            .filter(|q| non_empty_str(q.get("url")).is_some())
            .collect();
        if playable.is_empty() {
            return;
        }

        let picked_main = if existing_main.is_none() {
            playable
                .iter()
                .copied()
                .find(|q| q.get("default").and_then(Value::as_bool) == Some(true))
                .or_else(|| {
                    playable
                        .iter()
                        .copied()
                        .find(|q| q.get("isAuto").and_then(Value::as_bool) == Some(true))
                })
                .or_else(|| playable.first().copied())
                .and_then(|q| q.get("url"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        } else {
            None
        };

        let effective_main = existing_main.as_deref().or(picked_main.as_deref());
        let picked_hevc = if need_hevc {
            let mut best: Option<(u64, u64, &str)> = None;
            for q in &playable {
                if q.get("isAuto").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                let Some(url) = q.get("url").and_then(Value::as_str) else {
                    continue;
                };
                if effective_main == Some(url) {
                    continue;
                }
                let height = positive_u64(q.get("height")).unwrap_or(0);
                let bw = positive_u64(q.get("bandwidth")).unwrap_or(0);
                let better = match best {
                    None => true,
                    Some((bh, bbw, _)) => (height, bw) > (bh, bbw),
                };
                if better {
                    best = Some((height, bw, url));
                }
            }
            best.map(|(_, _, u)| u.to_owned())
        } else {
            None
        };
        (picked_main, picked_hevc)
    };

    if let Some(url) = picked_main {
        obj.insert("video_url".into(), Value::String(url.clone()));
        if let Some(streams) = obj.get_mut("streams").and_then(Value::as_object_mut) {
            if non_empty_str(streams.get("main")).is_none() {
                streams.insert("main".into(), Value::String(url));
            }
        } else {
            let mut streams = serde_json::Map::new();
            streams.insert("main".into(), Value::String(url));
            obj.insert("streams".into(), Value::Object(streams));
        }
    }

    if let Some(url) = picked_hevc {
        obj.insert("video_url_hevc".into(), Value::String(url.clone()));
        if let Some(streams) = obj.get_mut("streams").and_then(Value::as_object_mut) {
            if non_empty_str(streams.get("hevc")).is_none() {
                streams.insert("hevc".into(), Value::String(url));
            }
        } else {
            let mut streams = serde_json::Map::new();
            streams.insert("hevc".into(), Value::String(url));
            obj.insert("streams".into(), Value::Object(streams));
        }
    }
}

/// Shared play-info normalizer used by plugin `playback`.
pub(crate) fn normalize_play_info(info: &mut Value) {
    let Some(obj) = info.as_object_mut() else { return };
    for (field, key) in [("video_url", "main"), ("video_url_hevc", "hevc")] {
        let url = obj
            .get("streams")
            .and_then(|st| st.get(key))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        if let Some(url) = url {
            if non_empty_str(obj.get(field)).is_none() {
                obj.insert(field.into(), json!(url));
            }
        }
    }
    let mut has_pending_inline_quality = false;
    if let Some(raw_qualities) = obj.remove("qualities") {
        let normalized = normalize_play_qualities(&raw_qualities);
        has_pending_inline_quality = normalized.iter().any(|q| {
            q.as_object()
                .is_some_and(|m| m.contains_key("playlist"))
        });
        if !normalized.is_empty() {
            obj.insert("qualities".into(), Value::Array(normalized));
        }
    }
    let has_pending_inline_top =
        is_inline_m3u8_text(obj.get("playlist")) || is_inline_m3u8_text(obj.get("playlistHevc"));
    if !has_pending_inline_quality && !has_pending_inline_top {
        backfill_streams_from_qualities(obj);
    }
    if !has_pending_inline_quality
        && !is_inline_m3u8_text(obj.get("playlist"))
        && non_empty_str(obj.get("video_url")).is_none()
    {
        if let Some(hevc) = non_empty_str(obj.get("video_url_hevc")).cloned() {
            obj.insert("video_url".into(), hevc);
        }
    }
    if obj.get("isLive").is_none() {
        if let Some(live) = obj.get("is_live").and_then(Value::as_bool) {
            obj.insert("isLive".into(), Value::Bool(live));
        }
    }
    if let Some(clean_headers) = obj
        .remove("headers")
        .and_then(|raw| crate::media_referer::sanitize_play_headers_json(&raw))
    {
        obj.insert("headers".into(), clean_headers);
    }
    if let Some(raw_danmaku) = obj.remove("danmaku") {
        let sanitized = match raw_danmaku {
            Value::String(s) => {
                let trimmed = s.trim();
                if trimmed.starts_with("https://") {
                    Some(Value::String(trimmed.to_string()))
                } else {
                    None
                }
            }
            Value::Array(items) if !items.is_empty() => Some(Value::Array(items)),
            Value::Object(mut dmap) => {
                let valid_url = dmap
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|u| u.starts_with("https://"))
                    .map(|u| Value::String(u.to_string()));
                if let Some(u) = valid_url {
                    dmap.insert("url".into(), u);
                    if let Some(h) = dmap
                        .remove("headers")
                        .and_then(|raw| crate::media_referer::sanitize_play_headers_json(&raw))
                    {
                        dmap.insert("headers".into(), h);
                    }
                    Some(Value::Object(dmap))
                } else if dmap
                    .get("items")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
                {
                    Some(Value::Object(dmap))
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(clean) = sanitized {
            obj.insert("danmaku".into(), clean);
        }
    }
}

#[cfg(test)]
pub(crate) fn has_play_url(info: &Value) -> bool {
    non_empty_str(info.get("video_url")).is_some()
        || non_empty_str(info.get("video_url_hevc")).is_some()
        || is_inline_m3u8_text(info.get("playlist"))
        || is_inline_m3u8_text(info.get("playlistHevc"))
        || info
            .get("qualities")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|q| {
                    q.as_object().is_some_and(|m| {
                        non_empty_str(m.get("url")).is_some()
                            || is_inline_m3u8_text(m.get("playlist"))
                    })
                })
            })
}
