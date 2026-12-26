//! Source package manifest, share-code (`hghubx-src://`) codec, and schema validation.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64_URL;
use base64::Engine;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Write};

pub const SHARE_CODE_PREFIX: &str = "hghubx-src://";
pub const SHARE_BUNDLE_PREFIX: &str = "hghubx-bundle://";
pub const SHARE_BUNDLE_VERSION: u32 = 1;
pub const SHARE_BUNDLE_INDEX_VERSION: u32 = 2;
pub const CURRENT_SCHEMA_VERSION: u32 = 1;
pub const SUPPORTED_API_VERSION: &str = "1";
pub const MAX_SHARE_CODE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_IMPORT_PAYLOAD_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_SHARE_LINK_PAYLOAD_BYTES: usize = MAX_IMPORT_PAYLOAD_BYTES;
pub const SHARE_LINK_CHUNK_MAX_COMPRESSED_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_SHARE_BUNDLE_SOURCES: usize = 1000;
pub const MAX_SHARE_BUNDLE_PARTS: usize = 32;
pub const MAX_SHARE_BUNDLE_JSON_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_PACKAGE_JSON_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_CODE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_ORIGINS: usize = 64;
pub const MAX_PUBLISH_ORIGINS: usize = 16;
pub const MAX_UPDATE_URLS: usize = 8;
pub const MAX_IMAGE_XOR_KEY_BYTES: usize = 256;
pub const MAX_IMAGE_OFFSET_BYTES: u32 = 64 * 1024;
pub const MAX_IMAGE_LIMIT_BYTES: u32 = 16 * 1024 * 1024;
pub const MAX_IMAGE_STRIP_BYTES: u32 = 64 * 1024;
pub const MIN_IMAGE_SCAN_BYTES: u32 = 16;
pub const MAX_IMAGE_SCAN_BYTES: u32 = 4096;
pub const MAX_HLS_STRIP_BYTES: u32 = 64 * 1024;
pub const MAX_HLS_SCAN_BYTES: u32 = 8192;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceRuntime {
    pub kind: String,
    #[serde(default = "default_entry")]
    pub entry: String,
}

fn default_entry() -> String {
    "inline".into()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceNetwork {
    #[serde(default)]
    pub origins: Vec<String>,
    #[serde(default)]
    pub media_origins: Vec<String>,
    #[serde(default)]
    pub publish_origins: Vec<String>,
    /// Optional fetch mode: `"http"` (default) or `"browser"` (WebView-backed GET fetching).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

impl SourceNetwork {
    pub fn is_browser_mode(&self) -> bool {
        self.mode
            .as_deref()
            .map(str::trim)
            .is_some_and(|m| m.eq_ignore_ascii_case("browser"))
    }

    pub fn normalized_mode(&self) -> Option<&'static str> {
        if self.is_browser_mode() {
            Some("browser")
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogCapabilities {
    #[serde(default)]
    pub categories: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topics: Option<bool>,
    #[serde(default)]
    pub tags: bool,
    #[serde(default)]
    pub rankings: bool,
    #[serde(default)]
    pub authors: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetailCapabilities {
    #[serde(default)]
    pub episodes: bool,
    #[serde(default)]
    pub related: bool,
    #[serde(default)]
    pub comments: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackCapabilities {
    #[serde(default)]
    pub hls: bool,
    #[serde(default)]
    pub mp4: bool,
    #[serde(default)]
    pub flv: bool,
    #[serde(default)]
    pub subtitles: bool,
    #[serde(default)]
    pub qualities: bool,
    #[serde(default)]
    pub danmaku: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCapabilities {
    #[serde(default)]
    pub home: bool,
    #[serde(default)]
    pub search: bool,
    #[serde(default)]
    pub catalog: CatalogCapabilities,
    #[serde(default)]
    pub detail: DetailCapabilities,
    #[serde(default)]
    pub playback: PlaybackCapabilities,
    #[serde(default)]
    pub posts: bool,
    #[serde(default)]
    pub account: bool,
    #[serde(default)]
    pub lines: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageDecryptConfig {
    pub algorithm: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iv: Option<String>,
    /// Key material encoding (`"utf8"`, `"hex"`, or `"base64"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_encoding: Option<String>,
    /// Optional byte offset for `xor` (`0..=65536`, default `0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    /// Optional byte length cap for `xor` (`1..=16777216`; omitted = to end of payload).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Optional fixed prefix byte count to strip for `prefix-strip` (`1..=65536`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strip_bytes: Option<u32>,
    /// Optional max scan prefix window for `magic-scan` / `prefix-strip` (`16..=4096`, default `4096`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_scan_bytes: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageDecryptSpec {
    Aes128Cbc {
        key: [u8; 16],
        iv: [u8; 16],
    },
    Aes128Ecb {
        key: [u8; 16],
    },
    Aes256Cbc {
        key: [u8; 32],
        iv: [u8; 16],
    },
    Aes256Ecb {
        key: [u8; 32],
    },
    Xor {
        key: Vec<u8>,
        offset: usize,
        limit: Option<usize>,
    },
    PrefixStrip {
        strip_bytes: usize,
    },
    MagicScan {
        max_scan_bytes: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageHeadersPolicy {
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub allowed_origins: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HlsUnwrapConfig {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    /// Fixed leading byte count to strip for `kind: "prefix-strip"` (`1..=65536`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strip_bytes: Option<u32>,
    /// Max prefix scan window for `kind: "ts-sync"` (`1..=8192`, default `8192`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_scan_bytes: Option<u32>,
    /// For `kind: "ts-sync"`, also allow ISO BMFF fMP4 (`ftyp`/`styp`/`moof`) fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_fmp4: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HlsUnwrapEncoding {
    /// Byte 0 is compression flag (`0x00` raw, `0x01` zlib); remainder is payload.
    FlagZlib,
    /// Entire chunk payload is raw HLS playlist or segment bytes.
    Raw,
    /// Entire chunk payload is zlib-compressed HLS playlist or segment bytes.
    Zlib,
}

impl HlsUnwrapEncoding {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FlagZlib => "flag-zlib",
            Self::Raw => "raw",
            Self::Zlib => "zlib",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HlsUnwrapSpec {
    PngChunk {
        chunk: [u8; 4],
        encoding: HlsUnwrapEncoding,
    },
    PrefixStrip {
        strip_bytes: usize,
    },
    TsSync {
        max_scan_bytes: usize,
        allow_fmp4: bool,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceMediaConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_decrypt: Option<ImageDecryptConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hls_unwrap: Option<HlsUnwrapConfig>,
    /// Optional declared cover aspect hint (`"portrait"`, `"landscape"`, `"square"`, or `"auto"`).
    /// When omitted or `"auto"`, clients infer and cache the source's cover aspect automatically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_aspect: Option<String>,
    /// Optional allowed origins / strict wildcard origins for applying `imageHeaders` on `/img`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_hosts: Vec<String>,
    /// Optional safe hotlink headers for `/img` (strictly limited to `Referer` and `User-Agent`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub image_headers: BTreeMap<String, String>,
}

impl SourceMediaConfig {
    pub fn normalized_cover_aspect(&self) -> Option<&'static str> {
        let raw = self.cover_aspect.as_deref()?.trim();
        if raw.eq_ignore_ascii_case("portrait") {
            Some("portrait")
        } else if raw.eq_ignore_ascii_case("landscape") {
            Some("landscape")
        } else if raw.eq_ignore_ascii_case("square") {
            Some("square")
        } else {
            None
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum CatalogSort {
    Key(String),
    Named {
        key: String,
        name: String,
        #[serde(default, skip_serializing_if = "is_false")]
        default: bool,
    },
}

impl CatalogSort {
    fn is_valid(&self) -> bool {
        match self {
            Self::Key(key) => !key.trim().is_empty() && key.chars().count() <= 32,
            Self::Named { key, name, .. } => {
                let key = key.trim();
                let name = name.trim();
                !key.is_empty()
                    && key.chars().count() <= 32
                    && !name.is_empty()
                    && name.chars().count() <= 32
            }
        }
    }

    fn is_default(&self) -> bool {
        matches!(self, Self::Named { default: true, .. })
    }
}

fn has_multiple_default_sorts(sorts: &[CatalogSort]) -> bool {
    sorts.iter().filter(|sort| sort.is_default()).count() > 1
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPreview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_cate: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more_kind: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogChannel {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sorts: Vec<CatalogSort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<CatalogPreview>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogShortcut {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sorts: Vec<CatalogSort>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCatalogConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shortcuts: Vec<CatalogShortcut>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<CatalogChannel>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sorts: Vec<CatalogSort>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub author_sorts: Vec<CatalogSort>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceLinksConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_id_path_pattern: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AuthFieldType {
    Text,
    Email,
    Tel,
    Password,
    Code,
    Captcha,
    Turnstile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAuthField {
    pub name: String,
    #[serde(rename = "type")]
    pub field_type: AuthFieldType,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_complete: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_of: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_secs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAuthFormConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<SourceAuthField>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAccountFeatures {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorites: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub following: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceAccountConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<SourceAuthFormConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub register: Option<SourceAuthFormConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<SourceAccountFeatures>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceManifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    pub runtime: SourceRuntime,
    #[serde(default)]
    pub network: SourceNetwork,
    #[serde(default)]
    pub capabilities: SourceCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media: Option<SourceMediaConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<SourceCatalogConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<SourceLinksConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<SourceAccountConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceSignature {
    pub algorithm: String,
    #[serde(default)]
    pub key_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
    pub sig: String,
}

#[derive(Debug, Default)]
pub(crate) struct CachedCodeSha256 {
    code_sha256: std::sync::OnceLock<String>,
    manifest_info_digest: std::sync::OnceLock<[u8; 32]>,
}

impl Clone for CachedCodeSha256 {
    fn clone(&self) -> Self {
        // Start uninitialized on deep clone so mutating `code` or `manifest` afterwards never
        // returns a stale digest; `Arc<SourcePackage>` clones share the initialized cache in place.
        Self::default()
    }
}

impl PartialEq for CachedCodeSha256 {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for CachedCodeSha256 {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourcePackage {
    pub schema_version: u32,
    pub manifest: SourceManifest,
    pub code: String,
    #[serde(default)]
    pub update_urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<SourceSignature>,
    #[serde(skip)]
    pub(crate) code_sha256: CachedCodeSha256,
}

impl SourcePackage {
    pub(crate) fn code_sha256(&self) -> &str {
        self.code_sha256.code_sha256.get_or_init(|| {
            let digest = ring::digest::digest(&ring::digest::SHA256, self.code.as_bytes());
            let mut hex = String::with_capacity(64);
            for b in digest.as_ref() {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            hex
        })
    }

    pub(crate) fn manifest_info_digest(&self) -> [u8; 32] {
        *self.code_sha256.manifest_info_digest.get_or_init(|| {
            let mut hasher = ring::digest::Context::new(&ring::digest::SHA256);
            let feed_str = |h: &mut ring::digest::Context, s: &str| {
                h.update(&(s.len() as u64).to_le_bytes());
                h.update(s.as_bytes());
            };
            let feed_slice = |h: &mut ring::digest::Context, items: &[String]| {
                h.update(&(items.len() as u64).to_le_bytes());
                for item in items {
                    feed_str(h, item);
                }
            };
            feed_str(&mut hasher, &self.manifest.name);
            feed_slice(&mut hasher, &self.manifest.network.origins);
            feed_slice(&mut hasher, &self.manifest.network.media_origins);
            feed_slice(&mut hasher, &self.manifest.network.publish_origins);
            hasher.update(&[
                u8::from(self.manifest.capabilities.lines),
                u8::from(self.manifest.network.is_browser_mode()),
            ]);
            let digest = hasher.finish();
            let mut out = [0u8; 32];
            out.copy_from_slice(digest.as_ref());
            out
        })
    }
}

/// Encode pre-serialized compact `SourcePackage` JSON bytes as `hghubx-src://<gzip+b64url>`.
pub fn encode_share_code_from_raw_json(raw: &[u8]) -> Result<String, String> {
    if raw.len() > MAX_PACKAGE_JSON_BYTES {
        return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
    }
    let mut enc = GzEncoder::new(Vec::new(), Compression::new(3));
    enc.write_all(raw)
        .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))?;
    let gz = enc
        .finish()
        .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))?;
    Ok(format!("{SHARE_CODE_PREFIX}{}", B64_URL.encode(gz)))
}

/// Encode a `SourcePackage` as a Legado-style clipboard share code (`hghubx-src://<gzip+b64url>`).
pub fn encode_share_code(pkg: &SourcePackage) -> Result<String, String> {
    let raw = serde_json::to_vec(pkg)
        .map_err(|e| crate::i18n_err::fmt1("error.sourceSerializeFailed", e))?;
    encode_share_code_from_raw_json(&raw)
}

/// Decode either a `hghubx-src://` share code or raw JSON text into a `SourcePackage`.
pub fn decode_package_input(raw: &str) -> Result<SourcePackage, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.sourceInputEmpty"));
    }
    if trimmed.len() > MAX_SHARE_CODE_BYTES {
        return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
    }
    if let Some(rest) = trimmed.strip_prefix(SHARE_CODE_PREFIX) {
        let compact: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
        let gz = B64_URL
            .decode(compact.as_bytes())
            .map_err(|_| crate::i18n_err::key("error.sourceShareCodeInvalidBase64"))?;
        let decoder = GzDecoder::new(&gz[..]);
        let mut out = Vec::new();
        decoder
            .take(MAX_PACKAGE_JSON_BYTES as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))?;
        if out.len() > MAX_PACKAGE_JSON_BYTES {
            return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
        }
        return serde_json::from_slice::<SourcePackage>(&out)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceShareCodeInvalidContent", e));
    }
    if trimmed.starts_with('{') {
        if trimmed.len() > MAX_PACKAGE_JSON_BYTES {
            return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
        }
        return serde_json::from_str::<SourcePackage>(trimmed)
            .map_err(|e| crate::i18n_err::fmt1("error.sourceInvalidJson", e));
    }
    Err(crate::i18n_err::key("error.sourceUnrecognizedFormat"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceShareBundle {
    pub bundle_version: u32,
    pub sources: Vec<SourcePackage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShareBundleIndex {
    pub bundle_version: u32,
    pub parts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_sources: Option<usize>,
}

#[derive(Debug, Clone)]
pub enum DecodedShareBundle {
    Sources(Vec<SourcePackage>),
    Index(ShareBundleIndex),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShareBundleVersionProbe {
    bundle_version: u32,
}

const BUNDLE_V1_PREFIX: &[u8] = b"{\"bundleVersion\":1,\"sources\":[";
const BUNDLE_V1_SUFFIX: &[u8] = b"]}";

fn compress_share_bundle_json(raw: &[u8]) -> Result<String, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::new(3));
    enc.write_all(raw)
        .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))?;
    let gz = enc
        .finish()
        .map_err(|e| crate::i18n_err::fmt1("error.sourceCompressFailed", e))?;
    Ok(format!("{SHARE_BUNDLE_PREFIX}{}", B64_URL.encode(gz)))
}

fn assemble_bundle_v1_json(serialized_pkgs: &[Vec<u8>]) -> Vec<u8> {
    let inner_bytes: usize = serialized_pkgs.iter().map(Vec::len).sum();
    let commas = serialized_pkgs.len().saturating_sub(1);
    let mut raw = Vec::with_capacity(
        BUNDLE_V1_PREFIX.len() + inner_bytes + commas + BUNDLE_V1_SUFFIX.len(),
    );
    raw.extend_from_slice(BUNDLE_V1_PREFIX);
    for (idx, item) in serialized_pkgs.iter().enumerate() {
        if idx > 0 {
            raw.push(b',');
        }
        raw.extend_from_slice(item);
    }
    raw.extend_from_slice(BUNDLE_V1_SUFFIX);
    raw
}

fn encode_json_range_chunks(slice: &[Vec<u8>]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut start = 0usize;
    while start < slice.len() {
        let end = slice.len();
        let full_raw = assemble_bundle_v1_json(&slice[start..end]);
        let full_encoded = compress_share_bundle_json(&full_raw)?;
        let (chosen_end, chosen_payload) =
            if full_encoded.len() <= SHARE_LINK_CHUNK_MAX_COMPRESSED_BYTES {
                (end, full_encoded)
            } else if end - start == 1 {
                if full_encoded.len() > MAX_SHARE_LINK_PAYLOAD_BYTES {
                    return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
                }
                (end, full_encoded)
            } else {
                let mut best_end = start + 1;
                let mut best_payload =
                    compress_share_bundle_json(&assemble_bundle_v1_json(&slice[start..best_end]))?;
                if best_payload.len() > MAX_SHARE_LINK_PAYLOAD_BYTES {
                    return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
                }
                let mut lo = start + 2;
                let mut hi = end - 1;
                while lo <= hi {
                    let mid = lo + (hi - lo) / 2;
                    let cand =
                        compress_share_bundle_json(&assemble_bundle_v1_json(&slice[start..mid]))?;
                    if cand.len() <= SHARE_LINK_CHUNK_MAX_COMPRESSED_BYTES {
                        best_end = mid;
                        best_payload = cand;
                        lo = mid + 1;
                    } else {
                        hi = mid - 1;
                    }
                }
                (best_end, best_payload)
            };
        out.push(chosen_payload);
        if out.len() > MAX_SHARE_BUNDLE_PARTS {
            return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
        }
        start = chosen_end;
    }
    Ok(out)
}

/// Pack pre-serialized `SourcePackage` JSON buffers into one or more compressed `hghubx-bundle://`
/// (`bundleVersion: 1`) chunks, compressing independent JSON-budget slices in parallel.
pub fn encode_share_bundle_chunks_from_raw_with_progress<F>(
    serialized: &[Vec<u8>],
    on_progress: F,
) -> Result<Vec<String>, String>
where
    F: Fn(usize, usize, u8) + Sync,
{
    if serialized.is_empty() {
        return Err(crate::i18n_err::key("error.sourceSelectAtLeastOne"));
    }
    if serialized.len() > MAX_SHARE_BUNDLE_SOURCES {
        return Err(crate::i18n_err::fmt1(
            "error.sourceShareLimitExceeded",
            MAX_SHARE_BUNDLE_SOURCES,
        ));
    }
    for bytes in serialized {
        if bytes.len() > MAX_PACKAGE_JSON_BYTES {
            return Err(crate::i18n_err::key("error.sourceSizeLimitExceeded"));
        }
    }

    let total = serialized.len();
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut start = 0usize;
    while start < total {
        let mut end = start;
        let mut json_len = BUNDLE_V1_PREFIX.len() + BUNDLE_V1_SUFFIX.len();
        while end < total {
            let extra = serialized[end].len() + usize::from(end > start);
            if end > start && json_len + extra > MAX_SHARE_BUNDLE_JSON_BYTES {
                break;
            }
            json_len += extra;
            end += 1;
        }
        ranges.push((start, end));
        if ranges.len() > MAX_SHARE_BUNDLE_PARTS {
            return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
        }
        start = end;
    }

    if ranges.len() == 1 {
        let chunks = encode_json_range_chunks(serialized)?;
        on_progress(total, total, 25);
        return Ok(chunks);
    }

    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .min(ranges.len())
        .min(6);
    let next_idx = std::sync::atomic::AtomicUsize::new(0);
    let packed_sources = std::sync::atomic::AtomicUsize::new(0);
    type ChunkSlot = Option<Result<Vec<String>, String>>;
    let results: std::sync::Mutex<Vec<ChunkSlot>> =
        std::sync::Mutex::new(vec![None; ranges.len()]);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            let ranges_ref = &ranges;
            let next_ref = &next_idx;
            let packed_ref = &packed_sources;
            let results_ref = &results;
            let prog_ref = &on_progress;
            scope.spawn(move || loop {
                let idx = next_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if idx >= ranges_ref.len() {
                    break;
                }
                let (s, e) = ranges_ref[idx];
                let res = encode_json_range_chunks(&serialized[s..e]);
                let ok = res.is_ok();
                if let Ok(mut guard) = results_ref.lock() {
                    guard[idx] = Some(res);
                }
                if ok {
                    let done = packed_ref
                        .fetch_add(e - s, std::sync::atomic::Ordering::Relaxed)
                        + (e - s);
                    let pct = 15 + ((done * 10) / total) as u8;
                    prog_ref(done.min(total), total, pct.min(25));
                }
            });
        }
    });

    let mut chunks = Vec::new();
    let slots = results.into_inner().unwrap_or_else(|e| e.into_inner());
    for slot in slots {
        let part_chunks = slot.unwrap_or_else(|| Err(crate::i18n_err::key("error.sourceShareBundleEmpty")))?;
        chunks.extend(part_chunks);
        if chunks.len() > MAX_SHARE_BUNDLE_PARTS {
            return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
        }
    }
    on_progress(total, total, 25);
    Ok(chunks)
}

/// Encode a `bundleVersion: 2` multi-part share index referencing validated `shz.al` part links.
pub fn encode_share_bundle_index(parts: &[String], total_sources: usize) -> Result<String, String> {
    if parts.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    if parts.len() > MAX_SHARE_BUNDLE_PARTS {
        return Err(crate::i18n_err::fmt1(
            "error.sourceShareBundleTooManyParts",
            MAX_SHARE_BUNDLE_PARTS,
        ));
    }
    let mut validated = Vec::with_capacity(parts.len());
    for part in parts {
        validated.push(super::share_link::validate_share_part_url(part)?);
    }
    let raw = serde_json::to_vec(&ShareBundleIndex {
        bundle_version: SHARE_BUNDLE_INDEX_VERSION,
        parts: validated,
        total_sources: Some(total_sources),
    })
    .map_err(|e| crate::i18n_err::fmt1("error.sourceSerializeFailed", e))?;
    compress_share_bundle_json(&raw)
}

fn validate_share_bundle(bundle: SourceShareBundle) -> Result<Vec<SourcePackage>, String> {
    if bundle.bundle_version != SHARE_BUNDLE_VERSION {
        return Err(crate::i18n_err::key(
            "error.sourceShareBundleUnsupportedVersion",
        ));
    }
    if bundle.sources.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    if bundle.sources.len() > MAX_SHARE_BUNDLE_SOURCES {
        return Err(crate::i18n_err::fmt1(
            "error.sourceShareBundleTooMany",
            MAX_SHARE_BUNDLE_SOURCES,
        ));
    }
    Ok(bundle.sources)
}

fn validate_share_bundle_index(index: ShareBundleIndex) -> Result<ShareBundleIndex, String> {
    if index.bundle_version != SHARE_BUNDLE_INDEX_VERSION {
        return Err(crate::i18n_err::key(
            "error.sourceShareBundleUnsupportedVersion",
        ));
    }
    if index.parts.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    if index.parts.len() > MAX_SHARE_BUNDLE_PARTS {
        return Err(crate::i18n_err::fmt1(
            "error.sourceShareBundleTooManyParts",
            MAX_SHARE_BUNDLE_PARTS,
        ));
    }
    let mut seen = std::collections::HashSet::with_capacity(index.parts.len());
    let mut validated = Vec::with_capacity(index.parts.len());
    for part in &index.parts {
        let safe = super::share_link::validate_share_part_url(part)?;
        if seen.insert(safe.clone()) {
            validated.push(safe);
        }
    }
    if validated.is_empty() {
        return Err(crate::i18n_err::key("error.sourceShareBundleEmpty"));
    }
    Ok(ShareBundleIndex {
        bundle_version: index.bundle_version,
        parts: validated,
        total_sources: index.total_sources,
    })
}

fn decode_bundle_json_with_version(
    bytes: &[u8],
    bundle_version: u32,
) -> Result<DecodedShareBundle, String> {
    match bundle_version {
        SHARE_BUNDLE_VERSION => {
            let bundle = serde_json::from_slice::<SourceShareBundle>(bytes)
                .map_err(|e| crate::i18n_err::fmt1("error.sourceShareCodeInvalidContent", e))?;
            validate_share_bundle(bundle).map(DecodedShareBundle::Sources)
        }
        SHARE_BUNDLE_INDEX_VERSION => {
            let index = serde_json::from_slice::<ShareBundleIndex>(bytes)
                .map_err(|e| crate::i18n_err::fmt1("error.sourceShareCodeInvalidContent", e))?;
            validate_share_bundle_index(index).map(DecodedShareBundle::Index)
        }
        _ => Err(crate::i18n_err::key(
            "error.sourceShareBundleUnsupportedVersion",
        )),
    }
}

fn decode_bundle_json_slice(bytes: &[u8]) -> Result<DecodedShareBundle, String> {
    let probe = serde_json::from_slice::<ShareBundleVersionProbe>(bytes)
        .map_err(|e| crate::i18n_err::fmt1("error.sourceShareCodeInvalidContent", e))?;
    decode_bundle_json_with_version(bytes, probe.bundle_version)
}

/// Decode a multi-source share bundle (`hghubx-bundle://` or bundle JSON, v1 sources or v2 index),
/// returning `Ok(None)` when the input is not a bundle so callers can continue single-package decoding.
pub fn decode_share_bundle_entry(raw: &str) -> Result<Option<DecodedShareBundle>, String> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if let Some(rest) = trimmed.strip_prefix(SHARE_BUNDLE_PREFIX) {
        if trimmed.len() > MAX_IMPORT_PAYLOAD_BYTES {
            return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
        }
        let compact: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
        let gz = B64_URL
            .decode(compact.as_bytes())
            .map_err(|_| crate::i18n_err::key("error.sourceShareCodeInvalidBase64"))?;
        let decoder = GzDecoder::new(&gz[..]);
        let mut out = Vec::new();
        decoder
            .take(MAX_SHARE_BUNDLE_JSON_BYTES as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|_| crate::i18n_err::key("error.sourceShareCodeDecompressFailed"))?;
        if out.len() > MAX_SHARE_BUNDLE_JSON_BYTES {
            return Err(crate::i18n_err::key("error.sourceSharePayloadTooLarge"));
        }
        return decode_bundle_json_slice(&out).map(Some);
    }
    if trimmed.starts_with('{')
        && trimmed.len() <= MAX_SHARE_BUNDLE_JSON_BYTES
        && trimmed.contains("\"bundleVersion\"")
        && (trimmed.contains("\"sources\"") || trimmed.contains("\"parts\""))
    {
        if let Ok(probe) = serde_json::from_str::<ShareBundleVersionProbe>(trimmed) {
            return decode_bundle_json_with_version(trimmed.as_bytes(), probe.bundle_version)
                .map(Some);
        }
    }
    Ok(None)
}

pub fn parse_semver(version: &str) -> Option<(u32, u32, u32)> {
    let core = version.trim().split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn semver_gt(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

pub fn is_safe_id(id: &str) -> bool {
    (3..=96).contains(&id.len())
        && !id.contains("..")
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
        && id.as_bytes().first().is_some_and(|b| b.is_ascii_alphanumeric())
        && id.as_bytes().last().is_some_and(|b| b.is_ascii_alphanumeric())
}

pub fn is_reserved_auth_field_name(name: &str) -> bool {
    matches!(
        name,
        "__proto__"
            | "prototype"
            | "constructor"
            | "fields"
            | "challenges"
            | "expectedUserId"
            | "expectedOrigin"
            | "credentialOrigin"
    )
}

pub fn is_valid_auth_field_name(name: &str) -> bool {
    (1..=40).contains(&name.len())
        && !is_reserved_auth_field_name(name)
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn validate_safe_ui_text(raw: &str, field_path: &str, max_chars: usize) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_chars
        || trimmed.contains('<')
        || trimmed.contains('>')
        || trimmed.chars().any(char::is_control)
    {
        return Err(crate::i18n_err::fmt2(
            "error.sourceManifestInvalidText",
            field_path,
            max_chars,
        ));
    }
    Ok(())
}

fn is_valid_ascii_token(raw: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_allowed_auto_complete(raw: &str) -> bool {
    matches!(
        raw,
        "username"
            | "email"
            | "tel"
            | "current-password"
            | "new-password"
            | "one-time-code"
            | "nickname"
            | "off"
    )
}

fn validate_auth_form(
    form: &SourceAuthFormConfig,
    mode: &str,
    allow_disable: bool,
) -> Result<(), String> {
    if form.enabled == Some(false) && !allow_disable {
        return Err(crate::i18n_err::fmt1(
            "error.sourceManifestInvalidField",
            format!("account.{mode}.enabled"),
        ));
    }
    if let Some(submit_label) = form.submit_label.as_deref() {
        validate_safe_ui_text(submit_label, &format!("account.{mode}.submitLabel"), 32)?;
    }
    if let Some(notice) = form.notice.as_deref() {
        validate_safe_ui_text(notice, &format!("account.{mode}.notice"), 200)?;
    }
    let Some(fields) = form.fields.as_deref() else {
        return Ok(());
    };
    if form.enabled != Some(false) && fields.is_empty() {
        return Err(crate::i18n_err::fmt1(
            "error.sourceManifestInvalidField",
            format!("account.{mode}.fields"),
        ));
    }
    if fields.len() > 12 {
        return Err(crate::i18n_err::fmt2(
            "error.sourceFieldCountExceeded",
            format!("account.{mode}.fields"),
            12,
        ));
    }

    let mut seen: std::collections::HashMap<&str, AuthFieldType> =
        std::collections::HashMap::with_capacity(fields.len());
    let mut code_count = 0usize;
    let mut captcha_count = 0usize;
    let mut turnstile_count = 0usize;

    for (idx, f) in fields.iter().enumerate() {
        let path = format!("account.{mode}.fields[{idx}]");
        if !is_valid_auth_field_name(&f.name) {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.name"),
            ));
        }
        if seen.insert(f.name.as_str(), f.field_type).is_some() {
            return Err(crate::i18n_err::fmt2(
                "error.sourceManifestDuplicateField",
                format!("{path}.name"),
                &f.name,
            ));
        }
        validate_safe_ui_text(&f.label, &format!("{path}.label"), 40)?;
        if let Some(ph) = f.placeholder.as_deref() {
            validate_safe_ui_text(ph, &format!("{path}.placeholder"), 80)?;
        }
        if let Some(hint) = f.hint.as_deref() {
            validate_safe_ui_text(hint, &format!("{path}.hint"), 120)?;
        }
        if f.field_type == AuthFieldType::Turnstile {
            turnstile_count += 1;
            if f.min_length.is_some() || f.max_length.is_some() || f.auto_complete.is_some() {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}(turnstile)"),
                ));
            }
        } else {
            if let Some(min) = f.min_length {
                if min > 256 {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        format!("{path}.minLength"),
                    ));
                }
            }
            if let Some(max) = f.max_length {
                if max > 256 {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        format!("{path}.maxLength"),
                    ));
                }
            }
            if let (Some(min), Some(max)) = (f.min_length, f.max_length) {
                if min > max {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        format!("{path}.minLength"),
                    ));
                }
            }
            if let Some(ac) = f.auto_complete.as_deref() {
                if !is_allowed_auto_complete(ac) {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        format!("{path}.autoComplete"),
                    ));
                }
            }
        }

        match f.field_type {
            AuthFieldType::Code => code_count += 1,
            AuthFieldType::Captcha => captcha_count += 1,
            _ => {}
        }

        if f.confirm_of.is_some() && f.field_type != AuthFieldType::Password {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.confirmOf"),
            ));
        }
        if f.target_field.is_some() && f.field_type != AuthFieldType::Code {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.targetField"),
            ));
        }
        if f.send_label.is_some() && f.field_type != AuthFieldType::Code {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.sendLabel"),
            ));
        }
        if f.cooldown_secs.is_some() && f.field_type != AuthFieldType::Code {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.cooldownSecs"),
            ));
        }
        if f.purpose.is_some()
            && !matches!(f.field_type, AuthFieldType::Code | AuthFieldType::Captcha)
        {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.purpose"),
            ));
        }
        if (f.site_key.is_some() || f.action.is_some())
            && f.field_type != AuthFieldType::Turnstile
        {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                format!("{path}.siteKey"),
            ));
        }

        if let Some(send_label) = f.send_label.as_deref() {
            validate_safe_ui_text(send_label, &format!("{path}.sendLabel"), 24)?;
        }
        if let Some(secs) = f.cooldown_secs {
            if !(10..=600).contains(&secs) {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.cooldownSecs"),
                ));
            }
        }
        if let Some(purpose) = f.purpose.as_deref() {
            if !is_valid_ascii_token(purpose, 32) {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.purpose"),
                ));
            }
        }
        if let Some(site_key) = f.site_key.as_deref() {
            if !(1..=128).contains(&site_key.len())
                || !site_key.bytes().all(|b| b.is_ascii_graphic() && b != b'<' && b != b'>')
            {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.siteKey"),
                ));
            }
        }
        if let Some(action) = f.action.as_deref() {
            if !is_valid_ascii_token(action, 64) {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.action"),
                ));
            }
        }
    }

    if code_count > 2 {
        return Err(crate::i18n_err::fmt2(
            "error.sourceFieldCountExceeded",
            format!("account.{mode}.fields[code]"),
            2,
        ));
    }
    if captcha_count > 2 {
        return Err(crate::i18n_err::fmt2(
            "error.sourceFieldCountExceeded",
            format!("account.{mode}.fields[captcha]"),
            2,
        ));
    }
    if turnstile_count > 1 {
        return Err(crate::i18n_err::fmt2(
            "error.sourceFieldCountExceeded",
            format!("account.{mode}.fields[turnstile]"),
            1,
        ));
    }

    let confirm_map: std::collections::HashMap<&str, &str> = fields
        .iter()
        .filter_map(|f| f.confirm_of.as_deref().map(|target| (f.name.as_str(), target)))
        .collect();

    for (idx, f) in fields.iter().enumerate() {
        let path = format!("account.{mode}.fields[{idx}]");
        if f.field_type == AuthFieldType::Code {
            let Some(target) = f.target_field.as_deref() else {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.targetField"),
                ));
            };
            if target == f.name {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.targetField"),
                ));
            }
            match seen.get(target) {
                Some(AuthFieldType::Text | AuthFieldType::Email | AuthFieldType::Tel) => {}
                _ => {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        format!("{path}.targetField"),
                    ));
                }
            }
        }
        if let Some(target) = f.confirm_of.as_deref() {
            if target == f.name {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.confirmOf"),
                ));
            }
            if seen.get(target) != Some(&AuthFieldType::Password) {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    format!("{path}.confirmOf"),
                ));
            }
            // Detect cycles in confirmOf chains.
            let mut cur = target;
            let mut visited = std::collections::HashSet::from([f.name.as_str()]);
            while let Some(&next) = confirm_map.get(cur) {
                if !visited.insert(cur) || next == f.name {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        format!("{path}.confirmOf"),
                    ));
                }
                cur = next;
            }
        }
    }

    Ok(())
}

pub fn validate_account_config(account: &SourceAccountConfig) -> Result<(), String> {
    if let Some(login) = account.login.as_ref() {
        validate_auth_form(login, "login", false)?;
    }
    if let Some(register) = account.register.as_ref() {
        validate_auth_form(register, "register", true)?;
    }
    Ok(())
}

/// Parses a strict HTTPS wildcard origin pattern (`https://*.example.com`) and returns the
/// normalized lowercase base domain (`example.com`).
///
/// Rejects non-HTTPS schemes, ports, paths, queries, fragments, userinfo, nested wildcards,
/// single-label TLDs (`https://*.com`), IP literals, internal webview hosts, and local suffixes.
pub(crate) fn parse_wildcard_origin(raw: &str) -> Option<String> {
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let rest = raw
        .get(..10)
        .filter(|prefix| prefix.eq_ignore_ascii_case("https://*."))
        .map(|_| &raw[10..])?;
    if rest.is_empty()
        || rest.len() > 253
        || rest.starts_with('.')
        || rest.ends_with('.')
        || !rest.is_ascii()
    {
        return None;
    }
    let lower = rest.to_ascii_lowercase();
    let mut label_count = 0usize;
    let mut last_label = "";
    for label in lower.split('.') {
        label_count += 1;
        last_label = label;
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        let bytes = label.as_bytes();
        if !bytes.first().is_some_and(u8::is_ascii_alphanumeric)
            || !bytes.last().is_some_and(u8::is_ascii_alphanumeric)
            || !bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return None;
        }
    }
    if label_count < 2 || last_label.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if lower.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let parsed = url::Url::parse(&format!("https://{lower}")).ok()?;
    if !matches!(parsed.host(), Some(url::Host::Domain(host)) if host == lower.as_str()) {
        return None;
    }
    if crate::network_policy::is_internal_webview_host(&lower) {
        return None;
    }
    if ["localhost", "local", "internal", "home.arpa"]
        .iter()
        .any(|suffix| lower == *suffix || (lower.len() > suffix.len() && lower.ends_with(suffix) && lower.as_bytes()[lower.len() - suffix.len() - 1] == b'.'))
    {
        return None;
    }
    Some(lower)
}

pub(crate) fn is_wildcard_origin(raw: &str) -> bool {
    parse_wildcard_origin(raw).is_some()
}

fn fast_exact_origin_match(target: &url::Url, entry: &str) -> Option<bool> {
    let (scheme, rest) = entry.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty()
        || !authority.is_ascii()
        || authority
            .bytes()
            .any(|b| matches!(b, b'/' | b'?' | b'#' | b'@' | b'[' | b']' | b'%' | b'\\') || b <= b' ')
    {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => {
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (h, Some(p.parse::<u16>().ok()?))
        }
        None => (authority, None),
    };
    if host.is_empty() || host.ends_with('.') {
        return None;
    }
    if !scheme.eq_ignore_ascii_case(target.scheme()) {
        return Some(false);
    }
    let default_port = if scheme.eq_ignore_ascii_case("https") { 443 } else { 80 };
    let entry_port = port.unwrap_or(default_port);
    if target.port_or_known_default() != Some(entry_port) {
        return Some(false);
    }
    Some(target.host_str().is_some_and(|th| th.eq_ignore_ascii_case(host)))
}

pub(crate) fn origin_entry_matches(target: &url::Url, entry: &str) -> bool {
    if entry
        .as_bytes()
        .get(..10)
        .is_some_and(|p| p.eq_ignore_ascii_case(b"https://*."))
    {
        if let Some(base_domain) = parse_wildcard_origin(entry) {
            if target.scheme() != "https" || target.port().is_some() {
                return false;
            }
            let Some(url::Host::Domain(raw_host)) = target.host() else {
                return false;
            };
            let host = raw_host.trim_end_matches('.');
            let suffix_len = base_domain.len() + 1;
            return host.len() > suffix_len
                && host.as_bytes()[host.len() - base_domain.len()..]
                    .eq_ignore_ascii_case(base_domain.as_bytes())
                && host.as_bytes()[host.len() - suffix_len] == b'.'
                && !host.starts_with('.')
                && !host[..host.len() - suffix_len].ends_with('.');
        }
        return false;
    }
    if let Some(matched) = fast_exact_origin_match(target, entry) {
        return matched;
    }
    let target_origin = target.origin().ascii_serialization();
    url::Url::parse(entry)
        .ok()
        .is_some_and(|u| u.origin().ascii_serialization().eq_ignore_ascii_case(&target_origin))
}

fn validate_origin_list(
    label: &str,
    list: &[String],
    max: usize,
    allow_wildcard: bool,
) -> Result<(), String> {
    if list.len() > max {
        return Err(crate::i18n_err::fmt2(
            "error.sourceFieldCountExceeded",
            label,
            max,
        ));
    }
    for raw in list {
        if allow_wildcard
            && raw
                .get(..10)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://*."))
        {
            let Some(base) = parse_wildcard_origin(raw) else {
                return Err(crate::i18n_err::fmt3(
                    "error.sourceFieldInvalidUrl",
                    label,
                    raw,
                    crate::i18n_err::key("error.targetUrlInvalid"),
                ));
            };
            crate::network_policy::parse_target_with_mode(&format!("https://{base}"), true)
                .map_err(|e| crate::i18n_err::fmt3("error.sourceFieldInvalidUrl", label, raw, e))?;
            continue;
        }
        if allow_wildcard
            && raw
                .get(..9)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://*."))
        {
            return Err(crate::i18n_err::fmt2(
                "error.sourceFieldHttpsOnly",
                label,
                raw,
            ));
        }
        let parsed = crate::network_policy::parse_target(raw)
            .map_err(|e| crate::i18n_err::fmt3("error.sourceFieldInvalidUrl", label, raw, e))?;
        if parsed.scheme() != "https" {
            return Err(crate::i18n_err::fmt2(
                "error.sourceFieldHttpsOnly",
                label,
                raw,
            ));
        }
    }
    Ok(())
}

pub fn validate_package(pkg: &SourcePackage) -> Result<(), String> {
    if pkg.schema_version != CURRENT_SCHEMA_VERSION || pkg.manifest.schema_version != CURRENT_SCHEMA_VERSION {
        return Err(crate::i18n_err::fmt2(
            "error.sourceUnsupportedSchemaVersion",
            pkg.schema_version,
            CURRENT_SCHEMA_VERSION,
        ));
    }
    if pkg.manifest.api_version.trim() != SUPPORTED_API_VERSION {
        return Err(crate::i18n_err::fmt2(
            "error.sourceIncompatibleApiVersion",
            &pkg.manifest.api_version,
            SUPPORTED_API_VERSION,
        ));
    }
    if !is_safe_id(&pkg.manifest.id) {
        return Err(crate::i18n_err::key("error.sourceInvalidId"));
    }
    if parse_semver(&pkg.manifest.version).is_none() || pkg.manifest.version.len() > 32 || pkg.manifest.version.contains("..") || pkg.manifest.version.contains('/') || pkg.manifest.version.contains('\\') {
        return Err(crate::i18n_err::key("error.sourceInvalidVersion"));
    }
    let name = pkg.manifest.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.contains('<') || name.contains('>') {
        return Err(crate::i18n_err::key("error.sourceInvalidName"));
    }
    if pkg.manifest.runtime.kind != "quickjs" {
        return Err(crate::i18n_err::fmt1(
            "error.sourceUnsupportedRuntime",
            &pkg.manifest.runtime.kind,
        ));
    }
    if pkg.manifest.runtime.entry.contains("..") || pkg.manifest.runtime.entry.starts_with('/') || pkg.manifest.runtime.entry.starts_with('\\') {
        return Err(crate::i18n_err::fmt1(
            "error.sourceManifestInvalidField",
            "runtime.entry",
        ));
    }
    let caps = &pkg.manifest.capabilities;
    let has_playback = caps.playback.hls || caps.playback.mp4 || caps.playback.flv;
    let offline_demo = pkg.manifest.network.origins.is_empty()
        && pkg.manifest.network.media_origins.is_empty()
        && pkg.manifest.network.publish_origins.is_empty();
    let has_video_core = caps.detail.episodes && (has_playback || offline_demo);
    if !caps.search || (!has_video_core && !caps.posts) {
        return Err(crate::i18n_err::key("error.sourceMissingCoreCapabilities"));
    }
    if pkg.code.trim().is_empty() {
        return Err(crate::i18n_err::key("error.sourceEmptyCode"));
    }
    if pkg.code.len() > MAX_CODE_BYTES {
        return Err(crate::i18n_err::key("error.sourceCodeSizeExceeded"));
    }
    if let Some(raw_mode) = pkg.manifest.network.mode.as_deref() {
        let mode = raw_mode.trim();
        if !mode.eq_ignore_ascii_case("http") && !mode.eq_ignore_ascii_case("browser") {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                "network.mode",
            ));
        }
    }
    validate_origin_list("network.origins", &pkg.manifest.network.origins, MAX_ORIGINS, true)?;
    validate_origin_list("network.mediaOrigins", &pkg.manifest.network.media_origins, MAX_ORIGINS, true)?;
    validate_origin_list("network.publishOrigins", &pkg.manifest.network.publish_origins, MAX_PUBLISH_ORIGINS, false)?;
    validate_origin_list("updateUrls", &pkg.update_urls, MAX_UPDATE_URLS, false)?;
    if let Some(media) = pkg.manifest.media.as_ref() {
        if let Some(dec) = media.image_decrypt.as_ref() {
            parse_image_decrypt(dec)?;
        }
        if let Some(unwrap) = media.hls_unwrap.as_ref() {
            parse_hls_unwrap(unwrap)?;
        }
        if !media.image_hosts.is_empty() {
            validate_origin_list("media.imageHosts", &media.image_hosts, MAX_ORIGINS, true)?;
            for raw in &media.image_hosts {
                if !is_wildcard_origin(raw) {
                    crate::network_policy::parse_target_with_mode(raw, true).map_err(|e| {
                        crate::i18n_err::fmt3("error.sourceFieldInvalidUrl", "media.imageHosts", raw, e)
                    })?;
                }
            }
        }
        if !media.image_headers.is_empty() {
            parse_image_headers(media, &pkg.manifest.network)?;
        }
    }
    if let Some(raw_aspect) = pkg
        .manifest
        .media
        .as_ref()
        .and_then(|m| m.cover_aspect.as_deref())
    {
        let aspect = raw_aspect.trim();
        if !aspect.eq_ignore_ascii_case("portrait")
            && !aspect.eq_ignore_ascii_case("landscape")
            && !aspect.eq_ignore_ascii_case("square")
            && !aspect.eq_ignore_ascii_case("auto")
        {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                "media.coverAspect",
            ));
        }
    }
    if let Some(cat) = pkg.manifest.catalog.as_ref() {
        if cat.sorts.len() > 16
            || cat.sorts.iter().any(|sort| !sort.is_valid())
            || has_multiple_default_sorts(&cat.sorts)
        {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                "catalog.sorts",
            ));
        }
        if cat.author_sorts.len() > 16
            || cat.author_sorts.iter().any(|sort| !sort.is_valid())
            || has_multiple_default_sorts(&cat.author_sorts)
        {
            return Err(crate::i18n_err::fmt1(
                "error.sourceManifestInvalidField",
                "catalog.authorSorts",
            ));
        }
        if cat.shortcuts.len() > 8 {
            return Err(crate::i18n_err::fmt2(
                "error.sourceFieldCountExceeded",
                "catalog.shortcuts",
                8,
            ));
        }
        for sc in &cat.shortcuts {
            let sc_id = sc.id.trim();
            let sc_label = sc.label.trim();
            if sc_id.is_empty()
                || sc_id.chars().count() > 64
                || sc_label.is_empty()
                || sc_label.chars().count() > 64
                || sc_label.contains('<')
                || sc_label.contains('>')
            {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceCatalogEntryInvalid",
                    "catalog.shortcuts",
                ));
            }
            if let Some(icon) = sc.icon.as_deref() {
                let ic = icon.trim();
                if ic.is_empty() || ic.chars().count() > 24 || ic.contains('<') || ic.contains('>') {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        "catalog.shortcuts.icon",
                    ));
                }
            }
            if sc.sorts.len() > 16
                || sc.sorts.iter().any(|sort| !sort.is_valid())
                || has_multiple_default_sorts(&sc.sorts)
            {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    "catalog.shortcuts.sorts",
                ));
            }
        }
        if cat.channels.len() > 24 {
            return Err(crate::i18n_err::fmt2(
                "error.sourceFieldCountExceeded",
                "catalog.channels",
                24,
            ));
        }
        for ch in &cat.channels {
            let ch_id = ch.id.trim();
            let ch_label = ch.label.trim();
            if ch_id.is_empty()
                || ch_id.chars().count() > 64
                || ch_label.is_empty()
                || ch_label.chars().count() > 64
                || ch_label.contains('<')
                || ch_label.contains('>')
            {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceCatalogEntryInvalid",
                    "catalog.channels",
                ));
            }
            if let Some(icon) = ch.icon.as_deref() {
                let ic = icon.trim();
                if ic.is_empty() || ic.chars().count() > 24 || ic.contains('<') || ic.contains('>') {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        "catalog.channels.icon",
                    ));
                }
            }
            if ch.sorts.len() > 16
                || ch.sorts.iter().any(|sort| !sort.is_valid())
                || has_multiple_default_sorts(&ch.sorts)
            {
                return Err(crate::i18n_err::fmt1(
                    "error.sourceManifestInvalidField",
                    "catalog.channels.sorts",
                ));
            }
            if let Some(preview) = &ch.preview {
                if preview.limit.is_some_and(|limit| !(1..=20).contains(&limit)) {
                    return Err(crate::i18n_err::key("error.sourcePreviewLimitInvalid"));
                }
                for (name, value) in [
                    ("cate", preview.cate.as_deref()),
                    ("moreLabel", preview.more_label.as_deref()),
                    ("moreCate", preview.more_cate.as_deref()),
                    ("moreName", preview.more_name.as_deref()),
                ] {
                    if let Some(text) = value {
                        let text = text.trim();
                        if text.is_empty() || text.chars().count() > 64 || text.contains('<') || text.contains('>') {
                            return Err(crate::i18n_err::fmt1(
                                "error.sourceManifestInvalidField",
                                format!("catalog.channels.preview.{name}"),
                            ));
                        }
                    }
                }
                if preview.more_kind.as_deref().is_some_and(|kind| !matches!(kind, "channel" | "ranks")) {
                    return Err(crate::i18n_err::fmt1(
                        "error.sourceManifestInvalidField",
                        "catalog.channels.preview.moreKind",
                    ));
                }
            }
        }
    }
    if let Some(links) = pkg.manifest.links.as_ref() {
        if let Some(pat) = links.video_id_path_pattern.as_deref() {
            if pat.trim().is_empty() || pat.len() > 128 {
                return Err(crate::i18n_err::key("error.sourceLinkPatternInvalid"));
            }
        }
    }
    if let Some(account) = pkg.manifest.account.as_ref() {
        validate_account_config(account)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum KeyMaterialEncoding {
    Utf8,
    Hex,
    Base64,
}

fn parse_key_encoding(raw: Option<&str>) -> Result<Option<KeyMaterialEncoding>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("utf8") {
        Ok(Some(KeyMaterialEncoding::Utf8))
    } else if trimmed.eq_ignore_ascii_case("hex") {
        Ok(Some(KeyMaterialEncoding::Hex))
    } else if trimmed.eq_ignore_ascii_case("base64") {
        Ok(Some(KeyMaterialEncoding::Base64))
    } else {
        Err(crate::i18n_err::fmt1(
            "error.sourceManifestInvalidField",
            "media.imageDecrypt.keyEncoding",
        ))
    }
}

pub(crate) fn decode_hex_bytes(raw: &str) -> Result<Vec<u8>, ()> {
    let s = raw.trim();
    if s.is_empty() || s.len() > MAX_IMAGE_XOR_KEY_BYTES * 2 || !s.len().is_multiple_of(2) {
        return Err(());
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        let hi = (pair[0] as char).to_digit(16).ok_or(())?;
        let lo = (pair[1] as char).to_digit(16).ok_or(())?;
        out.push(((hi << 4) | lo) as u8);
    }
    Ok(out)
}

fn decode_b64_any(raw: &str) -> Result<Vec<u8>, ()> {
    use base64::engine::general_purpose::STANDARD as B64_STD;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err(());
    }
    B64_STD
        .decode(trimmed.as_bytes())
        .or_else(|_| B64_URL.decode(trimmed.as_bytes()))
        .map_err(|_| ())
}

pub fn decode_16_bytes(raw: &str) -> Result<[u8; 16], String> {
    if raw.len() == 16 && raw.is_ascii() {
        let mut out = [0u8; 16];
        out.copy_from_slice(raw.as_bytes());
        return Ok(out);
    }
    let bytes = decode_b64_any(raw)
        .map_err(|_| crate::i18n_err::key("error.sourceImageDecryptInvalidEncoding"))?;
    bytes
        .try_into()
        .map_err(|_| crate::i18n_err::key("error.sourceImageDecryptInvalidLength"))
}

fn decode_fixed_key_material<const N: usize>(
    raw: &str,
    encoding: Option<KeyMaterialEncoding>,
    field: &str,
) -> Result<[u8; N], String> {
    let bytes = match encoding {
        None => {
            if N == 16 {
                let b = decode_16_bytes(raw)?;
                let mut out = [0u8; N];
                out.copy_from_slice(&b);
                return Ok(out);
            }
            if raw.len() == N && raw.is_ascii() {
                raw.as_bytes().to_vec()
            } else {
                decode_b64_any(raw)
                    .map_err(|_| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field))?
            }
        }
        Some(KeyMaterialEncoding::Utf8) => raw.as_bytes().to_vec(),
        Some(KeyMaterialEncoding::Hex) => decode_hex_bytes(raw)
            .map_err(|_| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field))?,
        Some(KeyMaterialEncoding::Base64) => decode_b64_any(raw)
            .map_err(|_| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field))?,
    };
    bytes.try_into().map_err(|_| {
        if N == 16 && encoding.is_none() {
            crate::i18n_err::key("error.sourceImageDecryptInvalidLength")
        } else {
            crate::i18n_err::fmt1("error.sourceManifestInvalidField", field)
        }
    })
}

fn decode_xor_key_material(
    raw: &str,
    encoding: KeyMaterialEncoding,
) -> Result<Vec<u8>, String> {
    let field = "media.imageDecrypt.key";
    let bytes = match encoding {
        KeyMaterialEncoding::Utf8 => raw.as_bytes().to_vec(),
        KeyMaterialEncoding::Hex => decode_hex_bytes(raw)
            .map_err(|_| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field))?,
        KeyMaterialEncoding::Base64 => decode_b64_any(raw)
            .map_err(|_| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field))?,
    };
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_XOR_KEY_BYTES {
        return Err(crate::i18n_err::fmt1(
            "error.sourceManifestInvalidField",
            field,
        ));
    }
    Ok(bytes)
}

pub fn parse_image_decrypt(cfg: &ImageDecryptConfig) -> Result<ImageDecryptSpec, String> {
    let alg = cfg.algorithm.trim().to_ascii_lowercase();
    let enc = parse_key_encoding(cfg.key_encoding.as_deref())?;
    let invalid = |field: &str| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field);

    match alg.as_str() {
        "aes-128-cbc" => {
            if cfg.offset.is_some()
                || cfg.limit.is_some()
                || cfg.strip_bytes.is_some()
                || cfg.max_scan_bytes.is_some()
            {
                return Err(invalid("media.imageDecrypt"));
            }
            let key_raw = cfg.key.as_deref().ok_or_else(|| invalid("media.imageDecrypt.key"))?;
            let iv_raw = cfg.iv.as_deref().ok_or_else(|| invalid("media.imageDecrypt.iv"))?;
            let key = decode_fixed_key_material::<16>(key_raw, enc, "media.imageDecrypt.key")?;
            let iv = decode_fixed_key_material::<16>(iv_raw, enc, "media.imageDecrypt.iv")?;
            Ok(ImageDecryptSpec::Aes128Cbc { key, iv })
        }
        "aes-128-ecb" => {
            if cfg.iv.is_some()
                || cfg.offset.is_some()
                || cfg.limit.is_some()
                || cfg.strip_bytes.is_some()
                || cfg.max_scan_bytes.is_some()
            {
                return Err(invalid("media.imageDecrypt"));
            }
            let key_raw = cfg.key.as_deref().ok_or_else(|| invalid("media.imageDecrypt.key"))?;
            let key = decode_fixed_key_material::<16>(key_raw, enc, "media.imageDecrypt.key")?;
            Ok(ImageDecryptSpec::Aes128Ecb { key })
        }
        "aes-256-cbc" => {
            if cfg.offset.is_some()
                || cfg.limit.is_some()
                || cfg.strip_bytes.is_some()
                || cfg.max_scan_bytes.is_some()
            {
                return Err(invalid("media.imageDecrypt"));
            }
            let key_raw = cfg.key.as_deref().ok_or_else(|| invalid("media.imageDecrypt.key"))?;
            let iv_raw = cfg.iv.as_deref().ok_or_else(|| invalid("media.imageDecrypt.iv"))?;
            let key = decode_fixed_key_material::<32>(key_raw, enc, "media.imageDecrypt.key")?;
            let iv = decode_fixed_key_material::<16>(iv_raw, enc, "media.imageDecrypt.iv")?;
            Ok(ImageDecryptSpec::Aes256Cbc { key, iv })
        }
        "aes-256-ecb" => {
            if cfg.iv.is_some()
                || cfg.offset.is_some()
                || cfg.limit.is_some()
                || cfg.strip_bytes.is_some()
                || cfg.max_scan_bytes.is_some()
            {
                return Err(invalid("media.imageDecrypt"));
            }
            let key_raw = cfg.key.as_deref().ok_or_else(|| invalid("media.imageDecrypt.key"))?;
            let key = decode_fixed_key_material::<32>(key_raw, enc, "media.imageDecrypt.key")?;
            Ok(ImageDecryptSpec::Aes256Ecb { key })
        }
        "xor" => {
            if cfg.iv.is_some() || cfg.strip_bytes.is_some() || cfg.max_scan_bytes.is_some() {
                return Err(invalid("media.imageDecrypt"));
            }
            let key_raw = cfg.key.as_deref().ok_or_else(|| invalid("media.imageDecrypt.key"))?;
            let key = decode_xor_key_material(key_raw, enc.unwrap_or(KeyMaterialEncoding::Utf8))?;
            let offset = cfg.offset.unwrap_or(0);
            if offset > MAX_IMAGE_OFFSET_BYTES {
                return Err(invalid("media.imageDecrypt.offset"));
            }
            if let Some(limit) = cfg.limit {
                if !(1..=MAX_IMAGE_LIMIT_BYTES).contains(&limit) {
                    return Err(invalid("media.imageDecrypt.limit"));
                }
            }
            Ok(ImageDecryptSpec::Xor {
                key,
                offset: offset as usize,
                limit: cfg.limit.map(|l| l as usize),
            })
        }
        "prefix-strip" => {
            if cfg.key.is_some()
                || cfg.iv.is_some()
                || cfg.key_encoding.is_some()
                || cfg.offset.is_some()
                || cfg.limit.is_some()
            {
                return Err(invalid("media.imageDecrypt"));
            }
            if let Some(strip) = cfg.strip_bytes {
                if cfg.max_scan_bytes.is_some() {
                    return Err(invalid("media.imageDecrypt"));
                }
                if !(1..=MAX_IMAGE_STRIP_BYTES).contains(&strip) {
                    return Err(invalid("media.imageDecrypt.stripBytes"));
                }
                Ok(ImageDecryptSpec::PrefixStrip {
                    strip_bytes: strip as usize,
                })
            } else {
                let max_scan = cfg.max_scan_bytes.unwrap_or(MAX_IMAGE_SCAN_BYTES);
                if !(MIN_IMAGE_SCAN_BYTES..=MAX_IMAGE_SCAN_BYTES).contains(&max_scan) {
                    return Err(invalid("media.imageDecrypt.maxScanBytes"));
                }
                Ok(ImageDecryptSpec::MagicScan {
                    max_scan_bytes: max_scan as usize,
                })
            }
        }
        "magic-scan" => {
            if cfg.key.is_some()
                || cfg.iv.is_some()
                || cfg.key_encoding.is_some()
                || cfg.offset.is_some()
                || cfg.limit.is_some()
                || cfg.strip_bytes.is_some()
            {
                return Err(invalid("media.imageDecrypt"));
            }
            let max_scan = cfg.max_scan_bytes.unwrap_or(MAX_IMAGE_SCAN_BYTES);
            if !(MIN_IMAGE_SCAN_BYTES..=MAX_IMAGE_SCAN_BYTES).contains(&max_scan) {
                return Err(invalid("media.imageDecrypt.maxScanBytes"));
            }
            Ok(ImageDecryptSpec::MagicScan {
                max_scan_bytes: max_scan as usize,
            })
        }
        _ => Err(crate::i18n_err::fmt1(
            "error.sourceImageDecryptUnsupportedAlg",
            &cfg.algorithm,
        )),
    }
}

pub fn parse_image_headers(
    media: &SourceMediaConfig,
    network: &SourceNetwork,
) -> Result<Option<ImageHeadersPolicy>, String> {
    if media.image_headers.is_empty() {
        return Ok(None);
    }
    let invalid = || crate::i18n_err::fmt1("error.sourceManifestInvalidField", "media.imageHeaders");
    let mut referer: Option<String> = None;
    let mut user_agent: Option<String> = None;
    for (raw_key, raw_val) in &media.image_headers {
        let key = raw_key.trim();
        if key.eq_ignore_ascii_case("referer") {
            if referer.is_some() {
                return Err(invalid());
            }
            let val = crate::media_referer::validate_stream_referer(raw_val).ok_or_else(invalid)?;
            referer = Some(val);
        } else if key.eq_ignore_ascii_case("user-agent") {
            if user_agent.is_some() {
                return Err(invalid());
            }
            let val = crate::media_referer::validate_stream_user_agent(raw_val).ok_or_else(invalid)?;
            user_agent = Some(val);
        } else {
            // Strictly reject Cookie, Authorization, Host, and any non-whitelisted header.
            return Err(invalid());
        }
    }
    let allowed_origins = if !media.image_hosts.is_empty() {
        media.image_hosts.clone()
    } else {
        network
            .origins
            .iter()
            .chain(network.media_origins.iter())
            .cloned()
            .collect()
    };
    Ok(Some(ImageHeadersPolicy {
        referer,
        user_agent,
        allowed_origins,
    }))
}

pub fn parse_hls_unwrap(cfg: &HlsUnwrapConfig) -> Result<HlsUnwrapSpec, String> {
    let invalid = |field: &str| crate::i18n_err::fmt1("error.sourceManifestInvalidField", field);
    let kind = cfg.kind.trim().to_ascii_lowercase();
    match kind.as_str() {
        "png-chunk" => {
            if cfg.strip_bytes.is_some()
                || cfg.max_scan_bytes.is_some()
                || cfg.allow_fmp4.is_some()
            {
                return Err(invalid("media.hlsUnwrap"));
            }
            let chunk_raw = cfg.chunk.as_deref().ok_or_else(|| invalid("media.hlsUnwrap.chunk"))?;
            let chunk_bytes = chunk_raw.as_bytes();
            if chunk_bytes.len() != 4
                || !chunk_bytes[0].is_ascii_lowercase()
                || !chunk_bytes.iter().all(u8::is_ascii_alphabetic)
            {
                return Err(invalid("media.hlsUnwrap.chunk"));
            }
            let chunk: [u8; 4] = chunk_bytes
                .try_into()
                .map_err(|_| invalid("media.hlsUnwrap.chunk"))?;
            let enc_raw = cfg
                .encoding
                .as_deref()
                .ok_or_else(|| invalid("media.hlsUnwrap.encoding"))?;
            let encoding = if enc_raw.eq_ignore_ascii_case("flag-zlib") {
                HlsUnwrapEncoding::FlagZlib
            } else if enc_raw.eq_ignore_ascii_case("raw") {
                HlsUnwrapEncoding::Raw
            } else if enc_raw.eq_ignore_ascii_case("zlib") {
                HlsUnwrapEncoding::Zlib
            } else {
                return Err(invalid("media.hlsUnwrap.encoding"));
            };
            Ok(HlsUnwrapSpec::PngChunk { chunk, encoding })
        }
        "prefix-strip" => {
            if cfg.chunk.is_some()
                || cfg.encoding.is_some()
                || cfg.max_scan_bytes.is_some()
                || cfg.allow_fmp4.is_some()
            {
                return Err(invalid("media.hlsUnwrap"));
            }
            let strip = cfg
                .strip_bytes
                .ok_or_else(|| invalid("media.hlsUnwrap.stripBytes"))?;
            if !(1..=MAX_HLS_STRIP_BYTES).contains(&strip) {
                return Err(invalid("media.hlsUnwrap.stripBytes"));
            }
            Ok(HlsUnwrapSpec::PrefixStrip {
                strip_bytes: strip as usize,
            })
        }
        "ts-sync" => {
            if cfg.chunk.is_some() || cfg.encoding.is_some() || cfg.strip_bytes.is_some() {
                return Err(invalid("media.hlsUnwrap"));
            }
            let max_scan = cfg.max_scan_bytes.unwrap_or(MAX_HLS_SCAN_BYTES);
            if !(1..=MAX_HLS_SCAN_BYTES).contains(&max_scan) {
                return Err(invalid("media.hlsUnwrap.maxScanBytes"));
            }
            Ok(HlsUnwrapSpec::TsSync {
                max_scan_bytes: max_scan as usize,
                allow_fmp4: cfg.allow_fmp4.unwrap_or(false),
            })
        }
        _ => Err(invalid("media.hlsUnwrap.kind")),
    }
}

#[cfg(test)]
mod catalog_sort_tests {
    use super::{CatalogChannel, CatalogSort};
    use serde_json::json;

    #[test]
    fn catalog_sorts_accept_legacy_strings_and_named_entries() {
        let channel: CatalogChannel = serde_json::from_value(json!({
            "id": "featured",
            "label": "Featured",
            "sorts": [
                "latest",
                { "key": "hot_window", "name": "当前热播", "default": true }
            ]
        }))
        .expect("catalog channel should accept both sort shapes");

        assert_eq!(channel.sorts[0], CatalogSort::Key("latest".into()));
        assert_eq!(
            channel.sorts[1],
            CatalogSort::Named {
                key: "hot_window".into(),
                name: "当前热播".into(),
                default: true
            }
        );
    }

    fn base_account_pkg_json(account: serde_json::Value) -> serde_json::Value {
        json!({
            "schemaVersion": 1,
            "manifest": {
                "schemaVersion": 1,
                "id": "com.example.account-test",
                "name": "账号测试源",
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
                "account": account
            },
            "code": "module.exports = { search() {}, detail() {}, playback() {} };"
        })
    }

    #[test]
    fn account_manifest_accepts_otp_captcha_and_reserved_turnstile() {
        let raw = base_account_pkg_json(json!({
            "login": {
                "fields": [
                    { "name": "email", "type": "email", "label": "邮箱", "autoComplete": "email" },
                    { "name": "password", "type": "password", "label": "密码", "minLength": 6, "maxLength": 64, "autoComplete": "current-password" },
                    { "name": "captcha", "type": "captcha", "label": "图形验证码", "purpose": "login" },
                    { "name": "cfToken", "type": "turnstile", "label": "安全验证", "required": false, "siteKey": "0x4AAAAAAA_demo", "action": "login" }
                ],
                "submitLabel": "立即登录",
                "notice": "请使用注册邮箱登录"
            },
            "register": {
                "enabled": true,
                "fields": [
                    { "name": "email", "type": "email", "label": "邮箱", "autoComplete": "email" },
                    { "name": "emailCode", "type": "code", "label": "邮箱验证码", "targetField": "email", "purpose": "register", "sendLabel": "发送验证码", "cooldownSecs": 60, "autoComplete": "one-time-code" },
                    { "name": "password", "type": "password", "label": "密码", "minLength": 8, "autoComplete": "new-password" },
                    { "name": "confirmPassword", "type": "password", "label": "确认密码", "confirmOf": "password", "autoComplete": "new-password" },
                    { "name": "inviteCode", "type": "text", "label": "邀请码", "required": false, "maxLength": 32 }
                ]
            },
            "features": {
                "favorites": false,
                "history": true,
                "following": false,
                "profile": false
            }
        }));
        let pkg: super::SourcePackage = serde_json::from_value(raw).expect("valid account manifest should deserialize");
        super::validate_package(&pkg).expect("valid account manifest should pass validation");
        let acc = pkg.manifest.account.as_ref().expect("account config should be present");
        assert_eq!(acc.features.as_ref().and_then(|f| f.favorites), Some(false));
        assert_eq!(acc.login.as_ref().and_then(|l| l.fields.as_ref()).map(Vec::len), Some(4));
        assert_eq!(acc.register.as_ref().and_then(|r| r.fields.as_ref()).map(Vec::len), Some(5));
    }

    #[test]
    fn account_manifest_rejects_reserved_names_invalid_refs_and_disabled_login() {
        let invalid_cases: Vec<(&str, serde_json::Value)> = vec![
            ("reserved __proto__", json!({
                "login": { "fields": [{ "name": "__proto__", "type": "text", "label": "坏键" }] }
            })),
            ("reserved fields", json!({
                "login": { "fields": [{ "name": "fields", "type": "text", "label": "坏键" }] }
            })),
            ("reserved challenges", json!({
                "login": { "fields": [{ "name": "challenges", "type": "text", "label": "坏键" }] }
            })),
            ("disabled login", json!({
                "login": { "enabled": false }
            })),
            ("code missing targetField", json!({
                "register": { "fields": [
                    { "name": "email", "type": "email", "label": "邮箱" },
                    { "name": "code", "type": "code", "label": "验证码" }
                ] }
            })),
            ("code targeting password", json!({
                "register": { "fields": [
                    { "name": "password", "type": "password", "label": "密码" },
                    { "name": "code", "type": "code", "label": "验证码", "targetField": "password" }
                ] }
            })),
            ("confirmOf self-ref", json!({
                "register": { "fields": [
                    { "name": "password", "type": "password", "label": "密码", "confirmOf": "password" }
                ] }
            })),
            ("confirmOf non-password", json!({
                "register": { "fields": [
                    { "name": "email", "type": "email", "label": "邮箱" },
                    { "name": "password", "type": "password", "label": "密码", "confirmOf": "email" }
                ] }
            })),
            ("non-turnstile siteKey", json!({
                "login": { "fields": [
                    { "name": "username", "type": "text", "label": "账号", "siteKey": "0x123" }
                ] }
            })),
            ("html tag in label", json!({
                "login": { "fields": [
                    { "name": "username", "type": "text", "label": "<script>alert(1)</script>" }
                ] }
            })),
            ("invalid autoComplete", json!({
                "login": { "fields": [
                    { "name": "username", "type": "text", "label": "账号", "autoComplete": "cc-number" }
                ] }
            })),
            ("too many fields", json!({
                "login": {
                    "fields": (0..13).map(|i| json!({
                        "name": format!("f{i}"),
                        "type": "text",
                        "label": format!("字段{i}")
                    })).collect::<Vec<_>>()
                }
            })),
            ("empty explicit fields when enabled", json!({
                "register": { "enabled": true, "fields": [] }
            })),
        ];

        for (case, account_json) in invalid_cases {
            let pkg: super::SourcePackage = serde_json::from_value(base_account_pkg_json(account_json))
                .unwrap_or_else(|e| panic!("case '{case}' should deserialize: {e}"));
            assert!(
                super::validate_package(&pkg).is_err(),
                "case '{case}' should fail validate_package"
            );
        }

        // register.enabled = false with omitted fields MUST be accepted.
        let disabled_reg: super::SourcePackage = serde_json::from_value(base_account_pkg_json(json!({
            "register": { "enabled": false }
        })))
        .expect("disabled register should deserialize");
        super::validate_package(&disabled_reg).expect("disabled register without fields should pass");
    }
}
