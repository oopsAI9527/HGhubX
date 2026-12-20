//! Image cache and optional plugin-declared cover decryption / magic scanning.
//!
//! No site-specific decryption key is embedded in the shell; when an imported
//! source declares `manifest.media.imageDecrypt`, `/img` delegates decryption,
//! XOR, prefix-stripping, or bounded magic scanning to `media_unwrap`. Plain
//! JPEG/PNG/GIF/WebP/AVIF/HEIF pass through.

use crate::media_unwrap::image_kind;
use once_cell::sync::Lazy;
use std::collections::{HashMap, VecDeque};
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex, Weak};
use std::time::Duration;

static IMG_CACHE: Lazy<Mutex<crate::cache::LruCache<Arc<Vec<u8>>>>> =
    Lazy::new(|| Mutex::new(crate::cache::LruCache::new(IMG_CACHE_MAX, IMG_CACHE_MAX_BYTES)));
type ImageResult = Result<(String, Arc<Vec<u8>>), String>;
type ImageLoad = tokio::sync::OnceCell<ImageResult>;
// 背景、视频 poster 和详情可能同时请求同一张图，共享下载和解密。
// 弱引用不保留已完成任务/错误；图片重试仍可发起新的请求。
type ImageFlights = HashMap<(u64, String), Weak<ImageLoad>>;
static IMG_LOADING: Lazy<Mutex<ImageFlights>> = Lazy::new(|| Mutex::new(HashMap::new()));
static IMG_GENERATION: AtomicU64 = AtomicU64::new(0);
const IMG_FETCH_CONCURRENCY: usize = 16;
const IMG_WAIT_QUEUE_MAX: usize = 64;
const IMG_WAIT_TIMEOUT: Duration = Duration::from_secs(7);
const IMG_CACHE_MAX: usize = 240;
const IMG_CACHE_MAX_BYTES: usize = 48 * 1024 * 1024;

// Bounded LIFO (newest-first) concurrency gate so visible viewport covers are
// never starved by scrolled-past offscreen requests, with permit transfer
// carried inside the oneshot payload so cancellation/timeout cannot leak slots.
struct LifoGate(Mutex<(usize, VecDeque<tokio::sync::oneshot::Sender<LifoPermit>>)>);
struct LifoPermit(Option<&'static LifoGate>);

impl Drop for LifoPermit {
    fn drop(&mut self) {
        if let Some(gate) = self.0.take() { gate.release(); }
    }
}

impl LifoGate {
    const fn new(capacity: usize) -> Self { Self(Mutex::new((capacity, VecDeque::new()))) }

    async fn acquire(&'static self) -> Result<LifoPermit, String> {
        let (rx, evicted) = {
            let mut g = super::lock(&self.0);
            if g.0 > 0 { g.0 -= 1; return Ok(LifoPermit(Some(self))); }
            g.1.retain(|tx| !tx.is_closed());
            let evicted = (g.1.len() >= IMG_WAIT_QUEUE_MAX).then(|| g.1.pop_front()).flatten();
            let (tx, rx) = tokio::sync::oneshot::channel();
            g.1.push_back(tx);
            (rx, evicted)
        };
        drop(evicted);
        match tokio::time::timeout(IMG_WAIT_TIMEOUT, rx).await {
            Ok(Ok(permit)) => Ok(permit),
            Ok(Err(_)) | Err(_) => Err("NET_TIMEOUT".to_string()),
        }
    }

    fn release(&'static self) {
        let mut permit = LifoPermit(Some(self));
        loop {
            let waiter = {
                let mut g = super::lock(&self.0);
                loop {
                    match g.1.pop_back() {
                        Some(tx) if tx.is_closed() => continue,
                        Some(tx) => break Some(tx),
                        None => { g.0 += 1; permit.0 = None; return; }
                    }
                }
            };
            if let Some(tx) = waiter {
                match tx.send(permit) { Ok(()) => return, Err(returned) => permit = returned }
            }
        }
    }
}

static IMG_FETCH_GATE: LifoGate = LifoGate::new(IMG_FETCH_CONCURRENCY);

/// 取封面：命中缓存直接返回；同地址的进行中请求共享下载和解密结果。
pub async fn load_image(url: &str, source_id: Option<String>) -> ImageResult {
    let scope = (crate::network_policy::strict_security(), crate::net::transport_scope());
    let generation = IMG_GENERATION.load(Ordering::Acquire);
    let eff_sid = source_id.as_deref().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(crate::source::active_source_id);
    let cache_key = format!("{}:{}:{generation}:{eff_sid}:{url}", u8::from(scope.0), scope.1);
    if let Some(hit) = super::lock(&IMG_CACHE).get(&cache_key) {
        let kind = image_kind(&hit).unwrap_or("image/jpeg");
        return Ok((kind.to_string(), hit));
    }
    let flight_key = (generation, cache_key.clone());
    let loading = {
        let mut requests = super::lock(&IMG_LOADING);
        requests.retain(|_, request| request.strong_count() > 0);
        if let Some(request) = requests.get(&flight_key).and_then(Weak::upgrade) {
            request
        } else {
            let request = Arc::new(ImageLoad::new());
            requests.insert(flight_key.clone(), Arc::downgrade(&request));
            request
        }
    };
    let result = loading.get_or_init(|| download_image(url, source_id.as_deref(), &cache_key, scope, generation)).await.clone();
    if result.is_err() {
        let mut requests = super::lock(&IMG_LOADING);
        if requests.get(&flight_key).and_then(Weak::upgrade).is_some_and(|r| Arc::ptr_eq(&r, &loading)) {
            requests.remove(&flight_key);
        }
    }
    result
}

async fn download_image(url: &str, source_id: Option<&str>, cache_key: &str, scope: (bool, u64), generation: u64) -> ImageResult {
    // 缓存检查与领取任务之间，另一请求可能已完成。
    if let Some(hit) = super::lock(&IMG_CACHE).get(cache_key) {
        let kind = image_kind(&hit).unwrap_or("image/jpeg");
        return Ok((kind.to_string(), hit));
    }
    let _permit = IMG_FETCH_GATE.acquire().await?;
    let (kind, plain) = crate::media_fetch::fetch_and_decode_image(url, source_id).await?;
    let arc = Arc::new(plain);
    let mut cache = super::lock(&IMG_CACHE);
    // 清缓存或切换配置代次后，旧下载可完成当前显示，但不再把结果写回新一代缓存。
    if IMG_GENERATION.load(Ordering::Acquire) == generation && (crate::network_policy::strict_security(), crate::net::transport_scope()) == scope {
        cache.insert(cache_key.to_string(), arc.clone(), arc.len());
    }
    Ok((kind, arc))
}

pub(super) fn clear_cache() {
    if let Ok(mut g) = IMG_CACHE.lock() { IMG_GENERATION.fetch_add(1, Ordering::AcqRel); g.clear(); }
}

pub(super) fn stats() -> (usize, usize, usize) {
    IMG_CACHE.lock().map(|g| g.stats()).unwrap_or((0, 0, IMG_CACHE_MAX_BYTES))
}

pub(super) fn set_limits(items: Option<usize>, bytes: Option<usize>) {
    if let Ok(mut g) = IMG_CACHE.lock() { g.set_limits(items, bytes); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_unwrap::{aes_128_cbc_decrypt, strip_pkcs7_padding};
    use aes::cipher::{BlockEncrypt, KeyInit};
    use aes::Aes128;

    /// 离线回归：用已知明文 + 项目内置 key/IV 构造密文，验证解密、去填充与类型识别。
    /// 真实封面抓取那条仍保留为 `#[ignore]` 联网测试。
    #[test]
    fn cover_decrypt_roundtrip() {
        let plain = b"\xFF\xD8\xFF\xE0cover-payload-for-test".to_vec();
        let mut buf = plain.clone();
        let pad = 16 - plain.len() % 16;
        buf.extend(std::iter::repeat_n(pad as u8, pad));

        let test_key: [u8; 16] = *b"0123456789abcdef";
        let test_iv: [u8; 16] = *b"fedcba9876543210";
        let cipher = Aes128::new_from_slice(&test_key).expect("key");
        let mut prev = test_iv;
        let mut encrypted = Vec::with_capacity(buf.len());
        for chunk in buf.chunks(16) {
            let mut block = [0u8; 16];
            block.copy_from_slice(chunk);
            for i in 0..16 {
                block[i] ^= prev[i];
            }
            let mut out_block = block;
            cipher.encrypt_block((&mut out_block).into());
            encrypted.extend_from_slice(&out_block);
            prev = out_block;
        }

        let decrypted = aes_128_cbc_decrypt(encrypted, &test_key, &test_iv).expect("decrypt");
        let stripped = strip_pkcs7_padding(decrypted);
        assert_eq!(stripped, plain);
        assert_eq!(image_kind(&stripped), Some("image/jpeg"));
    }

    /// 联网测试：默认跳过。封面地址带时效签名，不能硬编码进仓库，
    /// 需要用当次上游返回的地址显式传入：
    /// `HGHUBX_TEST_COVER_URL='https://…?auth_key=…' cargo test --lib -- --ignored`
    #[tokio::test]
    #[ignore = "联网测试：需要 HGHUBX_TEST_COVER_URL，手动用 --ignored 运行"]
    async fn cover_decrypt_works() {
        let url = crate::env::var("TEST_COVER_URL")
            .expect("需要设置 HGHUBX_TEST_COVER_URL 为当前有效的封面地址");
        match load_image(&url, None).await {
            Ok((kind, bytes)) => {
                println!("kind={kind} len={}", bytes.len());
                assert!(kind.starts_with("image/"));
            }
            Err(e) => panic!("image failed: {e}"),
        }
    }
}
