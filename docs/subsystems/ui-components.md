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

- 标准版共享语义组件和主题变量，主题与端形态差异在组件或样式层处理，不在页面硬编码颜色、复制组件外观。经典风格深色采用深邃冷曜石影院色调（纯实色页面舞台、冷灰阶表面与克制阴影），浅色采用清爽中性冷白工作室表面；主操作按钮禁用态（非 `aria-busy`）走不透明低对比度实体样式确保深浅色文字可读，经典开关隐藏拇指内装饰符号（Android 选用 Material 3 时仍保留 MD3 勾选图标与状态层），移动端悬浮底栏保持高不透明度防止下层封面角标透字。Android 经典默认与原生 Material 3 切换及 WebView 降级见[平台壳](platform-shells.md)。
- 海报卡片（[`MediaCard`](../../src/shared/ui/cards.tsx)）在经典风格下使用 14px 圆角（横版 12px）与 1px 内描边（`html:not(.theme-md3) .ios-poster-art::after`，不与 MD3 按压态层冲突），避免暗封面融入深黑背景；角标与评分收拢为同心 6px 圆角紧凑微标签，底部渐变压暗收窄并在桌面端提供克制的悬停微抬与封面微缩放（遵循 `prefers-reduced-motion`）；「我的」页收藏与观看历史卡片经 [`watchProgressRatio`](../../src/shared/model/favoriteProgress.ts) 在封面底边展示 3px 观看进度条。
- 详情面板（[`VideoDetailsPanel`](../../src/features/feed/VideoDetailsPanel.tsx)）顶部使用静态封面模糊氛围层（`<img>` + CSS `filter: blur()` + 渐隐遮罩至 `--detail-surface-bg`，不叠加实时视频 `backdrop-filter`，在 `prefers-reduced-transparency`/`prefers-contrast: more`/`forced-colors` 下隐藏），配高辨识度封面、评分/总集数徽章条与扁平创作者卡；选集面板（[`EpisodesPanel`](../../src/features/feed/Panels.tsx)）基于 `episodeDisplayTitle` 自动在数字紧凑网格（4–6 列）与双列宽卡（`<300px` 单列，展示编号与两行标题）间切换，并读取 `useHistory()` 标注「正在播放」与「已观看」状态。
- [快捷切源](../../src/features/settings/SourceQuickSwitcher.tsx)的当前源使用配对的 `bg-pc` / `text-on-pc`，名称、版本号和「使用中」标记均按选中容器配色，不依赖主色的透明度混合。
- 移动端窄屏多选项与操作按钮组优先使用等宽网格而非零散换行：设置与弹幕密度等 4–6 项单选复用 `.ios-option-grid`（`data-count` 12 列平衡排布，避免长文案截断和单颗孤儿按钮）；分类页快捷入口（`CollectionLinks`）按 `data-count` 对齐横向卡片节奏（5 项采用上 2 下 3 的 6 列平衡排布，不混排竖向半宽磁贴）；[`ErrorRecoveryActions`](../../src/shared/ui/ErrorRecoveryActions.tsx) 在非紧凑 `variant="overlay"` 卡片内自动铺开为对称双列网格（3 项时较宽的站点验证按钮占满整行），并与全宽主按钮对齐。设置分组内的二级子标题（`.ios-settings-subhead`）统一复用 `.ios-setting-icon` 与 36px 图标列对齐，移动端设置页滚动底部预留 `ScrollEdgeButtons` 避让空间。
- 桌面与移动端播放器控制条按语义分组并保持高度一致：桌面右侧依次为「流与弹幕 → 分隔线 → 音量与工具 → 分隔线 → 视口与全屏」；移动端全屏底栏右侧按「文字参数胶囊 → 圆形图标按钮」收拢并统一 38px 可见高度（触控热区保留 44px）。
- TV 是独立版，复用 [`TvModal`、`TvStatus`、`TvCard`、`TvCoverImg`](../../src/tv/ui.tsx) 和[遥控器焦点管理](../../src/tv/remote.ts)；不把触屏 `Sheet` 或普通网页下拉直接搬到 TV。
- 系统文件选择、窗口壳、首启协议与专用媒体手势控件可保留必要的原生语义和平台桥接。新增或修改例外时，须在对应子系统说明原因并验证相关交互。组件内部使用原生标签承载语义，不等于业务页面可以自行复制组件；既有专用菜单不按外观批量替换。
- 评审检查已选、禁用、加载、空态与错误；桌面检查键鼠，手机检查触控和窄屏，TV 检查遥控器。主题切换不丢对比度，可见文案和无障碍名称统一用语义 i18n。来源、权限、发送条件等业务规则仍由调用方负责。
- 查找旧表单选择控件可用 `rg -n '<(select|datalist)\b' src src-tauri`；审查自定义菜单、按钮或弹层还须核对其用途和焦点行为，不能只按标签判定。
