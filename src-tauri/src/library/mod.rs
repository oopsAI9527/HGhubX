//! 独立媒体库：IPC 仅签发不透明标识，条目与鉴权客户端一起随连接撤销。
pub(crate) mod artwork;
mod catalog;
pub(crate) mod details;
pub(crate) mod metadata;
mod nfo;
mod tmdb;
pub(crate) mod progress;
pub(crate) mod saved;
mod stream;
mod transport;
mod webdav;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use tokio::sync::{watch, Semaphore};
use transport::Server;
use url::Url;

pub use stream::serve;

const PAGE: usize = 50;
const MAX_SESSIONS: usize = 8;
const MAX_TARGETS: usize = 16_384;
const MAX_URL_BYTES: usize = 4 * 1024 * 1024;
type Checked<T> = Result<T, ()>;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Emby,
    Jellyfin,
    Plex,
    WebDav,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryConfig {
    kind: Kind,
    url: String,
    token: Option<String>,
    user_id: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

#[derive(Serialize)]
pub struct LibraryPage {
    items: Vec<LibraryItem>,
    more: bool,
}

#[derive(Serialize)]
struct LibraryItem {
    id: String,
    title: String,
    folder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    poster: Option<bool>,
    #[serde(flatten)]
    details: ItemDetails,
}

// 仅随本页条目返回，不参与目标去重，也不在播放租约中保留。
#[derive(Default, Serialize)]
struct ItemDetails {
    #[serde(skip)]
    parents: Vec<String>,
    #[serde(skip)]
    tags: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    series: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    score: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    genres: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    overview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    episode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    season: Option<u32>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Target {
    url: Url,
    // 只有文件拥有本地白名单内的 MIME；目录永远不能用于 GET。
    mime: Option<&'static str>,
}

struct Entry {
    poster_id: Option<String>,
    title: String,
    target: Target,
    details: ItemDetails,
}

struct Session {
    tmdb: Option<Arc<String>>,
    tmdb_revision: watch::Sender<()>,
    saved_id: Option<String>,
    titles: HashMap<String, String>,
    posters: HashMap<String, String>,
    tags: HashMap<String, HashMap<String, String>>,
    parents: HashMap<String, Vec<String>>,
    server: Arc<Server>,
    // 断开时发送端随会话销毁，唤醒并取消尚在收包的请求。
    cancel: watch::Sender<()>,
    first: Option<LibraryPage>,
    targets: HashMap<String, Arc<Target>>,
    ids: HashMap<Arc<Target>, String>,
    url_bytes: usize,
    // offset 是前端可见条目数，不是混排目录中已扫描的原始条目数。
    cursors: HashMap<(String, u32), u32>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, Session>>> = LazyLock::new(Mutex::default);
static LIST_SLOTS: Semaphore = Semaphore::const_new(4);

fn sessions() -> MutexGuard<'static, HashMap<String, Session>> {
    SESSIONS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn file_type(id: &str) -> Option<&'static str> {
    sessions().values().find_map(|s| s.targets.get(id)?.mime)
}

fn failed() -> String {
    crate::i18n_err::key("error.libraryRequestFailed")
}

fn opaque() -> Checked<String> {
    let mut bytes = [0_u8; 24];
    SystemRandom::new().fill(&mut bytes).map_err(|_| ())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

impl Session {
    fn publish(&mut self, rows: Vec<Entry>, more: bool) -> Checked<LibraryPage> {
        let mut items = Vec::with_capacity(rows.len());
        for Entry {
            poster_id,
            title,
            target,
            mut details,
        } in rows
        {
            let folder = target.mime.is_none();
            let id = if let Some(id) = self.ids.get(&target) {
                id.clone()
            } else {
                let id = opaque()?;
                if self.targets.len() >= MAX_TARGETS
                    || self.url_bytes + target.url.as_str().len() > MAX_URL_BYTES
                    || self.targets.contains_key(&id)
                {
                    return Err(());
                }
                // 远端播放标识不参与去重，也不向服务器透露本地访问标识。
                let key = Arc::new(target);
                let mut grant = key.clone();
                if !folder && matches!(self.server.kind, Kind::Emby | Kind::Jellyfin) {
                    Arc::make_mut(&mut grant)
                        .url
                        .query_pairs_mut()
                        .append_pair("PlaySessionId", &opaque()?);
                }
                self.url_bytes += key.url.as_str().len();
                self.targets.insert(id.clone(), grant);
                self.ids.insert(key, id.clone());
                id
            };
            if !folder {
                if self.server.kind == Kind::WebDav {
                    details.kind = Some("webdav");
                }
                self.titles.insert(id.clone(), title.clone());
            }
            self.tags.insert(id.clone(), details.tags.clone());
            if !details.parents.is_empty() {
                self.parents.insert(id.clone(), details.parents.clone());
            }
            if let Some(remote) = poster_id {
                self.posters.insert(id.clone(), remote);
            }
            items.push(LibraryItem {
                poster: self.posters.contains_key(&id).then_some(true),
                id,
                title,
                folder,
                details,
            });
        }
        Ok(LibraryPage { items, more })
    }
}

#[tauri::command]
pub async fn library_connect(config: LibraryConfig) -> Result<String, String> {
    register(prepare(config, None).await?)
}

async fn prepare(config: LibraryConfig, device: Option<String>) -> Result<Session, String> {
    let _slot = LIST_SLOTS.acquire().await.map_err(|_| failed())?;
    if sessions().len() >= MAX_SESSIONS {
        return Err(failed());
    }
    let server = Server::connect(config, device)
        .await
        .map_err(|_| failed())?;
    // 连通不等于鉴权成功。先解析根目录；首次打开直接交付本次结果。
    let page = server.list(None, 0, None).await.map_err(|_| failed())?;
    let mut connection = Session {
        tmdb: None,
        tmdb_revision: watch::channel(()).0,
        saved_id: None,
        titles: HashMap::new(),
        posters: HashMap::new(),
        tags: HashMap::new(),
        parents: HashMap::new(),
        server: Arc::new(server),
        cancel: watch::channel(()).0,
        first: None,
        targets: HashMap::new(),
        ids: HashMap::new(),
        url_bytes: 0,
        cursors: HashMap::new(),
    };
    connection.first = Some(
        connection
            .publish(page.rows, page.more)
            .map_err(|_| failed())?,
    );
    Ok(connection)
}

fn register(connection: Session) -> Result<String, String> {
    let id = opaque().map_err(|_| failed())?;
    let mut all = sessions();
    if all.len() >= MAX_SESSIONS || all.contains_key(&id) {
        return Err(failed());
    }
    all.insert(id.clone(), connection);
    Ok(id)
}

#[tauri::command]
pub async fn library_list(
    session: String,
    parent: Option<String>,
    offset: u32,
) -> Result<LibraryPage, String> {
    if session.len() != 32 || parent.as_ref().is_some_and(|id| id.len() != 32) {
        return Err(failed());
    }
    let _slot = LIST_SLOTS.acquire().await.map_err(|_| failed())?;
    let (server, mut cancel, folder, cursor) = {
        let mut all = sessions();
        let conn = all.get_mut(&session).ok_or_else(failed)?;
        if parent.is_none() && offset == 0 {
            if let Some(first) = conn.first.take() {
                return Ok(first);
            }
        }
        let folder = parent
            .as_ref()
            .map(|id| {
                conn.targets
                    .get(id)
                    .filter(|t| t.mime.is_none())
                    .cloned()
                    .ok_or_else(failed)
            })
            .transpose()?;
        let cursor = parent
            .as_ref()
            .and_then(|id| conn.cursors.get(&(id.clone(), offset)).copied());
        (conn.server.clone(), conn.cancel.subscribe(), folder, cursor)
    };
    let page = tokio::select! {
        biased;
        _ = cancel.changed() => return Err(failed()),
        result = server.list(folder.as_deref(), offset, cursor) => result.map_err(|_| failed())?,
    };
    let mut all = sessions();
    let conn = all
        .get_mut(&session)
        .filter(|conn| Arc::ptr_eq(&conn.server, &server))
        .ok_or_else(failed)?;
    let result = conn.publish(page.rows, page.more).map_err(|_| failed())?;
    if let (Some(id), Some(next)) = (parent, page.next_raw) {
        let end = offset
            .checked_add(result.items.len() as u32)
            .ok_or_else(failed)?;
        if conn.cursors.len() < MAX_TARGETS {
            conn.cursors.insert((id, end), next);
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn library_disconnect(session: String) {
    let removed = sessions().remove(&session);
    drop(removed);
}
