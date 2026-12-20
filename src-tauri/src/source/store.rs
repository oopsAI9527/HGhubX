//! Atomic on-disk store for installed source packages, rollback versions, and per-source KV state.

use super::manifest::{
    is_safe_id, is_wildcard_origin, parse_hls_unwrap, parse_image_decrypt, parse_image_headers,
    semver_gt, HlsUnwrapSpec, ImageDecryptSpec, ImageHeadersPolicy, SourceAccountConfig,
    SourceCapabilities, SourceCatalogConfig, SourceLinksConfig, SourcePackage,
};
use super::verify::SignatureInfo;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const DEMO_OFFLINE_SOURCE_ID: &str = "com.hghubx.demo-offline";

#[derive(Debug, Clone)]
pub struct CatalogSourceRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub code_sha256: String,
    pub active: bool,
    pub is_demo: bool,
}

pub(crate) fn code_sha256_hex(code: &str) -> String {
    let d = digest(&SHA256, code.as_bytes());
    let mut out = String::with_capacity(d.as_ref().len() * 2);
    for b in d.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const KV_FLUSH_DEBOUNCE: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSourceSummary {
    pub id: String,
    pub name: String,
    pub version: String,
    pub previous_version: Option<String>,
    pub description: String,
    pub author: String,
    pub api_version: String,
    pub runtime_kind: String,
    pub origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_aspect: Option<String>,
    pub capabilities: SourceCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<SourceCatalogConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<SourceLinksConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<SourceAccountConfig>,
    pub update_urls: Vec<String>,
    pub signature: SignatureInfo,
    pub installed_at: u64,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceStateSnapshot {
    pub active_source_id: Option<String>,
    pub allow_untrusted: bool,
    pub sources: Vec<InstalledSourceSummary>,
}

fn default_allow_untrusted() -> bool {
    true
}

const ACTIVE_SOURCE_FILE: &str = "active.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveSourceFile {
    active_source_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RegistryFile {
    active_source_id: Option<String>,
    #[serde(default = "default_allow_untrusted")]
    allow_untrusted: bool,
    records: HashMap<String, StoredRecord>,
}

impl Default for RegistryFile {
    fn default() -> Self {
        Self {
            active_source_id: None,
            allow_untrusted: true,
            records: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredRecord {
    id: String,
    name: String,
    version: String,
    previous_version: Option<String>,
    description: String,
    author: String,
    api_version: String,
    runtime_kind: String,
    origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    network_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cover_aspect: Option<String>,
    capabilities: SourceCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    catalog: Option<SourceCatalogConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    links: Option<SourceLinksConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account: Option<SourceAccountConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    code_sha256: Option<String>,
    update_urls: Vec<String>,
    signature: SignatureInfo,
    installed_at: u64,
}

/// Pre-parsed media header/decrypt policy for any installed source (active or inactive).
#[derive(Clone)]
pub struct SourceMediaPolicy {
    pub image_decrypt: Option<ImageDecryptSpec>,
    pub image_headers: Option<ImageHeadersPolicy>,
    pub default_origin: String,
}

impl SourceMediaPolicy {
    fn from_package(package: &SourcePackage) -> Self {
        let media = package.manifest.media.as_ref();
        let image_decrypt = media
            .and_then(|m| m.image_decrypt.as_ref())
            .and_then(|cfg| parse_image_decrypt(cfg).ok());
        let image_headers = media
            .and_then(|m| parse_image_headers(m, &package.manifest.network).ok().flatten());
        let default_origin = package
            .manifest
            .network
            .origins
            .iter()
            .find(|o| !is_wildcard_origin(o))
            .cloned()
            .unwrap_or_default();
        Self {
            image_decrypt,
            image_headers,
            default_origin,
        }
    }
}

/// Pre-parsed, immutable hot snapshot of the active source package so `/img`, `/hls`, `/seg`,
/// and routing checks avoid re-locking/cloning registry strings or re-parsing manifest policies.
pub struct ActiveSourceSnapshot {
    pub package: Arc<SourcePackage>,
    pub image_decrypt: Option<ImageDecryptSpec>,
    pub image_headers: Option<ImageHeadersPolicy>,
    pub hls_unwrap: Option<HlsUnwrapSpec>,
    pub fixed_origins: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub default_origin: String,
}

impl ActiveSourceSnapshot {
    fn from_package(package: Arc<SourcePackage>) -> Self {
        let policy = SourceMediaPolicy::from_package(&package);
        let media = package.manifest.media.as_ref();
        let hls_unwrap = media
            .and_then(|m| m.hls_unwrap.as_ref())
            .and_then(|cfg| parse_hls_unwrap(cfg).ok());
        let fixed_origins: Vec<String> = package
            .manifest
            .network
            .origins
            .iter()
            .filter(|o| !is_wildcard_origin(o))
            .cloned()
            .collect();
        let mut allowed_origins = package.manifest.network.origins.clone();
        allowed_origins.extend(package.manifest.network.publish_origins.iter().cloned());
        Self {
            package,
            image_decrypt: policy.image_decrypt,
            image_headers: policy.image_headers,
            hls_unwrap,
            fixed_origins,
            allowed_origins,
            default_origin: policy.default_origin,
        }
    }
}

struct Inner {
    root: Option<PathBuf>,
    registry: RegistryFile,
    /// In-memory cache of loaded packages keyed by `(id, version)` (lazy-loaded on demand when bound).
    packages: HashMap<(String, String), Arc<SourcePackage>>,
    /// Cached per-source image media policy keyed by `(id, version)` for cross-source `/img` loading.
    media_policies: HashMap<(String, String), Arc<SourceMediaPolicy>>,
    /// Pre-parsed active source snapshot updated on bind/install/activate/rollback/remove.
    active_snapshot: Option<Arc<ActiveSourceSnapshot>>,
    /// Per-source isolated key-value storage.
    kv: HashMap<String, HashMap<String, String>>,
    /// Source IDs whose `state.json` has already been loaded from disk.
    kv_loaded: HashSet<String>,
    /// Monotonic dirty sequence per source ID awaiting debounced disk flush.
    kv_dirty: HashMap<String, u64>,
    /// Source IDs with an active debounced flush task scheduled.
    kv_flush_scheduled: HashSet<String>,
    kv_seq: u64,
}

struct StoreState {
    inner: RwLock<Inner>,
    /// Serializes KV disk writes and source directory removal.
    /// Lock ordering invariant: always acquire `kv_io_lock` BEFORE `inner`.
    kv_io_lock: Mutex<()>,
}

pub struct SourceStore {
    state: Arc<StoreState>,
}

fn unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
    }
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{seq}"));
    fs::write(&tmp, bytes).map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        crate::i18n_err::fmt1("error.sourceStoreIoFailed", e)
    })
}

fn read_package_from_disk(root: &Path, id: &str, ver: &str) -> Option<Arc<SourcePackage>> {
    let pkg_path = root.join(id).join("releases").join(ver).join("package.json");
    let bytes = fs::read(&pkg_path).ok()?;
    let pkg = serde_json::from_slice::<SourcePackage>(&bytes).ok()?;
    let _ = pkg.code_sha256();
    Some(Arc::new(pkg))
}

fn read_kv_from_disk(root: &Path, id: &str) -> Option<HashMap<String, String>> {
    let kv_path = root.join(id).join("state.json");
    let bytes = fs::read(&kv_path).ok()?;
    serde_json::from_slice::<HashMap<String, String>>(&bytes).ok()
}

fn flush_one_kv(state: &StoreState, source_id: &str) -> Result<bool, String> {
    let _io_guard = state.kv_io_lock.lock().unwrap_or_else(|e| e.into_inner());
    let snapshot = {
        let g = state.inner.read().unwrap_or_else(|e| e.into_inner());
        let Some(&seq) = g.kv_dirty.get(source_id) else {
            drop(g);
            let mut w = state.inner.write().unwrap_or_else(|e| e.into_inner());
            w.kv_flush_scheduled.remove(source_id);
            return Ok(false);
        };
        g.root.as_ref().map(|root| {
            let bytes = g
                .kv
                .get(source_id)
                .map(serde_json::to_vec)
                .unwrap_or_else(|| Ok(b"{}".to_vec()));
            (seq, root.join(source_id).join("state.json"), bytes)
        })
    };
    let Some((seq, path, bytes_res)) = snapshot else {
        let mut w = state.inner.write().unwrap_or_else(|e| e.into_inner());
        w.kv_dirty.remove(source_id);
        w.kv_flush_scheduled.remove(source_id);
        return Ok(false);
    };
    let write_res = bytes_res
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))
        .and_then(|bytes| write_atomic(&path, &bytes));
    let mut w = state.inner.write().unwrap_or_else(|e| e.into_inner());
    match write_res {
        Ok(()) => {
            if w.kv_dirty.get(source_id) == Some(&seq) {
                w.kv_dirty.remove(source_id);
                w.kv_flush_scheduled.remove(source_id);
                Ok(false)
            } else if w.kv_dirty.contains_key(source_id) {
                Ok(true)
            } else {
                w.kv_flush_scheduled.remove(source_id);
                Ok(false)
            }
        }
        Err(e) => {
            w.kv_flush_scheduled.remove(source_id);
            Err(e)
        }
    }
}

impl SourceStore {
    pub fn new() -> Self {
        Self {
            state: Arc::new(StoreState {
                inner: RwLock::new(Inner {
                    root: None,
                    registry: RegistryFile::default(),
                    packages: HashMap::new(),
                    media_policies: HashMap::new(),
                    active_snapshot: None,
                    kv: HashMap::new(),
                    kv_loaded: HashSet::new(),
                    kv_dirty: HashMap::new(),
                    kv_flush_scheduled: HashSet::new(),
                    kv_seq: 0,
                }),
                kv_io_lock: Mutex::new(()),
            }),
        }
    }

    pub fn bind(&self, app_data_dir: &Path) {
        let root = app_data_dir.join("sources");
        let _ = fs::create_dir_all(&root);
        let reg_path = root.join("registry.json");
        let mut registry: RegistryFile = fs::read(&reg_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        if let Ok(raw_active) = fs::read(root.join(ACTIVE_SOURCE_FILE)) {
            if let Ok(active_file) = serde_json::from_slice::<ActiveSourceFile>(&raw_active) {
                let valid = active_file
                    .active_source_id
                    .as_deref()
                    .is_none_or(|id| registry.records.contains_key(id));
                if valid {
                    registry.active_source_id = active_file.active_source_id;
                }
            }
        }

        // Eagerly load ONLY the active source's current release and KV; inactive sources and
        // rollback versions are lazy-loaded on demand to keep multi-source cold start fast.
        let mut packages = HashMap::new();
        let mut kv = HashMap::new();
        let mut kv_loaded = HashSet::new();
        if let Some(active_id) = registry.active_source_id.clone() {
            if let Some(rec) = registry.records.get_mut(&active_id) {
                if let Some(pkg) = read_package_from_disk(&root, &rec.id, &rec.version) {
                    if rec.account.is_none() && pkg.manifest.account.is_some() {
                        rec.account = pkg.manifest.account.clone();
                    }
                    if rec.cover_aspect.is_none() {
                        rec.cover_aspect = pkg
                            .manifest
                            .media
                            .as_ref()
                            .and_then(|m| m.normalized_cover_aspect())
                            .map(str::to_string);
                    }
                    if rec.code_sha256.is_none() {
                        rec.code_sha256 = Some(pkg.code_sha256().to_string());
                    }
                    packages.insert((rec.id.clone(), rec.version.clone()), pkg);
                }
                if let Some(map) = read_kv_from_disk(&root, &rec.id) {
                    kv.insert(rec.id.clone(), map);
                }
                kv_loaded.insert(rec.id.clone());
            }
        }

        let _io_guard = self.state.kv_io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        g.root = Some(root);
        g.registry = registry;
        g.packages = packages;
        g.media_policies.clear();
        Self::refresh_active_snapshot(&mut g);
        g.kv = kv;
        g.kv_loaded = kv_loaded;
        g.kv_dirty.clear();
        g.kv_flush_scheduled.clear();
    }

    fn refresh_active_snapshot(g: &mut Inner) {
        g.active_snapshot = g
            .registry
            .active_source_id
            .as_ref()
            .and_then(|id| g.registry.records.get(id))
            .and_then(|rec| g.packages.get(&(rec.id.clone(), rec.version.clone())))
            .map(|pkg| Arc::new(ActiveSourceSnapshot::from_package(Arc::clone(pkg))));
    }

    fn save_active_source_id(inner: &Inner) -> Result<(), String> {
        let Some(root) = &inner.root else { return Ok(()) };
        let payload = ActiveSourceFile {
            active_source_id: inner.registry.active_source_id.clone(),
        };
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
        write_atomic(&root.join(ACTIVE_SOURCE_FILE), &bytes)
    }

    fn save_registry(inner: &Inner) -> Result<(), String> {
        let Some(root) = &inner.root else { return Ok(()) };
        let bytes = serde_json::to_vec(&inner.registry)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
        write_atomic(&root.join("registry.json"), &bytes)?;
        Self::save_active_source_id(inner)
    }

    fn save_package_file_at(root: &Path, pkg: &SourcePackage) -> Result<(), String> {
        let path = root
            .join(&pkg.manifest.id)
            .join("releases")
            .join(&pkg.manifest.version)
            .join("package.json");
        let bytes = serde_json::to_vec(pkg)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))?;
        write_atomic(&path, &bytes)
    }

    fn save_package_file(inner: &Inner, pkg: &SourcePackage) -> Result<(), String> {
        let Some(root) = &inner.root else { return Ok(()) };
        Self::save_package_file_at(root, pkg)
    }

    fn summary_of(rec: &StoredRecord, active_id: Option<&str>) -> InstalledSourceSummary {
        InstalledSourceSummary {
            id: rec.id.clone(),
            name: rec.name.clone(),
            version: rec.version.clone(),
            previous_version: rec.previous_version.clone(),
            description: rec.description.clone(),
            author: rec.author.clone(),
            api_version: rec.api_version.clone(),
            runtime_kind: rec.runtime_kind.clone(),
            origins: rec.origins.clone(),
            network_mode: rec.network_mode.clone(),
            cover_aspect: rec.cover_aspect.clone(),
            capabilities: rec.capabilities.clone(),
            catalog: rec.catalog.clone(),
            links: rec.links.clone(),
            account: rec.account.clone(),
            update_urls: rec.update_urls.clone(),
            signature: rec.signature.clone(),
            installed_at: rec.installed_at,
            active: active_id == Some(rec.id.as_str()),
        }
    }

    pub fn snapshot(&self) -> SourceStateSnapshot {
        let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
        let active = g.registry.active_source_id.as_deref();
        let mut sources: Vec<InstalledSourceSummary> = g
            .registry
            .records
            .values()
            .map(|r| Self::summary_of(r, active))
            .collect();
        sources.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| a.name.cmp(&b.name)));
        SourceStateSnapshot {
            active_source_id: g.registry.active_source_id.clone(),
            allow_untrusted: g.registry.allow_untrusted,
            sources,
        }
    }

    pub fn allow_untrusted(&self) -> bool {
        self.state
            .inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .registry
            .allow_untrusted
    }

    pub fn set_allow_untrusted(&self, allow: bool) -> Result<SourceStateSnapshot, String> {
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        g.registry.allow_untrusted = allow;
        Self::save_registry(&g)?;
        drop(g);
        Ok(self.snapshot())
    }

    fn load_or_get_package(&self, id: &str, version: &str) -> Option<Arc<SourcePackage>> {
        let root = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            if let Some(pkg) = g.packages.get(&(id.to_string(), version.to_string())) {
                return Some(Arc::clone(pkg));
            }
            g.root.clone()?
        };
        let loaded = read_package_from_disk(&root, id, version)?;
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        if g.root.as_deref() == Some(root.as_path()) && g.registry.records.contains_key(id) {
            let entry = g
                .packages
                .entry((id.to_string(), version.to_string()))
                .or_insert_with(|| Arc::clone(&loaded));
            return Some(Arc::clone(entry));
        }
        Some(loaded)
    }

    pub fn active_snapshot(&self) -> Option<Arc<ActiveSourceSnapshot>> {
        let (id, ver) = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ref snap) = g.active_snapshot {
                return Some(Arc::clone(snap));
            }
            let id = g.registry.active_source_id.as_ref()?;
            let rec = g.registry.records.get(id)?;
            (id.clone(), rec.version.clone())
        };
        let pkg = self.load_or_get_package(&id, &ver)?;
        let snap = Arc::new(ActiveSourceSnapshot::from_package(pkg));
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        if g.registry.active_source_id.as_deref() == Some(id.as_str())
            && g.registry
                .records
                .get(&id)
                .is_some_and(|r| r.version == ver)
        {
            if let Some(ref existing) = g.active_snapshot {
                return Some(Arc::clone(existing));
            }
            g.active_snapshot = Some(Arc::clone(&snap));
        }
        Some(snap)
    }

    pub fn active_package(&self) -> Option<Arc<SourcePackage>> {
        self.active_snapshot().map(|s| Arc::clone(&s.package))
    }

    pub fn media_policy_for(&self, id: &str) -> Option<Arc<SourceMediaPolicy>> {
        let ver = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ref snap) = g.active_snapshot {
                if snap.package.manifest.id == id {
                    return Some(Arc::new(SourceMediaPolicy {
                        image_decrypt: snap.image_decrypt.clone(),
                        image_headers: snap.image_headers.clone(),
                        default_origin: snap.default_origin.clone(),
                    }));
                }
            }
            let rec = g.registry.records.get(id)?;
            if let Some(cached) = g.media_policies.get(&(rec.id.clone(), rec.version.clone())) {
                return Some(Arc::clone(cached));
            }
            rec.version.clone()
        };
        let pkg = self.load_or_get_package(id, &ver)?;
        let policy = Arc::new(SourceMediaPolicy::from_package(&pkg));
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        if g.registry.records.get(id).is_some_and(|r| r.version == ver) {
            let entry = g
                .media_policies
                .entry((id.to_string(), ver))
                .or_insert_with(|| Arc::clone(&policy));
            return Some(Arc::clone(entry));
        }
        Some(policy)
    }

    pub fn get_package(&self, id: &str) -> Option<Arc<SourcePackage>> {
        let ver = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            let rec = g.registry.records.get(id)?;
            if let Some(pkg) = g.packages.get(&(rec.id.clone(), rec.version.clone())) {
                return Some(Arc::clone(pkg));
            }
            rec.version.clone()
        };
        self.load_or_get_package(id, &ver)
    }

    pub fn get_package_raw(&self, id: &str) -> Option<String> {
        let pkg = self.get_package(id)?;
        serde_json::to_string(pkg.as_ref()).ok()
    }

    /// Read raw JSON bytes for a batch of source IDs without populating `g.packages` RAM cache
    /// or deserializing inactive packages from disk. Runs disk reads in parallel for large batches.
    pub fn read_package_json_bytes_for_share<F>(
        &self,
        ids: &[String],
        on_progress: F,
    ) -> Result<Vec<Vec<u8>>, String>
    where
        F: Fn(usize, usize, u8) + Sync,
    {
        enum ShareSlot {
            InMemory(Arc<SourcePackage>),
            Disk(PathBuf),
        }

        let plan: Vec<ShareSlot> = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            let mut out = Vec::with_capacity(ids.len());
            for id in ids {
                let rec = g
                    .registry
                    .records
                    .get(id)
                    .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;
                if let Some(pkg) = g.packages.get(&(rec.id.clone(), rec.version.clone())) {
                    out.push(ShareSlot::InMemory(Arc::clone(pkg)));
                } else if let Some(root) = &g.root {
                    out.push(ShareSlot::Disk(
                        root.join(&rec.id)
                            .join("releases")
                            .join(&rec.version)
                            .join("package.json"),
                    ));
                } else {
                    return Err(crate::i18n_err::key("error.sourceNotFound"));
                }
            }
            out
        };

        fn trim_json_bytes(raw: &[u8]) -> Option<&[u8]> {
            let no_bom = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
            let start = no_bom.iter().position(|b| !b.is_ascii_whitespace())?;
            let end = no_bom.iter().rposition(|b| !b.is_ascii_whitespace())?;
            let trimmed = &no_bom[start..=end];
            if trimmed.first() == Some(&b'{')
                && trimmed.last() == Some(&b'}')
                && std::str::from_utf8(trimmed).is_ok()
            {
                Some(trimmed)
            } else {
                None
            }
        }

        fn read_slot(slot: &ShareSlot) -> Result<Vec<u8>, String> {
            match slot {
                ShareSlot::InMemory(pkg) => {
                    let bytes = serde_json::to_vec(pkg.as_ref())
                        .map_err(|e| crate::i18n_err::fmt1("error.sourceSerializeFailed", e))?;
                    if bytes.len() > super::manifest::MAX_PACKAGE_JSON_BYTES {
                        return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
                    }
                    Ok(bytes)
                }
                ShareSlot::Disk(path) => {
                    let raw = fs::read(path)
                        .map_err(|_| crate::i18n_err::key("error.sourceNotFound"))?;
                    let trimmed = trim_json_bytes(&raw)
                        .ok_or_else(|| crate::i18n_err::key("error.sourceInvalidJson"))?;
                    if trimmed.len() > super::manifest::MAX_PACKAGE_JSON_BYTES {
                        return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
                    }
                    Ok(trimmed.to_vec())
                }
            }
        }

        let total = plan.len();
        on_progress(0, total, 2);
        if total < 16 {
            let mut out = Vec::with_capacity(total);
            for (idx, slot) in plan.iter().enumerate() {
                out.push(read_slot(slot)?);
                let done = idx + 1;
                let pct = 2 + ((done * 13) / total.max(1)) as u8;
                on_progress(done, total, pct);
            }
            return Ok(out);
        }

        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8)
            .min(total);
        let next_idx = std::sync::atomic::AtomicUsize::new(0);
        let done_count = std::sync::atomic::AtomicUsize::new(0);
        let step = (total / 20).max(1);
        type RawSlot = Option<Result<Vec<u8>, String>>;
        let slots: Mutex<Vec<RawSlot>> = Mutex::new(vec![None; total]);

        std::thread::scope(|scope| {
            for _ in 0..workers {
                let plan_ref = &plan;
                let next_ref = &next_idx;
                let done_ref = &done_count;
                let slots_ref = &slots;
                let prog_ref = &on_progress;
                scope.spawn(move || loop {
                    let idx = next_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if idx >= plan_ref.len() {
                        break;
                    }
                    let res = read_slot(&plan_ref[idx]);
                    if let Ok(mut guard) = slots_ref.lock() {
                        guard[idx] = Some(res);
                    }
                    let done = done_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                    if done == total || done % step == 0 {
                        let pct = 2 + ((done * 13) / total) as u8;
                        prog_ref(done, total, pct);
                    }
                });
            }
        });

        let mut out = Vec::with_capacity(total);
        for slot in slots.into_inner().unwrap_or_else(|e| e.into_inner()) {
            out.push(slot.unwrap_or_else(|| Err(crate::i18n_err::key("error.sourceNotFound")))?);
        }
        Ok(out)
    }

    pub fn catalog_records(&self) -> Vec<CatalogSourceRecord> {
        struct PendingEntry {
            id: String,
            name: String,
            version: String,
            active: bool,
            sha: Option<String>,
            disk_path: Option<PathBuf>,
        }

        let entries: Vec<PendingEntry> = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            let active_id = g.registry.active_source_id.as_deref();
            g.registry
                .records
                .values()
                .map(|rec| {
                    let sha = rec.code_sha256.clone().or_else(|| {
                        g.packages
                            .get(&(rec.id.clone(), rec.version.clone()))
                            .map(|pkg| pkg.code_sha256().to_string())
                    });
                    let disk_path = if sha.is_none() {
                        g.root.as_ref().map(|root| {
                            root.join(&rec.id)
                                .join("releases")
                                .join(&rec.version)
                                .join("package.json")
                        })
                    } else {
                        None
                    };
                    PendingEntry {
                        id: rec.id.clone(),
                        name: rec.name.clone(),
                        version: rec.version.clone(),
                        active: active_id == Some(rec.id.as_str()),
                        sha,
                        disk_path,
                    }
                })
                .collect()
        };

        let missing: Vec<(usize, PathBuf)> = entries
            .iter()
            .enumerate()
            .filter_map(|(idx, e)| e.disk_path.as_ref().map(|p| (idx, p.clone())))
            .collect();

        let resolved_missing: Vec<(usize, Option<String>)> = if missing.is_empty() {
            Vec::new()
        } else {
            let read_sha = |path: &Path| -> Option<String> {
                let bytes = fs::read(path).ok()?;
                let pkg = serde_json::from_slice::<SourcePackage>(&bytes).ok()?;
                Some(pkg.code_sha256().to_string())
            };
            let load_all = || -> Vec<(usize, Option<String>)> {
                if missing.len() < 8 {
                    return missing
                        .iter()
                        .map(|(idx, path)| (*idx, read_sha(path)))
                        .collect();
                }
                let workers = std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .clamp(2, 8)
                    .min(missing.len());
                let next_idx = std::sync::atomic::AtomicUsize::new(0);
                let slots: Mutex<Vec<Option<String>>> = Mutex::new(vec![None; missing.len()]);
                std::thread::scope(|scope| {
                    for _ in 0..workers {
                        let missing_ref = &missing;
                        let next_ref = &next_idx;
                        let slots_ref = &slots;
                        scope.spawn(move || loop {
                            let i = next_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            if i >= missing_ref.len() {
                                break;
                            }
                            let sha = read_sha(&missing_ref[i].1);
                            if let Ok(mut guard) = slots_ref.lock() {
                                guard[i] = sha;
                            }
                        });
                    }
                });
                slots
                    .into_inner()
                    .unwrap_or_else(|e| e.into_inner())
                    .into_iter()
                    .enumerate()
                    .map(|(i, sha)| (missing[i].0, sha))
                    .collect()
            };
            let on_multi_thread_tokio = tokio::runtime::Handle::try_current()
                .ok()
                .is_some_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread);
            if on_multi_thread_tokio {
                tokio::task::block_in_place(load_all)
            } else {
                load_all()
            }
        };

        let mut entries = entries;
        if !resolved_missing.is_empty() {
            let mut backfills: Vec<(String, String, String)> = Vec::new();
            for (idx, sha_opt) in resolved_missing {
                if let Some(sha) = sha_opt {
                    entries[idx].sha = Some(sha.clone());
                    backfills.push((
                        entries[idx].id.clone(),
                        entries[idx].version.clone(),
                        sha,
                    ));
                }
            }
            if !backfills.is_empty() {
                let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
                for (id, version, sha) in backfills {
                    if let Some(rec) = g.registry.records.get_mut(&id) {
                        if rec.version == version && rec.code_sha256.is_none() {
                            rec.code_sha256 = Some(sha);
                        }
                    }
                }
            }
        }

        let mut items: Vec<CatalogSourceRecord> = entries
            .into_iter()
            .filter_map(|e| {
                let code_sha256 = e.sha?;
                let is_demo = e.id == DEMO_OFFLINE_SOURCE_ID;
                Some(CatalogSourceRecord {
                    id: e.id,
                    name: e.name,
                    version: e.version,
                    code_sha256,
                    active: e.active,
                    is_demo,
                })
            })
            .collect();
        items.sort_by(|a, b| b.active.cmp(&a.active).then_with(|| a.name.cmp(&b.name)));
        items
    }

    pub fn install(
        &self,
        pkg: impl Into<Arc<SourcePackage>>,
        signature: SignatureInfo,
        activate_if_none: bool,
    ) -> Result<InstalledSourceSummary, String> {
        let pkg = pkg.into();
        let _ = pkg.code_sha256();
        let id = pkg.manifest.id.clone();
        if !is_safe_id(&id) {
            return Err(crate::i18n_err::key("error.sourceInvalidId"));
        }
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        let existing_rec = g.registry.records.get(&id);
        let prev_ver = existing_rec.and_then(|old| {
            if old.version != pkg.manifest.version {
                Some(old.version.clone())
            } else {
                old.previous_version.clone()
            }
        });
        let now = unix_secs();
        let installed_at = existing_rec.map_or(now, |old| now.max(old.installed_at.saturating_add(1)));

        // Write new release atomically BEFORE mutating registry so failed writes leave old version intact.
        Self::save_package_file(&g, &pkg)?;

        let rec = StoredRecord {
            id: id.clone(),
            name: pkg.manifest.name.trim().to_string(),
            version: pkg.manifest.version.clone(),
            previous_version: prev_ver,
            description: pkg.manifest.description.clone(),
            author: pkg.manifest.author.clone(),
            api_version: pkg.manifest.api_version.clone(),
            runtime_kind: pkg.manifest.runtime.kind.clone(),
            origins: pkg.manifest.network.origins.clone(),
            network_mode: pkg.manifest.network.normalized_mode().map(str::to_string),
            cover_aspect: pkg
                .manifest
                .media
                .as_ref()
                .and_then(|m| m.normalized_cover_aspect())
                .map(str::to_string),
            capabilities: pkg.manifest.capabilities.clone(),
            catalog: pkg.manifest.catalog.clone(),
            links: pkg.manifest.links.clone(),
            account: pkg.manifest.account.clone(),
            code_sha256: Some(pkg.code_sha256().to_string()),
            update_urls: pkg.update_urls.clone(),
            signature,
            installed_at,
        };

        g.media_policies.retain(|(k, _), _| k != &id);
        g.packages.insert((id.clone(), pkg.manifest.version.clone()), pkg);
        g.registry.records.insert(id.clone(), rec.clone());
        if activate_if_none && g.registry.active_source_id.is_none() {
            // Keep active source unset until user explicitly activates, unless caller opts in.
            g.registry.active_source_id = Some(id.clone());
        }
        Self::refresh_active_snapshot(&mut g);
        Self::save_registry(&g)?;
        let active_id = g.registry.active_source_id.clone();
        Ok(Self::summary_of(&rec, active_id.as_deref()))
    }

    /// Install a batch of validated packages: writes `package.json` files outside the store lock
    /// (in parallel for large batches), retains only the active source in RAM, and persists
    /// `registry.json` once atomically at the end.
    pub fn install_many(
        &self,
        entries: Vec<(Arc<SourcePackage>, SignatureInfo)>,
        activate_first: bool,
    ) -> Result<Vec<(String, Result<InstalledSourceSummary, String>)>, String> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let root: Option<PathBuf> = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            g.root.clone()
        };

        let total = entries.len();
        let write_one = |entry: &(Arc<SourcePackage>, SignatureInfo)| -> Result<(), String> {
            let (pkg, _) = entry;
            if !is_safe_id(&pkg.manifest.id) {
                return Err(crate::i18n_err::key("error.sourceInvalidId"));
            }
            let _ = pkg.code_sha256();
            if let Some(ref root_dir) = root {
                Self::save_package_file_at(root_dir, pkg)?;
            }
            Ok(())
        };

        let write_results: Vec<Result<(), String>> = if total >= 8 && root.is_some() {
            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .clamp(2, 8)
                .min(total);
            let next_idx = std::sync::atomic::AtomicUsize::new(0);
            type WriteSlot = Option<Result<(), String>>;
            let slots: Mutex<Vec<WriteSlot>> = Mutex::new(vec![None; total]);
            std::thread::scope(|scope| {
                for _ in 0..workers {
                    let entries_ref = &entries;
                    let next_ref = &next_idx;
                    let slots_ref = &slots;
                    let write_ref = &write_one;
                    scope.spawn(move || loop {
                        let idx = next_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if idx >= entries_ref.len() {
                            break;
                        }
                        let res = write_ref(&entries_ref[idx]);
                        if let Ok(mut guard) = slots_ref.lock() {
                            guard[idx] = Some(res);
                        }
                    });
                }
            });
            slots
                .into_inner()
                .unwrap_or_else(|e| e.into_inner())
                .into_iter()
                .map(|s| s.unwrap_or(Ok(())))
                .collect()
        } else {
            entries.iter().map(write_one).collect()
        };

        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut results: Vec<(String, Result<StoredRecord, String>)> = Vec::with_capacity(total);
        let mut installed_any = false;
        let mut activated_pkg: Option<Arc<SourcePackage>> = None;
        let mut activated_id: Option<String> = None;

        for ((pkg, signature), write_res) in entries.into_iter().zip(write_results) {
            let id = pkg.manifest.id.clone();
            if let Err(err) = write_res {
                results.push((id, Err(err)));
                continue;
            }
            let existing_rec = g.registry.records.get(&id);
            let prev_ver = existing_rec.and_then(|old| {
                if old.version != pkg.manifest.version {
                    Some(old.version.clone())
                } else {
                    old.previous_version.clone()
                }
            });
            let now = unix_secs();
            let installed_at = existing_rec.map_or(now, |old| now.max(old.installed_at.saturating_add(1)));
            let rec = StoredRecord {
                id: id.clone(),
                name: pkg.manifest.name.trim().to_string(),
                version: pkg.manifest.version.clone(),
                previous_version: prev_ver,
                description: pkg.manifest.description.clone(),
                author: pkg.manifest.author.clone(),
                api_version: pkg.manifest.api_version.clone(),
                runtime_kind: pkg.manifest.runtime.kind.clone(),
                origins: pkg.manifest.network.origins.clone(),
                network_mode: pkg.manifest.network.normalized_mode().map(str::to_string),
                cover_aspect: pkg
                    .manifest
                    .media
                    .as_ref()
                    .and_then(|m| m.normalized_cover_aspect())
                    .map(str::to_string),
                capabilities: pkg.manifest.capabilities.clone(),
                catalog: pkg.manifest.catalog.clone(),
                links: pkg.manifest.links.clone(),
                account: pkg.manifest.account.clone(),
                code_sha256: Some(pkg.code_sha256().to_string()),
                update_urls: pkg.update_urls.clone(),
                signature,
                installed_at,
            };
            // Drop any stale cached release for this id; keep only active package resident in RAM
            // (or all packages when running in-memory without a disk root, e.g. unit tests).
            g.media_policies.retain(|(k, _), _| k != &id);
            if g.root.is_some() {
                g.packages.retain(|(k, _), _| k != &id);
            } else {
                g.packages.insert((id.clone(), pkg.manifest.version.clone()), Arc::clone(&pkg));
            }
            g.registry.records.insert(id.clone(), rec.clone());
            installed_any = true;
            if activate_first && activated_id.is_none() {
                g.registry.active_source_id = Some(id.clone());
                activated_id = Some(id.clone());
                activated_pkg = Some(pkg);
            } else if g.root.is_some() && g.registry.active_source_id.as_deref() == Some(id.as_str()) {
                activated_pkg = Some(pkg);
            }
            results.push((id, Ok(rec)));
        }

        if let Some(active_pkg) = activated_pkg {
            let _ = active_pkg.code_sha256();
            g.packages.insert(
                (active_pkg.manifest.id.clone(), active_pkg.manifest.version.clone()),
                active_pkg,
            );
        }

        if installed_any {
            Self::refresh_active_snapshot(&mut g);
            Self::save_registry(&g)?;
        }
        let active_id = g.registry.active_source_id.clone();
        Ok(results
            .into_iter()
            .map(|(id, outcome)| (id, outcome.map(|rec| Self::summary_of(&rec, active_id.as_deref()))))
            .collect())
    }

    pub fn activate(&self, id: Option<String>) -> Result<SourceStateSnapshot, String> {
        let preload_ver = if let Some(ref target) = id {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            g.registry
                .records
                .get(target)
                .map(|rec| (target.clone(), rec.version.clone()))
        } else {
            None
        };
        let hydrated_pkg = preload_ver
            .as_ref()
            .and_then(|(sid, ver)| self.load_or_get_package(sid, ver));

        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut record_mutated = false;
        if let Some(ref target) = id {
            let Some(rec) = g.registry.records.get_mut(target) else {
                return Err(crate::i18n_err::key("error.sourceNotFound"));
            };
            if rec.account.is_none() {
                if let Some(pkg) = hydrated_pkg.as_ref() {
                    if pkg.manifest.account.is_some() {
                        rec.account = pkg.manifest.account.clone();
                        record_mutated = true;
                    }
                }
            }
            if rec.cover_aspect.is_none() {
                if let Some(pkg) = hydrated_pkg.as_ref() {
                    if let Some(aspect) = pkg
                        .manifest
                        .media
                        .as_ref()
                        .and_then(|m| m.normalized_cover_aspect())
                    {
                        rec.cover_aspect = Some(aspect.to_string());
                        record_mutated = true;
                    }
                }
            }
        }
        let already_active = g.registry.active_source_id == id
            && g.active_snapshot
                .as_ref()
                .map(|s| s.package.manifest.id.as_str())
                == id.as_deref();
        if already_active && !record_mutated {
            drop(g);
            return Ok(self.snapshot());
        }
        g.registry.active_source_id = id;
        Self::refresh_active_snapshot(&mut g);
        if record_mutated {
            Self::save_registry(&g)?;
        } else {
            Self::save_active_source_id(&g)?;
        }
        drop(g);
        Ok(self.snapshot())
    }

    pub fn rollback(&self, id: &str) -> Result<InstalledSourceSummary, String> {
        // Lazy-load the previous release package from disk outside the write lock if needed.
        let prev_needed = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            let rec = g
                .registry
                .records
                .get(id)
                .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?;
            let prev = rec
                .previous_version
                .clone()
                .ok_or_else(|| crate::i18n_err::key("error.sourceRollbackUnavailable"))?;
            (!g.packages.contains_key(&(id.to_string(), prev.clone()))).then_some(prev)
        };
        if let Some(prev) = prev_needed {
            let _ = self.load_or_get_package(id, &prev);
        }

        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        let rec = g
            .registry
            .records
            .get(id)
            .ok_or_else(|| crate::i18n_err::key("error.sourceNotFound"))?
            .clone();
        let prev = rec
            .previous_version
            .clone()
            .ok_or_else(|| crate::i18n_err::key("error.sourceRollbackUnavailable"))?;
        let prev_pkg = g
            .packages
            .get(&(id.to_string(), prev.clone()))
            .ok_or_else(|| crate::i18n_err::key("error.sourceRollbackPackageMissing"))?
            .clone();

        let rolled = StoredRecord {
            id: rec.id.clone(),
            name: prev_pkg.manifest.name.trim().to_string(),
            version: prev_pkg.manifest.version.clone(),
            previous_version: Some(rec.version),
            description: prev_pkg.manifest.description.clone(),
            author: prev_pkg.manifest.author.clone(),
            api_version: prev_pkg.manifest.api_version.clone(),
            runtime_kind: prev_pkg.manifest.runtime.kind.clone(),
            origins: prev_pkg.manifest.network.origins.clone(),
            network_mode: prev_pkg.manifest.network.normalized_mode().map(str::to_string),
            cover_aspect: prev_pkg
                .manifest
                .media
                .as_ref()
                .and_then(|m| m.normalized_cover_aspect())
                .map(str::to_string),
            capabilities: prev_pkg.manifest.capabilities.clone(),
            catalog: prev_pkg.manifest.catalog.clone(),
            links: prev_pkg.manifest.links.clone(),
            account: prev_pkg.manifest.account.clone(),
            code_sha256: Some(prev_pkg.code_sha256().to_string()),
            update_urls: prev_pkg.update_urls.clone(),
            signature: rec.signature,
            installed_at: unix_secs().max(rec.installed_at.saturating_add(1)),
        };
        g.media_policies.retain(|(k, _), _| k != id);
        g.registry.records.insert(id.to_string(), rolled.clone());
        Self::refresh_active_snapshot(&mut g);
        Self::save_registry(&g)?;
        let active_id = g.registry.active_source_id.clone();
        Ok(Self::summary_of(&rolled, active_id.as_deref()))
    }

    pub fn remove(&self, id: &str) -> Result<SourceStateSnapshot, String> {
        let _io_guard = self.state.kv_io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        if g.registry.records.remove(id).is_none() {
            return Err(crate::i18n_err::key("error.sourceNotFound"));
        }
        if g.registry.active_source_id.as_deref() == Some(id) {
            g.registry.active_source_id = None;
            g.active_snapshot = None;
        }
        g.media_policies.retain(|(k, _), _| k != id);
        g.packages.retain(|(k, _), _| k != id);
        g.kv.remove(id);
        g.kv_loaded.remove(id);
        g.kv_dirty.remove(id);
        g.kv_flush_scheduled.remove(id);
        if let Some(root) = &g.root {
            let _ = fs::remove_dir_all(root.join(id));
        }
        Self::save_registry(&g)?;
        drop(g);
        drop(_io_guard);
        Ok(self.snapshot())
    }

    pub fn remove_many(&self, ids: &[String]) -> Result<(SourceStateSnapshot, usize), String> {
        if ids.is_empty() {
            return Err(crate::i18n_err::key("error.sourceSelectAtLeastOne"));
        }
        let _io_guard = self.state.kv_io_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        let mut removed = Vec::new();
        for id in ids {
            if g.registry.records.remove(id.as_str()).is_some() {
                removed.push(id.clone());
            }
        }
        if removed.is_empty() {
            return Err(crate::i18n_err::key("error.sourceNotFound"));
        }
        if let Some(active) = g.registry.active_source_id.as_ref() {
            if removed.iter().any(|id| id == active) {
                g.registry.active_source_id = None;
                g.active_snapshot = None;
            }
        }
        let removed_set: HashSet<&str> = removed.iter().map(String::as_str).collect();
        g.media_policies.retain(|(k, _), _| !removed_set.contains(k.as_str()));
        g.packages.retain(|(k, _), _| !removed_set.contains(k.as_str()));
        for id in &removed {
            g.kv.remove(id);
            g.kv_loaded.remove(id);
            g.kv_dirty.remove(id);
            g.kv_flush_scheduled.remove(id);
        }
        if let Some(root) = &g.root {
            if removed.len() >= 16 {
                let workers = std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
                    .clamp(2, 8)
                    .min(removed.len());
                let next_idx = std::sync::atomic::AtomicUsize::new(0);
                std::thread::scope(|scope| {
                    for _ in 0..workers {
                        let removed_ref = &removed;
                        let next_ref = &next_idx;
                        scope.spawn(move || loop {
                            let i = next_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            if i >= removed_ref.len() {
                                break;
                            }
                            let _ = fs::remove_dir_all(root.join(&removed_ref[i]));
                        });
                    }
                });
            } else {
                for id in &removed {
                    let _ = fs::remove_dir_all(root.join(id));
                }
            }
        }
        Self::save_registry(&g)?;
        let count = removed.len();
        drop(g);
        drop(_io_guard);
        Ok((self.snapshot(), count))
    }

    pub fn is_newer_than_installed(&self, id: &str, version: &str) -> bool {
        let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
        match g.registry.records.get(id) {
            Some(rec) => semver_gt(version, &rec.version),
            None => true,
        }
    }

    fn ensure_kv_loaded(&self, source_id: &str) {
        let root = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            if g.root.is_none() || g.kv_loaded.contains(source_id) {
                return;
            }
            g.root.clone()
        };
        let Some(root) = root else { return };
        let loaded = read_kv_from_disk(&root, source_id);
        let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
        if g.root.as_deref() == Some(root.as_path()) && !g.kv_loaded.contains(source_id) {
            if let Some(map) = loaded {
                g.kv.insert(source_id.to_string(), map);
            }
            g.kv_loaded.insert(source_id.to_string());
        }
    }

    pub fn kv_get(&self, source_id: &str, key: &str) -> Option<String> {
        self.ensure_kv_loaded(source_id);
        let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
        g.kv.get(source_id).and_then(|m| m.get(key)).cloned()
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn kv_set(&self, source_id: &str, key: &str, val: Option<String>) -> Result<(), String> {
        self.kv_set_with_handle(source_id, key, val, None)
    }

    pub fn kv_set_with_handle(
        &self,
        source_id: &str,
        key: &str,
        val: Option<String>,
        handle: Option<&tokio::runtime::Handle>,
    ) -> Result<(), String> {
        if key.len() > 128 {
            return Err(crate::i18n_err::key("error.sourceStorageKeyTooLong"));
        }
        if val.as_deref().is_some_and(|v| v.len() > 32 * 1024) {
            return Err(crate::i18n_err::key("error.sourceStorageValueTooLarge"));
        }
        self.ensure_kv_loaded(source_id);
        let async_handle = handle
            .cloned()
            .or_else(|| tokio::runtime::Handle::try_current().ok())
            .or_else(crate::runtime_handle);
        let (has_root, spawn_flush) = {
            let mut g = self.state.inner.write().unwrap_or_else(|e| e.into_inner());
            let map = g.kv.entry(source_id.to_string()).or_default();
            if map.get(key) == val.as_ref() {
                return Ok(());
            }
            if map.len() >= 64 && !map.contains_key(key) {
                return Err(crate::i18n_err::key("error.sourceStorageKeyLimitExceeded"));
            }
            match val {
                Some(v) => { map.insert(key.to_string(), v); }
                None => { map.remove(key); }
            }
            let has_root = g.root.is_some();
            if has_root {
                g.kv_seq = g.kv_seq.wrapping_add(1).max(1);
                let seq = g.kv_seq;
                g.kv_dirty.insert(source_id.to_string(), seq);
                let spawn = async_handle.is_some()
                    && g.kv_flush_scheduled.insert(source_id.to_string());
                (true, spawn)
            } else {
                (false, false)
            }
        };
        if has_root {
            if let Some(handle) = async_handle {
                if spawn_flush {
                    let state = Arc::clone(&self.state);
                    let sid = source_id.to_string();
                    handle.spawn(async move {
                        loop {
                            tokio::time::sleep(KV_FLUSH_DEBOUNCE).await;
                            let state_blocking = Arc::clone(&state);
                            let sid_blocking = sid.clone();
                            let more = tokio::task::spawn_blocking(move || {
                                flush_one_kv(&state_blocking, &sid_blocking).unwrap_or(false)
                            })
                            .await
                            .unwrap_or(false);
                            if !more {
                                break;
                            }
                        }
                    });
                }
            } else {
                let _ = flush_one_kv(&self.state, source_id)?;
            }
        }
        Ok(())
    }

    pub fn flush_kv(&self) {
        let dirty_ids: Vec<String> = {
            let g = self.state.inner.read().unwrap_or_else(|e| e.into_inner());
            g.kv_dirty.keys().cloned().collect()
        };
        for id in dirty_ids {
            let _ = flush_one_kv(&self.state, &id);
        }
    }
}

#[cfg(test)]
mod store_account_hydration_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn store_bind_hydrates_missing_account_config_from_disk_package() {
        let dir = std::env::temp_dir().join(format!(
            "hghubx-store-account-hydrate-{}-{}",
            std::process::id(),
            unix_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        let source_id = "com.example.legacy-reg";
        let pkg_dir = dir
            .join("sources")
            .join(source_id)
            .join("releases")
            .join("1.0.0");
        fs::create_dir_all(&pkg_dir).unwrap();

        let pkg_json = json!({
            "schemaVersion": 1,
            "manifest": {
                "schemaVersion": 1,
                "id": source_id,
                "name": "旧注册表测试源",
                "version": "1.0.0",
                "apiVersion": "1",
                "runtime": { "kind": "quickjs", "entry": "inline" },
                "network": { "origins": ["https://example.com"] },
                "capabilities": {
                    "search": true,
                    "detail": { "episodes": true },
                    "playback": { "hls": true },
                    "account": true
                },
                "account": {
                    "register": { "enabled": false },
                    "features": { "favorites": false }
                }
            },
            "code": "module.exports = {};",
            "updateUrls": []
        });
        fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_vec_pretty(&pkg_json).unwrap(),
        )
        .unwrap();

        // Legacy registry.json written by an older HGhubX version (no `account` field).
        let legacy_registry = json!({
            "active_source_id": source_id,
            "allow_untrusted": true,
            "records": {
                source_id: {
                    "id": source_id,
                    "name": "旧注册表测试源",
                    "version": "1.0.0",
                    "previous_version": null,
                    "description": "",
                    "author": "",
                    "api_version": "1",
                    "runtime_kind": "quickjs",
                    "origins": ["https://example.com"],
                    "capabilities": {
                        "search": true,
                        "detail": { "episodes": true },
                        "playback": { "hls": true },
                        "account": true
                    },
                    "update_urls": [],
                    "signature": {
                        "status": "unsigned",
                        "keyId": "",
                        "fingerprint": ""
                    },
                    "installed_at": 1
                }
            }
        });
        fs::write(
            dir.join("sources").join("registry.json"),
            serde_json::to_vec_pretty(&legacy_registry).unwrap(),
        )
        .unwrap();

        let store = SourceStore::new();
        store.bind(&dir);
        let snap = store.snapshot();
        assert_eq!(snap.sources.len(), 1);
        let hydrated = snap.sources[0]
            .account
            .as_ref()
            .expect("bind() should hydrate missing account config from package.json");
        assert_eq!(hydrated.register.as_ref().and_then(|r| r.enabled), Some(false));
        assert_eq!(hydrated.features.as_ref().and_then(|f| f.favorites), Some(false));

        let _ = fs::remove_dir_all(&dir);
    }
}
