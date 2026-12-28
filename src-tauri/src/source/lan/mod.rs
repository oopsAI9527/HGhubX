//! Cross-platform symmetric encrypted LAN Interconnect v2 engine + legacy v1 TV compatibility.
//!
//! Security boundary:
//! - Page-scoped discovery (`discoverable: true`) + opt-in background paired-only TCP listener (`discoverable: false`).
//! - All v2 data routes are encrypted with ECDH P-256 + HKDF-SHA256 + AES-256-GCM (`ring 0.17`).
//! - `pair_key` is locally derived via HKDF on both sides and NEVER crosses the wire or enters WebView/logs.
//! - Inbound TCP/UDP rejects non-RFC1918 IPv4 immediately (loopback permitted strictly under `#[cfg(test)]`).
//! - Bounded `MAX_CONNECTIONS = 16` semaphore + per-IP rate limiting (5/min/IP) + 1 active incoming prompt.

pub(crate) mod crypto;
pub(crate) mod discovery;
pub(crate) mod http;
pub(crate) mod legacy;
pub(crate) mod sync;

use crate::source::peer_store::{
    clean_device_name, now_secs, LanDeviceConfig, LanPairedPeerSummary, PairedPeer, PeerStore,
};
use crate::source::store::{InstalledSourceSummary, SourceStore};
use crate::source::{peer_store_arc, store_arc};
use crypto::{
    compute_accept_proof, compute_pair_proof_a, compute_pair_proof_b, compute_pairing_proof,
    constant_time_str_eq, derive_handshake_keys, generate_4digit_code, random_b64url,
    EphemeralKeypair, ReplayCache, SessionCipher,
};
use discovery::{
    bind_udp_discovery_socket, decode_v2_beacon, detect_lan_ipv4, detect_lan_ipv4s_with_diag_async,
    encode_v2_beacon, invalidate_lan_interface_cache, is_allowed_lan_ipv4, is_allowed_lan_peer_ip,
    send_bye_burst, send_discovery_pulse, set_platform_lan_interfaces, LanBeaconPacket,
    PlatformLanInterfaceInput, DISCOVERY_UDP_PORT, DISCOVERY_V1_MAGIC, PREFERRED_TCP_PORT,
};
use http::{
    handle_tcp_connection, post_encrypted_rpc, post_lan_http_bytes, IpRateLimiter,
    V2ByeRequest, V2CatalogResponse, V2ConnectPollBody, V2ConnectRequestBody,
    V2LibrarySyncResponse, V2SourceCookiesPushRequest, V2SourceCookiesPushResponse,
    V2SourcePkgRequest, V2SourcePkgResponse, V2SourcePushRequest, V2SourcePushResponse,
    WirePeerIdentity, PENDING_REQUEST_TTL,
};
use legacy::{LanPushSession, LanPushStatus, TvSyncEnvelope};
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::net::{Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use sync::{
    build_peer_catalog, import_source_package_local, sanitize_lan_sync_payload,
    validate_handoff_payload, LanConnectResult, LanCookiePushReport, LanDiscoveredPeer,
    LanHandoffPayload, LanHandoffResult, LanOutgoingSas, LanPeerCatalog, LanSessionClosedEvent,
    LanSessionConnectedEvent, LanSessionInfo, LanSourceTransferFailure, LanSourceTransferReport,
    LanSyncPayload, LanSyncStateResult, LocalImportOutcome, TvSyncData,
};
use tauri::{AppHandle, Emitter};
use tokio::net::{TcpListener, UdpSocket as TokioUdpSocket};
use tokio::sync::{oneshot, watch, Notify, Semaphore};

const MAX_CONNECTIONS: usize = 16;
const PAIRING_TTL: Duration = Duration::from_secs(600);
// Exceeds max active backoff (30s) so healthy background-listening peers do not flap offline;
// clean exits still evict immediately via `bye` bursts.
const PEER_ONLINE_TTL_SECS: u64 = 45;
const ACTIVE_PROBE_BACKOFF_SECS: [u64; 4] = [2, 5, 15, 30];
const PASSIVE_MAINTENANCE_SECS: u64 = 60;
const DISCOVER_REFRESH_MIN_INTERVAL: Duration = Duration::from_millis(800);
const MAX_ACTIVE_SESSIONS: usize = 8;
const UDP_RECV_MAX_CONSECUTIVE_ERRS: u8 = 5;
const UDP_RECV_ERR_BACKOFF_MS: [u64; 3] = [50, 200, 500];
const IOS_FULL_SWEEP_INTERVAL_EMPTY: Duration = Duration::from_secs(30);
const IOS_FULL_SWEEP_INTERVAL_WITH_PEERS: Duration = Duration::from_secs(105);

fn is_fatal_udp_recv_error(err: &std::io::Error) -> bool {
    if matches!(
        err.kind(),
        std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::NotConnected
            | std::io::ErrorKind::InvalidInput
    ) {
        return true;
    }
    #[cfg(unix)]
    if matches!(
        err.raw_os_error(),
        Some(
            libc::EBADF
                | libc::ENOTSOCK
                | libc::ENOTCONN
                | libc::EINVAL
                | libc::ENETDOWN
                | libc::ENETRESET
                | libc::EPIPE
        )
    ) {
        return true;
    }
    #[cfg(target_os = "windows")]
    if matches!(
        err.raw_os_error(),
        Some(10009 | 10022 | 10038 | 10050 | 10052 | 10057)
    ) {
        return true;
    }
    false
}

/* ───────────────────── Event Sink (Production Tauri + Test Collector) ───────────────────── */

#[derive(Clone)]
pub(crate) enum LanEventSink {
    None,
    Tauri(AppHandle),
    #[cfg(test)]
    Test(Arc<Mutex<Vec<(String, Value)>>>),
}

impl LanEventSink {
    pub(crate) fn emit_json<T: Serialize>(&self, event: &str, payload: &T) {
        match self {
            Self::None => {}
            Self::Tauri(app) => {
                let _ = app.emit(event, payload);
            }
            #[cfg(test)]
            Self::Test(buf) => {
                if let Ok(val) = serde_json::to_value(payload) {
                    if let Ok(mut g) = buf.lock() {
                        g.push((event.to_string(), val));
                    }
                }
            }
        }
    }
}

/* ───────────────────── Internal Session / Pairing State ───────────────────── */

#[derive(Clone)]
pub(crate) struct PairingWindow {
    pub(crate) token: String,
    pub(crate) code: String,
    pub(crate) expires_at: Instant,
}

impl fmt::Debug for PairingWindow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingWindow")
            .field("token", &"[redacted]")
            .field("code", &"[redacted]")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Clone)]
pub(crate) enum PendingIncomingOutcome {
    Pending,
    Accepted {
        session_id: String,
        pair_id: Option<String>,
        remembered: bool,
        accept_proof: String,
    },
    Rejected,
    Cancelled,
}

pub(crate) struct PendingIncomingRequest {
    pub(crate) req_id: String,
    pub(crate) from_device_id: String,
    pub(crate) from_name: String,
    pub(crate) from_kind: String,
    pub(crate) from_edition: String,
    pub(crate) from_app_version: String,
    pub(crate) from_ip: Ipv4Addr,
    pub(crate) from_port: u16,
    pub(crate) nonce_a: String,
    pub(crate) sas: String,
    pub(crate) session_key: [u8; 32],
    pub(crate) pair_key: String,
    pub(crate) want_remember: bool,
    pub(crate) expires_at: Instant,
    pub(crate) outcome_tx: watch::Sender<PendingIncomingOutcome>,
    pub(crate) outcome_rx: watch::Receiver<PendingIncomingOutcome>,
}

impl fmt::Debug for PendingIncomingRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingIncomingRequest")
            .field("req_id", &self.req_id)
            .field("from_device_id", &self.from_device_id)
            .field("from_name", &self.from_name)
            .field("sas", &"[redacted]")
            .field("session_key", &"[redacted]")
            .field("pair_key", &"[redacted]")
            .finish()
    }
}

#[derive(Clone)]
pub(crate) struct ActiveLanSession {
    pub(crate) session_id: String,
    pub(crate) peer: LanDiscoveredPeer,
    pub(crate) peer_ip: Ipv4Addr,
    pub(crate) peer_port: u16,
    pub(crate) pair_id: Option<String>,
    pub(crate) cipher: Arc<SessionCipher>,
    pub(crate) created_at: Instant,
}

#[derive(Clone)]
struct RuntimeConfig {
    device_kind: String,
    edition: String,
    app_version: String,
    discoverable: bool,
    legacy_tv_active: bool,
    loopback_test_mode: bool,
    tcp_port: u16,
    primary_ip: String,
    local_network_error: Option<String>,
}

struct ServerHandles {
    tcp_stop_tx: Option<oneshot::Sender<()>>,
    udp_stop_tx: Option<oneshot::Sender<()>>,
    udp_socket: Option<Arc<TokioUdpSocket>>,
}

#[derive(Clone)]
struct SeenPeer {
    device_id: String,
    name: String,
    kind: String,
    edition: String,
    app_version: String,
    ip: String,
    port: u16,
    protocol_version: u8,
    last_seen_at: u64,
    last_seen_instant: Instant,
    caps: Vec<String>,
}

pub(crate) struct LanRuntime {
    pub(crate) source_store: Arc<SourceStore>,
    pub(crate) peer_store: Arc<PeerStore>,
    pub(crate) apply_global_side_effects: bool,
    sink: Mutex<LanEventSink>,
    config: Mutex<RuntimeConfig>,
    handles: Mutex<ServerHandles>,
    pairing: Mutex<Option<PairingWindow>>,
    pending_incoming: Mutex<Option<PendingIncomingRequest>>,
    outgoing_cancels: Mutex<HashMap<String, oneshot::Sender<()>>>,
    sessions: Mutex<HashMap<String, ActiveLanSession>>,
    seen_peers: Mutex<HashMap<String, SeenPeer>>,
    last_refresh: Mutex<Option<Instant>>,
    udp_notify: Arc<Notify>,
    udp_reset_backoff: AtomicBool,
    local_snapshot: Mutex<LanSyncPayload>,
    legacy_snapshot: Mutex<TvSyncData>,
    legacy_last_imported: Mutex<Option<InstalledSourceSummary>>,
    legacy_last_sync: Mutex<Option<TvSyncEnvelope>>,
    rate_limiter: Mutex<IpRateLimiter>,
    replay_cache: Mutex<ReplayCache>,
    conn_semaphore: Arc<Semaphore>,
}

static RUNTIME: Lazy<Arc<LanRuntime>> = Lazy::new(|| {
    Arc::new(LanRuntime::new(store_arc(), peer_store_arc(), true))
});

pub(crate) fn global_runtime() -> Arc<LanRuntime> {
    Arc::clone(&RUNTIME)
}

impl LanRuntime {
    pub(crate) fn new(
        source_store: Arc<SourceStore>,
        peer_store: Arc<PeerStore>,
        apply_global_side_effects: bool,
    ) -> Self {
        Self {
            source_store,
            peer_store,
            apply_global_side_effects,
            sink: Mutex::new(LanEventSink::None),
            config: Mutex::new(RuntimeConfig {
                device_kind: default_device_kind().into(),
                edition: "standard".into(),
                app_version: env!("CARGO_PKG_VERSION").into(),
                discoverable: false,
                legacy_tv_active: false,
                loopback_test_mode: false,
                tcp_port: 0,
                primary_ip: String::new(),
                local_network_error: None,
            }),
            handles: Mutex::new(ServerHandles {
                tcp_stop_tx: None,
                udp_stop_tx: None,
                udp_socket: None,
            }),
            pairing: Mutex::new(None),
            pending_incoming: Mutex::new(None),
            outgoing_cancels: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            seen_peers: Mutex::new(HashMap::new()),
            last_refresh: Mutex::new(None),
            udp_notify: Arc::new(Notify::new()),
            udp_reset_backoff: AtomicBool::new(false),
            local_snapshot: Mutex::new(LanSyncPayload::default()),
            legacy_snapshot: Mutex::new(TvSyncData::default()),
            legacy_last_imported: Mutex::new(None),
            legacy_last_sync: Mutex::new(None),
            rate_limiter: Mutex::new(IpRateLimiter::new()),
            replay_cache: Mutex::new(ReplayCache::new()),
            conn_semaphore: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
        }
    }

    pub(crate) fn set_sink(&self, sink: LanEventSink) {
        let mut g = self.sink.lock().unwrap_or_else(|e| e.into_inner());
        *g = sink;
    }

    pub(crate) fn tauri_app_handle(&self) -> Option<AppHandle> {
        let sink = self.sink.lock().unwrap_or_else(|e| e.into_inner());
        match &*sink {
            LanEventSink::Tauri(app) => Some(app.clone()),
            _ => None,
        }
    }

    pub(crate) fn emit_json<T: Serialize>(&self, event: &str, payload: &T) {
        let sink = self.sink.lock().unwrap_or_else(|e| e.into_inner()).clone();
        sink.emit_json(event, payload);
    }

    pub(crate) fn emit_peers_changed(&self) {
        let list = self.merged_peer_list();
        self.emit_json("hg:lan-peers-changed", &list);
    }

    async fn persist_peer_store<T, F>(&self, op: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&PeerStore) -> Result<T, String> + Send + 'static,
    {
        let store = Arc::clone(&self.peer_store);
        tokio::task::spawn_blocking(move || op(&store))
            .await
            .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e.to_string()))?
    }

    pub(crate) fn is_discoverable(&self) -> bool {
        self.config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .discoverable
    }

    pub(crate) fn is_background_listening(&self) -> bool {
        let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
        !cfg.discoverable && cfg.tcp_port > 0 && self.peer_store.allow_background_sync()
    }

    fn is_loopback_test_mode(&self) -> bool {
        self.config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .loopback_test_mode
    }

    pub(crate) fn serves_legacy_tv(&self) -> bool {
        let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
        cfg.edition.eq_ignore_ascii_case("tv") && (cfg.discoverable || cfg.legacy_tv_active)
    }

    pub(crate) fn is_ip_rate_limited(&self, ip: Ipv4Addr) -> bool {
        self.rate_limiter
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_limited(ip)
    }

    pub(crate) fn record_ip_attempt(&self, ip: Ipv4Addr) -> bool {
        self.rate_limiter
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record_and_check(ip)
    }

    pub(crate) fn check_replay(&self, key: String) -> bool {
        self.replay_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .check_and_insert(key)
    }

    pub(crate) fn self_wire_identity(&self) -> WirePeerIdentity {
        let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
        WirePeerIdentity {
            device_id: self.peer_store.device_id(),
            name: self.peer_store.effective_device_name(&cfg.edition),
            kind: cfg.device_kind,
            edition: cfg.edition,
            app_version: cfg.app_version,
            port: cfg.tcp_port,
            caps: vec![
                "sources".into(),
                "library".into(),
                "prefs".into(),
                "handoff".into(),
                "cookies".into(),
            ],
        }
    }

    pub(crate) fn active_pairing_secret(&self, mode: &str) -> Option<String> {
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        let active = guard.as_ref()?;
        if active.expires_at <= Instant::now() {
            *guard = None;
            return None;
        }
        match mode {
            "token" => Some(active.token.clone()),
            "code" => Some(active.code.clone()),
            _ => None,
        }
    }

    pub(crate) fn ensure_pairing_window(&self) -> Result<PairingWindow, String> {
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(active) = guard.as_ref() {
            if active.expires_at > Instant::now() + Duration::from_secs(30) {
                return Ok(active.clone());
            }
        }
        let win = PairingWindow {
            token: random_b64url(6)?,
            code: generate_4digit_code()?,
            expires_at: Instant::now() + PAIRING_TTL,
        };
        *guard = Some(win.clone());
        Ok(win)
    }

    pub(crate) fn clear_pairing_window(&self) {
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }

    pub(crate) fn insert_session(&self, session: ActiveLanSession) {
        let mut g = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        if g.len() >= MAX_ACTIVE_SESSIONS {
            if let Some(oldest) = g
                .iter()
                .min_by_key(|(_, s)| s.created_at)
                .map(|(k, _)| k.clone())
            {
                g.remove(&oldest);
            }
        }
        g.insert(session.session_id.clone(), session);
    }

    pub(crate) fn get_session(&self, session_id: &str) -> Option<ActiveLanSession> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .cloned()
    }

    pub(crate) fn remove_session(&self, session_id: &str) -> Option<ActiveLanSession> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id)
    }

    pub(crate) fn try_set_pending_incoming(&self, pending: PendingIncomingRequest) -> bool {
        let mut g = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = g.as_ref() {
            if existing.expires_at > Instant::now()
                && matches!(*existing.outcome_rx.borrow(), PendingIncomingOutcome::Pending)
            {
                return false;
            }
        }
        *g = Some(pending);
        true
    }

    pub(crate) fn subscribe_pending_incoming(
        &self,
        req_id: &str,
        from_device_id: &str,
        nonce_a: &str,
    ) -> Option<watch::Receiver<PendingIncomingOutcome>> {
        let g = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
        let p = g.as_ref()?;
        if constant_time_str_eq(&p.req_id, req_id)
            && constant_time_str_eq(&p.from_device_id, from_device_id)
            && constant_time_str_eq(&p.nonce_a, nonce_a)
        {
            Some(p.outcome_rx.clone())
        } else {
            None
        }
    }

    pub(crate) fn is_pending_expired(&self, req_id: &str) -> bool {
        let g = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
        g.as_ref()
            .is_none_or(|p| p.req_id != req_id || p.expires_at <= Instant::now())
    }

    pub(crate) fn clear_pending_if(&self, req_id: &str) {
        let mut g = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
        if g.as_ref().is_some_and(|p| p.req_id == req_id) {
            *g = None;
        }
    }

    pub(crate) fn cancel_pending_incoming(&self, req_id: &str, from_device_id: &str, nonce_a: &str) {
        let mut g = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = g.as_ref() {
            if constant_time_str_eq(&p.req_id, req_id)
                && constant_time_str_eq(&p.from_device_id, from_device_id)
                && constant_time_str_eq(&p.nonce_a, nonce_a)
            {
                let _ = p.outcome_tx.send(PendingIncomingOutcome::Cancelled);
                *g = None;
            }
        }
    }

    pub(crate) fn local_sync_snapshot(&self) -> LanSyncPayload {
        self.local_snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(crate) fn set_local_sync_snapshot(&self, snapshot: LanSyncPayload) {
        let clean = sanitize_lan_sync_payload(snapshot, &self.source_store);
        let mut g = self.local_snapshot.lock().unwrap_or_else(|e| e.into_inner());
        *g = clean;
    }

    pub(crate) fn legacy_tv_snapshot(&self) -> TvSyncData {
        self.legacy_snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(crate) fn set_legacy_tv_snapshot(&self, snap: TvSyncData) {
        let mut g = self.legacy_snapshot.lock().unwrap_or_else(|e| e.into_inner());
        *g = snap;
    }

    pub(crate) fn set_legacy_last_imported(&self, summary: InstalledSourceSummary) {
        let mut g = self
            .legacy_last_imported
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *g = Some(summary);
    }

    pub(crate) fn set_legacy_last_sync(&self, envelope: TvSyncEnvelope) {
        let mut g = self.legacy_last_sync.lock().unwrap_or_else(|e| e.into_inner());
        *g = Some(envelope);
    }

    pub(crate) fn legacy_push_status(&self) -> LanPushStatus {
        let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let active = cfg.tcp_port > 0;
        let pairing_win = {
            let mut p = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
            if p.as_ref().is_some_and(|s| s.expires_at <= Instant::now()) {
                *p = None;
            }
            p.clone()
        };
        let last = self
            .legacy_last_imported
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let sync = self
            .legacy_last_sync
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let ip = if cfg.primary_ip.is_empty() {
            detect_lan_ipv4()
        } else {
            cfg.primary_ip
        };
        let url = if active && !ip.is_empty() {
            pairing_win
                .as_ref()
                .map(|s| format!("http://{ip}:{}/?t={}", cfg.tcp_port, s.token))
        } else {
            None
        };
        let code = if active {
            pairing_win.as_ref().map(|s| s.code.clone())
        } else {
            None
        };
        LanPushStatus {
            active,
            pairing: active && pairing_win.is_some(),
            url,
            code,
            last_imported: last,
            last_sync: sync,
        }
    }

    fn build_beacon_bytes(&self, msg_type: &str) -> Result<Vec<u8>, String> {
        self.build_beacon_bytes_with_bg(msg_type, false)
    }

    fn build_beacon_bytes_with_bg(
        &self,
        msg_type: &str,
        background_only: bool,
    ) -> Result<Vec<u8>, String> {
        let ident = self.self_wire_identity();
        let proto = if ident.edition.eq_ignore_ascii_case("tv") {
            vec![2, 1]
        } else {
            vec![2]
        };
        encode_v2_beacon(&LanBeaconPacket {
            v: 2,
            msg_type: msg_type.into(),
            device_id: ident.device_id,
            name: ident.name,
            kind: ident.kind,
            edition: ident.edition,
            app_version: ident.app_version,
            proto,
            port: ident.port,
            caps: ident.caps,
            background_only,
        })
    }

    fn known_peer_ipv4s(&self) -> Vec<Ipv4Addr> {
        let mut out = Vec::new();
        for p in self.peer_store.list_lan_summaries() {
            if let Ok(ip) = p.last_ip.parse::<Ipv4Addr>() {
                if is_allowed_lan_ipv4(ip) {
                    out.push(ip);
                }
            }
        }
        let g = self.seen_peers.lock().unwrap_or_else(|e| e.into_inner());
        for p in g.values() {
            if let Ok(ip) = p.ip.parse::<Ipv4Addr>() {
                if is_allowed_lan_ipv4(ip) {
                    out.push(ip);
                }
            }
        }
        out
    }

    fn record_seen_peer(&self, peer: SeenPeer) -> bool {
        let mut g = self.seen_peers.lock().unwrap_or_else(|e| e.into_inner());
        let changed = match g.get(&peer.device_id) {
            None => true,
            Some(prev) => {
                prev.name != peer.name
                    || prev.ip != peer.ip
                    || prev.port != peer.port
                    || prev.protocol_version != peer.protocol_version
            }
        };
        g.insert(peer.device_id.clone(), peer);
        changed
    }

    fn remove_seen_peer(&self, device_id: &str) -> bool {
        self.seen_peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(device_id)
            .is_some()
    }

    fn has_seen_peers(&self) -> bool {
        !self
            .seen_peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    }

    fn notify_udp_loop(&self, reset_backoff: bool) {
        if reset_backoff {
            self.udp_reset_backoff.store(true, Ordering::Release);
        }
        self.udp_notify.notify_one();
    }

    fn evict_stale_peers(&self) -> bool {
        let now = Instant::now();
        let mut g = self.seen_peers.lock().unwrap_or_else(|e| e.into_inner());
        let before = g.len();
        g.retain(|_, p| now.duration_since(p.last_seen_instant) <= Duration::from_secs(PEER_ONLINE_TTL_SECS));
        g.len() != before
    }

    pub(crate) fn merged_peer_list(&self) -> Vec<LanDiscoveredPeer> {
        let now = Instant::now();
        let paired_list = self.peer_store.list_lan_summaries();
        let paired_by_dev: HashMap<String, &LanPairedPeerSummary> = paired_list
            .iter()
            .map(|p| (p.peer_device_id.clone(), p))
            .collect();

        let seen: Vec<SeenPeer> = {
            let mut g = self.seen_peers.lock().unwrap_or_else(|e| e.into_inner());
            g.retain(|_, p| now.duration_since(p.last_seen_instant) <= Duration::from_secs(PEER_ONLINE_TTL_SECS));
            g.values().cloned().collect()
        };

        let mut out: HashMap<String, LanDiscoveredPeer> = HashMap::new();
        for s in seen {
            let matched = paired_by_dev.get(&s.device_id).copied();
            out.insert(
                s.device_id.clone(),
                LanDiscoveredPeer {
                    device_id: s.device_id,
                    name: s.name,
                    kind: s.kind,
                    edition: s.edition,
                    app_version: s.app_version,
                    ip: s.ip,
                    port: s.port,
                    protocol_version: s.protocol_version,
                    paired: matched.is_some(),
                    pair_id: matched.map(|m| m.pair_id.clone()),
                    last_seen_at: s.last_seen_at,
                    online: true,
                    caps: s.caps,
                },
            );
        }

        for p in paired_list {
            out.entry(p.peer_device_id.clone()).or_insert_with(|| LanDiscoveredPeer {
                device_id: p.peer_device_id.clone(),
                name: p.name.clone(),
                kind: p.peer_kind.clone(),
                edition: p.peer_edition.clone(),
                app_version: String::new(),
                ip: p.last_ip.clone(),
                port: p.last_port,
                protocol_version: p.protocol_version,
                paired: true,
                pair_id: Some(p.pair_id.clone()),
                last_seen_at: p.last_synced_at,
                online: false,
                caps: if p.protocol_version >= 2 {
                    vec!["sources".into(), "library".into(), "prefs".into(), "handoff".into()]
                } else {
                    vec!["sources".into(), "library".into(), "prefs".into()]
                },
            });
        }

        let mut list: Vec<LanDiscoveredPeer> = out.into_values().collect();
        list.sort_by(|a, b| {
            let rank = |p: &LanDiscoveredPeer| -> u8 {
                match (p.paired, p.online) {
                    (true, true) => 0,
                    (false, true) => 1,
                    (true, false) => 2,
                    (false, false) => 3,
                }
            };
            rank(a)
                .cmp(&rank(b))
                .then_with(|| b.last_seen_at.cmp(&a.last_seen_at))
                .then_with(|| a.name.cmp(&b.name))
        });
        list
    }

    async fn ensure_tcp_started(
        self: &Arc<Self>,
        prefer_fixed_port: bool,
        bind_loopback_only: bool,
    ) -> Result<u16, String> {
        {
            let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            let handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            if cfg.tcp_port > 0
                && handles
                    .tcp_stop_tx
                    .as_ref()
                    .is_some_and(|tx| !tx.is_closed())
            {
                return Ok(cfg.tcp_port);
            }
        }

        let bind_ip = if bind_loopback_only {
            Ipv4Addr::LOCALHOST
        } else {
            Ipv4Addr::UNSPECIFIED
        };
        let listener = if prefer_fixed_port && !bind_loopback_only {
            match TcpListener::bind(SocketAddr::from((bind_ip, PREFERRED_TCP_PORT))).await {
                Ok(l) => l,
                Err(_) => TcpListener::bind(SocketAddr::from((bind_ip, 0)))
                    .await
                    .map_err(|e| {
                        crate::i18n_err::fmt1(
                            "error.lanServerStartFailed",
                            crate::net::redact_error_proxy_auth(&e.to_string()),
                        )
                    })?,
            }
        } else {
            TcpListener::bind(SocketAddr::from((bind_ip, 0)))
                .await
                .map_err(|e| {
                    crate::i18n_err::fmt1(
                        "error.lanServerStartFailed",
                        crate::net::redact_error_proxy_auth(&e.to_string()),
                    )
                })?
        };
        let port = listener
            .local_addr()
            .map_err(|e| crate::i18n_err::fmt1("error.lanServerStartFailed", e))?
            .port();

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let rt = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, peer_addr)) = accepted else { break; };
                        let Ok(permit) = Arc::clone(&rt.conn_semaphore).try_acquire_owned() else {
                            drop(stream);
                            continue;
                        };
                        let rt_conn = Arc::clone(&rt);
                        tokio::spawn(async move {
                            let _permit = permit;
                            handle_tcp_connection(stream, peer_addr, rt_conn).await;
                        });
                    }
                }
            }
        });

        {
            let mut handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            handles.tcp_stop_tx = Some(stop_tx);
        }
        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.tcp_port = port;
        }
        Ok(port)
    }

    async fn ensure_udp_started(
        self: &Arc<Self>,
        skip_udp_for_test: bool,
        active_probe: bool,
    ) -> Option<String> {
        if skip_udp_for_test {
            return None;
        }
        let existing_udp = {
            let handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            if handles
                .udp_stop_tx
                .as_ref()
                .is_some_and(|tx| !tx.is_closed())
            {
                handles.udp_socket.clone()
            } else {
                None
            }
        };
        if let Some(udp) = existing_udp {
            if active_probe {
                if let Ok(probe) = self.build_beacon_bytes("probe") {
                    let known = self.known_peer_ipv4s();
                    let err = send_discovery_pulse(&udp, &probe, &known, true, true).await;
                    let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
                    cfg.local_network_error = err.clone();
                    let mut last = self.last_refresh.lock().unwrap_or_else(|e| e.into_inner());
                    *last = Some(Instant::now());
                    drop(last);
                    drop(cfg);
                    self.notify_udp_loop(true);
                    return err;
                }
            }
            self.notify_udp_loop(false);
            return self
                .config
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .local_network_error
                .clone();
        }

        let sock = match bind_udp_discovery_socket(DISCOVERY_UDP_PORT) {
            Ok(s) => Arc::new(s),
            Err(err) => {
                let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
                cfg.local_network_error = Some(err.clone());
                return Some(err);
            }
        };

        let initial_err = if active_probe {
            if let Ok(probe) = self.build_beacon_bytes("probe") {
                let known = self.known_peer_ipv4s();
                send_discovery_pulse(&sock, &probe, &known, true, true).await
            } else {
                None
            }
        } else {
            None
        };
        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.local_network_error = initial_err.clone();
        }
        if active_probe {
            let mut last = self.last_refresh.lock().unwrap_or_else(|e| e.into_inner());
            *last = Some(Instant::now());
        }
        self.udp_reset_backoff.store(false, Ordering::Release);

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let sock_loop = Arc::clone(&sock);
        let rt = Arc::clone(self);
        tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            let mut backoff_idx: usize = 0;
            let mut burst_pending = active_probe;
            let mut consecutive_recv_errs: u8 = 0;
            let mut last_ios_sweep = active_probe.then(Instant::now);
            // Disarmed (`None`) in passive mode with empty `seen_peers` so idle background
            // listening registers zero Tokio timers and causes zero periodic wakeups.
            let mut timer: Option<Pin<Box<tokio::time::Sleep>>> =
                arm_udp_timer(&rt, backoff_idx, burst_pending);

            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = rt.udp_notify.notified() => {
                        let reset = rt.udp_reset_backoff.swap(false, Ordering::AcqRel);
                        if rt.is_discoverable() {
                            if reset {
                                backoff_idx = 0;
                                burst_pending = false;
                                last_ios_sweep = Some(Instant::now());
                            }
                        } else {
                            backoff_idx = 0;
                            burst_pending = false;
                        }
                        timer = arm_udp_timer(&rt, backoff_idx, burst_pending);
                    }
                    _ = await_optional_sleep(&mut timer) => {
                        if rt.is_discoverable() {
                            if burst_pending {
                                burst_pending = false;
                                if let Ok(probe) = rt.build_beacon_bytes("probe") {
                                    let known = rt.known_peer_ipv4s();
                                    // Follow-up burst improves Wi-Fi reliability on non-iOS while skipping a
                                    // second back-to-back 253-host /24 subnet sweep on iOS.
                                    let _ = send_discovery_pulse(&sock_loop, &probe, &known, true, false).await;
                                }
                            } else {
                                if rt.evict_stale_peers() {
                                    rt.emit_peers_changed();
                                }
                                if let Ok(probe) = rt.build_beacon_bytes("probe") {
                                    let known = rt.known_peer_ipv4s();
                                    let min_sweep_gap = if rt.has_seen_peers() {
                                        IOS_FULL_SWEEP_INTERVAL_WITH_PEERS
                                    } else {
                                        IOS_FULL_SWEEP_INTERVAL_EMPTY
                                    };
                                    let ios_sweep = last_ios_sweep
                                        .is_none_or(|ts| ts.elapsed() >= min_sweep_gap);
                                    let _ = send_discovery_pulse(&sock_loop, &probe, &known, true, ios_sweep).await;
                                    if ios_sweep {
                                        last_ios_sweep = Some(Instant::now());
                                    }
                                }
                                backoff_idx = (backoff_idx + 1).min(ACTIVE_PROBE_BACKOFF_SECS.len() - 1);
                            }
                        } else if rt.evict_stale_peers() {
                            rt.emit_peers_changed();
                        }
                        timer = arm_udp_timer(&rt, backoff_idx, burst_pending);
                    }
                    pkt = sock_loop.recv_from(&mut buf) => {
                        match pkt {
                            Ok((len, src_addr)) => {
                                consecutive_recv_errs = 0;
                                rt.handle_udp_packet(&sock_loop, &buf[..len], src_addr).await;
                                if !rt.is_discoverable() {
                                    let has_seen = rt.has_seen_peers();
                                    if has_seen && timer.is_none() {
                                        timer = Some(Box::pin(tokio::time::sleep(
                                            Duration::from_secs(PASSIVE_MAINTENANCE_SECS),
                                        )));
                                    } else if !has_seen && timer.is_some() {
                                        timer = None;
                                    }
                                }
                            }
                            Err(err) => {
                                consecutive_recv_errs = consecutive_recv_errs.saturating_add(1);
                                if is_fatal_udp_recv_error(&err)
                                    || consecutive_recv_errs >= UDP_RECV_MAX_CONSECUTIVE_ERRS
                                {
                                    break;
                                }
                                let delay_idx = usize::from(consecutive_recv_errs - 1)
                                    .min(UDP_RECV_ERR_BACKOFF_MS.len() - 1);
                                let backoff = Duration::from_millis(UDP_RECV_ERR_BACKOFF_MS[delay_idx]);
                                tokio::select! {
                                    _ = &mut stop_rx => break,
                                    _ = tokio::time::sleep(backoff) => {}
                                }
                            }
                        }
                    }
                }
            }
            // Drop stale socket reference on exit so `udp_stop_tx.is_closed()` self-heals cleanly.
            let mut handles = rt.handles.lock().unwrap_or_else(|e| e.into_inner());
            if handles
                .udp_socket
                .as_ref()
                .is_some_and(|cur| Arc::ptr_eq(cur, &sock_loop))
            {
                handles.udp_socket = None;
            }
        });

        {
            let mut handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            handles.udp_stop_tx = Some(stop_tx);
            handles.udp_socket = Some(sock);
        }
        initial_err
    }

    async fn handle_udp_packet(&self, sock_loop: &TokioUdpSocket, data: &[u8], src_addr: SocketAddr) {
        if !is_allowed_lan_peer_ip(src_addr.ip()) {
            return;
        }
        let Some(src_v4) = discovery::normalize_peer_ipv4(src_addr.ip()) else {
            return;
        };

        // 1. V2 beacon (`HGHUBX_PEER_V2\n{...}`)
        if let Some(beacon) = decode_v2_beacon(data) {
            let local_id = self.peer_store.device_id();
            if beacon.device_id == local_id {
                return;
            }
            let sender_paired = self.peer_store.has_peer_device_id(&beacon.device_id);
            if !self.is_discoverable() && !sender_paired {
                // Passive background listener ignores unpaired peers completely so
                // it never populates `seen_peers`, emits WebView IPC, or arms the 60s sweep timer.
                return;
            }
            if beacon.msg_type == "bye" {
                // A paired peer transitioning from foreground discoverable to background
                // paired-only listening stays reachable; only unpaired peers evict it.
                if beacon.background_only && sender_paired {
                    return;
                }
                if self.remove_seen_peer(&beacon.device_id) {
                    self.emit_peers_changed();
                }
                return;
            }
            if beacon.msg_type == "hello" || beacon.msg_type == "probe" {
                if beacon.port >= 1024 {
                    let proto_ver = beacon.proto.iter().copied().max().unwrap_or(2);
                    let changed = self.record_seen_peer(SeenPeer {
                        device_id: beacon.device_id.clone(),
                        name: clean_device_name(&beacon.name, "HGhubX"),
                        kind: beacon.kind,
                        edition: beacon.edition,
                        app_version: beacon.app_version,
                        ip: src_v4.to_string(),
                        port: beacon.port,
                        protocol_version: proto_ver,
                        last_seen_at: now_secs(),
                        last_seen_instant: Instant::now(),
                        caps: if beacon.caps.is_empty() {
                            vec!["sources".into(), "library".into(), "prefs".into(), "handoff".into()]
                        } else {
                            beacon.caps
                        },
                    });
                    if changed {
                        self.emit_peers_changed();
                    }
                }
                // Reply `hello` to all probes when discoverable, or strictly to paired
                // devices when silently listening in opt-in background mode.
                if beacon.msg_type == "probe"
                    && (self.is_discoverable() || (self.is_background_listening() && sender_paired))
                {
                    if let Ok(hello) =
                        self.build_beacon_bytes_with_bg("hello", !self.is_discoverable())
                    {
                        let _ = sock_loop.send_to(&hello, src_addr).await;
                    }
                }
            }
            return;
        }

        // 2. Legacy v1 discovery probe (`HGHUBX_DISCOVER_V1`) -> TV answers v1!
        if data.len() >= DISCOVERY_V1_MAGIC.len() && data.starts_with(DISCOVERY_V1_MAGIC) {
            if self.serves_legacy_tv() {
                let ident = self.self_wire_identity();
                let pairing_active = self.active_pairing_secret("token").is_some();
                let reply = json!({
                    "app": "hghubx-tv",
                    "v": 1,
                    "proto": [2, 1],
                    "kind": "tv",
                    "deviceId": ident.device_id,
                    "name": ident.name,
                    "port": ident.port,
                    "pairing": pairing_active,
                    "pairedIds": self.peer_store.paired_ids(),
                })
                .to_string();
                let _ = sock_loop.send_to(reply.as_bytes(), src_addr).await;
            }
            return;
        }

        // 3. Legacy v1 TV reply (`{"app":"hghubx-tv","v":1,...}`) -> surface old tv-v3.4.0!
        if let Ok(v) = serde_json::from_slice::<Value>(data) {
            if v.get("app").and_then(Value::as_str) == Some("hghubx-tv") {
                let device_id = v
                    .get("deviceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let local_id = self.peer_store.device_id();
                if device_id.is_empty() || device_id.len() > 64 || device_id == local_id {
                    return;
                }
                if !self.is_discoverable() && !self.peer_store.has_peer_device_id(&device_id) {
                    return;
                }
                let Some(port) = v
                    .get("port")
                    .and_then(Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .filter(|p| *p >= 1024)
                else {
                    return;
                };
                // If peer advertises v2 in `proto` or we already saw it as v2, don't downgrade to v1.
                let proto_ver = v
                    .get("proto")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.iter().filter_map(Value::as_u64).max())
                    .map(|m| m as u8)
                    .unwrap_or(1);
                let already_v2 = self
                    .seen_peers
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&device_id)
                    .is_some_and(|p| p.protocol_version >= 2);
                if already_v2 && proto_ver < 2 {
                    return;
                }
                let name = clean_device_name(
                    v.get("name").and_then(Value::as_str).unwrap_or("HGhubX TV"),
                    "HGhubX TV",
                );
                let changed = self.record_seen_peer(SeenPeer {
                    device_id,
                    name,
                    kind: "tv".into(),
                    edition: "tv".into(),
                    app_version: String::new(),
                    ip: src_v4.to_string(),
                    port,
                    protocol_version: proto_ver,
                    last_seen_at: now_secs(),
                    last_seen_instant: Instant::now(),
                    caps: if proto_ver >= 2 {
                        vec!["sources".into(), "library".into(), "prefs".into(), "handoff".into()]
                    } else {
                        vec!["sources".into(), "library".into(), "prefs".into()]
                    },
                });
                if changed {
                    self.emit_peers_changed();
                }
            }
        }
    }

    async fn send_background_transition_bye(&self) {
        let udp = {
            let handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            handles.udp_socket.clone()
        };
        if let Some(udp) = udp {
            if let Ok(bye) = self.build_beacon_bytes_with_bg("bye", true) {
                let known = self.known_peer_ipv4s();
                send_bye_burst(&udp, &bye, &known).await;
            }
        }
    }

    async fn stop_udp(&self, send_bye: bool) {
        let (stop_tx, sock) = {
            let mut handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            (handles.udp_stop_tx.take(), handles.udp_socket.take())
        };
        if send_bye {
            if let Some(udp) = sock {
                if let Ok(bye) = self.build_beacon_bytes("bye") {
                    let known = self.known_peer_ipv4s();
                    send_bye_burst(&udp, &bye, &known).await;
                }
            }
        }
        drop(stop_tx);
    }

    fn stop_tcp_and_sessions(&self) {
        {
            let mut handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
            handles.tcp_stop_tx = None;
        }
        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.tcp_port = 0;
            cfg.legacy_tv_active = false;
        }
        let closed_ids: Vec<String> = {
            let mut g = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            g.drain().map(|(id, _)| id).collect()
        };
        for sid in closed_ids {
            self.emit_json(
                "hg:lan-session-closed",
                &LanSessionClosedEvent {
                    session_id: sid,
                    reason: Some("stopped".into()),
                },
            );
        }
        let cancels: Vec<oneshot::Sender<()>> = {
            let mut g = self.outgoing_cancels.lock().unwrap_or_else(|e| e.into_inner());
            g.drain().map(|(_, tx)| tx).collect()
        };
        for tx in cancels {
            let _ = tx.send(());
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn session_start_internal(
        self: &Arc<Self>,
        device_name: Option<String>,
        device_kind: String,
        edition: String,
        app_version: String,
        discoverable: bool,
        allow_background: Option<bool>,
        loopback_test_mode: bool,
    ) -> Result<LanSessionInfo, String> {
        let clean_edition = if edition.eq_ignore_ascii_case("tv") {
            "tv".to_string()
        } else {
            "standard".to_string()
        };
        let clean_kind = match device_kind.as_str() {
            "phone" | "desktop" | "tv" => device_kind,
            _ if clean_edition == "tv" => "tv".into(),
            _ => default_device_kind().into(),
        };
        let clean_ver = clean_device_name(&app_version, env!("CARGO_PKG_VERSION"));

        // Do not overwrite persisted custom device_name with platform fallback defaults during session start;
        // explicit user renames go through `lan_session_update_config`.
        let name_opt = device_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .filter(|s| {
                self.peer_store.device_name().is_some()
                    || (s != &super::peer_store::default_platform_device_name("standard")
                        && s != &super::peer_store::default_platform_device_name("tv"))
            });
        if name_opt.is_some() || allow_background.is_some() {
            let edition_for_save = clean_edition.clone();
            let _ = self
                .persist_peer_store(move |s| {
                    s.update_config(name_opt, allow_background, &edition_for_save)
                })
                .await;
        }

        let effective_bg = allow_background.unwrap_or_else(|| self.peer_store.allow_background_sync());
        let ips = if loopback_test_mode {
            vec!["127.0.0.1".into()]
        } else {
            detect_lan_ipv4s_with_diag_async().await
        };
        let primary_ip = ips.first().cloned().unwrap_or_default();

        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.device_kind = clean_kind.clone();
            cfg.edition = clean_edition.clone();
            cfg.app_version = clean_ver;
            cfg.discoverable = discoverable;
            cfg.loopback_test_mode = loopback_test_mode;
            cfg.primary_ip = primary_ip.clone();
            if !discoverable {
                cfg.legacy_tv_active = false;
            }
        }

        // Prefer a stable LAN port across ALL editions (falls back to OS port 0 if busy)
        // so paired peers' saved `last_port` stays reachable across restarts even if UDP is blocked.
        let prefer_fixed = true;
        if discoverable {
            let port = self
                .ensure_tcp_started(prefer_fixed, loopback_test_mode)
                .await?;
            let win = self.ensure_pairing_window()?;
            let local_err = self.ensure_udp_started(loopback_test_mode, true).await;
            let expires_in_sec = win
                .expires_at
                .saturating_duration_since(Instant::now())
                .as_secs();
            let qr_url = (!primary_ip.is_empty())
                .then(|| format!("http://{primary_ip}:{port}/?t={}&v=2", win.token));
            return Ok(LanSessionInfo {
                device_id: self.peer_store.device_id(),
                device_name: self.peer_store.effective_device_name(&clean_edition),
                device_kind: clean_kind,
                edition: clean_edition,
                discoverable: true,
                allow_background: effective_bg,
                ip: primary_ip,
                ips,
                port,
                qr_url,
                pair_code: Some(win.code),
                expires_in_sec: Some(expires_in_sec),
                local_network_error: local_err,
            });
        }

        // Non-discoverable mode: clear pairing window and pending incoming prompts.
        self.clear_pairing_window();
        if let Some(p) = self
            .pending_incoming
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = p.outcome_tx.send(PendingIncomingOutcome::Cancelled);
        }

        let should_bind_bg =
            effective_bg && (self.peer_store.has_peers() || allow_background == Some(true));
        let port = if should_bind_bg {
            let tcp_port = self
                .ensure_tcp_started(prefer_fixed, loopback_test_mode)
                .await?;
            // Keep a silent passive UDP listener so already-paired peers probing the LAN
            // (including Play Handoff) can discover our live IP/port without exposing us to strangers.
            let _ = self.ensure_udp_started(loopback_test_mode, false).await;
            tcp_port
        } else {
            self.stop_udp(false).await;
            self.stop_tcp_and_sessions();
            0
        };

        Ok(LanSessionInfo {
            device_id: self.peer_store.device_id(),
            device_name: self.peer_store.effective_device_name(&clean_edition),
            device_kind: clean_kind,
            edition: clean_edition,
            discoverable: false,
            allow_background: effective_bg,
            ip: primary_ip,
            ips,
            port,
            qr_url: None,
            pair_code: None,
            expires_in_sec: None,
            local_network_error: None,
        })
    }

    pub(crate) async fn session_stop_internal(
        self: &Arc<Self>,
        keep_background: Option<bool>,
    ) -> Result<(), String> {
        let (was_discoverable, was_tcp_running) = {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            let prev = cfg.discoverable;
            cfg.discoverable = false;
            (prev, cfg.tcp_port > 0)
        };

        self.clear_pairing_window();
        if let Some(p) = self
            .pending_incoming
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = p.outcome_tx.send(PendingIncomingOutcome::Cancelled);
        }

        let keep_bg = keep_background.unwrap_or(false) && self.peer_store.allow_background_sync();
        if keep_bg {
            if was_discoverable {
                // Evict from unpaired peers while keeping paired peers online and passive UDP alive.
                self.send_background_transition_bye().await;
            }
            if was_tcp_running && !self.is_loopback_test_mode() {
                let udp_alive = {
                    let handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
                    handles
                        .udp_stop_tx
                        .as_ref()
                        .is_some_and(|tx| !tx.is_closed())
                };
                if !udp_alive {
                    let _ = self.ensure_udp_started(false, false).await;
                } else {
                    self.notify_udp_loop(false);
                }
            }
            return Ok(());
        }

        self.stop_udp(was_discoverable || was_tcp_running).await;
        self.stop_tcp_and_sessions();
        Ok(())
    }

    pub(crate) async fn legacy_tv_peer_start(
        self: &Arc<Self>,
        app: AppHandle,
        device_name: Option<String>,
        open_pairing: bool,
    ) -> Result<LanPushSession, String> {
        self.set_sink(LanEventSink::Tauri(app));
        if let Some(ref name) = device_name {
            let clean = clean_device_name(name, "HGhubX TV");
            let _ = self
                .persist_peer_store(move |s| s.update_config(Some(clean), None, "tv"))
                .await;
        }
        let ips = detect_lan_ipv4s_with_diag_async().await;
        let ip = ips.first().cloned().unwrap_or_default();
        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.device_kind = "tv".into();
            cfg.edition = "tv".into();
            cfg.legacy_tv_active = true;
            cfg.primary_ip = ip.clone();
        }
        let port = self.ensure_tcp_started(true, false).await?;
        let _ = self.ensure_udp_started(false, true).await;

        let (token, code) = if open_pairing {
            let win = self.ensure_pairing_window()?;
            (win.token, win.code)
        } else {
            let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(p) = guard.as_ref() {
                if p.expires_at > Instant::now() {
                    (p.token.clone(), p.code.clone())
                } else {
                    *guard = None;
                    (String::new(), String::new())
                }
            } else {
                (String::new(), String::new())
            }
        };

        let url = if token.is_empty() || ip.is_empty() {
            String::new()
        } else {
            format!("http://{ip}:{port}/?t={token}")
        };
        Ok(LanPushSession {
            url,
            ip,
            port,
            token,
            code,
            device_id: self.peer_store.device_id(),
            name: self.peer_store.effective_device_name("tv"),
        })
    }

    async fn one_shot_discover_probe(&self) {
        if self.is_loopback_test_mode() || !self.peer_store.has_peers() {
            return;
        }
        let Ok(sock) = bind_udp_discovery_socket(0) else {
            return;
        };
        let Ok(probe) = self.build_beacon_bytes("probe") else {
            return;
        };
        let known = self.known_peer_ipv4s();
        let expected_ids: HashSet<String> = self
            .peer_store
            .list_lan_summaries()
            .into_iter()
            .filter_map(|p| {
                let id = p.peer_device_id.trim().to_string();
                (!id.is_empty()).then_some(id)
            })
            .collect();
        let local_id = self.peer_store.device_id();
        let _ = send_discovery_pulse(&sock, &probe, &known, false, true).await;

        let deadline = tokio::time::Instant::now() + Duration::from_millis(450);
        let mut buf = [0u8; 1024];
        let mut replied_ids: HashSet<String> = HashSet::new();
        let mut any_changed = false;

        loop {
            let recv = tokio::time::timeout_at(deadline, sock.recv_from(&mut buf)).await;
            let Ok(Ok((len, src_addr))) = recv else {
                break;
            };
            if !is_allowed_lan_peer_ip(src_addr.ip()) {
                continue;
            }
            let Some(src_v4) = discovery::normalize_peer_ipv4(src_addr.ip()) else {
                continue;
            };
            let Some(beacon) = decode_v2_beacon(&buf[..len]) else {
                continue;
            };
            if beacon.device_id == local_id
                || beacon.port < 1024
                || (beacon.msg_type != "hello" && beacon.msg_type != "probe")
            {
                continue;
            }
            let proto_ver = beacon.proto.iter().copied().max().unwrap_or(2);
            let changed = self.record_seen_peer(SeenPeer {
                device_id: beacon.device_id.clone(),
                name: clean_device_name(&beacon.name, "HGhubX"),
                kind: beacon.kind,
                edition: beacon.edition,
                app_version: beacon.app_version,
                ip: src_v4.to_string(),
                port: beacon.port,
                protocol_version: proto_ver,
                last_seen_at: now_secs(),
                last_seen_instant: Instant::now(),
                caps: if beacon.caps.is_empty() {
                    vec!["sources".into(), "library".into(), "prefs".into(), "handoff".into()]
                } else {
                    beacon.caps
                },
            });
            if changed {
                any_changed = true;
            }
            if expected_ids.contains(&beacon.device_id) {
                replied_ids.insert(beacon.device_id);
                if !expected_ids.is_empty() && replied_ids.len() >= expected_ids.len() {
                    break;
                }
            }
        }
        if any_changed {
            self.emit_peers_changed();
        }
    }

    pub(crate) async fn discover_refresh_internal(
        self: &Arc<Self>,
    ) -> Result<Vec<LanDiscoveredPeer>, String> {
        let should_pulse = {
            let mut last = self.last_refresh.lock().unwrap_or_else(|e| e.into_inner());
            if last.is_some_and(|t| t.elapsed() < DISCOVER_REFRESH_MIN_INTERVAL) {
                false
            } else {
                *last = Some(Instant::now());
                true
            }
        };

        if should_pulse {
            invalidate_lan_interface_cache();
            let udp_opt = {
                let handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
                if handles
                    .udp_stop_tx
                    .as_ref()
                    .is_some_and(|tx| !tx.is_closed())
                {
                    handles.udp_socket.clone()
                } else {
                    None
                }
            };
            if let Some(udp) = udp_opt {
                if let Ok(probe) = self.build_beacon_bytes("probe") {
                    let known = self.known_peer_ipv4s();
                    let include_v1 = self.is_discoverable();
                    let err = send_discovery_pulse(&udp, &probe, &known, include_v1, true).await;
                    if err.is_some() {
                        let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
                        cfg.local_network_error = err;
                    }
                    if self.is_discoverable() {
                        // Explicit refresh resets active discovery backoff back to 2s.
                        self.notify_udp_loop(true);
                    } else {
                        // Called outside the LAN UI (e.g. Play Handoff picker): wait briefly so
                        // background-listening paired peers' `hello` replies populate `seen_peers`.
                        tokio::time::sleep(Duration::from_millis(350)).await;
                    }
                }
            } else {
                self.one_shot_discover_probe().await;
            }
        }
        Ok(self.merged_peer_list())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn connect_internal(
        self: &Arc<Self>,
        ip: String,
        port: u16,
        _device_id: Option<String>,
        pair_id: Option<String>,
        code: Option<String>,
        token: Option<String>,
        want_remember: bool,
    ) -> Result<LanConnectResult, String> {
        let ipv4: Ipv4Addr = ip
            .trim()
            .parse()
            .map_err(|_| crate::i18n_err::key("error.lanPeerIpInvalid"))?;
        if !is_allowed_lan_ipv4(ipv4) {
            return Err(crate::i18n_err::key("error.lanPrivateIpv4Only"));
        }
        if port < 1024 {
            return Err(crate::i18n_err::key("error.lanPeerPortInvalid"));
        }

        let ident = self.self_wire_identity();
        let req_id = random_b64url(12)?;
        let nonce_a = random_b64url(16)?;
        let kp_a = EphemeralKeypair::generate()?;
        let pub_a = kp_a.pub_b64();

        // Determine auth mode: paired fast-path > QR token > 4-digit code > 1-tap unpaired.
        let paired_rec = pair_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|pid| self.peer_store.get_by_pair_id(pid));

        let ts = now_secs();
        let (req_pair_id, req_ts, req_pair_proof_a, req_pairing_proof, req_pairing_mode) =
            if let Some(ref p) = paired_rec {
                let pa = compute_pair_proof_a(&p.pair_key, &req_id, ts, &nonce_a, &pub_a);
                (Some(p.pair_id.clone()), Some(ts), Some(pa), None, None)
            } else if let Some(tok) = token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let proof = compute_pairing_proof(tok, &pub_a, &nonce_a);
                (None, None, None, Some(proof), Some("token".to_string()))
            } else if let Some(c) = code.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let proof = compute_pairing_proof(c, &pub_a, &nonce_a);
                (None, None, None, Some(proof), Some("code".to_string()))
            } else {
                (None, None, None, None, None)
            };

        let body = V2ConnectRequestBody {
            req_id: req_id.clone(),
            from_device_id: ident.device_id.clone(),
            from_name: ident.name.clone(),
            from_kind: ident.kind.clone(),
            from_edition: ident.edition.clone(),
            from_app_version: ident.app_version.clone(),
            from_port: ident.port,
            ecdh_pub_a: pub_a.clone(),
            nonce_a: nonce_a.clone(),
            want_remember,
            pair_id: req_pair_id,
            ts: req_ts,
            pair_proof_a: req_pair_proof_a,
            pairing_proof: req_pairing_proof,
            pairing_mode: req_pairing_mode,
        };
        let payload = serde_json::to_vec(&body)
            .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))?;
        let (status, resp_bytes) = post_lan_http_bytes(
            ipv4,
            port,
            "/v2/connect/request",
            "application/json; charset=utf-8",
            &[],
            &payload,
            15,
        )
        .await?;

        let parsed: Value = serde_json::from_slice(&resp_bytes).unwrap_or(Value::Null);
        if status == 401 && parsed.get("code").and_then(Value::as_str) == Some("unpaired") {
            if let Some(ref p) = paired_rec {
                let pid = p.pair_id.clone();
                let _ = self.persist_peer_store(move |s| s.remove(&pid)).await;
                self.emit_peers_changed();
            }
            let msg = parsed
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| crate::i18n_err::key("error.lanPeerUnpaired"));
            return Err(msg);
        }
        if status >= 400 {
            let msg = parsed
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| crate::i18n_err::fmt1("error.lanPeerRejectedHttp", status));
            return Err(msg);
        }

        let resp_status = parsed
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("");
        let ecdh_pub_b = parsed
            .get("ecdhPubB")
            .and_then(Value::as_str)
            .ok_or_else(|| crate::i18n_err::key("error.lanHandshakeResponseInvalid"))?;
        let nonce_b = parsed
            .get("nonceB")
            .and_then(Value::as_str)
            .ok_or_else(|| crate::i18n_err::key("error.lanHandshakeResponseInvalid"))?;
        let peer_ident: WirePeerIdentity = parsed
            .get("peer")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .ok_or_else(|| crate::i18n_err::key("error.lanHandshakeResponseInvalid"))?;

        let shared = kp_a.agree(ecdh_pub_b)?;
        let derived = derive_handshake_keys(&shared, &nonce_a, nonce_b)?;

        // Immediate accepted path (paired fast-path or QR/code fast-path).
        if resp_status == "accepted" {
            let session_id = parsed
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| crate::i18n_err::key("error.lanHandshakeResponseInvalid"))?
                .to_string();
            let resp_pair_id = parsed
                .get("pairId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            if let Some(ref p) = paired_rec {
                let proof_b = parsed
                    .get("proofB")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let expected_b = compute_pair_proof_b(
                    &p.pair_key,
                    &req_id,
                    ts,
                    &nonce_a,
                    nonce_b,
                    &pub_a,
                    ecdh_pub_b,
                );
                if !constant_time_str_eq(&expected_b, proof_b) {
                    return Err(crate::i18n_err::key("error.lanPeerVerifyFailed"));
                }
                let pid = p.pair_id.clone();
                let ip_str = ipv4.to_string();
                let pname = peer_ident.name.clone();
                let pkind = peer_ident.kind.clone();
                let pedition = peer_ident.edition.clone();
                let _ = self
                    .persist_peer_store(move |s| {
                        s.touch_peer_meta(
                            &pid,
                            &ip_str,
                            port,
                            Some(&pname),
                            Some(&pkind),
                            Some(&pedition),
                            Some(2),
                        )
                    })
                    .await;
            } else {
                let accept_proof = parsed
                    .get("acceptProof")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let expected = compute_accept_proof(
                    &derived.session_key,
                    &req_id,
                    &session_id,
                    resp_pair_id.as_deref(),
                );
                if !constant_time_str_eq(&expected, accept_proof) {
                    return Err(crate::i18n_err::key("error.lanPeerVerifyFailed"));
                }
                let remembered = parsed
                    .get("remembered")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if remembered && want_remember {
                    if let Some(ref pid) = resp_pair_id {
                        let now = now_secs();
                        let rec = PairedPeer {
                            pair_id: pid.clone(),
                            pair_key: derived.pair_key.clone(),
                            peer_device_id: peer_ident.device_id.clone(),
                            name: clean_device_name(&peer_ident.name, "HGhubX"),
                            last_ip: ipv4.to_string(),
                            last_port: port,
                            paired_at: now,
                            last_synced_at: now,
                            protocol_version: 2,
                            peer_kind: peer_ident.kind.clone(),
                            peer_edition: peer_ident.edition.clone(),
                        };
                        let _ = self.persist_peer_store(move |s| s.upsert(rec)).await;
                        self.emit_peers_changed();
                    }
                }
            }

            let cipher = Arc::new(SessionCipher::new_initiator(&derived.session_key)?);
            let peer_info = LanDiscoveredPeer {
                device_id: peer_ident.device_id,
                name: clean_device_name(&peer_ident.name, "HGhubX"),
                kind: peer_ident.kind,
                edition: peer_ident.edition,
                app_version: peer_ident.app_version,
                ip: ipv4.to_string(),
                port,
                protocol_version: 2,
                paired: resp_pair_id.is_some(),
                pair_id: resp_pair_id.clone(),
                last_seen_at: now_secs(),
                online: true,
                caps: if peer_ident.caps.is_empty() {
                    vec!["sources".into(), "library".into(), "prefs".into(), "handoff".into()]
                } else {
                    peer_ident.caps
                },
            };

            self.insert_session(ActiveLanSession {
                session_id: session_id.clone(),
                peer: peer_info.clone(),
                peer_ip: ipv4,
                peer_port: port,
                pair_id: resp_pair_id.clone(),
                cipher,
                created_at: Instant::now(),
            });

            let sas_out = if paired_rec.is_some() {
                None
            } else {
                Some(derived.sas.clone())
            };
            self.emit_json(
                "hg:lan-session-connected",
                &LanSessionConnectedEvent {
                    session_id: session_id.clone(),
                    peer: peer_info.clone(),
                    pair_id: resp_pair_id.clone(),
                    sas: sas_out.clone(),
                },
            );

            return Ok(LanConnectResult {
                status: "connected".into(),
                session_id: Some(session_id),
                peer: Some(peer_info),
                pair_id: resp_pair_id,
                sas: sas_out,
            });
        }

        if resp_status != "pending" {
            return Err(crate::i18n_err::key("error.lanHandshakeResponseInvalid"));
        }

        // 1-tap pending path: emit SAS to initiator UI and long-poll `/v2/connect/poll`.
        self.emit_json(
            "hg:lan-outgoing-sas",
            &LanOutgoingSas {
                req_id: req_id.clone(),
                peer_name: clean_device_name(&peer_ident.name, "HGhubX"),
                sas: derived.sas.clone(),
            },
        );

        let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
        {
            let mut g = self.outgoing_cancels.lock().unwrap_or_else(|e| e.into_inner());
            g.insert(req_id.clone(), cancel_tx);
        }

        let expires_in = parsed
            .get("expiresInSec")
            .and_then(Value::as_u64)
            .unwrap_or(PENDING_REQUEST_TTL.as_secs())
            .min(60);
        let deadline = Instant::now() + Duration::from_secs(expires_in + 2);
        let poll_body = serde_json::to_vec(&V2ConnectPollBody {
            req_id: req_id.clone(),
            from_device_id: ident.device_id.clone(),
            nonce_a: nonce_a.clone(),
        })
        .map_err(|_| crate::i18n_err::key("error.lanEncodeFailed"))?;

        let result = loop {
            if Instant::now() >= deadline {
                break Ok(LanConnectResult {
                    status: "timeout".into(),
                    session_id: None,
                    peer: None,
                    pair_id: None,
                    sas: Some(derived.sas.clone()),
                });
            }

            let poll_fut = post_lan_http_bytes(
                ipv4,
                port,
                "/v2/connect/poll",
                "application/json; charset=utf-8",
                &[],
                &poll_body,
                12,
            );

            let poll_res = tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = post_lan_http_bytes(
                        ipv4,
                        port,
                        "/v2/connect/cancel",
                        "application/json; charset=utf-8",
                        &[],
                        &poll_body,
                        4,
                    ).await;
                    break Ok(LanConnectResult {
                        status: "cancelled".into(),
                        session_id: None,
                        peer: None,
                        pair_id: None,
                        sas: Some(derived.sas.clone()),
                    });
                }
                res = poll_fut => res,
            };

            let (st, bytes) = match poll_res {
                Ok(pair) => pair,
                Err(e) => break Err(e),
            };
            if st >= 400 {
                break Ok(LanConnectResult {
                    status: "timeout".into(),
                    session_id: None,
                    peer: None,
                    pair_id: None,
                    sas: Some(derived.sas.clone()),
                });
            }
            let pv: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            match pv.get("status").and_then(Value::as_str).unwrap_or("timeout") {
                "pending" => continue,
                "rejected" => {
                    break Ok(LanConnectResult {
                        status: "rejected".into(),
                        session_id: None,
                        peer: None,
                        pair_id: None,
                        sas: Some(derived.sas.clone()),
                    });
                }
                "cancelled" => {
                    break Ok(LanConnectResult {
                        status: "cancelled".into(),
                        session_id: None,
                        peer: None,
                        pair_id: None,
                        sas: Some(derived.sas.clone()),
                    });
                }
                "accepted" => {
                    let session_id = match pv
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        Some(s) => s.to_string(),
                        None => break Err(crate::i18n_err::key("error.lanHandshakeResponseInvalid")),
                    };
                    let resp_pair_id = pv
                        .get("pairId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    let accept_proof = pv.get("acceptProof").and_then(Value::as_str).unwrap_or("");
                    let expected = compute_accept_proof(
                        &derived.session_key,
                        &req_id,
                        &session_id,
                        resp_pair_id.as_deref(),
                    );
                    if !constant_time_str_eq(&expected, accept_proof) {
                        break Err(crate::i18n_err::key("error.lanPeerVerifyFailed"));
                    }

                    let remembered = pv
                        .get("remembered")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if remembered && want_remember {
                        if let Some(ref pid) = resp_pair_id {
                            let now = now_secs();
                            let rec = PairedPeer {
                                pair_id: pid.clone(),
                                pair_key: derived.pair_key.clone(),
                                peer_device_id: peer_ident.device_id.clone(),
                                name: clean_device_name(&peer_ident.name, "HGhubX"),
                                last_ip: ipv4.to_string(),
                                last_port: port,
                                paired_at: now,
                                last_synced_at: now,
                                protocol_version: 2,
                                peer_kind: peer_ident.kind.clone(),
                                peer_edition: peer_ident.edition.clone(),
                            };
                            let _ = self.persist_peer_store(move |s| s.upsert(rec)).await;
                            self.emit_peers_changed();
                        }
                    }

                    let cipher = match SessionCipher::new_initiator(&derived.session_key) {
                        Ok(c) => Arc::new(c),
                        Err(e) => break Err(e),
                    };
                    let peer_info = LanDiscoveredPeer {
                        device_id: peer_ident.device_id.clone(),
                        name: clean_device_name(&peer_ident.name, "HGhubX"),
                        kind: peer_ident.kind.clone(),
                        edition: peer_ident.edition.clone(),
                        app_version: peer_ident.app_version.clone(),
                        ip: ipv4.to_string(),
                        port,
                        protocol_version: 2,
                        paired: resp_pair_id.is_some(),
                        pair_id: resp_pair_id.clone(),
                        last_seen_at: now_secs(),
                        online: true,
                        caps: if peer_ident.caps.is_empty() {
                            vec!["sources".into(), "library".into(), "prefs".into(), "handoff".into()]
                        } else {
                            peer_ident.caps.clone()
                        },
                    };
                    self.insert_session(ActiveLanSession {
                        session_id: session_id.clone(),
                        peer: peer_info.clone(),
                        peer_ip: ipv4,
                        peer_port: port,
                        pair_id: resp_pair_id.clone(),
                        cipher,
                        created_at: Instant::now(),
                    });
                    self.emit_json(
                        "hg:lan-session-connected",
                        &LanSessionConnectedEvent {
                            session_id: session_id.clone(),
                            peer: peer_info.clone(),
                            pair_id: resp_pair_id.clone(),
                            sas: Some(derived.sas.clone()),
                        },
                    );
                    break Ok(LanConnectResult {
                        status: "connected".into(),
                        session_id: Some(session_id),
                        peer: Some(peer_info),
                        pair_id: resp_pair_id,
                        sas: Some(derived.sas.clone()),
                    });
                }
                _ => {
                    break Ok(LanConnectResult {
                        status: "timeout".into(),
                        session_id: None,
                        peer: None,
                        pair_id: None,
                        sas: Some(derived.sas.clone()),
                    });
                }
            }
        };

        {
            let mut g = self.outgoing_cancels.lock().unwrap_or_else(|e| e.into_inner());
            g.remove(&req_id);
        }
        result
    }

    pub(crate) fn connect_cancel_internal(&self, req_id: &str) -> Result<(), String> {
        let tx = self
            .outgoing_cancels
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(req_id);
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
        Ok(())
    }

    pub(crate) async fn respond_request_internal(
        &self,
        req_id: &str,
        accept: bool,
        remember: bool,
    ) -> Result<(), String> {
        let (
            pending_req_id,
            session_key,
            pair_key,
            from_device_id,
            from_name,
            from_kind,
            from_edition,
            from_app_version,
            from_ip,
            from_port,
            should_remember,
            sas_copy,
            outcome_tx,
        ) = {
            let mut guard = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
            let Some(pending) = guard.as_ref() else {
                return Err(crate::i18n_err::key("error.lanPendingRequestExpired"));
            };
            if !constant_time_str_eq(&pending.req_id, req_id) {
                return Err(crate::i18n_err::key("error.lanPendingRequestExpired"));
            }
            if pending.expires_at <= Instant::now() {
                let _ = pending.outcome_tx.send(PendingIncomingOutcome::Cancelled);
                *guard = None;
                return Err(crate::i18n_err::key("error.lanPendingRequestExpired"));
            }
            if !matches!(*pending.outcome_rx.borrow(), PendingIncomingOutcome::Pending) {
                return Err(crate::i18n_err::key("error.lanPendingRequestExpired"));
            }
            if !accept {
                let _ = pending.outcome_tx.send(PendingIncomingOutcome::Rejected);
                return Ok(());
            }
            (
                pending.req_id.clone(),
                pending.session_key.clone(),
                pending.pair_key.clone(),
                pending.from_device_id.clone(),
                pending.from_name.clone(),
                pending.from_kind.clone(),
                pending.from_edition.clone(),
                pending.from_app_version.clone(),
                pending.from_ip,
                pending.from_port,
                pending.want_remember && remember,
                pending.sas.clone(),
                pending.outcome_tx.clone(),
            )
        };

        let session_id = random_b64url(16)?;
        let cipher = Arc::new(SessionCipher::new_responder(&session_key)?);
        let now = now_secs();
        let pair_id = if should_remember {
            let pid = random_b64url(12)?;
            let rec = PairedPeer {
                pair_id: pid.clone(),
                pair_key,
                peer_device_id: from_device_id.clone(),
                name: from_name.clone(),
                last_ip: from_ip.to_string(),
                last_port: from_port,
                paired_at: now,
                last_synced_at: now,
                protocol_version: 2,
                peer_kind: from_kind.clone(),
                peer_edition: from_edition.clone(),
            };
            self.persist_peer_store(move |s| s.upsert(rec)).await?;
            Some(pid)
        } else {
            None
        };

        let accept_proof = compute_accept_proof(
            &session_key,
            &pending_req_id,
            &session_id,
            pair_id.as_deref(),
        );
        let peer_info = LanDiscoveredPeer {
            device_id: from_device_id,
            name: from_name,
            kind: from_kind,
            edition: from_edition,
            app_version: from_app_version,
            ip: from_ip.to_string(),
            port: from_port,
            protocol_version: 2,
            paired: pair_id.is_some(),
            pair_id: pair_id.clone(),
            last_seen_at: now,
            online: true,
            caps: vec![
                "sources".into(),
                "library".into(),
                "prefs".into(),
                "handoff".into(),
                "cookies".into(),
            ],
        };

        self.insert_session(ActiveLanSession {
            session_id: session_id.clone(),
            peer: peer_info.clone(),
            peer_ip: from_ip,
            peer_port: from_port,
            pair_id: pair_id.clone(),
            cipher,
            created_at: Instant::now(),
        });

        let committed = {
            let guard = self.pending_incoming.lock().unwrap_or_else(|e| e.into_inner());
            let still_valid = guard.as_ref().is_some_and(|pending| {
                constant_time_str_eq(&pending.req_id, &pending_req_id)
                    && pending.expires_at > Instant::now()
                    && matches!(*pending.outcome_rx.borrow(), PendingIncomingOutcome::Pending)
            });
            if still_valid {
                let _ = outcome_tx.send(PendingIncomingOutcome::Accepted {
                    session_id: session_id.clone(),
                    pair_id: pair_id.clone(),
                    remembered: should_remember,
                    accept_proof,
                });
                true
            } else {
                false
            }
        };
        if !committed {
            let _ = self.remove_session(&session_id);
            return Err(crate::i18n_err::key("error.lanPendingRequestExpired"));
        }

        self.emit_json(
            "hg:lan-session-connected",
            &LanSessionConnectedEvent {
                session_id,
                peer: peer_info,
                pair_id,
                sas: Some(sas_copy),
            },
        );
        if should_remember {
            self.emit_peers_changed();
        }
        Ok(())
    }

    pub(crate) async fn disconnect_internal(&self, session_id: &str) -> Result<(), String> {
        if let Some(session) = self.remove_session(session_id) {
            let _: Result<Value, String> = post_encrypted_rpc(
                &session,
                "/v2/bye",
                &V2ByeRequest {
                    reason: Some("local_closed".into()),
                },
                4,
            )
            .await;
            self.emit_json(
                "hg:lan-session-closed",
                &LanSessionClosedEvent {
                    session_id: session.session_id,
                    reason: Some("local_closed".into()),
                },
            );
        }
        Ok(())
    }

    pub(crate) async fn fetch_peer_catalog_internal(
        &self,
        session_id: &str,
    ) -> Result<LanPeerCatalog, String> {
        let session = self
            .get_session(session_id)
            .ok_or_else(|| crate::i18n_err::key("error.lanNotConnected"))?;
        let remote: V2CatalogResponse =
            post_encrypted_rpc(&session, "/v2/catalog", &json!({}), 15).await?;
        let local = self.source_store.catalog_records();
        Ok(build_peer_catalog(
            remote.device_id,
            remote.name,
            remote.kind,
            remote.edition,
            &local,
            &remote.sources,
        ))
    }

    pub(crate) async fn push_sources_internal(
        &self,
        session_id: &str,
        source_ids: Vec<String>,
        overwrite_conflicts: bool,
        activate_first_if_none: bool,
        include_cookies: bool,
    ) -> Result<LanSourceTransferReport, String> {
        let session = self
            .get_session(session_id)
            .ok_or_else(|| crate::i18n_err::key("error.lanNotConnected"))?;

        let mut imported = Vec::new();
        let mut skipped = Vec::new();
        let mut failed = Vec::new();
        let mut seen = HashSet::new();

        for id in source_ids {
            let sid = id.trim().to_string();
            if sid.is_empty() || !seen.insert(sid.clone()) {
                continue;
            }
            let Some(raw) = self.source_store.get_package_raw(&sid) else {
                failed.push(LanSourceTransferFailure {
                    id: sid,
                    error: crate::i18n_err::key("error.lanLocalSourceNotFound"),
                });
                continue;
            };
            let cookies = if include_cookies {
                let export_sid = sid.clone();
                tokio::task::spawn_blocking(move || {
                    crate::source::clearance::export_source_cookies_for_lan(&export_sid)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .flatten()
            } else {
                None
            };
            let req = V2SourcePushRequest {
                raw,
                overwrite_conflicts,
                activate_if_none: activate_first_if_none && imported.is_empty(),
                cookies,
            };
            match post_encrypted_rpc::<_, V2SourcePushResponse>(&session, "/v2/source/push", &req, 25)
                .await
            {
                Ok(resp) => match resp.status.as_str() {
                    "imported" => {
                        if let Some(summary) = resp.summary {
                            imported.push(summary);
                        }
                    }
                    "skipped" => skipped.push(resp.id.unwrap_or(sid)),
                    _ => failed.push(LanSourceTransferFailure {
                        id: sid,
                        error: resp
                            .error
                            .unwrap_or_else(|| crate::i18n_err::key("error.lanPeerImportFailed")),
                    }),
                },
                Err(err) => failed.push(LanSourceTransferFailure { id: sid, error: err }),
            }
        }

        Ok(LanSourceTransferReport {
            ok: failed.is_empty(),
            imported,
            skipped,
            failed,
        })
    }

    pub(crate) async fn push_source_cookies_internal(
        &self,
        session_id: &str,
        source_id: &str,
    ) -> Result<LanCookiePushReport, String> {
        let sid = source_id.trim().to_string();
        if sid.is_empty() || !crate::source::manifest::is_safe_id(&sid) {
            return Err(crate::i18n_err::key("error.sourceNotFound"));
        }
        let session = self
            .get_session(session_id)
            .ok_or_else(|| crate::i18n_err::key("error.lanNotConnected"))?;

        let store = Arc::clone(&self.source_store);
        let export_sid = sid.clone();
        let bundle = tokio::task::spawn_blocking(move || {
            if store.get_package(&export_sid).is_none() {
                return Err(crate::i18n_err::key("error.lanLocalSourceNotFound"));
            }
            crate::source::clearance::export_source_cookies_for_lan(&export_sid)
        })
        .await
        .map_err(|e| crate::i18n_err::fmt1("error.sourceStoreIoFailed", e))??;

        let Some(bundle) = bundle.filter(|b| !b.origins.is_empty()) else {
            return Err(crate::i18n_err::key("error.lanNoCookiesToPush"));
        };

        let req = V2SourceCookiesPushRequest {
            source_id: sid,
            cookies: bundle,
        };
        let resp: V2SourceCookiesPushResponse =
            post_encrypted_rpc(&session, "/v2/source/cookies/push", &req, 20).await?;
        if !resp.ok {
            return Err(crate::i18n_err::key("error.lanCookiePushFailed"));
        }
        Ok(LanCookiePushReport {
            source_id: resp.source_id,
            cookie_count: resp.cookie_count,
            origin_count: resp.origin_count,
        })
    }

    pub(crate) async fn pull_sources_internal(
        &self,
        session_id: &str,
        source_ids: Vec<String>,
        overwrite_conflicts: bool,
    ) -> Result<LanSourceTransferReport, String> {
        let session = self
            .get_session(session_id)
            .ok_or_else(|| crate::i18n_err::key("error.lanNotConnected"))?;

        let mut imported = Vec::new();
        let mut skipped = Vec::new();
        let mut failed = Vec::new();
        let mut seen = HashSet::new();

        for id in source_ids {
            let sid = id.trim().to_string();
            if sid.is_empty() || !seen.insert(sid.clone()) {
                continue;
            }
            let req = V2SourcePkgRequest {
                source_id: sid.clone(),
            };
            let resp = match post_encrypted_rpc::<_, V2SourcePkgResponse>(
                &session,
                "/v2/source/pkg",
                &req,
                20,
            )
            .await
            {
                Ok(r) => r,
                Err(err) => {
                    failed.push(LanSourceTransferFailure { id: sid, error: err });
                    continue;
                }
            };
            if !resp.ok {
                failed.push(LanSourceTransferFailure {
                    id: sid,
                    error: resp
                        .error
                        .unwrap_or_else(|| crate::i18n_err::key("error.lanPeerExportFailed")),
                });
                continue;
            }
            let Some(raw) = resp.raw else {
                failed.push(LanSourceTransferFailure {
                    id: sid,
                    error: crate::i18n_err::key("error.lanPeerEmptySource"),
                });
                continue;
            };
            match import_source_package_local(
                Arc::clone(&self.source_store),
                &raw,
                overwrite_conflicts,
                imported.is_empty(),
                self.apply_global_side_effects,
            )
            .await
            {
                Ok(LocalImportOutcome::Imported(summary)) => imported.push(*summary),
                Ok(LocalImportOutcome::Skipped(skip_id)) => skipped.push(skip_id),
                Err(err) => failed.push(LanSourceTransferFailure { id: sid, error: err }),
            }
        }

        Ok(LanSourceTransferReport {
            ok: failed.is_empty(),
            imported,
            skipped,
            failed,
        })
    }

    pub(crate) async fn sync_state_internal(
        &self,
        session_id: &str,
        payload: LanSyncPayload,
    ) -> Result<LanSyncStateResult, String> {
        let session = self
            .get_session(session_id)
            .ok_or_else(|| crate::i18n_err::key("error.lanNotConnected"))?;
        let clean_out = sanitize_lan_sync_payload(payload, &self.source_store);
        let resp: V2LibrarySyncResponse =
            post_encrypted_rpc(&session, "/v2/library/sync", &clean_out, 25).await?;
        let clean_remote = sanitize_lan_sync_payload(resp.remote_payload, &self.source_store);

        if let Some(ref pid) = session.pair_id {
            let _ = self
                .peer_store
                .touch_sync(pid, &session.peer_ip.to_string(), session.peer_port);
        }

        Ok(LanSyncStateResult {
            ok: resp.ok,
            remote_payload: clean_remote,
        })
    }

    pub(crate) async fn send_handoff_internal(
        self: &Arc<Self>,
        session_id: Option<String>,
        pair_id: Option<String>,
        ip: Option<String>,
        port: Option<u16>,
        payload: LanHandoffPayload,
    ) -> Result<LanHandoffResult, String> {
        let clean_payload = validate_handoff_payload(&payload)?;

        // Path A: Existing active encrypted session.
        if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let session = self
                .get_session(sid)
                .ok_or_else(|| crate::i18n_err::key("error.lanSessionExpired"))?;
            return post_encrypted_rpc(&session, "/v2/handoff", &clean_payload, 15).await;
        }

        // Path B: Direct paired-peer encrypted fast-path (supports background listener on target!).
        let pid = pair_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| crate::i18n_err::key("error.lanMissingSessionOrPeer"))?
            .to_string();
        let peer = self
            .peer_store
            .get_by_pair_id(&pid)
            .ok_or_else(|| crate::i18n_err::key("error.lanPairedPeerNotFound"))?;

        let live_seen = {
            let g = self.seen_peers.lock().unwrap_or_else(|e| e.into_inner());
            g.get(&peer.peer_device_id)
                .filter(|s| {
                    s.last_seen_instant.elapsed() <= Duration::from_secs(PEER_ONLINE_TTL_SECS)
                        && !s.ip.is_empty()
                        && s.port >= 1024
                })
                .map(|s| (s.ip.clone(), s.port))
        };
        let (target_ip, target_port) = if let Some((sip, sp)) = live_seen {
            (sip, sp)
        } else {
            let explicit_ip = ip
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let explicit_port = port.filter(|p| *p >= 1024);
            match (explicit_ip, explicit_port) {
                (Some(eip), Some(ep)) => (eip, ep),
                (Some(eip), None) => (eip, peer.last_port),
                (None, Some(ep)) => (peer.last_ip.clone(), ep),
                (None, None) => (peer.last_ip.clone(), peer.last_port),
            }
        };
        if target_port < 1024 {
            return Err(crate::i18n_err::key("error.lanPeerPortRediscover"));
        }

        let conn = self
            .connect_internal(target_ip, target_port, None, Some(pid), None, None, false)
            .await?;
        let Some(ephemeral_sid) = conn.session_id else {
            return Err(crate::i18n_err::key("error.lanHandoffSessionFailed"));
        };
        let Some(session) = self.get_session(&ephemeral_sid) else {
            return Err(crate::i18n_err::key("error.lanSessionExpired"));
        };
        let res = post_encrypted_rpc(&session, "/v2/handoff", &clean_payload, 15).await;
        let _ = self.disconnect_internal(&ephemeral_sid).await;
        res
    }
}

fn arm_udp_timer(
    rt: &LanRuntime,
    backoff_idx: usize,
    burst_pending: bool,
) -> Option<Pin<Box<tokio::time::Sleep>>> {
    if rt.is_discoverable() {
        let delay = if burst_pending {
            Duration::from_millis(250)
        } else {
            let idx = backoff_idx.min(ACTIVE_PROBE_BACKOFF_SECS.len() - 1);
            Duration::from_secs(ACTIVE_PROBE_BACKOFF_SECS[idx])
        };
        Some(Box::pin(tokio::time::sleep(delay)))
    } else if rt.has_seen_peers() {
        Some(Box::pin(tokio::time::sleep(Duration::from_secs(
            PASSIVE_MAINTENANCE_SECS,
        ))))
    } else {
        None
    }
}

async fn await_optional_sleep(slot: &mut Option<Pin<Box<tokio::time::Sleep>>>) {
    if let Some(sleep) = slot.as_mut() {
        sleep.as_mut().await;
    } else {
        std::future::pending::<()>().await;
    }
}

fn default_device_kind() -> &'static str {
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    {
        "phone"
    }
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    {
        "desktop"
    }
}

/* ───────────────────── All 17 New v2 Tauri Commands (Contract Locked) ───────────────────── */

#[tauri::command]
pub fn lan_set_platform_interfaces(interfaces: Vec<PlatformLanInterfaceInput>) -> Result<(), String> {
    set_platform_lan_interfaces(interfaces);
    Ok(())
}

#[tauri::command]
pub async fn lan_session_start(
    app: AppHandle,
    device_name: Option<String>,
    device_kind: String,
    edition: String,
    app_version: String,
    discoverable: bool,
    allow_background: Option<bool>,
) -> Result<LanSessionInfo, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.session_start_internal(
        device_name,
        device_kind,
        edition,
        app_version,
        discoverable,
        allow_background,
        false,
    )
    .await
}

#[tauri::command]
pub async fn lan_session_stop(
    app: AppHandle,
    keep_background: Option<bool>,
) -> Result<(), String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.session_stop_internal(keep_background).await
}

#[tauri::command]
pub async fn lan_session_update_config(
    device_name: Option<String>,
    allow_background: Option<bool>,
) -> Result<LanDeviceConfig, String> {
    let rt = global_runtime();
    let edition = rt
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .edition
        .clone();
    let cfg = rt
        .persist_peer_store(move |s| s.update_config(device_name, allow_background, &edition))
        .await?;
    if allow_background == Some(false) && !rt.is_discoverable() {
        rt.stop_udp(true).await;
        rt.stop_tcp_and_sessions();
    }
    Ok(cfg)
}

#[tauri::command]
pub fn lan_get_config() -> Result<LanDeviceConfig, String> {
    let rt = global_runtime();
    let edition = rt
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .edition
        .clone();
    Ok(rt.peer_store.config(&edition))
}

#[tauri::command]
pub async fn lan_discover_refresh(app: AppHandle) -> Result<Vec<LanDiscoveredPeer>, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.discover_refresh_internal().await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lan_connect(
    app: AppHandle,
    ip: String,
    port: u16,
    device_id: Option<String>,
    pair_id: Option<String>,
    code: Option<String>,
    token: Option<String>,
    want_remember: bool,
) -> Result<LanConnectResult, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.connect_internal(ip, port, device_id, pair_id, code, token, want_remember)
        .await
}

#[tauri::command]
pub fn lan_connect_cancel(req_id: String) -> Result<(), String> {
    global_runtime().connect_cancel_internal(&req_id)
}

#[tauri::command]
pub async fn lan_respond_request(
    app: AppHandle,
    req_id: String,
    accept: bool,
    remember: bool,
) -> Result<(), String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.respond_request_internal(&req_id, accept, remember).await
}

#[tauri::command]
pub async fn lan_disconnect(session_id: String) -> Result<(), String> {
    global_runtime().disconnect_internal(&session_id).await
}

#[tauri::command]
pub async fn lan_fetch_peer_catalog(session_id: String) -> Result<LanPeerCatalog, String> {
    global_runtime()
        .fetch_peer_catalog_internal(&session_id)
        .await
}

#[tauri::command]
pub async fn lan_push_sources(
    app: AppHandle,
    session_id: String,
    source_ids: Vec<String>,
    overwrite_conflicts: Option<bool>,
    activate_first_if_none: Option<bool>,
    include_cookies: Option<bool>,
) -> Result<LanSourceTransferReport, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.push_sources_internal(
        &session_id,
        source_ids,
        overwrite_conflicts.unwrap_or(false),
        activate_first_if_none.unwrap_or(true),
        include_cookies.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn lan_push_source_cookies(
    app: AppHandle,
    session_id: String,
    source_id: String,
) -> Result<LanCookiePushReport, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.push_source_cookies_internal(&session_id, &source_id).await
}

#[tauri::command]
pub async fn lan_pull_sources(
    app: AppHandle,
    session_id: String,
    source_ids: Vec<String>,
    overwrite_conflicts: Option<bool>,
) -> Result<LanSourceTransferReport, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.pull_sources_internal(&session_id, source_ids, overwrite_conflicts.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn lan_sync_state(
    app: AppHandle,
    session_id: String,
    payload: LanSyncPayload,
) -> Result<LanSyncStateResult, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.sync_state_internal(&session_id, payload).await
}

#[tauri::command]
pub async fn lan_update_local_snapshot(snapshot: LanSyncPayload) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        global_runtime().set_local_sync_snapshot(snapshot);
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e.to_string()))?;
    Ok(())
}

#[tauri::command]
pub async fn lan_send_handoff(
    app: AppHandle,
    session_id: Option<String>,
    pair_id: Option<String>,
    ip: Option<String>,
    port: Option<u16>,
    payload: LanHandoffPayload,
) -> Result<LanHandoffResult, String> {
    let rt = global_runtime();
    rt.set_sink(LanEventSink::Tauri(app));
    rt.send_handoff_internal(session_id, pair_id, ip, port, payload)
        .await
}

#[tauri::command]
pub fn lan_list_peers() -> Result<Vec<LanPairedPeerSummary>, String> {
    Ok(global_runtime().peer_store.list_lan_summaries())
}

#[tauri::command]
pub async fn lan_unpair_peer(pair_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ = global_runtime().peer_store.remove(&pair_id)?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| crate::i18n_err::fmt1("error.lanPeerSaveFailed", e.to_string()))??;
    global_runtime().emit_peers_changed();
    Ok(())
}

/* ───────────────────── Loopback End-to-End Integration Tests ───────────────────── */

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::manifest::{
        CatalogCapabilities, DetailCapabilities, PlaybackCapabilities, SourceCapabilities,
        SourceManifest, SourceNetwork, SourcePackage, SourceRuntime,
    };
    use crate::source::verify::verify_package;
    use sync::{
        LanContentPrefsPayload, LanPlaybackPrefsPayload, LanSourceLibraryBucket,
        LanSourceOrgEntry, TvSyncHistoryItem,
    };

    fn test_source_pkg(id: &str, name: &str, version: &str, extra_js: &str) -> SourcePackage {
        SourcePackage {
            schema_version: 1,
            manifest: SourceManifest {
                schema_version: 1,
                id: id.into(),
                name: name.into(),
                version: version.into(),
                api_version: "1".into(),
                description: "LAN E2E test source".into(),
                author: "test".into(),
                runtime: SourceRuntime {
                    kind: "quickjs".into(),
                    entry: "inline".into(),
                },
                network: SourceNetwork {
                    origins: vec!["https://allowed.example.com".into()],
                    media_origins: vec![],
                    publish_origins: vec![],
                    mode: None,
                },
                capabilities: SourceCapabilities {
                    home: true,
                    search: true,
                    catalog: CatalogCapabilities::default(),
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
                catalog: None,
                links: None,
                account: None,
            },
            code: format!("module.exports = {{ init() {{ return {{ ok: true }}; }} }}; {extra_js}"),
            update_urls: vec![],
            signature: None,
            code_sha256: Default::default(),
        }
    }

    fn install_pkg(store: &SourceStore, pkg: SourcePackage, activate: bool) {
        let sig = verify_package(&pkg, true).unwrap();
        store.install(pkg, sig, activate).unwrap();
    }

    #[tokio::test]
    async fn loopback_e2e_v2_connect_catalog_sources_sync_handoff_and_background_mode() {
        let src_a = Arc::new(SourceStore::new());
        let src_b = Arc::new(SourceStore::new());
        let peer_a = Arc::new(PeerStore::new());
        let peer_b = Arc::new(PeerStore::new());

        // Install distinct sources on A and B to test catalog diff + push + pull + KV isolation.
        install_pkg(&src_a, test_source_pkg("com.test.only-a", "源A", "1.0.0", ""), true);
        install_pkg(&src_a, test_source_pkg("com.test.shared", "共享源", "2.0.0", "// v2"), false);
        src_a.kv_set("com.test.only-a", "secret_kv", Some("DO_NOT_TRANSFER".into())).unwrap();

        install_pkg(&src_b, test_source_pkg("com.test.only-b", "源B", "1.0.0", ""), true);
        install_pkg(&src_b, test_source_pkg("com.test.shared", "共享源", "1.0.0", "// v1"), false);

        let rt_a = Arc::new(LanRuntime::new(Arc::clone(&src_a), Arc::clone(&peer_a), false));
        let rt_b = Arc::new(LanRuntime::new(Arc::clone(&src_b), Arc::clone(&peer_b), false));

        let events_a = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let events_b = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        rt_a.set_sink(LanEventSink::Test(Arc::clone(&events_a)));
        rt_b.set_sink(LanEventSink::Test(Arc::clone(&events_b)));

        let info_a = rt_a
            .session_start_internal(
                Some("手机A".into()),
                "phone".into(),
                "standard".into(),
                "3.4.2".into(),
                true,
                Some(false),
                true,
            )
            .await
            .unwrap();
        let info_b = rt_b
            .session_start_internal(
                Some("电视B".into()),
                "tv".into(),
                "tv".into(),
                "3.4.2".into(),
                true,
                Some(true),
                true,
            )
            .await
            .unwrap();
        assert!(info_a.port >= 1024);
        assert!(info_b.port >= 1024);
        assert!(info_b.qr_url.as_deref().unwrap().contains("&v=2"));
        assert_eq!(info_b.pair_code.as_deref().unwrap().len(), 4);

        // 1. 1-tap unpaired connect with 4-digit SAS verification + local HKDF pair_key derivation.
        let rt_a_conn = Arc::clone(&rt_a);
        let connect_task = tokio::spawn(async move {
            rt_a_conn
                .connect_internal(
                    "127.0.0.1".into(),
                    info_b.port,
                    None,
                    None,
                    None,
                    None,
                    true,
                )
                .await
        });

        // Wait until B receives `hg:lan-incoming-request`.
        let (req_id, sas_b) = {
            let mut found = None;
            for _ in 0..50 {
                {
                    let evs = events_b.lock().unwrap();
                    if let Some((_, val)) = evs.iter().find(|(n, _)| n == "hg:lan-incoming-request") {
                        found = Some((
                            val["reqId"].as_str().unwrap().to_string(),
                            val["sas"].as_str().unwrap().to_string(),
                        ));
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            found.expect("B must receive hg:lan-incoming-request")
        };

        // Verify A emitted matching SAS on `hg:lan-outgoing-sas`.
        let sas_a = {
            let mut found = None;
            for _ in 0..50 {
                {
                    let evs = events_a.lock().unwrap();
                    if let Some((_, val)) = evs.iter().find(|(n, _)| n == "hg:lan-outgoing-sas") {
                        found = Some(val["sas"].as_str().unwrap().to_string());
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            found.expect("A must emit hg:lan-outgoing-sas")
        };
        assert_eq!(sas_a, sas_b, "Initiator and responder SAS must match exactly");

        // B accepts and remembers.
        rt_b.respond_request_internal(&req_id, true, true).await.unwrap();
        let conn_res = connect_task.await.unwrap().unwrap();
        assert_eq!(conn_res.status, "connected");
        let session_id = conn_res.session_id.clone().unwrap();
        let pair_id = conn_res.pair_id.clone().unwrap();

        // Both sides must have derived the IDENTICAL pair_key locally via HKDF without sending it!
        let rec_a = peer_a.get_by_pair_id(&pair_id).expect("A saved pair");
        let rec_b = peer_b.get_by_pair_id(&pair_id).expect("B saved pair");
        assert_eq!(rec_a.pair_key, rec_b.pair_key);
        assert_eq!(rec_a.protocol_version, 2);
        assert_eq!(rec_b.protocol_version, 2);

        // 2. Encrypted catalog diff.
        let catalog = rt_a.fetch_peer_catalog_internal(&session_id).await.unwrap();
        assert_eq!(catalog.peer_name, "电视B");
        let a_only = catalog.local_sources.iter().find(|s| s.id == "com.test.only-a").unwrap();
        assert_eq!(a_only.status_with_peer, "new");
        let a_shared = catalog.local_sources.iter().find(|s| s.id == "com.test.shared").unwrap();
        assert_eq!(a_shared.status_with_peer, "upgrade");
        let b_only = catalog.peer_sources.iter().find(|s| s.id == "com.test.only-b").unwrap();
        assert_eq!(b_only.status_with_peer, "new");

        // 3. Encrypted push source A -> B (verifies QuickJS init + KV isolation + event emitted).
        let push_rep = rt_a
            .push_sources_internal(
                &session_id,
                vec!["com.test.only-a".into(), "com.test.shared".into()],
                false,
                false,
                false,
            )
            .await
            .unwrap();
        assert!(push_rep.ok);
        assert_eq!(push_rep.imported.len(), 2);
        assert!(src_b.get_package("com.test.only-a").is_some());
        assert_eq!(src_b.get_package("com.test.shared").unwrap().manifest.version, "2.0.0");
        assert_eq!(src_b.kv_get("com.test.only-a", "secret_kv"), None, "KV state.json must never transfer");
        assert!(events_b.lock().unwrap().iter().any(|(n, _)| n == "hg:lan-sources-received"));

        // Reject remote URL injection via local-only importer.
        assert!(
            import_source_package_local(Arc::clone(&src_b), "https://evil.example.com/pkg.json", true, false, false)
                .await
                .is_err()
        );

        // 4. Encrypted pull source B -> A.
        let pull_rep = rt_a
            .pull_sources_internal(&session_id, vec!["com.test.only-b".into()], false)
            .await
            .unwrap();
        assert!(pull_rep.ok);
        assert_eq!(pull_rep.imported.len(), 1);
        assert!(src_a.get_package("com.test.only-b").is_some());

        // 5. Encrypted bidirectional library/prefs sync + lineBySource origin validation + favoritesKnown guard.
        let mut b_libs = HashMap::new();
        b_libs.insert(
            "com.test.only-b".to_string(),
            LanSourceLibraryBucket {
                favorites_known: true,
                favs: vec![77],
                post_favs: vec![88],
                history: vec![TvSyncHistoryItem {
                    id: 77,
                    ep: 3,
                    t: 45.0,
                    dur: 120.0,
                    at: 1_700_000_000_000.0,
                }],
            },
        );
        rt_b.set_local_sync_snapshot(LanSyncPayload {
            libraries: Some(b_libs),
            content_prefs: Some(LanContentPrefsPayload {
                blocked_tags: vec!["剧透".into()],
                pinned_tags: vec!["科幻".into()],
            }),
            source_org: None,
            playback_prefs: None,
        });

        let mut a_libs = HashMap::new();
        a_libs.insert(
            "com.test.only-a".to_string(),
            LanSourceLibraryBucket {
                favorites_known: false, // Invariant 1: favs MUST be stripped when unknown!
                favs: vec![999],
                post_favs: vec![888],
                history: vec![],
            },
        );
        let mut a_lines = HashMap::new();
        a_lines.insert("com.test.only-a".into(), "https://allowed.example.com".into());
        a_lines.insert("com.test.only-a".into(), "https://allowed.example.com".into());
        a_lines.insert("com.test.only-b".into(), "https://untrusted.evil.example".into());
        let mut a_org = HashMap::new();
        a_org.insert(
            "com.test.only-a".into(),
            LanSourceOrgEntry {
                alias: Some("我的主源".into()),
                group: Some("常用".into()),
                groups: Vec::new(),
                note: Some("备注".into()),
                pinned: Some(true),
            },
        );

        let sync_res = rt_a
            .sync_state_internal(
                &session_id,
                LanSyncPayload {
                    libraries: Some(a_libs),
                    content_prefs: Some(LanContentPrefsPayload {
                        blocked_tags: vec!["广告".into()],
                        pinned_tags: vec![],
                    }),
                    source_org: Some(a_org),
                    playback_prefs: Some(LanPlaybackPrefsPayload {
                        prefer_hevc: Some(true),
                        auto_line: Some(true),
                        line_by_source: Some(a_lines),
                    }),
                },
            )
            .await
            .unwrap();
        assert!(sync_res.ok);
        assert_eq!(
            sync_res.remote_payload.libraries.as_ref().unwrap()["com.test.only-b"].favs,
            vec![77]
        );

        // Verify B received sanitized payload: unknown favs stripped & untrusted lineBySource stripped!
        let recv_sync = events_b
            .lock()
            .unwrap()
            .iter()
            .find(|(n, _)| n == "hg:lan-sync-received")
            .map(|(_, v)| v.clone())
            .expect("B must receive hg:lan-sync-received");
        assert_eq!(
            recv_sync["payload"]["libraries"]["com.test.only-a"]["favs"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        let recv_lines = recv_sync["payload"]["playbackPrefs"]["lineBySource"]
            .as_object()
            .unwrap();
        assert!(recv_lines.contains_key("com.test.only-a"));
        assert!(!recv_lines.contains_key("com.test.only-b"));
        assert_eq!(
            recv_sync["payload"]["sourceOrg"]["com.test.only-a"]["alias"].as_str(),
            Some("我的主源")
        );

        // 6. Encrypted handoff over active session.
        let ho_res = rt_a
            .send_handoff_internal(
                Some(session_id.clone()),
                None,
                None,
                None,
                LanHandoffPayload {
                    source_id: "com.test.only-a".into(),
                    kind: "video".into(),
                    id: 1001,
                    title: Some("测试剧集".into()),
                    ep: Some(2),
                    position_secs: Some(66.5),
                },
            )
            .await
            .unwrap();
        assert!(ho_res.ok);
        assert!(ho_res.source_installed);

        // Disconnect active session.
        rt_a.disconnect_internal(&session_id).await.unwrap();

        // 7. Switch B to background-only mode (`keep_background = true`):
        //    - Unpaired 1-tap connect MUST be rejected (no prompt).
        //    - Paired-peer HMAC fast-path handoff MUST succeed!
        rt_b.session_stop_internal(Some(true)).await.unwrap();
        assert!(!rt_b.is_discoverable());
        let unpaired_err = rt_a
            .connect_internal("127.0.0.1".into(), info_b.port, None, None, None, None, false)
            .await;
        assert!(unpaired_err.is_err(), "Background mode must reject unpaired requests");

        let bg_ho = rt_a
            .send_handoff_internal(
                None,
                Some(pair_id.clone()),
                Some("127.0.0.1".into()),
                Some(info_b.port),
                LanHandoffPayload {
                    source_id: "com.test.missing".into(),
                    kind: "post".into(),
                    id: 55,
                    title: None,
                    ep: None,
                    position_secs: None,
                },
            )
            .await
            .unwrap();
        assert!(bg_ho.ok);
        assert!(!bg_ho.source_installed);

        // 8. Re-open B discoverable and verify QR token fast-path direct encrypted connect.
        let info_b2 = rt_b
            .session_start_internal(
                None,
                "tv".into(),
                "tv".into(),
                "3.4.2".into(),
                true,
                Some(true),
                true,
            )
            .await
            .unwrap();
        let qr_code = info_b2.pair_code.clone().unwrap();
        let code_conn = rt_a
            .connect_internal(
                "127.0.0.1".into(),
                info_b2.port,
                None,
                None,
                Some(qr_code),
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(code_conn.status, "connected");
        assert!(code_conn.session_id.is_some());

        // Clean shutdown.
        rt_a.session_stop_internal(Some(false)).await.unwrap();
        rt_b.session_stop_internal(Some(false)).await.unwrap();
    }
}
