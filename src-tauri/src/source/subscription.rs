//! Subscription list parser (Base58 / Base64 / JSON) and generic MacCMS v10 QuickJS adapter.
//!
//! Pure-shell boundary: contains zero hardcoded site domains, API keys, or site-specific rules.
//! Every imported endpoint is validated through `network_policy::parse_target`, restricted to
//! HTTPS origins, and runs inside the standard QuickJS sandbox with origin-scoped `host.fetch`.

use super::manifest::{
    is_safe_id, validate_package, CatalogCapabilities, CatalogChannel, DetailCapabilities,
    PlaybackCapabilities, SourceCapabilities, SourceCatalogConfig, SourceManifest, SourceNetwork,
    SourcePackage, SourceRuntime, CURRENT_SCHEMA_VERSION, MAX_IMPORT_PAYLOAD_BYTES,
    SUPPORTED_API_VERSION,
};
use super::runtime::host_http_request;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use url::Url;

pub const MAX_SUBSCRIPTION_ITEMS: usize = 200;
const MAX_PROBED_CHANNELS: usize = 24;
const MAX_PROBE_BYTES: usize = 256 * 1024;
const MAX_BASE58_DECODED_BYTES: usize = 512 * 1024;
const MAX_BASE58_INPUT_BYTES: usize = 768 * 1024;
const MAX_BASE64_INPUT_BYTES: usize = MAX_IMPORT_PAYLOAD_BYTES.div_ceil(3) * 4;
const BASE58_ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_DECODE_TABLE: [u8; 128] = {
    let mut table = [255u8; 128];
    let mut i = 0;
    while i < BASE58_ALPHABET.len() {
        table[BASE58_ALPHABET[i] as usize] = i as u8;
        i += 1;
    }
    table
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionSitePreview {
    pub id: String,
    pub key: String,
    pub name: String,
    pub api: String,
    pub origin: String,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionPreview {
    pub format: String,
    pub total_count: usize,
    pub skipped_http_count: usize,
    pub skipped_unsupported_count: usize,
    pub items: Vec<SubscriptionSitePreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionSiteInput {
    pub id: Option<String>,
    pub name: String,
    pub api: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionProbeResult {
    pub id: String,
    pub ok: bool,
    pub ms: u64,
    pub playable: bool,
    pub reason: Option<String>,
}

fn sha256_short_hex(text: &str) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
    let mut out = String::with_capacity(8);
    for b in &digest.as_ref()[..4] {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn trim_limbs(limbs: &[u64]) -> &[u64] {
    let mut len = limbs.len();
    while len > 0 && limbs[len - 1] == 0 {
        len -= 1;
    }
    &limbs[..len]
}

fn trim_limbs_vec(limbs: &mut Vec<u64>) {
    while limbs.last() == Some(&0) {
        limbs.pop();
    }
}

fn limbs_add(a: &[u64], b: &[u64]) -> Vec<u64> {
    let len = a.len().max(b.len());
    let mut out = Vec::with_capacity(len + 1);
    let mut carry = 0u128;
    for i in 0..len {
        let sum = (*a.get(i).unwrap_or(&0) as u128) + (*b.get(i).unwrap_or(&0) as u128) + carry;
        out.push(sum as u64);
        carry = sum >> 64;
    }
    if carry > 0 {
        out.push(carry as u64);
    }
    out
}

fn limbs_add_at(dst: &mut Vec<u64>, src: &[u64], offset: usize) {
    if src.is_empty() {
        return;
    }
    if dst.len() < offset + src.len() {
        dst.resize(offset + src.len(), 0);
    }
    let mut carry = 0u128;
    for (i, &val) in src.iter().enumerate() {
        let sum = (dst[offset + i] as u128) + (val as u128) + carry;
        dst[offset + i] = sum as u64;
        carry = sum >> 64;
    }
    let mut idx = offset + src.len();
    while carry > 0 {
        if idx == dst.len() {
            dst.push(carry as u64);
            break;
        }
        let sum = (dst[idx] as u128) + carry;
        dst[idx] = sum as u64;
        carry = sum >> 64;
        idx += 1;
    }
}

fn limbs_sub_assign(dst: &mut Vec<u64>, src: &[u64]) {
    let mut borrow = 0u128;
    for (i, &val) in src.iter().enumerate() {
        let cur = dst[i] as u128;
        let sub = (val as u128) + borrow;
        if cur >= sub {
            dst[i] = (cur - sub) as u64;
            borrow = 0;
        } else {
            dst[i] = ((1u128 << 64) + cur - sub) as u64;
            borrow = 1;
        }
    }
    let mut idx = src.len();
    while borrow > 0 && idx < dst.len() {
        if dst[idx] > 0 {
            dst[idx] -= 1;
            borrow = 0;
        } else {
            dst[idx] = u64::MAX;
            idx += 1;
        }
    }
    trim_limbs_vec(dst);
}

fn limbs_mul_schoolbook(a: &[u64], b: &[u64]) -> Vec<u64> {
    let mut out = vec![0u64; a.len() + b.len()];
    for (i, &av) in a.iter().enumerate() {
        if av == 0 {
            continue;
        }
        let mut carry = 0u128;
        for (j, &bv) in b.iter().enumerate() {
            let acc = (out[i + j] as u128) + (av as u128) * (bv as u128) + carry;
            out[i + j] = acc as u64;
            carry = acc >> 64;
        }
        out[i + b.len()] = carry as u64;
    }
    trim_limbs_vec(&mut out);
    out
}

fn limbs_mul(a: &[u64], b: &[u64]) -> Vec<u64> {
    let a = trim_limbs(a);
    let b = trim_limbs(b);
    if a.is_empty() || b.is_empty() {
        return Vec::new();
    }
    if a.len().min(b.len()) <= 32 {
        return limbs_mul_schoolbook(a, b);
    }
    let m = a.len().max(b.len()) / 2;
    let (a_lo, a_hi) = if a.len() > m {
        (trim_limbs(&a[..m]), trim_limbs(&a[m..]))
    } else {
        (a, &[][..])
    };
    let (b_lo, b_hi) = if b.len() > m {
        (trim_limbs(&b[..m]), trim_limbs(&b[m..]))
    } else {
        (b, &[][..])
    };
    let mut out = vec![0u64; a.len() + b.len()];
    if a_hi.is_empty() {
        let lo = limbs_mul(a_lo, b_lo);
        let hi = limbs_mul(a_lo, b_hi);
        limbs_add_at(&mut out, &lo, 0);
        limbs_add_at(&mut out, &hi, m);
    } else if b_hi.is_empty() {
        let lo = limbs_mul(a_lo, b_lo);
        let hi = limbs_mul(a_hi, b_lo);
        limbs_add_at(&mut out, &lo, 0);
        limbs_add_at(&mut out, &hi, m);
    } else {
        let z0 = limbs_mul(a_lo, b_lo);
        let z2 = limbs_mul(a_hi, b_hi);
        let a_sum = limbs_add(a_lo, a_hi);
        let b_sum = limbs_add(b_lo, b_hi);
        let mut z1 = limbs_mul(&a_sum, &b_sum);
        limbs_sub_assign(&mut z1, &z0);
        limbs_sub_assign(&mut z1, &z2);
        limbs_add_at(&mut out, &z0, 0);
        limbs_add_at(&mut out, &z1, m);
        limbs_add_at(&mut out, &z2, m * 2);
    }
    trim_limbs_vec(&mut out);
    out
}

fn base58_horner_limbs(digits: &[u8]) -> Vec<u64> {
    const CHUNK_DIGITS: usize = 10;
    let mut limbs: Vec<u64> = Vec::with_capacity(digits.len() / 10 + 1);
    for chunk in digits.chunks(CHUNK_DIGITS) {
        let mut val = 0u128;
        let mut mult = 1u128;
        for &d in chunk {
            val = val * 58 + d as u128;
            mult *= 58;
        }
        let mut carry = val;
        for limb in limbs.iter_mut() {
            let acc = (*limb as u128) * mult + carry;
            *limb = acc as u64;
            carry = acc >> 64;
        }
        if carry > 0 {
            limbs.push(carry as u64);
        }
    }
    trim_limbs_vec(&mut limbs);
    limbs
}

fn base58_pow_limbs(mut exp: usize) -> Vec<u64> {
    let mut base = vec![58u64];
    let mut res = vec![1u64];
    while exp > 0 {
        if exp & 1 == 1 {
            res = limbs_mul(&res, &base);
        }
        exp >>= 1;
        if exp > 0 {
            base = limbs_mul(&base, &base);
        }
    }
    res
}

pub(crate) fn decode_base58(input: &str) -> Result<Vec<u8>, String> {
    const LEAF_DIGITS: usize = 256;
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n_err::key("error.subscriptionBase58Empty"));
    }
    // Single-pass O(N) validation & whitespace stripping rejects invalid/oversized payloads upfront.
    let mut leading_zeros = 0usize;
    let mut saw_nonzero = false;
    let mut digits = Vec::with_capacity(trimmed.len().min(MAX_BASE58_INPUT_BYTES));
    for b in trimmed.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b >= 128 {
            return Err(crate::i18n_err::key("error.subscriptionBase58InvalidChar"));
        }
        let digit = BASE58_DECODE_TABLE[b as usize];
        if digit == 255 {
            return Err(crate::i18n_err::key("error.subscriptionBase58InvalidChar"));
        }
        if !saw_nonzero {
            if digit == 0 {
                leading_zeros += 1;
                if leading_zeros > MAX_BASE58_DECODED_BYTES {
                    return Err(crate::i18n_err::key("error.subscriptionSizeExceeded"));
                }
                continue;
            }
            saw_nonzero = true;
        }
        if digits.len() >= MAX_BASE58_INPUT_BYTES {
            return Err(crate::i18n_err::key("error.subscriptionSizeExceeded"));
        }
        digits.push(digit);
    }
    if digits.is_empty() {
        return Ok(vec![0u8; leading_zeros]);
    }
    let min_decoded = leading_zeros + (digits.len().saturating_sub(1) * 732) / 1000;
    if min_decoded >= MAX_BASE58_DECODED_BYTES {
        return Err(crate::i18n_err::key("error.subscriptionSizeExceeded"));
    }

    // Divide-and-conquer binary-tree radix conversion with Karatsuba multiplication avoids O(N²) stalls.
    let limbs = if digits.len() <= LEAF_DIGITS {
        base58_horner_limbs(&digits)
    } else {
        let mut chunks: Vec<Vec<u64>> = digits
            .rchunks(LEAF_DIGITS)
            .map(base58_horner_limbs)
            .collect();
        let mut pow = base58_pow_limbs(LEAF_DIGITS);
        while chunks.len() > 1 {
            let mut next = Vec::with_capacity(chunks.len().div_ceil(2));
            let mut iter = chunks.into_iter();
            while let Some(lo) = iter.next() {
                if let Some(hi) = iter.next() {
                    let mut combined = limbs_mul(&hi, &pow);
                    limbs_add_at(&mut combined, &lo, 0);
                    trim_limbs_vec(&mut combined);
                    next.push(combined);
                } else {
                    next.push(lo);
                }
            }
            chunks = next;
            if chunks.len() > 1 {
                pow = limbs_mul(&pow, &pow);
            }
        }
        chunks.pop().unwrap_or_default()
    };
    drop(digits);

    let payload_bytes = limbs
        .last()
        .map_or(0, |&top| (limbs.len() - 1) * 8 + (8 - (top.leading_zeros() as usize / 8)));
    if leading_zeros + payload_bytes > MAX_BASE58_DECODED_BYTES {
        return Err(crate::i18n_err::key("error.subscriptionSizeExceeded"));
    }
    let mut out = Vec::with_capacity(leading_zeros + payload_bytes);
    out.resize(leading_zeros, 0);
    if let Some((&top, rest)) = limbs.split_last() {
        let skip = top.leading_zeros() as usize / 8;
        out.extend_from_slice(&top.to_be_bytes()[skip..]);
        for &limb in rest.iter().rev() {
            out.extend_from_slice(&limb.to_be_bytes());
        }
    }
    Ok(out)
}

fn is_subscription_json(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.contains_key("manifest") && obj.contains_key("code") {
        return false;
    }
    obj.get("api_site").and_then(Value::as_object).is_some()
        || obj.get("sites").and_then(Value::as_array).is_some()
}

fn try_parse_json_bytes(bytes: &[u8]) -> Option<Value> {
    if bytes.len() > MAX_IMPORT_PAYLOAD_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let clean = text.trim_start_matches('\u{feff}').trim();
    if !clean.starts_with('{') {
        return None;
    }
    // Fast-path skip non-subscription JSON objects (e.g. multi-megabyte source bundles) before
    // building a full `serde_json::Value` AST.
    if !clean.contains("\"api_site\"") && !clean.contains("\"sites\"") {
        return None;
    }
    let val: Value = serde_json::from_str(clean).ok()?;
    is_subscription_json(&val).then_some(val)
}

fn decode_subscription_json(raw: &str) -> Option<Value> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty()
        || trimmed.starts_with(super::manifest::SHARE_CODE_PREFIX)
        || trimmed.starts_with(super::manifest::SHARE_BUNDLE_PREFIX)
    {
        return None;
    }
    // 1. Plain JSON
    if let Some(val) = try_parse_json_bytes(trimmed.as_bytes()) {
        return Some(val);
    }
    if trimmed.starts_with('{') {
        return None;
    }
    // 2. Base64 / Base64URL (short-circuit: only try URL-safe when standard decode fails;
    // avoid allocating `compact` when the input already contains no whitespace).
    let compact: Cow<'_, str> = if !trimmed.chars().any(char::is_whitespace) {
        if trimmed.len() < 16 || trimmed.len() > MAX_BASE64_INPUT_BYTES {
            return None;
        }
        Cow::Borrowed(trimmed)
    } else {
        let mut buf = String::with_capacity(trimmed.len().min(MAX_BASE64_INPUT_BYTES + 1));
        for ch in trimmed.chars() {
            if !ch.is_whitespace() {
                if buf.len() + ch.len_utf8() > MAX_BASE64_INPUT_BYTES {
                    return None;
                }
                buf.push(ch);
            }
        }
        if buf.len() < 16 {
            return None;
        }
        Cow::Owned(buf)
    };
    let b64_decoded = B64_STD
        .decode(compact.as_bytes())
        .or_else(|_| B64_URL.decode(compact.trim_end_matches('=').as_bytes()));
    if let Ok(decoded) = b64_decoded {
        let parsed = try_parse_json_bytes(&decoded);
        drop(decoded);
        if parsed.is_some() {
            return parsed;
        }
    }
    // 3. Base58 (e.g. MoonTV / LunaTV `format=2`; capped at MAX_BASE58_DECODED_BYTES).
    if compact.len() <= MAX_BASE58_INPUT_BYTES {
        let decoded = decode_base58(&compact);
        drop(compact);
        if let Ok(decoded) = decoded {
            return try_parse_json_bytes(&decoded);
        }
    }
    None
}

fn sanitize_label(raw: &str, fallback: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|&c| !matches!(c, '<' | '>' | '\r' | '\n' | '\t'))
        .collect();
    let trimmed = cleaned.trim();
    let chosen = if trimmed.is_empty() { fallback } else { trimmed };
    chosen.chars().take(max_chars).collect()
}

fn make_source_id(host: &str, api: &str, used: &mut HashSet<String>) -> String {
    let mut slug = String::from("maccms.");
    for ch in host.to_ascii_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '-' | '_') {
            slug.push(ch);
        } else {
            slug.push('-');
        }
    }
    while slug.ends_with('.') || slug.ends_with('-') || slug.ends_with('_') {
        slug.pop();
    }
    if slug.len() > 80 {
        slug.truncate(80);
        while slug.ends_with('.') || slug.ends_with('-') || slug.ends_with('_') {
            slug.pop();
        }
    }
    if slug.len() < 3 || !is_safe_id(&slug) {
        slug = format!("maccms.{}", sha256_short_hex(api));
    }
    if used.contains(&slug) {
        let suffix = sha256_short_hex(api);
        let base = if slug.len() > 86 { &slug[..86] } else { &slug };
        slug = format!("{base}.{suffix}");
    }
    used.insert(slug.clone());
    slug
}

fn canonical_api_url(parsed: &Url) -> String {
    let mut normalized = parsed.clone();
    normalized.set_fragment(None);
    let trimmed_path = normalized.path().trim_end_matches('/').to_string();
    if !trimmed_path.is_empty() {
        normalized.set_path(&trimmed_path);
    }
    normalized.to_string()
}

/// Detect and parse a MacCMS subscription payload (`api_site` or TVBox `sites` with `type: 1`).
/// Returns `Ok(None)` when the input is not a subscription list (e.g. a standard single source).
pub(crate) fn parse_subscription(
    raw: &str,
    installed_ids: &HashSet<String>,
) -> Result<Option<SubscriptionPreview>, String> {
    let Some(val) = decode_subscription_json(raw) else {
        return Ok(None);
    };
    let Some(obj) = val.as_object() else {
        return Ok(None);
    };

    let mut raw_entries: Vec<(String, String, String)> = Vec::new();
    let mut skipped_unsupported = 0usize;
    let format: String;

    if let Some(api_site) = obj.get("api_site").and_then(Value::as_object) {
        format = "api_site".into();
        for (key, entry) in api_site {
            let Some(item) = entry.as_object() else {
                skipped_unsupported += 1;
                continue;
            };
            let api = item
                .get("api")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(key)
                .trim()
                .to_string();
            if api.is_empty() {
                skipped_unsupported += 1;
                continue;
            }
            raw_entries.push((key.clone(), name, api));
        }
    } else if let Some(sites) = obj.get("sites").and_then(Value::as_array) {
        format = "tvbox_maccms".into();
        for entry in sites {
            let Some(item) = entry.as_object() else {
                skipped_unsupported += 1;
                continue;
            };
            let site_type = item.get("type").and_then(Value::as_i64).unwrap_or(-1);
            let api = item
                .get("api")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let key = item
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(&key)
                .trim()
                .to_string();
            // Only accept standard MacCMS v10 JSON endpoints (`type: 1` or explicit HTTP(S) `/provide/vod`).
            let is_http = api.starts_with("https://") || api.starts_with("http://");
            let is_maccms = is_http && (site_type == 1 || api.contains("/provide/vod"));
            if !is_maccms {
                skipped_unsupported += 1;
                continue;
            }
            raw_entries.push((if key.is_empty() { name.clone() } else { key }, name, api));
        }
    } else {
        return Ok(None);
    }

    let total_count = raw_entries.len() + skipped_unsupported;
    let mut skipped_http = 0usize;
    let mut seen_apis = HashSet::new();
    let mut used_ids = HashSet::new();
    let mut items = Vec::new();

    for (key, name, api) in raw_entries {
        if items.len() >= MAX_SUBSCRIPTION_ITEMS {
            break;
        }
        let parsed = match crate::network_policy::parse_target(&api) {
            Ok(u) => u,
            Err(_) => {
                skipped_unsupported += 1;
                continue;
            }
        };
        if parsed.scheme() != "https" {
            skipped_http += 1;
            continue;
        }
        let canonical = canonical_api_url(&parsed);
        if !seen_apis.insert(canonical.clone()) {
            continue;
        }
        let host = parsed.host_str().unwrap_or("source");
        let origin = parsed.origin().ascii_serialization();
        let id = make_source_id(host, &canonical, &mut used_ids);
        let safe_name = sanitize_label(&name, host, 80);
        items.push(SubscriptionSitePreview {
            installed: installed_ids.contains(&id),
            id,
            key: sanitize_label(&key, host, 64),
            name: safe_name,
            api: canonical,
            origin,
        });
    }

    if items.is_empty() {
        if format == "tvbox_maccms" && skipped_unsupported > 0 && skipped_http == 0 {
            return Err(crate::i18n_err::key("error.subscriptionTvboxJarOnly"));
        }
        if skipped_http > 0 {
            return Err(crate::i18n_err::fmt1(
                "error.subscriptionNoHttpsSites",
                skipped_http,
            ));
        }
        return Err(crate::i18n_err::key("error.subscriptionNoMaccmsSites"));
    }

    Ok(Some(SubscriptionPreview {
        format,
        total_count,
        skipped_http_count: skipped_http,
        skipped_unsupported_count: skipped_unsupported,
        items,
    }))
}

fn append_query(base: &str, suffix: &str) -> String {
    if let Ok(mut outer) = Url::parse(base) {
        let pairs: Vec<(String, String)> = outer
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        if pairs.len() == 1
            && pairs[0].0 == "url"
            && (pairs[0].1.starts_with("https://") || pairs[0].1.starts_with("http://"))
        {
            let inner = &pairs[0].1;
            let merged = if inner.contains('?') {
                format!("{inner}&{suffix}")
            } else {
                format!("{inner}?{suffix}")
            };
            outer.query_pairs_mut().clear().append_pair("url", &merged);
            return outer.to_string();
        }
    }
    if base.contains('?') {
        format!("{base}&{suffix}")
    } else {
        format!("{base}?{suffix}")
    }
}

/// Extracts MacCMS `ac=list` categories into `catalog.channels`.
///
/// Multi-level MacCMS sites usually attach videos only to leaf categories (`type_pid != 0`),
/// leaving parent nodes (`type_pid == 0`) with 0 items when queried directly. Prefer leaf
/// categories (any `type_id` that is not another entry's `type_pid`), while keeping all valid
/// categories on flat single-level sites.
fn extract_maccms_channels(classes: &[Value]) -> Option<SourceCatalogConfig> {
    let mut entries: Vec<(CatalogChannel, String)> = Vec::new();
    let mut parent_ids: HashSet<String> = HashSet::new();
    let mut seen: HashSet<String> = HashSet::new();

    for entry in classes {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let id = match obj.get("type_id") {
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::String(s)) => s.trim().to_string(),
            _ => continue,
        };
        let raw_name = obj.get("type_name").and_then(Value::as_str).unwrap_or("");
        let label = sanitize_label(raw_name, "", 64);
        if id.is_empty() || id.len() > 64 || label.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let pid = match obj.get("type_pid") {
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::String(s)) => s.trim().to_string(),
            _ => String::new(),
        };
        if !pid.is_empty() && pid != "0" {
            parent_ids.insert(pid.clone());
        }
        entries.push((
            CatalogChannel {
                id,
                label,
                kind: Some("video".into()),
                icon: None,
                sorts: vec![],
                preview: None,
            },
            pid,
        ));
    }

    let leaves: Vec<CatalogChannel> = entries
        .iter()
        .filter(|(ch, _)| !parent_ids.contains(&ch.id))
        .map(|(ch, _)| ch.clone())
        .collect();
    let chosen = if !leaves.is_empty() {
        leaves
    } else {
        entries.into_iter().map(|(ch, _)| ch).collect()
    };
    let channels: Vec<CatalogChannel> = chosen.into_iter().take(MAX_PROBED_CHANNELS).collect();
    if channels.is_empty() {
        None
    } else {
        Some(SourceCatalogConfig {
            channels,
            ..Default::default()
        })
    }
}

/// Best-effort probe of a MacCMS endpoint's `ac=list` categories to populate `manifest.catalog.channels`.
/// Never fails import if the remote endpoint is slow or omits `class`.
pub(crate) async fn probe_maccms_channels(api: &str, origin: &str) -> Option<SourceCatalogConfig> {
    let url = append_query(api, "ac=list");
    let mut headers = HashMap::new();
    headers.insert("Accept".into(), "application/json".into());
    let origins = [origin.to_string()];
    let resp = host_http_request("GET", &url, &headers, None, Some(&origins), MAX_PROBE_BYTES, 6)
        .await
        .ok()?;
    if !resp.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return None;
    }
    let text = resp.get("text").and_then(Value::as_str)?;
    let parsed: Value = serde_json::from_str(text.trim_start_matches('\u{feff}').trim()).ok()?;
    let classes = parsed.get("class").and_then(Value::as_array)?;
    extract_maccms_channels(classes)
}

enum ProbeStreamCandidate {
    HttpsHls(String),
    HttpsMp4(String),
    InsecureOnly,
    None,
}

fn classify_probe_stream(list: &[Value]) -> ProbeStreamCandidate {
    let mut mp4: Option<String> = None;
    let mut saw_http_only = false;
    for item in list.iter().take(5) {
        let Some(play_url) = item.get("vod_play_url").and_then(Value::as_str) else {
            continue;
        };
        for group in play_url.split("$$$") {
            for part in group.split('#') {
                let raw = part.rsplit_once('$').map_or(part, |(_, u)| u).trim();
                if raw.is_empty() {
                    continue;
                }
                let normalized = if raw.starts_with("//") {
                    format!("https:{raw}")
                } else {
                    raw.to_string()
                };
                let lower = normalized.to_ascii_lowercase();
                let path = lower.split(['?', '#']).next().unwrap_or(&lower);
                let is_hls = path.contains(".m3u8") || lower.contains(".m3u8");
                let is_mp4 = path.ends_with(".mp4");
                if !is_hls && !is_mp4 {
                    continue;
                }
                if lower.starts_with("http://") {
                    saw_http_only = true;
                    continue;
                }
                if !lower.starts_with("https://") {
                    continue;
                }
                if is_hls {
                    return ProbeStreamCandidate::HttpsHls(normalized);
                }
                if mp4.is_none() {
                    mp4 = Some(normalized);
                }
            }
        }
    }
    if let Some(url) = mp4 {
        ProbeStreamCandidate::HttpsMp4(url)
    } else if saw_http_only {
        ProbeStreamCandidate::InsecureOnly
    } else {
        ProbeStreamCandidate::None
    }
}

// Note: the semantic keys returned by `short_probe_error` and `probe_maccms_site`
// are decoded by `trDynamic` in `src/features/settings/SubscriptionPicker.tsx`.
fn short_probe_error(err: &str, stream: bool) -> String {
    let pick = |api_key: &str, stream_key: &str| {
        crate::i18n_err::key(if stream { stream_key } else { api_key })
    };
    if err.contains("NET_REDIRECT_CROSS_ORIGIN") || err.contains("重定向目标不在") {
        return pick("source.crossOriginRedirect", "source.probeStreamCrossOrigin");
    }
    if err.contains("NET_REDIRECT_LIMIT")
        || err.contains("NET_REDIRECT_MISSING_LOCATION")
        || err.contains("NET_REDIRECT_INVALID")
        || err.contains("NET_REDIRECT_ABORTED")
        || err.contains("NET_REDIRECT_DENIED")
        || err.contains("SEC_POLICY_HTTPS_DOWNGRADE")
        || err.contains("重定向次数超出上限")
        || err.contains("重定向缺少")
        || err.contains("重定向地址无效")
        || err.contains("禁止 HTTPS 降级重定向")
    {
        return pick("source.unreachable", "source.streamUnreachable");
    }
    let lower = err.to_ascii_lowercase();
    if err.contains("NET_TIMEOUT")
        || err.contains("超时")
        || lower.contains("timeout")
        || lower.contains("timed out")
    {
        pick("source.timeout", "source.streamTimeout")
    } else if err.contains("NET_DNS") || err.contains("DNS") || lower.contains("dns") {
        pick("source.dnsFailed", "source.streamDnsFailed")
    } else if err.contains("SRC_PARSE_BODY_LIMIT") || err.contains("响应体超出上限") {
        pick("source.responseTooLarge", "source.streamTooLarge")
    } else {
        pick("source.unreachable", "source.streamUnreachable")
    }
}

/// Probe a MacCMS subscription site end-to-end: API availability + direct playable stream reachability
/// (catches dead endpoints, non-m3u8 embed-only sites, and geo-blocked 403/451 media CDNs before import).
pub(crate) async fn probe_maccms_site(id: String, api: &str) -> SubscriptionProbeResult {
    let started = Instant::now();
    let fail = |reason: String| SubscriptionProbeResult {
        id: id.clone(),
        ok: false,
        ms: started.elapsed().as_millis() as u64,
        playable: false,
        reason: Some(reason),
    };
    let parsed = match crate::network_policy::parse_target(api.trim()) {
        Ok(u) if u.scheme() == "https" => u,
        Ok(_) => return fail(crate::i18n_err::key("source.httpsOnly")),
        Err(_) => return fail(crate::i18n_err::key("source.invalidUrl")),
    };
    let origin = parsed.origin().ascii_serialization();
    let detail_url = append_query(api.trim(), "ac=detail&pg=1");
    let mut headers = HashMap::new();
    headers.insert("Accept".into(), "application/json".into());
    let resp = match host_http_request(
        "GET",
        &detail_url,
        &headers,
        None,
        Some(&[origin]),
        1024 * 1024,
        5,
    )
    .await
    {
        Ok(r) => r,
        Err(e) => return fail(short_probe_error(&e, false)),
    };
    let status = resp.get("status").and_then(Value::as_u64).unwrap_or(0);
    if !(200..300).contains(&status) {
        return fail(format!("HTTP {status}"));
    }
    let text = resp.get("text").and_then(Value::as_str).unwrap_or("");
    let json_val: Value = match serde_json::from_str(text.trim_start_matches('\u{feff}').trim()) {
        Ok(v) => v,
        Err(_) => return fail(crate::i18n_err::key("source.invalidResponse")),
    };
    let Some(list) = json_val.get("list").and_then(Value::as_array) else {
        return fail(crate::i18n_err::key("source.invalidResponse"));
    };
    if list.is_empty() {
        return fail(crate::i18n_err::key("source.noStreams"));
    }

    let mut media_headers = HashMap::new();
    media_headers.insert("Accept".into(), "*/*".into());
    match classify_probe_stream(list) {
        ProbeStreamCandidate::HttpsHls(stream_url) => {
            let mresp = match host_http_request(
                "GET",
                &stream_url,
                &media_headers,
                None,
                None,
                256 * 1024,
                4,
            )
            .await
            {
                Ok(r) => r,
                Err(e) => return fail(short_probe_error(&e, true)),
            };
            let mstatus = mresp.get("status").and_then(Value::as_u64).unwrap_or(0);
            if mstatus == 403 || mstatus == 451 {
                return fail(crate::i18n_err::fmt1("source.streamRestricted", mstatus));
            }
            if !(200..300).contains(&mstatus) {
                return fail(crate::i18n_err::fmt1("source.streamError", mstatus));
            }
            let body = mresp.get("text").and_then(Value::as_str).unwrap_or("");
            if !body.contains("#EXTM3U") && !body.contains("#EXT-X-") {
                return fail(crate::i18n_err::key("source.invalidManifest"));
            }
        }
        ProbeStreamCandidate::HttpsMp4(stream_url) => {
            let head = host_http_request("HEAD", &stream_url, &media_headers, None, None, 16 * 1024, 4).await;
            let mstatus = match head {
                Ok(r) => r.get("status").and_then(Value::as_u64).unwrap_or(0),
                Err(e) => return fail(short_probe_error(&e, true)),
            };
            let final_status = if mstatus == 405 {
                let mut range_headers = media_headers;
                range_headers.insert("Range".into(), "bytes=0-63".into());
                match host_http_request("GET", &stream_url, &range_headers, None, None, 16 * 1024, 4).await {
                    Ok(r) => r.get("status").and_then(Value::as_u64).unwrap_or(0),
                    Err(e) => return fail(short_probe_error(&e, true)),
                }
            } else {
                mstatus
            };
            if final_status == 403 || final_status == 451 {
                return fail(crate::i18n_err::fmt1("source.streamRestricted", final_status));
            }
            if !(200..300).contains(&final_status) {
                return fail(crate::i18n_err::fmt1("source.streamError", final_status));
            }
        }
        ProbeStreamCandidate::InsecureOnly => return fail(crate::i18n_err::key("source.streamNotHttps")),
        ProbeStreamCandidate::None => return fail(crate::i18n_err::key("source.noDirectStream")),
    }

    SubscriptionProbeResult {
        id,
        ok: true,
        ms: started.elapsed().as_millis() as u64,
        playable: true,
        reason: None,
    }
}

/// Generic MacCMS v10 JSON protocol adapter executed inside HGhubX's QuickJS sandbox.
const MACCMS_ADAPTER_BODY_JS: &str = r##"
function buildUrl(params) {
  const qs = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(params[k])))
    .join("&");
  if (!qs) return API_URL;
  const qPos = API_URL.indexOf("?");
  if (qPos >= 0) {
    const query = API_URL.slice(qPos + 1);
    if (query.indexOf("url=") === 0) {
      let inner = query.slice(4);
      if (/^https?%3a/i.test(inner) && inner.indexOf("&") < 0) {
        try { inner = decodeURIComponent(inner); } catch (e) {}
      }
      if (/^https?:\/\//i.test(inner)) {
        const merged = inner + (inner.indexOf("?") >= 0 ? "&" : "?") + qs;
        return API_URL.slice(0, qPos + 1) + "url=" + encodeURIComponent(merged);
      }
    }
    return API_URL + "&" + qs;
  }
  return API_URL + "?" + qs;
}

function fetchJson(params, timeoutMs) {
  const res = host.fetch({
    url: buildUrl(params),
    method: "GET",
    headers: { Accept: "application/json" },
    timeoutMs: timeoutMs || 10000,
  });
  if (!res || !res.ok) {
    throw new Error("HTTP " + (res ? res.status : 0));
  }
  const clean = String(res.text || "").replace(/^\uFEFF/, "").trim();
  if (!clean) throw new Error("SRC_PARSE: empty response");
  if (clean.charAt(0) === "<") {
    throw new Error("SRC_PARSE: html instead of json");
  }
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (e) {
    throw new Error("SRC_PARSE: invalid json");
  }
  if (
    parsed &&
    parsed.code !== undefined &&
    parsed.code !== null &&
    parsed.code !== "" &&
    Number(parsed.code) !== 1 &&
    !Array.isArray(parsed.list) &&
    !Array.isArray(parsed.class)
  ) {
    const msg = String(parsed.msg || "").trim();
    throw new Error(msg || ('@@i18n:["error.maccmsApiError",' + JSON.stringify(String(parsed.code)) + ']'));
  }
  return parsed;
}

function stripHtml(text) {
  return String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.indexOf("//") === 0) return "https:" + s;
  if (s.indexOf("/") === 0 && API_ORIGIN) return API_ORIGIN + s;
  return s;
}

function parseEpisodes(v) {
  const froms = String(v.vod_play_from || "").split("$$$");
  const groups = String(v.vod_play_url || "").split("$$$");
  let best = [];
  let bestScore = -1;
  for (let i = 0; i < groups.length; i++) {
    const rawGroup = String(groups[i] || "").trim();
    if (!rawGroup) continue;
    const fromName = String(froms[i] || "").toLowerCase();
    const parts = rawGroup.split("#");
    const parsed = [];
    let hasM3u8 = false;
    let hasMp4 = false;
    let hasHttps = false;
    let looksWebPage = false;
    for (let j = 0; j < parts.length; j++) {
      const seg = String(parts[j] || "").trim();
      if (!seg) continue;
      const sep = seg.indexOf("$");
      const label = sep >= 0 ? seg.slice(0, sep).trim() : "";
      const url = normalizeUrl(sep >= 0 ? seg.slice(sep + 1) : seg);
      if (!/^https?:\/\//i.test(url)) continue;
      if (/^https:\/\//i.test(url)) hasHttps = true;
      if (/\.m3u8(\?|$)/i.test(url)) hasM3u8 = true;
      else if (/\.mp4(\?|$)/i.test(url)) hasMp4 = true;
      else if (/\.(?:html?|php)(\?|$)|\/share\//i.test(url)) looksWebPage = true;
      parsed.push({ label, url });
    }
    if (!parsed.length) continue;
    let score = Math.min(parsed.length, 40);
    if (hasM3u8 || fromName.indexOf("m3u8") >= 0) score += 100;
    else if (hasMp4) score += 40;
    else if (looksWebPage) score -= 60;
    if (hasHttps) score += 20;
    if (score > bestScore) {
      bestScore = score;
      best = parsed;
    }
  }
  return best.map((item, idx) => ({
    ep_num: idx + 1,
    title: item.label || "",
    duration: 0,
    status: 1,
    url: item.url,
  }));
}

function buildTags(v) {
  const out = [];
  const push = (t) => {
    const s = String(t || "").trim();
    if (s && out.indexOf(s) < 0 && out.length < 5) out.push(s);
  };
  push(v.type_name);
  push(v.vod_area);
  push(v.vod_year);
  String(v.vod_class || "")
    .split(/[,，/\s]+/)
    .forEach(push);
  return out;
}

function mapVideoCard(v, parsedEps) {
  const id = Number(v.vod_id) || 0;
  const eps = Array.isArray(parsedEps) ? parsedEps : parseEpisodes(v);
  const total = eps.length || Number(v.vod_total) || 1;
  const remarks = String(v.vod_remarks || "").trim();
  const isFinished =
    v.vod_isend === 1 ||
    v.vod_isend === "1" ||
    /完结|全\d|HD|BD|TC|正片|1080|4K/i.test(remarks);
  return {
    id,
    title: String(v.vod_name || "").trim() || ("#" + id),
    cover: normalizeUrl(v.vod_pic),
    description: stripHtml(v.vod_blurb || v.vod_content),
    tags: buildTags(v),
    score: parseFloat(v.vod_score || v.vod_douban_score || "0") || 0,
    episode_count: eps.length || total,
    total_episodes: total,
    duration: remarks || String(v.vod_duration || "").trim(),
    hot: Number(v.vod_hits) || 0,
    like_count: Number(v.vod_up) || 0,
    collect_count: 0,
    comment_count: 0,
    is_finished: Boolean(isFinished),
    is_original: 0,
    created_at: String(v.vod_time || ""),
  };
}

function mapPaged(data, reqPage, reqSize) {
  const rawList = Array.isArray(data && data.list) ? data.list : [];
  const items = rawList.map((v) => mapVideoCard(v)).filter((x) => x.id > 0);
  const page = Number(data && data.page) || reqPage || 1;
  const pages = Number(data && data.pagecount) || 1;
  const size = Number(data && data.limit) || reqSize || items.length || 20;
  const total = Number(data && data.total) || items.length;
  return { items, pagination: { page, pages, size, total } };
}

function readEpCache() {
  try {
    const raw = host.storage.get("ep_cache");
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function writeEpCache(id, title, eps) {
  try {
    const numId = Number(id);
    const urls = eps.map((e) => ({ title: e.title, url: e.url }));
    const next = [{ id: numId, title, urls }]
      .concat(readEpCache().filter((x) => Number(x && x.id) !== numId))
      .slice(0, 8);
    host.storage.set("ep_cache", JSON.stringify(next));
  } catch (e) {}
}

module.exports = {
  init() {
    return { ok: true, protocol: "maccms-v10" };
  },
  home({ page = 1, size = 20 } = {}) {
    const data = fetchJson({ ac: "detail", pg: page });
    return mapPaged(data, page, size);
  },
  category({ cate = "", page = 1, size = 20 } = {}) {
    const data = fetchJson({ ac: "detail", t: cate, pg: page });
    return mapPaged(data, page, size);
  },
  topics() {
    const data = fetchJson({ ac: "list" });
    const classes = Array.isArray(data && data.class) ? data.class : [];
    const parentIds = {};
    for (let i = 0; i < classes.length; i++) {
      const pid = String(classes[i] && classes[i].type_pid || "").trim();
      if (pid && pid !== "0") parentIds[pid] = true;
    }
    const items = classes
      .filter((c) => !parentIds[String(c && c.type_id || "").trim()])
      .map((c) => ({
        id: Number(c.type_id) || 0,
        title: String(c.type_name || "").trim(),
        slug: String(c.type_id || "").trim(),
        cover: "",
      }))
      .filter((c) => c.title && c.slug);
    return { items };
  },
  topic({ slug = "", page = 1, size = 20 } = {}) {
    const data = fetchJson({ ac: "detail", t: slug, pg: page });
    const videos = mapPaged(data, page, size);
    const first = videos.items[0];
    return {
      topic: {
        id: Number(slug) || 0,
        title: (first && first.tags && first.tags[0]) || String(slug),
        slug: String(slug),
        cover: (first && first.cover) || "",
      },
      videos,
    };
  },
  search({ q = "", page = 1, size = 20 } = {}) {
    const kw = String(q || "").trim();
    if (!kw) {
      return { items: [], pagination: { page: 1, pages: 1, size, total: 0 }, keyword: "" };
    }
    const data = fetchJson({ ac: "detail", wd: kw, pg: page });
    const paged = mapPaged(data, page, size);
    return { items: paged.items, pagination: paged.pagination, keyword: kw };
  },
  detail({ id }) {
    const data = fetchJson({ ac: "detail", ids: id });
    const rawList = Array.isArray(data && data.list) ? data.list : [];
    const v = rawList[0];
    if (!v) throw new Error("error.maccmsVideoNotFound");
    const eps = parseEpisodes(v);
    const card = mapVideoCard(v, eps);
    writeEpCache(card.id, card.title, eps);
    const actor = String(v.vod_actor || v.vod_director || "").trim();
    return {
      ...card,
      duration: 0,
      description: stripHtml(v.vod_content || v.vod_blurb),
      episodes: eps.map(({ ep_num, title, duration, status }) => ({ ep_num, title, duration, status })),
      counts: {
        like: card.like_count,
        collect: 0,
        comment: 0,
        hot: card.hot,
      },
      author: { id: 0, name: actor || host.info.name },
      video_url: eps[0] ? eps[0].url : "",
    };
  },
  playback({ id, ep = 1 }) {
    const epNum = Math.max(1, Number(ep) || 1);
    const cached = readEpCache().find((x) => Number(x && x.id) === Number(id));
    if (cached && Array.isArray(cached.urls) && cached.urls[epNum - 1] && cached.urls[epNum - 1].url) {
      const hit = cached.urls[epNum - 1];
      return {
        id: String(id),
        ep: epNum,
        duration: 0,
        title: cached.title && hit.title ? cached.title + " · " + hit.title : (cached.title || hit.title || ("EP " + epNum)),
        video_url: hit.url,
      };
    }
    const data = fetchJson({ ac: "detail", ids: id });
    const rawList = Array.isArray(data && data.list) ? data.list : [];
    const v = rawList[0];
    if (!v) throw new Error("error.maccmsPlayUrlNotFound");
    const title = String(v.vod_name || "").trim();
    const eps = parseEpisodes(v);
    writeEpCache(Number(v.vod_id) || Number(id), title, eps);
    const chosen = eps[epNum - 1] || eps[0];
    if (!chosen || !chosen.url) throw new Error("error.maccmsNoDirectPlayUrl");
    return {
      id: String(id),
      ep: epNum,
      duration: 0,
      title: title && chosen.title ? title + " · " + chosen.title : (title || chosen.title || ("EP " + epNum)),
      video_url: chosen.url,
    };
  },
};
"##;

pub(crate) fn render_maccms_adapter_code(api_url: &str, origin: &str) -> Result<String, String> {
    let api_lit = serde_json::to_string(api_url)
        .map_err(|e| crate::i18n_err::fmt1("error.subscriptionSerializeFailed", e))?;
    let origin_lit = serde_json::to_string(origin)
        .map_err(|e| crate::i18n_err::fmt1("error.subscriptionSerializeFailed", e))?;
    Ok(format!(
        "// Generic MacCMS v10 JSON adapter\nconst API_URL = {api_lit};\nconst API_ORIGIN = {origin_lit};\n{MACCMS_ADAPTER_BODY_JS}"
    ))
}

pub(crate) fn build_maccms_package(
    site: &SubscriptionSiteInput,
    catalog: Option<SourceCatalogConfig>,
) -> Result<SourcePackage, String> {
    let parsed = crate::network_policy::parse_target(site.api.trim())?;
    if parsed.scheme() != "https" {
        return Err(crate::i18n_err::fmt1(
            "error.subscriptionSiteHttpsOnly",
            &site.api,
        ));
    }
    let canonical = canonical_api_url(&parsed);
    let host = parsed
        .host_str()
        .ok_or_else(|| crate::i18n_err::key("error.subscriptionSiteMissingHost"))?;
    let origin = parsed.origin().ascii_serialization();
    let mut used = HashSet::new();
    let id = match site.id.as_deref().map(str::trim).filter(|s| is_safe_id(s)) {
        Some(valid) => valid.to_string(),
        None => make_source_id(host, &canonical, &mut used),
    };
    let name = sanitize_label(&site.name, host, 80);
    let code = render_maccms_adapter_code(&canonical, &origin)?;
    let pkg = SourcePackage {
        schema_version: CURRENT_SCHEMA_VERSION,
        manifest: SourceManifest {
            schema_version: CURRENT_SCHEMA_VERSION,
            id,
            name,
            version: "1.0.0".into(),
            api_version: SUPPORTED_API_VERSION.into(),
            description: format!("MacCMS JSON · {host}"),
            author: "MacCMS Subscription".into(),
            runtime: SourceRuntime {
                kind: "quickjs".into(),
                entry: "inline".into(),
            },
            network: SourceNetwork {
                origins: vec![origin],
                media_origins: vec![],
                publish_origins: vec![],
                mode: None,
            },
            capabilities: SourceCapabilities {
                home: true,
                search: true,
                catalog: CatalogCapabilities {
                    categories: true,
                    topics: Some(false),
                    tags: false,
                    rankings: false,
                    authors: false,
                },
                detail: DetailCapabilities {
                    episodes: true,
                    related: false,
                    comments: false,
                },
                playback: PlaybackCapabilities {
                    hls: true,
                    mp4: false,
                    flv: false,
                    subtitles: false,
                    qualities: false,
                    danmaku: false,
                },
                posts: false,
                account: false,
                lines: false,
            },
            media: None,
            catalog,
            links: None,
            account: None,
        },
        code,
        update_urls: vec![],
        signature: None,
        code_sha256: Default::default(),
    };
    validate_package(&pkg)?;
    Ok(pkg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::runtime::invoke_source;
    use crate::source::store::SourceStore;
    use serde_json::json;
    use std::sync::Arc;

    fn encode_base58(input: &[u8]) -> String {
        let mut zeros = 0usize;
        for &b in input {
            if b == 0 {
                zeros += 1;
            } else {
                break;
            }
        }
        let mut digits: Vec<u8> = Vec::new();
        for &byte in &input[zeros..] {
            let mut carry = byte as u32;
            for d in digits.iter_mut() {
                carry += (*d as u32) << 8;
                *d = (carry % 58) as u8;
                carry /= 58;
            }
            while carry > 0 {
                digits.push((carry % 58) as u8);
                carry /= 58;
            }
        }
        let mut out = String::with_capacity(zeros + digits.len());
        for _ in 0..zeros {
            out.push('1');
        }
        for &d in digits.iter().rev() {
            out.push(BASE58_ALPHABET[d as usize] as char);
        }
        out
    }

    #[test]
    fn decodes_base58_api_site_subscription_and_filters_unsafe_entries() {
        let payload = json!({
            "cache_time": 7200,
            "api_site": {
                "alpha": { "name": "<b>示例影视</b>", "api": "https://vod-a.example.com/api.php/provide/vod/" },
                "alpha_dup": { "name": "重复站点", "api": "https://vod-a.example.com/api.php/provide/vod" },
                "alpha_alt": { "name": "同域备用", "api": "https://vod-a.example.com/alt/provide/vod" },
                "insecure": { "name": "明文站", "api": "http://plain.example.com/api.php/provide/vod" },
                "private": { "name": "内网站", "api": "https://127.0.0.1/api.php/provide/vod" }
            }
        })
        .to_string();
        let b58 = encode_base58(payload.as_bytes());
        assert_eq!(decode_base58(&b58).unwrap(), payload.as_bytes());

        let mut installed = HashSet::new();
        installed.insert("maccms.vod-a.example.com".to_string());
        let preview = parse_subscription(&b58, &installed)
            .expect("valid subscription")
            .expect("detected as subscription");

        assert_eq!(preview.format, "api_site");
        assert_eq!(preview.items.len(), 2);
        assert_eq!(preview.skipped_http_count, 1);
        assert_eq!(preview.skipped_unsupported_count, 1);

        let ids: HashSet<_> = preview.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids.len(), 2, "same-host distinct paths must get unique IDs");
        assert!(preview.items.iter().all(|i| !i.name.contains('<') && !i.name.contains('>')));
        assert!(preview.items.iter().any(|i| i.installed));
    }

    #[test]
    fn parses_tvbox_type1_and_rejects_jar_only_config() {
        let jar_only = json!({
            "spider": "https://cdn.example.com/spider.jar",
            "sites": [
                { "key": "s1", "name": "JAR站", "type": 3, "api": "csp_Example" }
            ]
        })
        .to_string();
        let err = parse_subscription(&jar_only, &HashSet::new()).unwrap_err();
        assert_eq!(err, "error.subscriptionTvboxJarOnly");

        let mixed = json!({
            "sites": [
                { "key": "jar", "name": "JAR站", "type": 3, "api": "csp_Example" },
                { "key": "cms", "name": "采集站", "type": 1, "api": "https://cms.example.com/api.php/provide/vod" }
            ]
        })
        .to_string();
        let preview = parse_subscription(&mixed, &HashSet::new())
            .unwrap()
            .expect("detected tvbox_maccms");
        assert_eq!(preview.format, "tvbox_maccms");
        assert_eq!(preview.items.len(), 1);
        assert_eq!(preview.skipped_unsupported_count, 1);
        assert_eq!(preview.items[0].origin, "https://cms.example.com");
    }

    #[test]
    fn single_source_package_is_not_misclassified_as_subscription() {
        let pkg_json = json!({
            "schemaVersion": 1,
            "manifest": { "id": "com.example.src" },
            "code": "module.exports = {};"
        })
        .to_string();
        assert!(parse_subscription(&pkg_json, &HashSet::new()).unwrap().is_none());
        assert!(parse_subscription("hghubx-src://abc123", &HashSet::new()).unwrap().is_none());
    }

    #[tokio::test]
    async fn maccms_adapter_executes_in_quickjs_and_maps_contract() {
        let site = SubscriptionSiteInput {
            id: None,
            name: "测试采集站".into(),
            api: "https://cms.example.com/api.php/provide/vod".into(),
        };
        let pkg = build_maccms_package(&site, None).expect("valid maccms package");
        assert!(pkg.manifest.capabilities.home);
        assert!(pkg.manifest.capabilities.search);
        assert!(pkg.manifest.capabilities.catalog.categories);
        assert_eq!(pkg.manifest.capabilities.catalog.topics, Some(false));
        assert!(pkg.manifest.capabilities.detail.episodes);
        assert!(pkg.manifest.capabilities.playback.hls);
        assert!(!pkg.manifest.capabilities.account);
        assert_eq!(pkg.manifest.network.origins, vec!["https://cms.example.com"]);

        // Two-level MacCMS tree should select leaf categories rather than empty parent buckets.
        let extracted = extract_maccms_channels(&[
            json!({ "type_id": 1, "type_pid": 0, "type_name": "电影" }),
            json!({ "type_id": 2, "type_pid": 0, "type_name": "连续剧" }),
            json!({ "type_id": 6, "type_pid": 1, "type_name": "动作片" }),
            json!({ "type_id": 7, "type_pid": 1, "type_name": "喜剧片" }),
        ])
        .expect("leaf channels extracted");
        let extracted_ids: Vec<&str> = extracted.channels.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(extracted_ids, vec!["2", "6", "7"]);

        let store = Arc::new(SourceStore::new());
        let init_res = invoke_source(store.clone(), pkg.clone(), "init", json!({}), Some(6))
            .await
            .expect("init succeeds in QuickJS");
        assert_eq!(init_res["ok"], json!(true));

        // Verify episode scoring (prefer m3u8 over share page), card normalization, and ep_cache hit
        // by wrapping the real adapter code with an offline mock `host.fetch` inside QuickJS.
        let mock_resp = json!({
            "page": "1",
            "pagecount": 3,
            "limit": "20",
            "total": 45,
            "class": [
                { "type_id": 1, "type_name": "电影" },
                { "type_id": 2, "type_name": "连续剧" }
            ],
            "list": [{
                "vod_id": 8801,
                "vod_name": "星际漫游",
                "type_id": 2,
                "type_name": "连续剧",
                "vod_pic": "//img.example.com/p/8801.jpg",
                "vod_remarks": "更新至02集",
                "vod_year": "2026",
                "vod_area": "大陆",
                "vod_class": "科幻,冒险",
                "vod_score": "8.7",
                "vod_hits": 1234,
                "vod_up": 56,
                "vod_actor": "张三,李四",
                "vod_content": "<p>一段<b>太空</b>旅程</p>",
                "vod_play_from": "shareyun$$$hkm3u8",
                "vod_play_url": "第1集$https://share.example.com/play/1#第2集$https://share.example.com/play/2$$$第1集$https://cdn.example.com/ep1.m3u8#第2集$https://cdn.example.com/ep2.m3u8"
            }]
        })
        .to_string();
        let mock_lit = serde_json::to_string(&mock_resp).unwrap();
        let mut test_pkg = pkg;
        test_pkg.code = format!(
            "const __realHost = host; {{ const host = Object.assign({{}}, __realHost, {{ fetch() {{ return {{ ok: true, status: 200, text: {mock_lit} }}; }} }});\n{}\n}}",
            test_pkg.code
        );

        let home_res = invoke_source(store.clone(), test_pkg.clone(), "home", json!({ "page": 1, "size": 20 }), Some(6))
            .await
            .expect("home maps MacCMS list");
        assert_eq!(home_res["items"][0]["id"], json!(8801));
        assert_eq!(home_res["items"][0]["cover"], json!("https://img.example.com/p/8801.jpg"));
        assert_eq!(home_res["items"][0]["episode_count"], json!(2));
        assert_eq!(home_res["pagination"]["pages"], json!(3));

        let topics_res = invoke_source(store.clone(), test_pkg.clone(), "topics", json!({}), Some(6))
            .await
            .expect("topics maps class list");
        assert_eq!(topics_res["items"].as_array().unwrap().len(), 2);
        assert_eq!(topics_res["items"][0]["slug"], json!("1"));

        let detail_res = invoke_source(store.clone(), test_pkg.clone(), "detail", json!({ "id": 8801 }), Some(6))
            .await
            .expect("detail prefers m3u8 group");
        assert_eq!(detail_res["description"], json!("一段 太空 旅程"));
        assert_eq!(detail_res["video_url"], json!("https://cdn.example.com/ep1.m3u8"));
        assert_eq!(detail_res["episodes"].as_array().unwrap().len(), 2);

        let play_res = invoke_source(store.clone(), test_pkg, "playback", json!({ "id": 8801, "ep": 2 }), Some(6))
            .await
            .expect("playback resolves episode 2");
        assert_eq!(play_res["video_url"], json!("https://cdn.example.com/ep2.m3u8"));
    }

    #[test]
    fn short_probe_error_prioritizes_redirect_whitelist_and_loop_errors() {
        assert_eq!(
            short_probe_error("NET_REDIRECT_CROSS_ORIGIN:dns.timeout.example", false),
            "source.crossOriginRedirect"
        );
        assert_eq!(
            short_probe_error("NET_REDIRECT_CROSS_ORIGIN:cdn.example", true),
            "source.probeStreamCrossOrigin"
        );
        assert_eq!(
            short_probe_error("NET_REDIRECT_LIMIT", false),
            "source.unreachable"
        );
        assert_eq!(
            short_probe_error("NET_REDIRECT_LIMIT", true),
            "source.streamUnreachable"
        );
        assert_eq!(
            short_probe_error("SRC_PARSE_BODY_LIMIT:1024", false),
            "source.responseTooLarge"
        );
        assert_eq!(
            short_probe_error("SRC_PARSE_BODY_LIMIT:256", true),
            "source.streamTooLarge"
        );
        assert_eq!(short_probe_error("NET_TIMEOUT", false), "source.timeout");
        assert_eq!(short_probe_error("NET_DNS_FAILED", false), "source.dnsFailed");
    }
}
