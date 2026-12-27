//! 桌面单会话控制面。只从父模块的阻塞任务调用，锁不进入渲染和读流回调。
mod ffi;
mod render;
mod stream;

use ffi::{Api, Ptr};
use render::Renderer;
use serde_json::{json, Value};
use std::ffi::{c_int, CStr, CString};
use std::ptr;
use std::sync::{Arc, Mutex};
use stream::Source;

static ACTIVE: Mutex<Option<Player>> = Mutex::new(None);

pub(super) fn dispatch(
    session: &str,
    action: &str,
    url: Option<&str>,
    value: f64,
) -> Result<Value, ()> {
    let mut active = ACTIVE.lock().map_err(|_| ())?;
    if action == "close" {
        if active.as_ref().is_some_and(|p| p.session == session) {
            active.take();
        }
        return Ok(Value::Null);
    }
    if action == "open" {
        // 父模块先撤销旧租约并关闭旧实例；迟到的 open 不得替换在播实例。
        if active.is_some() {
            return Err(());
        }
        *active = Some(Player::open(session, url.ok_or(())?)?);
        return Ok(Value::Null);
    }

    let p = active.as_mut().filter(|p| p.session == session).ok_or(())?;
    p.events();
    if action == "status" {
        return Ok(p.status());
    }
    if p.error {
        return Err(());
    }
    match action {
        "tracks" if p.loaded => return p.tracks(),
        "audio" | "subtitle" if p.loaded => p.select_track(action, value)?,
        "play" => {
            if p.flag(c"eof-reached") == Some(true) {
                p.seek(0.0)?;
            }
            p.pause(false)?;
        }
        "pause" => p.pause(true)?,
        "seek" if (0.0..=31_536_000.0).contains(&value) => p.seek(value)?,
        "volume" if (0.0..=1.0).contains(&value) => p.set_number(c"volume", value * 100.0)?,
        "rate" if (0.1..=8.0).contains(&value) => p.set_number(c"speed", value)?,
        _ => return Err(()),
    }
    Ok(Value::Null)
}

pub(super) fn frame(session: &str, width: u32, height: u32) -> Result<Vec<u8>, ()> {
    let active = ACTIVE.lock().map_err(|_| ())?;
    let p = active.as_ref().filter(|p| p.session == session).ok_or(())?;
    if p.error || p.source.failed() {
        return Err(());
    }
    p.renderer.as_ref().ok_or(())?.take(width, height)
}

struct Player {
    session: String,
    api: &'static Api,
    core: Ptr,
    source: Arc<Source>,
    renderer: Option<Renderer>,
    loaded: bool,
    error: bool,
}

// SAFETY: libmpv 2 的客户端可跨线程使用；仅移交独占句柄，所有访问经 ACTIVE
// 串行化。流回调只借用 Source；渲染线程独占另一个软件渲染上下文。
unsafe impl Send for Player {}

impl Drop for Player {
    fn drop(&mut self) {
        self.source.stop();
        // 先停止渲染并释放上下文，之后终止唯一客户端，等待读流回调全部退出。
        drop(self.renderer.take());
        unsafe { (self.api.terminate)(self.core) };
    }
}

impl Player {
    fn open(session: &str, url: &str) -> Result<Self, ()> {
        let source = Source::new(session, url)?;
        let api = ffi::api()?;
        let core = unsafe { (api.create)() };
        if core.is_null() {
            return Err(());
        }
        let mut player = Self {
            session: session.to_owned(),
            api,
            core,
            source,
            renderer: None,
            loaded: false,
            error: false,
        };
        player.configure()?;
        // SAFETY: 句柄非空，初始化仅一次。后续所有失败路径也按 Drop 顺序清理。
        unsafe {
            success((api.init)(core))?;
            player.source.register(api, core)?;
            player.renderer = Some(Renderer::start(api, core)?);
        }
        player.command(c"loadfile", stream::NAME, c"replace")?;
        Ok(player)
    }

    fn configure(&self) -> Result<(), ()> {
        // 只允许已知的文件容器，流回调另核文件头，禁止外部资源。
        let (container, options) = if self.source.matroska {
            (c"matroska", c"protocol_whitelist=hgdisabled")
        } else {
            (
                c"mov",
                c"protocol_whitelist=hgdisabled,enable_drefs=0,use_absolute_path=0",
            )
        };
        for (name, value) in [
            (c"config", c"no"),
            (c"use-filedir-conf", c"no"),
            (c"terminal", c"no"),
            (c"msg-level", c"all=no"),
            (c"input-default-bindings", c"no"),
            (c"input-vo-keyboard", c"no"),
            (c"resume-playback", c"no"),
            (c"save-position-on-quit", c"no"),
            (c"autoload-files", c"no"),
            (c"sub-auto", c"no"),
            (c"audio-file-auto", c"no"),
            (c"sid", c"no"),
            (c"secondary-sid", c"no"),
            // sid 默认关闭；选择内嵌轨后由软件 VO 合成字幕。
            (c"sub-visibility", c"yes"),
            (c"embeddedfonts", c"no"),
            (c"audio-display", c"no"),
            (c"access-references", c"no"),
            (c"ordered-chapters", c"no"),
            (c"demuxer", c"+lavf"),
            (c"demuxer-lavf-format", container),
            (c"demuxer-lavf-o", options),
            (c"vo", c"libmpv"),
            (c"hwdec", c"no"),
            (c"osd-level", c"0"),
            (c"keep-open", c"yes"),
            (c"keep-open-pause", c"yes"),
            (c"pause", c"yes"),
        ] {
            // SAFETY: 初始化前设置固定、以 NUL 结束的字符串，关键选项失败即退出。
            success(unsafe { (self.api.option)(self.core, name.as_ptr(), value.as_ptr()) })?;
        }
        // 无脚本支持的构建没有这些开关；仅容忍 OPTION_NOT_FOUND。
        for name in [
            c"load-scripts",
            c"ytdl",
            c"osc",
            c"load-stats-overlay",
            c"load-console",
            c"load-auto-profiles",
            c"load-select",
            c"load-positioning",
            c"load-commands",
            c"load-context-menu",
            c"cover-art-auto",
            c"load-unsafe-playlists",
        ] {
            let code = unsafe { (self.api.option)(self.core, name.as_ptr(), c"no".as_ptr()) };
            if code != -5 {
                success(code)?;
            }
        }
        Ok(())
    }

    fn command(&self, command: &CStr, arg: &CStr, mode: &CStr) -> Result<(), ()> {
        let args = [command.as_ptr(), arg.as_ptr(), mode.as_ptr(), ptr::null()];
        // SAFETY: 指针数组以空指针结束，调用同步复制参数，不经命令行解析。
        success(unsafe { (self.api.command)(self.core, args.as_ptr()) })
    }

    fn seek(&self, seconds: f64) -> Result<(), ()> {
        let limit = self.number(c"duration").filter(|d| *d > 0.15);
        let target = limit.map_or(seconds, |d| seconds.min(d - 0.15));
        let arg = CString::new(format!("{target:.6}")).map_err(|_| ())?;
        // 不切换 pause 属性，保留调用方暂停意图。
        self.command(c"seek", &arg, c"absolute+exact")
    }

    // SAFETY: FLAG 使用 C int，DOUBLE 使用 f64；栈上值覆盖整个同步调用。
    fn pause(&self, paused: bool) -> Result<(), ()> {
        let mut value = c_int::from(paused);
        success(unsafe {
            (self.api.set)(
                self.core,
                c"pause".as_ptr(),
                ffi::FLAG,
                ptr::from_mut(&mut value).cast(),
            )
        })
    }

    fn set_number(&self, name: &CStr, mut value: f64) -> Result<(), ()> {
        success(unsafe {
            (self.api.set)(
                self.core,
                name.as_ptr(),
                ffi::DOUBLE,
                ptr::from_mut(&mut value).cast(),
            )
        })
    }

    fn number(&self, name: &CStr) -> Option<f64> {
        let mut value = 0.0_f64;
        let code = unsafe {
            (self.api.get)(
                self.core,
                name.as_ptr(),
                ffi::DOUBLE,
                ptr::from_mut(&mut value).cast(),
            )
        };
        (code >= 0 && value.is_finite() && value >= 0.0).then_some(value)
    }

    fn flag(&self, name: &CStr) -> Option<bool> {
        let mut value: c_int = 0;
        let code = unsafe {
            (self.api.get)(
                self.core,
                name.as_ptr(),
                ffi::FLAG,
                ptr::from_mut(&mut value).cast(),
            )
        };
        (code >= 0).then_some(value != 0)
    }

    fn text(&self, name: &CStr) -> Option<String> {
        // SAFETY: 返回值由 libmpv 分配；只复制有界内容，再用同一动态库释放。
        unsafe {
            let raw = (self.api.get_string)(self.core, name.as_ptr());
            if raw.is_null() {
                return None;
            }
            let bytes = CStr::from_ptr(raw).to_bytes();
            let text = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]).into_owned();
            (self.api.free)(raw.cast());
            Some(text)
        }
    }

    // 列表和选择共用同一过滤条件。属性路径只由本地索引和固定字段构造。
    fn embedded_tracks(&self) -> Result<Vec<(usize, String, i32)>, ()> {
        let count = self.number(c"track-list/count").ok_or(())? as usize;
        let mut tracks = Vec::new();
        for i in 0..count.min(256) {
            let field = |key| property("track-list", i, key);
            let Some(kind) = self.text(&field("type")?) else {
                continue;
            };
            if !matches!(kind.as_str(), "audio" | "sub")
                || self.flag(&field("external")?) != Some(false)
            {
                continue;
            }
            if let Some(id) = self.text(&field("id")?).and_then(|s| s.parse::<i32>().ok()) {
                if id > 0 {
                    tracks.push((i, kind, id));
                }
            }
        }
        Ok(tracks)
    }

    fn tracks(&self) -> Result<Value, ()> {
        let mut audio = Vec::new();
        let mut subtitles = Vec::new();
        for (i, kind, id) in self.embedded_tracks()? {
            let field = |key| property("track-list", i, key);
            let track = json!({
                "id": id,
                "title": self.text(&field("title")?).unwrap_or_default(),
                "language": self.text(&field("lang")?).unwrap_or_default(),
                "selected": self.flag(&field("selected")?).unwrap_or(false),
            });
            if kind == "audio" {
                audio.push(track);
            } else {
                subtitles.push(track);
            }
        }
        let mut chapters = Vec::new();
        let count = self.number(c"chapter-list/count").unwrap_or_default() as usize;
        for i in 0..count.min(1024) {
            // chapter-list 的 time 已是秒；number 同时过滤负值和非有限值。
            if let Some(time) = self.number(&property("chapter-list", i, "time")?) {
                let title = self.text(&property("chapter-list", i, "title")?).unwrap_or_default();
                chapters.push(json!({ "title": title, "time": time }));
            }
        }
        Ok(json!({ "audio": audio, "subtitles": subtitles, "chapters": chapters }))
    }

    fn select_track(&self, action: &str, value: f64) -> Result<(), ()> {
        let (kind, name) = match action {
            "audio" => ("audio", c"aid"),
            "subtitle" => ("sub", c"sid"),
            _ => return Err(()),
        };
        let selection = if kind == "sub" && value == -1.0 {
            c"no".to_owned()
        } else {
            let (_, _, id) = self
                .embedded_tracks()?
                .into_iter()
                .find(|(_, ty, id)| ty == kind && f64::from(*id) == value)
                .ok_or(())?;
            CString::new(id.to_string()).map_err(|_| ())?
        };
        // SAFETY: 同步设置固定属性，只传已核实的轨道编号或 no，不解析路径或命令。
        success(unsafe { (self.api.set_string)(self.core, name.as_ptr(), selection.as_ptr()) })
    }

    fn events(&mut self) {
        let was_error = self.error;
        self.error |= self.source.failed() || self.renderer.as_ref().is_none_or(Renderer::failed);
        loop {
            // SAFETY: 唯一消费者。事件及 data 只读到下一次 wait_event 之前。
            let Some(event) = (unsafe { (self.api.wait)(self.core, 0.0).as_ref() }) else {
                self.error = true;
                break;
            };
            match event.id {
                0 => break,
                1 | 24 => self.error = true, // SHUTDOWN / QUEUE_OVERFLOW
                7 => {
                    // END_FILE 的首字段是 reason。keep-open 的正常结束由
                    // eof-reached 报告；实际卸载、重定向或加载失败均非可续播状态。
                    self.loaded = false;
                    let reason = unsafe { event.data.cast::<c_int>().as_ref() }.copied();
                    self.error |= reason != Some(0);
                }
                8 => self.loaded = true, // FILE_LOADED
                21 if self.loaded => {
                    // PLAYBACK_RESTART 时仍无视频输出，避免仅有声音却持续报告就绪。
                    self.error |= self.number(c"dwidth").unwrap_or_default() == 0.0;
                }
                _ => {}
            }
        }
        if !was_error && self.error {
            let _ = self.pause(true);
            self.source.stop();
        }
    }

    fn status(&self) -> Value {
        let width = self.number(c"dwidth").unwrap_or_default() as u32;
        let height = self.number(c"dheight").unwrap_or_default() as u32;
        let ready = self.loaded && !self.error && width > 0 && height > 0;
        json!({
            "time": self.number(c"time-pos").unwrap_or_default(),
            "duration": self.number(c"duration").unwrap_or_default(),
            "paused": self.flag(c"pause").unwrap_or(true),
            "ended": !self.error && self.flag(c"eof-reached").unwrap_or(false),
            "ready": ready,
            "error": self.error,
            "width": width,
            "height": height,
        })
    }
}

fn property(list: &str, index: usize, key: &str) -> Result<CString, ()> {
    CString::new(format!("{list}/{index}/{key}")).map_err(|_| ())
}

fn success(code: c_int) -> Result<(), ()> {
    (code >= 0).then_some(()).ok_or(())
}
