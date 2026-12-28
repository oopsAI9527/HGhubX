# 网络、代理与媒体

## 责任与边界

网络层负责通用 HTTP(S) 客户端缓存、系统/自定义代理、DNS 解析与地址固定、逐跳重定向、超时与
有限重试、媒体字节下载、诊断和脱敏；业务接口的协议封装、请求信封与加解密已全部交由 QuickJS
视频源插件通过受限 `host.fetch` 与 `host.crypto` 承担，Rust 壳不包含站点专属网关协议。
媒体层复用同一套网络策略，把封面、HLS 清单、密钥和分片经本地路由交给 WebView/原生播放器。

不在这里负责：线路候选与持久化（见 [upstream-lines.md](upstream-lines.md)）、播放器的 HLS 恢复
状态机（见 [playback.md](playback.md)）、平台监听器的生命周期（见
[platform-shells.md](platform-shells.md)）。

## 事实来源

- 下载与重试：[`src-tauri/src/net/edge.rs`](../../src-tauri/src/net/edge.rs) 的 `retryable_error()`、
  `with_retry()`、`fetch_bytes()`、`fetch_bytes_with_url()`；带可选 Range/If-Range 的逐跳媒体 GET 与
  可续传正文读取在 [`src-tauri/src/media_fetch.rs`](../../src-tauri/src/media_fetch.rs) 的
  `get_with_dns_headers()`、`fetch_body()` 与 `fetch_and_decode_image()`（按可选 `source_id` 执行 2 次尝试、单次 6 秒、总时限 10 秒的图片拉取与解密解码）。普通媒体分片在响应体中途截断且拥有强
  ETag 与可信总长度时，按已收字节通过单区间 Range/If-Range 在同一请求预算内续传。续传仅接受
  identity 编码响应，严格校验 Content-Range、与实际 Content-Length 一致的总长度、ETag、最终地址
  和大小上限；超过声明总长度或单轮没有新增字节时立即退出内层续传，交外层重试并退避。校验与续传
  协议错误不触发公网 DNS 回退。清单、图片与带最终地址的清单读取不启用续传。所有流式分块读取继续向
  [`src-tauri/src/media_stats.rs`](../../src-tauri/src/media_stats.rs) 的无锁原子计数器 `MEDIA_RX_BYTES`
  累计接收字节，供前端缓冲态经 `media_rx_bytes` 计算实时网速；`edge_redirect_target()` 仅用于
  `#[cfg(test)]`）。
- 源沙箱 HTTP 与加密原语：[`src-tauri/src/source/runtime.rs`](../../src-tauri/src/source/runtime.rs) 的
  `host_http_request()`、`send_host_attempt()`、`run_crypto_op()`（`host.fetch` 与 `host.crypto`）。
- 线路基准同步：[`src-tauri/src/net/line.rs`](../../src-tauri/src/net/line.rs) 的
  `base()`、`sync_base_for_source()`、`normalize_base()`。
- 客户端、连接池与 DNS 固定：[`src-tauri/src/net_pool.rs`](../../src-tauri/src/net_pool.rs) 的
  `PoolKey`、`DnsPinCache`、`PinnedDnsResolver`、`get_or_create_pool()`、`ensure_host_pinned()`、
  `ensure_proxy_caches_warm()`、`system_proxy_matcher()`、`system_proxy_route_info()`、
  `system_proxy_fingerprint()`、`gnome_proxy()`、`is_connectish_error()`、`extract_error_host()`、
  `invalidate_host_pin()`、`heal_host_dns()`、`heal_host_for_error()`、`clear_proxy_pools()`、
  `clear_all_pools()`、`clear_proxy_caches()`、`apply_transport_defaults()`、`evict_if_system_slept()`、`evict_pools_on_resume()`；
  [`src-tauri/src/net/client.rs`](../../src-tauri/src/net/client.rs) 的
  `build_client()`、`ProxyRoute`、`client_for_dns()`、`prefers_public_dns()`、
  `mark_public_dns()`、`refresh_client()`、`refresh_client_if_transport_changed()`、`heal_proxy_transport()`、
  `RequestScope`、`request_scope()`、`transport_scope()`、`refresh_media_scope()`、`get_with_dns()`
  （共享状态与代次定义于 [`src-tauri/src/net/mod.rs`](../../src-tauri/src/net/mod.rs)）；
  `reqwest`（0.13）精简启用 `rustls-no-provider`、`system-proxy`、`socks`、`gzip`、`json`、`http2`（不含 `brotli`/`charset`/`query`），并通过 `net_pool::rustls_client_config()` 预配置复用已有 `ring` 与 `webpki-roots`（不引入 `aws-lc-rs`，不依赖 Android JNI 或 HarmonyOS 系统证书路径）。
- 代理配置：[`src-tauri/src/proxy.rs`](../../src-tauri/src/proxy.rs) 的 `Mode`、`Config`、
  `bind()`、`set()`、`normalize_proxy()`、`write_atomic()`（前端配置入口位于 [`src/features/settings/ProxySettings.tsx`](../../src/features/settings/ProxySettings.tsx) 与 [`src/features/settings/proxyUrl.ts`](../../src/features/settings/proxyUrl.ts)，将可选「用户名」与「密码」在提交前统一按百分号编码合入规范代理地址并在回填或整框粘贴带凭据链接时自动拆分解码；前端与 `normalize_proxy()` 均显式拒绝 `socks4`/`socks4a` 携带认证信息并返回 `error.proxySocks4AuthUnsupported`，空白用户名配非空密码返回 `error.proxyAuthMissingUsername`）；进程代理环境变量快照（`HGHUBX_PROXY`/`HTTP(S)_PROXY`/`ALL_PROXY`）缓存在 [`src-tauri/src/env.rs`](../../src-tauri/src/env.rs) 的 `proxy_env_snapshot()` 并随 `clear_proxy_env_cache()` 失效；系统探测在
  [`src-tauri/src/net/proxy_env.rs`](../../src-tauri/src/net/proxy_env.rs) 的
  `proxy_override()`、`system_explicit_proxy()`、`gnome_proxy()`（委托 `net_pool.rs` 单飞 SWR
  `gsettings list-recursively org.gnome.system.proxy`，`XDG_CURRENT_DESKTOP`/`DESKTOP_SESSION` 明确为非 GNOME/GTK 桌面时直接跳过，缺失 `gsettings` 时永久缓存 `NotFound`）、
  `windows_proxy_enabled()`、`macos_proxy_enabled()`（设置页 `proxy_state` 与诊断 `diagnose` 经 `spawn_blocking`
  在后台线程池执行 `scutil --proxy`/系统代理探测，保持 `env_proxy` 与 `system_proxy` 语义分离）。
- 公网 DNS 回退：[`src-tauri/src/media_dns.rs`](../../src-tauri/src/media_dns.rs) 的 `HOST`、
  `BOOTSTRAP`、`resolve()`、`answers()`、`eligible()`、`Routes`。
- 地址策略：[`src-tauri/src/network_policy.rs`](../../src-tauri/src/network_policy.rs) 的
  `strict_security()`、`parse_target()`、`parse_target_with_mode()`、`allowed_ip()`、
  `resolve_target()`、`redirect_target()`。
- 媒体入口与整形：[`src-tauri/src/media/mod.rs`](../../src-tauri/src/media/mod.rs) 的
  `LOCAL_ORIGIN`、`handle()`（返回 `Response<Cow<'static, [u8]>>`，`MediaBody::Static` 走零拷贝 `Cow::Borrowed`，`> 256 KiB` 共享缓存切片复制经 `into_cow_async()` 移交 `spawn_blocking`）、`handle_body()`、`clear_caches()`、`clear_stream_caches()`（切源仅清流式播放列表/密钥/分片/预读与临时流头，保留已按 `source_id` 与传输指纹 `transport_scope()` 隔离的 `IMG_CACHE` 封面缓存；清缓存、更新与回滚仍调用 `clear_caches()` 全清）；
  [`hls.rs`](../../src-tauri/src/media/hls.rs) 的 `load_playlist()`、`rewrite_playlist()`（共享委托 `media_range.rs` 的统一 `PL_CACHE` 与单遍改写）；VOD 插播广告过滤由 `hls_ad_filter` 设置驱动、**默认关闭**（关闭时仅一次原子读即跳过、零分配零影响），由 `api::platform::hls_ad_filter_set` 同步媒体层状态并在值实际变化时递增 `PL_CACHE` 代次使切换前缓存失效；开启后由 `media_range.rs` 的 `filter_hls_ad_segments()` 仅对含 `ENDLIST` 的非 master VOD 清单执行 Parse-Detect-Emit 状态重建，融合多信号（`/adjump/` 路径、同集重复 URI、异源 Host/目录短块、AES 正片内明文短块、长片孤立 `DISCONTINUITY` 短块）与 40% 总量熔断及无 `@` 相对 `BYTERANGE` 守卫；针对 RFC 8216 §5.2 隐式 IV 的 `AES-128`/`SAMPLE-AES` 保留片，仅剔除前贴时递增 `#EXT-X-MEDIA-SEQUENCE`，剔除中插时为位移分片补齐显式 `,IV=0x{:032x}`（并兼容 `scoped_keys` 注入）；条件不满足时清单原样返回；
  [`image.rs`](../../src-tauri/src/media/image.rs) 的 `load_image(url, source_id)`（将可选 `source_id` 纳入 `IMG_CACHE` 缓存键以隔离跨源封面解码与请求头策略，`IMG_FETCH_GATE` 提供 16 路并发与上限 64 项的有界 LIFO 最新优先等待队列及 7 秒排队超时，避免已滚出视口的旧封面饥饿当前可见封面，`<= 64 KiB` 封面就地同步解码，大体积解码/扫描/剥离移交 `spawn_blocking`）；
  [`segment.rs`](../../src-tauri/src/media/segment.rs) 的 `load_segment()`、`load_segment_raw()`、`is_cached_segment()`（走 `LruCache::contains()` 零克隆存在性检查）；
  [`src-tauri/src/media_unwrap.rs`](../../src-tauri/src/media_unwrap.rs) 的 `unwrap_png_chunk()`、`decode_playlist_response()`、`decode_segment_response()`、`decode_image_response()`、`image_kind()`、`should_bypass_range()`、`looks_like_wrapped_mime()`、`looks_like_wrapped_prefix()`、`sniff_unwrapped_mime()`、`playlist_error()`、`segment_unwrap_error()`；
  ISO BMFF Common Encryption 透明解密：[`src-tauri/src/media_cenc.rs`](../../src-tauri/src/media_cenc.rs) 的 `CencScheme`、`Mp4CencKeySet`、`inspect_top_level_boxes()`、`parse_moov()`、`parse_moov_in_region()`、`parse_moov_in_region_async()`、`Mp4CencIndex::expand_cbc_window()`、`Mp4CencIndex::decrypt_window()`、`decrypt_mp4_for_stream_in_place()`、`decrypt_mp4_async()`、`decrypt_window_async()`、`get_cached_index()`、`store_cached_index()`、`clear_cache()`（支持 `cenc`/`cens`/`cbc1`/`cbcs` 与多 KID 映射，含上限 16 项 / 16 MiB 的样本索引 LRU 与上限 16 项 / 256 KiB 的 HLS-fMP4 轨道表缓存 `CENC_FRAG_TRACKS_CACHE`，原位改写 `encv`/`enca` 与加密 box 保持字节偏移不变，大块解析与加解密移交 `spawn_blocking`）；
  统一声明式流解密管线：[`src-tauri/src/media_decrypt.rs`](../../src-tauri/src/media_decrypt.rs) 的 `parse_play_decrypt()`、`parse_legacy_hls_key()`、`ByteTransformPipeline`（`strip-prefix`/`magic-scan`/`png-chunk`/`decompress`/`xor`/`rc4`/`aes` CBC/CTR/ECB，`xor` 与 `aes` CTR 支持原生 Range 窗口解密）、`StreamDecryptPlan`、`transform_playlist_if_needed()`、`transform_window_async()`、`decode_and_decrypt_segment_async()`、`decrypt_segment_buffer_async()`；
  [`response.rs`](../../src-tauri/src/media/response.rs) 的 `respond()`、`apply_byte_range()`、`segment_response()`；
  直播 HTTP-FLV 流式通道：[`src-tauri/src/media_flv.rs`](../../src-tauri/src/media_flv.rs) 的 `media_flv_open`、`media_flv_close`、`close_all()`（沿用 `network_policy` 严格 HTTPS/私网检查、DNS 固定、最多 5 跳手动重定向、AliDNS DoH 回退与 `media_referer` 请求头/免 Referer 回退，建连 15 秒超时并显式覆盖池化客户端 20 秒默认总超时为 24 小时 `LIVE_BODY_TIMEOUT`，读块 15 秒空闲超时，首包即时刷出、稳态按 48 KiB 或 80 ms 聚合通过 Tauri `ipc::Channel` 零放宽 CSP 推送原始分块并计入 `MEDIA_RX_BYTES`，切源/切线/清缓存时统一中止在途流）；
  统一改写清单缓存、直链范围快启缓存与滑动窗口缓存、单飞、回环流式转发与零拷贝缓存切片：[`src-tauri/src/media_range.rs`](../../src-tauri/src/media_range.rs) 的 `PL_CACHE`、`RANGE_CACHE`、`STREAM_WINDOW_CACHE`、`RANGE_LOADING`、`playlist_cache_scope()`、`get_cached_playlist()`、`is_cached_playlist()`、`store_cached_playlist()`、`clear_range_cache()`、`range_cache_stats()`、`set_range_cache_limits()`、`rewrite_playlist_core()`、`prefetch_variant_playlist()`、`MediaBody`、`respond_body()`、`media_error_code()`、`respond_error()`、`serve_cached_body()`、`serve_segment()`、`open_stream_segment()`、`pump_stream_segment()`、`write_all_vectored()`；
  内存缓存 O(1) LRU 淘汰与异步释放：[`src-tauri/src/cache.rs`](../../src-tauri/src/cache.rs) 的 `LruCache`（双向链表槽位数组、`contains()`、大块淘汰离锁延迟释放）；
  跨源媒体 Referer 回退、受限 `/img` 防盗链头、白名单流请求头与内存内联 HLS 清单/密钥及统一流解密计划表：[`src-tauri/src/media_referer.rs`](../../src-tauri/src/media_referer.rs) 的 `extract_query_sid()`、`get_with_fallback()`、`get_with_fallback_for()`、`get_with_fallback_for_range()`、`get_image_with_fallback_for_source()`、`resolve_media_headers()`、`resolve_image_headers()`、`resolve_image_headers_with_policy()`、`sanitize_play_headers()`、`register_play_info_media()`、`register_play_info_headers()`、`resolve_inline_playlist()`、`resolve_inline_key()`、`lookup_stream_inline_keys()`、`propagate_stream_inline_keys()`、`DecryptUrlRole`、`lookup_stream_decrypt_with_role()`、`lookup_stream_decrypt_plan()`、`scoped_decrypt_plan_id()`、`should_bypass_stream_for_decrypt()`、`propagate_stream_decrypt_child()`、`propagate_redirect_headers()`、`HlsHeaderPropagator`、`propagate_hls_headers()`、`initial_referer()`、`can_retry_without_referer()`、`remember_no_referer()`、`forget_no_referer()`、`clear()`；
  HLS 并发预读：[`src-tauri/src/media_prefetch.rs`](../../src-tauri/src/media_prefetch.rs) 的
  `on_playlist()`、`on_parsed_playlist()`、`on_parsed_playlist_with_context()`、`is_group_active()`、`activate_playlist()`、`enter_player_wait()`、`mark_oversized()`、`mark_cached()`、`on_segment_access()`、`is_tracked_segment()`、`clear()`（按 `AbortHandle` 原地 `retain` 清理并中止过期在途预读，同时通过活跃播放器等待计数保护正被 `segment::coalesce` 共享的在途任务不被误杀）。
- 有界 Tokio 运行时与 Linux 混合显卡解码器优先级：[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 在启动 Tauri 前通过 `OnceLock` + `tauri::async_runtime::set()` 注册单实例有界 Tokio 运行时（`worker_threads = cores.clamp(2, 4)`、`max_blocking_threads(128)`、`thread_keep_alive(5s)`，为 QuickJS 嵌套 `block_on`、无法取消的慢速 OS `getaddrinfo` 与 `sync_native_media_session` 保留阻塞池余量并在空闲 5 秒后回收线程）；[`src-tauri/src/main.rs`](../../src-tauri/src/main.rs) 的 `linux_gpu::configure_optimus_decoder_ranks()`。
- 诊断、脱敏与错误层：[`src-tauri/src/net_diag.rs`](../../src-tauri/src/net_diag.rs) 的
  `diagnose()`、`proxy_state()`、`test_proxy()`；
  [`src-tauri/src/net/redact.rs`](../../src-tauri/src/net/redact.rs) 的
  `redact_proxy()`、`is_proxy_error()`、`heal_client()`、`err_text()`、
  `redact_error_proxy_auth()`；
  [`src-tauri/src/logging.rs`](../../src-tauri/src/logging.rs) 的
  `bind()`、`install_panic_hook()`、`sanitize_panic_payload()`、`format_panic_record()`；
  无 panic 毒锁恢复辅助函数位于 [`src-tauri/src/media/mod.rs`](../../src-tauri/src/media/mod.rs) 与 [`src-tauri/src/session.rs`](../../src-tauri/src/session.rs) 的 `lock()`；
  前端统一错误归一化 [`src/shared/api/errorFormat.ts`](../../src/shared/api/errorFormat.ts)
  （`classifyApiError()`、`formatApiErrorReason()`、`formatDiagnosticError()`、`formatErrorWithCode()`、`formatSourceImportError()`、`formatUserError()`、`sanitizeErrorForLog()`）与
  [`src/shared/api/api.ts`](../../src/shared/api/api.ts) 的 `call()`/`READ_ONLY`。

## 主运行时路径

1. 业务接口由各模块经 `Api::source_call()` / `account_source_call()` 委托给 QuickJS 视频源插件；
   插件通过 `host.fetch()`（即 `host_http_request_raw()`/`host_http_request()`）发起 HTTPS 请求，单跳仅构造一次 `ProxyRoute` 并直接经 `ProxyRoute::client_for_target()`（与 `net::client_for_dns()` 共享实现及 `AtomicBool` 传输指纹初始化快路径，经 `net_pool.rs` 共享连接池与 `PinnedDnsResolver` 固定 DNS 缓存，按同一代理/严格模式/重定向守卫运行），并强制校验目标与重定向
   origin 属于 `manifest.network` 白名单、过滤 `Cookie`/`Host` 等受限头、限制响应体积 2 MB。直连无代理且遇
   `media_dns::eligible()` 错误（含 `InvalidContentType` 明文响应、超时、DNS 失败；非幂等写请求仅在连接/TLS 握手
   尚未发出 HTTP 请求前重试）时自动切换至 AliDNS DoH 回退并在 `MEDIA_DNS_ROUTES` 记忆成功路由。
   `source/runtime.rs` 将插件抛出的 `"401"` / `status: 401` / `"HTTP 401..."` 统一规范为 `"401"`，其余 `"HTTP <nnn>..."`
   原样透传以供前端识别 403 并触发自动切线；同时在 `HOST_SHIM_JS` 标记宿主网络/桥接错误（`__isHostError` → `__hostError`）
   并与脚本自身异常（`__sourceError`）分离返回，剥离 QuickJS 内部 `eval_script` 堆栈。前端 `api.ts` 的 `call()` 统一经
   `classifyApiError()` 归类并在抛出的错误对象上附带 `code`、`reasonCode` 与 `networkish`（直调 `invoke()` 路径与 JSON 错误字段经 `formatUserError()` / `trDynamic()` 归一化），界面按当前语言展示「本地化原因 + 排查建议 + 统一代号」（`NET_TIMEOUT`/`NET_DNS`/`NET_PROXY`/`NET_TLS`/
   `NET_CONN`/`NET_REDIRECT`/`HTTP_403`/`HTTP_404`/`HTTP_410`/`HTTP_429`/`HTTP_451`/`HTTP_500`/`HTTP_502`/`HTTP_503`/`HTTP_504`/`HTTP_*`/`SEC_POLICY_HTTPS_DOWNGRADE`/`SEC_POLICY_HTTPS_ONLY`/`SEC_POLICY_PRIVATE_ADDR`/`SEC_POLICY_ALLOWLIST`/`SEC_POLICY`/`SRC_TIMEOUT`/`SRC_PARSE`/`SRC_UNSUPPORTED`/`SRC_RUNTIME`；安全策略细分子码通过 `reasonCode` 与展示代号区分，粗粒度 `code` 仍保持 `"SEC_POLICY"` 以兼容调用方判断，
   保留精确 `"401"` 与经 `trDynamic()` 解码的语义键/`@@i18n:` 业务提示；其中 `classifyApiError()` 先剥离 JS 堆栈与 URL，优先匹配结构化错误码（`SEC_POLICY_*`、`NET_REDIRECT_*`、`NET_TIMEOUT`、`NET_DNS_*`、`SRC_TIMEOUT`、`SRC_UNSUPPORTED`、`SRC_PARSE_*`、`SOURCE_IMPORT_*`、`UPDATE_STALE_RELEASE`、`DOWNLOAD_CANCELED`）与语义键/`@@i18n:` 信封，再按
   `CROSS_ORIGIN_REDIRECT_RE` → `SEC_POLICY_RE` → `REDIRECT_FAIL_RE` → 传输层与第三方插件兼容正则的顺序匹配（同时导出单源
   `reasonCode` 与 `formatApiErrorReason()`），防止 URL 中的 `proxy`/`timeout`/`dns`/`ssl` 字样劫持归类，
   `NET_REDIRECT_CROSS_ORIGIN`/`重定向目标不在 manifest.network 白名单内` 明确归类为 `NET_REDIRECT` 并提示外部域名跳转/失效风险，不混淆为 `SEC_POLICY`），诊断日志记录结构化 `code` 与去 URL 摘要（`sanitizeErrorForLog()` 同步将 `@@i18n:`/`@@i18n_join:` 压缩为可读 ASCII 摘要），网络诊断报告 [`src/shared/diagnostics/netDiagReport.ts`](../../src/shared/diagnostics/netDiagReport.ts) 全量多语言化并通过 `trDynamic()`/`formatDiagnosticError()` 渲染后端字段，且只读重试名单 `READ_ONLY` 包含
   `api_account_history`。
2. `with_retry()` 只对逻辑 GET、无 body 的请求重试，最多 3 次；408/425/429/5xx、超时/连接类
   错误可重试，401、404、403、地址策略拒绝和重定向错误一次即终止。重试前自愈按故障范围最小化处理：
   普通连接/超时/DNS/TLS/`InvalidContentType` 故障（含 `NET_TIMEOUT`/`NET_DNS_*` 哨兵错误）由 `net/edge.rs`、`source/runtime.rs` 与 `media_range.rs` 直接传入当前主机（缺失时回退从错误链提取），经按主机 3 秒节流的 `net_pool::heal_host_for_error()`/`heal_host_dns()` 仅失效该主机的 `DnsPinCache` 与在途 `DNS_FLIGHTS`，不清空全局 `MEDIA_DNS_ROUTES`、媒体缓存或在播 `STREAM_HEADERS_*`；若命中连接重置/超时/半开 HTTP/2 断链特征（`is_stale_connection_error()`），同时按 5 秒冷却经 `evict_pooled_clients_only()` + `clear_doh_client()` 驱逐 `CLIENT_POOL` 中的僵尸连接而不推进 `MEDIA_CONFIG_GENERATION`（并同步由 `apply_transport_defaults()` 配置 `tcp_keepalive` 15s/10s×3、`http2_keep_alive_interval` 15s、`http2_keep_alive_timeout` 8s、`pool_idle_timeout` 30s，以及 Android/Linux `tcp_user_timeout` 10s）。此外 `get_or_create_pool()` 入口执行 `evict_if_system_slept()`（检测墙钟相对单调时钟跳变 ≥ 10s 或静默 ≥ 30s），前端 `mediaTransport.ts` 在隐藏 ≥ 5s 切回前台时调用宿主命令 `notify_app_foreground`（iOS `ios_media_session.m` 在 `WillEnterForeground` 同步直调 `evict_pools_on_resume()`），均按 2 秒冷却温和驱逐连接池并保留播放列表/分片/请求头缓存（开启诊断日志时记录 `network.pool_evict`）。
   仅在 `is_proxy_error()` 命中真实代理/隧道/SOCKS 错误（优先检查 `" ← "` 后的错误链，避免 URL 中的 `proxy`/`tunnel` 路径字样误判）时，在 3 秒节流内经 `heal_client()` → `heal_proxy_transport()` 仅清空 `proxy_active` 代理池（`net_pool::clear_proxy_pools()`）、按需重置代理态 `DOH_CLIENT` 并异步离线程刷新代理缓存与媒体作用域，同样保留健康直连池与在播 `STREAM_HEADERS_*`。
3. `client_for_dns()` 先做零额外域名堆分配的 `parse_target_with_mode()`，在 `Mode::System` 下经 `net_pool::ensure_proxy_caches_warm()`
   对系统代理匹配器与 GNOME `gsettings` 探针做单飞 `spawn_blocking` 预热/stale-while-revalidate 后台刷新（60 秒 TTL，Linux 非 GNOME/GTK 桌面跳过 `gsettings`；
   `clear_proxy_caches()` 置 `force_refresh` 标记，使异步 `ensure_proxy_caches_warm()` 与阻塞线程中的 `system_proxy_matcher()`/`gnome_proxy()` 均跳过 SWR 过期快照、等待最新系统代理探测结果，避免 `proxy_set` 后 `proxy_state()` 返回过期代理；正常 60 秒 TTL 过期仍走 SWR 后台刷新，且 `source/runtime.rs`、`refresh_client()` 与 `seed_transport_fingerprint_if_unset()` 在 Tokio 运行时内均先异步预热或在 `spawn_blocking` 中探测），再按 `PoolKey(strict, public_dns, proxy_active, route_fingerprint, generation)`
   复用于 `net_pool::CLIENT_POOL`（上限 32 槽 LRU）中按需单飞构建的共享 `reqwest::Client`：
   `Mode::System` 下命中 `NO_PROXY` 的目标归入 `proxy_active=false` 池并强制 `.no_proxy()`，走代理的目标归入
   `proxy_active=true` 池并向 `PinnedDnsResolver` 登记代理主机名供 hyper 解析代理域名（`socks4://`/`socks5://`
   等本地解析目标域名的代理在严格模式下同样通过 `ensure_host_pinned()` 固定校验后的目标地址），未登记且未通过安全校验的直连目标主机一律 fail closed。
   直连严格/公网 DNS 模式下，`ensure_host_pinned()` 按 `(PoolKey, host)` 单飞解析并把可放行地址（端口归零交由 hyper 按请求 URI 补齐）写入
   128 项 LRU `DnsPinCache`：优先走系统 DNS（保障本机 FakeIP 毫秒返回），若 HTTPS 域名系统解析超过 900ms 未返回或快速失败，
   则并发竞速 AliDNS DoH（复用按 `(route.fingerprint, generation)` 缓存的 `DOH_CLIENT` 并经 `check_addresses_with_mode()` 整体校验）。
   系统 DNS 固定 TTL 为 180 秒，DoH 固定 TTL 钳制在 `30..=180` 秒且与共享 `reqwest::Client` 生命周期解耦——DNS 过期仅刷新该主机固定条目而不销毁热 HTTP/2/TLS 连接池；
   `line_mirrors`、`line_probe`、`line_auto`、`line_try_main` 与 `lines::health()` 调用 `refresh_client_if_transport_changed()`，
   仅在代理或严格模式指纹实际变化时才清空媒体 CDN 连接池；配置/代理/安全模式变化则推进 `CLIENT_GENERATION` 并清空全部池与缓存。
4. `get_with_dns()` 关闭自动重定向，最多跟 5 跳。每一跳都重新检查 scheme、主机/IP、DNS 和固定地址；
   `redirect_target_with_mode()` 拒绝跨协议降级、认证信息和非法目标。
   排查兼容性时，`--no-strict` 会覆盖本次启动读取的安全模式；参数由
   [`network_policy.rs`](../../src-tauri/src/network_policy.rs) 解析，不在设置副标题里展示。
5. 媒体下载统一走 `fetch_bytes()`（视频分片/清单保持 3 次尝试、单次 11 秒、总时限 22 秒）与 `fetch_image_bytes()`（封面采用专用快速预算：2 次尝试、单次 6 秒、总时限 10 秒）：经 `media_referer::get_with_fallback_for_range()` 调用 `media_fetch::get_with_dns_headers()` 取字节（在 `Content-Length` 与流式分块读取阶段均强制 64 MiB 上限，超限时立即终止且不重试，防异常大响应导致移动端 OOM），失败时按
   `media_dns::eligible()` 判断是否切换公网 DNS。默认随请求发送 `Referer: {base()}/` 以兼容需防盗链校验的站点；
   对 `/img` 封面请求（支持可选 `&sid=<sourceId>` 参数，供跨源合并收藏卡片通过 `extract_query_sid()` 与 `source::source_media_policy()` 查询对应非当前源的 `imageDecrypt`/`imageHeaders`/`default_origin`），若对应源声明 `manifest.media.imageHeaders`（仅允许 `Referer` 与 `User-Agent`，清单校验阶段即严格拒绝 `Cookie`/`Authorization`/`Host` 与私网/回环目标），仅在目标及重定向每一跳直接校验已解析 `Url` 满足严格 HTTPS 公网策略且命中 `media.imageHosts`（省略时退回 `network.origins` ∪ `network.mediaOrigins`）时附带，绝不向未声明域或私网地址发送；`media_referer.rs` 对流请求头、内联密钥绑定与免 Referer 主机表均设置 `AtomicUsize` 非空快速路径，空表时零加锁、零键分配。
   当插件 `playback` 返回可选 `PlayInfo.headers`、`PlayInfo.qualities`（最多 16 项，每项支持上游 `url` 或内联 `#EXTM3U` `playlist` + `playlistBaseUrl`）、`PlayInfo.playlist` / `PlayInfo.playlistHevc` / `PlayInfo.inlinePlaylists`（最多 16 项多轨内联子清单，键 1～64 位 `[A-Za-z0-9._-]`、单份 512 KiB / 总计 2 MiB，主清单与画质清单的独立行和 `#EXT-X-MEDIA:...,URI="..."` 精确引用自动改写为同作用域内联子清单并随 `headers`/`decrypt`/`hlsKey` 与 `media_prefetch` 分组传播）、`PlayInfo.decrypt`（单条或最多 8 条有序数组，支持 `hls-key`/`mp4-cenc`/`bytes`）或兼容简写 `PlayInfo.hlsKey` 时，`normalize_play_info()` 与 `api_play` 经 `media_referer::register_play_info_media()` 仅白名单校验并保留合法 `https://` `Referer`（无控制字符、认证信息或本机/私网主机）、单行可打印 ASCII `User-Agent`（≤ 256 字节）与合法 RFC 6454 `http(s)` `Origin`（无路径、查询串、认证信息或本机/私网主机，丢弃 `Cookie`/`Authorization` 及一切其他头），写入按 URL 与按主机的短生命周期有界缓存（各上限 128 项、600 秒 TTL），并将原始 `inlinePlaylists`/`playlist`/`playlistHevc`/`playlistBaseUrl`、各画质项的 `playlist`/`playlistBaseUrl` 及 `hlsKey`/`decrypt` 从返回前端的 IPC JSON 剥离后存入纯内存 LRU 有界表（内联清单上限 96 项 / 单份 1 MiB / 总计 8 MiB，内联密钥上限 64 项 / 16 字节、单流最多 8 条 URI 作用域覆写、绑定表上限 128 项，统一解密计划表上限 32 项 + URL 表 128 项 + FNV-1a 64-bit 分片索引 4096 项，空表时经 `AtomicUsize` 零锁短路，均绑定当前源 ID 与 `RequestScope`，绝不落盘或写入日志，随 `media_referer::clear()` 与 `media_cenc::clear_cache()` 在清缓存/切线/切源/代理变更时立即清空）；同时若 `video_url` 或 `video_url_hevc` 为空且存在 `qualities`，宿主按 `default`/`isAuto`/首项与最高非自动档自动回填 `video_url`/`streams.main` 与 `video_url_hevc`/`streams.hevc` 保持旧端完全兼容；内联清单以 `hg-inline://playlist/<token>.m3u8` 经既有 `/hls` 与 `/seg`（仅受信任内联主清单可保留同作用域已注册内联子清单 URI 并由 `/seg` 改写分发；未受信任远端清单仍一律剥离任意 `hg-inline://` 令牌，且 `/img` 对 `hg-inline://` 一律返回 `404`）在标准 `hg://`、Linux 回环（`linux_http.rs`）与 iOS/HarmonyOS 回环（`ios_media_http.rs`）全端统一改写为本地 `/seg?u=` 地址，绑定流作用域的多条 `#EXT-X-KEY` 优先精确匹配 `uri` 后回退通配项，改写为 `hg-inline://key/<token>.key` 并在 `/seg` 以 `no-store` 分发；播放列表改写时按角色将解密计划向下游传播（主清单子清单标为 `ChildPlaylist` 仅执行 `playlist_bytes` 不误触 `segment_bytes`，`#EXT-X-MAP` 与分片标为 `Segment` 写入分片索引并随重定向链传播，跳过 `#EXT-X-KEY`）；`/hls`（`media/hls.rs`）、`/seg` 范围透传（`media_range.rs`）与整包拉取（`media/segment.rs`）均将 `plan_id` 纳入缓存键隔离，其中全流为 `xor`/`aes` CTR 或 `mp4-cenc` 时在 `/seg` 范围透传直接完成原位窗口解密（`cbc1`/`cbcs` 自动按 `expand_cbc_window()` 对齐样本边界读取，单次对齐窗口上限放宽至 `MAX_CBC_ALIGNED_WINDOW_BYTES` 6 MiB 避免 2 MiB 分块跨帧边界误退回整包，仅超限时回退整包；`inspect_top_level_boxes()` 对小范围头部探测返回 `NeedMoreHead` 由 `ensure_cenc_index()` 补拉 512 KiB 头部后再定位 `moov`，避免被误判为 `NotMp4` 永久缓存透传；`bytes` 与 `mp4-cenc` 串联时先执行字节变换再解 CENC），非随机访问变换（`strip-prefix`/`magic-scan`/`png-chunk`/`decompress`/`rc4`/`aes` CBC/ECB）回退至全缓冲路径执行；Linux 与 iOS/HarmonyOS 回环通过 `should_bypass_stream_for_decrypt()` 仅对非随机访问变换的 `GET`、变长 `HEAD` 与子清单回退至 `/seg` 缓冲路径，对 `mp4-cenc` 及 `xor`/`aes` CTR 流在 `open_stream_segment()` + `pump_stream_segment()` 中直接执行边拉边解流式转发（快启 MP4 直接从已打开的上游连接读完 `moov` 建索引不重复建连，`cbc1`/`cbcs` 通过 `Mp4CencIndex::cbc_flushable_end()` 仅暂存尾部单个跨块样本并在边界未对齐的部分 `Range` 回退 `try_range()`，分片化 `moof` MP4 回退整包），保长直链 `HEAD` 与无解密流维持零拷贝流式转发，解密错误统一映射为 `X-HG-Error-Code: MEDIA_DECRYPT`。当该流未声明自定义 `Referer` 且跨源媒体请求带默认 `Referer` 返回 `403` 时（含经 `/seg` 的 `media_range` 分段透传），在既有总时限内自动去掉 `Referer` 重试一次并记录 `network.referer_fallback`，重试成功则按 `(base_origin, media_host)` 记忆 600 秒（上限 64 项，满时淘汰最早过期项，在 `refresh_client()`、`media::clear_caches()` 或后续免 `Referer` 请求返回 `403` 时失效）。公网 DNS 只对 HTTPS 域名、DNS/timeout/transport
   类错误回退；403/404/503 或地址策略拒绝不回退。成功的公网 DNS 路由按 host 记住 300 秒（上限 64 项，满时淘汰最早过期项）。
   - [播放会话](../../src-tauri/src/media_session.rs)与普通媒体头分开。仅 `api_play` 本次原生业务请求的成功响应可以签发临时会话。每个签发源分配独立随机片段，参与本地缓存和并发合并键，不作为 HTTP 请求目标发送。Cookie 值只在 Rust 内存中按需组装为敏感头，既不写入播放结果，也不进入按主机复用的头表。
   - 每跳校验 HTTPS 同源、Cookie 路径边界、有效期、源 ID、账号修订和网络代次。嵌套清单按最终地址解析相对 URI；一旦跨域，即使跳回也不再继承。切源、清媒体缓存、导入或清理当前源 Cookie 时撤销会话。最多 32 个会话，每次播放最多 32 条 Cookie、8 KiB，空闲 5 分钟后拒绝使用并定时清理；服务端声明的有效期优先，显式长效值最多按 24 小时处理。暂停不等于销毁。
6. `media::handle()` / `media::handle_body()` 接受 `/img?u=`、`/hls?u=`、`/seg?u=`（并支持可选 `&preheat=1` 预热标记）；`lib.rs`、`media/mod.rs`、`media_range.rs`、`media_referer.rs`、`net/edge.rs`、`net/client.rs`、`media_fetch.rs` 与 `api/platform.rs` 的诊断埋点均先经 `playback_log::enabled()` 短路，未开启日志时不分配 JSON 或资源哈希；开启日志时 `playback_log.rs` 复用持久化 `BufWriter<File>`、可复用行序列化缓冲与跟踪字节偏移，异步热路径 `record()` 经有界单飞队列卸载至 `spawn_blocking` 落盘而不阻塞 Tokio 异步线程，`playback_log_write` 零拷贝校验体积并按 `8 KiB` / `2s` / 紧急事件阈值合批刷盘（在状态查询、开关切换、清空、导出与进程退出时同步排空队列并刷盘），`playback_log_export_full` 读写在 `spawn_blocking` 中执行；`updater.rs` 的 `stream_apk()` 使用 256 KiB `BufWriter` 落盘并在 `sync_all()` 前刷出；`session.rs`、`api/lines.rs`（`LINE_SELECTION` 锁外）、`api/platform.rs`（`security_set`）与 `source/lan/mod.rs`（含异步 `lan_respond_request` 及 `peer_store` 持久化）的磁盘同步写入与 `fsync` 统一卸载至 `spawn_blocking`（应用退出时同步排空 `SessionStore` 待写队列）。当激活源通过 `manifest.media.imageDecrypt`
   声明解密参数时，`/img` 在 `IMG_FETCH_GATE`（16 路并发、上限 64 项有界 LIFO 最新优先等待队列与 7 秒排队超时，许可随 `oneshot` 载荷转移确保取消/超时不泄漏）约束下执行上游拉取，由 `media_unwrap::decode_image_response()` 支持 `aes-128-cbc`/`aes-128-ecb`/`aes-256-cbc`/`aes-256-ecb`、重复密钥 `xor`（按密钥分块无模运算异或，支持 `utf8`/`hex`/`base64` 与可选 `offset`/`limit`）、固定 `prefix-strip` 与有界 `<= 4 KiB` `magic-scan`（识别 JPEG `FF D8 FF`、PNG `89 50 4E 47`、WebP `RIFF....WEBP`、GIF `GIF8` 与 AVIF/HEIF `ftyp`，对 `<= 64 KiB` 或已识别明文内联处理，`> 64 KiB` 的 AES/XOR/`prefix-strip`/`magic-scan` 统一移交 `spawn_blocking`）；
   明文 JPEG/PNG/GIF/WebP/AVIF/HEIF 直接透传（`prefix-strip` 与 `offset > 0` 的 `xor` 先按声明处理再校验图片魔数）；未声明解密参数且非图片魔数时直接报错，不在壳内内置默认密钥。
   当激活源声明 `manifest.media.hlsUnwrap` 时，`/hls` 与 `/seg` 支持三种解包模式：① `png-chunk`（首字母小写 4 字节辅助 chunk 名及 `flag-zlib`/`raw`/`zlib` 编码）：对 PNG 响应执行边界受检的 chunk 提取与有界 zlib 解压（播放列表上限 8 MiB、分片上限 64 MiB，防解压炸弹；`raw` 与 `flag-zlib` `0x00` 通过 `copy_within` 原地切片零额外分配，未压缩 `<= 64 KiB` 与小体积 zlib `<= 32 KiB` 内联处理，其余扫描、切片与解压移交 `spawn_blocking`）；② `prefix-strip`：原地剥离固定 `1..=65536` 字节伪装头（自动跳过 `#EXTM3U`、已同步 TS/fMP4 与小体积 `#EXT-X-KEY` 密钥，`> 64 KiB` 剥离与魔数嗅探移交 `spawn_blocking`）；③ `ts-sync`：在前 `<= 8 KiB` 内扫描 188 字节步进 MPEG-TS `0x47` 同步节拍（可选 `allowFmp4: true` 回退识别 `ftyp`/`styp`/`moof`）并原地切片剥离 `.jpg`/`.gif`/`.bmp`/`.png` 伪装头（已对齐 TS 快速直通，`> 64 KiB` 扫描与切片移交 `spawn_blocking`）。解包分片按内容魔数识别 `application/vnd.apple.mpegurl`/`video/mp2t`/`video/mp4`/`video/webm` 并写入带解包作用域标签的缓存（未匹配封装的标准分片与密钥仍原样透传，嵌套子清单继续走改写）；播放列表解包失败、缺目标 chunk、非合法 UTF-8 或非 `#EXTM3U` 时，`/hls` 与 `/seg` 嵌套清单统一在 HTTP 502 文本与 `playback.log`（`proxy.playlist_invalid`，分片解包失败记 `proxy.segment_unwrap_failed`）中输出经清洗的上游 `Content-Type`、前 8 字节十六进制魔数与字节数（不含 URL 或凭据）；同时 `/img`、`/hls`、`/seg` 的所有错误响应均经 `media_range::respond_error()` 附加脱敏静态枚举头 `X-HG-Error-Code`（由 `media_error_code()` 映射，并经 `Access-Control-Expose-Headers` 与 Linux/iOS 回环代理透传给前端，不含 URL 或凭据）。
   `/hls` 拉清单与 `/seg` 遇到嵌套子清单时，均统一经 `media_range::rewrite_playlist_core()` 在单遍扫描中完成一次基础 `Url` 解析、本地 `LOCAL_ORIGIN` 改写、流请求头主机传播（`HlsHeaderPropagator` 对继承 `parsed_base` 主机的相对路径及同主站前缀绝对路径跳过重复 `Url::parse`）与预读/字节范围提取（`byterange_urls` 经 `HashSet` O(1) 去重），并将改写结果共享缓存进 `PL_CACHE`（以零拷贝 `MediaBody::SharedStr` 返回；异步拉取前后严格核对预捕获的 `playlist_cache_scope()`，防止清缓存或切配置后的旧响应回写 `PL_CACHE` 或 `media_prefetch` 索引）。
   `media_prefetch::on_parsed_playlist()` 通过全局 `CLEAR_EPOCH`、按主清单归组音画分轨的 `ACTIVE_GROUP`（`variant_groups`）、每份清单独立的 `Arc<AtomicU64>` 代次与 `AbortHandle` 在途任务表隔离预读任务：启动期首个非 `NONE` Key/Map 预热按 `(clear_epoch, group_id)` 守卫，播放器经 `/seg` 请求第 `N` 片时通过 `enter_player_wait()` 登记活跃播放器等待计数、触发 `on_segment_access()` 仅推进当前清单代次、经原地 `by_url.retain()` 立即 `abort()` 该清单滑窗外无播放器共享的过期在途预读并并发滑窗预读 `N+1`、`N+2`（正被活跃播放器 `segment::coalesce` 共享的在途任务仅标记延迟中止并在播放器取消/放弃后才中止，绝不打断在途播放下载；保留顺序重叠分片及当前请求分片不重复拉取，复用 `load_segment_raw()`、`coalesce` 单飞去重与全局 3 路并发信号量），不再误取消同流音频/视频轨道或启动密钥预热；切流、清缓存或命中超限分片时同步中止对应无播放器等待的过期在途任务；`is_tracked_segment()` 同时覆盖已索引分片、`init_urls`（`#EXT-X-KEY`/`#EXT-X-MAP`）与主清单变体子清单；`PlaylistIndex` 使用 `Arc<str>` 键与按淘汰清单定向清理（`remove_entry()`）取代整表 `retain()`，并在锁外释放被淘汰对象。
   对 `#EXT-X-BYTERANGE:` 分片与带 `BYTERANGE=` 的 `#EXT-X-MAP`，解析阶段直接排除出 `by_segment`（`is_tracked_segment()` 为 `false`）并记入永久跳过集合（`usize::MAX`），避免无 `Range` 预读触发整文件重复下载；对单分片体积超过 `max_segment_item_bytes()` 的分片，`segment.rs` 在释放缓存锁后调用 `media_prefetch::mark_oversized(url, limit)`（按 `max(prev, limit)` 向上记录已观察阈值），跳过该分片并立即取消/暂停所属清单的后续滑窗预读，待后续分片重新命中缓存（`mark_cached()`）或用户调高缓存上限后自动恢复。
   当前端下一集/下一视频预热（[`nextEpisodePreheat.ts`](../../src/features/playback/nextEpisodePreheat.ts)）携带 `&preheat=1` 请求 `/hls` 与 `/seg` 时，仍走完全相同的严格 SSRF/origin/媒体校验并写入 `PL_CACHE`/`KEY_CACHE`/`SEG_CACHE`，仅索引清单与归组而不切换 `ACTIVE_GROUP`（不中断当前活跃播放的滑窗预读）；当 `/seg?...&preheat=1` 同时携带无条件单段 `Range`（如直链 MP4 预热发送 `Range: bytes=0-524287`）时，`serve_segment()` 同样调用 `try_range(..., preheat = true)` 在 `RANGE_LOADING` 内与随后 `<video>` 发起的 `bytes=0-` 请求单飞合流并将 `<= 512 KiB` 首段钉入 `RANGE_CACHE`（`preheat = true` 时不触发 `on_segment_access` 以免干扰当前活跃 HLS 滑窗预读，且当 `try_range()` 返回 `None` 且 `range.is_some()` 时直接返回 `204`，绝不穿透回整包下载）；当正式播放命中已预热或缓存的 `PL_CACHE` 时，`activate_playlist()` 切活目标流组并立刻按跳过已缓存/超限/在途项的原则并行预热未缓存的 `init_urls` 与前两片分片（`INITIAL_SEGMENTS`）；遇到仅含单个确定性子清单的包装主清单（`is_master && master_children.len() == 1`、`!preheat` 且非自环）时，在 `on_parsed_playlist_with_context()` / `activate_playlist()` 经 `media_range::prefetch_variant_playlist()` 复用 `load_segment_raw()`（与后续 `/seg?u=<child>` 在 `SEG_LOADING` 中单飞合流、零重复上游请求，最多预取一跳并严格核对 `playlist_cache_scope()` 与 `is_group_active()`）提前改写并索引子清单，从而同步预热其密钥、初始化段与前两片分片；预热命中的二进制 `/seg` 资源与有界范围预热在入缓存后直接返回空体 `204 No Content`（嵌套子清单仍返回改写后的 `200 OK`），省去 1–4 MiB IPC 拷贝。在 Apple 平台（`ios`、`macos`）上，[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 中 `hg://` 异步协议处理器在 `tauri::async_runtime::spawn` 完成 `media::handle()` 后通过 `app.run_on_main_thread(...)` 把 `responder.respond(resp)` 派发回主线程执行，确保 `WKURLSchemeTask` 的 `didReceiveResponse`/`didReceiveData`/`didFinish` 回调与 WebKit 主线程 `webView:stopURLSchemeTask:` 严格串行，避免快速切滑取消请求时跨线程竞态导致 WKWebView 僵死。
7. `/seg` 在 `media_range::serve_segment()` 入口单次捕获 `active_hls_unwrap()` 并透传至 `playlist_cache_scope_with()`、`get_cached_segment()`、`try_range()` 与 `load_segment()`/`load_segment_raw_with_unwrap()`（先做单次 `get_cached_segment()` 命中检查，命中直接走 `serve_cached_body()`，避免重复查源配置与重复查表加锁）；未命中且收到无条件单段 `Range`、路径非 `.m3u8`/`.m3u` 且非 `media_prefetch::is_tracked_segment()` 已追踪 HLS 分片（已追踪 HLS 分片统一回退 `load_segment()` 以复用 `SEG_LOADING` 单飞与 `SEG_CACHE`）时，由
   `try_range()` 沿用同一套严格目标校验、DNS 固定、最多 5 跳手动重定向、
   DoH 回退与 22 秒总时限：对开放式起始探测 `Range: bytes=0-` 采用 512 KiB 首包窗口（缩短快启 MP4 首帧时延并把 `moov` 位于片尾的非快启 MP4 首探丢弃流量降为 1/4），对 `start > 0` 开放式续播与显式闭合/后缀范围维持单次上限 2 MiB（带 `Accept-Encoding: identity`）；`RANGE_CACHE`（默认上限 32 项 / 8 MiB，随 `media::apply_cache_limits()` 按 `seg_bytes` 比例缩放、计入 `media::cache_stats()`、随 `media::clear_caches()` 推进代次清空，且所有淘汰与清空的缓冲一律在互斥锁外释放）按严格作用域/代次缓存首段、尾段（EOF `moov`）及 `<= 512 KiB` 小分块并支持零拷贝子区间切片命中（如非快启 MP4 的 `bytes=0-` → 片尾 `moov` → 返回 `bytes=0-` / `bytes=48-`），并配套独立滑动窗口缓存 `STREAM_WINDOW_CACHE`（默认上限 16 项 / 4 MiB、按 256 KiB 分块、随 `set_range_cache_limits()` / `clear_range_cache()` / `range_cache_stats()` 同步缩放清空与统计、淘汰缓冲锁外释放）保存直链流与 `try_range()` 中段（`> 512 KiB`）已核验/已解密的最近明文块（含跨块连续区间零拷贝或锁外拼接命中，且仅将首/尾块同步钉入 `RANGE_CACHE`，避免顺序播放刷出 `moov`），同时通过 `RANGE_LOADING` 对并发相同范围请求执行单飞去重，避免重复探测穿透上游；校验
   `Content-Range` 与响应体长度一致后直接以 `MediaBody::Shared` 返回 `206 Partial Content`（越界返回 `416`，
   不把大 MP4 整包缓冲进内存）；若响应类型为 `mpegurl` 或首字节命中 `#EXTM3U`/BOM 前缀（含 `0-1` 探测），
   或在激活 `manifest.media.hlsUnwrap` 时命中需解包的资源/图片 MIME 或伪装头魔数前缀，
   立即回退 `load_segment()` 完整拉取、解包并改写清单；若上游忽略 `Range` 返回 `200 OK`（限 64 MiB），
   小体积响应一并写入 `RANGE_CACHE` 后经 `serve_cached_body()` 零拷贝按请求切片（超限未缓存的独占大包则由 `apply_byte_range()` 原位切片）。在持有真实回环 TCP 套接字的 Linux `linux_http.rs` 与 iOS `ios_media_http.rs`（`Handler::Media`）上，`/seg` 入口先经 `media_range::open_stream_segment()` 对已缓存非清单分片直接返回 `StreamDecision::Buffered`（避免二次解码与重复加锁）；对非 `HEAD` 的单段 `Range` 请求在建连前优先查询 `STREAM_WINDOW_CACHE`（支持单块零拷贝、跨 256 KiB 块连续拼接以及开放式与超 2 MiB 大闭合 `Range` 的 `>= 128 KiB`/至片尾前缀直出）与 `RANGE_CACHE`（首/尾块），命中即以 `0ms` 内存响应吸收原生播放器切倍速重锚关键帧或短距回读且不穿透上游（在 `CENC_INDEX_CACHE` 已命中 `cbc1`/`cbcs` 索引且该 `Range` 样本边界未对齐时直接回退 `FallbackToBuffered` 交由 `try_range()`，避免白建一条注定丢弃的上游连接）；对未命中缓存、非 `preheat=1`、未启用 `hlsUnwrap`、非 `.m3u8`/`.m3u` 且非 `media_prefetch::is_tracked_segment()` 已追踪 HLS 资源（含分片、`init_urls` 与变体子清单）的直链请求则经 `open_stream_segment()` 与 `pump_stream_segment()` 直接按块流式转发并借 `StreamCacheRecorder` 将已知总长且已完成解密校验的明文流按 256 KiB 块写入 `STREAM_WINDOW_CACHE`（播放器切换倍速主动断开连接时同样在 `finish()`/`Drop` 落入已解完的尾部明文，绝不写入未解完的 `cbc_pending`），支持无 `Range` 的 `200`、不截断单段 `Range` 的 `206` 与上游 `HEAD`，沿用同一套严格目标校验/DNS 固定/5 跳手动重定向/DoH 与 `media_referer` 回退；当 `HEAD` 收到 `400`/`403`/`405`/`501` 时自动降级为单字节 `GET` + `Range: bytes=0-0` 探测并按有效 `Content-Range` 合成 `200 OK` 头响应，避免退回整包缓冲触发 64 MiB 上限；当 `GET` 对无 `Range`、开放式 `bytes=start-` 或超过 2 MiB 的区间请求收到 `403` 时自动回落至 2 MiB 有界分块区间请求并直接流式返回 `206`（小文件整包时返回 `200`），兼容按单次请求字节上限限流的 CDN；首块嗅探 `#EXTM3U`/BOM 则退回 `handle_body()` 改写，播放器跳转断开时立即释放上游连接且仅在完整匹配 `Content-Length` 时保持 HTTP/1.1 keep-alive），消除大 MP4 首次无 `Range` 请求整包阻塞进内存导致的起播卡顿与超时及 `hlsUnwrap`/密钥/无扩展名子清单二次上游拉取。命中缓存的 `/seg` 与 `/img` 统一经 `serve_cached_body()` 返回 `MediaBody::Shared`：仅按请求字节区间切片（不先整块克隆 1–4 MiB 缓存），Linux 异步 `linux_http.rs` 与 iOS `ios_media_http.rs` 均采用 `tokio::net::TcpListener`、回环套接字 `TCP_NODELAY`（消除小清单/密钥/响应头 Nagle 延迟）、上限 64 的等待式并发信号量与 20 秒空闲超时 HTTP/1.1 keep-alive（复用连接级请求/响应头缓冲与零堆分配解析、逐请求重校验 Host/Origin/capability/路由、拒绝 `Transfer-Encoding` 与非零 `Content-Length`、始终仅发送一份权威 `Content-Length` 与 CORS 头；Linux `/img` 使用 `Cache-Control: private, max-age=3600` 依托 `cache.rs::linux::clear` 选择性清理避免滚动重复重解码，Linux `/seg` 与 iOS 回环保持 `no-store` 以满足缓存清理与隐私边界），通过 `write_all_vectored()`（`writev`）零拷贝合并写出响应头与响应体/首块（`HEAD` 与 `204` 不写出响应体且 `204` 省略 `Content-Length`）。`apply_byte_range()` 与 `serve_cached_body()` 只处理单段 `bytes=`，支持 `start-end`、
   `start-`、`-suffix`；无效/多段范围退回完整 200，越界返回 416。m3u8 永远完整返回，避免原生播放器的
   0-1 字节探测把 `#EXTM3U` 截掉。
8. `diagnose()` 用与真实请求相同的路径做 DNS → TCP → HTTP 探测，读取 Windows 注册表、
   macOS `scutil`、Linux `gsettings` 和进程环境变量，输出 `verdict/summary/advice`；HTTP 探测经
   `diag_http_probe_with()` 复用 `client_for_dns()` 关闭自动重定向并逐跳检查最多 5 跳 `301|302|303|307|308` 的
   `Location`（先过 `network_policy::redirect_target_with_mode()` 再校验 `is_allowed_diag_origin()`），只要任一跳指向
   当前线路、当前源 `origins`/`publishOrigins`（`active_allowed_origins()`）与 `trusted_mirrors_snapshot()` 之外的域名，
   即刻中止而不请求落地页，返回 `cross_origin_redirect`（仅记录 `redirected_origin` 与 `status`，不记录路径或查询参数），
   同时捕获往返重定向（`A -> evil -> A`）与外域 403/超时，不再误报 `ok`。`heal_client()`、`verdict()` 与
   `proxy_probe_error()` 均识别 `InvalidContentType` / `corrupt message`（TLS 端口返回明文 HTTP），
   在有代理时提示核对本机 HTTP 代理协议勿误填 `https://`，直连时归类 `tls_fail` 并给出切 DNS/代理建议。`test_proxy()`
   通过 `probe_proxy_origin()` 对当前激活 origin 发起 `GET {origin}/`（尊重 `strict` 校验并跟进最多 5 跳
   `301|302|303` 重定向）；未导入源或 `base()` 为空时直接返回明确提示，遇上游 `HTTP 407` 或错误链命中代理/SOCKS5 认证失败时返回 `error.proxyTestAuthRequired`（[`errorFormat.ts`](../../src/shared/api/errorFormat.ts) 同步将业务 `HTTP 407` 与 SOCKS5 认证失败归类为 `NET_PROXY` 并提示前往「设置 → 代理访问」核对用户名和密码）。代理地址只保留协议/主机/端口，
   `NO_PROXY` 只报“已配置”，错误链中的 userinfo 替换成 `[redacted]@`。
9. Linux 混合显卡解码选路（[`src-tauri/src/main.rs`](../../src-tauri/src/main.rs)）：仅在未显式设置 `GST_PLUGIN_FEATURE_RANK`、未开启 `__NV_PRIME_RENDER_OFFLOAD`、检测到 Intel（`0x8086`）或 AMD（`0x1002`）核显与 NVIDIA（`/sys/module/nvidia`）共存且核显实际驱动显示（存在 `connected` DRM 输出；无任何连接器状态时退回校验 `boot_vga == 1`，避免台式机/MUX 独显直连误禁 NVDEC），且零子进程核验本机存在对应核显 VA-API 驱动（`iHD`/`i965`/`radeonsi`/`r600`，`LIBVA_DRIVER_NAME=nvidia` 除外）与 GStreamer VA 插件（优先 `libgstva.so`，回退 `libgstvaapi.so`，并严格遵守 `GST_PLUGIN_SYSTEM_PATH_1_0`/`GST_PLUGIN_SYSTEM_PATH` 即使为空串也覆盖默认目录的语义）时，才写入 `GST_PLUGIN_FEATURE_RANK` 降级 `nvh264dec`/`nvh265dec`/`nvvp9dec`/`nvvp8dec`/`nvav1dec`（含旧版 `nv*sldec`）并按核显实际 `renderD<N>` 节点提升对应解码器（`renderD128` 提升 `va*dec:MAX`，非 `renderD128` 提升 `varenderD<N>*dec:MAX`，仅在 `renderD128` 为 NVIDIA 且未装 `nvidia_drv_video.so` 时双列 `va*dec:MAX` 兜底；旧插件则提升 `vaapi*dec:MAX`），避免缺少 VA-API 或 `renderD` 反序时静默退回 CPU 软解；在无硬件 AV1 解码的旧核显（如 Intel TigerLake-H）上仍降级 `nvav1dec:0`，宁可以轻量 CPU 软解处理罕见 AV1 流也不唤醒高功耗独显与跨卡拷贝。

## 状态转换

- 客户端与 DNS 池：池未命中 → 单飞 `spawn_blocking` 构建共享 `reqwest::Client` 并挂载 `PinnedDnsResolver` → 写入 `CLIENT_POOL`（LRU 上限 32）；
  主机固定 DNS 未命中或过期 → 单飞解析并校验地址 → 写入 `DnsPinCache`（LRU 上限 128，命中不延长 TTL）而不重建客户端；配置/代理/安全模式变化 → 推进 `CLIENT_GENERATION` 并清空全部连接池与固定表，不复用旧连接绕过新检查。
- 媒体作用域：线路、严格模式、有效代理模式/地址或系统代理指纹变化 → `MEDIA_CONFIG_GENERATION`
  增加；只有 active 配置参与指纹，保存一个未启用的自定义地址不使媒体缓存失效。
- 公网 DNS：首次失败且 eligible → 翻转 `public_dns` 重试；成功 → `Routes.remember(host)`；
  后续失败或过期 → 回到系统解析路径。
- 代理：`system` 每次建客户端时重新读系统设置；`custom` 用用户保存的地址；`off` 强制
  `no_proxy()`。保存代理会推进线路选择代次，旧探测不能在新代理保存后切换线路。
- 响应：媒体字节请求返回 2xx 读取字节并按需经源声明参数解密；业务返回由源插件自行解包并遵循
  统一数据结构，HTTP 401 → `"401"`，HTTP `<nnn>` → 原样透传，网络错误保留 source chain 的脱敏文本。

## 约束与失败行为

- 严格模式默认开启。禁止 HTTPS 降级、普通内网/回环/链路本地/保留地址和危险的 IPv6 转换；
  198.18.0.0/15 的 FakeIP 是明确例外，不能当普通私网拒绝。
- 系统解析的严格校验只固定可放行地址：TUN fake-IP 合成的 IPv6 ULA 假地址会被丢弃，
  fake-IP IPv4 保留；只有整组地址都不可放行才报错。外部 DNS（DoH）结果仍整体校验。
- 不使用自动重定向。每一跳都要重新检查 scheme、主机/IP、DNS 和固定地址；视频源 `host.fetch` 还会逐跳校验目标属于 `manifest.network`（`origins` / `publishOrigins`）白名单，代理路径也必须保留逐跳检查，不能把安全判断交给代理。
- 只有 `reqwest` 的 `system-proxy` feature 能读取 Windows/macOS 固定系统代理；PAC 不支持。
  Android 的系统 Wi-Fi 代理不生效，只有 VPN/TUN 或显式 `HGHUBX_PROXY`。
- 媒体路由是有限入口，不是开放代理：只允许 `/img`、`/hls`、`/seg`，只接受 `u=` 目标，
  不接受任意 path/host。不得把 iOS capability 端口或 Linux 17650 扩成通用转发。
- 播放列表和分片缓存有上限；缓存键包含请求作用域（严格模式 + 媒体配置代次），旧配置的
  在途响应不能写进新作用域。
- 失败读取不伪装成空数据：错误响应、HTML 落地页、缺少 `items/pagination` 都返回错误；
  MacCMS 订阅适配器在返回非 JSON 网页或缺少 `list`/`class` 且业务 `code != 1` 时明确抛出错误（透传 `msg`），避免将禁搜/限流响应伪装为空列表，并对单 `url=` 包装地址把查询参数编码写入目标地址；媒体层 [`image.rs`](../../src-tauri/src/media/image.rs) 在加密分支前明确拒绝上游 2xx 空 body，由 `media/mod.rs` 对外返回 `502`（`400` 仅用于缺少 `u=` 参数），不返回 200 空 body。
- 日志不写 token、Cookie、代理认证、播放直链或查询参数；只记录固定操作名、主机/端口、
  资源编号、状态、耗时和脱敏错误类别。播放日志开启时，已有的 `proxy.end` 同时标记已知传输方式、确认的缓存命中，以及与本地错误头同源的固定媒体错误码；不新增分片请求或逐轮事件。[`src-tauri/src/net/redact.rs`](../../src-tauri/src/net/redact.rs) 的
  `redact_proxy()` 在缺失或空 `host_str()` 时安全返回 `"[已配置，原始值已隐藏]"`（不 `.unwrap()`），
  `redact_error_proxy_auth()` 通过括号感知 `scan_until()` 保留方括号 IPv6 主机并剥离 userinfo 与查询/片段参数。
- 生产路径避免 `.unwrap()` 放大进程崩溃：[`src-tauri/src/media/`](../../src-tauri/src/media/mod.rs)（`hls.rs`、`image.rs`、`segment.rs`、`response.rs`）与 [`src-tauri/src/session.rs`](../../src-tauri/src/session.rs) 的共享 `Mutex` 统一通过 `lock()` 恢复毒锁（`unwrap_or_else(|e| e.into_inner())`），`response.rs` 的 `apply_byte_range()` 安全校验 `HeaderValue::from_str`、`lib.rs` 的 `origin denied` 响应改走 `media::respond()`；[`src-tauri/src/logging.rs`](../../src-tauri/src/logging.rs) 在进程启动最早期经 `install_panic_hook()` 接入 `std::panic::set_hook`，用 `redact_error_proxy_auth` 与密钥扫描器清洗 `[panic]` 载荷（含 URL 凭据、Authorization、Cookie、token/password/secret/key 键值及引号值，并按 UTF-8 字符边界截断至 ≤512 字节）后落盘 `debug.log`，同时通过线程局部 `HOLDING_DEBUG_LOCK`/`IN_PANIC_HOOK` 守卫防止写日志期间 panic 导致锁死或递归。

## 验证命令

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib
node scripts/test-network-settings.mjs
node scripts/test-diagnostic-copy.mjs
node scripts/test-ios-native-media.mjs
```

`src-tauri/src/net/`、`src-tauri/src/source/`、`media_dns.rs`、`media/*`、`network_policy.rs` 的
单元测试覆盖重试终止、代理缓存键、DNS 回退、`host.fetch`/`host.crypto`、401/403 错误传播、
按需封面解密、Range、嵌套清单和脱敏。联网测试标记为 `#[ignore]`，需要显式环境变量；
浏览器脚本使用本地 fixture，不证明真实 CDN 或系统代理环境。

## 直放租约与媒体库

`library_connect`、`library_list`、`library_disconnect` 只接受用户显式配置的公网 HTTPS 服务。Rust 会话保管认证信息，严格检查来源、解析地址和重定向；不接入普通私网、明文 HTTP 或任意本机路径。前端列表只有临时条目标识、标题和文件夹标志等；`/seg?library=<id>` 在当前连接中查表，按范围读取，断开即撤销。不要将鉴权头、完整地址、会话标识写入日志。

`native_player_command` 串行管理一个原生播放租约；仅接受已有的直放路由。解码端只能通过带随机能力的本地回环 `/seg?native=<session>` 访问当前租约，源站请求仍走媒体代理；关闭、替换或打开失败即撤销。除原有 iOS 和 HarmonyOS 回环用法外，不向前端开放新的通用回环地址。桌面 `native_player_frame` 按会话返回有尺寸上限的像素帧。

P1 增加 `library_playback_info` 和 `library_report_playback`，仅根据当前连接签发的文件标识反查用户、条目与播放会话；请求发往原 HTTPS 服务，断开连接会取消在途任务。前端传秒数，宿主转换为每秒一千万刻度。原生轨道操作复用 `native_player_command` 的租约，动作是 `tracks`、`audio`、`subtitle`，不接受外部字幕地址。

Emby、Jellyfin 的用户名与密码仅发送至同一受检地址的登录端点，不写入本地偏好或日志；登录返回的访问令牌保留在 Rust 连接内。连接释放时尽力注销本次密码登录创建的会话；手动提供的令牌不会被注销。

### 媒体库取流和图片

仅媒体 GET 由媒体库传输层手动处理 301、302、303、307、308，最多五跳。每跳校验公网 HTTPS 目标，跨源重新解析并固定地址；保留范围请求，一旦离开原授权路径即不再携带服务认证。登录、目录和图片不自动跳转。library_latest 和 library_search 只能在已有连接中发布条目；library_poster 通过已签发标识获取限量、限大小、核验类型的图片，不接受外部图片地址。

### 媒体库资料与图像

library_detail 只读取当前连接签发的条目，library_portrait 仅按已登记的演职员序号读取。图片版本标识经校验后绑定条目与图片类型；缺图时在同一服务器尝试主图、缩略图、背景图和父级，最多九个候选、总计十四秒，认证失败停止。进度和收藏写入不跟随跨站跳转。

### 媒体库资料补全

- [补全命令](../../src-tauri/src/library/metadata.rs) `library_metadata` 只接受当前连接签发的条目标识；最多并行三项，断开取消，完成后复核服务器、条目和令牌代次。返回的资料不参与播放地址、权限、轨道、收藏或续播写入。
- [NFO](../../src-tauri/src/library/nfo.rs)：打开 WebDAV 文件详情时，从已校验路径构造同目录同名 `.nfo`，使用原站客户端，六秒超时，禁止跳转。其他服务器可手选文件导入。只接收单条 UTF-8 电影、剧、季、分集资料，限 512 KiB、12000 个节点；拒绝 DTD，不跟随外链，不接受本机路径。缺文件时保留文件名和推断年、季、集。
- [TMDB](../../src-tauri/src/library/tmdb.rs)：默认关闭，手动查询或显式启用本次连接的自动查询后，按编号或片名与年份唯一匹配。季与集使用剧编号或剧名和首播年，另核对季、集；不会把单集编号当剧编号。Emby 和 Jellyfin 详情读取 `ProviderIds`，Plex 读取 `Guid`。多页、重名或查询失败不猜测，不影响播放。
- 只读令牌仅发往固定的 TMDB 接口，图片使用独立匿名客户端，两者均固定公网 HTTPS 地址、禁用跳转，不携带媒体库认证。文字总限时 12 秒，图片另限 5 秒；单个响应最多 2 MiB。图片校验格式和文件头，失败保留文字。令牌仅在自动补全首次查询成功后保留于当前连接的内存，关闭即撤销，断开释放。

季、分集详情仅凭服务器返回的整剧标识在同一账号下追加一次剧资料读取（最多三秒），核对标识和剧类型后使用剧级 TMDB 编号或剧名与首播年。失败仍保留原详情，不拿分集播出年冒充首播年。此读取只访问所选媒体服务器，不会自行启用 TMDB。
