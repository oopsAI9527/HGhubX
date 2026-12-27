use super::{opaque, Checked, Kind, LibraryConfig};
use crate::{net_pool, network_policy};
use base64::{engine::general_purpose::STANDARD, Engine};
use percent_encoding::percent_decode_str;
use reqwest::header::{self, HeaderMap, HeaderValue};
use reqwest::{Client, Method, RequestBuilder, Response};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

pub(super) struct Server {
    pub base: Url,
    pub kind: Kind,
    pub user: Option<String>,
    client: Client,
    headers: HeaderMap,
    pub(super) secret: String,
    pub(super) own_login: bool,
    pub(super) retained: std::sync::atomic::AtomicBool,
    pub(super) device: String,
    pub(super) dav_user: Option<String>,
}

// 不走系统代理，解析器没有回退路径。原站共用连接时核准的地址，跨源媒体另行固定。
struct Pin {
    host: String,
    addresses: Vec<SocketAddr>,
}

impl reqwest::dns::Resolve for Pin {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let valid = name.as_str().eq_ignore_ascii_case(&self.host);
        let addresses = self.addresses.clone();
        Box::pin(async move {
            if !valid {
                let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
                return Err(Box::new(denied) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn sensitive(text: &str) -> Checked<HeaderValue> {
    let mut header = HeaderValue::from_str(text).map_err(|_| ())?;
    header.set_sensitive(true);
    Ok(header)
}

pub(super) fn identifier(value: &str) -> Checked<&str> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(());
    }
    Ok(value)
}

fn required(value: Option<String>) -> Checked<String> {
    value
        .filter(|s| !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control))
        .ok_or(())
}

fn auth_header(kind: Kind) -> &'static str {
    if kind == Kind::Emby {
        "x-emby-authorization"
    } else {
        "authorization"
    }
}

fn auth(config: LibraryConfig, device: &str) -> Checked<(HeaderMap, Option<String>, String)> {
    let mut headers = HeaderMap::new();
    let version = env!("CARGO_PKG_VERSION");

    let mut user = None;
    let secret = match config.kind {
        Kind::WebDav => {
            let username = required(config.username)?;
            let password = required(config.password)?;
            if username.contains(':') {
                return Err(());
            }
            let encoded = STANDARD.encode(format!("{username}:{password}"));
            headers.insert(
                header::AUTHORIZATION,
                sensitive(&format!("Basic {encoded}"))?,
            );
            password
        }
        Kind::Plex => {
            let token = required(config.token)?;
            headers.insert("x-plex-token", sensitive(&token)?);
            headers.insert("x-plex-client-identifier", sensitive(&device)?);
            headers.insert("x-plex-product", HeaderValue::from_static("HGhubX"));
            headers.insert("x-plex-version", HeaderValue::from_static(version));
            token
        }
        Kind::Emby | Kind::Jellyfin => {
            let token = required(config.token)?;
            let id = required(config.user_id)?;
            identifier(&id)?;
            let client = format!(
                r#"Client="HGhubX", Device="HGhubX", DeviceId="{device}", Version="{version}""#
            );
            let value = if config.kind == Kind::Emby {
                headers.insert("x-emby-token", sensitive(&token)?);
                format!(r#"Emby UserId="{id}", {client}"#)
            } else {
                if token.contains(['"', '\\', ',']) {
                    return Err(());
                }
                format!(r#"MediaBrowser {client}, Token="{token}""#)
            };
            headers.insert(auth_header(config.kind), sensitive(&value)?);
            user = Some(id);
            token
        }
    };
    Ok((headers, user, secret))
}

pub(super) async fn pinned_client(url: &Url) -> Checked<Client> {
    let pin = Pin {
        host: url.host_str().ok_or(())?.to_owned(),
        addresses: network_policy::resolve_target(url, true)
            .await
            .map_err(|_| ())?,
    };
    let builder = Client::builder()
        .tls_backend_preconfigured(net_pool::rustls_client_config().map_err(|_| ())?)
        .https_only(true)
        .no_proxy()
        .dns_resolver(Arc::new(pin))
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .no_gzip()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(22));
    net_pool::apply_transport_defaults(builder)
        .build()
        .map_err(|_| ())
}

impl Server {
    pub async fn connect(mut config: LibraryConfig, device: Option<String>) -> Checked<Self> {
        let kind = config.kind;
        if config.url.len() > 4096 || config.url.contains('\\') {
            return Err(());
        }
        let mut base = network_policy::parse_target_with_mode(&config.url, true).map_err(|_| ())?;
        if base.scheme() != "https"
            || base.query().is_some()
            || base.fragment().is_some()
            || base.port() == Some(0)
        {
            return Err(());
        }
        if !base.path().ends_with('/') {
            base.path_segments_mut().map_err(|_| ())?.push("");
        }
        if kind == Kind::Emby && !base.path().to_ascii_lowercase().ends_with("/emby/") {
            base = base.join("emby/").map_err(|_| ())?;
        }
        let device = match device {
            Some(id) => id,
            None => opaque()?,
        };
        let client = pinned_client(&base).await?;
        // Only a fixed endpoint on the pinned, redirect-free client may receive
        // the password. Only the issued token can be retained after explicit save.
        let own_login = matches!(kind, Kind::Emby | Kind::Jellyfin)
            && config.token.as_deref().unwrap_or_default().is_empty();
        if own_login {
            let username = required(config.username.take())?;
            let password = required(config.password.take())?;
            let scheme = if kind == Kind::Emby {
                "Emby"
            } else {
                "MediaBrowser"
            };
            let login_header = format!(
                r#"{scheme} Client="HGhubX", Device="HGhubX", DeviceId="{device}", Version="{}""#,
                env!("CARGO_PKG_VERSION")
            );
            let target = base.join("Users/AuthenticateByName").map_err(|_| ())?;
            let response = client
                .post(target)
                .header(auth_header(kind), sensitive(&login_header)?)
                .header(header::ACCEPT, "application/json")
                .header(header::ACCEPT_ENCODING, "identity")
                .header(header::CONTENT_TYPE, "application/json")
                .body(serde_json::json!({"Username":username,"Pw":password}).to_string())
                .send()
                .await
                .map_err(|_| ())?;
            if !response.status().is_success() {
                return Err(());
            }
            let result: serde_json::Value =
                serde_json::from_slice(&read(response, 1024 * 1024, false).await?)
                    .map_err(|_| ())?;
            config.token = Some(result["AccessToken"].as_str().ok_or(())?.to_owned());
            config.user_id = Some(result["User"]["Id"].as_str().ok_or(())?.to_owned());
        }
        let dav_user = if kind == Kind::WebDav {
            config.username.clone()
        } else {
            None
        };
        let (headers, user, secret) = auth(config, &device)?;
        Ok(Self {
            own_login,
            device,
            dav_user,
            retained: std::sync::atomic::AtomicBool::new(false),
            base,
            kind,
            user,
            client,
            headers,
            secret,
        })
    }

    pub fn request(&self, method: Method, url: Url) -> Checked<RequestBuilder> {
        if url.origin() != self.base.origin()
            || !url.path().starts_with(self.base.path())
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.as_str().len() > 8192
        {
            return Err(());
        }
        Ok(self
            .client
            .request(method, url)
            .headers(self.headers.clone())
            .header(header::ACCEPT_ENCODING, "identity"))
    }

    pub(super) async fn media_get(&self, url: Url, range: &str) -> Checked<Response> {
        const MAX_REDIRECTS: usize = 5;
        let mut request = self.request(Method::GET, url)?;
        let mut authenticated = true;
        for hop in 0..=MAX_REDIRECTS {
            let response = request
                .header(header::RANGE, range)
                .send()
                .await
                .map_err(|_| ())?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == MAX_REDIRECTS {
                return Err(());
            }
            let locations = response.headers().get_all(header::LOCATION);
            let mut values = locations.iter();
            let location = values.next().ok_or(())?.to_str().map_err(|_| ())?;
            if values.next().is_some()
                || location.trim().is_empty()
                || location.len() > 8192
                || location.contains('\\')
                || location.chars().any(char::is_control)
            {
                return Err(());
            }
            let next = network_policy::redirect_target_with_mode(response.url(), location, true)
                .map_err(|_| ())?;
            if next.scheme() != "https"
                || next.port() == Some(0)
                || next.fragment().is_some()
                || next.as_str().len() > 8192
            {
                return Err(());
            }
            drop(response);

            // 一旦离开原站授权路径，后续即使跳回也只构造匿名请求。
            let original = next.origin() == self.base.origin();
            // 代理可能二次解码路径。含编码分隔符或嵌套转义时不再附带认证头。
            let path = next.path().to_ascii_lowercase();
            authenticated &= original
                && next.path().starts_with(self.base.path())
                && !["%2f", "%5c", "%25", "%00"]
                    .iter()
                    .any(|part| path.contains(*part));
            request = if authenticated {
                self.request(Method::GET, next)?
            } else {
                let client = if original {
                    self.client.clone()
                } else {
                    pinned_client(&next).await?
                };
                client.get(next).header(header::ACCEPT_ENCODING, "identity")
            };
        }
        Err(())
    }

    pub fn title(&self, raw: &str) -> Checked<String> {
        let raw = raw.trim();
        if raw.is_empty() || raw.len() > 2048 {
            return Err(());
        }
        let decoded = percent_decode_str(raw).decode_utf8_lossy();
        if raw.chars().any(char::is_control)
            || decoded.contains("://")
            || decoded.starts_with("//")
            || decoded.contains(self.base.host_str().ok_or(())?)
            || decoded.as_ref() == self.secret.as_str()
            || (self.secret.len() >= 4 && decoded.contains(self.secret.as_str()))
        {
            return Ok("…".to_owned());
        }
        Ok(raw.to_owned())
    }
}

pub(super) async fn read(mut response: Response, limit: usize, media: bool) -> Checked<Vec<u8>> {
    if response
        .headers()
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err(());
    }
    let size = response.content_length();
    if size.is_some_and(|n| n > limit as u64) {
        return Err(());
    }
    let mut data = Vec::with_capacity(size.unwrap_or(0) as usize);
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if chunk.len() > limit - data.len() {
            return Err(());
        }
        if media {
            crate::media_stats::record_rx(chunk.len() as u64);
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() || size.is_some_and(|n| n != data.len() as u64) {
        return Err(());
    }
    Ok(data)
}

// Never log out a caller-supplied token. Best effort for logins created here,
// including connections whose first directory request failed.
impl Drop for Server {
    fn drop(&mut self) {
        if !self.own_login || self.retained.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Ok(url) = self.base.join("Sessions/Logout") else {
            return;
        };
        let Ok(request) = self.request(Method::POST, url) else {
            return;
        };
        runtime.spawn(async move {
            let _ = request.timeout(Duration::from_secs(4)).send().await;
        });
    }
}
