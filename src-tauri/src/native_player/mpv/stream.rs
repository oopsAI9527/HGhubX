//! capability 由父模块签发并核对归属。libmpv 只收到固定私有流名，永远看不到
//! 地址、查询串和凭据。回调不触碰播放器锁，不调用 mpv API。

use super::ffi::{Api, Ptr};
use reqwest::{header, Client, StatusCode, Url};
use std::ffi::{c_char, c_int, CStr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::Handle;
use tokio::sync::Notify;

pub(super) const NAME: &CStr = c"hgmpv://video.mp4";
const WINDOW: u64 = 512 * 1024;

#[repr(C)]
pub(super) struct StreamInfo {
    cookie: Ptr,
    read: unsafe extern "C" fn(Ptr, *mut c_char, u64) -> i64,
    seek: unsafe extern "C" fn(Ptr, i64) -> i64,
    size: unsafe extern "C" fn(Ptr) -> i64,
    close: unsafe extern "C" fn(Ptr),
    cancel: unsafe extern "C" fn(Ptr),
}

fn lower_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn media_url(session: &str, raw: &str, runtime: &Handle) -> Result<Url, ()> {
    if !lower_hex(session, 32) || raw.len() > 160 {
        return Err(());
    }
    let url = Url::parse(raw).map_err(|_| ())?;
    let port = url.port().filter(|p| *p != 0).ok_or(())?;
    let cap = url
        .path()
        .strip_prefix('/')
        .and_then(|s| s.strip_suffix("/seg"))
        .ok_or(())?;
    // 逐字节核对原串和当前进程的监听端点；不能只凭看起来像随机值就信任端口。
    let origin = format!("http://127.0.0.1:{port}/{cap}");
    if !lower_hex(cap, 64)
        || raw != format!("{origin}/seg?native={session}")
        || runtime
            .block_on(crate::ios_media_http::origin())
            .map_err(|_| ())?
            != origin
    {
        return Err(());
    }
    Ok(url)
}

#[derive(Default)]
struct Cursor {
    pos: u64,
    total: u64,
    start: u64,
    bytes: Vec<u8>,
}

pub(super) struct Source {
    pub(super) matroska: bool,
    client: Client,
    url: Url,
    runtime: Handle,
    cursor: Mutex<Cursor>,
    opened: AtomicBool,
    stopped: AtomicBool,
    wake: Notify,
    failed: AtomicBool,
}

impl Source {
    pub(super) fn new(session: &str, raw: &str) -> Result<Arc<Self>, ()> {
        let runtime = Handle::try_current().map_err(|_| ())?;
        let url = media_url(session, raw, &runtime)?;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd()
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(25))
            .build()
            .map_err(|_| ())?;
        let matroska = crate::native_player::lease_query(session)
            .and_then(|q| crate::library::file_type(q.strip_prefix("library=")?))
            .is_some_and(|mime| matches!(mime, "video/x-matroska" | "video/webm"));
        Ok(Arc::new(Self {
            matroska,
            client,
            url,
            runtime,
            cursor: Mutex::default(),
            opened: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            wake: Notify::new(),
            failed: AtomicBool::new(false),
        }))
    }

    // SAFETY: 调用方持有该 Arc 到 mpv_terminate_destroy 返回。每个 core 仅注册一次。
    pub(super) unsafe fn register(self: &Arc<Self>, api: &Api, core: Ptr) -> Result<(), ()> {
        let data = Arc::as_ptr(self).cast_mut().cast();
        let result = unsafe { (api.register)(core, c"hgmpv".as_ptr(), data, open) };
        (result >= 0).then_some(()).ok_or(())
    }

    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.wake.notify_one();
    }

    pub(super) fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    async fn window(&self, start: u64, known: u64) -> Result<(u64, Vec<u8>), ()> {
        let last = start + WINDOW - 1;
        let mut res = self
            .client
            .get(self.url.clone())
            .header(header::RANGE, format!("bytes={start}-{last}"))
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| ())?;
        // 本地 /seg 可按实际文件边界缩短范围；拒绝清单整包、重定向和越界响应。
        if res.status() != StatusCode::PARTIAL_CONTENT {
            return Err(());
        }
        let range = res
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("bytes "))
            .ok_or(())?;
        let (bounds, total) = range.split_once('/').ok_or(())?;
        let (first, end) = bounds.split_once('-').ok_or(())?;
        let total = total.parse::<u64>().map_err(|_| ())?;
        let end = end.parse::<u64>().map_err(|_| ())?;
        if first.parse::<u64>() != Ok(start)
            || !(start..=last).contains(&end)
            || end >= total
            || total > i64::MAX as u64
            || (known != 0 && total != known)
        {
            return Err(());
        }
        let len = (end - start + 1) as usize;
        let mut data = Vec::with_capacity(len);
        while let Some(chunk) = res.chunk().await.map_err(|_| ())? {
            if chunk.len() > len - data.len() {
                return Err(());
            }
            data.extend_from_slice(&chunk);
        }
        let header_ok = start != 0
            || if self.matroska {
                data.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
            } else {
                data.get(4..8) == Some(b"ftyp")
            };
        if data.len() != len || !header_ok {
            return Err(());
        }
        Ok((total, data))
    }

    fn fill(&self, cursor: &mut Cursor) -> Result<(), ()> {
        // 只在 mpv 的流线程等待；关闭时能中断首包和后续窗口，不阻塞销毁。
        let result = self.runtime.block_on(async {
            if self.stopped.load(Ordering::Acquire) {
                return Err(());
            }
            tokio::select! {
                _ = self.wake.notified() => Err(()),
                result = self.window(cursor.pos, cursor.total) => result,
            }
        });
        let (total, bytes) = result.inspect_err(|_| self.failed.store(true, Ordering::Release))?;
        cursor.start = cursor.pos;
        cursor.total = total;
        cursor.bytes = bytes;
        Ok(())
    }
}

// SAFETY: user_data 和 cookie 都借用同一个 Arc 分配，不移交所有权。只有一个
// 流可打开；取消回调可能并发执行，因此只通过原子量和 Notify 操作，不借用游标。
unsafe extern "C" fn open(data: Ptr, name: *mut c_char, info: *mut StreamInfo) -> c_int {
    const LOADING_FAILED: c_int = -13;
    let src = unsafe { &*data.cast::<Source>() };
    if unsafe { CStr::from_ptr(name) } != NAME || src.opened.swap(true, Ordering::AcqRel) {
        return LOADING_FAILED;
    }
    let Ok(mut cursor) = src.cursor.lock() else {
        return LOADING_FAILED;
    };
    if src.fill(&mut cursor).is_err() {
        return LOADING_FAILED;
    }
    unsafe {
        info.write(StreamInfo {
            cookie: data,
            read,
            seek,
            size,
            close,
            cancel,
        })
    };
    0
}

unsafe extern "C" fn read(data: Ptr, out: *mut c_char, count: u64) -> i64 {
    let src = unsafe { &*data.cast::<Source>() };
    let Ok(mut c) = src.cursor.lock() else {
        return -1;
    };
    if src.stopped.load(Ordering::Acquire) || src.failed() {
        return -1;
    }
    if c.pos >= c.total || count == 0 {
        return 0;
    }
    if (c.pos < c.start || c.pos - c.start >= c.bytes.len() as u64) && src.fill(&mut c).is_err() {
        return -1;
    }
    let index = (c.pos - c.start) as usize;
    let n = count.min((c.bytes.len() - index) as u64) as usize;
    // SAFETY: libmpv 提供可写 count 字节；源窗口独占且 n 不超过剩余长度。
    unsafe { std::ptr::copy_nonoverlapping(c.bytes.as_ptr().add(index), out.cast(), n) };
    c.pos += n as u64;
    n as i64
}

unsafe extern "C" fn seek(data: Ptr, offset: i64) -> i64 {
    let src = unsafe { &*data.cast::<Source>() };
    let Ok(mut c) = src.cursor.lock() else {
        return -20;
    };
    if offset < 0 || offset as u64 > c.total {
        return -20;
    }
    c.pos = offset as u64;
    offset
}

unsafe extern "C" fn size(data: Ptr) -> i64 {
    let src = unsafe { &*data.cast::<Source>() };
    src.cursor.lock().map_or(-18, |c| c.total as i64)
}

unsafe extern "C" fn close(_: Ptr) {
    // cookie 的所有者是会话，销毁顺序见 Player::drop。
}

unsafe extern "C" fn cancel(data: Ptr) {
    unsafe { &*data.cast::<Source>() }.stop();
}
