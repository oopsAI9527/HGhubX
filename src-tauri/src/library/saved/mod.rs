//! 只有显式保存才持久化。连接、首屏校验和注销不占用存储锁。
mod vault;

use super::{
    catalog::video_type, failed, opaque, prepare, register, sessions, Checked, Entry, ItemDetails,
    Kind, LibraryConfig, LibraryItem, Server, Session, Target,
};
use serde::{Deserialize, Serialize};
use std::sync::{atomic::Ordering, Mutex};
use tauri::AppHandle;
use vault::Vault;

static STORAGE: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
struct Record {
    id: String,
    revision: String,
    name: String,
    kind: Kind,
    base: String,
    user: Option<String>,
    secret: String,
    device: String,
    owned: bool,
    recent: Vec<Watch>,
}

impl Record {
    fn config(&self) -> LibraryConfig {
        let dav = self.kind == Kind::WebDav;
        LibraryConfig {
            kind: self.kind,
            url: self.base.clone(),
            token: (!dav).then(|| self.secret.clone()),
            user_id: (!dav).then(|| self.user.clone()).flatten(),
            username: dav.then(|| self.user.clone()).flatten(),
            password: dav.then(|| self.secret.clone()),
        }
    }

    fn matches(&self, server: &Server) -> bool {
        self.kind == server.kind
            && self.base == server.base.as_str()
            && self.user.as_ref() == server.user.as_ref().or(server.dav_user.as_ref())
            && self.secret == server.secret
    }

    // 只注销本应用口令登录签发的旧令牌，外部提供的令牌始终归调用方管理。
    fn retire(self) {
        if self.owned && matches!(self.kind, Kind::Emby | Kind::Jellyfin) {
            tauri::async_runtime::spawn(async move {
                if let Ok(mut server) = Server::connect(self.config(), Some(self.device)).await {
                    server.own_login = true;
                    // 复用 Server::drop 的限时注销，不重新登录或读取目录。
                }
            });
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Summary {
    id: String,
    name: String,
    kind: Kind,
}

fn transaction<T>(app: &AppHandle, f: impl FnOnce(&mut Vault) -> Checked<T>) -> Result<T, String> {
    let _guard = STORAGE.lock().map_err(|_| failed())?;
    let mut vault = Vault::load(app).map_err(|_| failed())?;
    f(&mut vault).map_err(|_| failed())
}

#[tauri::command]
pub(crate) async fn library_saved_list(app: AppHandle) -> Result<Vec<Summary>, String> {
    transaction(&app, |vault| {
        Ok(vault
            .records
            .drain(..)
            .map(|r| Summary {
                id: r.id,
                name: r.name,
                kind: r.kind,
            })
            .collect())
    })
}

#[tauri::command]
pub(crate) async fn library_save(
    app: AppHandle,
    session: String,
    name: String,
    id: Option<String>,
) -> Result<String, String> {
    transaction(&app, |vault| {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
            return Err(());
        }
        let mut all = sessions();
        let conn = all.get(&session).ok_or(())?;
        let server = conn.server.clone();
        if server.title(name)? != name || server.base.as_str().len() > 4096 {
            return Err(());
        }
        let id = match (id, &conn.saved_id) {
            (Some(id), bound) => {
                if bound.as_ref().is_some_and(|b| b != &id)
                    || !vault.records.iter().any(|r| r.id == id)
                {
                    return Err(());
                }
                id
            }
            (None, Some(id)) => id.clone(),
            (None, None) if vault.records.len() < 64 => opaque()?,
            _ => return Err(()),
        };
        if vault.records.iter().any(|r| {
            r.id != id
                && r.kind == server.kind
                && r.base == server.base.as_str()
                && r.secret == server.secret
        }) {
            return Err(());
        }
        let mut next = Record {
            id: id.clone(),
            revision: opaque()?,
            name: name.to_owned(),
            kind: server.kind,
            base: server.base.to_string(),
            user: server.user.clone().or_else(|| server.dav_user.clone()),
            secret: server.secret.clone(),
            device: server.device.clone(),
            owned: server.own_login,
            recent: Vec::new(),
        };
        let mut retired = None;
        if let Some(old) = vault.records.iter_mut().find(|r| r.id == id) {
            if old.matches(&server)
                || (old.kind == next.kind
                    && old.base == next.base
                    && old.user.is_some()
                    && old.user == next.user)
            {
                next.recent = std::mem::take(&mut old.recent);
            }
            let same = old.matches(&server);
            let same_token =
                old.base == next.base && old.secret == next.secret && old.kind == next.kind;
            if same_token && old.owned {
                next.owned = true;
                next.device = old.device.clone();
            }
            let previous = std::mem::replace(old, next);
            if !same_token {
                retired = Some(previous);
            }
            vault.commit(&app)?;
            if !same {
                all.retain(|key, s| key == &session || s.saved_id.as_ref() != Some(&id));
            }
        } else {
            vault.records.push(next);
            vault.commit(&app)?;
        }
        server.retained.store(true, Ordering::Release);
        all.get_mut(&session).ok_or(())?.saved_id = Some(id.clone());
        drop(all);
        if let Some(old) = retired {
            old.retire();
        }
        Ok(id)
    })
}

#[tauri::command]
pub(crate) async fn library_saved_connect(app: AppHandle, id: String) -> Result<String, String> {
    let (config, device, revision) = transaction(&app, |vault| {
        let r = vault.records.iter().find(|r| r.id == id).ok_or(())?;
        Ok((r.config(), r.device.clone(), r.revision.clone()))
    })?;
    let mut conn = prepare(config, Some(device)).await?;
    transaction(&app, |vault| {
        if !vault
            .records
            .iter()
            .any(|r| r.id == id && r.revision == revision && r.matches(&conn.server))
        {
            return Err(());
        }
        conn.saved_id = Some(id);
        register(conn).map_err(|_| ())
    })
}

#[tauri::command]
pub(crate) async fn library_saved_remove(app: AppHandle, id: String) -> Result<(), String> {
    transaction(&app, |vault| {
        let index = vault.records.iter().position(|r| r.id == id).ok_or(())?;
        let old = vault.records.remove(index);
        vault.commit(&app)?;
        sessions().retain(|_, s| s.saved_id.as_ref() != Some(&id));
        old.retire();
        Ok(())
    })
}

#[derive(Serialize, Deserialize)]
struct Watch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plex_key: Option<String>,
    // 仅保留从已审核目录签发的相对目标，不保存会话标识或 PlaySessionId。
    relative: String,
    mime: String,
    title: String,
    position: f64,
    duration: Option<f64>,
    at: u64,
}

impl Watch {
    fn resume(&self) -> f64 {
        if self.duration.is_some_and(|d| self.position + 3.0 >= d) {
            0.0
        } else {
            self.position
        }
    }

    fn entry(&self, server: &Server) -> Checked<Entry> {
        let url = url::Url::parse(&format!("{}{}", server.base, self.relative)).map_err(|_| ())?;
        if url.as_str().strip_prefix(server.base.as_str()) != Some(self.relative.as_str()) {
            return Err(());
        }
        // 复用传输层同源、路径、用户信息与长度检查，不发网络请求。
        let _ = server.request(reqwest::Method::GET, url.clone())?;
        let mime = [
            "mp4", "mov", "mkv", "webm", "avi", "ts", "mpg", "ogv", "flv", "wmv",
        ]
        .into_iter()
        .filter_map(video_type)
        .find(|m| *m == self.mime.as_str())
        .ok_or(())?;
        // 老记录只从已保存的固定直放路径恢复条目标识，不保存海报地址。
        let poster_id = match server.kind {
            Kind::Emby | Kind::Jellyfin => self
                .relative
                .split_once('?')
                .and_then(|(path, _)| path.strip_prefix("Videos/"))
                .and_then(|path| path.strip_suffix("/stream"))
                .and_then(|id| super::transport::identifier(id).ok())
                .map(str::to_owned),
            Kind::Plex => self.plex_key.clone().filter(|v| {
                !v.is_empty() && v.len() <= 20 && v.bytes().all(|b| b.is_ascii_digit())
            }),
            _ => None,
        };
        Ok(Entry {
            poster_id,
            title: server.title(&self.title)?,
            target: Target {
                url,
                mime: Some(mime),
            },
            details: ItemDetails::default(),
        })
    }
}

fn bound<'a>(vault: &'a mut Vault, conn: &Session) -> Checked<&'a mut Record> {
    let id = conn.saved_id.as_ref().ok_or(())?;
    vault
        .records
        .iter_mut()
        .find(|r| &r.id == id && r.matches(&conn.server))
        .ok_or(())
}

fn relative<'a>(conn: &'a Session, id: &str) -> Checked<(&'a str, &'static str)> {
    let file = conn.targets.get(id).ok_or(())?;
    let mime = file.mime.ok_or(())?;
    let path = file
        .url
        .as_str()
        .strip_prefix(conn.server.base.as_str())
        .ok_or(())?;
    let path = if matches!(conn.server.kind, Kind::Emby | Kind::Jellyfin) {
        path.rsplit_once("&PlaySessionId=").ok_or(())?.0
    } else {
        path
    };
    Ok((path, mime))
}

#[tauri::command]
pub(crate) async fn library_local_progress(
    app: AppHandle,
    session: String,
    id: String,
    position: f64,
    duration: Option<f64>,
) -> Result<(), String> {
    if !(0.0..31_536_000.0).contains(&position)
        || duration.is_some_and(|d| !d.is_finite() || d <= 0.0 || d > 31_536_000.0)
    {
        return Err(failed());
    }
    transaction(&app, |vault| {
        let all = sessions();
        let conn = all.get(&session).ok_or(())?;
        let record = bound(vault, conn)?;
        let (path, mime) = relative(conn, &id)?;
        if position == 0.0 {
            return Ok(());
        }
        let title = conn.titles.get(&id).ok_or(())?.clone();
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| ())?
            .as_millis() as u64;
        let old = record
            .recent
            .iter()
            .position(|w| w.relative == path)
            .map(|i| record.recent.remove(i));
        let duration = duration.or_else(|| old.and_then(|w| w.duration));
        record.recent.insert(
            0,
            Watch {
                plex_key: conn
                    .posters
                    .get(&id)
                    .filter(|_| conn.server.kind == Kind::Plex)
                    .cloned(),
                relative: path.to_owned(),
                mime: mime.to_owned(),
                title,
                position,
                duration,
                at,
            },
        );
        record.recent.truncate(100);
        drop(all);
        vault.commit(&app)
    })
}

#[tauri::command]
pub(crate) async fn library_local_resume(
    app: AppHandle,
    session: String,
    id: String,
) -> Result<Option<f64>, String> {
    transaction(&app, |vault| {
        let all = sessions();
        let conn = all.get(&session).ok_or(())?;
        let (path, _) = relative(conn, &id)?;
        Ok(bound(vault, conn)?
            .recent
            .iter()
            .find(|w| w.relative == path)
            .map(Watch::resume))
    })
}

#[derive(Serialize)]
pub(crate) struct Recent {
    #[serde(flatten)]
    item: LibraryItem,
    resume: f64,
    duration: Option<f64>,
    at: u64,
}

#[tauri::command]
pub(crate) async fn library_recent(app: AppHandle, session: String) -> Result<Vec<Recent>, String> {
    transaction(&app, |vault| {
        let mut all = sessions();
        let conn = all.get_mut(&session).ok_or(())?;
        let record = bound(vault, conn)?;
        let rows = record
            .recent
            .iter()
            .map(|w| w.entry(&conn.server))
            .collect::<Checked<Vec<_>>>()?;
        let page = conn.publish(rows, false)?;
        Ok(page
            .items
            .into_iter()
            .zip(&record.recent)
            .map(|(item, w)| Recent {
                item,
                resume: w.resume(),
                duration: w.duration,
                at: w.at,
            })
            .collect())
    })
}

#[tauri::command]
pub(crate) async fn library_recent_remove(
    app: AppHandle,
    session: String,
    id: Option<String>,
) -> Result<(), String> {
    transaction(&app, |vault| {
        let all = sessions();
        let conn = all.get(&session).ok_or(())?;
        let record = bound(vault, conn)?;
        if let Some(id) = id {
            let (path, _) = relative(conn, &id)?;
            record.recent.retain(|w| w.relative != path);
        } else {
            record.recent.clear();
        }
        drop(all);
        vault.commit(&app)
    })
}
