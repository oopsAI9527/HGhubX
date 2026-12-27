# 存储与偏好

## 责任与边界

存储子系统负责浏览器 `localStorage` 的键、旧键迁移、账号数据的本地副本、会话作用域、内容偏好和
清缓存语义；Rust 侧负责应用数据目录里的 `session.json`、`line.json`、`proxy.json`、
`security.json`、诊断日志开关以及官方可下载语言包目录 `i18n/v2/`。它不负责远端账号数据的业务合并规则（见
[feed-and-detail.md](feed-and-detail.md)），也不负责媒体内存缓存的实现（见
[network-proxy-media.md](network-proxy-media.md)）。

运行期只写 `hghubx_*`。旧键只用于升级迁移，且必须先确认新值已成功写入，才能删除旧值。

## 事实来源

- 键与迁移：[`src/shared/storage/storage.ts`](../../src/shared/storage/storage.ts) 的 `STORAGE_KEYS`（`app`、`swipeEp`、
  `theme`、`boldText`、`autoLine`、`locale`、`localeBarDismissed`、`haptic`、`homePages`、`tagsCache`、`sourceLibrary`、`sourceOrganization`、`sourceChecks`、`recentSources`、`favoriteDetails`、`favoriteOrder`、`updateDismissed`、`lanBgSync`、`androidUiStyle`、`dynamicColor`、`dynamicColorStyle`、`dynamicColorSpec`、`dynamicColorCache`、`backgroundPlay`、`autoPip`、`sourceCoverAspect`、`portraitDock`）、`UPDATE_DISMISSED_KEY`、`readDismissedUpdateTag()`、`writeDismissedUpdateTag()`、`readLocaleBarDismissed()`、`writeLocaleBarDismissed()`、`readLanBgSync()`、`writeLanBgSync()`、`readBoldTextPreference()`、`writeBoldTextPreference()`、`readAndroidUiStyle()`、`writeAndroidUiStyle()`、`readDynamicColorEnabled()`、`writeDynamicColorEnabled()`、`readDynamicColorStyle()`、`writeDynamicColorStyle()`、`readDynamicColorSpec()`、`writeDynamicColorSpec()`、`readBackgroundPlay()`、`writeBackgroundPlay()`、`readAutoPip()`、`writeAutoPip()`、`readPortraitDockPref()`、`writePortraitDockPref()` 与 `readStorage()`（内部私有 `LEGACY_KEYS`、`StorageKey` 与本会话已清理旧键 `Set`）；全局字体加粗运行时与跨端原生同步在 [`src/shared/lib/boldText.ts`](../../src/shared/lib/boldText.ts)（`initBoldText()`、`setBoldTextPreference()`、`useBoldText()`、`refreshNativeSystemBoldText()`）；应用更新忽略态由 [`src/shared/model/appUpdater.ts`](../../src/shared/model/appUpdater.ts) 的 `appUpdateKey()`、`dismissAppUpdate()` 与 `useAppUpdatePromptVisible()` 消费并同步 `storage` 事件。
- 跨端局域网同步合并：[`src/shared/lan/merge.ts`](../../src/shared/lan/merge.ts)（`mergeSourceLibraryBucket`、`mergeSourceLibraryBucketsMap`、`mergeHistoryEntry`、`mergeContentTagLists`、`mergeSourceOrganization`、`exportSourceOrganizationMap`、`applyIncomingSourceOrganization`）、[`src/shared/model/store.tsx`](../../src/shared/model/store.tsx)（`exportSourceLibraries`、`mergePeerLibrary`、`mergePeerLibraries`）、[`src/tv/library.ts`](../../src/tv/library.ts)（`exportAllSourceSnapshots`、`mergeSourceLibraryBuckets`）与 [`src/tv/tvSync.ts`](../../src/tv/tvSync.ts)（`applyTvLanSyncPayload`）；回归脚本见 [`scripts/test-lan-sync-merge.mjs`](../../scripts/test-lan-sync-merge.mjs) 与 [`tests/lan-sync-merge.ts`](../../tests/lan-sync-merge.ts)。
- 界面多语言与官方可下载语言包：前端采用**纯语义键引用 + 统一基准模板**（`hghubx-i18n-pack/v2`）：所有界面文案统一通过点分语义键（`MessageKey = keyof typeof zhCNPack.messages`）引用 [`i18n/packs/zh-CN.json`](../../i18n/packs/zh-CN.json) 基准模板，实现编译期 TypeScript 校验；主程序内置 `zh-CN`、`zh-TW` 与 `en`（`BUILTIN_LOCALES`；其中 `zh-CN.json` 作为基准词典静态导入，`zh-TW.json` 与 `en.json` 通过 Vite 按需动态导入，保持单一事实来源、零下载离线秒切且不可卸载）；其余经仓库 PR 审查合入的社区语言包同样位于 [`i18n/packs/`](../../i18n/packs/)，经 `zxsos/HGhubX` 官方 Release `i18n-packs`（`registry.v2.json`）按需下载并校验，**不提供任何第三方本地文件或外部 URL 语言包导入**。前端运行时见 [`src/shared/i18n/index.ts`](../../src/shared/i18n/index.ts)、[`src/shared/i18n/packs.ts`](../../src/shared/i18n/packs.ts) 与 [`src/shared/i18n/backendKeys.ts`](../../src/shared/i18n/backendKeys.ts)（`Locale`、`MessageKey`、`BASE_MESSAGES`、`BACKEND_I18N_KEYS`、`DEFAULT_LOCALE`/`BUILTIN_LOCALE`、`BUILTIN_LOCALES`、`LocaleMeta`、`DownloadTaskState`、`LocaleCatalogState`、`isLocale()`、`isBuiltinLocale()`、`isMessageKey()`、`readStoredLocale()`、`tr()`、`t()`、`trDynamic()`、`formatI18nList()`、`formatNamedError()`、`N_()`、`getLocale()`、`getLocaleMeta()`、`useLocale()`、`useLocaleCatalog()`、`initLocale()`、`setLocale()`、`refreshLocaleRegistry()`、`downloadAndApplyLocale()`、`removeLocalePack()`、`getKnownLocaleLabels()`），Rust 后端错误与状态语义键封装见 [`src-tauri/src/i18n_err.rs`](../../src-tauri/src/i18n_err.rs)（`@@i18n:[...]`/`@@i18n_join:[...]` 协议与裸语义键，前端由 `trDynamic()` 与 [`src/shared/api/errorFormat.ts`](../../src/shared/api/errorFormat.ts) 解码），标准版独立「语言」设置分组见 [`src/features/settings/LanguageSettings.tsx`](../../src/features/settings/LanguageSettings.tsx)（挂载于 [`Settings.tsx`](../../src/features/settings/Settings.tsx) `#settings-language`），TV 设置页见 [`src/tv/SettingsPage.tsx`](../../src/tv/SettingsPage.tsx)，方案 A 底部浮岛快捷切换器见 [`src/shared/ui/QuickLanguageBar.tsx`](../../src/shared/ui/QuickLanguageBar.tsx)；Rust 持久化、校验与下载见 [`src-tauri/src/i18n_packs/mod.rs`](../../src-tauri/src/i18n_packs/mod.rs)、[`commands.rs`](../../src-tauri/src/i18n_packs/commands.rs)、[`store.rs`](../../src-tauri/src/i18n_packs/store.rs)、[`net.rs`](../../src-tauri/src/i18n_packs/net.rs)、[`schema.rs`](../../src-tauri/src/i18n_packs/schema.rs) 与 [`verify.rs`](../../src-tauri/src/i18n_packs/verify.rs)，暴露 5 个 Tauri IPC 命令（`i18n_fetch_registry`、`i18n_download_pack`、`i18n_list_installed`、`i18n_read_pack`、`i18n_remove_pack`）与下载进度事件 `i18n:download-progress`（前端封装见 [`src/shared/api/api.ts`](../../src/shared/api/api.ts)）；源键与语言包静态门禁见 [`scripts/check-i18n.mjs`](../../scripts/check-i18n.mjs) 与 [`scripts/check-i18n-packs.mjs`](../../scripts/check-i18n-packs.mjs)，浏览器内置切换与社区包下载/持久化回归见 [`scripts/test-i18n.mjs`](../../scripts/test-i18n.mjs)。
- 内容偏好：[`src/shared/model/contentPreferences.ts`](../../src/shared/model/contentPreferences.ts) 的
  `CONTENT_PREFERENCES_KEY`、`MAX_BLOCKED_TAGS`、`MAX_TAG_LENGTH`、`normalizeTag()`、
  `normalizePreferences()`、`readPreferences()`、`tagIndex()`、`pinnedSet()`、`blockReason()`、`update()`、
  `useContentPreferences()`（`blockedTags` 与 `pinnedTags` 均按快照 `WeakMap` 建 O(1) 索引）。
- 本地账号：[`src/shared/model/accountData.ts`](../../src/shared/model/accountData.ts) 的 `ACCOUNT_KEY`、`CREDENTIAL_KEY`、
  `SyncState`、`favoritesKnown`、`favEpCounts`、`favSet`/`postFavSet`/`likeSet`/`postLikeSet`/`followSet`（按不可变数组引用 `WeakMap` 缓存的 O(1) 集合，支撑 `isFav()`/`isLiked()`/`isFollowing()`）、`sanitize()`、`persist()`、`setGuestSource()`、`setUser()`、`syncAccount()`、`clearHistory()`、
  `removeHistory()`、`addHistory()`、`useHistory()`、`getHistorySnapshot()`、`generation()`、`accountScope`、`saveCredential()`/`readCredential()`/`clearCredential()`、`sourceLibraryRevision`、`readSourceLibrarySnapshot()`、`removeOtherSourceFavorite()`；挂载时保留未访问账号桶与非当前源分桶的原始映射并在按 key 首次读取或导出时按需清洗，不阻塞冷启动；观看历史通过外部订阅（`useHistory`）与主 `StoreContext` 隔离，同剧同集高频 5 秒进度写回走 10 秒尾随防抖落盘并在 `visibilitychange`（隐藏）、`pagehide`、`beforeunload`、切换集数/视频、删除/清空历史及切号/切源/退出时同步落盘；
  「我的」批量取消收藏协调、动作修订、并发限流（视频与帖子均为 6 条一批）与批量结束合并写回 `seedFavoriteEpisodes` 见 [`src/features/account/Profile.tsx`](../../src/features/account/Profile.tsx)；
  收藏观看进度与新集更新计算见
  [`src/shared/model/favoriteProgress.ts`](../../src/shared/model/favoriteProgress.ts)。
- 收藏详情快照：[`src/shared/model/favoriteDetailCache.ts`](../../src/shared/model/favoriteDetailCache.ts) 的
  `FavoriteSnapshotScope`、`favoriteSnapshotAccountKey()`、`readFavoriteSnapshot()`、`saveFavoriteSnapshot()`、`upsertFavoriteSnapshotEntry()`、`flushFavoriteSnapshot()`、
  `clearUserFavoriteSnapshots()`、`clearFavoriteSnapshots()`、`DETAIL_LOADED_EVENT` 与 `publishLoadedDetail()`；收藏动作成功时通过 `upsertFavoriteSnapshotEntry()` 立即增量写入紧凑快照，不裁剪同桶其他条目；「我的」冷启动先用快照渲染卡片、筛选计数与「继续观看」，
  后台仍按 6 条一批重验全部收藏并对未覆盖在当前列表里的单条「继续观看」记录补齐/重验详情，首屏未缓存卡片立即提交渲染，其余屏外/重验批次合并后经 `startTransition` 更新，快照写回在 `Profile.tsx` 侧合并防抖（1000ms）并与底层按分桶缓存序列化 JSON 协同，批次结束、同会话卸载及 `pagehide`/`visibilitychange`（隐藏）时同步刷盘（退出登录或清缓存时丢弃挂起补丁，#386）。
- 应用偏好：[`src/shared/model/store.tsx`](../../src/shared/model/store.tsx) 的 `Persist`、`DEFAULTS`、
  `normalizeHistoryWithChanged()`、`loadPersistWithMeta()`、`readThemePreference()`、`LS`、
  `STORAGE_KEYS.theme`/`autoLine`；冷启动通过结构化字段比对判断是否存在旧键或字段迁移（跳过冗余同步 `JSON.stringify`，且首屏仅读取一次 `readThemePreference()`），已规范时跳过首挂重写（发生旧键或字段迁移时立即同步落盘），运行期离散偏好修改按序列化去重同步落盘，高频音量拖动走 400ms 防抖并在 `pagehide`/`beforeunload`/`visibilitychange`（隐藏）时同步刷盘；内部按职责拆分为 `useSourceState()`、`useNavigation()`、`useNavigationActions()`、`usePlaybackChrome()`、`usePlaybackAudio()`、`usePlaybackUi()`、`useLoginModal()`、`useAccountScope()`、`useAccount()`、`usePreferences()` 与无订阅 `useToast()`，同时保留 100% 向后兼容的 `useStore()`；`hg:source-changed` 仅由 `loadSourceState(true)` 与新源快照同批次推进 `lineEpoch`，不再重复递增。
- 视频源整理：[`src/shared/model/sourceOrganization.ts`](../../src/shared/model/sourceOrganization.ts)（[`src/features/settings/sourceOrganization.ts`](../../src/features/settings/sourceOrganization.ts) 保留重导出）
  处理标准版「视频源」面板的本地置顶、个人备注和分组以及 TV 端「设置 → 视频源与线路」与「切换视频源」弹窗的源置顶与排序，分别由
  [`src/features/settings/SourceManager.tsx`](../../src/features/settings/SourceManager.tsx)、
  [`src/features/settings/SourceQuickSwitcher.tsx`](../../src/features/settings/SourceQuickSwitcher.tsx)、
  [`src/tv/SettingsSourcesPanel.tsx`](../../src/tv/SettingsSourcesPanel.tsx) 与
  [`src/tv/TvSourceSwitcher.tsx`](../../src/tv/TvSourceSwitcher.tsx) 读取和编辑。
- 会话：[`src-tauri/src/session.rs`](../../src-tauri/src/session.rs) 的 `Session`、
  `SessionStore`、`bind()`、`bind_with_migration()`、`claim_legacy_for_source()`、`token()`、`user()`、`snapshot()`、`stored_origin()`、`revision()`、`commit_login()`、`rebase_if_trusted()`、
  `rebase_or_clear()`、`reconcile_on_boot()`、`clear_source()`、`remove_source()`、
  `set_if_revision()`、`is_current()`、`update_user_if_current()`、`clear_if_current()`、`persist_snapshot()`。
- 清缓存与缓存统计：[`src-tauri/src/api/platform.rs`](../../src-tauri/src/api/platform.rs) 的
  `cache_stats`、`cache_clear`、`cache_set_limit`；[`src-tauri/src/cache.rs`](../../src-tauri/src/cache.rs) 的
  `LruCache`、`CacheStatsReport`、`CacheClearReport`、`bind()`、`set_limit_mb()`、`cache_stats()`、`clear_all()`、`safe_cache_types()`。
- 诊断日志上限与清理：[`src-tauri/src/logging.rs`](../../src-tauri/src/logging.rs) 的
  `append_debug()`、`log_file_limits()`、`trim_rotated_pair()`、`trim_debug_files()`、`clear_debug_files()`；
  [`src-tauri/src/playback_log.rs`](../../src-tauri/src/playback_log.rs) 的异步命令
  `playback_log_status`、`playback_log_set`、`playback_log_set_limit`、`playback_log_clear`、`playback_log_write`、`playback_log_export_full`（均经 `tauri::async_runtime::spawn_blocking` 卸载磁盘读写与修剪，不阻塞 WebView 主线程；`playback_log::record()` 经 16 KiB `BufWriter` 按 2 秒周期缓冲刷盘，状态查询、开关切换、批次写完、清空、导出与进程退出时即时刷盘，自定义协议 `protocol.request` 移入 `tauri::async_runtime::spawn` 内异步记录；`Status.used_bytes` 仅统计受 `limit_mb` 管控的 4 个日志文件 `playback.*` 与 `debug.*`；私有导出临时文件 `exports/hghubx-logs-*.jsonl.txt` 最多保留最新 1 份，在启动绑定 `bind`/`bind_export_dir` 与设置有限上限 `set_limit_mb` 时自动清理，并在 `playback_log_clear` 时一并清除；`playback_log_export_full` 在 `reveal == true` 且原生已打开/分享或用户取消时仅回传首行环境头并保留真实 `bytes`/`lineCount`，避免经 IPC 重复搬运数十 MiB 全文）、`Status`、`ClearReport`；
  前端封装 [`src/shared/diagnostics/playbackDiagnostics.ts`](../../src/shared/diagnostics/playbackDiagnostics.ts) 的
  `LOG_LIMIT_TIERS`、`refreshPlaybackLogStatus()`、`setPlaybackLogLimit()`、`clearPlaybackLog()`。
- 账号同步与批量收藏回归：[`scripts/test-account-sync-empty-state.mjs`](../../scripts/test-account-sync-empty-state.mjs)，
  由 `scripts/test-smoke.mjs` 的 `account-sync` 套件调用（后接 `favorite-status-counts` 与 `i18n`）；界面未知态见
  [`src/features/account/Profile.tsx`](../../src/features/account/Profile.tsx) 的 `favoriteStateUnknown`。
- 迁移回归：[`scripts/test-storage-migration.mjs`](../../scripts/test-storage-migration.mjs)、
  [`tests/storage-migration.tsx`](../../tests/storage-migration.tsx)。

## 主运行时路径

| 运行期键 | 旧键 | 内容 |
| --- | --- | --- |
| `hghubx_app_v1` | `hghub_app_v1` | 游客偏好、喜欢（`likes`/`postLikes`/`likeEpisodes`）、收藏（视频/`postFavs`）、关注、观看记录（含 `localHistory`）、收藏已知集数基线（`favEpCounts`）、搜索历史、音量（桌面端使用；移动端 `<video>` 固定 1.0 软件增益并走 `muted`）、`muted`、`muteOnStartup`、`playbackRate`（全局固定播放倍速，`0.5×`–`5×` 预设档位，默认 `1`；跨视频/重启保持且播放器内切倍速同步更新）、`swipeEp`、`preferHevc`、`balanceVolume`（默认关闭）、`fsIdleSecs`、`idleControlsTransparency`、`startupTab`、`ambientGlow`（默认关闭）、画面增强和强度（`enhanceMode` 默认关闭/`enhanceStrength`）、`skipIntroSecs`、`skipOutroSecs`、`hlsAdFilter`（HLS 插播广告过滤，默认关闭；启动时与切换时同步 Rust 媒体层）、`holdSlowEnabled`（旧版慢放偏好，仅保留兼容）、`oledGuard`、`hiddenPlaybackButtons`（全移动端画面控件隐藏列表，默认空，`settings` 强制过滤不可隐藏） |
| `hghubx_swipe_ep_v2` | `hghub_swipe_ep_v2` | 上下划切集的一次性迁移标记 |
| `hghubx_theme` | `hghub_theme` | `light`/`dark`/`system` |
| `hghubx_bold_text_v1` | — | 标准版与 TV 端共享的「字体加粗」三档偏好（`system`/`on`/`off`，默认 `system`，经 `readBoldTextPreference()`/`writeBoldTextPreference()` 读写并由 [`src/shared/lib/boldText.ts`](../../src/shared/lib/boldText.ts) 实时切换 `html.font-bold` 与 `--hg-fw-*` 字重令牌；清缓存保留不删） |
| `hghubx_locale` | — | 界面语言偏好（规范 BCP-47 标签，默认 `zh-CN`；升级后本地缺包时保留不清空） |
| `hghubx_locale_bar_dismissed_v1` | — | 方案 A 底部快捷语言浮岛胶囊已收起标记（桌面端主界面、全端使用协议/首启无源引导页及 TV 首页生效；移动端进入主壳后不再叠加底栏，改由「设置 → 语言」切换；清缓存保留不删） |
| `hghubx_haptic_v1` | — | 移动端按键与手势震动反馈强度（`off`/`light`/`medium`/`strong`，默认 `medium`） |
| `hghubx_home_pages_v1` | — | 首页默认流与置顶标签按源记录的已知总页数（供跨页随机采样使用；原值损坏时保留不覆盖） |
| `hghubx_tags_cache_v1` | — | 全部标签页按 `${sourceId}:${lineEpoch}` 缓存的已过滤非空标签目录（点击刷新强制重探；原值损坏时保留不覆盖） |
| `hghubx_source_library_v1` | — | 游客态按 `sourceId` 分桶隔离的本地喜欢、收藏、关注与观看历史（`version:1`；首次激活带旧游客数据时单次认领，不向其他源复制） |
| `hghubx_source_organization_v1` | — | 标准版与 TV 端共享按 `sourceId` 保存的置顶（TV 端与标准版共用）、归档（可选 `archived: true`，关闭时省略以保持 `version:1` 向后兼容；归档源默认不在快切器与多源聚合搜索中展示，局域网同步合并时保留本机归档标记）、自定义备注名（`alias`，上限 40 字，为空时省略以保持 `version:1` 向后兼容，仅改展示名不修改源包与签名，升级/回滚自动保留）、个人备注和分组归属及自定义分组（`version:1`） |
| `hghubx_source_checks_v1` | — | 标准版按源 ID、版本和安装时间记录最近一次检测时间、结果、耗时、条目数及归一化失败原因与 `reasonCode`（`version:1`） |
| `hghubx_recent_sources_v1` | — | 标准版与 TV 端记录最近使用过的视频源 ID 顺序（`{ version: 1, ids }`，上限 8 项，由 `readRecentSourceIds()`/`recordRecentSourceId()`/`pruneRecentSourceIds()` 维护并派发 `hg:recent-sources-changed`），供快切器「最近使用」、桌面侧栏快捷位与顶部胶囊左右滑切使用；另由 [`src/features/feed/homeSnapshotCache.ts`](../../src/features/feed/homeSnapshotCache.ts) 在纯内存维护最多 4 个源（5 分钟 TTL）的首页列表快照，退出登录或清缓存时通过 `hg:home-cache-clear` 清空 |
| `hghubx_favorite_details_v1` | — | 「我的收藏」详情快照，按 `${encodeURIComponent(sourceId)}:${accountKey}`（`guest` 或 `user:${user.id}`）分桶隔离（`version:2`，每桶视频/帖子各最多 600 条、最多 64 个分桶）；只存卡片、筛选与续播所需的紧凑字段（标题、封面、标签、评分、集数、磁盘存 `ep_nums` 并在读取时还原 `episodes`、完结状态、更新时间），不落播放直链、简介、作者或账号互动态；按 `keep`（收藏优先、近期观看在后）顺序去重裁剪，按 1000ms 节流落盘并缓存未改动分桶的序列化 JSON，尾批写入在批次结束、`pagehide` 或页面隐藏时同步落盘，写入失败保留上次快照 |
| `hghubx_favorite_order_v1` | — | 跨视频源合并收藏的加入时间索引（`{ version: 1, byKey }`，键为 `favoriteOrderKey(sourceId, kind, id)`，保留最新 2000 条），由 `readFavoriteOrderMap()`/`recordFavoriteAdded()`/`removeFavoriteOrderEntry()` 读写；跨源「全部视频源」视图按加入时间倒序排列（无时间戳回退源序与桶内顺序），写入失败时静默跳过且保留旧数据；「我的」多源态（与 TV 片库）支持按源筛选、展示来源角标并点击自动切源进入播放（单源态保持既有行为，非当前源云端账号收藏需切至所属源后再取消） |
| `hghubx_auto_line` | `hg.autoLine` | 自动选线开关 |
| `hghubx_usage_agreement` | — | 使用协议版本与签署时间 |
| `hghubx_mobile_hold_guide_v2` | — | 移动端「播放手势」引导已读标记；更新长按调速说明仍沿用本标记，已读用户不再弹出。旧版 `hghubx_mobile_hold_guide_v1` 原样保留，不作为本版已读 |
| `hghubx_tv_display_v1` | `hghubx.tv.display.v1` | TV 端画面过扫描边距（`{ horizontal, top, bottom }`，`0–12`，映射为 `--tv-inset-*`） |
| `hghubx_tv_playback_v1` | `hghubx-tv-playback-v1` | TV 端连播、倍速（`0.5×`–`5×`）、编码、画面增强（`pictureEnhancement`，旧记录默认关闭）、跳过片头/片尾（`skipIntroSecs`/`skipOutroSecs`，`0–600` 秒）、HLS 插播广告过滤（`hlsAdFilter`，默认关闭，同步 Rust 媒体层）与 OLED 防烧屏（`oledGuard`）偏好 |
| `hghubx_tv_pin_v1` | — | TV 端 4 位启动解锁 PIN 码开关与盐值摘要（不存明文密码） |
| `hghubx_authors_cache_v1` | — | 创作者目录与关注列表本地缓存（`authorDirectory.ts`） |
| `hghubx_discovery_cache_v1:`（前缀） | — | 发现/专题页按固定 `hghubx_discovery_cache_v1:${baseKey}` 键存 `{ scopeKey, data }`（读取校验 `${sourceId}:${lineEpoch}`，避免切线泄露旧键），内存侧 LRU 上限 16 条（`Discover.tsx`） |
| `hghubx_hot_tags_cache_v1` | — | 搜索页热门标签本地缓存（`SearchTags.tsx`） |
| `hghubx_tag_hint_dismissed_v1` | — | Feed 标签引导提示条已关闭标记（`useTagHint.ts`） |
| `hghubx_update_dismissed_v1` | — | 应用更新浮窗「此版忽略」/「忽略」记录的版本标识（`tag` 或 `latest`，经 `readDismissedUpdateTag()`/`writeDismissedUpdateTag()` 读写；仅抑制同版本浮窗，不隐藏红点与设置页更新入口；清缓存保留不删） |
| `hghubx_lan_bg_sync_v1` | — | 局域网互联「允许已配对设备随时连接」后台监听开关本地偏好（经 `readLanBgSync()`/`writeLanBgSync()` 读写，默认关闭，与 Rust `lan_peers.json` 的 `allow_background` 保持同步；清缓存保留不删） |
| `hghubx_android_ui_style_v1` | — | Android 标准版「设置 → 通用 → 界面风格」偏好（`classic`/`md3`，经 `readAndroidUiStyle()`/`writeAndroidUiStyle()` 读写，默认 `classic`，已显式写入 `md3` 的现有用户保留 `md3`；处于 `classic` 时采用经典视觉与配色并隐藏 Material You 动态取色子项，原动态取色键保留不删；清缓存保留不删） |
| `hghubx_dynamic_color_v1` | — | Android 12+ Material You 壁纸动态取色开关偏好（`"1"`/`"0"`，经 `readDynamicColorEnabled()`/`writeDynamicColorEnabled()` 读写，默认开启——未写键时为真，显式关闭写入 `"0"`；仅在支持原生 Monet 取色的设备上展示开关，关闭或 Android 11 及以下时自动回退至 `#6750A4` `SPEC_2025` 官方 MD3 基线色；清缓存保留不删） |
| `hghubx_dynamic_color_style_v1` | — | Android 12+ Material You 色彩风格偏好（`TonalSpot`/`Neutral`/`Vibrant`/`Expressive`/`Rainbow`/`FruitSalad`/`Monochrome`/`Fidelity`/`Content`，默认 `TonalSpot`，经 `readDynamicColorStyle()`/`writeDynamicColorStyle()` 读写；清缓存保留不删） |
| `hghubx_dynamic_color_spec_v1` | — | Android 12+ Material You 色彩标准偏好（`SPEC_2021`/`SPEC_2025`，默认 `SPEC_2025`，经 `readDynamicColorSpec()`/`writeDynamicColorSpec()` 读写；清缓存保留不删） |
| `hghubx_dynamic_color_cache_v1` | — | Android 12+ Material You 已计算 MD3 深浅色 49 项语义方案缓存（`{ version: 2, key: "<seed>:<style>:<spec>:<darkContrast>:<lightContrast>", dark, light }`）；命中时冷启动同步应用完整 MD3 令牌且免加载 `@material/material-color-utilities`，仅在 Android 12+ 需要基于新种子、风格、标准或反推对比度计算方案时动态按需导入并更新；官方 `#6750A4` 基线使用内置预计算方案不写缓存，非支持平台绝不写入 |
| `hghubx_bg_play_v1` | — | 「设置 → 播放 → 后台播放」开关本地偏好（经 `readBackgroundPlay()`/`writeBackgroundPlay()` 读写，默认关闭 `"0"`，开启写入 `"1"`；清缓存保留不删） |
| `hghubx_auto_pip_v1` | — | 「设置 → 播放 → 自动画中画」开关本地偏好（经 `readAutoPip()`/`writeAutoPip()` 读写，默认开启——未写键时为真，显式关闭写入 `"0"`，开启写入 `"1"`；仅在支持 Android 8+ 原生画中画的设备上展示入口；清缓存保留不删） |
| `hghubx_source_cover_aspect_v1` | — | 标准版与 TV 端共享的按源封面比例缓存（`{ version: 1, bySource: Record<sourceId, "portrait" \| "landscape" \| "square"> }`，上限 128 个源，由 [`src/shared/ui/coverFit.ts`](../../src/shared/ui/coverFit.ts) 读写）；源在 `manifest.media.coverAspect` 显式声明固定比例时优先采用声明值，未声明或 `"auto"` 时按首批加载封面的实测宽高多数投票自动识别并持久化，切源时即时同步 `<html data-cover-aspect>` 并驱动网格、横滑货架、排行缩略图、详情封面与 TV 网格列数联动；原值损坏或写入失败时保留旧键不覆盖 |
| `hghubx_portrait_dock` | — | 桌面三端竖屏高度最大化模式的水平停靠偏好（`{ side: "left" \| "right", xRatio: number }`，经 `readPortraitDockPref()`/`writePortraitDockPref()` 读写，由 [`src/shared/model/portraitDock.ts`](../../src/shared/model/portraitDock.ts) 在窗口拖动/缩放防抖后及退出前通过 `desktop_portrait_capture_dock` 记录）；首次默认靠右，冷启动不自动进入窄窗态，清缓存保留不删 |
| `hghubx_mini_pip_v1` | — | 桌面三端迷你悬浮小窗（PiP）的位置与横竖屏尺寸偏好（`{ xRatio, yRatio, landscapeWidth?, landscapeHeight?, portraitWidth?, portraitHeight? }`，经 `readDesktopMiniPipPref()`/`writeDesktopMiniPipPref()` 读写，由 [`src/shared/model/desktopMiniPip.ts`](../../src/shared/model/desktopMiniPip.ts) 在拖动/缩放防抖后及退出前通过 `desktop_mini_pip_capture` 记录）；首次默认右下角边距 `24pt`，冷启动不自动进入小窗态，清缓存保留不删 |
| `hghubx_danmaku_config_v1` | — | 自定义弹幕服务器列表（含单条 `allowLocalHttp` 开关）、全局启用、`autoMatchMode`（`selected`/`all`）、按源自动加载开关 `autoLoadSources`、透明度/字号/显示区域/流速/同屏上限、重复合并与类型/关键词屏蔽规则（清缓存保留不删） |
| `hghubx_danmaku_bindings_v1` | — | 按 `${sourceId}:${videoId}` 缓存的弹幕剧集绑定与单集时间偏移（上限 200 条 LRU；清缓存保留不删） |
| `CONTENT_PREFERENCES_KEY` | — | 屏蔽标签、暂停过滤、隐藏无标签内容 |
| `ACCOUNT_KEY` | — | 按 `[origin, user.id]` 分桶的账号本地副本 |
| `CREDENTIAL_KEY`（`hghubx_credential_v1`） | — | v2 按源隔离凭据映射 `{ version: 2, bySource: Record<sourceId, { username, password, userId, origin, fields? }>, legacy? }`（向后兼容读取旧版 v1 扁平对象；`bySource` 与 `legacy` 均为空时调用 `removeItem` 删除该键），仅用于可静默重登源（登录表单不含 `code`/`captcha`/`turnstile`）的同源同账号 401 静默重登；无归属旧值与他源条目不用于重登 |

移动端按钮的默认触觉由 [`src/shared/lib/haptics.ts`](../../src/shared/lib/haptics.ts) 的
`initMobileHaptics()` 统一处理：只在按钮的 `click` 完成时触发一次 `tap`；滚动、拖拽、长按
或控件自己通过手势触发的反馈不会重复叠加，避免列表上下滑、底栏轻触和长按作者时误震。

应用数据目录还保存 `session.json`（v2 按 `source_id` 分源隔离会话，Unix 权限 `0600` 原子写入）、`line.json`（v2 线路）、`proxy.json`（代理）、
`security.json`（严格模式）、`cache.json`（缓存上限档位，默认 `128` MB，`0` 表示无上限）、可选的 `playback-diagnostics.json`（诊断开关与总日志上限 `limitMb`，可选 `4 MB`/`8 MB`/`16 MB`/`32 MB`/`无上限`，默认 `4` MB，`0` 表示无上限）、官方可下载语言包目录 `i18n/v2/`（含 `packs/<locale>.json`、`installed.json` 与 `registry-cache.json`，与旧版 v1 磁盘存储完全隔离，由 `i18n_packs::bind()` 绑定，写入统一经同目录 `.tmp.<seq>` → `sync_all()` → `rename` 原子落盘，读取必须经 `installed.json` 的 `fileSha256` 及 v2 语义键 Schema 复核并免疫 `cache_clear`），以及视频源与局域网互联持久化数据 `sources/`（含每源统一持久化站点 Cookie 罐 `sources/<id>/cookies.json`：v2 Schema 向后兼容 v1，记录每授权 `origin` 的浏览器捕获/手动与 Netscape `cookies.txt` 导入/自动过检/局域网接收 Cookie、来源标签、更新时间与 `learned_ua`，Unix `0600` 原子写入；重启、切源与 `cache_clear` 均保留，切换代理仅剥离 `cf_clearance` 并清内存路由态，登出仅清当前源瞬态，移除源或经「设置 → 存储」统一入口 [SiteCookieManagerModal.tsx](../../src/features/settings/SiteCookieManagerModal.tsx) 调用 `source_clear_cookies` / `source_clear_all_cookies` 时清理磁盘）、`lan_peers.json`（v2 以向后兼容的 `#[serde(default)]` 追加本机 `device_name`/`allow_background` 及对端 `protocol_version`/`peer_kind`/`peer_edition` 字段，`pair_key` 在 `Debug` 中脱敏且校验使用 `ring::constant_time`，Unix 平台以 `0600` 权限原子落盘，详见 [source-plugins.md](source-plugins.md)）；它们由 Rust
对应的 `bind()`/`set()` 管理，不经过 `localStorage`。

1. `readStorage(key)` 先读新键，并以进程内 `Set` 记录本会话已确认不存在或已清理的旧键。新键存在且旧键未记录已清理时，先检查 `localStorage.getItem(legacyKey) !== null`，存在时才尝试删除对应旧键；删除失败不记入已清理集合，留到下次启动重试，不影响读取。新键不存在时读旧键，成功 `setItem` 并回读一致后才 `removeItem` 并记入已清理；配额不足或禁止写入时保留旧键并返回旧值。任何异常返回 `null`，让调用方使用默认值。
2. `loadPersistWithMeta()` 从 `STORAGE_KEYS.app` 读取应用状态（收藏、观看记录、搜索历史、音量、静音、
   `swipeEp`、`preferHevc`），用 `DEFAULTS` 合并并经 `normalizeHistoryWithChanged()` 升级旧的 `number[]`
   观看记录；通过结构化字段与已移除旧键检查判断原始记录是否已与规范化结果一致（含 `muteOnStartup` 导致的启动静音归一，无需在冷启动期执行冗余 `JSON.stringify`），规范时首挂不再重复写回 `hghubx_app_v1`，仅在旧键或字段迁移时立即落盘；运行期离散偏好变更经序列化去重后同步落盘，高频音量拖动走 400ms 防抖并在 `pagehide`/`beforeunload`/`visibilitychange`（隐藏）时同步落盘。`swipeEp` 有一个一次性迁移：旧配置的 `false` 是旧默认，不视为用户显式关闭；
   迁移标记写入 `STORAGE_KEYS.swipeEp` 后才不再改用户后来选择的 `false`。`startupTab`
   只接受 `home`/`search`/`category`/`profile`，缺失或非法回退 `home`；启动时以它初始化
   当前标签页，修改后下次启动生效（#180-1）。「设置 → 通用 → 启动时打开的页面」只显示标题
   与视频源支持的页面选项（「首页/搜索/分类/我的」），不另加副标题；移动端对 4–5 档设置选项（启动页、缓存上限、日志上限）使用可折行的 `>=44px` 胶囊组（`SettingsOptionPicker`），桌面端继续保留 `SegmentedControl`。
   `hghubx_app_v1` 中 `enhanceMode`/`enhanceStrength` 与 `hghubx_tv_playback_v1` 中 `pictureEnhancement` 的 UI 开关与设置搜索项在 WebKit 宿主（`isLinuxWebKit`、`isIos`、`isMacosWebKit`）上通过 `isPictureEnhanceSupported()` 隐藏，已写入本地存储的旧偏好值保留不删。
   `idleControlsTransparency` 保存淡化阶段的整数透明百分比（10–90，默认 60），旧记录缺字段时取默认。
   `hiddenPlaybackButtons` 保存全移动端（Android、iOS 与非 PC HarmonyOS）隐藏的画面按钮 ID（[`playbackControls.ts`](../../src/shared/model/playbackControls.ts)），读取与写入时均经 `normalizeHiddenPlaybackButtons` 过滤无效 ID 并强制剔除常驻不可隐藏的 `settings`（「更多」）。旧版本遗留的 `playbackWheel*` 轮盘配置键在 `loadPersistWithMeta()` 升级读取时静默剥离，不影响其他用户数据与偏好。
3. 主题偏好单独存 `STORAGE_KEYS.theme`（`light`/`dark`/`system`），`AppProvider` 首屏仅调用一次 `readThemePreference()` 初始化偏好与解析主题。启动时先应用已保存主题，
   再根据 `prefers-color-scheme` 解析 `system`（HarmonyOS 因底层 ArkWeb 默认 `WebDarkMode.Off`，由 [`src/shared/lib/systemTheme.ts`](../../src/shared/lib/systemTheme.ts) 优先经宿主命令 `system_theme` 与事件 `hg:system-theme` 跟随系统，并通过 `set_system_bar_theme` 同步状态栏/导航栏图标色与窗口底色；Android 标准版同步通过 `__HG_ANDROID__.setSystemBarTheme` 调整系统栏图标深浅色对比度）；解析结果不覆盖偏好本身。Android 标准版由 `STORAGE_KEYS.androidUiStyle`（`hghubx_android_ui_style_v1`，默认 `classic`，可切为 `md3`）经 [`src/shared/lib/dynamicColor.ts`](../../src/shared/lib/dynamicColor.ts) 控制实时切换：默认及处于 `classic` 时不启用 `theme-md3`/`theme-dynamic`、不加载 `assets/md3-*.css`/`MdRipple`/`mcu` 与 Monet 色板，采用经典视觉与配色并保留既有的动态取色键待切至 `md3` 恢复；切至 `md3` 时启用 `html.theme-md3` 与 `html.theme-dynamic`（含 49 项官方 `--md-sys-color-*`、`--p-*` 与 `--dyn-video-*` 令牌及 [`src/styles/md3-tokens.css`](../../src/styles/md3-tokens.css)、[`src/shared/ui/md3/MdRipple.tsx`](../../src/shared/ui/md3/MdRipple.tsx)）；在 `md3` 模式下，Android 12+（`API >= 31`）另在 `STORAGE_KEYS.dynamicColor`（`hghubx_dynamic_color_v1`，默认开启，显式关闭写入 `"0"`）、`STORAGE_KEYS.dynamicColorStyle`（`hghubx_dynamic_color_style_v1`，默认 `TonalSpot`）与 `STORAGE_KEYS.dynamicColorSpec`（`hghubx_dynamic_color_spec_v1`，默认 `SPEC_2025`）保存 Material You 壁纸动态取色及 MD3 色彩风格/标准偏好，开启时写入 `data-md3-color="wallpaper"`——冷启动优先命中 `STORAGE_KEYS.dynamicColorCache`（`hghubx_dynamic_color_cache_v1`，`version: 2`）或先同步应用 Android 14+ 原生 28 项语义角色与 Monet 色阶实现零闪烁，仅在缓存未命中时按需动态 `import("@material/material-color-utilities")`（Android 14+ 默认风格优先保留原生语义角色并按反推系统对比度档位补齐其余角色，其他风格或 `SPEC_2021` 亦沿用反推对比度计算）；关闭或 Android 11 及以下时自动回退 `data-md3-color="baseline"`，直接使用内置预计算的官方 `#6750A4` `SPEC_2025` 基线方案实现首帧零闪烁且不加载 `mcu` 分包；非 Android 与 TV 端冷启动不预加载也不加载 `mcu` 分包，并完整清除全部类名、`data-md3-color` 与内联动态属性。写主题失败只忽略，
   不阻塞界面。界面语言单独存 `STORAGE_KEYS.locale`（默认内置 `zh-CN`，不跟随 `navigator.language` 自动切换）：`zh-CN`、`zh-TW`、`en` 三种内置语言零下载离线秒切且不可卸载（统一以 `i18n/packs/zh-CN.json` 为语义键基准模板，`zh-TW`/`en` 按需加载自 `i18n/packs/` 单一词库）；其余经 PR 合入的社区语言包从 `zxsos/HGhubX` Release `i18n-packs`（`registry.v2.json`）按需下载（目录列表自动过滤已内置的 `zh-TW`/`en`），**不提供第三方本地或 URL 导入**；查词按「当前语言包 → 同语族基础包（如 `zh-HK` → `zh-TW`、`en-GB` → `en`）→ 默认内置英语包 `en`（中文变体除外）→ `zh-CN` 基准模板」回退；Rust 错误等运行期动态文案通过 `trDynamic()` 递归解码 `@@i18n_join:[...]` 与 `@@i18n:[key, ...args]` 协议信封，再按 `MessageKey` 匹配与 `zh-CN` 基准文案反查翻译（列表拼接使用 `formatI18nList()` / `common.listSeparator`，带名称错误使用 `formatNamedError()` / `error.namedItem`）。协议页默认零网络请求，仅在用户主动点开方案 A 底部快捷浮岛（[`QuickLanguageBar.tsx`](../../src/shared/ui/QuickLanguageBar.tsx)）或展开设置页独立「语言」分组（`#settings-language`）时懒加载 `i18n_fetch_registry`；下载走 `i18n_download_pack`（通过 `i18n:download-progress` 上报进度、校验 `<= 512 KB`/`hghubx-i18n-pack/v2` Schema/语义键格式/`fileSha256` 并原子落盘至 `<app_data_dir>/i18n/v2/packs/<locale>.json`），全部切换/下载受单调 `switchGeneration` 守卫（不变量 2），成功后才写入 `hghubx_locale` 并同步 `<html lang>`。对于非内置社区语言，若 `hghubx_locale` 存有对应标识但本地尚无语言包，**绝不清空原键值**（不变量 7），先无阻塞渲染 `zh-CN`；若使用协议已同意则静默尝试一次后台下载自恢复，失败时保留 `missingSavedLocale` 并在方案 A 浮岛胶囊内提供一键补全入口（未同意协议前绝不发起联网）。标准版与 TV 端默认统一使用纯系统字体栈（`system-ui, -apple-system, BlinkMacSystemFont, sans-serif` 及 Emoji 回退），不再提供独立的「使用系统字体」开关；历史遗留的 `hghubx_system_font` 键不再读写。字体加粗偏好独立保存在 `STORAGE_KEYS.boldText`（`hghubx_bold_text_v1`，`system`/`on`/`off`，默认 `system`），由 [`src/shared/lib/boldText.ts`](../../src/shared/lib/boldText.ts) 在 [`src/main.tsx`](../../src/main.tsx) 与 [`src/tv/bootstrap.tsx`](../../src/tv/bootstrap.tsx) 入口冷启动同步切换 `<html class="font-bold">` 并驱动全端 `--hg-fw-400`–`--hg-fw-800`、Tailwind `--font-weight-*` 与 MD3 `--md-sys-typescale-*-weight` 字重令牌按阶梯整体上移（支持标准版「设置 → 通用 → 字体加粗」与 TV 版「设置 → 通用与安全 → 字体加粗」实时切换及跨标签页 `storage` 同步；写入失败保留内存态且清缓存不删除）。
4. 内容偏好存在 `CONTENT_PREFERENCES_KEY`，结构是
   `{blockedTags, pinnedTags, pinnedTopics, paused, hideUntagged}`。`normalizeTag()` 只做 trim、压缩空白和小写化，
   不做模糊匹配；屏蔽标签最多 200 个、单个标签 64 字符；置顶标签为 `{name, sourceId}` 并按源作用域（每源最多 24 个），旧版裸名称置顶读入为 `sourceId: ""` 的无作用域项，仍在标签页可见可管理，但不再接管任何源的首页混排。置顶专题 `pinnedTopics` 每源最多 24 个，每项存 `{slug, title, cover?, video_count?, sourceId}` 并按 `sourceId` 作用域展示（专题 slug 跨源会撞）；旧数据缺该字段时回空数组，仅 `mergeContentPreferences()` 收到对端传入 `pinnedTopics` 时并集兼容保留。读取失败/JSON 损坏 → 全空偏好；写入失败 →
   本次内存偏好仍生效，同时把 `storageError` 暴露给 `PreferenceStorageNotice`，重启可能回退。
5. 账号数据按 `[origin, user.id]` 分桶保存在 `ACCOUNT_KEY`，值带 `version:1`。`accountScope`
   是 `${key}:${generation}`，`generation` 在登录/退出/切换账号时递增；所有详情、标签门、
   播放和动作 key 都使用它。`favoritesKnown` 独立于 `favs`：在云端收藏开启（`accountFeatures.favorites !== false`，默认值）时，只有远端返回了
   `favorite_video_ids` 数组才置 true，缺字段或读取失败保持 false，UI 显示“收藏状态未知”，
   不能显示“还没有收藏”；仅当源在 `manifest.account.features.favorites` 显式声明 `false` 时，收藏退化为账号本地桶，不要求远端返回 `favorite_video_ids` 也不触发“收藏状态未知”。同理 `features.history = false` 时跳过远端观看历史的上传、读取与删除，仅维护账号本地桶。
6. 游客数据在无源/兼容模式下由 `store.tsx` 的 `saveGuest` 写入 `STORAGE_KEYS.app`，存在激活视频源时按 `sourceId` 分桶写入 `STORAGE_KEYS.sourceLibrary`（冷启动从 `null` 认领首个源保留 `generation` 以免误丢在途 `app_boot`；运行期切源或移除最后源时 `setGuestSource()` 先同步刷盘旧源待写进度与脏历史、清理计时器并递增 `generation`，同时将当前会话视图重置回目标源游客态并更新 `accountScope` 为 `guest:${sourceId}:${generation}`，待随后 `app_boot` 恢复目标源登录态，避免跨源数字 ID 与会话串号；首次激活存在旧游客数据时仅由该源单次认领，写入失败保留旧值）；登录用户的数据写
   `ACCOUNT_KEY`。登录/退出时 `setUser()` 清空 pending、上传计时器和同步状态，但不清空本地
   收藏/历史对象，且仅在 `sourceId` 相同时允许跨可信线路迁移本地账号桶（避免两源同 `user.id` 时误删或覆盖他源桶）；账号同步的合并、dirty history、`clearHistory()` 和 `removeHistory()` 的远端删除见
   `accountData.ts`。`CREDENTIAL_KEY`（`hghubx_credential_v1`）升级为 v2 分源映射 `{ version: 2, bySource, legacy? }` 并向后兼容读取旧版 v1 扁平对象：登录/注册成功时，仅当当前源登录表单不含一次性校验字段（`code`/`captcha`/`turnstile`，即 `canSilentRelogin === true`）才写入 `bySource[sourceId]`（保留他源条目并清理已匹配 `legacy`，可选附带可复用登录 `fields`）；若登录表单含一次性校验字段则仅清除当前源凭据并在 401 时跳过静默重登、直接提示手动重登；显式退出、静默重登被上游拒绝（密码错误）、重登返回不同账号或经 `source_remove` / `source_remove_many` 移除对应源时同样仅清理该源凭据；`bySource` 与 `legacy` 均为空时调用 `localStorage.removeItem` 删除该键。
7. `SessionStore` 把 v2 分源会话映射 `{ "version": 2, "sessions": { "<source_id>": { origin, token, user } }, "legacy"?: { origin, token, user } }`（`legacy` 为 `None` 时省略）写入应用数据目录的 `session.json`：`self.state` 锁内仅完成内存状态校验、变更与单调 `write_seq` 快照准备（`update_user_if_current()` 在 `cur.user == user` 未变化及 `clear_source()` 未移除任何槽位时跳过落盘），释放 `self.state` 后在锁外执行 JSON 格式化并经独立 `persist_lock: Mutex<u64>` 串行执行 `.json.tmp` → `sync_all()` → `rename` 原子落盘（Unix 平台强制 `0600` 权限，且丢弃 `seq <= last_persisted` 的乱序陈旧快照），既避免 `fsync` 阻塞并发读取，又防止较慢的旧写回覆盖较新的登录或登出。`source_id` 与 `revision` 仅驻留内存（不落盘），每个 `source_id` 拥有由进程内单调计数器分配的独立 `revision`（从 `1` 递增，清理、移除与同 token 重新登录都会推进该源 `revision`），`token()`/`user()`/`snapshot()`/`is_current()` 严格校验 `source_id + origin`（及代次与身份），即使多源共享同一 `origin` 也互不泄露。启动期 `bind_with_migration()` 兼容迁移旧版 v1 单槽 `session.json`：① 缺少 `origin` 或 `token` 直接忽略（fail closed，须重新登录）；② 仅匹配 1 个已安装源的非通配符固定 `origins` 时直接迁入 `sessions[source_id]`；③ 固定 `origins` 无匹配但持久化 `line.json` 的 `base` 与旧会话 `origin` 一致且绑定已安装 `source_id` 时迁入 `sessions[source_id]`（覆盖镜像与自定义线路升级）；④ 均未匹配时保留为隐藏 `legacy` 孤儿（不暴露为活跃会话），待对应源在 `app_boot` 首次匹配固定 `origins` 时由 `claim_legacy_for_source()` 单次认领并清除 `legacy`；⑤ 匹配 `>= 2` 个已安装源（归属歧义）时 fail closed，不分配也不保留可认领孤儿。`source_remove` / `source_remove_many` 在移除源后同步经 `SessionStore::remove_source()` 清除该源会话槽，不影响其他源。
8. 媒体内存缓存与磁盘缓存上限由 [`src-tauri/src/cache.rs`](../../src-tauri/src/cache.rs) 的 `cache.json`（可选档位 `128 MB`/`256 MB`/`512 MB`/`1 GB`/`无上限`，默认 `128 MB`；`limitMb=0` 时 `LruCache` 不按字节或条数自动淘汰）控制，调低上限时立即按 LRU 淘汰多余条目。`cache_stats` 返回真实内存缓存与各平台纯缓存目录占用（Windows 仅统计 `updates/` 及 `EBWebView/Default/{Cache/Cache_Data,Code Cache,GPUCache}`，HarmonyOS 仅统计非 `web*` 条目及 ArkWeb 纯缓存子目录 `web/{Cache,Code Cache,GPUCache}`，均不计入也不触碰同目录下的 `Local Storage`、`Session Storage`、`IndexedDB`、`Cookies` 等）。`cache_clear` 先清空 `media::clear_caches()` 与 `CacheStorage`（及 Android `WebView.clearCache(true)` 原生桥），再按平台选择性清理磁盘与系统 HTTP/媒体缓存（Linux 为 WebKitGTK `MEMORY_CACHE | DISK_CACHE | OFFLINE_APPLICATION_CACHE`，macOS/iOS 为 `NSURLCache` 与 `Library/Caches`，Windows 仅清 WebView2 `Cache_Data`/`Code Cache`/`GPUCache`，Android 跳过实时 `WebView/` 目录交由原生 `clearCache(true)` 处理，HarmonyOS 跳过 `web*` 根项并仅清 `web/{Cache,Code Cache,GPUCache}` 且上报 `platform: "harmony"`），返回真实 `freedBytes` 与 `remainingBytes`。视频源剪贴板粘贴经 [`src/shared/lib/clipboard.ts`](../../src/shared/lib/clipboard.ts) 的 `pasteText()` 优先调用 `clipboard-manager:allow-read-text`。每次启动及返回前台（60 秒冷却）时由 [`src/shared/model/sourceAutoUpdate.ts`](../../src/shared/model/sourceAutoUpdate.ts) 静默检查并应用带 `updateUrls` 视频源的新版本。标准版与 TV 端默认开启自动选线与优先高清（`preferHevc: true` / `quality: "hevc"`）。

### 同源作品关联

[useSeasons](../../src/shared/model/useSeasons.ts) 将用户确认或解除的双向作品对保存在 `STORAGE_KEYS.seasonLinks`，标准版按源和账号隔离，TV 按源隔离；本机最多 200 对，不保存封面或播放 URL，不参与同步。自动搜索只缓存于内存，按会话与来源隔离，最多 32 页、有效期 3 分钟。

## 状态转换

- 旧键 → 新键：读取旧值 → 写新键 → 回读一致 → 删除旧键；写/回读失败 → 保留旧键，继续返回旧值。
- 偏好：读取 → normalize → 内存快照 + revision；编辑 → 写 localStorage → 成功则更新快照；
  失败则仍更新快照并设置 `storageError`；storage 事件只接受本键或 `key=null`。
- 视频源整理：置顶仅影响列表顺序，同层保留原顺序及「使用中」标记，不改变启用源或线路。
  搜索同时匹配备注和组名；可以按「已置顶」「未分组」或自定义组筛选（无自定义组且未筛选时自动隐藏冗余筛选条，保留工具栏「管理分组」入口）。
  快捷切源面板的分组胶囊默认跟随当前启用源所属分组：每次打开时按启用源重算一次，手动切换后本次打开内不再覆盖。筛选和编辑分组共用应用内单选控件（[`SourceSelect.tsx`](../../src/shared/ui/SourceSelect.tsx)），
  手机从底部 `Sheet` 展开，桌面使用锚定视口的 Portal 浮层列表（支持键盘 `aria-activedescendant` 导航）。选项标记当前值，返回或取消不会改值。筛选即时生效，编辑分组只更新草稿，
  点「保存」才写入。宽屏桌面设置页在「视频源」面板内直接内嵌 `SourceManager`，单条源移除前弹出 `ConfirmDialog` 二次确认（移除当前正在使用的源时明确警示），移动端卡片 `···` 操作菜单改由嵌套底部操作 `Sheet` 承载（`>=44px` 行高）。每个源最多属于一个组，
  删除分组只解除归属，不删除源、置顶或备注。置顶、备注和分组在同一源更新、回滚或移除后重新导入时保留，
  不上传账号，经局域网互联同步时按源非破坏合并（标准版之间显式勾选「视频源分组与备注」，标准版与 TV 之间同步「置顶视频源」并保留既有分组与备注）。TV 端「设置 → 视频源与线路」（含批量管理列表）与快捷「切换视频源」弹窗同步复用 `sortSourcesWithPinned()` 将已置顶源排在最前（同层保持原顺序），切换置顶后自动保持遥控器焦点跟随当前源的置顶按钮。更新读取当前值并在写入成功后更新界面；读写失败保留原数据并提示。
- 视频源检测：[`useSourceChecks.ts`](../../src/features/settings/useSourceChecks.ts) 在标准版面板打开后读取最近结果，
  单次或批次结束时保存完成项。源的版本或安装时间改变后不展示旧结果。只保存结果、计数与归一化失败原因/`reasonCode`（兼容仅有 `reason` 的旧快照），不保存检测地址、
  上游原始错误或样本标题，不同步到其他设备；读写失败时保留本次内存结果并提示。
- 账号：切源时 `setGuestSource()` 先刷盘旧源待落盘进度并递增 `generation`、重置会话视图，随后 `app_boot`/restoreSession 仅按当前源恢复会话槽 → `setUser()`（仅同 `sourceId` 允许跨可信线路迁移本地桶）→ `generation++` → 读取该 `[origin,id]` 的本地桶 →
  后台同步；当前激活源 `capabilities.account` 为 `false` 时屏蔽会话恢复并退回当前源游客桶（不删除磁盘
  `session.json` 与本机凭据）。同步失败保留旧数据且在本地快照未变更时不重复写 `localStorage`，`sync.error`
  展示错误；`focus`/`visibilitychange` 自动重试经 300ms 尾随防抖（切隐藏立即取消）与 5 秒最小冷却；
  仅当 `api.me` 返回 `SRC_UNSUPPORTED` 时在当前代次内熔断整套自动同步（直到手动点击「重试」、同 ID 视频源原地升级版本或切换账号/视频源后解除），`accountHistoryRecord`/`accountHistory` 单独返回 `SRC_UNSUPPORTED` 仅按能力分别静默降级历史进度上报或历史拉取，不再阻塞 `api.me` 资料、点赞与收藏同步；同 ID 视频源原地更新（`version`/`installedAt` 变化）时由 `store.tsx` 调用 `resetUnsupported()` 清除既有熔断标记并在登录态下自动触发补同步与脏历史重传。
  同步收到账号 401 且本机有同账号凭据时，由 `api_login` 刷新客户端并通过
  `session::verify_relogin_origins()` 核对当前会话的 origin、用户 ID 和代次（跨镜像且未缓存信任时
  按需刷新发布页）；自动重登只走原线路，或两端均可信且共享账号体系的线路。返回用户 ID 匹配且
  起始会话仍有效，才提交新 token 并重试资料和历史。瞬时网络失败保留凭据且不锁死后续静默重试；
  若仍为 401 且并非凭据被拒，开启自动选线时尝试静默切线恢复。仅真正不可恢复（密码/身份被拒或无
  本机凭据）时保留原会话与本地缓存，去重提示并提供「重新登录」与「重试同步」入口；手动「重试同步」
  先刷新客户端再重置拒绝标记。`online` 恢复时先等待进行中的自动选线或刷新客户端后再静默同步。
- 批量取消收藏：开始时捕获 `accountGeneration` 和 `actionRevision`；每项请求前后比较快照。账号代次改变，
  或收到线路/代理变化事件、组件卸载导致修订号递增时，停止队列中尚未发送的项目，不写旧批次反馈。
  `removeHistory()` 自身仍按账号代次与请求身份保护远端删除；外层确认流程只在调用前后校验组件反馈，
  不把线路事件描述为可中断其内部远端队列。
- 收藏未知：云端收藏启用（`accountFeatures.favorites !== false`）时，初始/登录/失败同步 → `favoritesKnown=false` → “收藏状态未知”，
  成功返回 `favorite_video_ids`（即使为空）→ true → 才允许显示“还没有收藏”；`accountFeatures.favorites === false` 时视为仅本机收藏，不触发未知态。
- 收藏详情快照：冷启动时 [`src/shared/model/store.tsx`](../../src/shared/model/store.tsx) 的 `loadSourceState()` 在提交 `setSourceState()` 前同步调用 `setGuestSource()`（初始 `null` → 首个源认领旧游客数据时保留 `generation = 0`，避免误丢同轮在途 `app_boot` 登录态并保证首屏仅 1 轮拉取）。「我的」在 `sourceReady` 后按 `{ sourceId, userId }` 读取当前作用域快照，用 `useMemo` 稳定 `viewVideoCache`/`viewPostCache` 引用，同帧渲染卡片、筛选计数与「继续观看」（不依赖任何 `api_video` 响应）；后台按 6 条一批重验全部收藏（失败时仅当 `viewVideoCache`/`viewPostCache` 也无记录才记入失败列表），同时对未包含在当前待拉取列表内的「继续观看」条目单独重验一次（与列表共用 in-flight 去重、不污染 `failedIds`），下拉刷新亦同步重验并在封面载入失败且缓存已过期时触发单次重验（最终仍不可用则退回无叠字的播放占位）；`useFeedDetails` 拉取视频详情成功后按 `(accountScope, lineEpoch)` 派发 `DETAIL_LOADED_EVENT`，使已挂载的「我的」页无需额外请求即可回写最新标题与时效封面。下拉刷新对比集数读取 `viewVideoCacheRef`，`seedFavoriteEpisodes` 只使用已重验的 `videoCache`（避免未重验旧快照锁死 `favEpCounts` 基线）。快照按 `(sourceId, accountKey)` 隔离，游客裁剪不影响已登录账号分桶；显式退出登录调用 `clearUserFavoriteSnapshots(userId, sourceId)` 按 `(sourceId, userId)` 仅清理当前源该账号分桶（缺省 `sourceId` 时保留通配兼容），避免跨源同 `userId` 误删；「清理缓存」调用 `clearFavoriteSnapshots()` 清空全部快照、取消待落盘定时器并广播 `hg:favorite-snapshots-cleared`。`Profile` 的 key 仍保持 `${activeSource?.id ?? "no-source"}:${accountScope}:${lineEpoch}`（保留完整 `:${generation}`，不变量 #2）。
- 清历史：确认 → 增加 `clearVersion`、取消定时上传 → 远端分批删除当前账号历史 →
  本地写空数组；账号切换或清除代次变化时丢弃旧结果。
- 选择性删除历史：`removeHistory(ids)` 取消定时上传并等待当前同步/上传结束 → 读取远端历史，把选中
  `video_id` 映射为删除接口所需的行 `id` 并分批删除 → 过滤本地选中记录及其 dirty/local 标记；
  未选中的 dirty history 恢复定时上传，失败保留本地快照，账号切换丢弃旧结果。
- 清缓存：媒体内存缓存 → `clearFavoriteSnapshots()` 清空收藏详情快照 → `clearance::clear_transient_routing_all()` 与 `browser_fetch::clear_all()` 仅清理内存浏览器路由租约、冷却态与隔离取页会话 → 平台缓存报告；不改账号、收藏列表、历史、会话、每源持久化 `sources/<id>/cookies.json`、线路、代理、主题、`hghubx_android_ui_style_v1`、`hghubx_dynamic_color_v1`、`hghubx_dynamic_color_style_v1`、`hghubx_dynamic_color_spec_v1`、`hghubx_locale`、`hghubx_locale_bar_dismissed_v1`、`hghubx_update_dismissed_v1`、`hghubx_lan_bg_sync_v1`、`hghubx_bg_play_v1`、`hghubx_auto_pip_v1`、`hghubx_mini_pip_v1`、`lan_peers.json` 或 `<app_data_dir>/i18n/v2/` 已安装语言包与目录缓存。
- 跨端局域网分源合并（[`src/shared/lan/merge.ts`](../../src/shared/lan/merge.ts)）：
  - **按 `sourceId` 严格隔离**：导出与合并均以 `libraries: Record<sourceId, LanSourceLibraryBucket>` 分桶进行，非当前激活源直接写回各自隔离的游客桶，不跨源串写数字 ID；当前激活源处于已登录态时强制核验 `accountScope` 与 `generation`，并将新增收藏/历史写入对应账号桶。
  - **`favoritesKnown` 守卫（不变量 1）**：已登录且 `!accountSync.favoritesKnown` 时，导出只发 `{ favoritesKnown: false, favs: [], postFavs: [] }`（仅同步观看历史）；合并端收到 `favoritesKnown: false` 的对端分桶时，绝不改动本地收藏或覆盖已知态。
  - **观看历史 `t = 0` 续播保护**：`mergeHistoryEntry` 在两条同视频记录时间差 `<= 5 分钟` 且一方已播至正秒数、另一方 `t === 0` 时保留非零续播进度；其余情况按时间戳 `at`（再按 `ep`/`t`/`dur` 决胜）合并，单源上限 5000 条。
  - **标签只合并、不覆盖布尔开关**：`mergeContentTagLists` 与 `mergeContentPreferences` 默认只对 `blockedTags`（上限 200）与 `pinnedTags`（每源上限 24）做归一化去重并集；局域网载荷的 `pinnedTags` 仍为名称字符串数组以兼容旧对端，收到时落为无作用域项，本机已作用域的置顶保留其 `sourceId`，不覆盖本机的 `paused` 与 `hideUntagged` 开关。
- 官方可下载语言包：首启/协议页零网络请求，默认内置 `zh-CN`、`zh-TW` 与 `en` 离线秒切（仅当 `hghubx_locale` 存有缺失的非内置社区语言且已同意协议时，先无阻塞渲染 `zh-CN` 并静默尝试单次后台下载恢复，失败保留 `missingSavedLocale` 供方案 A 胶囊一键补全）；仅在打开方案 A 底部胶囊或展开设置页独立「语言」分组时懒加载 `i18n_fetch_registry`（300 秒本地缓存、自动过滤内置语言；无缓存失败置 `registryStatus="error"`，有缓存失败返回 `stale: true`）；下载经 `i18n_download_pack`（派发 `i18n:download-progress`：`connecting → downloading → verifying → saving → ready/error`，遇 404 自动强刷一次目录重试）校验 `fileSha256` 与 `hghubx-i18n-pack/v2` Schema 并原子写入 `<app_data_dir>/i18n/v2/packs/<locale>.json` 及 `installed.json`，随后按单调 `switchGeneration` 校验通过才调用 `i18n_read_pack` 生效并持久化 `hghubx_locale`；前端与 `removeLocalePack` 拒绝卸载 `zh-CN`/`zh-TW`/`en` 内置语言，移除已下载社区语言包前先经 `ConfirmDialog` 二次确认，卸载当前已下载社区语言时自动切回 `zh-CN`。
- TV 启动 PIN：设置模态按 `verify → enter → confirm` 推进（`setup` 直接从 `enter` 开始）；
  凑满 4 位时 `appendDigit` 同步清空输入缓冲并回调 `onComplete`，confirm 与 draft 不一致时清
  draft 回 `enter`；`verify` 连续失败 5 次进入 15 秒冷却。成功后写盐值 SHA-256 摘要到
  `hghubx_tv_pin_v1`（同步 sha256，兼容无 `crypto.subtle` 的旧 WebView），会话解锁态只存内存。
  启动解锁页保留标题、PIN 输入提示与必要的错误反馈，不加装饰性副标题或页脚说明。

## 约束与失败行为

- 未知不是空：`favoritesKnown=false` 只表示未知；缺字段、读取失败和同步中的空数组都不能当作
  已确认空收藏。历史读取失败也不应把成功的收藏快照作废。
- 迁移先写新键，再清旧键。写入失败/配额不足/隐私模式禁止存储时保留旧数据；不能用“清空后重试”
  掩盖失败。
- 不覆盖用户显式设置：默认值只在读取不到时使用；一次性迁移必须有独立标记，不能每次启动都
  把用户的 `false` 改回 `true`。
- `accountScope`、`lineEpoch`、`generation` 必须一起进入异步结果校验；旧账号或旧线路的返回
  不能写进当前桶，否则会把 A 的收藏/历史显示在 B 上。
- 批量收藏操作还要捕获最初的 `accountGeneration` 与 `actionRevision`，并在每项请求前后校验；
  `lineEpoch` 的 React 更新和重挂载不是同步取消信号，线路/代理事件应立即让修订号失效。
- 会话 token 严格绑定 `source_id`、`origin` 和该源独立 `revision`。`token()`/`user()`/`snapshot()` 按 `source_id + origin` 精确匹配；
  唯一跨 origin 通道是同源内的 `rebase_if_trusted()`——仅当旧新两端都是当前源的固定线路或本进程发布页确认的
  可信镜像时改写该源槽位的 `origin`（递增该源 `revision` 并落盘），否则切线路仅对该源调用 `clear_source()`，绝不影响其他源会话。
  旧版 v1 `session.json` 无 `origin` 或命中多个已安装源固定域名时必须 fail closed，不得猜归属，也不参与 rebase；隐藏 `legacy` 孤儿在经 `claim_legacy_for_source()` 单次认领前不得暴露给业务请求。
- 清缓存不能调用 `clear_all_browsing_data`；它会连 cookies/localStorage 一起删，导致登录和
  偏好丢失。各平台仅清理已知纯缓存类或子目录（Windows 尤其不可清空整个 `%LOCALAPPDATA%` 根目录）。
- 本地写入失败要可见（偏好提示、账号 `sync.error`），不能静默显示“已保存”。
- 日志和错误提示不输出 token、账号 ID、收藏内容或完整存储值。
- 播放诊断的磁盘换卷仍用用户选定的日志档位；即使选「无上限」，前端待发送队列、后端待落盘的 512 条原生记录、每条数据的 8 KiB 和导出读取保护仍生效。队列溢出或原生记录超限会记计数，不默认为日志完整。Debug 文本落盘和旧行导出时再清除凭据与完整 URL。
- `CREDENTIAL_KEY` 按 `sourceId` 分槽保存在本机 WebView，只供同源同账号静默重登使用（`bySource` 与 `legacy` 均空时经 `removeItem` 删除该键）。密码仅经 `api_login` 发送到校验过的登录接口，
  不进入 IPC 返回值、日志或同步错误文案。账号或视频源不同不读取他源凭据（旧版 `legacy`/v1 条目同时校验 `userId` 与 `expectedOrigin`）；自定义线路不接收其他线路保存的凭据。
- TV PIN 输入缓冲只由 `appendDigit`/`removeLast`/`clearAll` 的同步路径清空；不得用 passive
  effect 重置——步切换时 effect 晚 flush 会吞掉切换后已按的键。
- 语言包坚持官方单一信任源：不提供任何第三方本地文件或外部 URL 导入接口；`i18n_read_pack` 必须对照 `installed.json` 记录的 `fileSha256` 及 `hghubx-i18n-pack/v2` 语义键 Schema 校验磁盘内容，拒绝未登记、旧版格式或被篡改的文件；`i18n_fetch_registry` 在无本地缓存且联网失败时必须报错并展示重试入口，不得伪造空列表；`<app_data_dir>/i18n/v2/`、`hghubx_locale` 与 `hghubx_locale_bar_dismissed_v1` 免疫 `cache_clear`。

## 验证命令

```sh
node scripts/test-storage-migration.mjs
node scripts/test-lan-sync-merge.mjs
node scripts/check-i18n.mjs
node scripts/check-i18n-packs.mjs --no-summary
node scripts/test-i18n.mjs
pnpm test:smoke
cargo test --manifest-path src-tauri/Cargo.toml --lib
pnpm test:playback --scenarios tv
```

`test-storage-migration` 覆盖旧键、写/删失败、损坏 JSON 和一次性 swipe 迁移；
`pnpm test:smoke` 包含 `account-sync` 套件，调用 `test-account-sync-empty-state.mjs`，覆盖同步中、失败、
缺收藏字段、历史失败等“未知”状态，账号 401 静默重登成功与失败、返回收藏页后已缓存条目出现新集、
切换账号时停止批量取消收藏队列、多视频源同 `userId` 独立会话/凭据/账号桶隔离与切回 401 静默重登，以及插件声明式账号表单（邮箱验证码发码脱敏与倒计时、图形验证码自动刷新与禁静默重登、`register.enabled=false` 与 `turnstile` 预留阻断、`features.favorites=false` 门控）的回归；如需单独执行该脚本，可运行
`node scripts/test-account-sync-empty-state.mjs`。
`src-tauri/src/session.rs` 的单元测试覆盖重登用户不匹配保护（`silent_login_preserves_existing_session_on_user_mismatch`）、多源会话槽隔离（含同 `origin` 隔离、`rebase_or_clear`/`clear_source`/`remove_source` 互不干扰及 v2 持久化回读）以及旧版 v1 `session.json` 迁移（唯一固定域名、`line.json` 关联、多源歧义 fail closed 与 `legacy` 孤儿单次认领）。
这些是本地 fixture，不证明真实账号后端返回结构；真实接口变化需另加 fixture。
`test:playback --scenarios tv` 的 `pin-lock-gate-and-settings` 覆盖启动门解锁与设置模态两段输入、
不一致回退与冷却文案。

## 直放偏好与媒体库会话

`hghubx_direct_player_v1` 保存 `auto`、`native` 或 `web`，缺失或非法时使用自动模式。媒体库临时连接不持久化，连接成功后清空输入；切换服务、断开、离开媒体库时清理会话，迟到结果按请求代次丢弃。不要把服务凭据或临时条目标识纳入同步、偏好或播放历史。

### 本机媒体库

Rust 的 library/saved 独立管理最多 64 个服务器，单库最多 100 条观看记录；活动连接最多 8 个。前端仅将最近使用的随机服务器标识写入 hghubx_last_library_v1，保存列表只回传标识、显示名和类型。连接成功并读取根目录后才能保存或替换。Emby 和 Jellyfin 使用令牌，不保存登录密码；Plex 保存令牌；WebDAV 默认临时连接，主动选择保存时才在本机加密保存其密码。

文件使用 AES-256-GCM 与独立本机随机密钥、临时文件和原子替换，Unix 目录和文件权限分别为 0700、0600。这不是系统钥匙串，能读取密钥和密文的本机进程仍可解密。密钥缺失或认证失败时禁止覆盖。断开连接不删除记录，删除服务器撤销活动连接并移除本地历史。普通源清缓存不得清理媒体库密钥和记录。

### 当前服务器

前端 hghubx_library_source_v1 只存已选择的服务器不透明标识，与普通源及最近连接记录分离。恢复必须精确匹配；连接失败不能改连列表首项。切回普通源或删除当前连接后撤销选择。凭据、海报和播放地址不写入此键。

### 媒体库图片与续播标识

海报按连接条目及宽竖图分区，仅在内存缓存；刷新和断开清除缓存，迟到结果不写入新代次。已保存的 Plex 观看记录可带 ratingKey，旧记录缺少该键时不以文件编号代替。
