# Feed 与详情

## 责任与边界

Feed 负责列表播放页的条目位置、详情/帖子读取、标签门、详情/评论/选集面板、
相关推荐和动作上下文；详情子组件只消费已经归一化的 `Detail`/`Post` 数据。
播放器的媒体生命周期、seek 和 HLS 恢复归 [playback.md](playback.md)；
线路、代理、账号凭据分别归各自的子系统页。

## 事实来源

- [`src/features/feed/Feed.tsx`](../../src/features/feed/Feed.tsx)：
  `useFeedDetails` 与 `useFeedMediaLoader` 的调用、`tagKey`/`permissionKey`、`effectiveVideoIds`、
  `details`/`posts`、`relatedByVideo`、`actionContext`；媒体/元数据加载与线路重载/预取协调位于
  [`useFeedMediaLoader.ts`](../../src/features/feed/useFeedMediaLoader.ts)（含 `requestPlay`、`buildFeedMeta`），
  视口/手势/动作与界面覆盖层分别位于同目录的
  [`useFeedViewport.ts`](../../src/features/feed/useFeedViewport.ts)、
  [`useFeedTouchGestures.ts`](../../src/features/feed/useFeedTouchGestures.ts)、
  [`scrubPreviewStore.tsx`](../../src/features/feed/scrubPreviewStore.tsx)、
  [`feedCache.ts`](../../src/features/feed/feedCache.ts)、
  [`useFeedActions.ts`](../../src/features/feed/useFeedActions.ts)、
  [`useFeedKeyboard.ts`](../../src/features/feed/useFeedKeyboard.ts)、
  [`KeyboardShortcutsModal.tsx`](../../src/features/feed/KeyboardShortcutsModal.tsx)、
  [`FeedItemChrome.tsx`](../../src/features/feed/FeedItemChrome.tsx)、
  [`FeedPlayerShellChrome.tsx`](../../src/features/feed/FeedPlayerShellChrome.tsx)、
  [`PlaybackSettingsPanel.tsx`](../../src/features/feed/PlaybackSettingsPanel.tsx)，以及横屏手势与快捷浮层
  [`useLandscapeGestures.ts`](../../src/features/playback/useLandscapeGestures.ts) 与
  [`LandscapeGestureHud.tsx`](../../src/features/playback/LandscapeGestureHud.tsx)。
- [`src/features/feed/useFeedDetails.ts`](../../src/features/feed/useFeedDetails.ts)：
  `detailRequests`、`requestDetail`、`effectiveVideoIds`、`detailsRef`。
- [`src/features/feed/Panels.tsx`](../../src/features/feed/Panels.tsx) 的
  `CommentsPanel`、`EpisodesPanel`、`ArticlePanel`；
  [`src/features/feed/VideoDetailsPanel.tsx`](../../src/features/feed/VideoDetailsPanel.tsx)。
- [`src/features/posts/Posts.tsx`](../../src/features/posts/Posts.tsx) 的 `PostDetail`：
  图文详情的正文/播放数据 effect 与线路事件下的后台刷新。
- [`src/features/category/Category.tsx`](../../src/features/category/Category.tsx)：
  `Category`、`ChannelPage` 与频道能力/声明驱动逻辑。
- [`src/features/authors/authorDirectory.ts`](../../src/features/authors/authorDirectory.ts)：
  作者目录加载（`api.popularAuthors`）与关注列表缓存。
  [`SearchAuthors`](../../src/features/authors/SearchAuthors.tsx) 的热门作者只负责打开主页；
  关注/取消关注的长按入口只保留在 [`AuthorsPage`](../../src/features/authors/AuthorsPage.tsx) 的作者列表与已关注列表。
- [`src/shared/model/store.tsx`](../../src/shared/model/store.tsx) 的 `lineEpoch` 和 `accountScope` 传递；
  [`src/shared/model/store.tsx`](../../src/shared/model/store.tsx) 暴露的 `accountGeneration` 与
  [`src/shared/model/accountData.ts`](../../src/shared/model/accountData.ts) 的 `generation`；
  [`src/shared/model/contentPreferences.ts`](../../src/shared/model/contentPreferences.ts) 的 `blockReason`。
- 切换或更新视频源时，所有入口统一经 [`sourceEvents.ts`](../../src/shared/lib/sourceEvents.ts) 派发 `hg:source-changed`（不再前置派发 `hg:line-changed`）；`lineEpoch` 与 `sourceState` 同批推进（携带快照时免重查 `api.sourceState()`），同源更新/覆盖/回滚（含同版本覆盖导致 `installedAt` 推进）同步在 `setSourceState` 前清理对应源缓存的 `hghubx_home_pages_v1`、回收非设置栈页并重跑 `app_boot`（`activeSourceSig` 含 `installedAt`）；`MainTabs` 以活动源修订键 `` `${id}@${version}@${installedAt}` `` 作为首页、搜索、分类与「我的」（`Home`/`Search`/`Category`/`Profile`）的 `key`，并在 `sourceScope` 变化时重置 `visited` 仅保留当前可见页（设置页覆盖时清空后台页签），既确保同 ID 更新/覆盖/回滚彻底重挂首页并丢弃旧列表与旧播放地址缓存，也不在切源后同时后台重挂未访问页签；[`useFeedMediaLoader.ts`](../../src/features/feed/useFeedMediaLoader.ts) 另监听 `activeSourceRev` 作为防御性兜底，在已挂载 Feed 遇到活动源修订变化时清空 `playUrls`/`hevcUrls`/`playingKey`/`err` 并推进 `originEpoch`/`proxyRetry`。
- 后端读取：[`src-tauri/src/api/feed.rs`](../../src-tauri/src/api/feed.rs)、
  [`src-tauri/src/api/video.rs`](../../src-tauri/src/api/video.rs)、
  [`src-tauri/src/api/interact.rs`](../../src-tauri/src/api/interact.rs)、
  [`src-tauri/src/authors.rs`](../../src-tauri/src/authors.rs)（全部委托 [`src-tauri/src/source/mod.rs`](../../src-tauri/src/source/mod.rs) 当前激活的视频源插件）。

## 主运行时路径

1. Feed 使用 `api_feed`/分类/搜索/list page 传入的 `videoIds`，不自行重新请求列表；
   首页 [`src/features/feed/Home.tsx`](../../src/features/feed/Home.tsx) 与
   [`src/features/feed/homeRandom.ts`](../../src/features/feed/homeRandom.ts) 按源缓存已知总页数
   （`STORAGE_KEYS.homePages` / `hghubx_home_pages_v1`，在对应源更新、覆盖、回滚或移除时经
   `clearHomePagesForSource` 清理，内存近期去重键 `recentKey` 亦携带源修订），在默认首页（页池上限 20 页）与置顶标签
   （当前源作用域内的 `pinnedTags` 非空时每标签页池上限 15 页、并发上限 4 调用 `api.tagVideos`；其他源与旧版无作用域置顶不接管本源首页）均构建分层去重随机页码队列
   （前 8 页高鲜活区优先洗牌抽样，其后再顺延至池内其余页，减少落入已下架深页），
   优先展示近期未看过的新条目并避开连续重复首抽页；首次未知总页数时仍只发第 1 页请求，随机页为空时
   自动回退第 1 页；非置顶首页遇待验证时保留实际失败页与队列游标，验证成功后仅恢复原尝试（若回退期间失败则从第 1 页继续）。仅当恢复的原请求再次明确要求验证，首页空态才提示仍未恢复；超时和普通拒绝访问保留各自的错误。
   再次点击已激活的「首页」导航项仍派发 `hg:home-refresh` 换一批推荐（失败保留当前列表与页码队列）；
   请求作用域包含 `accountScope`、`lineEpoch` 与 `pinnedKey`，旧作用域在途结果一律丢弃。
   当前条目由 `position` 与 `effectiveVideoIds` 锚定；列表变化时优先保持正在播放的 id，
   找不到才取相邻可见项。
2. 详情读取走 `useFeedDetails.requestDetail(id, options?)`。模块级近期详情缓存（`RECENT_DETAIL_TTL_MS = 60_000`、上限 `MAX_RECENT_DETAILS = 32`）与跨实例在途去重表 `sharedDetailRequests` 按
   `` `${gen}:${activeSourceRev}:${accountScope}:${accountGeneration}:${lineEpoch}:${id}` `` 隔离（`hg:line-changed`/`hg:proxy-changed` 递增 `gen` 并整体清空，传 `{ force: true }` 可显式绕过）；
   60 秒内从列表重进同一视频可直接复用近期详情而不重发 `api_video`，同时仍放入组件内 `details: Record<number, Detail>`，失败不写入成功缓存。
3. 帖子读取走 `api.post(id)`，结果进入 `posts: Record<number, Post>`。Feed 的
   标签门、正文入口和播放界面从同一个 `Post` 归一化视图读取。
4. 标签门只在 `filtering` 时成为媒体闸门：
   `filtering = !preferences.paused && (blockedTags.length > 0 || hideUntagged)`。
   普通模式只读当前项。启用过滤时，普通请求和帖子读取当前项及前后各一项；浏览器模式的视频先只读当前项，
   避免相邻详情占用取页队列阻塞首播。当前视频确认起播后仍由既有预取检查下一条的标签，切到其他条目时正常检查该条目。
5. 标签门的键是 `` `${accountScope}:${lineEpoch}:${kind}:${id}` ``。
   `checked` 只在成功响应后置 true；`tagErrors` 保留可重试错误。
   失败不会把标签当成空数组；启用过滤时，读取失败继续阻止媒体请求。
6. `allowed = !filtering || (tagsReady && !blocked)`：普通模式直接允许；启用过滤时，
   必须成功读取标签且 `blockReason` 为空才允许。`allowed` 之前不请求播放地址；
   在首页被屏蔽时通过 `onBlocked` 跳过，在上下文播放页则关闭面板。
7. `requestPlay(id, episode, interactive?)` 的在途 key 是
   `` `${accountScope}:${lineEpoch}:${id}:${episode}` `` 加交互意图，最多缓存 12 个 Promise，解析后的播放数据仍可共用。
   仅主动从列表打开的首个视频、手动选集、点击重试可请求一次人工验证；首页自动播放、自动续集、预取和恢复后的原请求均不自动弹验证。
   首页、分类、热搜和榜单遇待验证可保留已显示内容并就地显示入口；完成验证后仅恢复仍匹配的页面、栏目或播放项。
   `playUrls`/`hevcUrls` 使用 3 分钟本地复用期限（`PLAY_URL_CACHE_TTL_MS = 180_000`），不代表上游签名实际有效期。切回首页、回前台或切入已过期预取项时先暂存进度、倍速和暂停意图再重拉 `api.play()`，不打断健康在播流。
   当前前台播放页出错时，若地址已过期，或尚未成功起播且原生媒体报错误码 2 或 4，最多静默重新解析同一集一次。两种情况共用当前源、账号、线路、权限和集数作用域内的预算；自动刷新不触发人工验证，不改代理，也不增加 HLS 内部连续故障期的 4 次恢复上限。重新解析仍失败时保留现有降清晰度和错误处理。成功起播或手动重试可重置恢复预算。
   用户点「重试」时先暂存进度、标脏 HLS 池、清空当前集缓存再调 `api.play()`，同步刷新签名直链及 Rust 请求头、解密与内联清单绑定。
   当前集起播后不再对超过 2 分钟的视频在 `t = 0` 过早预取导致其在片尾前超越 `180_000ms` 有效期而作废，改由 [`useNextEpisodePrefetch.ts`](../../src/features/feed/useNextEpisodePrefetch.ts) 的 `shouldPrefetchNextUrl` 按 `episodes[curEpIndex + 1]` 顺序协调预取（并兼容补充 `qualities[0]?.url` 回退）：有效结尾时长 `effectiveEpisodeEnd <= 120s` 的短剧在起播后立即预取，其余剧集在进入 `effectiveEpisodeEnd` 前 `min(45s, effectiveEnd * 0.5)` 窗口后拉取下一集地址（复用缓存新鲜度阈值 `120_000ms`，超阈值且未在途/未处于 30s 失败冷却期则提前刷新以在进入片尾与 `PREHEAT_LEAD_SECONDS = 20s` 窗口前始终保持有效，TV 版 [`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx) 同步将 `TV_PREFETCH_TTL_MS` 统一为 `180_000ms` 并采用同样片尾前 `45s` / 短剧 `<= 120s` 3.5 秒触发机制）；下一部视频在开启标签过滤或存在观看历史时严格先做详情/标签校验，仅在 `!filtering && !hasHistory(nextId)` 时并行拉取详情与首集地址。Feed 实例的局部缓存均设有界淘汰（[`feedCache.ts`](../../src/features/feed/feedCache.ts)：`details`/`playUrls`/`hevcUrls` 上限 64 并优先保留当前与邻近条目，`relatedByVideo`/`posts` 上限 16，`checked`/`tagErrors` 通过同步 ref 读取避免每条标签返回都重跑 effect；[`useFeedDetails.ts`](../../src/features/feed/useFeedDetails.ts) 另按 `${accountScope}:${lineEpoch}:${kind}:${id}` 保留轻量 `tagsByKey` 使重量级 `Detail`/`Post` 淘汰后 `effectiveVideoIds` 不偏移、屏蔽门不松动，且滚回已淘汰条目时自动重拉完整详情/帖子）；当 `effectiveVideoIds.length > 60` 且非全屏时以约 21 条滑窗加百分比高度占位渲染，各条目 `<section>` 标记 `data-feed-index`，[`useFeedViewport.ts`](../../src/features/feed/useFeedViewport.ts) 统一以 `measureFeedStepHeight()`（精确小数布局高度，异常或旋转/缩放态回退 `clientHeight`）与 `measureFeedItemTop()` / `resolveFeedScrollIndex()` 按已渲染 `<section>` 实测偏移对齐 `scrollTop`，消除小数 DPR/DPI 视口下 `clientHeight` 整数取整在深位索引处线性累积的画面下沉或上漂。`useFeedViewport` 的全屏/旋转重锚 effect 不再把普通切剧 `index` 放进依赖，避免常规切剧触发 400ms 滚动抑制。
8. 评论面板使用 `api.comments` 或 `api.postComments`（仅视频开放评论发送，帖子评论只读，
   不向视频评论接口串写），选集使用当前 `detail.episodes`（超过 50 集时在 `EpisodesPanel` 顶部按 50 集一段渲染区间胶囊并自动定位当前在播集所在段，倒序切换同步翻转段序与段内顺序；选集按钮优先显示 `episodes[].title`，仅当标题为空或只重复当前数字集号（如 `第 2 集`、`EP02`、`2`）时回退 `ep_num`，长标题截断并保留完整 title 提示），
   详情面板显示作者/标签/相关推荐（桌面端标题、简介、评论与图文标题启用 `.select-text` 支持鼠标选中与原生右键菜单，相关推荐与关注列表复用共享 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx)）。桌面端停靠 `desktop-dock-panel`（流体宽度 `--desktop-dock-w: clamp(360px, 24vw, 480px)`，顶部按能力提供 `详情`/`选集`/`评论` 分段栏一键切换，选集网格 `.desktop-episode-grid` 随容器在 4/5/6 列自适应）；移动端在展开横置折叠屏、三折屏与横屏平板（`data-split-mode="side-third"`）及书本半折（`side-half`）下跨 iOS/Android/HarmonyOS 统一停靠右侧 `.duo-dock-panel`（`clamp(280px, 36%, 390px)` 或右半屏避折痕），在单栏视口与全屏态下使用自适应 `<Sheet variant="companion">`（窄竖屏底部弹层，方屏/中大屏/横屏切换右侧抽屉，完整矩阵见 [viewport-layout.md](viewport-layout.md)）；`FeedItemChrome` 的 `@author`（支持作者主页时）与集数标签在桌面与移动端均可直接点击跳转作者主页或打开选集面板；面板本身不在 Feed 之外维护第二套详情缓存。
   Feed 键盘快捷键（[`useFeedKeyboard.ts`](../../src/features/feed/useFeedKeyboard.ts)）在打开非输入面板且焦点不在输入控件内时仍保持播控（`Space`/`K`、`←`/`→`、`[`/`]`、`Shift+↑`/`↓`、`M`、`F`、`R`）与面板开关（`C`/`E`/`D`/`Esc`）可用；桌面端同时在 [`App.tsx`](../../src/app/App.tsx) 注册全局导航快捷键（`1–4` 对齐 `DesktopRail` 顺序：首页/分类/我的/排行榜或设置、`/` 搜索）及全局 `?`/`hg:open-shortcuts` 监听，在任意页面均可打开按当前能力裁剪的快捷键清单弹窗（[`KeyboardShortcutsModal.tsx`](../../src/features/feed/KeyboardShortcutsModal.tsx)），在上下文页与栈页（[`InplaceSearch.tsx`](../../src/features/search/InplaceSearch.tsx)）捕获 `/` 就地打开页内搜索而不销毁页面栈。
9. 相关推荐只在 `panel === "detail"` 或坐姿半折台切至「详情」tab（`seatedDetail`）时调用 `api.related`，缓存键是
   `` `${lineEpoch}:${curId}` ``。它不是首播前的预取，避免和视频地址争网络。
   在 [`FeedItemChrome`](../../src/features/feed/FeedItemChrome.tsx) 中，非视频图文帖底部「图文详情」路由至 `"article"`（有视频时走 `"detail"`）；在跨平台坐姿半折（`data-split-mode="seated"` / `inner-seated`）下 [`DuoSeatedDeck`](../../src/features/feed/DuoSeatedDeck.tsx) 承接 `"article"` tab 并同步消费 `requestedTab`（无视频时隐藏播控与进度条），其中的 `EpisodesPanel`、`CommentsPanel` 与 `ArticlePanel` 统一启用 `bare` 模式隐藏无效关闭钮（停靠侧栏与底部 `Sheet` 保留 `×`）；侧栏停靠时左侧舞台 `.feed-left-stage` 置 `--feed-sar: 0px` 避免舞台控件重复扣除 `--sar`。
10. 动作使用 `actionContext = { accountScope, lineEpoch, id, ep, kind }`。
    请求返回后，`actionIsCurrent()` 再比较这五个字段；旧账号/旧线路/旧集数的结果
    不弹 toast、不更新视觉反馈。动作 pending key 也带 `accountScope`。

### 同源选季

标准版各选集面板共用 [SeasonBar](../../src/features/feed/SeasonBar.tsx)，TV 详情与播放页共用 [TvSeasons](../../src/tv/TvSeasons.tsx)。
打开选季或最后一集结束时才发现续作；选季时用季名前缀或原题名在当前源最多搜索两页，末集结束时仅有季号或系列标识才发起搜索，两端都使用详情显式季列表，只有标准版还会参考已加载的相关推荐。源端字段示例见[选季与分集标题](../source-plugins/series.md)。不同作品名可手动搜，账号、源、版本、线路代次变化后不接收旧搜索结果。

[匹配规则](../../src/shared/model/seasonMatch.ts)：官方组号一致优先，冲突不自动连接；其次是源明确列出的季，再是主标题和作者相同且有明确季标记的作品。裸数字、缺作者、版本不明的候选由用户确认，片花等不自动加入。没有季标记也可手动关联；解除后不再自动添加，可手动重搜恢复。

## 状态转换

- 桌面播放列表在文档隐藏或播放容器高度归零时撤销未提交的滚动切条。恢复可见或容器重新可测时，
  [播放视口](../../src/features/feed/useFeedViewport.ts) 即使高度与最小化前相同也按当前条目重新对齐，短暂过滤布局产生的滚动事件。
  不从归零的滚动距离反推视频，不回写集数、进度或播放意图；后台明确切换的条目优先。

- 条目切换：更新 `position`/`renderIndex` → 清理标签菜单和面板 → 重置播放 key →
  按新 key 读取详情/标签 → 允许后才请求播放地址。活跃条目的手势 overlay 在整个切集
  过渡期常驻：新集地址未解析（`playUrl` 为空）时 overlay 内部渲染封面而不是卸载，
  保证连续上下划继续切集，不会落到可滚动列表上切到别的视频。
- 标签门：未读 → loading → `checked=true`（再按 `blockReason` 判断）或 `tagErrors`（显示重试）；
  启用过滤时依据结果放行媒体；设置或账号/线路变化会使旧键失效并重新判断。
- 过滤结果：`effectiveVideoIds` 先按 `checked`/`tagErrors`/`blockReason` 过滤；
  正在播放项被移除时锚定相邻项，避免列表突然跳回第一屏。
- 详情加载：`requestDetail` 进行中 → 成功写入 `details` 和 `detailsRef` →
  面板可见；失败保留已有对象，不把 `undefined` 写成“无标签”。
- 动作：用户点击 → pending → 成功更新本地收藏/喜欢/关注 → 若上下文仍匹配才反馈；
  失败只提示错误，不凭空翻转状态。

## 约束与失败行为

- [创作者主页](../../src/features/account/User.tsx)与「我的关注」借助 [`src/features/account/userCache.ts`](../../src/features/account/userCache.ts) 维护按 `` `${sourceRev}:${accountScope}:${lineEpoch}` `` 隔离的 60 秒有界 LRU 内存缓存与单飞去重（`api.user` 上限 48、`api.userStats` 上限 32、`api.userVideos` 首页上限 16、`api.following` 首页上限 4，挂载时同步窥视缓存避免重复请求与名称闪烁；「我的关注」最多 24 位作者头像资料改为 `CREATOR_FETCH_CONCURRENCY = 4` 分批并发拉取，避免冷启动突发 24 路并发挤占宿主运行时与上游连接，并复用结果至后续点进的创作者主页）；失败结果不写入缓存，关注状态变更成功后清理对应 `api.userStats` 缓存，`hg:proxy-changed` 清空全部缓存并推进 `cacheEpoch` 拦截旧响应回写，显式点击「重试」或「刷新」绕过缓存重拉（指标排序/状态筛选全量拉取 `size = 100` 不受影响）。创作者主页按当前登录账号 ID 判断是否为本人；
  本人主页隐藏「关注」，并在处理关注操作前拦截本人目标。其他创作者主页仍可关注或取消关注。
  在开启指标排序或状态筛选的全量拉取模式（`needsAllWorks`）下，若已展示部分作品而后续分页拉取失败，列表底部通过 `role="alert"` 明确展示失败原因（`worksError`）与「重试」按钮，避免静默截断。页头副标题（`data-user-loaded-count`）统一展示已加载作品数，首屏加载中显示「加载中」、首屏失败显示「加载失败」，不把失败误显为「已加载 0 部」。
- [`Feed.tsx`](../../src/features/feed/Feed.tsx) 初始化 `epMap` 与 `resumeRef` 时校验 `videoIds[startIndex] !== undefined`，避免空列表或越界索引写入 `undefined` 键；同时向 `VideoSurface` 提供 `onClearError` 回调（仅在 `isCurrentPlayback()` 为真时清空 `err`），避免播放器恢复后残留过期错误提示。
- 全局切源浮层与活跃态门控：[`App.tsx`](../../src/app/App.tsx) 以 `overlayOpen = loginOpen || sourceOverlayOpen` 统一控制底层 `StackPage`/`LayerBox` 的活跃态（覆写 `Feed`/`PostDetail` 的 `active`、`aria-hidden` 与左缘返回手势），并在懒加载 `SourceQuickSwitcher`/`SourceManager` 期间展示带 `role="dialog"` 的 `OverlayLoading` 过渡层；[`SourceQuickSwitcher`](../../src/features/settings/SourceQuickSwitcher.tsx) 区分 `api.sourceState()` 加载失败（展示错误与「重试」，不渲染空态）与真实无源状态，并为源列表 `radiogroup` 提供 `ArrowUp`/`ArrowDown`/`Home`/`End` 键盘漫游焦点；[`playbackDiagnostics.ts`](../../src/shared/diagnostics/playbackDiagnostics.ts) 诊断日志错误提示统一走 `tr()` 多语言。
- [`Home.tsx`](../../src/features/feed/Home.tsx) 在无已显示列表且非手动刷新时记录 `web.home.first_page`，分别标记成功、空结果、需要站点访问操作、失败或旧结果被丢弃；仅在播放日志开启时记录，计时从开始读取到结果处理，不含实际绘制或起播。
- `details`/`posts` 是 Feed 实例的局部状态，不是跨应用持久缓存；页面销毁后重新读取（视频详情在同源修订、同账号及代次、同线路的 60 秒近期详情窗口内可经模块级有界近期缓存复用，`hg:line-changed`/`hg:proxy-changed` 与切源修订立即清空）。
  这避免把旧标签或旧正文带进新会话，同时也减少短时间内反复点进同一视频时的重复详情请求。
- 详情读失败不能标记 `checked`，不能把 `tags` 当空数组；启用过滤时不能让播放器抢跑。
  标签门重试会删除对应 `tagErrors` 并增加 `proxyRetry`。
- `useFeedDetails.requestDetail` 按源修订、账号及代次与线路隔离近期缓存及在途请求，并监听 `hg:line-changed`/`hg:proxy-changed` 整体递增失效代次；详情/标签 effect 返回后仍检查组件挂载及 `actionContext` 的账号/线路，
  动作返回后另由 `actionIsCurrent()` 校验完整动作上下文，防止旧结果更新当前反馈。
- 标签过滤不是内容搜索：`normalizeTag` 只做大小写/空白归一，不做模糊匹配；
  未知标签按 `hideUntagged` 处理。
- 相关推荐不做后台无限预取；关闭详情面板或切换条目不会删除 `relatedByVideo` 中的旧键。
  缓存留在当前 Feed 实例，读取按 `lineEpoch:curId` 隔离，不把旧线路键当作当前结果。
- 评论/选集面板只在 `active` 且 `allowed` 时保持开放；被覆盖时关闭，不阻塞返回键
  或下层 Feed。
- 手势 overlay 的挂载只取决于条目是否活跃，不取决于 `playUrl` 是否已解析；否则切集
  过渡期的触摸会被列表原生滚动吃掉（2.2.0 反馈的连划跳视频根因）。
- 标准版「我的」卡片支持电脑右键、手机长按进入多选，同时在「我的收藏」与「观看历史」工具栏均提供显式「管理」/「完成」切换钮进入或退出批量多选（无需依赖右键/长按），继续点按切换选择，并可通过批量栏「全选」选中当前分栏全量记录（含未滚入视口的分页）；收藏页逐项取消收藏，历史页按选中范围调用 `clearHistory()` 或 `removeHistory()` 删除记录，并在非空「观看历史」工具栏提供显式「清空」入口（先弹确认弹窗且「取消」在前，确认后调用 `clearHistory()` 并保留收藏）。「我的收藏」与「观看历史」均配备基于已加载本地缓存与快照（`viewVideoCache`/`viewPostCache`）的即时本地筛选框（不触发额外网络请求；若 `favoritesKnown=false` 或存在未加载条目则明确提示「仅筛选已加载条目」，严禁误显「还没有收藏」）。批量操作需确认，切换收藏/历史或视频/帖子会清空选择与筛选词；
  收藏部分失败时保留失败项供重试，未选中的观看记录和收藏互不影响。批量取消收藏在开始时捕获
  `accountGeneration` 与 `actionRevision`；每项请求前后都校验二者，线路/代理事件或组件卸载会使修订号失效，
  随即停止未发送项并抑制旧批次的错误、完成状态与 toast。账号代次检查独立于组件重挂载，避免 cleanup
  执行前队列继续用新账号发起下一项。
- 分类与频道列表由当前激活视频源能力及可选声明驱动（[`src/features/category/Category.tsx`](../../src/features/category/Category.tsx)、[`src/tv/BrowsePage.tsx`](../../src/tv/BrowsePage.tsx)）：若 `activeSource.catalog.channels` 声明了频道，按 `ch.kind === "post" ? capabilities.posts : capabilities.catalog.categories` 过滤后渲染（`kind: "post"` 走 `api_post_category`，否则走 `api_category`）；未声明或过滤后为空且 `capabilities.home` 为 `true` 时，回退为默认「推荐发现」频道（`__feed__`，走 `api_feed`）；当 `capabilities.posts` 为 `true` 且未声明帖子频道时追加默认「图文帖子」预览。服务端排序按钮仅在 `channel.sorts` 非空时展示，具体数据抓取或解析全部由激活源插件的 `category`（或帖子分类 `postCategory` / 首页 `home`）实现；`sorts` 项可以是字符串 key，也可以是 `{ key, name, default? }`，后者用 `name` 显示、用 `key` 请求，数组顺序即 tab 顺序；带 `default: true` 的项为默认选中项，未标记时选中第一项。源另可在顶层 `catalog.sorts` 用同一形状声明列表排序选项：声明时标准版频道页右上角漏斗菜单显示声明的选项（显示名用声明的 `name`，不翻译），请求 `api_category` 时通过独立可选参数 `order` 传入当前选中的排序 key（频道内 `channel.sorts` 仍走 `sort`，互不拼接冲突；未声明 `catalog.sorts` 或由分类预览与 TV 版 `BrowsePage` 无排序菜单入口调用时省略 `order`）；tab 切换保留当前排序、排序切换保留当前 tab；`__feed__` 频道不适用。Rust 壳不内置站点 slug 或 CSS 选择器（`api_original_videos` 仅作向后兼容 IPC 保留，当前页面不再调用）。
- 标准版分类总览可从视频源频道声明 `catalog.channels[].preview` 读取预览：`limit`（1–20）是请求与渲染上限，
  实际展示源返回的条目数，不补卡，不配置时沿用原有每页 8 条请求。视频预览可用 `cate` 指定独立的预览分类；
  声明的帖子分区仍用原路由，只可改预览数量。「更多」按钮文案、频道页标题、频道目标分别由
  `moreLabel`、`moreName`、`moreCate` 提供，缺省回退「全部」、频道名称及频道 ID；`moreKind: "ranks"`
  只在源支持排行榜时进入热播榜。各源仍由自身决定栏目和顺序，当前分类快捷入口、布局、帖子入口与 TV 界面不变。
  预览请求仅在 `active` 为真时按账号标识及代次、线路代次、频道声明去重触发（切至后台或被覆盖时不因作用域变更发起隐蔽预览请求），且借助滚动容器的 `IntersectionObserver`（`rootMargin: "420px 0px"`，不可用时回退全量触发）仅加载视口及前方 `420px` 缓冲区内的频道。浏览器模式源同一作用域的自动预览最多一项在途，移出预览范围、切页或被覆盖时移除尚未发送的预览，返回后按视口继续；保留已发送的请求及其同作用域结果，旧作用域结果不回写。浏览器模式下，频道预览或「全部分类」收到明确的站点验证要求后，暂停尚未开始的自动预览，保留已加载的卡片，整页只显示一个验证入口。手动恢复只重试当前受限项；该项成功后才处理下一个已受限项或继续加载可见预览。单项的一般错误或仅有 HTTP 403 不发起整页暂停；频道详情和普通 HTTP 源不变。
- 频道列表页（[`src/features/category/Category.tsx`](../../src/features/category/Category.tsx) 的 `ChannelPage` 与 [`src/features/category/channelCache.ts`](../../src/features/category/channelCache.ts)）在标准默认分页浏览下按活动源修订、账号及代次、线路代次保留最近 16 个分栏 60 秒内存快照并合并首屏在途请求（`hg:proxy-changed` 立即清空，显式点击「重试」/「刷新」时传 `force: true` 绕过缓存）。
- 专题列表页（[`src/features/discover/Discover.tsx`](../../src/features/discover/Discover.tsx) 的 `TopicsPage` / `useDiscoveryData`）除保留 SWR 与 `localStorage` 快照外，按源修订与线路代次维护 60 秒内存保鲜期（`DISCOVERY_FRESH_MS = 60_000`）与非手动在途去重（`hg:proxy-changed` 立即清空并递增代次防陈旧回写），60 秒内重进专题列表不重复触发 `api.topics()`；手动刷新或冷启动未记时长的持久化缓存仍正常更新。
- 标准版分类轮播只读取当前预览条目的标题、标签、集数和可选简介，不额外拉取详情。宽度与快捷入口换行见[公共组件](ui-components.md)。播放失败时「重试」与恢复操作沿用公共控件圆角，不改变重试与验证逻辑。
- 运行时分类读取（`api_categories`）直接委托激活源插件的可选 `categories` 方法，受 `capabilities.catalog.categories` 门控：实现时标准版分类总览经 [`categoryOverview.ts`](../../src/features/category/categoryOverview.ts) 与 `manifest.catalog.shortcuts` 按归一化 `id`/`label` 去重——合并后总分类数不超过 8 项时直接并入顶部快捷入口（自动复用对应频道图标）且不再重复渲染「全部分类」区块，超过 8 项时在频道区块前另列「全部分类」且仅展示未在顶部出现的溢出项，点选后均把该项 `id` 作为 `category` 的 `cate` 进入已有频道页，不新增列表方法；未实现时 Rust 壳把 `SRC_UNSUPPORTED:categories` 转为 `{ items: [], supported: false }`，总览保持 manifest 频道不变；调用失败时保持降级并允许再次激活后重试，切源、切线或切号后按新作用域重拉，旧作用域结果不回写，总览仍展示 manifest 频道。TV 版 `BrowsePage` 无此入口，未改动。
- 分类总览的每个频道区块标题行只有右侧「更多」或「全部」按钮可点击；图标、标题和空白区域不响应指针事件，避免纵向滚动时误触进入频道页。
- 频道页（非 `__feed__`）与标签结果页支持指标排序（`VideoSortMenu` / `sortVideosByMetric`）：未声明 `catalog.sorts` 的源，频道页的分类/排序胶囊条（`.ios-channel-tab-strip`）保持单行横向滚动、右侧固定 `VideoSortMenu` 不跟随滚动，按实时滚动位置动态切换 `data-fade-left`/`data-fade-right` 边缘渐隐（滚到端头立即取消遮罩），选中项自动居中且兼容 `prefers-reduced-motion` 与无 `ResizeObserver`/`scrollTo` 的旧版 WebView，桌面端（`!isMobile`）额外提供悬停滚轮横滚与左右步进按钮；标签页在「视频 N」标题行右侧显示排序入口；默认态只显示排序图标，选择后控件变为「指标 + 方向箭头」胶囊（↓ 从多到少、↑ 从少到多），菜单保留「默认排序」项用于恢复；再次点击当前指标会反转方向，菜单保持展开。切换到指标排序时通过 `api_category` 的 `jsonOnly` 选项交给激活源跳过耗时解析（若源实现区分），以每页 100 条抓取完整结果（最多 30 页），按列表返回的 `like_count` / `collect_count` / `hot` / `score` 先按所选方向稳定排序再以 20 条渐进渲染；在频道 tab 间切换时保留当前指标并按新 tab 重新排序。声明 `catalog.sorts` 的源，频道页漏斗菜单改显示声明的选项（当前项打勾、无方向箭头，触发按钮始终显示当前选项名），点选后向服务端重新拉列表，不再走本地指标排序。声明 `catalog.sorts` 的源，标签页排序菜单同样改显示声明的选项（当前项打勾、无方向箭头），点选后把该 key 作为 `tagVideos` 的 `sort` 向服务端重新拉列表，不再走本地指标排序。指标排序只作用于视频列表，不影响标签页图文帖子。
- 排行榜读取（`api_rank`）直接委托激活源插件的 `rank` 方法，受 `capabilities.catalog.rankings` 门控，保持 `{ type, items: RankItem[] }` 契约不变。 标准版 [`useRankings.ts`](../../src/features/search/useRankings.ts) 在内存中按活动源修订、账号标识及代次、线路代次分别保留三榜，不随页面卸载清空：60 秒内同榜直接复用成功结果或等待已有请求；过期时保留同作用域旧数据并刷新，手动刷新绕过有效期但不重发在途请求，失败保留旧结果。后台覆盖页不启动刷新，作用域切换后不展示旧榜或回写旧结果。不同榜独立加载，不预拉未选中的榜。
- 搜索页热搜榜读取（`api_search_hot`）直接委托激活源插件的 `searchHot` 方法；前端 [`src/features/search/Search.tsx`](../../src/features/search/Search.tsx) 使用单行左右紧凑布局（序号 + 单行省略标题 + 右对齐热度文本 + 右箭头），移动端无卡片底色、宽屏（`>= 560px`）保持双列紧凑卡片。
  浏览器模式源在搜索页连续停留 450 毫秒后才发起热搜、热门题材与热门作者的自动读取；离开、覆盖、提交查询或作用域切换会停止尚未发起的自动读取。主动搜索、手动刷新及验证后重试不额外等待。
- 搜索页热门题材/标签读取（`api_hot_tags`）直接委托激活源插件的 `hotTags` 方法，受 `capabilities.catalog.tags` 门控；前端 [`src/features/search/SearchTags.tsx`](../../src/features/search/SearchTags.tsx) 严格保留 `api.hotTags()` 返回集合与顺序，不混入全量 `api.tags()`，屏蔽过滤与每批 `BATCH_SIZE = 10` 个「换一批」均只在该热门集合内生效。热门题材与热门作者卡片按 `lineEpoch`、`accountScope` 重挂载，两者的同级 `key` 必须带各自前缀互不相同，否则 React 的键控对账会漏删旧卡片，导致切源或线路代次变化后同一卡片层层堆叠。
- 搜索页复位（[`src/features/search/Search.tsx`](../../src/features/search/Search.tsx)）：提交查询后，点底栏当前「搜索」tab 与点输入框右侧 X 等效，统一清空查询与结果、回到热搜/历史态并滚回顶部；底栏触发不重新聚焦输入框，避免大屏单手操作时软键盘再次弹出。全局搜索与栏目内搜索共用同款胶囊输入框及内嵌清空按钮，保留各自的清空和聚焦行为；[`SearchHistory`](../../src/features/search/SearchHistory.tsx) 在「清空」旁提供显式「管理」/「完成」切换以展示单条历史删除角标，同时保留长按与右键入口。
  搜索类型默认策略由 [`src/shared/api/cardKind.ts`](../../src/shared/api/cardKind.ts) 判定：纯图文源（仅开 `posts` 且无 `home`/`detail.episodes`/`playback`）或无视频入口的图文主站源在单源搜索与 `InplaceSearch` 中默认请求 `kind: "post"`（严格纯图文源隐藏「视频」切换栏，输入提示仅显示「搜索帖子…」）；跨源搜索（[`src/features/search/useCrossSourceSearch.ts`](../../src/features/search/useCrossSourceSearch.ts)、[`src/features/search/CrossSourceResults.tsx`](../../src/features/search/CrossSourceResults.tsx) 与 TV [`src/tv/SearchPage.tsx`](../../src/tv/SearchPage.tsx)）取消 6 源/5 源截断上限，支持「当前源 / 全部源 / 已置顶 / 各自定义分组」全量搜索（按当前源、置顶、近期使用优先排序，以 4 路并发队列渐进返回；超过 4 个分组时通过复用 `<Sheet>` 的「全部分组」选择器选取），并提供实时进度条、中途「停止」、一键「重试失败」、按命中数降序排布的智能源筛选条（零结果源折叠为可展开摘要）及「综合网格 / 按源分组」双视图切换，在任一可搜源支持 `posts` 时显示「视频 / 帖子」切换栏，且清空/切回时恢复当前作用域默认标签。
- 标签视频列表（`api_tag_videos`）向激活源 `tagVideos` 透传 `{ tag, page, size, sort }`（标准版与 TV 端标签页默认按需传 `"latest"`，切换指标或明确请求时按对应方式处理；源声明顶层 `catalog.sorts` 时标准版标签页把选中的声明 key 作为 `sort` 传入，且在已选连载/完结筛选态切换服务端排序时重跑全量抓取）。作者目录（`api_popular_authors`）向激活源 `popularAuthors` 透传 `{ page, size, sort? }`：源声明 `catalog.authorSorts` 时传入其默认 key 并保持源返回顺序（目录页不渲染排序菜单，多项声明只认默认序），未声明时省略 `sort`、维持客户端按粉丝数排序；目录缓存回读尊重 `followersKnown: false`，未知粉丝数不被归一化的 `followers: 0` 误判为已知。作者主页（`api_user_videos`）与专题详情（`api_topic`）在源声明顶层 `catalog.sorts` 时把当前选中项——含默认项——的声明 key 作为可选 `sort` 透传给 `userVideos` / `topic`，未声明时省略 `sort`；作者主页与频道/标签页同口径只渲染一个排序菜单：声明 `catalog.sorts` 时显示声明选项、不再渲染本地指标漏斗，未声明时保持本地指标菜单；切换服务端排序重置分页并丢弃旧序全量快照，专题详情页切换服务端排序从第 1 页重拉。
- 标签聚合页（`TagsPage`）与作者目录页（[`AuthorsPage`](../../src/features/authors/AuthorsPage.tsx)）顶部均提供本地即时筛选输入框（[`LocalSearchInput`](../../src/shared/ui/LocalSearchInput.tsx)）与显式「管理」/「完成」单点置顶/关注模式（与既有 600ms 长按入口并存），仅在已加载标签或作者中收窄展示而不触发远程搜索，原有页头搜索与 `/` 页内搜索保持不变；`TagsPage` 在未输入筛选词时于顶部提供「置顶标签」板块；长按标签 600ms 切换置顶，再次长按取消，点击仍进入对应标签结果页。置顶项保存到内容偏好 `pinnedTags`（`{name, sourceId}` 按源作用域，每源最多 24 个、按最近置顶优先；旧版无作用域置顶仍在置顶板显示可取消，但不驱动首页），刷新或重启后保留；普通点按不会误置顶，横向拖动超过 10px 会取消长按。置顶板内的标签只显示名称，不使用高亮边框；分类分组内的已置顶标签保留高亮外框，但不再追加 pin 图标。分类分组经 [`src/features/discover/useNonEmptyTags.ts`](../../src/features/discover/useNonEmptyTags.ts) 的 `loadTagDirectory` 采用与作者目录一致的缓存模式：首次进入在渲染前按并发 6 过滤确认无作品标签（未直出 `video_count` 时探测 `api.tagVideos(name, 1, 1)`，视频为 0 且当前源开启 `capabilities.posts` 时再查 `api.postTag(name, 1, 1)` 保留纯图文标签；探测失败按「未知不是空」保留，同时过滤空分组），全量探测完成后按 `${sourceId}:${lineEpoch}` 写入 `STORAGE_KEYS.tagsCache`（`hghubx_tags_cache_v1`），后续进入直接复用缓存不闪烁；点击右上角「刷新」强制重新拉取并全量重探（刷新期间保留现有列表，失败不清空缓存）。搜索页热门标签不受影响。专题列表页（`TopicsPage`）与标签页同款：顶部本地筛选（匹配标题与 slug、多 token、显示匹配数与空态）、未筛选时「置顶专题」板块（计数/管理/完成、置顶 chip 点击直达详情）、专题卡长按 600ms 置顶/取消、管理模式单击切换、桌面 hover pin 按钮/右键切换；置顶存内容偏好 `pinnedTopics`（每源最多 24 个、按 `sourceId` 作用域）。专题详情页（`TopicPage`）与标签详情同款：标题栏右侧只留同款置顶开关（与标签详情同一 pin 按钮样式），原搜索图标、页内搜索与标题栏排序胶囊已移出该页，不带标签屏蔽条；正文视频网格上方一行左为「视频 N ⌄」连载/完结筛选（`TagStatusMenu`，总数取分页 `total`），右为源声明 `catalog.sorts` 时的服务端排序胶囊（未声明不渲染、不引入指标漏斗）。选连载/完结筛选时每页 100 条、首批最多 30 页并发抓取专题视频，超过上限可继续加载，未完成时退出筛选从第 1 页恢复普通分页，再本地按 `is_finished` 筛选，分项计数只在全量拉完后显示，未拉全时菜单不显示分项计数；筛选态切换服务端排序丢弃旧序全量快照并重跑全量抓取。
- 标签结果页（`TagPage`）标题栏右侧提供同一置顶开关：pin 占原搜索按钮槽位，与左侧标签图标垂直居中对齐；未置顶和已置顶都使用同款圆形强调底，仅针尖朝向不同（未置顶斜向、置顶后针尖向下）。原搜索图标与页脚搜索入口已移出该页，从首页视频标签、详情页标签等直接进入时也能置顶。页头副标题（`data-tag-loaded-count`）在纯视频源下复用「已加载 N 部」，在启用 `capabilities.posts` 时展示已加载视频与帖子计数（`discover.videosPosts`），首屏全部失败时显示「加载失败」而非「已加载 0 部」。
- 图文帖子列表（[`src/features/posts/Posts.tsx`](../../src/features/posts/Posts.tsx) 的 `PostsPage`）先调用 `api.postCategories()` 获取可选帖子分类胶囊，过滤 `route === "all"` 或名为「全部」的伪分类，并在标准版图文帖子页隐藏「AI 原创」分栏，不影响其他视频分类。当 `api.postCategories()` 请求失败时保留 `categoriesErr` 展示错误提示与「重试」按钮，不伪装成「暂无帖子分类」空态。页头保留主标题，不显示加载统计副标题；只剩一个分类时直接展示内容，不渲染分栏栏位，多个分类仍可切换。加载和错误反馈仍在列表内。分类就绪后默认选中首个保留的分类，而不是全量列表；只有存在选中分类时才请求 `api_post_category(route, ...)`，不再调用 `api.posts()`。点击当前分类不会取消选中；列表滚动容器统一复用 [`src/shared/ui/hooks/useTabSwipe.ts`](../../src/shared/ui/hooks/useTabSwipe.ts) 支持触摸与鼠标横向滑动切换相邻分类（左滑下一个、右滑上一个），锁定主轴并抑制尾随 click，纵向滚动不受影响。`PostsPage` 通过 [`src/features/posts/postsCache.ts`](../../src/features/posts/postsCache.ts) 为 `api.postCategory(..., 1, 20, "latest")` 维护按 `` `${sourceRev}:${accountScope}:${lineEpoch}` `` 隔离的 60 秒有界 LRU 内存缓存（上限 16 条）与单飞去重（切换标签栏或重返帖子列表即时复用，`hg:proxy-changed` 清空并推进 `cacheEpoch`，失败不缓存且显式「重试」/「刷新」强制重拉；`api.postCategories()` 每次挂载仍实时请求以反映最新空/错态）。数据和其他分栏名称由当前激活视频源提供，客户端不内置站点分类 slug 或网页解析器。
- 分页列表（频道页、图文列表、专题/标签详情、关注/创作者作品与全局/栏目搜索）统一使用 [`src/shared/lib/useAutoLoadMore.ts`](../../src/shared/lib/useAutoLoadMore.ts)（`IntersectionObserver` + 滚动位置检查）在接近底部哨兵时自动加载下一页，正常态不再展示手动「加载更多」按钮；开启标签屏蔽时同样保持上滑自动加载，仅当连续 2 页过滤后均无可见条目（`AUTO_LOAD_EMPTY_PAGE_LIMIT = 2`）才暂停自动续载并显示手动「加载更多」兜底按钮，点击手动加载或调整筛选会重置计数。
  频道、图文列表、专题、标签、关注/创作者作品与全局/栏目搜索的「加载更多」共用次级按钮样式，保留各页的居中或通栏布局。
- 视频卡片（[`src/shared/ui/cards.tsx`](../../src/shared/ui/cards.tsx) 的 `WaterfallCard` 与 `RowCard`）在海报左上角按「原创」「热播」「新片」（`new_at` 72 小时窗口）顺序显示角标，与右上角评分保持间距不遮挡；集数与完结状态位于海报底部遮罩左侧（与播放量同排）：完结视频（`is_finished`）显示「全 N 集」（N 优先取 `total_episodes`，缺失时回退 `episode_count`）或「已完结」；未完结视频若源提供非空 `update_label`（最新集的完整显示名，如 `20261224`、`阿巴阿巴`）则显示「更新至 {update_label}」，否则显示「更新至 {episode_count} 集」；`WaterfallCard`/`RowCard`、跨源搜索卡与「我的」收藏/历史卡共用同一规则。当源在 `VideoCard` 返回可选 `kind: "post"` 时（[`src/shared/api/cardKind.ts`](../../src/shared/api/cardKind.ts)、[`src/shared/model/cardOpen.ts`](../../src/shared/model/cardOpen.ts)），`WaterfallCard`/`RowCard` 与跨源搜索卡改为 `coverRole="post"` 与「帖子」角标（隐藏集数与评分），全部列表（全局/跨源搜索、`InplaceSearch`、分类总览与频道页、专题详情、标签页、关注与作者主页、相关推荐）统一按 `kind:id` 去重与建 key，点击帖子卡直接打开 `PostDetail`（跨源先切源），点击视频卡时从 `videoIds` 剔除帖子条目避免滑入视频 `Feed`；竖屏全屏 [`Home.tsx`](../../src/features/feed/Home.tsx) 自动过滤 `kind: "post"` 条目；TV 版 [`catalogCards.ts`](../../src/tv/catalogCards.ts)、[`HomePage.tsx`](../../src/tv/HomePage.tsx)、[`BrowsePage.tsx`](../../src/tv/BrowsePage.tsx)、[`SearchPage.tsx`](../../src/tv/SearchPage.tsx) 与 [`search/catalog.ts`](../../src/tv/search/catalog.ts) 保留 `kind: "post"` 并在 `Home`/`Browse` 经 `qualifyVisiblePosts` 校验可播性（目录去重将帖子键编码为 `-id` 保持旧检查点兼容）。「我的」页 `MediaCard` 不再重复显示绿色「已完结」封面标签，每张卡只保留一个左上角角标，并按当前分类切换：「未看完」中使用蓝色「未看 N 集」，「连载中」中使用 `update_label` 或「更新至 N 集」，「已完结」中使用「全 N 集」，`全部` 中按更新显示 `update_label`/「更新至 N 集」或「全 N 集」；观看位置与进度继续由卡片左下角进度行表达。
- 封面备选回退（[`src/shared/api/api.ts`](../../src/shared/api/api.ts) 的 `coverCandidates`、[`src/shared/ui/ui.tsx`](../../src/shared/ui/ui.tsx) 的 `Img` 与 [`src/tv/ui.tsx`](../../src/tv/ui.tsx) 的 `TvCoverImg`）：视频源可在 `VideoCard`、`Detail`、`RankItem`、`Post`、`TopicCard` 返回可选 `cover_fallbacks` 数组；主地址加载失败时按序去重切换备选封面（无更多备选后标准版对末位候选再重试一次，全部失败才回退到占位），客户端与 Rust 壳不硬编码任何站点或 CDN 域名。
- 竖版封面自适应缩放（[`src/shared/ui/coverFit.ts`](../../src/shared/ui/coverFit.ts)、[`src/shared/ui/ui.tsx`](../../src/shared/ui/ui.tsx)、[`src/shared/ui/cards.tsx`](../../src/shared/ui/cards.tsx)、[`src/features/feed/VideoDetailsPanel.tsx`](../../src/features/feed/VideoDetailsPanel.tsx)、[`src/features/account/Profile.tsx`](../../src/features/account/Profile.tsx)、[`src/styles/ios.css`](../../src/styles/ios.css)、[`src/tv/ui.tsx`](../../src/tv/ui.tsx)、[`src/tv/LibraryCard.tsx`](../../src/tv/LibraryCard.tsx)、[`src/tv/SearchPage.tsx`](../../src/tv/SearchPage.tsx)、[`src/tv/DetailPage.tsx`](../../src/tv/DetailPage.tsx) 与 [`src/tv/tv.css`](../../src/tv/tv.css)）：全端（标准版桌面/移动及独立 Android TV 版）竖版海报容器在不改变外框尺寸、圆角与角标位置的前提下，于封面加载后按 `naturalWidth / naturalHeight > 1.1`（`WIDE_COVER_ASPECT_THRESHOLD`）自动将横版封面切换为 `data-cover-fit="contain"`（标准版采用前景等比完整缩放居中配低开销深色渐变底衬与上下细边，不在滚动卡片上叠加实时 `filter: blur(12px)` 离屏模糊铺底；独立 TV 版由 `src/tv/tv.css` 独立控制底衬），竖版与近方图保持满框 `cover`；同时维护最多 600 条内存 `URL → 是否横图` 缓存以消除列表复用闪烁。横向容器（专题卡、TV 图文宽卡、TV 焦点背景、播放页底图与帖子视频舞台）保持默认 `cover`。
- 标准版网格渲染、视窗虚拟化、合成降负与细粒度订阅契约（[`src/shared/ui/VirtualMediaGrid.tsx`](../../src/shared/ui/VirtualMediaGrid.tsx)、[`src/shared/ui/FilteredContent.tsx`](../../src/shared/ui/FilteredContent.tsx)、[`src/shared/ui/cards.tsx`](../../src/shared/ui/cards.tsx)、[`src/shared/ui/ui.tsx`](../../src/shared/ui/ui.tsx)、[`src/shared/ui/ScrollEdgeButtons.tsx`](../../src/shared/ui/ScrollEdgeButtons.tsx)、[`src/index.css`](../../src/index.css)、[`src/styles/ios.css`](../../src/styles/ios.css)、[`src/styles/video-details.css`](../../src/styles/video-details.css)、[`src/app/AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx)、[`src/app/App.tsx`](../../src/app/App.tsx)、[`src/app/shell/DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx)、[`src/legacyRuntime.ts`](../../src/legacyRuntime.ts)）：`MasonryGrid`（频道/搜索/专题/标签/作者/关注视频网格）及「我的」收藏/历史与帖子结果页 `.ios-media-grid` 统一复用 `memo(VirtualMediaGrid)`——当条目数 `<= 48`（`MEDIA_GRID_VIRTUALIZE_THRESHOLD`）时直接原样渲染零额外开销；超过 48 项时按实测 `grid-template-columns` 列数、行间距与每行实测高度缓存，仅挂载可视行加 `max(480px, 0.75 * viewportHeight)` 上下缓冲行并以 `paddingTop`/`paddingBottom` 保住真实滚动高度与底部 `useAutoLoadMore` 哨兵触发（`ResizeObserver` 仅响应 `gridEl` 宽度或滚动容器尺寸变化，忽略纯高度变化；以 ref 保存条目数避免分页追加重建监听；`useLayoutEffect` 仅量测未缓存行并用缓存的 `gridOffsetTop` + `scrollTop` 计算视窗范围，避免滚动回流环；`ScrollEdgeButtons` 在已充分可滚时合并子项微小高度抖动），同时监听 `PageCoveredContext` 在页面被压栈遮挡期间冻结几何与窗口（返回时与 `LayerBox` 滚动恢复无缝对齐、零闪烁）并向上扩窗时执行像素级滚动锚定，且对虚拟化网格停用叠加的 `content-visibility: auto`（在禁用 `content-visibility: auto` 的 iOS WKWebView 上同样显著降低长列表 DOM 与 `<img>` 压力）。`FilteredContent` 通过 `useMemo` 过滤并在 `hidden === 0` 时返回原数组引用，`Masonry` 通过 ref 稳定 `onOpen`；`MediaCard`/`WaterfallCard`/`RowCard`/`RankRow` 通过稳定标识回调（`itemId`/`onOpenId`/`onLongPressId`/`onOpenVideo`/`onOpenRank`）与按语言和位掩码缓存的 `cornerBadges` 保持 `React.memo` 有效，配合 `MasonryGrid`、`RankGrid`、`ChannelVideoRowShelf`、`RelatedVideosShelf` 及「我的」页 ref 代理回调消除翻页、选卡与渐进补全详情时的全列表重绘；`Img` 仅在 `adaptive === true` 时订阅 `useCoverAspect(adaptive)` 且仅在 `useContain` 布尔结果变化时提交状态，对懒加载未完成图片的 `.shimmer` 骨架动画经共享 `IntersectionObserver` 在 `useLayoutEffect` 中按视口可见性切换 `data-shimmer="paused"` 并移除 `will-change: transform`，屏外不空转 GPU 动画；移动端播放页叠在活跃 `<video>` 上的小型播控按钮（`video-details.css`）、Android/HarmonyOS 底部导航栏 `.ios-mobile-nav .hg-glass` 与片架箭头（`ios.css`）以及「我的」批量管理吸顶栏均停用 `backdrop-filter`，同时收敛卡片多层叠影；前端组件全部迁移至细粒度 store hook（不再调用宽订阅 `useStore()`，搜索历史独立为 `useSearchHistory()` 避免搜索提交触发 `usePreferences()` 消费者重渲染），`AcceptedApp.tsx` 将无源引导期的返回拦截/更新弹窗/窗口尺寸监听隔离至 `<PreSourceShell>`，`App.tsx` 将后台 LAN 同步监听独立至零 UI 子组件 `LanBackgroundSyncBridge`、对 `App` 与主壳容器启用 `React.memo` 并以 ref + `useLayoutEffect` 管理 `MainTabs` 的 `ios-tab-pane-warm` 温热切页类，且 `legacyRuntime.ts` 的 `detectFlexGap()` 在现代 Chromium/Firefox/Safari >= 14.1/iOS >= 14.5/WebKitGTK 及支持 `inset: 0`/`aspect-ratio: 1` 的内核上跳过同步 `scrollHeight` 回流探测。
- 标准版「我的」收藏与观看历史保持自适应海报网格；滚动容器接近底部哨兵（提前 300px）时
  每次扩展 12 项（桌面端首屏默认展示 24 项），不再显示「加载更多」按钮。移动端「我的」页在顶部（`scrollTop <= 1`）支持整页（`.ios-page-body`）触摸下拉刷新（非批量管理模式，收藏与观看历史双 tab 均可用；下拉时经 `requestAnimationFrame` 合并位移，通过 `translate3d` 同步下移页面内容与固定高度的 `[data-favorite-pull-indicator]` 刷新指示区，仅驱动合成层 `transform`/`opacity` 而不改写 `height`，同步账号并刷新当前列表与「继续观看」，松开后平滑回弹且抑制误点卡片）；桌面端（`!isMobile`）停用鼠标拖拽下拉刷新，改为在收藏工具栏提供显式「刷新」按钮（`[data-favorite-refresh-button]`），并紧凑化宽屏顶栏与单行资料卡。
- 标准版「我的 → 收藏 → 视频」默认显示全部收藏并保持收藏顺序（按添加顺序）；右上角单个筛选按钮展开「收藏筛选」菜单（`aria-label="收藏筛选"`；桌面端为浮层菜单，移动端改由 Portal 底部 `Sheet` 承载且各选项不小于 `44px`），包含两个独立取交集的分组：「观看状态」（「不限」「未看完」「已看完」）与「连载状态」（「不限」「连载中」「已完结」），底部提供「完成」按钮。其中「未看完」匹配 `最新集数 - 已看到集数 > 0`（从未看过按第 1 集起算，显示「未看 N 集」）；「连载中」与「已完结」按作品完结状态区分。启用筛选后仅剔除不符合条件的条目，严格保持原收藏顺序（不按 `updated_at`/`last_ep_at`/`created_at` 隐式重排）；在菜单内切换选项后菜单保持展开以便组合选择，点击「完成」、再次点击筛选按钮或按 `Escape` 收起。存在激活筛选时胶囊显示「筛选 N」（激活维度数，完整摘要写入 `aria-label`）；可在菜单内把对应分组切回「不限」重置，或再次点击底部「我的」导航一键复位并回到页面顶部（与搜索 tab 复位手势一致）。「视频 N」显示当前观看状态筛选下的连载总数（`seriesCounts.all`），「帖子 N」显示帖子收藏总数，菜单各选项附带对应分组计数，底部「已显示 X / Y 项本机记录」的 Y 跟随当前组合筛选结果。进入收藏视频页后优先以每批最多 6 部即时补齐当前可见卡片与「继续观看」，其余屏外收藏在未启用筛选时经空闲分批节流补全（展开筛选菜单或启用筛选、或继续下滚时立即提速补齐，待补全完成后再按需一次性 `seedFavoriteEpisodes`），未知详情不会被猜成未完结、已完结或未看完；默认态详情加载失败时提示分类计数可能不完整，筛选态则提示筛选结果可能不完整。播放列表随之按当前筛选顺序传给 Feed；同一激活期间已刷新的条目不重复请求，旧卡片与观看断点保留，刷新失败不将旧集数当空数据，离开页面或切线后丢弃在途结果。
- 图文详情（[`src/features/posts/Posts.tsx`](../../src/features/posts/Posts.tsx) 的
  `PostDetail`）通过 `.post-detail-media` 按视口形态自适应媒体区高度（窄竖屏 `min(48dvh, 420px)`、矮横屏 `min(68dvh, 340px)`、`medium`/`expanded` 居中 `960px` 正文列配圆角 `min(52dvh, 480px)`），在桌面端于正文下方内联渲染评论区（`data-post-comments-inline`），移动端使用自适应 `<Sheet variant="companion">`（窄竖屏底部弹层，方屏/平板与横屏变为右侧抽屉）；同时区分「换帖子/账号」与「仅线路代次变化」：`hg:line-changed`/`hg:proxy-changed`
  （自动选线切换、保存代理）推进 `lineEpoch` 时，只有 `id`/`accountScope` 变化才清空重置；
  仅 `lineEpoch` 变化保留已显示的 `post`、正文与滚动位置，后台重拉 `api_post` 与
  `api_post_playback`，播放地址解析失败保留旧地址不清空。否则整页回加载态会卸载播放器
  portal，视频从 0 重播（issue #165）。
- 图文详情（`PostDetail`）与图文面板（[`Panels.tsx`](../../src/features/feed/Panels.tsx) 的 `ArticlePanel`）的正文仅在正文内容或安全模式改变时重新清洗。渲染时均通过 `useMemo` 复用同一个
  `dangerouslySetInnerHTML` 属性对象；`PostDetail` 的 2px「阅读进度」条在 `rAF` 内直接以 ref 更新 `transform: scaleX(...)` 与 `aria-valuenow`（滚动期间不触发 `PostDetail`/`Player` 重渲染），刷新得到同一正文时不替换
  图片节点，避免懒加载图片反复消失、重载和撑开布局（issue #165）。
- 图文正文链接拦截（[`src/shared/lib/html.ts`](../../src/shared/lib/html.ts) 的 `handleArticleClick` / `parseInternalVideoId` / `normalizeInternalVideoUri`、`PostDetail` 与 `ArticlePanel`）：`store.tsx` 启动/切线读取 `boot().base` 后同步 `setSiteOrigin`，点击正文 `<a>` 时仅放行并入栈站内 `feed` 播放页的内部链接（统一格式 `hg://video/{id}`，或匹配当前源声明的 `activeSource.links.videoIdPathPattern` 且命中 `activeSiteOrigin` / `activeSource.origins` 同源校验），其余外链与非规范路径仍交 `api.openUrl` 打开（失败回退剪贴板）。
- 播放页状态提示（上下划切集、剧集边界、上下划切集开关、屏幕锁定/解锁、双击暂停的当前集提示）统一带 `tag="playback-hint"`（`Feed.tsx`、`FeedPlayerShellChrome.tsx`、`useFeedTouchGestures.ts` 与 `useFeedViewport.ts`）；`store.tsx` 的
  `pushToastItem` 对同 tag 原地替换内容并重置 2200ms 计时，快速连续操作只显示一张最新卡片，
  不堆叠、不重放入场动画；双击暂停的当前集提示使用 `showStickyToast` 的零时长槽，由 `dismissToast` 在暂停图标消失时同步收起；无 tag 的普通 toast 仍按原逻辑堆叠（最多 3 张）。同剧同作用域（`permissionKey` 不变）切集过渡期内，
  `Feed.tsx` 沿用本剧最近一次已确认的宽高比例直到新集回传真实尺寸，避免 `.player-root` 丢掉 `.fs-landscape` 回退竖屏导致旋转舞台和已有提示卡片闪回竖屏位置（换剧、切账号/线路或改过滤规则仍立即清零；首次进入全屏尚无已确认宽高时继续由 `pendingEpisodeToast` 等待解码）；`ToastHost` 通过 `registerRotatedToastHost` 在绘制前响应式同步 `.fs-landscape` 宿主与偏移，进出全屏不滞留旧坐标。桌面端开启「上下划切集」或处于全屏时，
  `useFeedViewport` 在播放区滚动容器上注册非被动 `wheel` 监听（`{ passive: false }`），按位移阈值与冷却时间将
  滚轮/触控板纵向滚动转为单步 `stepDir`，避免浏览器原生纵向滚动直接切到下一部剧。
- 标准版多集视频的桌面、手机和手机全屏播放标题按当前集号匹配 `detail.episodes[].ep_num`，显示对应的 `title`。
  未匹配、空白或仅标记当前集号（如 `第 2 集`、`EP02`、`2`）时显示作品名。单集视频、图文和作品详情标题不变。
- 桌面底部控制栏、右侧箭头、键盘 ↑↓ 与滚轮共用切换判定（#361）。切集按视频源提供的选集顺序，
  允许集号不连续；选集面板倒序只改变展示。不支持选集的源或成功返回空列表的源按视频切换。
  窗口模式关闭「上下划切集」时切换视频；开启时只在已确认到达首/末集时才切换视频。
  多集全屏保持剧内切换，首/末集不跨剧。需要选集但列表尚未取得，或当前集不在返回的列表时，保留当前视频。
- 列表滑动的待定索引只有在原滚动容器仍可见、尺寸与目标内容均未改变、且未进入全屏过渡时才提交。
  移动端（`!isDesktop`）播放列表容器 `.feed-left-stage` 统一采用 `overflow-hidden` 与 `touch-action: pan-x`（不挂载原生 `UIScrollView` 纵滚与 `scroll-snap-type: y mandatory`），由 [`useFeedTouchGestures.ts`](../../src/features/feed/useFeedTouchGestures.ts) 与 [`useFeedViewport.ts`](../../src/features/feed/useFeedViewport.ts) 统一承接画布与覆盖控件（`.mobile-playback-dock`/`.mobile-video-action-rail` 容器 `pointer-events: none`、子项 `pointer-events: auto`，`.current-video-tags` 按 `width: fit-content; touch-action: pan-x` 保留横向滚动；在标签、作者、集数、暂停钮等控件上起手纵滑锁轴后接管切页并抑制尾随 click）的跟手拖动（`dragFeed`）、常规滑动（`>56px`）或短距快划（`>=28px` 且速度 `>=0.35px/ms`）判定与确定性 `requestAnimationFrame` 切页/回弹动画（兼容 `prefers-reduced-motion: reduce`、取消手势与后台即时对齐，且兼容外接触控板/鼠标滚轮 `wheel` 步进）；`playUrl` 解析完成不再清空 `pointersRef` 或打断进行中的纵向切滑。桌面端仍保留原生 `overflow-y-scroll snap-y snap-mandatory` 滚动与 `go(delta)` 目标收敛守卫（滚动中途不让 `150ms` `swipeTimer` 抢跑清理守卫，原生停在非整数页时无论索引是否变化均重锚回整数页）。
  点击「全屏」保留按钮所在的已激活条目，旋转和退出全屏重新校准列表像素位置，不切剧。
- 详情/选集双栏抽屉滑动与横屏旋转态（[`src/features/feed/PanelSwipeArea.tsx`](../../src/features/feed/PanelSwipeArea.tsx)、[`src/features/feed/FeedPlayerShellChrome.tsx`](../../src/features/feed/FeedPlayerShellChrome.tsx)、[`src/index.css`](../../src/index.css)、[`src/styles/video-details.css`](../../src/styles/video-details.css)）：`PanelSwipeArea` 接入 `rotated`（并兜底检测 `.fs-landscape` 祖先）把 90° 顺时针旋转舞台的屏幕位移换算回面板局部坐标（`dx = rawDy, dy = -rawDx`），锁定主轴方向、横向切 tab 时 `preventDefault()` 并抑制尾随 click，`touchcancel` 中止手势不误切；凡处于右侧抽屉形态（`useSideDrawer = landscapeStage || sheetMode !== "bottom"`）统一传 `allowPullDownClose={!useSideDrawer}` 防止顶部下滑误关。在 `.fs-landscape` 下 Chromium 按物理轴评估 `overscroll-behavior` 与单轴 `overflow-*-hidden`，因此 `.fs-landscape .scroll-x` 与 `.fs-landscape .current-video-tags` 对调为 `overscroll-behavior-x: auto; overscroll-behavior-y: contain`，且不给 `.scroll-y`/`.scroll-x` 加反轴 `overflow-*-hidden`，确保详情滚到「相关推荐」后仍可流畅回滑且横向轮播正常。
- 播放设置与内容伴随弹层布局、材质及安全区契约（[`src/features/feed/PlaybackSettingsPanel.tsx`](../../src/features/feed/PlaybackSettingsPanel.tsx)、[`src/shared/ui/ios/overlays.tsx`](../../src/shared/ui/ios/overlays.tsx)、[`src/styles/ios.css`](../../src/styles/ios.css)、[`src/styles/viewport-layout.css`](../../src/styles/viewport-layout.css)、[`src/styles/video-details.css`](../../src/styles/video-details.css)）：`PlaybackSettingsPanel`（「播放设置」）采用 12 列自适应快捷磁贴网格（`.playback-quick-grid`，按 `data-tile-count` 消除末行孤格）、紧凑同行「画面尺寸」分段器（`.playback-setting-fit-row`，「适应／铺满／拉伸」三格在空间不足时换行，`<= 339px` 超窄视口切换 `width: 100%` 通栏，不使用半行右偏折行或 `:has()`）与 7 档一体胶囊槽「倍速」（`.playback-rate-pills`），可选 `onOpenHandoff` 直接在 `.playback-settings-list` 末尾渲染同宽卡片式按钮 `.playback-handoff-btn`（不再外挂独立底栏）；未分层业务样式（如 `video-details.css`）不得覆写 `.ios-dialog` 的 `background`，统一由 `ios.css` `@layer components` 控制高遮蔽毛玻璃与无模糊平台实色回退（`--ios-glass-solid: var(--p-bg)`，使内部 `--p-s1` 磁贴与设置分组保持一级卡片对比并消除 16:9 视频黑边透底切缝）；伴随弹层（`<Sheet variant="companion">`）在窄竖屏走底部 `Sheet`（由外层 `.ios-overlay` 唯一扣除 `--sab`），在矮横屏、方屏折叠与平板走右侧抽屉 `.is-side-drawer`/`.is-landscape-drawer`（`width: min(380px, 56%)`，由 `.ios-dialog` 唯一扣除安全区，见 [viewport-layout.md](viewport-layout.md)），内部滚动体不再重复叠加 `--native-sab` / `env(safe-area-inset-bottom)`；自带内部滚动区的弹层根节点统一标记 `data-sheet-body=""` 以锁定外框滚动并固定标题栏。
- 帖子与评论时间戳归一化（[`src/shared/lib/time.ts`](../../src/shared/lib/time.ts) 与 [`src/features/posts/postData.ts`](../../src/features/posts/postData.ts)）：`formatTimestamp` 仅接受 `2000-01-01` 至 `Date.now() + 5 分钟` 窗口内的有效日历时间，对 Unix 秒/毫秒、ISO-8601（含带空格时区偏移）、无时区本地日期时间、中文年月日、RFC-2822 与「N小时后」等未来相对文案均拒绝未来时间；`formatPostTime` 跳过未来 `publish_time` 自动回退 `created_at` 或隐藏无效占位。
- 弹出菜单与滑动手势交互守卫：全部弹出菜单（[`VideoSortMenu`](../../src/shared/ui/VideoSortMenu.tsx)、[`WorkStatusMenu`](../../src/features/account/WorkStatusMenu.tsx)、[`TagStatusMenu`](../../src/features/discover/TagStatusMenu.tsx)、[`Profile`](../../src/features/account/Profile.tsx) 收藏筛选菜单、[`PlayerControls`](../../src/features/playback/PlayerControls.tsx) 桌面倍速/画质/快捷线路菜单与 [`MobilePlayerPopover`](../../src/features/playback/LandscapeGestureHud.tsx) 移动端画质/线路浮层）展开期间均注册 `registerOverlayBack` 并在 `document` 捕获阶段以 `stopImmediatePropagation()` 处理 `Escape`（被 `inert` 遮盖时不抢占，[`useInlinePlayerFullscreen`](../../src/features/playback/useInlinePlayerFullscreen.tsx) 在存在展开的 `[role="menu"]` 时优先让菜单收起再退出全屏），避免 `Escape` 或安卓返回键穿透退页/退全屏；`VideoSortMenu` 与 `Profile` 桌面收藏筛选菜单的滚动/缩放定位同步统一使用被动监听与 `requestAnimationFrame` 合并；[`useTabSwipe`](../../src/shared/ui/hooks/useTabSwipe.ts)（[`useRankSwipe`](../../src/features/search/useRankSwipe.ts) 亦委托于此）、[`PanelSwipeArea`](../../src/features/feed/PanelSwipeArea.tsx) 与 `Profile` 收藏下拉刷新（仅在顶拉激活期动态绑定非被动 `touchmove` 并在 `blur`/`visibilitychange` 时复位）在新的 `touchstart`/`pointerdown` 开始时立即清除上一次滑动遗留的 click 抑制窗口，`touchcancel` 统一中止手势而不提交切换或刷新。
- 横屏手势、快捷切线与动态画质浮层（[`useLandscapeGestures.ts`](../../src/features/playback/useLandscapeGestures.ts)、[`LandscapeGestureHud.tsx`](../../src/features/playback/LandscapeGestureHud.tsx)、[`PlayerControls.tsx`](../../src/features/playback/PlayerControls.tsx)、[`FeedPlayerShellChrome.tsx`](../../src/features/feed/FeedPlayerShellChrome.tsx)、[`PlaybackSettingsPanel.tsx`](../../src/features/feed/PlaybackSettingsPanel.tsx)）：
  - **横屏左亮度/右音量纵滑手势**：仅在全屏/横屏播放态启用，在 `controlsLocked`、任意面板/菜单/浮层打开、长按倍速、旋转过渡、多指触摸、上下 `32px` 视觉边缘带以及交互控件上自动禁用，不与竖屏信息流滑切或横滑拖动进度冲突（`14px` 死区 + `|dvy| > |dvx| * 1.25` 锁轴，支持 `.fs-landscape` 90° 顺时针旋转坐标映射；左 45% 调亮度 `0.20..1.00` 并通过视频上层、控件下层的纯 `opacity` 暗膜 `(1 - brightness) * 0.78` 渲染且会话内持久化，右 45% 调音量 `0..1` 并同步静音/取消静音，中间 10% 死区防误触）；锁轴轻震、每跨 10% 分档节流轻震、触及上下边界中度震动，顶中浮层 HUD 纯 GPU `opacity`/`transform` 渲染且全平台无 `backdrop-filter`。
  - **快捷线路浮层**：仅在当前视频源支持切线（`capabilities.lines`）且存在多条可切换线路时显示于桌面控制栏与移动横屏全屏底栏（单线源不展示；挂载阶段仅读本地 `api.lineState()`，打开浮层后按需拉取 `api.lineMirrors()` 与测速延迟并缓存于源修订内）；点选线路触发轻震，立即切线、通过 `hg:line-changed` 与 `retryStream()` 保留播放位置重载流、关闭浮层并提示，同时提供自动选线开关与完整线路设置入口。
  - **动态多画质切换**：桌面控制栏、移动顶栏 `.feed-current-quality` 与 `PlaybackSettingsPanel` 按当前播放项动态展示源声明画质或 HLS 多码率清单（含可选角标与当前勾选，切换触发轻震）；旧版仅含 `main`/`hevc` 双流源保持一键切高清/标清兼容，「优先高清」开关继续决定自动默认档位并在切换时清空手动覆盖。
- 桌面与移动版面及控件一致性（[`src/styles/ios.css`](../../src/styles/ios.css)、[`src/shared/ui/ui.tsx`](../../src/shared/ui/ui.tsx)、[`src/shared/ui/HorizontalShelf.tsx`](../../src/shared/ui/HorizontalShelf.tsx)、[`src/app/shell/DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx)、[`src/features/category/Category.tsx`](../../src/features/category/Category.tsx)、[`src/features/settings/Settings.tsx`](../../src/features/settings/Settings.tsx)）：`.ios-page` 采用通栏滚动体与对称水平边距并按页面类型设置分层内容上限（默认 `1720px`、排行榜 `1120px` 兼桌面双列 `.ios-rank-grid`、图文详情 `960px`、设置 `1380px`）；横向片架统一由 `HorizontalShelf` 承载（支持 `Shift+滚轮` 横滑、边缘渐隐与悬停/聚焦翻页按钮），桌面端目录、搜索、专题、标签与「我的」加载态采用 3:4 比例骨架屏（`PosterGridSkeleton`/`ShelfSkeleton`），标签聚合页、作者目录与搜索历史在保留触屏长按的基础上补齐桌面悬停操作钮、右键快捷入口与移动端显式「管理/完成」单点模式；弹窗头栏、破坏性确认、排序/收藏筛选弹出菜单统一经 `DialogHeader`、`ConfirmDialog` 与视口自适应 Portal 菜单（移动端收藏筛选使用底部 `Sheet`）承载，弹出菜单与主题控件满足 WCAG AA（≥ 4.5:1）对比度；桌面侧栏在二级钻取页保留来源 tab 的 `is-ancestor` 高亮，根级「设置」「排行榜」隐藏冗余返回键。
  设置内弹窗复用共享操作按钮；「内容屏蔽」「隐藏无标签视频」采用标准设置行，下方仍单独管理屏蔽标签。
- 标准版设置分为「通用」「语言」「播放」（移动端另含「播放控件」）「内容偏好」「视频源」「局域网互联」「网络与安全」「存储与缓存」「诊断与日志」「更新与关于」。
  「视频源」管理已安装的源，「播放线路」切换当前源可用的线路；网络诊断和播放日志统一在「诊断与日志」。
  首页、Feed、帖子、标签和收藏的「管理屏蔽标签」直达「内容偏好」，自动展开分组、滚动并聚焦分组按钮。
  「局域网互联」（[`LanInterconnect.tsx`](../../src/features/settings/LanInterconnect.tsx)、[`lanBridge.ts`](../../src/features/settings/lanBridge.ts)、[`src/features/settings/lan/LanSpace.tsx`](../../src/features/settings/lan/LanSpace.tsx)、[`LanActionDock.tsx`](../../src/features/settings/lan/LanActionDock.tsx)、[`LanFallbackSheet.tsx`](../../src/features/settings/lan/LanFallbackSheet.tsx)、[`LanPeerMenu.tsx`](../../src/features/settings/lan/LanPeerMenu.tsx)）统一替代旧版「连接 TV」与「手机同步」（其中 [`lanBridge.ts`](../../src/features/settings/lanBridge.ts) 拆出无 UI 的前台占用计数、设备身份与同步落盘辅助函数，使 [`App.tsx`](../../src/app/App.tsx) 以 `lazy()` 按需加载 `LanInterconnect`、`LanHandoffBanner` 与 `LoginModal`），按不变量 14 在桌面端、移动端与 Android TV（[`TvLanInterconnect.tsx`](../../src/tv/TvLanInterconnect.tsx)、[`src/tv/lan/LanSpace.tsx`](../../src/tv/lan/LanSpace.tsx)）全端采用「互联空间」视图：本机居中（点击名称直接改名，显示在线状态与 IP）、周围同心轨道按内圈已配对在线/外圈附近设备排布节点（超过 6 台、窄屏或 `h <= 520` 矮横屏受限高约束放不下圆轨时自动退化为紧凑列表，离线已配对设备置于下方弱化行），已连接时呈现连线高亮与精简双卡「动作坞」（「传视频源」「同步数据」，断开/取消配对收于节点菜单「⋯」，「画质与线路偏好」与「覆盖同名冲突源」收于更多选项）；二维码/连接码/手动连接/图片识别收起至次级入口「找不到设备？」（移动端 `Sheet`、桌面 `Modal`，TV 右侧保留紧凑二维码卡与手动连接键），「允许已配对设备随时连接」后台开关置于空间底部（默认关闭），权限受限/隔离提示仅在出错或超时未发现设备时呈现。全平台宽设置容器（`>= 760px`）在右侧直接内嵌展示，已连接且容器宽 `>= 620px`（`@container lan-root (min-width: 620px)`）时呈「空间｜动作坞」双栏，独立打开时经 `<Sheet variant="dialog">` 在窄竖屏走底部弹层、`medium`/`expanded` 原地升级 `760px` 居中模态框（零卸载，见 [viewport-layout.md](viewport-layout.md)），设置搜索保留「连接 TV」「手机同步」「TV」「QR」同义词；同时在「视频源」管理页（[`SourceManager.tsx`](../../src/features/settings/SourceManager.tsx)）提供「局域网互传」、在无源引导页（[`SourceOnboarding.tsx`](../../src/app/startup/SourceOnboarding.tsx)）提供「局域网接收」快捷入口（桌面与移动端均可见），移动端「我的」顶栏「扫一扫」（[`TvQrSyncModal.tsx`](../../src/features/settings/TvQrSyncModal.tsx)）扫描 v2 局域网二维码时自动委派至「局域网互联」。
  跨设备「播放接力」（[`LanHandoffModal.tsx`](../../src/features/settings/LanHandoffModal.tsx)/[`TvHandoffModal.tsx`](../../src/tv/TvHandoffModal.tsx)）：标准版桌面在 [`FeedItemChrome.tsx`](../../src/features/feed/FeedItemChrome.tsx) 信息条、移动端在 [`FeedPlayerShellChrome.tsx`](../../src/features/feed/FeedPlayerShellChrome.tsx) 传入 [`PlaybackSettingsPanel.tsx`](../../src/features/feed/PlaybackSettingsPanel.tsx) 列表内同宽卡片（`.playback-handoff-btn`）、图文详情在 [`Posts.tsx`](../../src/features/posts/Posts.tsx) `PostDetail`，以及 Android TV 在 [`DetailPage.tsx`](../../src/tv/DetailPage.tsx)（`detail-actions`）与 [`PlayerPage.tsx`](../../src/tv/PlayerPage.tsx) 播放菜单均提供「投送到其他设备」入口（全端统一在离线示例源下隐藏），捕获 `{ sourceId, kind, id, title, ep, positionSecs }` 经 `lan_send_handoff` 投送；接收端在 [`App.tsx`](../../src/app/App.tsx)/[`TvApp.tsx`](../../src/tv/TvApp.tsx) 全局监听 `hg:lan-handoff` 并弹出「收到来自 {name} 的播放接力」提示，已安装目标源时点击「立即播放」先无竞态激活对应视频源再定位到指定剧集与秒数，未安装时提示「对方分享的视频源尚未安装」并提供「先去局域网互联接收视频源」直达入口。
  「视频源」的导入与订阅工具栏、「播放线路」的检测，以及扫码与配对操作沿用统一按钮；扫码保留深色取景背景。
  「视频源」批量管理与「订阅清单」共用同款复选框，保留原生复选语义和整行点击。选中待移除的源用危险色标记，
  选中待导入的订阅站点用普通强调色标记。
  「下载地址」与「查看日志保存位置」共用可键盘展开的折叠行，地址和路径仅在展开后显示。
  「发现新版本」将发布说明的标题、列表和常用行内格式渲染为应用内文本，不执行说明中的 HTML，也不改变「前往下载」入口。

- Android TV 浏览、详情与搜索界面契约：[`src/tv/HomePage.tsx`](../../src/tv/HomePage.tsx) 在片架上方渲染随聚焦卡片更新的 `.tv-spotlight` 焦点展示区，确保首行片架完整落于 720p/1080p/4K 首屏内；[`src/tv/LibraryCard.tsx`](../../src/tv/LibraryCard.tsx) 与 [`src/tv/ui.tsx`](../../src/tv/ui.tsx) 展示观看进度条（`.tv-card-progress`）与续播位置，[`src/tv/LibraryPage.tsx`](../../src/tv/LibraryPage.tsx) 空态提供「去首页看看」引导入口；[`src/tv/SearchPage.tsx`](../../src/tv/SearchPage.tsx) 在目录同步完成后隐藏同步徽章，仅在同步中或失败时展示进度/错误与「重试同步」；[`src/tv/DetailPage.tsx`](../../src/tv/DetailPage.tsx) 收敛操作行为「播放/继续观看」「收藏/取消收藏」「完整简介」（简介溢出时显示）「屏蔽标签」，选集格统一固定为 `5rem` 高并保持多行标题截断不撑高。
- 标准版首页未启用视频源时，[「导入视频源」](../../src/app/startup/SourceOnboarding.tsx)的导入区下方提供
  醒目的「导入遇到问题？」入口，打开项目的 GitHub Issues 列表；导入页和
  [「关于 HGhubX」](../../src/features/settings/Settings.tsx)均提供「加入 TG 反馈频道」。
  两个固定 HTTPS 地址均交由系统打开；打开失败时尝试复制相应地址，不改变导入、订阅或设置状态。
  [「关于 HGhubX」](../../src/features/settings/Settings.tsx)保留项目仓库入口。

## 列表连播

[连播决策](../../src/features/feed/useFeedAutoplay.tsx)只使用当前视频和过滤后列表的相邻条目，不循环、不拼接推荐、不主动请求新源。跨视频由视口的 `advanceAfterEnd` 复核相邻条目标识并直接定位，不留下可能覆盖手动选集或定时暂停的翻页动画，不受手动竖滑切集偏好影响，仍执行正常的内容门禁与历史续播。手势、待提交的程序滚动或播放代次失效时不叠加切换。首页临近末尾沿用原分页入口。

跨视频前最后 5 秒以媒体进度显示非阻塞提示，可取消本次切换。提示不使用独立倒计时推进列表；暂停、锁定、面板遮挡、纯净模式及「播完当前集」时不显示。

## 验证命令

```sh
pnpm build
pnpm test:smoke
pnpm test:api-loading
pnpm test:post-flicker
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

`test:smoke`（完整清单见 `scripts/test-smoke.mjs`）覆盖 `api-loading`、`channel-autoload-badges`、`home-refresh-toast`、`storage-migration`、`line-selection`、`diagnostic-copy`、`ui-feedback`、`home-controls`、`playback-lock`、`mobile-orientation`、`duo-layout`、`picture-enhancement`、`favorite-cache`、`cross-origin-redirect`、`error-boundary`、`ui-resilience`、各类滑切/复位/排序/作者/标签/评论回归、`account-sync`、`favorite-status-counts` 与 `i18n`。账号切换期间批量取消收藏的
fixture 位于 `scripts/test-account-sync-empty-state.mjs`；需要单独运行时可执行
`node scripts/test-account-sync-empty-state.mjs`。浏览器 fixture 使用 mock Tauri IPC 且阻断外部请求，
不能证明真实上游的正文结构或账号接口；真实接口变化需要另加网络隔离的 fixture 或手动验证。
`test:post-flicker` 是图文详情线路/代理事件的回归（issue #165）：浏览器 fixture，
mock IPC，本地 ffmpeg HLS 分片，不访问上游；需要 ffmpeg，归入播放诊断
（`pnpm test:playback --scenarios post-flicker`，CI 的 core 分片），不进 smoke。
账号切换 fixture 会挂起第一项取消收藏请求，切换账号后再释放，并检查没有发送第二项、没有向新账号
写入旧结果或弹出旧批次成功提示；该回归随 `pnpm test:smoke` 的 `account-sync` 套件运行。
