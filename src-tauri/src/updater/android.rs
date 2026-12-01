//! Trust boundary for the standard Android installer. The WebView only
//! supplies the tag it showed the user, never download or integrity metadata.

use super::{
    is_newer, parse_sha256_digest, stable_version, standard_release_version, standard_version, stream_apk, ApkTransfer,
    DownloadControl, MAX_APK_BYTES, REPO,
};
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::Manager;
use url::Url;

const APK_FILE: &str = "hghubx-android-update.apk";
const APK_PART: &str = "hghubx-android-update.apk.part";
const CATALOG_HOST: &str = "api.github.com";
const RELEASE_HOST: &str = "github.com";
const STANDARD_ID: &str = "com.hghubx.app";

static DOWNLOAD: Lazy<DownloadControl> = Lazy::new(DownloadControl::new);
static SINGLE_DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
// Cancellation/cache cleanup and atomic promotion must not interleave.
static PUBLISH_LOCK: Mutex<()> = Mutex::new(());

struct OfficialAsset {
    url: Url,
    size: u64,
    sha256: String,
}

struct PartialApk(PathBuf);

impl Drop for PartialApk {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn abi() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "arm" => Some("arm"),
        "aarch64" => Some("arm64"),
        "x86_64" => Some("x86_64"),
        _ => None,
    }
}

pub(super) fn asset_rank(name: &str) -> u8 {
    let parts = name.strip_prefix("HGhubX_").and_then(|name| name.strip_suffix(".apk"))
        .and_then(|name| name.split_once('_'));
    if parts.is_some_and(|(version, suffix)| standard_version(version) && abi() == Some(suffix)) {
        3
    } else {
        0
    }
}

async fn get_once(target: &Url, timeout: Duration, accept: &str, public_dns: bool) -> Result<reqwest::Response, String> {
    // The shared client resolves/pins each host and never follows redirects implicitly.
    let (pinned, client) = crate::net::client_for_dns(target.as_str(), public_dns).await?;
    client.get(pinned).timeout(timeout).header("Accept", accept).send().await
        .map_err(|err| crate::net::err_text(&err))
}

async fn get_official(target: &Url, timeout: Duration, accept: &str) -> Result<reqwest::Response, String> {
    match get_once(target, timeout, accept, false).await {
        Err(error) if !crate::net::proxy_active(target) && crate::media_dns::eligible(target, &error) =>
            get_once(target, timeout, accept, true).await,
        result => result,
    }
}

async fn latest_asset(expected_tag: &str) -> Result<OfficialAsset, String> {
    let arch = abi().ok_or("当前设备架构不支持应用内下载更新")?;
    let metadata_url = Url::parse(&format!("https://{CATALOG_HOST}/repos/{REPO}/releases/latest"))
        .expect("official release API URL");
    let response = get_official(&metadata_url, Duration::from_secs(12), "application/vnd.github+json").await?;
    if !response.status().is_success() {
        return Err(format!("GitHub 返回 HTTP {}", response.status().as_u16()));
    }
    let release: Value = response.json().await.map_err(|err| crate::net::err_text(&err))?;
    let version = standard_release_version(&release)
        .filter(|version| stable_version(version)).ok_or("仅支持下载安装正式版")?;
    let tag = release.get("tag_name").and_then(Value::as_str).ok_or("更新版本标签缺失")?;
    if tag != expected_tag {
        return Err("最新版本已变化，请重新检查更新".into());
    }
    if !is_newer(version, env!("CARGO_PKG_VERSION")) {
        return Err("当前已是最新版本".into());
    }

    let name = format!("HGhubX_{version}_{arch}.apk");
    let canonical = format!("https://{RELEASE_HOST}/{REPO}/releases/download/{tag}/{name}");
    let asset = release.get("assets").and_then(Value::as_array)
        .and_then(|assets| assets.iter().find(|asset| asset.get("name").and_then(Value::as_str) == Some(name.as_str())))
        .ok_or("此版本没有适用于当前设备的安装包")?;
    if asset.get("browser_download_url").and_then(Value::as_str) != Some(canonical.as_str()) {
        return Err("更新包地址不属于本仓库 Release 资产".into());
    }
    let size = asset.get("size").and_then(Value::as_u64).filter(|size| (1..=MAX_APK_BYTES).contains(size))
        .ok_or("安装包大小缺失或无效")?;
    let sha256 = asset.get("digest").and_then(Value::as_str).and_then(parse_sha256_digest)
        .ok_or("安装包校验摘要缺失或无效")?;
    let url = Url::parse(&canonical).map_err(|_| "更新包地址无效")?;
    Ok(OfficialAsset { url, size, sha256 })
}

async fn fetch_apk(url: Url) -> Result<reqwest::Response, String> {
    let mut target = url;
    for hop in 0..=5 {
        let response = get_official(&target, Duration::from_secs(300), "application/octet-stream").await?;
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(response);
        }
        if hop == 5 {
            return Err("重定向次数超过限制".into());
        }
        let location = response.headers().get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok()).ok_or("重定向缺少有效 Location")?;
        let next = crate::network_policy::redirect_target(&target, location)?;
        if next.scheme() != "https" || next.port().is_some() || next.fragment().is_some()
            || !matches!(next.host_str(), Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com"))
        {
            return Err("仅允许跳转到官方 GitHub 安装包下载地址".into());
        }
        target = next;
    }
    unreachable!("redirect loop returns after the final hop")
}

pub(super) fn cancel() {
    let _guard = PUBLISH_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    DOWNLOAD.begin();
}

pub(super) fn cleanup(cache_dir: &std::path::Path) {
    let _guard = PUBLISH_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    DOWNLOAD.begin();
    let _ = std::fs::remove_dir_all(cache_dir.join("updates"));
}

pub(super) async fn download(
    app: &tauri::AppHandle,
    expected_tag: &str,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value, String> {
    if app.config().identifier != STANDARD_ID {
        return Err("仅安卓标准版支持应用内下载更新".into());
    }
    let _download = SINGLE_DOWNLOAD.try_lock().map_err(|_| "已有更新包正在下载")?;
    let seq = DOWNLOAD.begin();
    let pending = ApkTransfer {
        control: &DOWNLOAD, seq, source: RELEASE_HOST, attempt: 1, total_attempts: 1,
        expected_size: None, expected_sha256: None, on_progress: &on_progress,
    };
    pending.progress("connecting", 0, None, Some(0));
    let asset = tokio::select! {
        _ = DOWNLOAD.cancelled(seq) => return Err("下载已取消".into()),
        result = tokio::time::timeout(Duration::from_secs(12), latest_asset(expected_tag)) => {
            result.map_err(|_| "连接超时".to_string())??
        }
    };
    let transfer = ApkTransfer { expected_size: Some(asset.size), expected_sha256: Some(&asset.sha256), ..pending };
    let cache = app.path().app_cache_dir().map_err(|_| "无法获取应用缓存目录")?;
    let dir = cache.join("updates");
    {
        let _guard = PUBLISH_LOCK.lock().map_err(|_| "更新缓存不可用")?;
        DOWNLOAD.ensure_active(seq)?;
        std::fs::create_dir_all(&dir).map_err(|_| "无法创建更新缓存目录")?;
    }
    let part = PartialApk(dir.join(APK_PART));
    let response = transfer.connect(fetch_apk(asset.url)).await?;
    let (bytes, sha256) = stream_apk(&transfer, response, &part.0, "写入更新包失败（请检查设备存储空间）").await?;
    {
        let _guard = PUBLISH_LOCK.lock().map_err(|_| "更新缓存不可用")?;
        DOWNLOAD.ensure_active(seq)?;
        std::fs::rename(&part.0, dir.join(APK_FILE)).map_err(|_| "准备安装包文件失败")?;
    }
    transfer.progress("ready", bytes, Some(bytes), Some(100));
    Ok(json!({"ok": true, "size": bytes, "sha256": sha256, "source": RELEASE_HOST}))
}
