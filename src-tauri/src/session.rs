//! 会话持久化：按视频源隔离的 token + 用户资料存到应用数据目录（session.json v2）。

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};

const SESSION_SCHEMA_VERSION: u32 = 2;

/// Credential trust for session rebase: fixed line or a mirror confirmed by a
/// trusted publish page in this process. Custom lines are deliberately NOT
/// trusted here — an explicitly saved custom origin may carry its own login,
/// but a token must never follow a switch to or from it.
pub fn rebase_trust(origin: &str) -> bool {
    crate::lines::is_fixed(origin) || crate::lines::is_trusted_mirror(origin)
}

/// Verify cross-line trust for automatic re-login, refreshing published mirror
/// trust on demand when a saved or current mirror origin is not yet cached.
pub async fn verify_relogin_origins(saved: &str, expected: &str) -> Result<(), String> {
    if saved == expected {
        return Ok(());
    }
    if !rebase_trust(saved) {
        let _ = crate::lines::verify_published_origin(saved).await;
    }
    if !rebase_trust(expected) {
        let _ = crate::lines::verify_published_origin(expected).await;
    }
    if rebase_trust(saved) && rebase_trust(expected) {
        Ok(())
    } else {
        Err(crate::i18n_err::key("error.sessionLineMismatch"))
    }
}

/// Boot-time session visibility: a session already bound to the current line
/// stays visible even when this process could not refresh publisher trust
/// (flaky publish pages at boot). Sending credentials to an unverified mirror
/// remains fail-closed in `net::edge`; only the local login state is kept.
pub fn boot_credentials_visible(strict: bool, trusted: bool, bound_to_current: bool) -> bool {
    !strict || trusted || bound_to_current
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Session {
    // 旧版本没有 origin：不能推断其 token 属于哪个镜像，升级后必须重新登录。
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub user: serde_json::Value,
    /// Owning source plugin ID (map key on disk; never duplicated inside the entry).
    #[serde(skip)]
    pub source_id: String,
    /// Process-local identity epoch, so even logout/login with a reused token invalidates old work.
    #[serde(skip)]
    pub revision: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SessionDiskV2 {
    version: u32,
    #[serde(default)]
    sessions: BTreeMap<String, Session>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    legacy: Option<Session>,
}

struct PersistSnapshot {
    path: PathBuf,
    seq: u64,
    disk: SessionDiskV2,
}

struct SessionState {
    file: Option<PathBuf>,
    sessions: BTreeMap<String, Session>,
    legacy: Option<Session>,
    revisions: HashMap<String, u64>,
    next_revision: u64,
    write_seq: u64,
}

impl SessionState {
    fn new() -> Self {
        Self {
            file: None,
            sessions: BTreeMap::new(),
            legacy: None,
            revisions: HashMap::new(),
            next_revision: 1,
            write_seq: 0,
        }
    }

    fn revision_of(&self, source_id: &str) -> u64 {
        self.revisions.get(source_id).copied().unwrap_or(0)
    }

    fn bump_revision(&mut self, source_id: &str) -> u64 {
        let rev = self.next_revision;
        self.next_revision = self.next_revision.wrapping_add(1).max(1);
        self.revisions.insert(source_id.to_string(), rev);
        rev
    }

    fn prepare_persist(&mut self) -> Option<PersistSnapshot> {
        let path = self.file.clone()?;
        self.write_seq = self.write_seq.saturating_add(1);
        Some(PersistSnapshot {
            path,
            seq: self.write_seq,
            disk: SessionDiskV2 {
                version: SESSION_SCHEMA_VERSION,
                sessions: self.sessions.clone(),
                legacy: self.legacy.clone(),
            },
        })
    }
}

struct PersistQueue {
    last_persisted: u64,
    pending: Option<PersistSnapshot>,
    running: bool,
}

struct PersistCoordinator {
    queue: Mutex<PersistQueue>,
    idle: Condvar,
    done_tx: tokio::sync::watch::Sender<u64>,
}

impl PersistCoordinator {
    fn new() -> Self {
        let (done_tx, _rx) = tokio::sync::watch::channel(0u64);
        Self {
            queue: Mutex::new(PersistQueue {
                last_persisted: 0,
                pending: None,
                running: false,
            }),
            idle: Condvar::new(),
            done_tx,
        }
    }

    fn mark_done(&self, seq: u64) {
        self.done_tx.send_if_modified(|done| {
            if seq > *done {
                *done = seq;
                true
            } else {
                false
            }
        });
    }
}

pub struct SessionStore {
    state: Mutex<SessionState>,
    persist: Arc<PersistCoordinator>,
}

impl Default for SessionStore {
    fn default() -> Self {
        Self::new()
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn normalize_origin(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    crate::net::normalize_base(trimmed)
        .unwrap_or_else(|| trimmed.trim_end_matches('/').to_string())
}

fn origins_contain(origins: &[String], target_origin: &str) -> bool {
    let target = normalize_origin(target_origin);
    if target.is_empty() {
        return false;
    }
    origins.iter().any(|raw| {
        !raw.contains('*') && {
            let norm = normalize_origin(raw);
            !norm.is_empty() && norm.eq_ignore_ascii_case(&target)
        }
    })
}

impl SessionStore {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SessionState::new()),
            persist: Arc::new(PersistCoordinator::new()),
        }
    }

    #[allow(dead_code)]
    pub fn bind(&self, dir: PathBuf) {
        self.bind_with_migration(dir, &[], None);
    }

    pub fn bind_with_migration(
        &self,
        dir: PathBuf,
        installed_sources: &[(String, Vec<String>)],
        persisted_line: Option<(String, Option<String>)>,
    ) {
        let mut path = dir;
        path.push("session.json");
        let mut state = lock(&self.state);
        state.file = Some(path.clone());
        state.sessions.clear();
        state.legacy = None;
        let Ok(text) = std::fs::read_to_string(&path) else {
            return;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            return;
        };
        let Some(obj) = value.as_object() else {
            return;
        };
        if let Some(version) = obj.get("version") {
            if version.as_u64() == Some(u64::from(SESSION_SCHEMA_VERSION))
                && obj.get("sessions").is_some_and(serde_json::Value::is_object)
            {
                if let Ok(disk) = serde_json::from_value::<SessionDiskV2>(value) {
                    for (raw_sid, mut sess) in disk.sessions {
                        let sid = raw_sid.trim().to_string();
                        let norm_origin = normalize_origin(&sess.origin);
                        if sid.is_empty() || norm_origin.is_empty() || sess.token.is_empty() {
                            continue;
                        }
                        sess.origin = norm_origin;
                        sess.source_id = sid.clone();
                        sess.revision = state.bump_revision(&sid);
                        state.sessions.insert(sid, sess);
                    }
                    if let Some(mut leg) = disk.legacy {
                        let norm_origin = normalize_origin(&leg.origin);
                        if !norm_origin.is_empty() && !leg.token.is_empty() {
                            leg.origin = norm_origin;
                            leg.source_id.clear();
                            leg.revision = 0;
                            state.legacy = Some(leg);
                        }
                    }
                }
            }
            return;
        }
        // Legacy v1 flat format: { origin, token, user }
        let Ok(mut v1) = serde_json::from_value::<Session>(value) else {
            return;
        };
        let legacy_origin = normalize_origin(&v1.origin);
        if legacy_origin.is_empty() || v1.token.is_empty() {
            // Pre-origin or empty-token v1: fail closed.
            return;
        }
        v1.origin = legacy_origin.clone();
        v1.source_id.clear();
        v1.revision = 0;

        let mut fixed_matches: Vec<&str> = Vec::new();
        for (sid, origins) in installed_sources {
            let sid = sid.trim();
            if !sid.is_empty()
                && origins_contain(origins, &legacy_origin)
                && !fixed_matches.contains(&sid)
            {
                fixed_matches.push(sid);
            }
        }

        match fixed_matches.as_slice() {
            [only_sid] => {
                let sid = (*only_sid).to_string();
                v1.source_id = sid.clone();
                v1.revision = state.bump_revision(&sid);
                state.sessions.insert(sid, v1);
            }
            [] => {
                let line_match = persisted_line.as_ref().and_then(|(line_base, line_sid)| {
                    let norm_line = normalize_origin(line_base);
                    let sid = line_sid.as_deref()?.trim();
                    if !norm_line.is_empty()
                        && norm_line.eq_ignore_ascii_case(&legacy_origin)
                        && !sid.is_empty()
                        && installed_sources.iter().any(|(installed, _)| installed.trim() == sid)
                    {
                        Some(sid.to_string())
                    } else {
                        None
                    }
                });
                if let Some(sid) = line_match {
                    v1.source_id = sid.clone();
                    v1.revision = state.bump_revision(&sid);
                    state.sessions.insert(sid, v1);
                } else {
                    state.legacy = Some(v1);
                }
            }
            _ => {
                // Ambiguous (>= 2 installed sources share the same fixed origin): fail closed.
            }
        }
        let snapshot = state.prepare_persist();
        drop(state);
        self.persist_snapshot(snapshot);
    }

    pub fn claim_legacy_for_source(&self, source_id: &str, origins: &[String]) -> bool {
        let sid = source_id.trim();
        if sid.is_empty() {
            return false;
        }
        let snapshot = {
            let mut state = lock(&self.state);
            if state
                .sessions
                .get(sid)
                .is_some_and(|s| !s.token.is_empty() && !s.origin.is_empty())
            {
                return false;
            }
            let matches = state.legacy.as_ref().is_some_and(|leg| {
                !leg.origin.is_empty()
                    && !leg.token.is_empty()
                    && origins_contain(origins, &leg.origin)
            });
            if !matches {
                return false;
            }
            let Some(mut leg) = state.legacy.take() else {
                return false;
            };
            leg.source_id = sid.to_string();
            leg.revision = state.bump_revision(sid);
            state.sessions.insert(sid.to_string(), leg);
            state.prepare_persist()
        };
        self.persist_snapshot(snapshot);
        true
    }

    pub fn token(&self, source_id: &str, origin: &str) -> Option<String> {
        if source_id.is_empty() || origin.is_empty() {
            return None;
        }
        let state = lock(&self.state);
        state
            .sessions
            .get(source_id)
            .filter(|cur| cur.origin == origin && !cur.token.is_empty())
            .map(|cur| cur.token.clone())
    }

    pub fn user(&self, source_id: &str, origin: &str) -> serde_json::Value {
        if source_id.is_empty() || origin.is_empty() {
            return serde_json::Value::Null;
        }
        let state = lock(&self.state);
        state
            .sessions
            .get(source_id)
            .filter(|cur| cur.origin == origin && !cur.token.is_empty())
            .map(|cur| cur.user.clone())
            .unwrap_or(serde_json::Value::Null)
    }

    pub fn snapshot(&self, source_id: &str, origin: &str) -> Option<Session> {
        if source_id.is_empty() || origin.is_empty() {
            return None;
        }
        let state = lock(&self.state);
        state
            .sessions
            .get(source_id)
            .filter(|cur| cur.origin == origin && !cur.token.is_empty())
            .cloned()
    }

    /// Origin of the stored session for `source_id` (if any), regardless of the current line.
    /// Boot uses this to decide whether a trusted rebase is worth attempting;
    /// it never exposes the token itself.
    pub fn stored_origin(&self, source_id: &str) -> Option<String> {
        if source_id.is_empty() {
            return None;
        }
        let state = lock(&self.state);
        state
            .sessions
            .get(source_id)
            .filter(|cur| !cur.token.is_empty() && !cur.origin.is_empty())
            .map(|cur| cur.origin.clone())
    }

    /// Return non-secret `(user_id, origin)` summaries for every stored source session.
    /// Never exposes tokens or credentials.
    pub fn session_summaries(&self) -> HashMap<String, (i64, String)> {
        let state = lock(&self.state);
        let mut out = HashMap::new();
        for (sid, sess) in &state.sessions {
            if sid.is_empty() || sess.token.is_empty() || sess.origin.is_empty() {
                continue;
            }
            if let Some(uid) = sess.user.get("id").and_then(serde_json::Value::as_i64) {
                if uid > 0 {
                    out.insert(sid.clone(), (uid, sess.origin.clone()));
                }
            }
        }
        out
    }

    /// Trusted-line switch: the upstream lines of one source share an account system,
    /// so a login may follow a switch when BOTH the old and the new origin are
    /// credential-trusted (fixed line, or a mirror confirmed by a trusted
    /// publish page in this process). The trust predicate is injected by the
    /// caller so this module stays independent of `crate::lines`.
    ///
    /// Returns true when the session for `source_id` is usable on `new_origin` afterwards
    /// (rebased, or already bound there); false means "not moved" and manual
    /// callers must fall back to `clear_source()`. A successful rebase bumps the
    /// source's revision so old in-flight work cannot write back, and persists the new origin.
    pub fn rebase_if_trusted(
        &self,
        source_id: &str,
        new_origin: &str,
        trusted: impl Fn(&str) -> bool,
    ) -> bool {
        if source_id.is_empty() || new_origin.is_empty() {
            return false;
        }
        let snapshot = {
            let mut state = lock(&self.state);
            let Some(existing) = state.sessions.get(source_id) else {
                return false;
            };
            if existing.token.is_empty() || existing.origin.is_empty() {
                return false;
            }
            if !trusted(&existing.origin) || !trusted(new_origin) {
                return false;
            }
            if existing.origin == new_origin {
                return true;
            }
            let new_rev = state.bump_revision(source_id);
            if let Some(cur) = state.sessions.get_mut(source_id) {
                cur.origin = new_origin.to_string();
                cur.revision = new_rev;
            }
            state.prepare_persist()
        };
        self.persist_snapshot(snapshot);
        true
    }

    /// Line-switch policy in one place: keep the login for `source_id` only when
    /// the trusted rebase succeeds, otherwise drop only that source's slot.
    pub fn rebase_or_clear(
        &self,
        source_id: &str,
        new_origin: &str,
        trusted: impl Fn(&str) -> bool,
    ) {
        if source_id.is_empty() {
            return;
        }
        if !self.rebase_if_trusted(source_id, new_origin, trusted) {
            self.clear_source(source_id);
        }
    }

    /// Boot-time reconciliation under strict security for the active source.
    pub async fn reconcile_on_boot(&self, source_id: &str, origin: &str) {
        self.reconcile_with(
            source_id,
            origin,
            crate::source::active_source_id,
            crate::net::base,
            rebase_trust,
            |target| async move {
                let _ = crate::lines::verify_published_origin(&target).await;
            },
        )
        .await;
    }

    async fn reconcile_with<CurSrc, CurBase, Trust, Verify, Fut>(
        &self,
        source_id: &str,
        origin: &str,
        current_source_id: CurSrc,
        current_base: CurBase,
        trusted: Trust,
        mut verify: Verify,
    ) where
        CurSrc: Fn() -> String,
        CurBase: Fn() -> String,
        Trust: Fn(&str) -> bool,
        Verify: FnMut(String) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        if source_id.is_empty() || origin.is_empty() {
            return;
        }
        let rev = self.revision(source_id);
        let stored = self.stored_origin(source_id);
        if self.token(source_id, origin).is_none() {
            if let Some(old) = stored.as_deref().filter(|old| *old != origin) {
                verify(old.to_owned()).await;
                verify(origin.to_owned()).await;
                if current_source_id() == source_id
                    && current_base() == origin
                    && self.revision(source_id) == rev
                {
                    let _ = self.rebase_if_trusted(source_id, origin, trusted);
                }
            }
        } else if !crate::net::trusted_auth_origin(origin) {
            verify(origin.to_owned()).await;
        }
    }

    pub fn revision(&self, source_id: &str) -> u64 {
        if source_id.is_empty() {
            return 0;
        }
        lock(&self.state).revision_of(source_id)
    }

    /// Commit a normalized login response. Manual login may replace the user;
    /// recovery of an existing session may only replace that user's token.
    pub fn commit_login(
        &self,
        source_id: &str,
        revision: u64,
        origin: &str,
        expected_user_id: Option<i64>,
        token: String,
        user: serde_json::Value,
    ) -> Result<(), String> {
        if source_id.is_empty() || origin.is_empty() {
            return Err(crate::i18n_err::key("error.sessionLoginStateChanged"));
        }
        if expected_user_id
            .is_some_and(|id| user.get("id").and_then(serde_json::Value::as_i64) != Some(id))
        {
            return Err(crate::i18n_err::key("error.sessionAccountMismatch"));
        }
        if !self.set_if_revision(source_id, revision, origin, token, user) {
            return Err(crate::i18n_err::key("error.sessionLoginStateChanged"));
        }
        Ok(())
    }

    pub fn set_if_revision(
        &self,
        source_id: &str,
        expected_revision: u64,
        origin: &str,
        token: String,
        user: serde_json::Value,
    ) -> bool {
        if source_id.is_empty() || origin.is_empty() || token.is_empty() {
            return false;
        }
        let snapshot = {
            let mut state = lock(&self.state);
            if state.revision_of(source_id) != expected_revision {
                return false;
            }
            let rev = state.bump_revision(source_id);
            state.sessions.insert(
                source_id.to_string(),
                Session {
                    origin: origin.to_string(),
                    token,
                    user,
                    source_id: source_id.to_string(),
                    revision: rev,
                },
            );
            state.prepare_persist()
        };
        self.persist_snapshot(snapshot);
        true
    }

    fn same_identity(current: &Session, expected: &Session) -> bool {
        !expected.source_id.is_empty()
            && current.source_id == expected.source_id
            && current.revision == expected.revision
            && current.origin == expected.origin
            && current.token == expected.token
            && current.user.get("id") == expected.user.get("id")
    }

    pub fn is_current(&self, expected: &Session) -> bool {
        if expected.source_id.is_empty() {
            return false;
        }
        let state = lock(&self.state);
        state
            .sessions
            .get(&expected.source_id)
            .is_some_and(|cur| Self::same_identity(cur, expected))
    }

    pub fn update_user_if_current(&self, expected: &Session, user: serde_json::Value) -> bool {
        if expected.source_id.is_empty() {
            return false;
        }
        let snapshot = {
            let mut state = lock(&self.state);
            let Some(cur) = state.sessions.get_mut(&expected.source_id) else {
                return false;
            };
            if !Self::same_identity(cur, expected) || user.get("id") != expected.user.get("id") {
                return false;
            }
            if cur.user == user {
                return true;
            }
            cur.user = user;
            state.prepare_persist()
        };
        self.persist_snapshot(snapshot);
        true
    }

    pub fn clear_if_current(&self, expected: &Session) -> bool {
        if expected.source_id.is_empty() {
            return false;
        }
        let snapshot = {
            let mut state = lock(&self.state);
            let matches = state
                .sessions
                .get(&expected.source_id)
                .is_some_and(|cur| Self::same_identity(cur, expected));
            if !matches {
                return false;
            }
            state.sessions.remove(&expected.source_id);
            state.bump_revision(&expected.source_id);
            state.prepare_persist()
        };
        self.persist_snapshot(snapshot);
        true
    }

    #[cfg(test)]
    pub fn set(&self, source_id: &str, origin: &str, token: String, user: serde_json::Value) {
        let snapshot = {
            let mut state = lock(&self.state);
            let rev = state.bump_revision(source_id);
            state.sessions.insert(
                source_id.to_string(),
                Session {
                    origin: origin.to_string(),
                    token,
                    user,
                    source_id: source_id.to_string(),
                    revision: rev,
                },
            );
            state.prepare_persist()
        };
        self.persist_snapshot(snapshot);
    }

    pub fn clear_source(&self, source_id: &str) {
        if source_id.is_empty() {
            return;
        }
        let snapshot = {
            let mut state = lock(&self.state);
            let removed = state.sessions.remove(source_id).is_some();
            state.bump_revision(source_id);
            if removed {
                state.prepare_persist()
            } else {
                None
            }
        };
        self.persist_snapshot(snapshot);
    }

    pub fn remove_source(&self, source_id: &str) {
        self.clear_source(source_id);
    }

    /// Wait until any in-flight/queued background `session.json` writes have completed
    /// (used on graceful app exit so no recent login/logout is lost).
    pub fn flush_persist_sync(&self) {
        let mut q = lock(&self.persist.queue);
        while q.running || q.pending.is_some() {
            if !q.running {
                q.running = true;
                drop(q);
                drain_persist_queue(Arc::clone(&self.persist));
                return;
            }
            q = self
                .persist
                .idle
                .wait(q)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    #[cfg(test)]
    pub async fn flush_persist(&self) {
        let target = lock(&self.state).write_seq;
        let mut rx = self.persist.done_tx.subscribe();
        while *rx.borrow_and_update() < target {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }

    fn persist_snapshot(&self, snapshot: Option<PersistSnapshot>) {
        let Some(snapshot) = snapshot else {
            return;
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let should_spawn = {
                let mut q = lock(&self.persist.queue);
                if snapshot.seq <= q.last_persisted {
                    self.persist.mark_done(snapshot.seq);
                    return;
                }
                if q.pending.as_ref().is_none_or(|p| snapshot.seq > p.seq) {
                    q.pending = Some(snapshot);
                }
                if q.running {
                    false
                } else {
                    q.running = true;
                    true
                }
            };
            if should_spawn {
                let coord = Arc::clone(&self.persist);
                handle.spawn_blocking(move || drain_persist_queue(coord));
            }
            return;
        }
        // Outside a Tokio runtime (early boot migration or sync unit tests), serialize
        // directly on the caller thread while keeping monotonic `write_seq` ordering.
        let mut q = lock(&self.persist.queue);
        if snapshot.seq <= q.last_persisted {
            self.persist.mark_done(snapshot.seq);
            return;
        }
        if q.pending.as_ref().is_none_or(|p| snapshot.seq > p.seq) {
            q.pending = Some(snapshot);
        }
        if !q.running {
            q.running = true;
            drop(q);
            drain_persist_queue(Arc::clone(&self.persist));
        } else {
            while q.running || q.pending.is_some() {
                q = self
                    .persist
                    .idle
                    .wait(q)
                    .unwrap_or_else(|e| e.into_inner());
            }
        }
    }
}

struct PersistDrainGuard<'a> {
    coord: &'a PersistCoordinator,
}

impl Drop for PersistDrainGuard<'_> {
    fn drop(&mut self) {
        let mut q = lock(&self.coord.queue);
        q.running = false;
        self.coord.idle.notify_all();
    }
}

fn write_snapshot_file(snapshot: &PersistSnapshot) -> bool {
    // Format JSON outside the state mutex so readers (`token`, `user`, `snapshot`,
    // `is_current`) are never stalled by serialization or disk `fsync`.
    let Ok(text) = serde_json::to_string_pretty(&snapshot.disk) else {
        return false;
    };
    let temp = snapshot.path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) = options.open(&temp) {
        use std::io::Write;
        if file.write_all(text.as_bytes()).is_ok()
            && file.sync_all().is_ok()
            && std::fs::rename(&temp, &snapshot.path).is_ok()
        {
            return true;
        }
    }
    false
}

fn drain_persist_queue(coord: Arc<PersistCoordinator>) {
    let _guard = PersistDrainGuard { coord: &coord };
    loop {
        let snapshot = {
            let mut q = lock(&coord.queue);
            let Some(next) = q.pending.take() else {
                q.running = false;
                coord.idle.notify_all();
                return;
            };
            if next.seq <= q.last_persisted {
                coord.mark_done(next.seq);
                continue;
            }
            next
        };
        let ok = write_snapshot_file(&snapshot);
        {
            let mut q = lock(&coord.queue);
            if ok && snapshot.seq > q.last_persisted {
                q.last_persisted = snapshot.seq;
            }
            coord.mark_done(snapshot.seq);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const SRC_A: &str = "com.example.src-a";
    const SRC_B: &str = "com.example.src-b";

    fn unique_temp_dir(label: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "hghubx-session-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn credentials_are_bound_to_origin() {
        let store = SessionStore::new();
        store.set(
            SRC_A,
            "https://primary.example",
            "secret-token".into(),
            json!({"id": 1}),
        );
        assert_eq!(
            store.token(SRC_A, "https://primary.example").as_deref(),
            Some("secret-token")
        );
        assert_eq!(store.token(SRC_A, "https://landing.example"), None);
        assert_eq!(store.token(SRC_A, "https://evil.example"), None);
        assert!(store.user(SRC_A, "https://evil.example").is_null());
        store.clear_source(SRC_A);
        assert_eq!(store.token(SRC_A, "https://primary.example"), None);
    }

    #[test]
    fn silent_login_preserves_existing_session_on_user_mismatch() {
        let store = SessionStore::new();
        let origin = "https://fixture.invalid";
        store.set(SRC_A, origin, "original-token".into(), json!({ "id": 9 }));
        let original = store.snapshot(SRC_A, origin).unwrap();

        let result = store.commit_login(
            SRC_A,
            original.revision,
            origin,
            Some(9),
            "replacement-token".into(),
            json!({ "id": 10 }),
        );
        assert_eq!(result.unwrap_err(), "error.sessionAccountMismatch");
        assert!(
            store.is_current(&original),
            "a mismatched identity must not replace or advance the existing session"
        );
    }

    #[test]
    fn legacy_sessions_are_not_assigned_to_current_line() {
        let dir = unique_temp_dir("legacy-no-origin");
        std::fs::write(
            dir.join("session.json"),
            r#"{"token":"legacy","user":{"id":1}}"#,
        )
        .unwrap();
        let store = SessionStore::new();
        store.bind_with_migration(
            dir.clone(),
            &[(SRC_A.into(), vec!["https://primary.example".into()])],
            None,
        );
        assert_eq!(store.token(SRC_A, "https://primary.example"), None);
        assert!(store.user(SRC_A, "https://primary.example").is_null());
        assert!(!store.claim_legacy_for_source(SRC_A, &["https://primary.example".into()]));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn late_profile_and_logout_cannot_replace_a_new_session() {
        let store = SessionStore::new();
        let origin = "https://example.com";
        store.set(SRC_A, origin, "first".into(), json!({"id": 1}));
        let first = store.snapshot(SRC_A, origin).unwrap();
        store.set(SRC_A, origin, "second".into(), json!({"id": 2}));
        assert!(!store.update_user_if_current(&first, json!({"id": 1, "nickname": "late"})));
        assert!(!store.clear_if_current(&first));
        assert_eq!(store.user(SRC_A, origin)["id"], 2);
        let second = store.snapshot(SRC_A, origin).unwrap();
        assert!(!store.update_user_if_current(&second, json!({"id": 1})));
        assert!(store.update_user_if_current(&second, json!({"id": 2, "nickname": "fresh"})));
    }

    #[test]
    fn relogin_with_same_token_still_invalidates_old_requests() {
        let store = SessionStore::new();
        let origin = "https://example.com";
        store.set(SRC_A, origin, "same".into(), json!({"id": 1}));
        let old = store.snapshot(SRC_A, origin).unwrap();
        store.clear_source(SRC_A);
        store.set(SRC_A, origin, "same".into(), json!({"id": 1}));
        assert!(!store.is_current(&old));
        assert!(!store.clear_if_current(&old));
        let serialized = serde_json::to_value(store.snapshot(SRC_A, origin).unwrap()).unwrap();
        assert!(serialized.get("revision").is_none());
        assert!(serialized.get("source_id").is_none());
    }

    #[test]
    fn late_login_cannot_replace_a_newer_account() {
        let store = SessionStore::new();
        let origin = "https://example.com";
        let revision = store.revision(SRC_A);
        assert!(store.set_if_revision(SRC_A, revision, origin, "new".into(), json!({"id": 2})));
        assert!(!store.set_if_revision(SRC_A, revision, origin, "late".into(), json!({"id": 1})));
        assert_eq!(store.user(SRC_A, origin)["id"], 2);
    }

    // Trusted rebase tests parameterize the trust predicate (like the real
    // callers inject `lines::is_fixed || lines::is_trusted_mirror`), so they do
    // not depend on which fixed lines exist or on the process-global mirror set.
    fn trusted_pair(origin: &str) -> bool {
        matches!(origin, "https://primary.example" | "https://mirror-a.example")
    }

    #[test]
    fn trusted_rebase_moves_session_and_bumps_revision() {
        let store = SessionStore::new();
        let old_origin = "https://primary.example";
        let new_origin = "https://mirror-a.example";
        store.set(SRC_A, old_origin, "secret-token".into(), json!({"id": 1}));
        let before = store.snapshot(SRC_A, old_origin).unwrap();
        assert!(store.rebase_if_trusted(SRC_A, new_origin, trusted_pair));
        assert_eq!(store.token(SRC_A, new_origin).as_deref(), Some("secret-token"));
        assert_eq!(store.user(SRC_A, new_origin)["id"], 1);
        // The old origin no longer resolves credentials.
        assert_eq!(store.token(SRC_A, old_origin), None);
        assert!(store.user(SRC_A, old_origin).is_null());
        // Same set_if_revision semantics: pre-switch snapshots are stale.
        assert_eq!(store.revision(SRC_A), before.revision.wrapping_add(1));
        assert!(!store.is_current(&before));
        assert!(!store.update_user_if_current(&before, json!({"id": 1, "nickname": "late"})));
        assert!(!store.clear_if_current(&before));
        assert_eq!(store.stored_origin(SRC_A).as_deref(), Some(new_origin));
    }

    #[test]
    fn trusted_rebase_persists_the_new_origin() {
        let dir = unique_temp_dir("rebase");
        let store = SessionStore::new();
        store.bind(dir.clone());
        store.set(SRC_A, "https://primary.example", "secret-token".into(), json!({"id": 1}));
        assert!(store.rebase_if_trusted(SRC_A, "https://mirror-a.example", trusted_pair));
        let on_disk: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("session.json")).unwrap())
                .unwrap();
        assert_eq!(on_disk["version"], 2);
        assert_eq!(on_disk["sessions"][SRC_A]["origin"], "https://mirror-a.example");
        assert_eq!(on_disk["sessions"][SRC_A]["token"], "secret-token");
        assert!(on_disk.get("legacy").is_none());
        assert!(on_disk["sessions"][SRC_A].get("source_id").is_none());
        assert!(on_disk["sessions"][SRC_A].get("revision").is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rebase_refuses_untrusted_endpoints_in_both_directions() {
        for (old_origin, new_origin) in [
            // Trusted -> custom/untrusted must not hand the token over.
            ("https://primary.example", "https://custom.example"),
            // Custom/untrusted -> trusted must not smuggle credentials in either.
            ("https://custom.example", "https://primary.example"),
            // Unknown mirror -> trusted mirror.
            ("https://unpublished.example", "https://mirror-a.example"),
        ] {
            let store = SessionStore::new();
            store.set(SRC_A, old_origin, "secret-token".into(), json!({"id": 1}));
            let before = store.snapshot(SRC_A, old_origin).unwrap();
            assert!(
                !store.rebase_if_trusted(SRC_A, new_origin, trusted_pair),
                "{old_origin} -> {new_origin}"
            );
            // Session untouched: same origin, token, identity epoch.
            assert_eq!(store.token(SRC_A, old_origin).as_deref(), Some("secret-token"));
            assert_eq!(store.token(SRC_A, new_origin), None);
            assert!(store.is_current(&before));
            assert_eq!(store.revision(SRC_A), before.revision);
        }
    }

    #[test]
    fn rebase_on_empty_session_is_a_noop() {
        let store = SessionStore::new();
        assert_eq!(store.stored_origin(SRC_A), None);
        let revision = store.revision(SRC_A);
        assert!(!store.rebase_if_trusted(SRC_A, "https://mirror-a.example", trusted_pair));
        assert_eq!(store.revision(SRC_A), revision);
        // Legacy sessions without origin stay unassigned and cannot be rebased.
        let dir = unique_temp_dir("rebase-empty-legacy");
        std::fs::write(
            dir.join("session.json"),
            r#"{"token":"legacy","user":{"id":1}}"#,
        )
        .unwrap();
        store.bind_with_migration(
            dir.clone(),
            &[(SRC_A.into(), vec!["https://primary.example".into()])],
            None,
        );
        assert_eq!(store.stored_origin(SRC_A), None);
        assert!(!store.rebase_if_trusted(SRC_A, "https://primary.example", trusted_pair));
        assert_eq!(store.token(SRC_A, "https://primary.example"), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rebase_to_the_same_origin_keeps_the_revision() {
        let store = SessionStore::new();
        let origin = "https://primary.example";
        store.set(SRC_A, origin, "secret-token".into(), json!({"id": 1}));
        let before = store.snapshot(SRC_A, origin).unwrap();
        assert!(store.rebase_if_trusted(SRC_A, origin, trusted_pair));
        assert!(store.is_current(&before));
        assert_eq!(store.revision(SRC_A), before.revision);
    }

    #[test]
    fn rebase_or_clear_keeps_trusted_and_drops_untrusted() {
        let store = SessionStore::new();
        store.set(SRC_A, "https://primary.example", "secret-token".into(), json!({"id": 1}));
        store.rebase_or_clear(SRC_A, "https://mirror-a.example", trusted_pair);
        assert_eq!(
            store.token(SRC_A, "https://mirror-a.example").as_deref(),
            Some("secret-token")
        );
        // Untrusted target: the session is dropped, never handed over.
        store.rebase_or_clear(SRC_A, "https://custom.example", trusted_pair);
        assert_eq!(store.token(SRC_A, "https://mirror-a.example"), None);
        assert_eq!(store.token(SRC_A, "https://custom.example"), None);
        assert!(store.stored_origin(SRC_A).is_none());
    }

    #[tokio::test]
    async fn boot_reconcile_verifies_stored_mirror_even_when_current_line_is_fixed() {
        let store = SessionStore::new();
        store.set(SRC_A, "https://mirror-a.example", "secret-token".into(), json!({"id": 1}));
        let published = std::sync::Mutex::new(Vec::<String>::new());
        store
            .reconcile_with(
                SRC_A,
                "https://primary.example",
                || SRC_A.to_string(),
                || "https://primary.example".to_string(),
                |origin| {
                    origin == "https://primary.example"
                        || published.lock().unwrap().iter().any(|item| item == origin)
                },
                |origin| {
                    if origin != "https://primary.example" {
                        published.lock().unwrap().push("https://mirror-a.example".into());
                    }
                    std::future::ready(())
                },
            )
            .await;
        assert_eq!(
            store.token(SRC_A, "https://primary.example").as_deref(),
            Some("secret-token")
        );
    }

    #[test]
    fn boot_keeps_a_session_bound_to_the_current_line_when_publisher_refresh_fails() {
        // 2.2.0 反馈：启动时发布页验证失败不得把绑在当前线路的会话报成登出；
        // edge 的「未验证镜像不发 token」仍然 fail closed。
        assert!(boot_credentials_visible(true, false, true));
        assert!(!boot_credentials_visible(true, false, false));
        assert!(boot_credentials_visible(true, true, false));
        assert!(boot_credentials_visible(false, false, false));
    }

    #[tokio::test]
    async fn multi_source_sessions_are_isolated_and_persisted_independently() {
        let dir = unique_temp_dir("multi-source");
        let src_same = "com.example.src-same-origin";
        let store = SessionStore::new();
        store.bind(dir.clone());

        store.set(SRC_A, "https://primary.example", "tok-a".into(), json!({"id": 9, "nickname": "A"}));
        store.set(SRC_B, "https://b.example", "tok-b".into(), json!({"id": 9, "nickname": "B"}));
        let snap_a = store.snapshot(SRC_A, "https://primary.example").unwrap();
        let snap_b = store.snapshot(SRC_B, "https://b.example").unwrap();

        // Two sources sharing the exact same origin never share or leak tokens.
        assert_eq!(store.token(src_same, "https://primary.example"), None);
        assert!(store.user(src_same, "https://primary.example").is_null());
        store.set(src_same, "https://primary.example", "tok-same".into(), json!({"id": 9, "nickname": "Same"}));
        assert_eq!(store.token(SRC_A, "https://primary.example").as_deref(), Some("tok-a"));
        assert_eq!(store.token(src_same, "https://primary.example").as_deref(), Some("tok-same"));
        assert!(store.is_current(&snap_a));

        // Line rebase/drop, clear_source, and remove_source on other sources never touch SRC_A.
        store.rebase_or_clear(SRC_B, "https://b-mirror.example", |o| {
            matches!(o, "https://b.example" | "https://b-mirror.example")
        });
        assert_eq!(store.token(SRC_B, "https://b-mirror.example").as_deref(), Some("tok-b"));
        assert!(!store.is_current(&snap_b));
        assert!(store.is_current(&snap_a));

        store.rebase_or_clear(SRC_B, "https://custom.example", trusted_pair);
        assert_eq!(store.token(SRC_B, "https://b-mirror.example"), None);
        assert_eq!(store.token(SRC_A, "https://primary.example").as_deref(), Some("tok-a"));
        assert!(store.is_current(&snap_a));

        store.clear_source(src_same);
        assert_eq!(store.token(src_same, "https://primary.example"), None);
        assert_eq!(store.token(SRC_A, "https://primary.example").as_deref(), Some("tok-a"));

        // Re-login SRC_B and verify persistence round-trip reloads both slots independently.
        store.set(SRC_B, "https://b.example", "tok-b2".into(), json!({"id": 12}));
        store.flush_persist().await;
        let reloaded = SessionStore::new();
        reloaded.bind(dir.clone());
        assert_eq!(reloaded.token(SRC_A, "https://primary.example").as_deref(), Some("tok-a"));
        assert_eq!(reloaded.user(SRC_A, "https://primary.example")["nickname"], "A");
        assert_eq!(reloaded.token(SRC_B, "https://b.example").as_deref(), Some("tok-b2"));
        assert_eq!(reloaded.user(SRC_B, "https://b.example")["id"], 12);
        assert_eq!(reloaded.token(src_same, "https://primary.example"), None);

        // Removing SRC_B deletes only SRC_B on disk while preserving SRC_A.
        reloaded.remove_source(SRC_B);
        reloaded.flush_persist().await;
        let after_remove = SessionStore::new();
        after_remove.bind(dir.clone());
        assert_eq!(after_remove.token(SRC_A, "https://primary.example").as_deref(), Some("tok-a"));
        assert_eq!(after_remove.token(SRC_B, "https://b.example"), None);

        // reconcile_with aborts if the active source changes during await.
        after_remove.reconcile_with(
            SRC_A,
            "https://mirror-a.example",
            || SRC_B.to_string(),
            || "https://mirror-a.example".to_string(),
            trusted_pair,
            |_| std::future::ready(()),
        ).await;
        assert_eq!(after_remove.token(SRC_A, "https://primary.example").as_deref(), Some("tok-a"));
        assert_eq!(after_remove.token(SRC_A, "https://mirror-a.example"), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn legacy_v1_session_migration_covers_unique_line_ambiguous_and_orphan_claim() {
        // 1. Unique fixed-origin match migrates directly into that source's slot.
        let dir1 = unique_temp_dir("mig-unique");
        std::fs::write(
            dir1.join("session.json"),
            r#"{"origin":"https://A.Example/","token":"tok-1","user":{"id":11}}"#,
        )
        .unwrap();
        let s1 = SessionStore::new();
        s1.bind_with_migration(
            dir1.clone(),
            &[
                (SRC_A.into(), vec!["https://a.example".into()]),
                (SRC_B.into(), vec!["https://b.example".into()]),
            ],
            None,
        );
        assert_eq!(s1.token(SRC_A, "https://a.example").as_deref(), Some("tok-1"));
        assert_eq!(s1.token(SRC_B, "https://a.example"), None);
        let disk1: Value = serde_json::from_str(&std::fs::read_to_string(dir1.join("session.json")).unwrap()).unwrap();
        assert_eq!(disk1["version"], 2);
        assert_eq!(disk1["sessions"][SRC_A]["token"], "tok-1");
        assert!(disk1.get("legacy").is_none());
        std::fs::remove_dir_all(&dir1).ok();

        // 2. Mirror/custom-line upgrade: 0 fixed matches, but line.json matches origin + installed source_id.
        let dir2 = unique_temp_dir("mig-line");
        std::fs::write(
            dir2.join("session.json"),
            r#"{"origin":"https://mirror-a.example","token":"tok-2","user":{"id":22}}"#,
        )
        .unwrap();
        let s2 = SessionStore::new();
        s2.bind_with_migration(
            dir2.clone(),
            &[
                (SRC_A.into(), vec!["https://a.example".into()]),
                (SRC_B.into(), vec!["https://b.example".into()]),
            ],
            Some(("https://mirror-a.example".into(), Some(SRC_A.into()))),
        );
        assert_eq!(s2.token(SRC_A, "https://mirror-a.example").as_deref(), Some("tok-2"));
        assert_eq!(s2.token(SRC_B, "https://mirror-a.example"), None);
        std::fs::remove_dir_all(&dir2).ok();

        // 3. Ambiguous multi-source fixed origin fails closed (not assigned, not claimable).
        let dir3 = unique_temp_dir("mig-ambiguous");
        std::fs::write(
            dir3.join("session.json"),
            r#"{"origin":"https://shared.example","token":"tok-3","user":{"id":33}}"#,
        )
        .unwrap();
        let s3 = SessionStore::new();
        s3.bind_with_migration(
            dir3.clone(),
            &[
                (SRC_A.into(), vec!["https://shared.example".into()]),
                (SRC_B.into(), vec!["https://shared.example".into()]),
            ],
            Some(("https://shared.example".into(), Some(SRC_A.into()))),
        );
        assert_eq!(s3.token(SRC_A, "https://shared.example"), None);
        assert_eq!(s3.token(SRC_B, "https://shared.example"), None);
        assert!(!s3.claim_legacy_for_source(SRC_A, &["https://shared.example".into()]));
        std::fs::remove_dir_all(&dir3).ok();

        // 4. Unmatched origin stays hidden as orphan `legacy`, survives restart, and is claimed once.
        let dir4 = unique_temp_dir("mig-orphan");
        std::fs::write(
            dir4.join("session.json"),
            r#"{"origin":"https://future.example","token":"tok-4","user":{"id":44}}"#,
        )
        .unwrap();
        let s4 = SessionStore::new();
        s4.bind_with_migration(
            dir4.clone(),
            &[(SRC_A.into(), vec!["https://a.example".into()])],
            Some(("https://future.example".into(), Some("com.example.uninstalled".into()))),
        );
        assert_eq!(s4.token(SRC_A, "https://future.example"), None);
        assert_eq!(s4.token(SRC_B, "https://future.example"), None);
        assert!(s4.stored_origin(SRC_B).is_none());

        // Reload v2 with hidden orphan intact.
        let s4_reloaded = SessionStore::new();
        s4_reloaded.bind(dir4.clone());
        assert_eq!(s4_reloaded.token(SRC_B, "https://future.example"), None);
        assert!(!s4_reloaded.claim_legacy_for_source(SRC_A, &["https://a.example".into()]));
        assert!(!s4_reloaded.claim_legacy_for_source(SRC_B, &["https://*.example".into()]));
        assert!(s4_reloaded.claim_legacy_for_source(SRC_B, &["https://FUTURE.example/".into()]));
        assert_eq!(s4_reloaded.token(SRC_B, "https://future.example").as_deref(), Some("tok-4"));
        assert_eq!(s4_reloaded.user(SRC_B, "https://future.example")["id"], 44);
        // Claimed once: another source sharing the origin cannot claim it again.
        assert!(!s4_reloaded.claim_legacy_for_source("com.example.src-c", &["https://future.example".into()]));
        let disk4: Value = serde_json::from_str(&std::fs::read_to_string(dir4.join("session.json")).unwrap()).unwrap();
        assert!(disk4.get("legacy").is_none());
        assert_eq!(disk4["sessions"][SRC_B]["token"], "tok-4");
        std::fs::remove_dir_all(&dir4).ok();
    }
}
