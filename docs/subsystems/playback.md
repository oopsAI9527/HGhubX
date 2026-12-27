# 播放

## 责任与边界

播放子系统负责把 `api_play`/帖子播放接口返回的媒体地址变成一个可播放的
`<video>`：选择 hls.js 或原生播放、管理播放/暂停意图、HLS 恢复、seek、播放时钟、
全屏/画中画、观看进度和本地媒体传输。它同时服务首页/列表里的 Feed 播放器和图文详情的
内嵌 `Player`。

不在这里负责：详情和标签门的请求策略（见 [feed-and-detail.md](feed-and-detail.md)）、
上游线路选择与凭据（见 [upstream-lines.md](upstream-lines.md)）、网络代理与媒体字节
校验（见 [network-proxy-media.md](network-proxy-media.md)）。播放器只消费已经通过
作用域/标签检查的地址。

`api_play` 返回的播放 URL 可能含临时会话片段。将完整地址作为不透明值编码到本地媒体路由，勿删除片段、拼接凭据或在后续播放中复用旧地址。会话过期后应重新获取播放信息，不增加播放器恢复次数。

## 事实来源

- Feed 调用方：[`src/features/feed/Feed.tsx`](../../src/features/feed/Feed.tsx) 中的
  `requestPlay`、`playKey`、`playGuard`；全入口自动续播与进度落盘位于
  [`src/features/feed/useFeedResume.ts`](../../src/features/feed/useFeedResume.ts)
  （`useFeedEpisodeState`、`useFeedResume`、`useFeedResumeToast`、`computeAutoResumePlan`、
  `isCurrentPlayback`、`onTimeTick`、`onDurationTick`、`recordPlayStart`、`pickEp`）；
  视口全屏与保活状态（`enterFs`/`exitFs`、`keepAlive`）位于
  [`src/features/feed/useFeedViewport.ts`](../../src/features/feed/useFeedViewport.ts)，长宽比分档、折叠姿态引擎与自动全屏判据（`isAutoFullscreenSlab`）位于
  [`src/shared/lib/viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts)（见 [viewport-layout.md](viewport-layout.md)）。
- Feed 播放内核：[`src/features/playback/VideoSurface.tsx`](../../src/features/playback/VideoSurface.tsx)
  的 `VideoSurface`、`VideoHandle.seek`、`reportSize`、`handleVideoError`（桌面 Feed 开启 `reportPortraitDock` 上报当前活跃视频的实测 `videoWidth`/`videoHeight` 至 [`src/shared/model/portraitDock.ts`](../../src/shared/model/portraitDock.ts)），以及动态画质策略模块 [`src/features/playback/qualityPolicy.ts`](../../src/features/playback/qualityPolicy.ts)（`resolveQualityPlan`、`resolvePreferredStreamUrl`、`pickFallbackQuality`、`formatQualitySwitchedMessage`）。
- 内嵌播放器：[`src/features/playback/Player.tsx`](../../src/features/playback/Player.tsx)
  的 `Player`，以及 `PlayerControls.tsx`、`PlaybackLock.tsx`、`PlaybackProgress.tsx`、`BufferingIndicator.tsx`（仅在缓冲态按 500ms 采样 `media_rx_bytes` 展示实时网速，持续 0 速 2.5s 后置琥珀色提示停滞，TV 端 [`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx) 复用 `useMediaSpeed`/`formatNetSpeed`）。
- 恢复与时钟：[`hlsRecovery.ts`](../../src/features/playback/hlsRecovery.ts) 的
  `createHlsRecovery`；[`playbackClock.ts`](../../src/features/playback/playbackClock.ts)
  的 `createPlaybackClock`；[`usePlaybackActivity.ts`](../../src/features/playback/usePlaybackActivity.ts)、
  [`useProxyPlaybackRecovery.ts`](../../src/features/playback/useProxyPlaybackRecovery.ts)、
  [`mediaSession.ts`](../../src/features/playback/mediaSession.ts)（`useMediaSession`、`requestAndroidNotificationPermission`）、
  [`nativePip.ts`](../../src/features/playback/nativePip.ts)（`isNativePipSupported`、`isNativePipActive`、`isNativePipVideo`、`subscribeNativePip`、`syncNativePipState`、`clearNativePipState`、`enterNativePip`）、
  [`webPip.ts`](../../src/features/playback/webPip.ts)（`isVideoInWebPip`、`isAnyWebPipActive`、`isWebPipSupported`、`bindVideoWebPipEvents`、`toggleWebPip`）、
  [`pip.ts`](../../src/features/playback/pip.ts)（`isManualPipSupported`、`isAnyPipActive`、`subscribeAnyPip`、`toggleUniversalPip`）。
- 输入与传输：[`useSeekInput.ts`](../../src/features/playback/useSeekInput.ts)、
  [`useInlinePlayerFullscreen.tsx`](../../src/features/playback/useInlinePlayerFullscreen.tsx)、
  [`src/shared/lib/fullscreen.ts`](../../src/shared/lib/fullscreen.ts)、
  [`mediaTransport.ts`](../../src/features/playback/mediaTransport.ts)、
  [`flvRemuxer.ts`](../../src/features/playback/flvRemuxer.ts)、
  [`flvPlayer.ts`](../../src/features/playback/flvPlayer.ts)、
  [`mediaErrors.ts`](../../src/features/playback/mediaErrors.ts)、
  [`AmbientGlow.tsx`](../../src/features/playback/AmbientGlow.tsx)、
  [`PictureEnhancementCanvas.tsx`](../../src/features/playback/PictureEnhancementCanvas.tsx)、
  [`PictureEnhanceSetting.tsx`](../../src/features/playback/PictureEnhanceSetting.tsx)、
  [`SuperResolutionCanvas.tsx`](../../src/features/playback/SuperResolutionCanvas.tsx)、
  [`balanceVolume.ts`](../../src/features/playback/balanceVolume.ts)、
  [`nextEpisodePreheat.ts`](../../src/features/playback/nextEpisodePreheat.ts)、
  [`useNextEpisodePrefetch.ts`](../../src/features/feed/useNextEpisodePrefetch.ts)。
- 后端传输与原生音频会话：[`src-tauri/src/ios_media_http.rs`](../../src-tauri/src/ios_media_http.rs)、
  [`src-tauri/src/ios_media_session.rs`](../../src-tauri/src/ios_media_session.rs)、
  [`src-tauri/src/ios_media_session.m`](../../src-tauri/src/ios_media_session.m)、
  [`src-tauri/src/linux_http.rs`](../../src-tauri/src/linux_http.rs)、
  [`src-tauri/src/media/mod.rs`](../../src-tauri/src/media/mod.rs)、
  [`src-tauri/src/media_range.rs`](../../src-tauri/src/media_range.rs)、
  [`src-tauri/src/media/response.rs`](../../src-tauri/src/media/response.rs)、
  [`src-tauri/src/media/hls.rs`](../../src-tauri/src/media/hls.rs)、
  [`src-tauri/src/media/segment.rs`](../../src-tauri/src/media/segment.rs)。

## 主运行时路径

1. Feed（经 [`useFeedMediaLoader.ts`](../../src/features/feed/useFeedMediaLoader.ts) 缓存作用域化的 `playUrls`/`hevcUrls`/`playQualities`）与 TV `PlayerPage`（[`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx)）通过 `api.play(id, ep)` 取得 `qualities`（可选）、`streams.main`、旧字段 `video_url`，或仅存在 HEVC 时的 `streams.hevc`/`video_url_hevc` 回退，并统一交由 [`qualityPolicy.ts`](../../src/features/playback/qualityPolicy.ts)（纯模块，不导入 `store.tsx`）按三种向后兼容模式派生画质选项与当前播放流：（a）**视频源声明 `PlayInfo.qualities`（≥ 2 项）**：完整动态暴露所有声明档位，默认按「优先高清」`preferHevc`（TV 端为 `quality === "hevc"`）选取最高非自动档位（优先 `height` 再 `bandwidth`）或自动/默认档位，并跨集/跨片保留用户手动选定的 `selectedQualityId`；（b）**单地址多码率 HLS 主清单（无多档 `qualities` 且无独立 `hevc`，`hls.levels.length > 1`）**：由 `VideoSurface` 在 `MANIFEST_PARSED`/`LEVELS_UPDATED` 通过 `onHlsLevelsChange` 上报变体列表（换源/挂起/原生回退时清空）动态去重生成「自动 + 按分辨率/码率降序档位（支持至 8K）」，并通过可选 `hlsLevel` 属性在不重建 `<video>` 或 `Hls` 实例的前提下平滑切档——`hlsLevel >= 0` 时主动关闭 `capLevelToPlayerSize` 并清零 `autoLevelCapping = -1` 以锁定高分辨率档位（不被视口尺寸降档），切回 `-1`（自动）时重新开启 `ResponsiveCapLevelController` 视口封顶与自动 ABR；（c）**旧版双流源（仅 `main` + `hevc`）**：保持原有「高清 / 标清」（TV 端「高清 HEVC / 标准」）双档切换与回退。旧版双流源另在选流前经 [`hevcCapability.ts`](../../src/features/playback/hevcCapability.ts) 的 `canDecodeHevc()` 探测本机 HEVC 解码能力（`canPlayType` 与 `MediaSource.isTypeSupported` 探 `hvc1`/`hev1`，结果按会话缓存，探测面缺失时按不支持处理）：**能力缺失且同时存在 `main` 时不选中 HEVC 流**，因为该情形下 MP4 容器仍可解析、音频继续播放而视频轨静默失败，`video.error` 永不触发、回退链无从启动（表现为「有声画面不动」）；仅提供 HEVC 的源不做拦截以免移除唯一可用流；TV 端手动切画质的 `changeQuality` 同样先过该探测，能力缺失且存在 `main` 时拒绝切到 HEVC 并提示（该路径直接读 `streams.hevc`，不经 `resolveQualityPlan`）。任意高档位解码或播放致命失败时，统一经 `pickFallbackQuality` 自动回退至「自动」或次一级可用清晰度并提示（旧版 `hevc` 失败同步持久化关闭优先高清，避免不支持对应编码的设备卡在报错页，#286；`hls-level` 致命回退触发 `retry()` 重建干净实例）。`playbackSource` 根据流类型把地址包裹到本地协议：外链路径为 `.flv`、含 `x-flv` / `format=flv` 提示或非 HLS/直链且活动源仅声明 `flv`（`flv && !hls && !mp4`）时，在支持 MSE / `ManagedMediaSource` 的平台按需懒加载 [`flvPlayer.ts`](../../src/features/playback/flvPlayer.ts) 与 [`flvRemuxer.ts`](../../src/features/playback/flvRemuxer.ts) 经 Rust [`media_flv.rs`](../../src-tauri/src/media_flv.rs) 的 Tauri IPC `Channel` 流式拉取 HTTP-FLV（支持 H.264/AVC 含 SPS 真实尺寸解析、H.265/HEVC 及 Enhanced FLV `hvc1` 与 AAC 实时重封装为 fMP4，处理 32 位时间戳回绕与音频先到对齐，跳过历史续播、片头片尾跳过与下一集预热，暂停/失活/定时退出均立即中止上游，含 15s 后置缓冲回收、关键帧对齐队列裁剪、直播追帧与最多 4 次有上限重连；无 MSE 的 Linux WebKitGTK 回退 `${LOCAL}/seg?u=...` 由 GStreamer 原生解码；iOS `< 17.1` 因系统 WKWebView 缺少 MSE/`ManagedMediaSource` 且 AVFoundation 原生不支持 FLV 封装无法直接播 FLV，属系统底层限制）；外链路径为 `.mp4`/`.m4v`/`.webm`/`.mov`/`.ogv`，或非 `.m3u8`/`.m3u` 且活动源仅声明 `mp4`（`mp4 && !hls && !flv`）时，转成 `${LOCAL}/seg?u=...` 直通原生 `<video>`；其余走 `${LOCAL}/hls?u=...`；已经是 `/hls`、`/seg` 的本地地址不会被重复包裹。
2. `VideoSurface` 与 `nextEpisodePreheat.ts` 不再直接导入 `store.tsx`（画质增强、跳过片头片尾、直通 `/seg` 等偏好改由 `Feed`/`Player`/`TV PlayerPage` 通过可选 props 传入，避免 TV 构建误拉标准版全局 store）。`VideoSurface` 另导出 `preloadHls()`，在 `Feed` 与 `PostDetail` 活跃挂载且非直通 `/seg` 时与首帧播放接口并行预加载 `hls.js`；先同步探测 MSE/MMS 与编解码支持（`canUseHlsJs()`）且非直通 `/seg` 时按需动态 `import("hls.js")`（模块级缓存，加载后再校验 `Hls.isSupported()`，不支持则回退原生 `<video>`），使 MP4、iOS 原生 HLS 与 Linux GStreamer 路径不解析 `hls.js`；
   原生路径由 `connectNativeMedia` 在写入 `video.src` 前设置 `crossOrigin="anonymous"`，`<video>` 在非 `isLinuxWebKit` 环境默认带 `crossOrigin="anonymous"`，让 `/seg` MP4 与 iOS/HarmonyOS `media_http_origin` 具备同源级 CORS 采样权限，避免 WebGL `texImage2D` 触发 `SecurityError`。iOS 与 HarmonyOS 原生传输调用 `media_http_origin`，把能力前缀拼到
   `127.0.0.1` 的 `/hls`/`/seg` 路由；Linux 的 `LOCAL` 固定为
   `http://127.0.0.1:17650`，由 GStreamer 直接取 HLS（`isLinuxWebKit` 省略 `crossOrigin`）。
3. hls.js 使用 `autoStartLoad: false`、`lowLatencyMode: false` 与 `fragLoadingMaxRetry: 3`（TV 低内存设备 `VITE_APP_EDITION === "tv"` 且 `deviceMemory <= 2` 另收敛 `maxBufferSize: 20_000_000`、`maxBufferLength: 12`、`maxMaxBufferLength: 20`、`backBufferLength: 6`；非 TV 移动端收敛 `maxBufferSize: 30_000_000`、`maxBufferLength: 18`、`maxMaxBufferLength: 32`、`backBufferLength: 12`）。标准版经 `vite.config.ts` 的 `hlsWorkerAssetPlugin()` 产出独立静态资产 `assets/hls.worker.<hash>.js`（开发态由 Vite 中间件提供 `/assets/hls.worker.js`），并在非 iOS 平台通过 `createHlsConfig` 传入 `workerPath` 使完整版 `hls.mjs`（保留 `AudioTrackController`/`AudioStreamController`，支持 `#EXT-X-MEDIA:TYPE=AUDIO` 独立音轨）在专用 Web Worker 中执行 TS/fMP4 解封装与重封装（`demuxerWorker` 异常时自动标记回退主线程；TV 版 UMD `hls.min.js` 同样采用完整版并已内嵌 blob Worker，不传 `workerPath`）。通过自定义 `capLevelController` 子类（TV UMD 缺少具名导出时回退取 `ctor.DefaultConfig.capLevelController`）以 `ResizeObserver` 替代 hls.js 内置的 1 Hz `setInterval` 布局轮询，并在暂停与隐藏态跳过尺寸回流（恢复播放/拖动或切回前台时即时复算，不支持 `ResizeObserver` 时仅在播放且可见期启回退轮询），同时在每次 `MANIFEST_PARSED`（含复用 `Hls.loadSource()` 换源）重置上限并针对声明 `RESOLUTION=` 但省略 `CODECS=` 的多码率主清单在 `startLoad()` 之前即刻生效视口分辨率封顶，且在 `FRAG_BUFFERED` 记录会话实测带宽（夹在 `500 kbps–20 Mbps`，切换线路/代理/视频源时经 `hg:line-changed`/`hg:proxy-changed`/`hg:source-changed` 清空）以给新建 `Hls` 实例预设 `abrEwmaDefaultEstimate`，使切集与 Feed 划切均能直接命中预热的视口档位而不再先拉未缓存的 1080p/360p 再切档；同时防御性管控内部 `hls.gapController` 与 `hls.streamController` 的 100ms 轮询定时器：`gapController` 在暂停、播放结束、非活跃或挂起态停表，活跃播放期间绝不停表，在连续平稳缓冲（`readyState >= 3 && buffered.length === 1 && bufferedAhead >= 4s`）时降频至 500ms，遇 `waiting`/`stalled`/`seeking`/缓冲空洞或报错即时切回 100ms；VOD 流（`!details.live`）触发 `BUFFER_EOS` 时单码率停止 `streamController` 定时器、多码率降频至 750ms（保留 `checkFragmentChanged`），在 `seeking`/`waiting`/`stalled`/`BUFFER_FLUSHED`/`LEVEL_SWITCHING`/`MANIFEST_PARSED`/`ERROR` 或恢复加载时立即重臂回 100ms。用户暂停且未在拖动（非故障恢复期）持续 6 秒并具备至少 6 秒瞬时续播缓冲（或已缓冲至片尾，最长宽限 12 秒）后，自动调用 `hls.stopLoad()` 并经 `/hls?...&stop_prefetch=1` 通知 Rust `media_prefetch::pause_playlist()` 中止该活跃流组的在途预读（失活与挂起释放路径同步通知；仅匹配当前 `ACTIVE_GROUP` 且不打断活跃播放器等待任务、不清缓存）；触发 `play` 或 `seeking` 时立即 `hls.startLoad()` 恢复加载，不干扰 4 次上限的错误恢复也不丢失进度、倍速与显式暂停意图。写入 `<video>.volume` 与 `<video>.playbackRate` 均统一按 `0.001` 容差去抖（`muted` 按值判等，`useProxyPlaybackRecovery` 恢复倍速同步守卫），避免浮点精度抖动与重复同步触发多连发 `volumechange`/`ratechange` 事件；[`mediaSession.ts`](../../src/features/playback/mediaSession.ts) 对仅 `playbackRate` 变化与 `<video>` `ratechange` 事件统一做 `180ms` 合并防抖（播放/暂停/跳转/换集或卸载立即取消并即时发布），避免长按瞬时切倍速（`1× ↔ 2×`）时在原生播放器切换倍速管线当帧同步冲击 `MediaSession`/`setPositionState` 桥接。起播前按 `proxyRecovery.resume() > initialStartTime（按 playKey 隔离的历史续播） > skipIntroSecs` 优先级直接确定 `startPosition`，当 `startPosition > 0` 时对本地 `/hls` 请求附加 `&skip_init=1`（入 `PL_CACHE` 键前剥离，Rust `media_prefetch` 仍预热 `#EXT-X-KEY`/`#EXT-X-MAP` 而跳过盲目拉取 `seg[0..2]`，多码率主清单按 `group_id` 向下继承并在首次访问目标分片后自动清除），并在 `MANIFEST_PARSED` 立即调用 `startLoad(startPosition)`（绝不等待 `LEVEL_LOADED` 以避免多码率主清单死锁），跳过首片重复拉取；若 `LEVEL_LOADED` 或 `loadedmetadata` 发现总时长过短或目标距片尾不足 3 秒再回退至 `0`。全平台 `/seg` 与 `206` 范围响应统一返回 `Cache-Control: no-store`（保持 `/img` 封面磁盘缓存不变），避免 WebView 对大媒体分片产生磁盘缓存写放大；`/img` 与非清单 `/seg` 上游请求附带 `Accept-Encoding: identity`，避免误压缩二进制字节消耗解压 CPU。`<video>` 的 `onPlay` 与 `onPlaying` 保持语义分离：`onPlay` 仅在 `readyState >= 3 && !seeking` 时顺带通知 `onPlaying`，起播 `readyState < 3` 时仅经 `onPlay` 清除暂停态（如 `Feed` 的 `setPaused(false)`），把清除 `waiting` 转圈与置 `playingKey` 触发下集/下条 API 预取留待真实 `playing` 事件，消除起播瞬间「转圈先灭再亮」与抢占首片带宽；TV `PlayerPage.restore()` 同样仅在 `!wanted || readyState >= 3` 时清除 `waiting`。`fadeIn` 换源重置期采用无过渡即刻清零（`transition: "none"`）、首帧就绪后以 `120ms ease-out` 淡入（`onCanPlay` `readyState >= 2` 与 `onPlaying` 同步兜底 `setReady(true)`），避免旧画面 350ms 淡出与新片首帧冲突。`FRAG_BUFFERED` 清空恢复计数和错误；
   `ERROR` 只把 fatal network/media 交给 `createHlsRecovery`；后端媒体下载受 22 秒总墙钟上限约束（严格低于 Android wry 30 秒自定义协议通道超时），上游返回终止型 `403`/`404`/`410`/`451` 或超时（映射为 `504`）时，本地代理（`media/mod.rs`）原样透传状态码，同时所有媒体错误响应均经 `media_range::respond_error()` 附带脱敏静态错误码响应头 `X-HG-Error-Code`；其中 `403`/`451` 与清单 `504` 超时由 `createHlsRecovery` 立即快速失败，`404`/`410` 仍按有上限 4 次恢复；最终交由 `VideoSurface` 的 `extractHlsProxyError()` 从 `ErrorData.networkDetails` 读取受白名单正则校验的 `X-HG-Error-Code` 并传入 `hlsErrorMessage()`，按细分专业编号（`SEC_POLICY_*`、`HTTP_401`/`403`/`404`/`410`/`429`/`451`/`500`/`502`/`503`/`504`、`MEDIA_PLAYLIST_HTML`/`MEDIA_PLAYLIST_INVALID`/`MEDIA_UNWRAP_FAILED`/`MEDIA_KEY_ERROR`/`MEDIA_SEG_NET`/`MEDIA_CODEC`/`MEDIA_DECRYPT`/`MEDIA_TIMEOUT`/`MEDIA_DECODE`/`MEDIA_NET`、`NET_*`）展示原因与对应排查建议（状态码回退分支跳过本地代理泛化 `502`，避免将普通传输中断误报为上游 `HTTP_502`）。同视频切到未缓存集数或切换清晰度时 `Feed` 保持 `<VideoSurface>` 挂载并以封面叠加过渡，不重复销毁 `<video>` 与增强上下文；在兼容配置且未发生不可恢复致命错误、代理/手动重试或页面挂起的前提下，非 iOS 平台的 HLS 到 HLS 换源（含等待未缓存集数解析时的空 `src` 过渡，期间 `stopLoad()` 并 `detachMedia()`）复用现有 `Hls` 实例与专用 Web Worker（仅解除并重绑单源监听、重置 `createHlsRecovery` 与 `startPosition` 后调用 `loadSource()`），而在卸载、挂起、切至原生非 HLS 流、配置变化、代理/手动重试或不可恢复致命错误时彻底 `destroy()` 并重建；依不变量 14 注明底层限制：iOS WKWebView 已禁用 hls.js Web Worker（`enableWorker: false`）并运行于 `ManagedMediaSource` 管线，复用实例在同一 tick 触发 `detachMedia()` 与 `attachMedia()` 易引发 MMS 状态卡死，故 iOS 每次换源均彻底 `destroy()` 并重建 `Hls`（普通 `muted`/`active` 变更仍保留当前实例）。
4. `usePlaybackActivity` 在页面失活或应用切至后台（`document.hidden`）时，于默认关闭「后台播放」（`hghubx_bg_play_v1`，默认 `false`）下同步暂停并 `stopLoad()`
   （处于 Web 画中画 `pictureInPictureElement` 或 Android 原生画中画 `isNativePipActive()` 时保持播放，退出画中画且页面仍失活/后台或用户主动关闭画中画窗口时再按「后台播放」开关决定暂停或转入后台音频），
   并驱动 `hlsRecovery.activityChanged()` 取消后台重试计时；若应用保持后台（`document.hidden=true`）且未处于活跃后台音频保活（`!(active && backgroundPlay && bgActive)`，含已开启「后台播放」但视频处于暂停态或经锁屏/通知栏 `pause("media_session")` 暂停并清除 `bgActive` 立即 `hls.stopLoad()` 的情形）且未处于画中画超过 30 秒宽限期（`BACKGROUND_SUSPEND_DELAY_MS`）并经二次确认延时（≤ 400ms）仍为 `document.hidden === true`，则转入挂起态（`backgroundSuspended`），避免移动 WebView 唤醒定时器瞬时把刚切回前台的播放器误判为后台销毁重建。切回前台或重新激活时，`usePlaybackActivity.resume()` 仅在存在播放意图、未暂停、拖动中或尚无解码帧（`readyState < 2`）时才调用 `hls.startLoad()`（暂停且已有解码帧的条目保持停载至用户点播放或拖动），`VideoSurface` 在 `onPlay` 与激活恢复分支均无条件重臂 `syncStreamController("normal")`；同时挂载零轮询、有上限的恢复卡顿看门狗（`2.5s` 首次轻推：已有缓冲 ≥ 0.5s 时微调 `currentTime + 0.05` 唤醒解码器，无缓冲且无在途分片时重启 `hls.startLoad()`，原生 `<video>` `NETWORK_IDLE` 时重锚 `currentTime`；`3.5s` 后仍无前进时 HLS 调 `recoverMediaError()`、原生走 `proxyRecovery.retry("stall_recovery", true)`，并在日志开启时记录 `playback.stall_nudge` / `playback.stall_recover`；正常推进 ≥ 0.25s、暂停、拖动、隐藏或卸载时立即清理）。若确认挂起，由 `VideoSurface` 经 `useProxyPlaybackRecovery.stash("page_hidden")` 暂存进度、倍速与播放/暂停意图后销毁 `hls.js` Worker、经 `releaseMediaElement` 清空 `<video>` 释放硬件解码器并卸载微光/增强画布（短时切出 30 秒内切回仍保持热缓冲瞬时续播；挂起期屏蔽 `timeupdate` 防零点时间覆盖时钟，回到前台后立即重建连接并严格还原位置、倍速与显式暂停意图）；当用户在「设置 → 播放」显式开启「后台播放」且媒体正在播放时，切至 `document.hidden` 不暂停 `<video>`、不调用 `hls.stopLoad()` 也不触发后台释放（在应用内被其他页面覆盖时仍照常暂停，画中画除外），同时 `AmbientGlow`、`PictureEnhancementCanvas` 与 `SuperResolutionCanvas` 在 `document.hidden` 或 `isNativePipActive()` 期间均继续停表/取消帧回调并隐藏增强画布（`PictureEnhancementCanvas` 同步重置探测窗口，避免回到全屏误触发 `missed-frame-budget` 回退）以节省电量并让画中画直出原生 `<video>`。后台挂起不读取已被系统原生暂停的
   `v.paused` 覆盖 `wanted`，在重新激活或回到前台时按 `wanted` 与 `startPosition` 恢复（保留用户
   显式暂停意图）；`play()` 的 Promise 返回后会再次检查页面是否仍激活且处于前台。被页面栈覆盖的底层播放页（经
   [`src/shared/model/pageVisibility.ts`](../../src/shared/model/pageVisibility.ts) 的 `PageCoveredContext` 感知，
   且未处于画中画时），`VideoSurface` 通过 `useProxyPlaybackRecovery.stash()` 暂存当前进度、倍速与播放/暂停意图后
   销毁 `hls.js` 并经 `releaseMediaElement` 清空 `<video>` 源以释放硬件解码器，返回顶层时按暂存状态自动续播或保持暂停；非活跃态、挂起态或 `fit === "cover"` 完全遮挡画布时卸载
   `AmbientGlow`（默认关闭，`ambientGlow: false`）并令 `<video>` 保持 `bg-black`（仅 `showAmbientGlow && active && !suspended` 时切 `bg-transparent`），且全移动端 WebView（Android、HarmonyOS、iOS）均不再在 `<video>` 后方叠加全屏 `scale-110 blur-3xl` 封面模糊层以降低合成器与离屏模糊压力（桌面端本就不挂载该层）。在 Linux 桌面 WebKitGTK 宿主（`isLinuxWebKit`，即 `isLinux && !/Chrome|Chromium|Edg\//i.test(ua)`）上，`isAmbientGlowSupported()` 返回 `false`：跳过 `AmbientGlow` 渲染与 2D Canvas `drawImage(video)` 采样、`<video>` 保持 `bg-black` 并在设置页隐藏「微光效果」入口，避免 WebKitGTK + GStreamer（DMABUF / External OES 硬件解码）在首帧纹理回读时卡死渲染进程（#291）。桌面端 `AmbientGlow` 在 `32×18` 2D 画布内完成预模糊（无 `ctx.filter` 时降级 `12×7` 双线性放大）并关闭全视口 CSS `filter: blur(44px)`，仅首帧写入 `dataset.frames = "1"`，`rVFC` 路径按 `SAMPLE_INTERVAL_MS` 延后重挂下一次 `requestVideoFrameCallback`（将 30–60 Hz 帧唤醒降至 4–7 Hz，暂停/结束/隐藏或原生画中画期间即时取消待定定时器与帧回调，同时随 `visibilitychange`/原生画中画事件维护本地 `pausedByHost` 缓存），无 `rVFC` 时的回退定时器在暂停/结束/隐藏期间自动停表；全移动端（`isMobile`：Android、iOS、非 PC HarmonyOS）的 `AmbientGlow` 统一采用 `8×5` 画布按 250ms 采样并依靠 GPU 双线性放大替代全屏 `filter: blur(44px)`（`.hg-ambient-glow.is-mobile`），降低移动端合成器填充率并避免 Skia/WebKit 合成瓦片闪烁与错层（#240）；在 Android、HarmonyOS、iOS 与 Linux 宿主的视频覆盖控件（含 `.ios-duo-search-orb`、`ToastHost`、iOS 视频上 `.ios-dialog`/`.duo-dock-panel`、`.player-root .backdrop-blur-2xl` 与扫码覆盖卡 `.hg-stp-card.is-overlay`）上均停用实时视频 `backdrop-filter` 改用高对比暗色半透或实色表面，未缩放时不套 `translate3d`，仅活跃 `<section>` 渲染 `FeedItemChrome`（非活跃态亦不挂载 `.spinner`）且仅缩放态挂载还原胶囊。
5. seek 有两种入口：桌面 `useSeekInput`/`PlayerControls`，移动端
   `useSeekInput`/进度条手势。`useSeekInput` 与移动端手势/进度条均在 `pointerdown` 缓存容器几何并在非活动态早退，避免每帧 `getBoundingClientRect()` 强制回流；移动端 Feed 纵向拖拽（`useFeedViewport.ts` 的 `dragFeed`）在起拖时缓存一次 `clientHeight` 并以 `requestAnimationFrame` 合并 `scrollTop` 写入，松手或取消时同步冲刷/清理待定帧并按确定性 `rAF` 动画落定；移动端横拖与底栏拖动预览写入外部 [`scrubPreviewStore.tsx`](../../src/features/feed/scrubPreviewStore.tsx)（`Feed` 仅持有布尔 `scrubbing`），双指缩放拖动期通过 DOM ref 在 `rAF` 驱动 `transform` 并仅在松手或跨过 `1.05×` 胶囊阈值时提交状态；指针移动只预览，松手提交一次；
   `VideoSurface` 在 `loadedmetadata` 之外统一经 `onDurationChange`、`loadeddata`/`canplay`/`playing`/`timeupdate` 持续同步有效有限时长（`reportDuration`），`useFeedResume` 在容器 `loadedmetadata` 暂报 `0` 或原生引擎时长滞后于 `currentTime` 时按 `api.play` / 集数 / 单集详情元数据时长兜底，真实容器时长就绪后即时覆盖，避免进度条锁死在 `00:00` 与无法拖动；
   `VideoSurface.seek` 把目标夹到 `duration - 0.15`（避免 iOS 片尾卡死；若引擎暂报滞后于 `currentTime` 的伪时长则不误截断正向跳转，iOS 近片尾自动连播同样要求 `duration > 1` 且排除 `currentTime > d + 0.5` 的滞后或亚秒级伪时长，避免首帧误触发连跳）；当 HLS 已按相同 `startPosition` 在途拉取首片（`loadingEnabled && !hasEnoughToStart`）时，`history_resume`/`tv_resume`/`tv_skip_intro` 与 `maybeSkipIntro` 跳过重复 `startLoad` 与二次赋值等待 `hls.js` 自动落点，普通 seek 仅在 `!loadingEnabled` 或目标既未命中 `video.buffered` 又未被当前 `inFlightFragments.main.frag` 覆盖时才调用 `hls.startLoad(target)`，避免中止在途首片或已缓冲预读；其余情形写入 `currentTime`，原本在播放才续播。桌面端 `useFeedViewport.go()` 在平滑滚动到达目标页（`<= 1px`）时立即提交 `resolveSwipe(target)`，不再额外叠挂 150ms `swipeTimer` 去抖。
6. 播放时钟是外部 store：Feed 与图文内嵌 `Player` 的 `onTime` 均只 `publish` 时钟，桌面 `PlayerControls` 将进度条与时间码拆成独立订阅子组件（避免 15+ 按钮以 4 Hz 重渲染），`PlaybackProgress` 填充条使用 `transform: scaleX(...)`、旋钮经全宽轨道容器 `translate3d(pct%, 0, 0)` 合成推进，避免触发布局重排。Feed 通过 [`useFeedResume.ts`](../../src/features/feed/useFeedResume.ts)
   实现全入口自动续播与进度保护：任一视频激活且本会话未手动选集、未传入显式 `startEp`/`startTime` 时，
   按当前 `accountScope` 查 `store.history` 并经 [`resolveResumeTarget`](../../src/shared/model/favoriteProgress.ts)
   在渲染期同步派生目标集数（`ep > 1` 或 `t > 5` 且尚有余量时）并预置 `resume` 目标，确保在 `requestPlay`
   触发前完成选集，防止默认第 1 集覆盖历史第 N 集进度（仍允许用户在选集面板显式切回第 1 集并记录）；
   拿到时长后由 `history_resume` seek 优先于 `skipIntroSecs` 生效（若 HLS 已凭 `initialStartTime` 精准预定位则跳过二次 seek），播放地址就绪且无报错后按
   `(accountScope, curId, ep)` 去重在 `playback-hint` 单槽展示一次续播提示；每 5 秒把观看进度通过
   `addHistory` 落盘，卸载时再补一次（待续播 seek 未完成时不覆写旧位置）。「我的」页
   [`Profile.tsx`](../../src/features/account/Profile.tsx) 另基于本地缓存与 `store.history` 渲染最近一条未看完视频的一键「继续观看」入口，不发额外网络请求。
7. `hg:proxy-changed` 触发 `useProxyPlaybackRecovery.retry`，Feed 过期地址刷新与手动「重试」经 `VideoHandle.stash()` 暂存进度、倍速与播放/暂停意图（按可选 `streamKey` 锚定同一逻辑视频/集数，缺省回退 `src`），在同一 `<video>` 元素上重建 HLS/原生媒体连接或无缝切换到新签名 URL；收到 metadata/data 后恢复位置、倍速与播放意图（换 URL 重载时同步还原 `activity.setPlayWanted(resume.playing)`），期间用户显式暂停则保持暂停。
8. 片尾预热下一集首片（[`nextEpisodePreheat.ts`](../../src/features/playback/nextEpisodePreheat.ts)）：
   标准版 `Feed` 与 TV 版 `PlayerPage` 仅在 `active && !paused && !document.hidden` 且当前活跃 `<video>` 已平稳缓冲（`readyState >= 3` 且前向缓冲 `>= 4s` 或已缓冲至片尾）时触发预热：以 `effectiveEpisodeEnd()`（启用片尾跳过且总时长大于 `skipIntroSecs + skipOutroSecs + 15` 时取 `duration - skipOutroSecs`）为结尾基准，当前集剩余时间进入 `min(20s, effectiveEnd * 0.5)` 窗口且下一集地址未过 `180s` 有效期时预热下一集；下一部视频需同时满足播放进度与前台连续播放时长达到阈值（桌面/Android/HarmonyOS 5 秒、iOS 8 秒，防止快速连滑或历史续播瞬间触发无效清单/密钥/分片拉取与 `ArrayBuffer` 分配），
   按 `episodes[curEpIndex + 1]` 顺序取已预取的下一集播放地址（经 `resolvePreferredStreamUrl` 匹配当前生效画质偏好/手动档位）。针对本地 `/hls`：主清单结合 `parsePreferredQualityHeight(selectedQualityId)` 优先锁定用户所选清晰度档位（未锁定时回退视口分辨率与码率）并同步解析与该变体 `AUDIO` 组匹配的 `#EXT-X-MEDIA:TYPE=AUDIO` 独立音轨子清单，子清单按下一集 `skipIntroSecs` 跳过片头后定位目标分片并并发拉取其有效非 `NONE` `#EXT-X-KEY`、非 `BYTERANGE` `#EXT-X-MAP` 与连续最多 2 个非字节范围分片，将字节提前写入 Rust 侧 `PL_CACHE` / `KEY_CACHE` / `SEG_CACHE`；针对直通 `/seg` 的 MP4：附带 `Range: bytes=0-524287` 与 `&preheat=1` 预热首段 512 KiB 写入 Rust `RANGE_CACHE`（仅请求 `${LOCAL}/hls?` 与 `${LOCAL}/seg?` 本地路由，遵守 `connect-src` CSP，不直连 `127.0.0.1` 回环；预热失败直接返回 `204` 且不落回整包下载）；同 key 在途请求由 `segment.rs` / `media_range.rs` 的 `coalesce` 共享，不额外创建第二个 `<video>` 解码器，按作用域/代次/URL/片头偏移/锁定清晰度去重，并在切集、失活、暂停、切后台（`visibilitychange`）、切线或改代理时通过 `AbortController` 取消在途预热，预热失败静默吞掉不影响当前播放。

### 切季与续播

选季使用目标作品自身的详情、播放地址和历史，不继承前一季的集号或秒数。标准版替换当前播放路由；TV 播放切季同时替换下层详情，返回时落到所选季。[TV 续播](../../src/tv/player/content.ts)在目标集表加载后解析。仅当前季号明确且唯一、下一季连续且唯一时，末集结束提供下一季按钮；不自动跨季播放，不以搜索排名猜季序。

## 状态转换

- `src` 变化：清理旧 HLS/原生连接 → 清空尺寸和错误 → `waiting` →
  manifest/metadata → `playing`、`paused` 或 `error`。
- 标准版 Feed 的 `waiting` 仍立即生效，但首播、切集或短缓冲不盖住封面或画面；
  前台连续等待满 750 毫秒才显示圆环并开始采样网速。开始播放、暂停、拖动进度、报错或页面失活时立即收起；
  同一已起播媒体在拖动后收到 `waiting` 但没有再次收到 `playing` 时，仅在 `seeked` 后观察到实际播放时间推进才结束等待；未推进时仍显示提示。切换播放项、线路或显式重试重新计时；不改变预热、媒体请求、站点验证入口或错误处理。
- HLS 故障：fatal network/media → `pending` → 250ms × (attempt+1) 后尝试 →
  成功缓冲回到正常；第 4 次后交给 `onFatal`。非 network/media fatal 立即结束。
- 暂停与稳态加载收敛：暂停、播放结束或非活跃态即时停止 `hls.gapController` 轮询定时器（`play`/`playing`/`seeking` 恢复）；活跃平稳缓冲（`readyState >= 3 && buffered.length === 1 && bufferedAhead >= 4s`）时 `gapController` 降频至 500ms、遇 `waiting`/`stalled`/`seeking`/空洞即时回切 100ms，VOD 触发 `BUFFER_EOS` 时单码率停止 `streamController` 定时器、多码率降频至 750ms（`seeking`/冲洗/切档/故障即刻回切 100ms）；暂停且非拖动、非恢复期持续 6 秒并具 6 秒瞬时续播缓冲（上限 12 秒）→ `hls.stopLoad()` 并通知 Rust `media_prefetch::pause_playlist()` 中止在途后台预读；收到 `play`/`seeking` 立即 `hls.startLoad()` 续拉。
- 页面失活/后台：`active=false` 或 `document.hidden=true`（非画中画且非活跃后台音频保活）→ 同步暂停 + `stopLoad()`
  并取消在途 HLS 恢复计时（后台播放中收到锁屏/通知栏 `pause("media_session")` 时同步清除 `bgActive` 与 `stopLoad()`）；保持隐藏且非活跃后台保活/非画中画达 30 秒（或非活跃 20 秒、或被页面栈覆盖）后暂存进度/倍速/意图并销毁 `hls.js` 与清空 `<video>` 释放解码器；被标签门/教程覆盖也走同一条 active 边界，不启动后台恢复。
- 页面恢复：回到活跃且前台时恢复 HLS 加载（若已释放则重建连接并按暂存恢复位置与倍速），且只有 `wanted=true` 才续播；页内失活时原生控件造成的暂停
  也要被记住，切后台时不因系统原生预暂停覆盖 `wanted`，也不能凭“之前自动播放过”强行打断用户显式暂停。
- seek：preview → commit → `seeking` → `seeked`/`playing`；拖动取消、
  页面失活或换源不会提交旧目标。移动端画面横拖（`scrub`）与底栏直拖（`barPct`）统一在底部进度条上
  加粗高亮预览并展示「目标时间 / 总时长」胶囊，不在屏幕中央叠加进度条；全屏闲置隐藏期间横拖画面会
  在底部自动唤起进度条。
- 「画面尺寸」由 [`videoFit.ts`](../../src/features/playback/videoFit.ts) 统一定义。默认「适应」等比显示完整画面；「铺满」等比放大并居中裁边；「拉伸」不裁剪，按容器宽高分别缩放。只改变视频和增强画布的显示方式，不重载播放地址，不缩放弹幕与控件；微光仅在「适应」下启用。
  - 手机「更多 → 播放设置」在横竖屏、全屏和折叠布局均可选择；切换时复位双指缩放。桌面控制条与图文内嵌播放器点当前模式依次切换。桌面小窗与 Android 系统画中画仍按原比例显示。
  - TV 版「选项 → 画面尺寸」使用独立的 `player-fit` 遥控焦点区，确认后即时生效，返回键关闭选项。Feed 和 TV 在同一作品内切集、切画质和进出全屏保留选择，切换作品或重新打开播放页恢复「适应」，不写入全局偏好。
- 移动端首页普通视频播放的底部「选集」「静音」「上下划切集」「全屏」使用低不透明度底色与轻微背景模糊，
  以减少对画面的遮盖；文字和图标保持原有颜色与可点击范围。此样式不应用到清屏、全屏控制条或其他页面。
- 标准版 Feed 播放控件闲置淡化与隐藏（[`fsIdle.ts`](../../src/features/feed/fsIdle.ts)）：全屏、非全屏
  共用「设置 → 播放 → 闲置时自动隐藏控件」。无操作达到 `fsIdleSecs`（关/3/5/10 秒，默认 3 秒）
  后先按设定淡化控件（10%–90%，默认 60%），再过 3 秒完全隐藏，视频亮度不变。
  「淡化透明度」滑杆和延时选项放在同一设置项内；延时为「关」时不显示滑杆。
  仅移动端首页播放时，[应用底栏](../../src/app/App.tsx)共用这个阶段和透明度；隐藏时不能误点，轻点画面一同恢复，
  不改变底部留白，其他页面、桌面和 TV 的导航不参与。操作首页底栏重新计时，键盘聚焦或正在拖动时保留可见。
  暂停、缓冲、进度拖动、长按、弹层、锁定或页面失活暂停计时；桌面键盘聚焦时不隐藏。
  桌面鼠标活动、键盘聚焦或移动端轻触恢复控件；隐藏后首次点击画面只恢复，手动清屏与正常双击播放控制独立。
  暂停时屏幕中心显示播放图标，同时在同一 `playback-hint` toast 槽展示「第 X 集 / Y」，卡片随暂停图标同步显示，恢复播放、退出全屏、拖动预览、屏幕锁定或播放出错时同步收起；该卡片使用无 TTL 的 sticky 提示，不会在 2.2 秒后自行消失。桌面与内嵌全屏统一经
  `src/shared/lib/fullscreen.ts` 兼容标准与 `webkit` 前缀 Fullscreen API，不支持或被拒绝时
  回退至应用内全屏并同步 Tauri 窗口全屏；Windows 桌面端 Tauri 宿主（`preferTauriWindowFullscreen`）
  直接使用应用内全屏 + Tauri 原生窗口全屏（`html[data-desktop-fs="true"]`）并清除全屏态的
  `transform`/`will-change`/`isolation`，规避 WebView2 无边框窗口下 16:9 横屏视频 HTML5 全屏触发
  DirectComposition MPO 硬件叠加层黑屏（#270）。桌面闲置隐藏（`.player-root.is-idle`）同时淡出
  控制条、社交栏、左下信息、上下切换按钮与上下文页左上角标题栏（`.desktop-context-header`），
  并把媒体容器内的鼠标指针设为 `cursor: none`，移动鼠标由 `wake()` 恢复；锁定
  （`.player-root.is-locked`、Feed `chromeIdle` 纳入 `controlsLocked` 及内嵌 `Player`
  隐藏 `.player-inline-controls`）同样立即隐藏上下切换按钮、顶底遮罩/进度条/全屏控制行
  与上下文页左上角标题栏，并保持桌面光标可用；`PlaybackLock` 锁定后移动端仍仅在轻触时显示解锁钮，
  桌面与内嵌播放器则在 2.2 秒无交互后仅在视觉上隐藏解锁钮并关闭指针命中（节点保留在焦点序列中，不卸载也不使用 `display: none`、`visibility: hidden` 或 `tabIndex={-1}`），移动鼠标、点击或键盘 `Tab` 聚焦时重新显示；盲点防误触由全局捕获 `pointerup`/`pointercancel` 收尾并在 `Tab` 按下时立即放行，避免拖出松手或快速 `Tab` 失焦；悬停与聚焦保持各自独立，失活（`active=false`）时遮罩设 `inert` 与 `aria-hidden` 并重置可见态、焦点与提醒，父组件高频重渲染或动态切换 `hideUnlockUntilTapped` 均不打断提醒收起计时。桌面原生/回退全屏由
  `useFeedViewport` 的 `fullscreen` 跟踪（不经过 `store.fs`）：进入全屏前先按当前条目重锚
  `scrollTop` 并清掉待定滚动切换，全屏期间 `Feed` 隐藏非当前 `<section>` 并锁死纵向滚动、
  `onScroll` 与重锚 effect 都认 `fs || fullscreen`，避免容器高度变化或 `scrollTop = 0`
  落到空白首屏或切到别的剧（#180、#270）。移动端 Feed 底部信息容器保持 `pointer-events: none`
  （仅对详情按钮与进度条显式开启命中），避免跨宽布局盒遮挡右侧操作栏（如「全屏」）与画面手势。
- 移动端 Feed 的双击手势按可见画面分三区：左右各占 30%，中间占 40%。同区双击左/右各后退/前进 10 秒，
  不跨集；双击中间切换播放和暂停。为避免双击快进/暂停时触发顶底 HUD 与底栏短暂闪烁，单击切换清屏/全屏闲置态延迟 `DOUBLE_TAP_MS`（`230ms`）生效，窗口内收到第二次点击即取消切换；底栏进度条拖动跟踪 `barPointerId` 并在 `lostpointercapture`/`blur`/`visibilitychange`/`orientationchange` 时清理。内嵌 `Player`（`PostDetail`）在移动端支持轻点画面切换底部控制条显隐（`data-controls-hidden`），`PlaybackLock` 右侧安全区按 `max(var(--sa*), var(--native-sa*), env(safe-area-inset-*)) + 12px` 避让。全移动端（`isMobile`：Android、iOS 与非 PC HarmonyOS）统一采用全屏直达长按调速（已移除播放轮盘）：
  在播放画面任意位置长按 280 毫秒（0 像素拖动）立即以临时倍速（`1.5× / 2× / 2.5× / 3× / 4× / 5×`，基准倍速 `<2×` 从 `2×` 起、否则从大于基准倍速的下一档起、已达 `5×` 保持 `5×`，避免在高倍速下长按降速）加速播放，覆盖竖屏、原生横屏与 CSS 旋转全屏（暂停态与已锁定时不重复触发）。
  不松手向右滑加档、向左滑减档，每 28 CSS 像素换一档；横向为主的斜滑也可换档，并在转向时重置低点基线，避免横滑略微擦过锁定线就误触发锁定。反向滑动超过防抖阈值后，从转向点重新计算换档位移，不必先退回上一次换档位置。
  锁定支持两条路径：顶部 36% 锁定区（从下方主动上滑 ≥22 CSS 像素进入锁定区，或在锁定区内起手后陡峭上滑 ≥15 CSS 像素），以及单手友好的相对上滑（任意位置从低点相对上滑 ≥64 CSS 像素且纵向为主）。**未进入待锁态时松手一律恢复原倍速，不会误锁或改写基准倍速**；待锁后向下回拉 ≥24 CSS 像素并离开顶部锁定区立即取消待锁且不换档，松手恢复原倍速；待锁态松手才锁定为当前视频锁定倍速。
  调速与待锁定状态使用同一个半透明胶囊显示，不增加全屏遮罩或模糊；它始终位于播放画面的上方中央、现有顶部控件下方，竖屏、系统横屏和 CSS 旋转回退使用一致的画面相对位置，安全区随播放器方向换算。锁定后胶囊保留在同一位置，可点击范围宽、高均不少于 44 CSS 像素；点击锁定倍速胶囊、另选倍速、切换条目或离开播放器会解除锁定。
  移动播放画面从手指按下起使用 `touch-action: none`，不让原生滚动接管正在调速的触摸；未进入长按时，横向拖进度、双指缩放与普通纵划切集/切剧继续沿用原有规则。CSS 旋转舞台（`.fs-landscape`）上的分区和滑动判定统一经 `getHoldPoint` 换算到播放器坐标（rotate(90deg)：播放器 x=屏幕 dy、y=屏幕 -dx），真实横屏直接使用播放器坐标；转屏、失焦或双指接入取消未完成的手势。首次播放时显示一次「播放手势」引导（提示「长按加速，左右滑调速，上滑锁定」，[`mobile-hold-guide.css`](../../src/styles/mobile-hold-guide.css) 保持 `28% / 44% / 28%` 命中宽度并叠加 `--sal`/`--sar` 与 iOS 27 竖栏内边距防挖孔/侧栏裁切文字）。
- 移动端播放 HUD 入口与快捷控制中心（Android、iOS、非 PC HarmonyOS 保持一致）：
  - 桌面端播控条（[`PlayerControls.tsx`](../../src/features/playback/PlayerControls.tsx)）补充「重播」「切换线路」「快捷键（`?`）」与 `36px` 的 `HD`/`SD` 画质切换按钮（替代原角落小芯片），右侧展开面板时通过 `.desktop-controls.has-dock` 对齐 `--desktop-dock-w` 流体宽度，拖动进度条期间经 `data-scrubbing` 淡化并微抬左下角视频元信息避免遮挡；桌面端切集按钮提示为滚轮或按键切集。当桌面三端（Windows / macOS / Linux）当前活跃播放视频实测为竖屏（`videoHeight > videoWidth`）或已处于「竖屏最大化」模式时，非全屏播控条（位于影院/全屏旁）与桌面标题栏（紧邻置顶图钉）同步显示「竖屏最大化 / 恢复默认窗口」入口并绑定无冲突快捷键 `Shift+F`（独立于常规全屏 `F`、影院模式 `T` 与窗口置顶）；进入后隐藏侧栏、`detail`/`episodes`/`comments` 停靠面板切为底部抽屉且窄窗播控条与浮层在 `380–600px` 宽内无横向溢出；停留在播放页内切到横屏视频时保持竖屏停靠态居中 `contain` 播放，离开播放页、进入系统全屏或点击/双击标题栏最大化时先干净退出并恢复原窗口与 `900×620` 最小尺寸。
  - 顶部右侧 [`FeedMobileTopTools`](../../src/features/feed/FeedPlayerShellChrome.tsx) 的 `HD`/`SD` 徽章在存在可用 HEVC 流且与标准流不同时可直接点击切换 `preferHevc`（不可切换时以无边框静音标签 `.is-static` 仅展示画质状态，切清晰度提示不含内部编码术语）；全屏顶部右侧补齐「静音」「锁定屏幕」（受画面按钮显隐控制）与常驻「更多（···）」，全屏左上角标题与集数胶囊可点击分别直达「详情」与「选集」抽屉（清屏侧边浮锁 `.mobile-clean-lock` 仅保留在非全屏清屏态，避免全屏重复；`<= 360px` 窄竖屏全屏自动收紧顶栏工具与返回钮尺寸并允许集数胶囊弹性截断以防重叠）；横屏全屏底部控制行在多集视频存在下一集时提供「下一集」按钮（窄竖屏全屏保持单行防挤出，仍可通过竖滑切集与顶栏集数胶囊切集；严格按 `episodes` 数组顺序定位下一项，不做 `ep + 1` 算术假设）；桌面 `PlayerControls`、移动端全屏、坐姿半折、内嵌 `Player` 与 TV 端倍速序列统一通过 [`src/shared/lib/playbackRates.ts`](../../src/shared/lib/playbackRates.ts)（经 [`playbackRates.ts`](../../src/features/playback/playbackRates.ts) 重导出）对齐至 `0.5×`–`5×`（`0.5 / 0.75 / 1 / 1.25 / 1.5 / 2 / 2.5 / 3 / 4 / 5×`；桌面 `.player-speed-menu` 带视口高度滚动限制；全屏与坐姿半折倍速钮基于当前实际生效倍速 `effRate` 轮换并同步解除长按锁速），标准版基准倍速持久化为 `hghubx_app_v1.playbackRate`（可在「设置 → 播放 → 固定倍速」或任意播放器内切换并同步保存，跨视频、跨页与重启生效；长按临时加速未锁定时松手恢复固定倍速；弹幕引擎 [`danmakuEngine.ts`](../../src/features/danmaku/danmakuEngine.ts) 同步放宽倍速上限至 `5×`），内嵌 `Player` 在活跃且未锁定、焦点非输入框时提供与 Feed 一致的 `Space`/`K`、`←`/`→`、`M`、`F`、`[`/`]`、`R` 键盘快捷键。
  - [`DuoSeatedDeck`](../../src/features/feed/DuoSeatedDeck.tsx) 坐姿半折控制栏在视频与无视频图文帖下均补齐「更多（···）」入口（媒体播控按钮排入单行横向可滚胶囊栏，保持 `44px` 命中热区；Duo 外屏横屏右侧操作列限制在顶部安全区与底部播控条之间并保持 `44px` 命中热区）。
  - [`PlaybackSettingsPanel`](../../src/features/feed/PlaybackSettingsPanel.tsx)（「更多」）分为上下两段：上方 3 列快捷操作磁贴（支持双行折行；9 项呈 3×3 无落单，紧凑横屏抽屉下 `data-tile-count="8"` 保持 4×2）按当前视频源 `capabilities` 与上下文动态筛选，提供「静音」「锁定屏幕」（非全屏竖屏无需先清屏即可直达）「收藏」「点赞」「评论」「划切集」「选集」「重播本集」（若用户在画面按钮中隐藏了「全屏」，也会自动补入「全屏/退出全屏」磁贴；激活态仅图标着色、标签保持 `--p-on-pc` 高对比度；其中「划切集」与竖屏底栏「上下划切集」作为全局播放偏好与「选集」一致仅按 `kind === "video" && capabilities.detail.episodes` 门控，不因单集视频或详情尚未返回而隐藏），不渲染 iOS 失效的软件音量滑杆；下方提供「优先高清」、「画面尺寸」与横向可滚的完整 `0.5×`–`5×` 倍速胶囊栏（`48×44px`，反映当前实际生效倍速 `effRate`，含长按锁定态；CSS 旋转 `.fs-landscape` 抽屉与原生横屏共用紧凑行高并保留安全区留白以免裁切倍速栏）。
  - 全移动端均可在「设置 → 播放 → 播放控件」（[`PlaybackControlSettings`](../../src/features/settings/PlaybackControlSettings.tsx)）独立显示或隐藏点赞、收藏、评论、选集、静音、上下划切集、全屏、倍速、锁定屏幕等画面按钮，并提供「极简画面」预设与「恢复画面按钮」一键恢复；「更多」（`settings`）在界面与存储归一化（[`playbackControls.ts`](../../src/shared/model/playbackControls.ts)）双向锁死为常驻不可隐藏，确保隐藏画面按钮后始终可从「更多」快捷控制中心触发。
  - 移动端 `<video>.volume` 在调用方（[`Feed`](../../src/features/feed/Feed.tsx) 与 [`Posts`](../../src/features/posts/Posts.tsx)）与桌面持久化 `volume` 解耦，默认使用 `1.0` 软件增益并配合 `muted` 开关与系统硬件音量键，避免旧版遗留低音量值导致移动端静音孤儿态；[`VideoSurface`](../../src/features/playback/VideoSurface.tsx) 直接遵从调用方传入的 `volume`（默认 `1.0`）与 `handle.volume(vol)`，使移动端横屏右侧上下滑动手势可正常调节软件音量。
- 手持直板/阔折叠手机横屏自动全屏仅在播放页活跃期间由竖屏真实旋转至横屏时自动触发（横屏旋回竖屏自动退出；过滤输入法导致的纯高度收缩）：`useFeedViewport.ts` 对 `onViewportChange` 与 `coalescedMediaFlip` 统一施加 [`viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts) 的 `isAutoFullscreenSlab(w, h, splitMode)` 门控（要求 `splitMode === "none" && Math.min(w, h) < 560 && Math.max(w, h) / Math.min(w, h) > 1.38`），使展开大折叠（`760×680`、`890×626`）、三折屏（`1008×700`）、平板/iPad（`1024×768`）与 `1:1` 方形副屏（`360×348`）在展开或旋转时绝不误进手机横屏全屏（手动点击画面「全屏」按钮 `enterFs` 在全形态设备上均保持可用）；横屏冷启动、从其他页面切回首页或点开视频时仅同步视口方向基线而不默认进全屏，退出全屏时也仅在进入时曾主动旋转竖屏的情况下才恢复竖屏方向（`useFeedViewport.ts` / `useFsOrientation.ts` / `mobileOrientation.ts`；其中 `setMobileOrientation` 与 `setMobileImmersive` 统一先派发 `set_orientation` / `set_immersive` Tauri IPC 同步 iOS 与 HarmonyOS 原生方向及沉浸系统栏，Android 继续走 `__HG_ANDROID__` 桥接）。`useFeedViewport` 默认对全体非桌面端启用姿态过渡（`iosDuoEnabled = !isDesktop`），联合监听 `resize`、`orientationchange`、`visualViewport.resize` 与 `matchMedia("(orientation: landscape)")`，在旋转/形态切换期短暂暂停列表 `scroll-snap` 与面板位置过渡（`data-orient-transition`）并以 `useLayoutEffect` 在绘制前结合 `ResizeObserver` 立即按 `idxRef.current * clientHeight`（全屏为 `0`）重锚 `scrollTop`，绝不在旋转回调中用 `scrollTop / clientHeight` 反算 `index`，防止非首条视频自动或手动切横屏时跳到其他视频或产生布局撕裂（#337）；同时 `!active` 时仅更新视口尺寸基线并早退而不改写 `panel`/`fs` 或触发 `keepAlive`，退出全屏后阻断横屏态 `coalescedMediaFlip` 并在存在 `__HG_ANDROID__.setOrientation` 桥接时于短暂退出窗口内抑制 450ms 传感器回弹重入（不影响非 Android 端正常旋转）。内嵌播放器 [`useInlinePlayerFullscreen.tsx`](../../src/features/playback/useInlinePlayerFullscreen.tsx) 将沉浸/方向会话生命周期（`[full]`）与元数据方向请求（`[full, src, videoRef]`）拆离，使 `scopeKey` 稳定的分段 `src` 切换不退出全屏或重置方向，且当前已为横屏视口时不向平板/折叠屏发起 `setMobileOrientation(true/false)`。全移动端（iOS、Android、HarmonyOS 及 iPad，见 [viewport-layout.md](viewport-layout.md)）共享折叠与宽屏姿态引擎（[`viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts) / [`iosDuo.ts`](../../src/shared/lib/iosDuo.ts) / [`DuoSeatedDeck.tsx`](../../src/features/feed/DuoSeatedDeck.tsx)）：外屏展开至内屏或内屏横竖转屏不强制锁全屏、事件回调与 effect 同步维护 `lastDuoRef` 并确保由内屏（含 `inner-port`）合盖回外屏时显式退出全屏（`setFs(false)`）且收起停靠面板、复用同一 `<video>` 不断流；展开横置（`side-third`）打开「详情/选集/评论/图文」右侧停靠约 1/3、书本半折（`side-half`）扩宽至 1/2 对齐中折痕；坐姿半折（`seated`，含横向折痕与竖握半折小折叠）切为上半屏纯视频＋下半屏深色播控与面板台（`.duo-seated-deck` 在浅色主题下保留深色语义、玻璃与 `.article-body` 变量集，支持无视频图文帖查看与详情 tab 触发 `api.related(curId)`）。
- 展开态侧停面板（`.duo-dock-panel`）保持固定内容宽度，开合与视频区域同步（左侧舞台 `.feed-left-stage` 置 `--feed-sar: 0px`，`.feed-mobile-top-tools` 保留在 `inert={controlsLocked}` 之外并贴左侧舞台右上角避开侧栏与折痕；`.plat-android`/`.plat-harmony`/`.plat-ios`/`.plat-linux` 停用面板毛玻璃回退实色以防压住硬件 `<video>` 闪烁与 GPU 回读发热）；收起时内容随面板退场，但立即停止接收点按和返回操作。旋转或开启系统「减少动态效果」时不播放侧栏过渡。「更多」中的「播放设置」仍是独立伴随弹层（`<Sheet variant="companion">`，展开/方屏/横屏下走右侧抽屉），避开系统安全区与侧栏，书本半折时留在折痕右侧；窄栏中的「画面尺寸」可换行，设置列表可滚动。
- Duo 原生折痕区域优先于 WebKit 信号。横向折痕启用上屏视频和下屏播控，竖向折痕保留左右布局；画面和控件使用折痕的实际边界。iOS 开启「播放诊断日志」后，前台播放心跳额外记录视频帧提交、解码（若系统提供）与掉帧计数；布局日志记录 Duo 姿态。帧回调只能证明视频帧已提交给合成器，最终画面以真机录屏为准。
- 标准版与 TV 的「画面增强」共用 [`PictureEnhancementCanvas`](../../src/features/playback/PictureEnhancementCanvas.tsx)，
  每帧仅执行一次自适应锐化（片元着色器在支持 `GL_FRAGMENT_PRECISION_HIGH` 的设备上保持 `uv`/`texel` 为 `highp float`、颜色采样与锐化权重使用 `mediump` 以降低移动 GPU 寄存器与 ALU 功耗），放大倍率受视口物理像素（DPR 上限 `2`）与像素预算共同限制（`min(1.5, displayPhysicalScale, budgetScale)`，缩小展示时不再强行保底 `1×` 以避免竖屏像素过绘），零尺寸状态与显示尺寸仅由 `ResizeObserver` 与 `video.resize` 更新而不在每帧读取布局。启用时先显示原画，根据 `mediaTime` 结合 `playbackRate` 校准并持续平滑源帧间隔 `frameMs`，增强输出持续跟上才显示增强画面（生产构建仅在切入增强态时写入一次 `dataset.frames = "1"`；逐帧递增 `dataset.frames` 仅在开发、测试或调试标记下启用，避免 60 Hz DOM 属性写入）。
  WebGL 2 用同步对象，WebGL 1 用可用的异步查询扩展，每次最多提交一帧。看门狗采用按帧间隔动态计算的单次 `setTimeout`（仅在尚未武装或到期时重挂，避免逐帧 `clearTimeout`/`setTimeout` 重建抖动；稳态延长至 `150–250ms` 即 ~4–6 Hz，仅在临近超时或 `staleTicks > 0` 的疑似卡顿跟进期收紧至 60ms），仅在待完成帧接近超时阈值（`> 0.8 * limit`）时才调用 `poll()` 轮询 GPU 完成信号（在超时或预算判定前优先挽救已完成帧）、在成功完成帧时清零连续超时计数 `late`，并遵守 `!video.ended`；缺少可靠的视频帧回调或 GPU 完成信号、
  遇到纹理错误或跟不上播放时，当前播放会话只显示原画并停止增强工作（同时调用 `WEBGL_lose_context.loseContext()` 并归零 `canvas` 尺寸释放上下文与显存）。仅 `emptied`（及视频 `0×0` 尺寸）重置校准到 `probing`；`ratechange` 按倍速比缩放 `frameMs` 保持增强连续，`seeking` 暂隐而在 `seeked`（含暂停态同帧 `rAF` 重绘）立即恢复、暂停/等待/结束/`document.hidden`/非活跃页签（`active=false`）或宿主零尺寸期间停止看门狗 `setTimeout` 与 `rVFC` 回调并隐藏画布（短时切换根页签仅暂停渲染而保留已编译 WebGL 上下文，仅在 `suspended` 覆盖/后台/空闲 20 秒或卸载时释放上下文），不再因常规交互触发 2 秒重采样闪烁。
  `VideoSurface` 宿主容器自带内联 `position: relative; isolation: isolate; width: 100%; height: 100%; z-index: 0`（`<video>` `z-index: 1`），TV 版 `src/tv/tv.css` 补充 `.relative`/`.isolate`/`.w-full`/`.h-full` 且 `src/tv/player/player.css` 显式规定 `.tv-player-surface`（1）、`.tv-player-controls`（2）、`.tv-player-loading`/`.tv-player-message`（3）、`.tv-player-notice`（4）、`.tv-player-outro-bar`（5）层级，保证无 Tailwind 的 TV 端不会让增强画布盖住播控界面。
  [`isPictureEnhanceSupported()`](../../src/shared/api/api.ts)（`!isLinuxWebKit && !isIos && !isMacosWebKit`）因 WebKit 硬件解码 `<video>` 表面向 WebGL 纹理采样与帧同步存在底层限制，在 Linux WebKitGTK、iOS/iPadOS WKWebView 与 macOS WKWebView 上跳过增强渲染并隐藏标准版与 TV 设置页开关及设置搜索匹配（保留既有本地偏好不删；iOS/macOS `<video>` 仍保留 `crossOrigin="anonymous"` 以支持「微光效果」及 macOS「平衡音量」）。标准版强度控制锐化幅度，TV 使用标准强度。
  隐藏 `?sr=` 测试态使用的 [`SuperResolutionCanvas`](../../src/features/playback/SuperResolutionCanvas.tsx) 与 [`detailUpscaler.ts`](../../src/features/playback/detailUpscaler.ts) 在编译阶段预解析各通道 uniform 位置、采样器槽位与目标数组，避免逐帧拼接模板字符串与 `Map.get()`，并在初始化阶段一次性设置 `UNPACK_FLIP_Y_WEBGL`；`stopSchedule()` 在暂停、播放结束或宿主隐藏期间同步清理 `rVFC`、33ms 回退定时器、`renderCheck` `rAF`、`pausedRetryTimer` 以及在途 `renderFence`/离屏呈递缓冲，`checkRender()` 增加 `disposed` 与隐藏态守卫防止后台续排 `rAF`/重试定时器，切回前台时避免重复 `safeDraw`；在默认 `preserveDrawingBuffer: false` 下，隐藏态首次绘制将末级输出写入临时离屏 `presentFramebuffer`，待 `checkRender()` 将画布切为 `display: block` 时于同一 `rAF` 合成周期通过 `gl.blitFramebuffer` 直接呈递并释放临时缓冲，避免重跑整条着色器管线；仅在画布可见且同帧时跳过暂停重绘、仅在首帧/尺寸变化后检查 `gl.getError()`、`cas` 模式跳过未消费的 EASU 通道、仅在 `useDetail` 时分配 `detailScaledTexture`，`stop()` 清理全部 WebGL 资源并归零画布尺寸，同时仅在 `<canvas>` 实际脱离 DOM（`!canvas.isConnected`）后通过微任务调用 `WEBGL_lose_context.loseContext()`，避免因 `fit`/`active`/`variant` 变更或 StrictMode 重挂载损毁仍在复用的画布上下文。
  这些变化只影响画面输出，本地播放诊断（[`playbackDiagnostics.ts`](../../src/shared/diagnostics/playbackDiagnostics.ts) 仅在日志开启时运行 1 Hz 心跳定时器，且 `mediaSnapshot` 在 `readyState < 1` 时跳过读取 `video.seekable`，规避 Linux WebKitGTK 2.52 GStreamer 在 `HAVE_NOTHING` 态提前查询 `maxTimeSeekable` 将原生 MP4 时长锁死为 `0`）可记录增强启用、回退及其原因。
- 手动点「全屏」与系统旋转都以已经激活的剧集为锚点，不提交旋转、回弹或尚未落定的列表滑动
  （#350、#337）。进出移动沉浸全屏与桌面窗口全屏都会取消待定切剧；Windows 仍走原生窗口全屏，
  只展示当前条目（#270）。全屏以外，几何和目标条目都稳定的列表滑动仍可切剧。
- 标准版多集视频的系统媒体会话与播放页使用同一分集标题，不再为已有集名追加集号。没有有效集名时仍使用作品名和本地化集号。
- 跨平台系统媒体会话与后台播放控件（[`mediaSession.ts`](../../src/features/playback/mediaSession.ts)）：`Feed` 与图文内嵌 `Player` 统一通过 `useMediaSession` 按单调所有者令牌认领系统媒体会话，防止非活跃或隐藏播放器覆盖当前在播会话。全平台同步标准 Web `navigator.mediaSession`（元数据、播放态、夹紧安全范围并在切集/加载零时长过渡时重置的 `setPositionState` 与 `play`/`pause`/`previoustrack`/`nexttrack`/`seekbackward`/`seekforward`/`seekto`/`stop` 动作，并监听 `volumechange` 即时反映静音切换）；Android 标准版同步经 `window.__HG_ANDROID__`（均以桥接对象为接收者直调，兼容 Gin JavaBridge）驱动原生 `MediaPlaybackService` 通知栏/锁屏播放卡片、维持 `setBackgroundPlayActive`（计入 `isVideoPlayWanted` 防切后台瞬间暂停误关保活），并响应 `hg:media-action` DOM 事件（含 `MainActivity` 在 `onPause`/`onStop` 补派的 `bg_resume` 及 `recentSystemPause` 窗口，在保留显式用户暂停的前提下抵御 WebView 瞬时暂停；进度更新在播放期按 1.5 秒节流，播停/拖动/切条立即同步）；iOS 通过共享 Tauri 命令 `sync_native_media_session` / `clear_native_media_session` 与 `hg:media-action` Tauri 事件对接原生 [`ios_media_session.m`](../../src-tauri/src/ios_media_session.m)（按 `(playing, backgroundPlay, muted)` 去重同步：静音态仅停用宿主会话并被动停靠 `AVAudioSessionCategoryAmbient` 且 Web `playbackState` 保持 `none`，避免打断其他音乐或抢占灵动岛；有声起播/续播与取消静音前均先经 `beginIosAudioPlaybackPrep()` 同步激活独占 `AVAudioSessionCategoryPlayback` + `AVAudioSessionModeDefault` 再发起 `video.play()` 或清 `video.muted`，不经 IPC 重复传封面或进度心跳；配合 `Info.ios.plist` `UIBackgroundModes: audio` 与 Web `MediaSession` 支撑控制中心/锁屏/灵动岛播控、非静音期中断暂停与自动续播、拔耳机防外放，以及经 `usePlaybackActivity` 播放意图守卫的非静音后台音频续播）；HarmonyOS 经单飞行合并队列调用同一组共享 Tauri 命令（[`src-tauri/src/ohos_media.rs`](../../src-tauri/src/ohos_media.rs) → `MediaBridgePlugin.ets` `@kit.AVSessionKit` 与 `@kit.BackgroundTasksKit`）驱动播控中心卡片与 `AUDIO_PLAYBACK` 后台音频长时任务（按元数据、播放态、倍速、切换能力、后台开关与封面键摘要结合时钟推算进度漂移去重，立即事件 `>= 500ms`、常规事件 `>= 2000ms` 才同步，避免稳态播放每 1.5 秒重复发起 IPC），并订阅 Tauri `hg:media-action` 事件响应播控指令。封面图仅经受限离屏 `<canvas>`（常规最长边 `<= 256px` / `<= 180 KB` base64，iOS 紧凑限制 `<= 192px` 回退 `128px` / `<= 48 KB` base64 以提升灵动岛与锁屏解码稳定性）从已加载本地封面或 `<video>` 帧（排除 Linux WebKitGTK；加载有效本地封面期间不抢跑视频帧采样，回退采样按每条 `mediaKey` 限最多 2 次、间隔 3 秒冷却，遇 `SecurityError` 立即熔断；`timeupdate` 在 1.5 秒节流窗口内仅更新 `recentPlayingAtRef` 并早退）采样，绝不向原生桥接或日志传递原始上游媒体链接、token 或 Cookie（不变量 10）；停止、卸载或在「后台播放」关闭（及 iOS 静音）时切入隐藏态立即清理会话（前台短时切走根页签保留 300ms 宽限期，防止快速来回切页反复拆建原生通知栏/PiP 与重复传输封面，且已采集的同封面不重复离屏采样）。
- Android 标准版开启「后台播放」后，隐藏且不在画中画时，系统暂停只撤销播放意图、停止加载并让 WebView 休眠，保留当前 `mediaKey` 的暂停卡片。卡片不算 `bgKeepAlive`，不阻止解码器按原有规则挂起；暂停卡片不提供切集与拖动，避免重新拉流。系统「播放」与切换键恢复都经过 `media_session`，只唤醒仍活跃的同一条目。若 WebView 休眠令定时器延迟，续播前先按绝对截止时间检查并执行到期动作。被动暂停时允许短暂恢复，4.5 秒后仍暂停则转为等待手动播放；停止、后台定时到期、切走或卸载不保留该入口。原生卡片保留时限与熄屏处理见[平台壳](platform-shells.md)。
- 全端小窗播放 / 画中画（[`pip.ts`](../../src/features/playback/pip.ts)、[`webPip.ts`](../../src/features/playback/webPip.ts)、[`desktopMiniPip.ts`](../../src/shared/model/desktopMiniPip.ts)、[`DesktopMiniPipOverlay.tsx`](../../src/app/shell/DesktopMiniPipOverlay.tsx)、[`desktop-mini-pip.css`](../../src/styles/desktop-mini-pip.css)）：标准版桌面三端（Windows / macOS / Linux）通过 `desktop_mini_pip_enter` / `desktop_mini_pip_capture` / `desktop_mini_pip_exit` 提供原生无边框迷你悬浮小窗（横竖屏通用、最小 `240×150`、自动置顶、悬停极简播控、拖拽与缩放记忆于 `hghubx_mini_pip_v1`、`P` 快捷键与 `Esc` 退出；纯浏览器回退 Web PiP）；移动端在全屏顶栏工具组（受 `hiddenPlaybackButtons` 中的 `pip` 开关控制）与「更多」快捷控制中心统一提供手动「小窗播放」入口，图文详情内嵌 [`Player.tsx`](../../src/features/playback/Player.tsx) 同步提供按钮与桌面 `P` 快捷键。Android 调用既有 `enterNativePip()` 并保留退后台自动画中画；iOS / iPadOS 在点击同步调用栈内触发 `webkitSetPresentationMode("picture-in-picture")`（回退 `requestPictureInPicture()`），全链路经 `bindVideoWebPipEvents` 监听非冒泡 `webkitpresentationmodechanged` 并向原生 `ios_media_session` 同步 `pipActive` 以保持画中画期间 `AVAudioSession` 不被退后台停用；HarmonyOS ArkWeb 调用标准 `requestPictureInPicture()` 并在画中画期间通过 `effectiveBgPlay = owner.backgroundPlay || owner.pipActive` 维持后台媒体会话不断开；`AmbientGlow`、`PictureEnhancementCanvas` 与 `SuperResolutionCanvas` 通过 `subscribeAnyPip` 在任意画中画或迷你小窗期间停表暂停以直出原生 `<video>`。
- Android 原生自动画中画（[`nativePip.ts`](../../src/features/playback/nativePip.ts)、[`src/styles/ios.css`](../../src/styles/ios.css)）：复用 `useMediaSession` 的单活跃播放所有者与本地化按钮标签，`isNativePipActive()` 热路径仅读取由 `hg:native-pip`、捕获阶段 `visibilitychange`、`enterNativePip()` 与首次初始化探测维护的 JS 缓存状态（避免视频帧期高频穿透同步 JNI `isInPipMode()`，`isNativePipSupported()` 亦按桥接实例与方法缓存）；经带接收者绑定的 `__HG_ANDROID__` 方法同步 `autoPip`（`hghubx_auto_pip_v1`，默认开启，支持用户手动关闭）、播放态、上下切换能力、视频宽高比与可见视频区域 `sourceRectHint` 给原生 `__HG_ANDROID__.updatePipState`（`sourceRectHint` 经 `ResizeObserver` 与被动 `resize`/`orientationchange`/`fullscreenchange`/`scroll` 失效监听结合 `<video>` 尺寸、类名与视口缓存，摘要未变时跳过 `JSON.stringify` 与桥接调用；停止/失活时调用 `clearPipState` 关闭自动进入并解绑监听，首页根层级返回退后台亦在 `shouldAutoEnterPip()` 为真时优先进入画中画）；`VideoSurface` 宿主容器以 `data-hg-video-surface="1"` 标识并由 `nativePip.ts` 对唯一活跃视频附加 `data-hg-pip-target="1"`。进入原生画中画时 `html.native-pip` 隐藏全部壳层、播控 HUD、弹层、提示与 GPU 画布，并在不使用 `:has()`（保持 Chrome 66+ 兼容）的前提下清除 `Feed` 与 `PostDetail` 全部祖先容器的 `transform`/`filter`/`backdrop-filter`/`perspective`/`contain`/`container-type`/`z-index` 防止锁住 `position: fixed`，使活跃 `<video>` 铺满小窗（`100vw × 100vh`，黑底 `object-fit: contain`）；`useFeedViewport` 在画中画期间忽略小窗尺寸引起的横竖屏自动全屏与滚动切换。画中画窗口被主动关闭（`dismissed: true`）时：若「后台播放」关闭则立即暂停视频、停止 HLS 加载并清理 `MediaSession`；若「后台播放」开启且仍具播放意图则无缝保持后台音频与系统媒体通知卡片。
- 媒体错误：hls fatal 与原生 `mediaErrorMessage` 均经 `formatErrorWithCode` 输出统一媒体代号
  （`HTTP_403`/`HTTP_451`/`HTTP_404`/`HTTP_410`/`HTTP_504`/`MEDIA_TIMEOUT`/`MEDIA_NET`/`MEDIA_DECODE`/`MEDIA_LOAD_FAILED`/`MEDIA_CODEC`/`MEDIA_ERR`），诊断细节写入 `window.__hlsErr` 与日志；
  原生 `MediaError.code = 4` 只表示资源未能加载，不断定编码不受支持；`MEDIA_CODEC` 保留给 hls.js 明确报告的编码错误。
  手动重试走同一个 `useProxyPlaybackRecovery` 路径。
- 「平衡音量」（`balanceVolume.ts`，`hghubx_app_v1.balanceVolume`，默认 `false`）：在支持 MSE + Web Audio 的桌面端（Windows WebView2、macOS WKWebView、Chromium Linux）与移动端（Android、HarmonyOS）设置页展示入口并应用于 Feed 与图文内嵌 `Player`（排除 iOS 原生 AVPlayer 与 Linux WebKitGTK，且运行期 `setBalanceVolume` 同步按 `isBalanceVolumeSupported()` 兜底标记 `unsupported`）；共享 `AudioContext` 使用 `latencyHint: "playback"` 并按 `(AudioContext, video)` 缓存复用 `MediaElementAudioSourceNode`，首次有效手势（`pointerdown`/`click`/`keydown`/`touchend`，在 `AudioContext` 进入 `running` 前保持监听）解锁后挂接输入侧原始 RMS 分析（100ms 采样周期、保持等效平滑时间常数）、扣除 `video.volume` 偏移的慢速 AGC 与峰值限幅器（生产音频图由 `limiter` 直连 `wet`，不串联测试专用的 `outputAnalyser`；仅在调用 `getBalanceVolumeMetrics()` 或存在测试探针标记时才按需从 `limiter` 旁路挂接 `outputAnalyser`）；关闭时在 200ms 交叉淡出后断开湿声支路（含已挂接的旁路 `outputAnalyser`，同元素重新开启时重连）；`<VideoSurface>` 卸载时调用 `disposeBalanceVolume(video)`：仅在 `<video>` 实际脱离 DOM（`!video.isConnected`）时销毁链并清除定时器、解绑全部 5 个媒体事件监听与 `.disconnect()` 全部已创建节点（6 个核心节点及按需创建的 `outputAnalyser`），在 StrictMode 模拟清理期（元素仍在 DOM）保留干声通路不静音；切换音量/静音（`volumechange`）、重新挂接或切源（`loadstart` 重置增益与统计）后等待 180ms 缓冲区稳定再采样，缓冲态（`readyState < 3`）跳过 `tick()`；跨源无 CORS 源不挂接 `MediaElementAudioSourceNode`（标记 `unsupported`），页面失活、暂停、等待可读源或未挂接即退出/关闭时均调度 `scheduleContextIdleCheck` 在无在播元素时挂起 `AudioContext`。
- 自定义「跳过片头 / 跳过片尾」（仅在设置页 [`SkipIntroOutroSetting.tsx`](../../src/features/settings/SkipIntroOutroSetting.tsx) 与 TV 端 [`src/tv/SettingsPage.tsx`](../../src/tv/SettingsPage.tsx) 调整，分别持久化于 `hghubx_app_v1` 与 `hghubx_tv_playback_v1` 的 `skipIntroSecs` / `skipOutroSecs`，范围 `0–600` 秒、默认 `0`）：标准版 `Feed` 通过 `VideoSurface` 的 `skipTiming`（单集/末集 `"intro"`，有下一集 `"both"`）驱动，TV 端由 [`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx) 驱动；历史续播、代理/切页恢复或用户手动拖动优先于自动跳过，且仅在总时长至少比跳过区间多 15 秒时触发；无下一集时片尾跳过不提前中断播放（TV 端片尾跳过还需同时开启「作品内自动续集」`autoplayNext`）；到达片尾窗口时先展示 5 秒可取消倒计时提示（支持「取消」或「立即下一集」，TV 端按返回键也可直接取消；暂停、拖动或失活时自动取消倒计时），取消后本集不再重复触发。
- 「定时退出」（[`sleepTimer.ts`](../../src/shared/model/sleepTimer.ts)、[`SleepTimerHost.tsx`](../../src/shared/ui/SleepTimerHost.tsx)、[`SleepTimerSetting.tsx`](../../src/features/settings/SleepTimerSetting.tsx)）：纯外部状态 store（不依赖 `store.tsx`，标准版与 TV 版共用），支持关闭、「播完当前集」、15/30/45/60/90 分钟预设、1–480 分钟自定义时长与运行时一键 `+15 分钟` 延长；桌面播控条（[`PlayerControls.tsx`](../../src/features/playback/PlayerControls.tsx)）、移动端「更多」面板（[`PlaybackSettingsPanel.tsx`](../../src/features/feed/PlaybackSettingsPanel.tsx)）、标准版设置页「播放」分组及 TV 端「播放选项 / 设置 → 播放」均提供统一入口。倒计时使用墙钟 `endsAt`（关闭时零定时器），剩 30 秒发出轻提示；「播完当前集」在 `VideoSurface`（含片尾跳过与近片尾兜底）及 TV `PlayerPage` 切集前经 `consumeSleepTimerEpisodeEnd()` 拦截，暂停播放且不自动跳下一集。到点后立即经 `hg:sleep-timer-fired` 暂停全部 `<video>`/`<audio>`、清除播放意图并停止 HLS 加载、预留 260ms 落盘观看进度：桌面三端（Windows / macOS / Linux）调用 [`exitApp()`](../../src/shared/lib/appLifecycle.ts) 退出应用，Android / Android TV 经 `exitApp()` 安全退回后台（避免 `finishAffinity` 延迟终止进程导致闪退）；依不变量 14 注明底层限制：iOS 与 HarmonyOS 受系统应用生命周期规范限制不允许应用主动终止进程，到点后统一暂停播放、停载并弹出提示。
- 「OLED 防烧屏」（[`OledBurnInGuard.tsx`](../../src/shared/ui/OledBurnInGuard.tsx)，默认关闭）：保留静态
  界面位移与待机暗屏；暂停/静止时，标准版在无操作 3 分钟后、TV 版在 2 分钟后开启暗屏遮罩（TV 版文案使用 `tv.pressAnyKeyToWake`）。
  TV 版位移通过 [`src/tv/tv.css`](../../src/tv/tv.css) 的 `transform: translate3d(var(--oled-shift-x, 0px), var(--oled-shift-y, 0px), 0)` 作用于 `.tv-sidebar` 与 `.tv-player-controls`（兼容 Chrome 36+，不依赖 Chrome 104+ 独立 `translate:`），在 `prefers-reduced-motion: reduce` 下跳过像素偏移与屏保文案漂移；同时经 [`src/tv/remote.ts`](../../src/tv/remote.ts) 的 `subscribeRemoteActivity` 与 `registerRemoteInterceptor` 接入统一遥控器控制器（保持每 WebView 单一键盘监听）：遥控器按键操作会重置待机计时，暗屏遮罩激活期间任意遥控器按键与原生 `app/back-button` 返回事件均在模态框、长按与页面栈之前被最先消费以唤醒画面，不透传触发下层焦点移动、确认或退出应用。
  播放控件只由上述闲置设置淡化与隐藏，不再受防烧屏的播放淡化计时影响。TV 版播控 HUD（[`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx)、[`src/tv/player/player.css`](../../src/tv/player/player.css)、[`src/tv/preferences.ts`](../../src/tv/preferences.ts)）以稳定 `key={`${sourceKey}:${key}`}` 在切集与切画质期间复用 `<VideoSurface>`、`<video>` 与 `hlsPoolRef`，并将 2 Hz `useMediaSpeed` 轮询下沉至叶子组件 `TvPlayerLoadingBadge`、下集预热纳入 `isCurrentPlaybackBufferedSmoothly()` 门控；提供顶栏状态胶囊（倍速、`HEVC`、跳过片头片尾）、带旋钮与亮底暗晕焦点环的进度滑块、SVG 图标操作行，并与标准版对齐 `0.5×`–`5×` 倍速序列及「标准」/「高清 HEVC」画质标签。遥控器播控契约：快进/快退沿用 `previewSeek` 预览累加并新增 750ms 停手防抖自动提交（按确认立即跳转、按返回立即取消，异常/弹窗/切集/卸载时清理计时器）；全屏隐藏 HUD 且非片尾跳过期按「下」/「上」直切下一集/上一集（长按 `repeat` 忽略防连跳，边界顶部轻提示 4 秒，按确认仍只唤出 HUD 不切换暂停），遥控器 `ChannelUp`/`ChannelDown`（`166`/`167`）与 `MediaTrackNext`/`MediaTrackPrevious` 同步触发切集与顶部飘字反馈；HUD 展开时「上」/「下」保持常规控件焦点移动。

## 约束与失败行为

- HLS 每个连续故障期最多 4 次恢复。`MANIFEST_LOAD_ERROR` 与
  `MANIFEST_LOAD_TIMEOUT` 必须用 `loadSource(url)`，不能只 `startLoad`；
  其他网络错误用 `startLoad(currentTime)`；媒体错误先 `recoverMediaError()`，
  再 `startLoad(time)` 并恢复播放意图。
- 被覆盖的播放页保留 pending 错误，但不发请求；取消/销毁后计时器和 pending
  必须清空。没有这个边界，首页会同时为多张卡片恢复清单。
- hls.js 配置禁用 interstitials/content steering，`preferManagedMediaSource:false`；
  iOS 关闭 worker。媒体层还会移除 playlist 中可派生请求的 URI 字段。
- 「设置 → 播放 → 过滤 HLS 插播广告」默认关闭（关闭时媒体层零分配跳过、无行为或性能影响），
  前端（标准版与 TV 版）持久化偏好，切换时经 `hls_ad_filter_set` 同步媒体层并在状态变化时使
  `PL_CACHE` 失效。开启后媒体层改写 `/hls` 清单时仅对含 `ENDLIST` 的 VOD 清单做多信号广告剔除
  与状态重建（含异源 Host/目录短块、AES 内明文短块、重复分片 URI、`adjump` 路径与长片孤立短块，
  配 40% 总量熔断），并对隐式 IV 加密正片按原始序号保 IV（前贴递增 `MEDIA-SEQUENCE`、中插补
  显式 `IV=0x...`），不破坏加密流播放。
- iOS AVFoundation 不能读 `hg://`，HarmonyOS ArkWeb（Chromium Blink `ResourceMultiBufferDataProvider::DidReceiveResponse`）仅对 `http://`/`https://` 解析 `206`、`Content-Range` 与 `Accept-Ranges`（对 `hg://` 忽略 `Content-Range` 并将文件长度锁死为首个 512 KiB `Content-Length` 导致播几秒即触发 `ended`），因此 iOS 与 HarmonyOS 原生 `<video>` 统一通过 `ios_media_http` 的临时 loopback
  capability 提供 `/hls` 与 `/seg`；不支持 `/img`，也不把该端口暴露成通用代理。
- Linux WebKitGTK 没有 MediaSource 时由 GStreamer 播 HLS；`linux_http` 绑定失败时
  播放会失败而不是静默切到自定义协议。端口必须和 `src/shared/api/api.ts` 的 `LOCAL` 常量一致。
- 原生播放器只为仍连接的当前媒体报告原生错误码。标准版 Feed 对前台当前集尚未成功起播时的
  原生错误码 2 或 4 自动重新解析一次（见 [Feed 与详情](feed-and-detail.md)）；仍失败时按原有顺序尝试降清晰度
  或显示错误。图文内嵌播放器和 TV 保留自身的错误恢复入口。

## 播放诊断

- 「设置 → 诊断与日志 → 播放诊断日志」是统一入口。一次导出保留启用期间的源调用和取页阶段（见 [视频源插件](source-plugins.md)）、媒体代理结果、播放器开始加载、首帧数据、起播、缓冲和恢复事件。取页耗时与首帧／起播耗时分开，诊断不额外发起请求、不改变任何失败恢复。
- 只记录脱敏编号、阶段、状态、时间、可观察到的缓存与失败类别，不记录实际播放地址、请求内容或凭据。前端最多一批写入在途，后端写入有队列与单条大小上限；记录因积压、超限而丢弃，或跨 IPC 写入未获确认时，下次成功写入会注明数量。落盘换卷和导出保留各自上限（见 [存储与偏好](storage-and-preferences.md)）。

## 验证命令

```sh
pnpm build
pnpm test:playback-lock
pnpm test:playback --scenarios seek,legacy,lifecycle,gesture,proxy,portrait-fit,ios-native,recovery,review,tv
pnpm test:playback --scenarios fullscreen-identity
pnpm test:playback --scenarios super-resolution,super-resolution-2x,super-resolution-detail
node scripts/test-picture-enhancement.mjs
pnpm test:home-controls
pnpm test:ui-resilience
node scripts/test-ios-native-media.mjs
node scripts/test-mobile-orientation.mjs
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

`pnpm test:playback-lock`（[`scripts/test-playback-lock.mjs`](../../scripts/test-playback-lock.mjs)）用于回归验证 `PlaybackLock` 的 `nudge` 计时（含高频重渲染与动态切换 `hideUnlockUntilTapped`）、桌面 2.2 秒视觉隐藏后 `Tab` 焦点可达与不困焦、盲点防误触与遮罩拖出/快速 `Tab` 放行、`Space`/`Enter` 解锁、悬停/聚焦分离及 `active=false` 下的 `inert` 重置。
`pnpm test:playback` 使用本地 HLS fixture，需要 FFmpeg 和 Chromium；它不能替代
iOS WKWebView、Android WebView、Linux GStreamer 的实机矩阵。`test:ios-native-media`
检查前端传输契约，不证明真机 AVFoundation 已通过。上述命令是验证入口，不代表本轮已经运行。
现有 [`gesture` 场景](../../scripts/test-playback.mjs) 通过 Chromium 触摸输入检查单击延迟 `DOUBLE_TAP_MS` 后切换清屏、双击期间无 HUD 闪烁且切换播放、全屏直达长按 280ms 零位移进入 2×、
横向为主的斜滑加档与反向降档、顶部 36% 锁定区与单手相对上滑 ≥64px 待锁及向下回拉取消、以及在锁定态松手才锁定。
`fullscreen-identity` 属于标准版 CI 核心分片：从第 2 条视频验证手动全屏前的过时滚动偏移、
CSS 横屏到系统横屏、自动旋转回合和退出时的列表重锚；Windows 分支验证窗口全屏调用、
活动条目的可见性与全屏合成样式，不验证 WebView2 硬件叠加层。
`tv` 场景入口是 `scripts/test-tv-remote.mjs`（mock Tauri IPC、真实 TV bootstrap，含 `picture-enhancement-tv-stacking` 验证 TV 端 `isolate` 分层、`/seg` `crossOrigin="anonymous"` 与增强画布持续出帧）。视口 resize 后
必须等焦点提交并断言 `activeElement` 命中目标控件（未命中重试一次），再读焦点派生样式；
不得在与 resize 同一次 evaluate 里同步断言 `:focus` 样式。

## 弹幕叠加层（`src/features/danmaku/` 与 `src-tauri/src/danmaku/`）

- 协议与后端：独立模块 `src-tauri/src/danmaku/`（`danmaku_test_server`、`danmaku_search`、`danmaku_bangumi`、`danmaku_match`、`danmaku_fetch_comments`、`danmaku_fetch_url`、`danmaku_source_fetch`）兼容弹弹play v2 JSON、B 站标准 XML、DPlayer JSON 与源插件原生 `danmaku` 返回；单响应上限 `12 MiB`、超时 `45s`、不放宽 CSP。日志与错误仅包含脱敏后的主机与状态码，不含令牌/路径/查询参数。
- 网络与局域网边界：默认严格要求公网 `https://` 并复用共享连接池与 DNS 固定；用户可在单条服务器配置中显式开启「允许局域网或明文 HTTP」，仅对该服务器放行 `http://` 与私网/回环地址并强制绕过系统代理、锁定重定向同主机。
- 匹配与限流保护：支持按源记忆「本源自动加载弹幕」（默认仅按需开启，避免对成人/无需弹幕源与快速划切请求打爆限流）；起播稳定 `400ms` 后才发起自动匹配（已有绑定或源原生弹幕为 `150ms`）；首次 `danmaku_match` 命中即刻返回拉取 `comment/{episodeId}`，并在弹幕展示后后台异步预取完整分集列表供切集复用；同一播放会话起播解锁后暂停/继续不中止请求也不清空已加载弹幕；提供手动搜索、换集绑定、时间偏移（`±0.5s`/`±5s`）、样式与关键词/正则屏蔽、重复合并。
- 渲染与平台限制：[`DanmakuCanvas.tsx`](../../src/features/danmaku/DanmakuCanvas.tsx) 与 [`danmakuEngine.ts`](../../src/features/danmaku/danmakuEngine.ts) 使用单 `<canvas>` + 离屏文本位图 LRU（256 项）叠加于 `VideoSurface`，加载或 seek 后即时预铺最近 4 秒内的至多 12 条弹幕以避免空白等待；暂停、失活、`document.hidden` 或原生画中画时立即停表（依不变量 14：系统原生画中画仅接管 `<video>` 视频轨本身，无法叠加 WebView Canvas 弹幕，退出画中画后自动恢复）。

## 直放内核与媒体库（P0）

- 标准版和 TV 版从切换视频源面板选择服务器，标准版「我的」保留跳转入口，使用原有播放控件。Emby、Jellyfin 输入服务地址、用户名和密码，也可切换到用户 ID 与访问令牌；Plex 使用服务地址和令牌；WebDAV 使用目录地址、用户名与密码。支持分页浏览和原文件直放，不请求转码；P1 的进度同步范围见下文。服务器选择与普通源独立。
- 「直放内核」只影响直放视频。自动模式下，媒体库优先原生，普通视频先用原网页播放器。仅对活动、前台的直放会话观察解码错误或连续走时而无画面尺寸、已有视频帧计数停止增长的情况。暂停、跳转、等待和后台不累计；尺寸正常但计数器不可用时不凭零值判错。HLS、FLV 仍沿用原路径。
- `native/EngineBoundary.tsx` 按播放地址、逻辑流和测量标识隔离切换，保留进度和播放意图；原生失败后回网页一次，不循环切换。原生控件适配层的媒体元素只承载时钟和事件，不加载第二份媒体。网页专属的画面增强、微光、音量均衡和画中画在原生路径未保证等效。
- 验收：分别覆盖有声音无帧、暂停中切换、切集和离开返回、失效连接、无原生库、遥控器及熄屏。须核对画面实际更新、单路音频和恢复位置；时钟走动不是出帧证据。

## 音轨、字幕、章节与媒体库进度（P1）

- 标准版从控制栏或「更多」进入「音轨、字幕与章节」；TV 从播放选项或媒体库控制栏进入。通过 `VideoHandle.tracks/selectTrack` 获取当前会话的选择项。网页路径受浏览器暴露的音轨、字幕轨和章节提示限制；不推测无权限的资源。内嵌章节优先，媒体库可用服务端章节补充。字幕编号 `-1` 为关闭。菜单操作失败不触发播放内核切换。
- Emby、Jellyfin 在打开条目时读取用户续播位置，开始、暂停、继续、跳转、播放中约每 15 秒及退出时依序上报。网络失败不阻断直放，元数据不可用时本次不回写，避免覆盖未知进度。此契约取代 P0 的不回写限制；不轮询其他设备，不主动标记已看。Plex 按影片的 ratingKey 同步时间线，缺少标识时只保留本机进度。WebDAV 保持只读。
- 验收重点：两条音轨、字幕开关、章节定位、切集期间旧菜单失效；另用同一用户在服务端与客户端轮换续播，检查暂停、结束、断开连接和网络中断。构建通过不代表实服或解码器已验证。

### 直放续播与会话关闭

网页内核的直放历史起点在本次媒体的元数据就绪后应用一次，不覆盖已发起的定位、换源恢复或显式暂停。历史续播等待期间忽略初始零秒通知。媒体库断开先结束本会话的活动上报，再等待本会话已排队的写入，最长五秒后释放；网络失败或超时不保证服务端已保存。其他媒体库不等待该队列。

## 媒体库浏览和直放（P2）

- 标准版和 TV 版复用 `useLibrary`。一次打开最多保留八个连接，切换时保留各库的目录、分页和选中项；「全部媒体库」仅汇集各连接已加载的根目录，重名时标注所属服务。标准版可搜索当前目录已加载的标题。断开时释放当前连接。选择「保存并连接」的服务器保留在本机，关闭页面和断开都不等于删除。
- 目录条目的年份、季、集和简介均可缺省。服务端返回的目录和影片可以通过类型补全缺失的属性；多版本媒体按序选取第一个受支持的容器和对应标识，跳过明确同时禁止两种直放模式的版本。旧版 Jellyfin 根目录仅遇 404 时尝试用户目录。Plex 原文件无扩展名时使用服务端的容器信息。WebDAV 列目录时只解析本页文件名，标准版打开文件详情时再读取同目录的同名 NFO。
- 选择影片后读取续播信息，失败仍可直放。开启播放诊断后，`library.list`、`library.open`、`library.stream`、`library.native_ready` 和 `library.native_fallback` 分别表示读到目录、准备起播、首段或异常响应、内核就绪和回退。仅记录数量、布尔状态和状态码，不记录地址、标题或凭据。就绪不等于已经显示首帧；验收仍须目视确认画面更新、拖动和返回。

### 独立媒体库

标准版从「切换视频源」添加、选择和管理服务器，电视版保留片库导航。标准版页面为 LibraryPage，TV 的媒体库与原收藏片库分离。首次进入读取本机保存列表，优先重连最近选择的服务器；失败后由用户重试或编辑，不改选普通源。选片只使用该服务器签发的本地媒体标识，播放会话按文件隔离，普通代理变更不触发媒体库重新取流。直放就绪并不证明已经出画。

已保存服务器按连接分别记录最近观看和续播点，重新连接后重新签发文件标识。优先读取服务端进度；无远端同步或读取失败时取本机进度。未保存的临时连接不写本机观看记录。验收时需对照应用重启、断开和删除、普通源切换、播放进度以及删除后旧连接的行为。

### 服务器作为当前视频源

标准版选中已保存服务器后，首页、分类和搜索共享一个按选择代次挂载的连接，影片、目录、历史分别使用宿主签发的条目标识。首页与分类复用原分类轮播和海报卡片，桌面播放复用 PlayerControls，返回与标题悬浮在画面内；Emby、Jellyfin 和 Plex 支持最新添加和服务端搜索，搜索只展示首批，其他协议在目录内筛选。返回上层不切换到普通源。媒体库播放仅构造本地分片路由，手动重试重建播放器并保留时间，不展示普通源的站点验证和线路菜单。电视版从切源面板进入专用片库页。

标准版选中服务器后，「我的」合并当前服务器的续播首批与本机最近观看，按条目标识去重，服务端失败仍保留本机记录；Emby 和 Jellyfin 额外按需读取当前账号首批视频收藏，读取失败不显示空收藏。影片从片架或轮播按需加载独立资料，目录缺简介不影响详情请求，剧集与续播优先直达。普通源的详情和账号请求不得用于服务器条目。

### 服务器元数据

按服务器目录浏览剧集、季、分集，季号为零时展示特别篇。详情读取原名、年份、评分、分级、类型、演职员、时长和所选文件的媒体轨道；字段缺失不虚构。Emby、Jellyfin 支持服务端收藏读写，Plex 不以评分替代收藏。标准版允许手动导入 NFO，按条目类型和已知季集校验。

外部资料查询默认关闭。手动查询或开启本次连接自动补全后，按需向 TMDB 发送编号，或片名与年份；季、集使用剧编号或剧名与首播年份，附季号和集号。关闭自动补全即撤销令牌并中止未完成的补全请求。补全不参与播放鉴权、进度同步，也不修改服务端资料。见[媒体库资料补全](network-proxy-media.md#媒体库资料补全)。
