# UI 组件统一规范

所有用户可见的界面都先复用仓库已有组件。页面负责业务状态和内容组合，公共组件负责主题、尺寸、交互与无障碍语义。下表不是组件白名单；未列出的控件也须先在 `src/shared/ui/` 或对应子系统查找同类，再决定是否扩展，不在业务页面复制另一套。

## 按用途选组件

| 用途 | 首选实现与边界 |
| --- | --- |
| 操作按钮、图标按钮 | [`Button`](../../src/shared/ui/ios/controls.tsx)；用 `variant` 表示主操作、次操作、轻量操作或危险操作。图标复用 [`icons.tsx`](../../src/shared/ui/icons.tsx)，纯图标操作必须有可访问名称。 |
| 输入、表单与搜索 | [`Input`、`TextArea`、`Form`](../../src/shared/ui/ios/controls.tsx)；本地列表筛选复用 [`LocalSearchInput`](../../src/shared/ui/LocalSearchInput.tsx)，远程搜索沿用业务搜索入口。原生 `type=file` 可在组件内部保留给系统文件选择器。 |
| 选择、开关与筛选 | 单选字段用 [`SourceSelect`](../../src/shared/ui/SourceSelect.tsx)，桌面用锚定列表，手机默认用底部 `Sheet`。少量并列切换用 [`SegmentedControl`](../../src/shared/ui/ios/controls.tsx)，布尔设置用 [`Toggle`](../../src/shared/ui/ui.tsx)，视频排序复用 [`VideoSortMenu`](../../src/shared/ui/VideoSortMenu.tsx)。动作菜单与表单单选的语义不同；不新增原生 `<select>` 或自制单选弹层。 |
| 对话框、确认、抽屉与引导 | [`Modal`、`Sheet`、`GuideFrame`](../../src/shared/ui/ios/overlays.tsx) 承接焦点与返回栈；标题和确认复用 [`DialogHeader`、`ConfirmDialog`](../../src/shared/ui/ui.tsx)。打开时隔离底层，关闭时恢复有效焦点，`Escape` 与系统返回键优先关闭顶层，不穿透退页。 |
| 容器、卡片、封面与列表 | 普通面板用 [`Surface`](../../src/shared/ui/ios/controls.tsx)；内容卡片复用 [`MediaCard`、`RowCard`、`RankRow`](../../src/shared/ui/cards.tsx)，图片和头像复用 [`Img`、`Avatar`](../../src/shared/ui/ui.tsx)，横向列表与大网格分别复用 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx) 和 [`VirtualMediaGrid`](../../src/shared/ui/VirtualMediaGrid.tsx)。 |
| 加载、空态、错误、提示与进度 | [`Loader`](../../src/shared/ui/ios/effects.tsx) 或共享骨架屏负责加载；[`Empty`、`ToastHost`](../../src/shared/ui/ui.tsx) 负责空态和反馈；线路或站点恢复复用 [`ErrorRecoveryActions`](../../src/shared/ui/ErrorRecoveryActions.tsx)。播放器缓冲及传输进度沿用各自的 [`BufferingIndicator`](../../src/features/playback/BufferingIndicator.tsx) 和 [`SourceTransferProgressCard`](../../src/shared/ui/SourceTransferProgressCard.tsx)。 |
| 其他业务组合 | 标签、导航、媒体控制等优先复用现有同类组件，例如 [`ContentTags`](../../src/shared/ui/ContentTags.tsx) 与 [`TagBlockMenu`](../../src/shared/ui/TagBlockMenu.tsx)。跨功能复用的基础行为放入 `src/shared/ui/`，不反向依赖业务页面。 |

## 平台和评审规则

- 标准版共享语义组件和主题变量，主题与端形态差异在组件或样式层处理，不在页面硬编码颜色、复制组件外观。经典风格深色采用深邃冷曜石影院色调（纯实色页面舞台、冷灰阶表面与克制阴影），浅色采用清爽中性冷白工作室表面，沿用原有珊瑚红品牌强调色与 4 标签底栏架构；主操作按钮禁用态（非 `aria-busy`）走不透明低对比度实体样式确保深浅色文字可读，经典开关隐藏拇指内装饰符号（Android 选用 Material 3 时仍保留 MD3 勾选图标与状态层）；经典移动端悬浮底栏、顶部源切换胶囊、分类快捷胶囊与「我的」顶栏双联胶囊统一采用「通透冰晶」液态玻璃材质（非视频浏览页全平台启用低不透明度磨砂折射、斜向镜面光泽与双层顶底高光棱边，首页硬件视频流与拖拽态仍停用 `backdrop-filter` 改用高透烟熏玻璃底与双层棱边防视频回读发热）；非视频浏览页经典底栏支持双岛分离自动缩小（列表下滑或向下轻扫底栏时平滑收拢为左下当前页 52px 玻璃圆球与右下独立搜索玻璃圆球，上滑、回顶、点击圆球或键盘聚焦即刻弹回展开，Android MD3 与折叠屏 Duo 竖栏保持各自原生导航行为）。Android 经典默认与原生 Material 3 切换及 WebView 降级见[平台壳](platform-shells.md)。
- 海报卡片（[`MediaCard`](../../src/shared/ui/cards.tsx)）在经典风格下使用 14px 圆角（横版 12px）与 1px 内描边（`html:not(.theme-md3) .ios-poster-art::after`，不与 MD3 按压态层冲突），避免暗封面融入深黑背景；角标与评分收拢为 18px/19px 高度的 5px 圆角微标签（`原创`/`热播`/`新片` 在窄屏单行排布且留足 64px 右侧评分避让空间），底部渐变压暗收窄并在桌面端提供克制的悬停微抬与封面微缩放（遵循 `prefers-reduced-motion`）；「我的」页收藏与观看历史卡片经 [`watchProgressRatio`](../../src/shared/model/favoriteProgress.ts) 在封面底边展示 3px 观看进度条。
- 分类页（[`Category.tsx`](../../src/features/category/Category.tsx)、[`categoryOverview.ts`](../../src/features/category/categoryOverview.ts)）从已就绪的视频/推荐频道按轮询抽样混排至多 7 条非屏蔽条目（不少于 3 条且无额外请求）展示顶部 3D 层叠封面轮播主视觉（[`CategoryHeroCarousel.tsx`](../../src/features/category/CategoryHeroCarousel.tsx)，跨频道时在副标题前附 `--p-pc`/`--p-on-pc` 频道徽标并过滤同名标签，单频道回退不展示徽标，异步加载新频道时按卡片键保持当前焦点不跳回首张，自适应竖版/横版/方图比例，遵循 `prefers-reduced-motion`、`prefers-reduced-transparency` 与 `forced-colors`），下方各频道横轨在剔除轮播已展条目后仍剩余不少于 4 张时自动去重；快捷入口（`.ios-category-links`）与运行时 `api.categories()` 按归一化 `id`/`label` 去重，合并总项数不超过 8 项时直接收口进单一顶部快捷条（匹配对应频道图标）并隐藏重复的「全部分类」区块，超过 8 项时顶部保留声明快捷入口、「全部分类」仅展示未重复的溢出项；经典风格下快捷入口收敛为单行横向液态玻璃胶囊（桌面端居中排布，去重框图标盒与右侧箭头，MD3 仍保留原多列磁贴并补齐 7/9/11 奇数末项通栏），频道标题采用纯排版大字加右侧轻量「全部」链接；「我的」页移动端顶栏「扫码 / 设置」收拢入配对液态玻璃双联胶囊（`.ios-profile-action-capsule`，保留 44px 触控热区与 MD3 独立样式）。
- 详情面板（[`VideoDetailsPanel`](../../src/features/feed/VideoDetailsPanel.tsx)）顶部使用静态封面模糊氛围层（`<img>` + CSS `filter: blur()` + 渐隐遮罩至 `--detail-surface-bg`，不叠加实时视频 `backdrop-filter`，在 `prefers-reduced-transparency`/`prefers-contrast: more`/`forced-colors` 下隐藏），配高辨识度封面、评分/总集数徽章条与扁平创作者卡；选集面板（[`EpisodesPanel`](../../src/features/feed/Panels.tsx)）基于 `episodeDisplayTitle` 自动在数字紧凑网格（4–6 列）与双列宽卡（`<300px` 单列，展示编号与两行标题）间切换，并读取 `useHistory()` 标注「正在播放」与「已观看」状态。
- 「我的」页「继续观看」（[`Profile.tsx`](../../src/features/account/Profile.tsx)）在单条未看完记录时展示紧凑单卡，多条未看完记录（至多 8 条）复用 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx) 渲染横向续播轨；缩略图按作品封面实测宽高比动态切换竖版（54×72）、横版（104×58）或方图（64×64）并采用 `object-fit: cover` 铺满，消除固定竖框套用 `contain` 导致的封面压缩与留黑。页内横滑切标签（[`useTabSwipe`](../../src/shared/ui/hooks/useTabSwipe.ts)）与详情/选集弹层横滑（[`PanelSwipeArea`](../../src/features/feed/PanelSwipeArea.tsx)）在触控与指针起手阶段统一识别并让出 `data-tab-swipe-ignore`、专用横向条（`.scroll-x`、`.ios-shelf-rail`、`.ios-channel-tab-strip`、`.current-video-tags`）以及可横向溢出的嵌套容器（跳过 `.scroll-y`，不受自定义 `ignoreSelector` 覆盖），多源聚合搜索结果区的源筛选条（[`Search.tsx`](../../src/features/search/Search.tsx)）与 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx) 同时显式标记 `data-tab-swipe-ignore`，单卡与普通列表区仍保留横滑切标签；横向条不标记 `data-horizontal-scroll`，左缘右滑返回（[`useEdgeSwipeBack`](../../src/shared/ui/hooks/useEdgeSwipeBack.ts)）沿 `Element` 祖先链检查（兼容起手落在 `<svg>` 图标上），在 `scrollLeft === 0` 时保留左缘返回、已向右滚动时自动让给横向回滑。
- 桌面端侧栏（[`DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx)、[`desktop-chrome.css`](../../src/app/shell/desktop-chrome.css)）统一源选择、搜索入口与导航项为 12px 圆角与预留 1px 透明边框防选中抖动，主内容舞台（`.win-main`）加 1px `--ios-edge` 细描边分隔深黑底板（全屏与竖屏停靠态清零）；桌面播放器进度条（`.desktop-seek`）、弹出菜单与底幕对齐影院深黑底色与 `--p-accent` 进度色，移动端播控停靠条统一 14px 圆角与冷曜石半透底色（零实时视频 `backdrop-filter`）。
- [视频源图标徽标](../../src/shared/ui/SourceIconBadge.tsx)统一承载[顶部/侧栏切源胶囊](../../src/shared/ui/ActiveSourcePill.tsx)、[快捷切源](../../src/features/settings/SourceQuickSwitcher.tsx)与[视频源管理](../../src/features/settings/SourceManager.tsx)中的源图标展示：Rust 后端（[`icon.rs`](../../src-tauri/src/source/icon.rs)）仅按源自身声明的 `origins` 经严格安全网络与代理抓取网站图标（`apple-touch-icon` / `favicon.ico` / `<head>` `<link rel="icon">`，不携带 Cookie、校验图片魔数、单图上限 128 KB），本地持久化至 `sources/icons/`（有效 14 天、失败负缓存 24 小时，清理缓存时同步清空）并通过 `source_icons_cached` / `source_icon_get` 返回 `data:image/*`；无图标或离线源无缝回退 32px 圆角矩形首字徽标（`.source-switch-badge`，当前激活源走品牌强调色底，其余源按源 ID 哈希分配低饱和语义色），当前源行仍使用配对的 `bg-pc` / `text-on-pc`。
- 经典风格下设置页分组与桌面侧栏图标（`html:not(.theme-md3) .ios-setting-icon` 与 `.ios-settings-rail-item`）使用按 `data-settings-group` 区分的 8 组低饱和语义色圆角矩形徽标（32px / 26px，深浅双色均满足对比度要求，MD3 仍保留自身色调圆形图标）。设置页（[`Settings.tsx`](../../src/features/settings/Settings.tsx)、[`SettingsSection.tsx`](../../src/features/settings/SettingsSection.tsx)）按「基础体验 / 源与连接 / 数据与诊断 / 应用」4 个语义簇组织：经典风格下页面底板采用克制的多点环境微光渐变（深冷曜石与浅冷白双套），搭配悬浮磨砂玻璃顶栏（`.ios-settings-page.has-glass-header > .ios-subpage-header`，列表在其下方滚过并折射，返回钮配玻璃圆徽）、液态玻璃搜索框、同簇内嵌玻璃分组卡（`.ios-settings-cluster-card`，54px 单行右对齐摘要值）及桌面玻璃侧轨与详情面板（在 `prefers-reduced-transparency`、`prefers-contrast: more`、`forced-colors` 与不支持 `backdrop-filter` 环境自动降级为实底，MD3 继续保持各自独立 M3E 卡片与簇标题）；移动端单入口分组（「局域网互联」及无线路能力时的「视频源」）非搜索态支持单击直达管理面板，避免先展开再点的二次套壳；桌面侧栏按簇展示微标题与细分隔线，「播放」与「存储与诊断」长面板内按二级子标题（`.ios-settings-subhead`）分块，搜索设置时自动高亮并滚动定位首个命中行。
- 导航栈上限为 8 层；排行榜和设置独立栈保留根页及最近 7 层，普通标签根页在栈外。普通切换恢复目标栈，按 `/` 则明确回到搜索根页，不恢复上次打开的视频。
- 页面与主标签切换动效（[`App.tsx`](../../src/app/App.tsx)、[`ios.css`](../../src/styles/ios.css)、[`useEdgeSwipeBack.ts`](../../src/shared/ui/hooks/useEdgeSwipeBack.ts)）：底栏跟手横滑严格夹紧在 `[0, tabCount - 1]`，在首项（「首页」）向左或末项（「我的」）向右起手时不进入拖拽、不外溢移出屏幕且松手不误触重点击刷新/重置；点切非首页主标签按方向执行 210ms GPU 合成滑入与不透明离场视差（首页切入走 180ms 淡入），在渲染阶段单次提交转场状态并在动效期间暂停底栏与进/离场页内液态玻璃的实时 `backdrop-filter` 与重阴影（停稳即恢复），同时空闲预热可用主标签代码分块（不挂载、不发请求）并将最近访问标签的离屏热备窗口保持 45 秒以减少回切重排，切到「我的」时自动账号同步延后至进场动效后且跨源收藏桶独立缓存不随当前源观看历史变化重复解析；推入普通二级栈页时移动端执行 220ms 不透明纯位移滑入（轻边影），左缘跟手返回（`data-edge-swiping`）与非手势返回底层回位（200ms 纯位移视差）同样在移动期间暂停玻璃实时模糊；上述动效在 `prefers-reduced-motion: reduce` 下全部关闭。导航栈按目标桶独立维护（[`store.tsx`](../../src/shared/model/store.tsx) 的 `NAV_BUCKETS`：`home`/`search`/`category`/`profile` 及桌面侧栏 `ranks`/`settings`）：跨桶切换（例如从分类频道页或播放页切到设置、搜索、排行榜或「我的」再切回）保留原桶的栈页、二级筛选、已加载分页、横纵滚动位置及暂停挂起的播放现场（背景桶 `LayerBox` 标记 `data-nav-inactive` 并经 `PageCoveredContext` 暂停媒体解码与 `useAutoLoadMore` 自动续载，避免后台漏音或误翻页；左缘返回与进场透底通过 `findPreviousStackLayer` 跳过背景桶），仅在当前已处该桶二级页时再次点击同一导航项才回到该桶根页；从桌面侧栏根页（设置/排行榜）按返回或 `Escape` 回到之前所在主标签及其既有栈页；切源或同源更新时统一清空全部桶内的非设置栈页。
- 手机「我的 → 设置」使用独立的 220ms 滑入和滑出。经典风格在移动时保留玻璃的渐变底色与描边，暂时关闭顶栏、搜索框和分组卡的实时模糊与重阴影，停稳后恢复原样；减少动态效果时直接切换。普通返回立即出栈，原页面仅作为不可交互、对辅助技术隐藏的退场层，动画结束后卸载，300ms 超时兜底。退场期间阻止连点穿透，进场中途返回直接结束，左缘侧滑提交不再补播退场；中途切页、切源或重新打开时不复用旧退场层。内容偏好直达、其他栈页和桌面使用原来的转场。
- 在「我的」停留时空闲预载设置模块，不提前挂载或读取数据。手机端设置按 [页面可见状态](../../src/shared/model/pageVisibility.ts) 在进场完成后再空闲读取线路、配对、缓存、站点 Cookie 数量与日志状态；遮盖或离场取消待执行任务。首次展开「存储与诊断」才挂载正文，收起后保留；主动展开不等后台排队，复用在途读取。
- 移动端窄屏多选项与操作按钮组优先使用等宽网格而非零散换行：设置与弹幕密度等 4–6 项单选复用 `.ios-option-grid`（`data-count` 12 列平衡排布，避免长文案截断和单颗孤儿按钮）；分类页快捷入口（`CollectionLinks`）在经典模式走单行液态玻璃胶囊，在 MD3 模式按 `data-count` 对齐横向卡片节奏（5 项采用上 2 下 3 的 6 列平衡排布，不混排竖向半宽磁贴）；[`ErrorRecoveryActions`](../../src/shared/ui/ErrorRecoveryActions.tsx) 在非紧凑 `variant="overlay"` 卡片内自动铺开为对称双列网格（3 项时较宽的站点验证按钮占满整行），并与全宽主按钮对齐。设置分组内的二级子标题（`.ios-settings-subhead`）统一复用 `.ios-setting-icon` 与 36px 图标列对齐，移动端设置页滚动底部预留 `ScrollEdgeButtons` 避让空间。
- 桌面与移动端播放器控制条按语义分组并保持高度一致：桌面右侧依次为「流与弹幕 → 分隔线 → 音量与工具 → 分隔线 → 视口与全屏」；移动端全屏底栏右侧按「文字参数胶囊 → 圆形图标按钮」收拢并统一 38px 可见高度（触控热区保留 44px）。
- TV 是独立版，复用 [`TvModal`、`TvStatus`、`TvCard`、`TvCoverImg`](../../src/tv/ui.tsx) 和[遥控器焦点管理](../../src/tv/remote.ts)；不把触屏 `Sheet` 或普通网页下拉直接搬到 TV。
- 系统文件选择、窗口壳、首启协议与专用媒体手势控件可保留必要的原生语义和平台桥接。新增或修改例外时，须在对应子系统说明原因并验证相关交互。组件内部使用原生标签承载语义，不等于业务页面可以自行复制组件；既有专用菜单不按外观批量替换。
- 评审检查已选、禁用、加载、空态与错误；桌面检查键鼠，手机检查触控和窄屏，TV 检查遥控器。主题切换不丢对比度，可见文案和无障碍名称统一用语义 i18n。来源、权限、发送条件等业务规则仍由调用方负责。
- 查找旧表单选择控件可用 `rg -n '<(select|datalist)\b' src src-tauri`；审查自定义菜单、按钮或弹层还须核对其用途和焦点行为，不能只按标签判定。

### 媒体库入口

标准版不单列媒体库主导航，手机、桌面和 TV 使用同一服务管理逻辑。「我的」仅跳转，不再把连接表单挂在普通源设置中。已保存服务器可直接打开、编辑和删除；删除须确认。标准版复用公共表单、开关、列表和确认框，TV 保留独立遥控焦点区域。普通源收藏与媒体库是不同入口。

### 服务器浏览

「切换视频源」同时列出已保存服务器和普通视频源，支持添加与管理。未安装普通源时也能进入管理。标准版首页展示叠放轮播、观看记录和最新海报。「分类」复用 PosterCarousel、CollectionLinks、ChannelHeading、HorizontalShelf 和 MediaCard。分类快捷入口不依赖文件夹配图，各片架临近可视区才读取首批内容；目录内排序和筛选保持原始条目索引。图片不可用时显示占位图标，不阻止打开条目。电视端保留焦点导航和独立片库页。

### 服务器影片资料

沿用 PosterCarousel、HorizontalShelf 与 MediaCard。轮播和电影卡片打开资料，分集和续播优先播放，长按查看资料。详情失败可重试或继续播放；海报失败保留片名。刷新沿用原页面，不重建独立主题。

### 服务器资料补全

标准版桌面与手机在影片详情「补全资料」中导入 NFO 或使用 TMDB 只读访问令牌查询；有编号时不发片名，否则需片名和年份。自动补全只在本次连接打开详情时查询，不批量发送片库。WebDAV 文件无海报也可进入详情，优先读取同名 NFO。普通目录仍直接打开，季、分集和续播长按或右键查看资料。

[资料合并](../../src/features/library/metadata.ts)保留服务器已知字段，缺项依次取 NFO、TMDB；WebDAV 的文件名推断最低优先。图片先用服务器，缺图时使用 TMDB 备选。补全结果仅用于显示，卡片动作仍使用原条目。缓存按不透明条目标识隔离，至多 64 个，海报合计最多 12 Mi 字符，刷新和切换连接清理。独立电视版仍使用遥控器目录与直放入口。

详情原名、评分和类型在海报外换行，目录卡片同时显示集号与续播时间；服务器页复用主标签的底栏和折叠侧栏避让。播放不等待资料补全。

从已保存服务器管理页添加临时连接后，直接显示该连接的目录与名称，不覆盖当前选源；离开该页时释放临时连接并回到已保存服务器。补全后的标题、评分和缺图回退同步到轮播与片架，目录筛选兼容原文件名。「补全资料」页底展示 [TMDB 署名和官方标志](https://www.themoviedb.org/about/logos-attribution)。

未识别集号且没有 NFO 类型的 WebDAV 视频可在「补全资料」里切换「电影」和「分集」，切换时不沿用另一类型的编号。取消收藏后仍可在详情内继续查看或恢复收藏，关闭详情再刷新列表。首次勾选自动补全并提交后，查询中可停止；此时关闭详情也撤销尚未确认的自动补全。
