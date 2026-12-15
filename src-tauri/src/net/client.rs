use super::proxy_env::clear_proxy_env_cache;
use super::redact::{err_text, redact_proxy};
use super::{
    base, CLIENT_GENERATION, CLIENT_TTL, LAST_TRANSPORT_FINGERPRINT, MEDIA_CONFIG_FINGERPRINT,
    MEDIA_CONFIG_GENERATION, MEDIA_DNS_ROUTES,
};
use crate::network_policy;
use once_cell::sync::Lazy;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SYSTEM_DNS_RACE_DELAY: Duration = Duration::from_millis(900);
static DOH_CLIENT: Lazy<Mutex<Option<(u64, u64, reqwest::Client)>>> = Lazy::new(|| Mutex::new(None));
static LAST_SYSTEM_PROXY_FP: AtomicU64 = AtomicU64::new(0);
static TRANSPORT_FP_SEEDED: AtomicBool = AtomicBool::new(false);

pub const UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// 按**当前**系统代理设置新建一个客户端。
///
/// 注意：reqwest 的 `system-proxy` 只在构建时读一次注册表 / 环境变量。代理软件被关掉后，
/// 旧客户端仍会往 `127.0.0.1:7897` 建隧道，症状是满屏 `tunnel error: failed to create
/// underlying connection`（浏览器却是通的，因为它每次都重读系统代理）。所以这里允许重建。
pub(crate) fn build_client(host: &str, addrs: &[SocketAddr], route: &ProxyRoute) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .tls_backend_preconfigured(crate::net_pool::rustls_client_config()?)
        .user_agent(UA)
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .gzip(true)
        .tcp_nodelay(true)
        .pool_max_idle_per_host(8)
        .pool_idle_timeout(Duration::from_secs(90));
    if !addrs.is_empty() {
        builder = builder.resolve_to_addrs(host, addrs);
    }
    if route.mode == crate::proxy::Mode::Off {
        builder = builder.no_proxy();
    } else if let Some(proxy) = &route.explicit {
        let proxy = reqwest::Proxy::all(proxy).map_err(|_| "error.proxyConfigInvalidRedacted")?;
        builder = builder.no_proxy().proxy(proxy);
    }
    builder.build().map_err(|_| "error.httpClientBuildFailed".to_string())
}

fn explicit_proxy_info(proxy: Option<&str>) -> (Option<String>, bool) {
    let Some(u) = proxy.and_then(|raw| url::Url::parse(raw.trim()).ok()) else {
        return (None, false);
    };
    let local_dns_socks = matches!(u.scheme(), "socks4" | "socks5");
    (u.host_str().map(str::to_owned), local_dns_socks)
}

/// One immutable selection is used for DNS, cache identity and client creation.
/// An in-flight request may finish on its old route; it cannot populate the new
/// configuration's cache entry after the user saves a different proxy.
pub(crate) struct ProxyRoute {
    mode: crate::proxy::Mode,
    pub(crate) explicit: Option<String>,
    pub(crate) active: bool,
    pub(crate) proxy_host: Option<String>,
    local_dns_socks: bool,
    generation: u64,
    snapshot_fp: Option<u64>,
}

impl ProxyRoute {
    pub(crate) fn for_config(config: &crate::proxy::Config, target: &url::Url) -> Self {
        Self::for_config_with_snapshot(config, target, None)
    }

    pub(crate) fn for_config_with_snapshot(
        config: &crate::proxy::Config,
        target: &url::Url,
        snapshot: Option<&crate::net_pool::ProxySnapshot>,
    ) -> Self {
        use crate::proxy::Mode;
        let owned_snap;
        let snap = if config.mode == Mode::System {
            Some(match snapshot {
                Some(s) => s,
                None => {
                    owned_snap = crate::net_pool::proxy_snapshot();
                    owned_snap.as_ref()
                }
            })
        } else {
            None
        };
        let explicit = match config.mode {
            Mode::Off => None,
            Mode::Custom => Some(config.url.clone()),
            Mode::System => snap.and_then(|s| s.system_explicit.clone()),
        };
        let (active, proxy_host, local_dns_socks) = match config.mode {
            Mode::Off => (false, None, false),
            Mode::Custom => {
                let (host, socks_local) = explicit_proxy_info(explicit.as_deref());
                (true, host, socks_local)
            }
            Mode::System => {
                if let Some(ref p) = explicit {
                    let (host, socks_local) = explicit_proxy_info(Some(p.as_str()));
                    (true, host, socks_local)
                } else {
                    snap.map_or((false, None, false), |s| s.route_info(target))
                }
            }
        };
        Self {
            mode: config.mode,
            explicit,
            active,
            proxy_host,
            local_dns_socks,
            generation: CLIENT_GENERATION.load(Ordering::Acquire),
            snapshot_fp: snap.map(|s| s.fingerprint),
        }
    }

    pub(super) fn fingerprint(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        self.mode.hash(&mut hash);
        self.explicit.hash(&mut hash);
        hash.finish()
    }

    #[cfg(test)]
    pub(super) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn label(&self) -> String {
        if self.mode == crate::proxy::Mode::Off {
            "direct".into()
        } else if let Some(proxy) = &self.explicit {
            redact_proxy(proxy)
        } else if self.active {
            "system".into()
        } else {
            "direct".into()
        }
    }

    pub(crate) async fn client_for_target(
        self, target: url::Url, strict: bool, config: &crate::proxy::Config, public_dns: bool,
    ) -> Result<(url::Url, Arc<reqwest::Client>), String> {
        let host = target.host_str().ok_or("error.targetMissingHost")?;
        let port = target.port_or_known_default().ok_or("error.targetInvalidPort")?;
        let proxy = self.active;
        let pool_key = crate::net_pool::PoolKey {
            strict, public_dns, proxy_active: proxy,
            route_fingerprint: self.fingerprint(), generation: self.generation,
        };
        let pooled = crate::net_pool::get_or_create_pool(pool_key.clone(), self.explicit.clone()).await?;
        seed_transport_fingerprint_if_unset(config, self.snapshot_fp).await;
        if proxy {
            if let Some(ref ph) = self.proxy_host { pooled.resolver.allow_proxy_host(ph); }
            if !self.local_dns_socks { return Ok((target, Arc::clone(&pooled.client))); }
        }
        if (public_dns && !proxy) || strict {
            let (host_owned, target_for_dns, use_doh) = (host.to_string(), target.clone(), public_dns && !proxy);
            crate::net_pool::ensure_host_pinned(&pool_key, &pooled, host, || async move {
                if use_doh { resolve_doh_checked(&host_owned, port, strict, &self).await }
                else { resolve_strict_fast(&target_for_dns, &host_owned, port, &self).await }
            }).await?;
        }
        Ok((target, Arc::clone(&pooled.client)))
    }
}


/// Immutable transport identity captured when a media single-flight starts.
///
/// Only an effective line/proxy/security change increments `generation`.
/// Routine connection/DNS refreshes leave completed media caches usable.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct RequestScope {
    pub(crate) strict: bool,
    pub(crate) generation: u64,
}

pub(crate) fn request_scope() -> RequestScope {
    RequestScope {
        strict: network_policy::strict_security(),
        generation: MEDIA_CONFIG_GENERATION.load(Ordering::Acquire),
    }
}

pub(super) fn media_config_fingerprint(
    origin: &str,
    strict: bool,
    config: &crate::proxy::Config,
    system_proxy: u64,
) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    origin.hash(&mut hash);
    strict.hash(&mut hash);
    config.mode.hash(&mut hash);
    match config.mode {
        crate::proxy::Mode::Custom => config.url.hash(&mut hash),
        crate::proxy::Mode::System => system_proxy.hash(&mut hash),
        crate::proxy::Mode::Off => {}
    }
    hash.finish()
}

pub(super) fn update_media_generation(
    previous: &mut Option<u64>,
    fingerprint: u64,
    generation: &std::sync::atomic::AtomicU64,
) {
    if *previous != Some(fingerprint) {
        *previous = Some(fingerprint);
        generation.fetch_add(1, Ordering::AcqRel);
    }
}

fn transport_fingerprint(strict: bool, config: &crate::proxy::Config, system_proxy: u64) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    strict.hash(&mut hash);
    config.mode.hash(&mut hash);
    match config.mode {
        crate::proxy::Mode::Custom => config.url.hash(&mut hash),
        crate::proxy::Mode::System => system_proxy.hash(&mut hash),
        crate::proxy::Mode::Off => {}
    }
    hash.finish()
}

async fn seed_transport_fingerprint_if_unset(
    config: &crate::proxy::Config,
    snapshot_fp: Option<u64>,
) {
    if TRANSPORT_FP_SEEDED.load(Ordering::Acquire) {
        return;
    }
    if LAST_TRANSPORT_FINGERPRINT.lock().ok().is_none_or(|g| g.is_some()) {
        TRANSPORT_FP_SEEDED.store(true, Ordering::Release);
        return;
    }
    let sys_fp = if config.mode == crate::proxy::Mode::System {
        let fp = match snapshot_fp {
            Some(fp) => fp,
            None => crate::net_pool::warm_proxy_snapshot().await.fingerprint,
        };
        LAST_SYSTEM_PROXY_FP.store(fp, Ordering::Release);
        fp
    } else {
        0
    };
    let fp = transport_fingerprint(network_policy::strict_security(), config, sys_fp);
    if let Ok(mut last) = LAST_TRANSPORT_FINGERPRINT.lock() {
        if last.is_none() {
            *last = Some(fp);
        }
        TRANSPORT_FP_SEEDED.store(true, Ordering::Release);
    }
}

pub(super) fn refresh_media_scope() {
    let config = crate::proxy::snapshot();
    if config.mode != crate::proxy::Mode::System {
        refresh_media_scope_with(&config, 0);
        return;
    }
    if let Some(handle) = crate::runtime_handle() {
        refresh_media_scope_with(&config, LAST_SYSTEM_PROXY_FP.load(Ordering::Acquire));
        handle.spawn(async move {
            let sys_fp = crate::net_pool::warm_proxy_snapshot().await.fingerprint;
            LAST_SYSTEM_PROXY_FP.store(sys_fp, Ordering::Release);
            let cfg = crate::proxy::snapshot();
            if cfg.mode == crate::proxy::Mode::System {
                refresh_media_scope_with(&cfg, sys_fp);
            }
        });
        return;
    }
    let sys_fp = crate::net_pool::system_proxy_fingerprint();
    LAST_SYSTEM_PROXY_FP.store(sys_fp, Ordering::Release);
    refresh_media_scope_with(&config, sys_fp);
}

fn refresh_media_scope_with(config: &crate::proxy::Config, system_proxy: u64) {
    let strict = network_policy::strict_security();
    if let Ok(mut last) = LAST_TRANSPORT_FINGERPRINT.lock() {
        *last = Some(transport_fingerprint(strict, config, system_proxy));
        TRANSPORT_FP_SEEDED.store(true, Ordering::Release);
    }
    if let Ok(mut previous) = MEDIA_CONFIG_FINGERPRINT.lock() {
        let fingerprint = media_config_fingerprint(&base(), strict, config, system_proxy);
        update_media_generation(&mut previous, fingerprint, &MEDIA_CONFIG_GENERATION);
    }
}

pub(crate) fn proxy_active(target: &url::Url) -> bool {
    ProxyRoute::for_config(&crate::proxy::snapshot(), target).active
}

#[cfg(test)]
pub(super) fn client_key(strict: bool, host: &str, port: u16, public_dns: bool, route: &ProxyRoute) -> String {
    format!("{strict}:{host}:{port}:{public_dns}:{}:{:x}:{}", route.active, route.fingerprint(), route.generation)
}

async fn resolve_doh_checked(
    host: &str,
    port: u16,
    strict: bool,
    route: &ProxyRoute,
) -> Result<(Vec<SocketAddr>, Duration), String> {
    let (fp, generation) = (route.fingerprint(), route.generation);
    let resolver = if let Some(c) = DOH_CLIENT.lock().ok().and_then(|g| g.as_ref().filter(|(f, n, _)| *f == fp && *n == generation).map(|(_, _, c)| c.clone())) {
        c
    } else {
        let built = build_client(crate::media_dns::HOST, &crate::media_dns::BOOTSTRAP, route)?;
        if let Ok(mut g) = DOH_CLIENT.lock() { *g = Some((fp, generation, built.clone())); }
        built
    };
    let resolution = crate::media_dns::resolve(&resolver, host, port).await?;
    network_policy::check_addresses_with_mode(&resolution.addresses, strict)?;
    Ok((
        resolution.addresses,
        resolution.ttl.clamp(crate::net_pool::DOH_MIN_TTL, CLIENT_TTL),
    ))
}

/// Prefer OS DNS so local FakeIP/TUN resolvers answer in <2ms without touching DoH;
/// only when OS DNS stalls past `SYSTEM_DNS_RACE_DELAY` (or fails fast on an eligible
/// HTTPS domain) do we race AliDNS DoH in parallel and still enforce full strict IP checks.
async fn resolve_strict_fast(
    target: &url::Url,
    host: &str,
    port: u16,
    route: &ProxyRoute,
) -> Result<(Vec<SocketAddr>, Duration), String> {
    let can_race_doh =
        target.scheme() == "https" && matches!(target.host(), Some(url::Host::Domain(_)));
    if !can_race_doh {
        return network_policy::resolve_target(target, true)
            .await
            .map(|addrs| (addrs, CLIENT_TTL));
    }
    let started = Instant::now();
    let sys_fut = network_policy::resolve_target(target, true);
    tokio::pin!(sys_fut);
    let fast = tokio::select! {
        res = &mut sys_fut => Some(res),
        _ = tokio::time::sleep(SYSTEM_DNS_RACE_DELAY) => None,
    };
    match fast {
        Some(Ok(addrs)) => return Ok((addrs, CLIENT_TTL)),
        Some(Err(sys_err)) => {
            if crate::media_dns::eligible(target, &sys_err) {
                if let Ok(doh_ok) = resolve_doh_checked(host, port, true, route).await {
                    if crate::playback_log::enabled() {
                        crate::playback_log::record(
                            "network.dns_race_doh",
                            json!({"reason": "fast_fallback", "elapsed_ms": started.elapsed().as_millis() as u64}),
                        );
                    }
                    return Ok(doh_ok);
                }
            }
            return Err(sys_err);
        }
        None => {}
    }
    let doh_fut = resolve_doh_checked(host, port, true, route);
    tokio::pin!(doh_fut);
    tokio::select! {
        sys_res = &mut sys_fut => match sys_res {
            Ok(addrs) => Ok((addrs, CLIENT_TTL)),
            Err(sys_err) => match (&mut doh_fut).await {
                Ok(doh_ok) => {
                    if crate::playback_log::enabled() {
                        crate::playback_log::record(
                            "network.dns_race_doh",
                            json!({"reason": "system_failed", "elapsed_ms": started.elapsed().as_millis() as u64}),
                        );
                    }
                    Ok(doh_ok)
                }
                Err(_) => Err(sys_err),
            },
        },
        doh_res = &mut doh_fut => match doh_res {
            Ok(doh_ok) => {
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "network.dns_race_doh",
                        json!({"reason": "slow_system_dns", "elapsed_ms": started.elapsed().as_millis() as u64}),
                    );
                }
                Ok(doh_ok)
            }
            Err(_) => (&mut sys_fut).await.map(|addrs| (addrs, CLIENT_TTL)),
        },
    }
}

pub(crate) async fn client_for_dns(raw: &str, public_dns: bool) -> Result<(url::Url, Arc<reqwest::Client>), String> {
    let strict = network_policy::strict_security();
    let target = network_policy::parse_target_with_mode(raw, strict)?;
    let config = crate::proxy::snapshot();
    let snap = if config.mode == crate::proxy::Mode::System {
        Some(crate::net_pool::warm_proxy_snapshot().await)
    } else {
        None
    };
    let route = ProxyRoute::for_config_with_snapshot(&config, &target, snap.as_deref());
    route.client_for_target(target, strict, &config, public_dns).await
}

fn clear_clients_and_routes() {
    CLIENT_GENERATION.fetch_add(1, Ordering::AcqRel);
    crate::net_pool::clear_all_pools();
    if let Ok(mut doh) = DOH_CLIENT.lock() { *doh = None; }
    if let Ok(mut routes) = MEDIA_DNS_ROUTES.lock() { *routes = crate::media_dns::Routes::default(); }
    crate::media_referer::clear();
}

/// Re-read system proxy settings off the async worker and flush pooled clients ONLY if
/// effective proxy/strict transport settings changed, keeping active media CDN pools warm.
pub async fn refresh_client_if_transport_changed() {
    clear_proxy_env_cache();
    let config = crate::proxy::snapshot();
    let sys_fp = if config.mode == crate::proxy::Mode::System {
        let fp = crate::net_pool::warm_proxy_snapshot().await.fingerprint;
        LAST_SYSTEM_PROXY_FP.store(fp, Ordering::Release);
        fp
    } else {
        0
    };
    let fp = transport_fingerprint(network_policy::strict_security(), &config, sys_fp);
    let changed = {
        let mut last = LAST_TRANSPORT_FINGERPRINT.lock().unwrap_or_else(|e| e.into_inner());
        let diff = matches!(*last, Some(prev) if prev != fp);
        *last = Some(fp);
        TRANSPORT_FP_SEEDED.store(true, Ordering::Release);
        diff
    };
    refresh_media_scope_with(&config, sys_fp);
    if changed {
        clear_clients_and_routes();
    }
}

/// Scoped proxy-error healing: invalidate proxy caches and proxy-routed pools off the
/// async worker without wiping direct CDN pools or active `STREAM_HEADERS`.
pub(super) fn heal_proxy_transport() {
    clear_proxy_env_cache();
    refresh_media_scope();
    crate::net_pool::clear_proxy_pools();
    if crate::proxy::snapshot().mode != crate::proxy::Mode::Off {
        if let Ok(mut doh) = DOH_CLIENT.lock() { *doh = None; }
    }
}

pub fn refresh_client() {
    clear_proxy_env_cache();
    // A periodic main-site probe can rebuild clients without changing proxy or
    // line. Preserve KEY/SEG caches unless the actual configuration changed.
    refresh_media_scope();
    // Builders still resolving DNS must not repopulate the new generation.
    clear_clients_and_routes();
}

pub(crate) fn prefers_public_dns(host: &str) -> bool {
    MEDIA_DNS_ROUTES
        .lock()
        .ok()
        .is_some_and(|routes| routes.prefers_public(host, Instant::now()))
}

pub(crate) fn mark_public_dns(host: &str, ok: bool) {
    if let Ok(mut routes) = MEDIA_DNS_ROUTES.lock() {
        if ok {
            routes.remember(host, Instant::now());
        } else {
            routes.forget(host);
        }
    }
}

/// 不可信 GET 的统一入口；自动重定向被关闭，每一跳重新检查 URL、DNS 并固定解析地址。
pub(crate) async fn get_with_dns(
    raw: &str,
    timeout: Duration,
    accept: Option<&str>,
    referer: Option<&str>,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    let headers = crate::media_referer::ResolvedMediaHeaders::from_referer(referer);
    get_with_dns_headers(raw, timeout, accept, &headers, public_dns).await
}

pub(crate) async fn get_with_dns_headers(
    raw: &str,
    timeout: Duration,
    accept: Option<&str>,
    headers: &crate::media_referer::ResolvedMediaHeaders,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    get_with_dns_headers_extra(raw, timeout, accept, headers, public_dns, None, None).await
}

pub(crate) async fn get_with_dns_headers_extra(
    raw: &str,
    timeout: Duration,
    accept: Option<&str>,
    headers: &crate::media_referer::ResolvedMediaHeaders,
    public_dns: bool,
    range: Option<&str>,
    if_range: Option<&str>,
) -> Result<reqwest::Response, String> {
    tokio::time::timeout(timeout, async {
        let policy_error = |phase: &str, error: String| {
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.target_failed", json!({"resource": crate::playback_log::resource_id(raw), "phase": phase, "error_kind": crate::playback_log::error_kind(&error)}));
            }
            error
        };
        let mut next = network_policy::parse_target(raw).map_err(|e| policy_error("parse", e))?;
        for hop in 0..=5 {
            let resolving = Instant::now();
            let (target, http) = client_for_dns(next.as_str(), public_dns).await.map_err(|e| policy_error("dns_or_client", e))?;
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.target_ready", json!({"resource": crate::playback_log::resource_id(raw), "target_resource": crate::playback_log::resource_id(target.as_str()), "dns_or_client_ms": resolving.elapsed().as_millis() as u64, "hop": hop}));
            }
            let mut request = http.get(target.clone()).timeout(timeout);
            if let Some(value) = accept {
                request = request.header("Accept", value);
            }
            if let Some(value) = range {
                request = request.header(reqwest::header::RANGE, value);
            }
            if let Some(value) = if_range {
                request = request.header(reqwest::header::IF_RANGE, value);
            }
            request = headers.apply(request, &target);
            let response = request.send().await.map_err(|e| err_text(&e))?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == 5 {
                return Err("NET_REDIRECT_LIMIT".into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or("NET_REDIRECT_MISSING_LOCATION")?;
            next = network_policy::redirect_target(&target, location).map_err(|e| policy_error("redirect", e))?;
            if crate::playback_log::enabled() {
                crate::playback_log::record("network.redirect", json!({"resource": crate::playback_log::resource_id(raw), "from": crate::playback_log::resource_id(target.as_str()), "to": crate::playback_log::resource_id(next.as_str()), "status": response.status().as_u16(), "hop": hop + 1}));
            }
        }
        Err("NET_REDIRECT_LIMIT".into())
    })
    .await
    .map_err(|_| "NET_TIMEOUT".to_string())?
}

