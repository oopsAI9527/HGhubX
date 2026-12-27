# 构建与发布

## 责任与边界

构建子系统负责前端打包、Tauri 桌面/移动构建、CI 门禁、版本字段同步、平台产物命名和 release
workflow。它不负责产品功能；签名与产物上传由受保护的 GitHub Actions release workflow 执行，维护者明确要求发布时可由 agent 直接推送对应 tag 触发。

平台签名密钥、审批白名单与发布通知凭据只在 GitHub Actions secrets 中存在（Android keystore `ANDROID_KEY_*`、桌面更新私钥 `TAURI_SIGNING_PRIVATE_KEY`、官方语言包签名私钥 `I18N_PACKS_SIGNING_PRIVATE_KEY`、受信任外部 CI 白名单 `CI_TRUSTED_ACTORS` 与可选审批令牌 `CI_APPROVER_TOKEN`、Telegram 通知 `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`），不应进入仓库或本机脚本输出；iOS 未签名包与 macOS ad-hoc 签名无需私钥。

## 事实来源

- 前端脚本与版本：[`package.json`](../../package.json)（`build` 调用 [`scripts/typecheck.mjs`](../../scripts/typecheck.mjs) 并行检查全部三份 `tsconfig` 后执行 `vite build`，另提供 `build:web` 仅执行 `vite build`）、[`vite.config.ts`](../../vite.config.ts)、
  [`tsconfig.json`](../../tsconfig.json)、[`tsconfig.node.json`](../../tsconfig.node.json)、
  [`tsconfig.tests.json`](../../tsconfig.tests.json)、[`scripts/tauri-before-build.mjs`](../../scripts/tauri-before-build.mjs)（按 `HGHUBX_SKIP_TYPECHECK`、`HGHUBX_SKIP_IOS_ICONS` 与 `TAURI_ENV_PLATFORM` 调度前端构建与移动端图标/启动屏脚本）。
- Tauri 配置：[`src-tauri/tauri.conf.json`](../../src-tauri/tauri.conf.json) 的
  `beforeBuildCommand`（`node scripts/tauri-before-build.mjs`）、`bundle`、`bundle.android.versionCode`；
  [`tauri.windows.conf.json`](../../src-tauri/tauri.windows.conf.json)（Windows 文件关联、自托管 [`installer.nsi`](../../src-tauri/nsis/installer.nsi) 模板、NSIS 安装/卸载双端品牌图标与 2× HiDPI 侧栏/顶栏图、三语 `customLanguageFiles` 与 [`updater-guard.nsh`](../../src-tauri/nsis/updater-guard.nsh) 钩子）、
  [`tauri.macos.conf.json`](../../src-tauri/tauri.macos.conf.json)、
  [`tauri.linux.conf.json`](../../src-tauri/tauri.linux.conf.json)、
  [`tauri.ios.conf.json`](../../src-tauri/tauri.ios.conf.json)、
  [`Info.ios.plist`](../../src-tauri/Info.ios.plist)（`127.0.0.1` HTTP 例外与 `NSAllowsLocalNetworking`、相机与本地网络权限描述、`hghubx://` 深链）、
  [`tauri.tv.conf.json`](../../src-tauri/tauri.tv.conf.json)。
- Rust 版本与构建配置：[`src-tauri/Cargo.toml`](../../src-tauri/Cargo.toml) 的 `[package].version`、
  `custom-protocol` feature、`[profile.release]`（全局维持 `lto = true`、`codegen-units = 1`、`opt-level = "z"`、`panic = "abort"`、`strip = true` 以控制正式安装包体积，仅对 8 个无条件引入的纯 CPU 计算热点依赖 `rquickjs-sys`、`dom_query`、`html5ever`、`serde_json`、`flate2`、`miniz_oxide`、`aes`、`ring` 配置 `[profile.release.package.<crate>] opt-level = 3`）、`reqwest` 精简为 `gzip`（移除 `brotli`/`charset`）及复用 `ring::digest::SHA256`（移除运行期 `sha2`）；[`src-tauri/Cargo.lock`](../../src-tauri/Cargo.lock) 的 `hghubx` 包。
- CI 与 CD 拆分工作流（+ 公共 Composite Actions）：
  - 公共环境动作：`.github/actions/setup-node-pnpm`、`.github/actions/install-webkitgtk`（支持 `cache-key`、可选回退 `restore-keys` 与 `cache-read-only`）、`.github/actions/setup-ffmpeg-chrome`、`.github/actions/setup-android-sdk`（内置 Gradle 缓存 `cache-gradle`/`gradle-cache-key`/`gradle-restore-keys`/`cache-read-only`，缓存 `~/.gradle/caches` 与 `~/.gradle/wrapper`，并按已安装组件检查跳过多余的 `sdkmanager --install`）、`.github/actions/setup-ios-project`，供 `ci.yml`、`release.yml`、`tv.yml`、`tv-release.yml` 4 个工作流统一复用。
  - 标准版 CI：[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)（名称 `CI`），负责标准版日常校验（`changes`、`frontend`、`rust`、`smoke`、`playback` 矩阵）以及每周定时/手动 `mode=audit` 的依赖安全审计（`audit` job，运行 `pnpm audit --audit-level=high` 与 `cargo audit --file src-tauri/Cargo.lock`，不阻塞日常 PR）；除 `i18n/**` 外，纯文档修改（`docs/**`、根目录 `*.md`、`.github/pull_request_template.md`）经 `paths-ignore` 不触发 CI；纯语言包变更（`i18n/**`，可伴随文档修改，由 `changes` 输出 `non_app_only`）仅运行 `frontend`（含 `check-i18n`、`check-i18n-packs`、文档链接、纯壳与预算检查），跳过 `rust`/`smoke`/`playback`。
  - 外部 PR 白名单 CI 审批：[`.github/workflows/approve-trusted-ci.yml`](../../.github/workflows/approve-trusted-ci.yml)（名称 `Approve Trusted CI`，`pull_request_target`，权限仅 `actions: write` 与 `pull-requests: read`，不检出任何 PR 代码），配合仓库 `all_external_contributors` 审批策略运行：仅对外部 fork PR 启动，从私有 Repository Secret `CI_TRUSTED_ACTORS` 读取受信任 GitHub 用户名单（绝不在仓库文档或公开日志中暴露名单）；要求 PR 作者与本次触发者均在白名单内（或触发者为仓库所有者），并拦截任何修改 `.github/workflows/` 或 `.github/actions/` 的 PR，通过后调用 Actions Approve API（默认 `GITHUB_TOKEN`，如受限可配置最小权限 `CI_APPROVER_TOKEN`）自动放行当前 `head_sha` 的待审批 `pull_request` 工作流。
  - 语言包 PR 门禁：[`.github/workflows/i18n-packs-check.yml`](../../.github/workflows/i18n-packs-check.yml)（名称 `i18n Packs Check`，权限仅 `contents: read`，经 `paths-ignore` 忽略纯文档修改，其余 PR 含 `i18n/**` 照常触发），对触及 `i18n/packs/**` 的 PR 实施三层不可信隔离：层 1 仅靠 `git diff --name-only` 阻断夹带 `i18n/packs/<locale>.json` 之外路径或触碰官方基准模板 `i18n/packs/zh-CN.json` 的外部翻译 PR（维护者或 `i18n-infra` 标签基建 PR 例外；当维护者/`i18n-infra` PR 同时修改 `src/` 或 `i18n/packs/zh-CN.json` 时交由 `CI / Frontend build` 基于 PR head 最新语义键与模板统一校验）；层 2 仅检出受信任 `github.base_ref` 安装依赖并经 `git show` 导出待检语言包至临时目录，绝不执行 PR 分支代码或锁文件；层 3 调用 [`scripts/check-i18n-packs.mjs`](../../scripts/check-i18n-packs.mjs)（输出维护者 30 秒审阅卡到 `GITHUB_STEP_SUMMARY`）与 [`scripts/check-shell-purity.mjs`](../../scripts/check-shell-purity.mjs)。
  - 语言包滚动发布：[`.github/workflows/i18n-packs-publish.yml`](../../.github/workflows/i18n-packs-publish.yml)（名称 `Publish i18n Packs`，`environment: i18n-packs-publish`，权限 `contents: write`），在 `main` 合并语言包/前端文案改动或手动 `workflow_dispatch`（支持 `force: true`）时调用 [`scripts/build-i18n-registry.mjs`](../../scripts/build-i18n-registry.mjs) 构建 v2 语义键产物——内容寻址 `<locale>.v2.<sha8>.json`（跳过基准模板 `zh-CN.json`）、`registry.v2.json`（`hghubx-i18n-registry/v2`）、可选 Ed25519 签名 `registry.v2.json.sig`、`template.v2.json`（附简中基准与英文参考）与 `SHA256SUMS.v2.txt`；规范化摘要未变化时跳过上传；滚动更新预发布 Release `i18n-packs`（`--prerelease --latest=false`，首次创建后永不移动 Git tag），强制先上传不可变 v2 包文件再更新 `registry.v2.json(.sig)`，并仅按 ≥ 24 小时 TTL 清理过期 v2 旧哈希资产（不触碰共存的历史 v1 资产以保障旧客户端平滑兼容）。
  - 标准版 CD：[`.github/workflows/release.yml`](../../.github/workflows/release.yml)（名称 `Release`），先执行 `preflight`（版本号格式、`node scripts/typecheck.mjs`、`check-i18n`、`check-doc-links` 与发布说明提示），再以 `HGHUBX_SKIP_TYPECHECK=1`（沿用 `src-tauri/Cargo.toml` `[profile.release]` 的 `lto = true`、`codegen-units = 1`、`opt-level = "z"`）并行执行 6 平台构建（`windows`、`android` 三 ABI 并行矩阵、`macos` 单 runner 依次构建并分架构打包双架构、`ios`、`linux`、`harmonyos`），按需执行 `verify-desktop-update` / `sign-desktop-update` 桌面更新签名校验，最后进入 `release`（具备 `contents: write`、`id-token: write`、`attestations: write` 权限，按 `pattern: '@(windows|android-*|macos|ios|linux|harmonyos|signed-desktop-update)'` 与 `merge-multiple: true` 汇合最终产物，产出并自检 `SHA256SUMS.txt` 并经 `actions/attest-build-provenance` 生成 SLSA 构建溯源证明）。
  - TV 版 CI：[`.github/workflows/tv.yml`](../../.github/workflows/tv.yml)（名称 `TV CI`），负责 TV 版按路径过滤的构建、遥控器验收与 TV 回归检查（`acceptance`，依次运行 `scripts/test-tv-remote.mjs` 与 `scripts/test-tv-fixes.mjs`）。
  - TV 版 CD：[`.github/workflows/tv-release.yml`](../../.github/workflows/tv-release.yml)（名称 `TV Release`），先执行 `preflight` 校验 TV 版本号、`node scripts/typecheck.mjs`、字典与文档，再以三 ABI 并行矩阵执行 `package`（启用 Gradle 缓存、`HGHUBX_SKIP_TYPECHECK=1` 与 `android-tv-<abi>` 独立上传）并进入 `release`（按 `pattern: 'android-tv-*'` + `merge-multiple: true` 汇合产物，产出并自检 `SHA256SUMS.txt` 与 SLSA 构建溯源证明，`--latest=false` 不抢占仓库 `Latest` 徽章）。
  - 发布通知：[`.github/workflows/telegram-release.yml`](../../.github/workflows/telegram-release.yml) 与 [`scripts/telegram-release.py`](../../scripts/telegram-release.py)（名称 `发布到 Telegram 群`，显式声明最小权限 `contents: read`、15 分钟超时与全局串行 `concurrency: telegram-release` 防止标准版与 TV 版消息穿插），内置非预发布与 `v*`/`tv-v*` 正式标签守卫（自动跳过 `i18n-packs` 等预发布或非语义化应用标签，防误群发 `.json`），标准版与 TV 版用 `GITHUB_TOKEN` 创建 Release 后不会触发下游发布事件，因此仅首次正式发布成功后直接调用此工作流，覆盖已有版本不重发。保留外部 `release.published` 和手动补发（支持 `dry_run` 预演，部分失败见[定向补发](#telegram-通知部分失败)）。发送前验证 `@HGhubXbot` 和 HGhubX 交流群（群改名需同步更新校验），绝不向频道投递；不读取机器人更新。下载失败或只有校验清单时终止发送。工作流读取 `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`，将说明转为结构化 Telegram HTML（裁剪 `## 验证` 段、`<blockquote>` 导语、可折叠安装提示与 GitHub Release 内联按钮），过滤更新器内部文件（`*.sig`/`latest.json`/`*.app.tar.gz`）后按平台分组（移动端 / 桌面端 / Android TV）并以每批最多 10 个文件、合批不超过 38 MiB（单个超过 38 MiB 且不超过 49 MiB 的文件单独发送） 的分批规则上传（单文件批自动走 `sendDocument`，文档媒体组说明挂于末项，失败即脱敏报错并退出非零）。
- 安全与贡献规范：[`SECURITY.md`](../../SECURITY.md)（安全支持版本、私密漏洞报告渠道、核心信任边界、语言包五层防护与 `SHA256SUMS.txt`/SLSA 产物校验说明）、[`CONTRIBUTING.md`](../../CONTRIBUTING.md)（本地开发与门禁命令、语言包翻译入口、提交流程与核心不可协商红线）、[`.github/CODEOWNERS`](../../.github/CODEOWNERS)（`/i18n/ @zxsos`）。
- 版本/纯壳/预算/更新门禁：[`scripts/set-version.mjs`](../../scripts/set-version.mjs)（支持 `--target standard|tv`）、
  [`scripts/check-version-sync.mjs`](../../scripts/check-version-sync.mjs)（支持 `--target all|standard|tv`）、
  [`scripts/check-i18n.mjs`](../../scripts/check-i18n.mjs)（覆盖标准版与 `src/tv/` 全部 `tr()`/`N_()` 语义键提取，强校验与统一基准模板 `i18n/packs/zh-CN.json` 1:1 对齐及 `zh-TW`/`en` 占位符一致；`zh-TW`/`en` 缺词仅输出非阻断告警）、
  [`scripts/check-i18n-packs.mjs`](../../scripts/check-i18n-packs.mjs)（`i18n/packs/*.json` Schema、防投毒/换皮与覆盖率门禁 + 维护者审阅卡）、
  [`scripts/i18n-pack.mjs`](../../scripts/i18n-pack.mjs)（译者零 Rust 本地 CLI：`pnpm i18n:init|sync|apply|format|check|preview`）、
  [`scripts/build-i18n-registry.mjs`](../../scripts/build-i18n-registry.mjs)（官方语言包产物构建、`--keygen` 与 Ed25519 签名）、
  [`scripts/check-doc-links.mjs`](../../scripts/check-doc-links.mjs)（含 `i18n/` 文档）、
  [`scripts/check-shell-purity.mjs`](../../scripts/check-shell-purity.mjs)（含 `i18n/` 扫描）、
  [`scripts/check-apple-workflows.mjs`](../../scripts/check-apple-workflows.mjs)（校验 `release.yml` 的单 runner `macos` 约束与 `ios` Xcode 27 隔离契约）、
  [`scripts/check-size-budgets.mjs`](../../scripts/check-size-budgets.mjs)、
  [`tools/size-budgets.json`](../../tools/size-budgets.json)、
  [`scripts/desktop-updater-release.mjs`](../../scripts/desktop-updater-release.mjs)、
  [`scripts/pack-source.mjs`](../../scripts/pack-source.mjs)（视频源插件打包与 Ed25519 签名工具）。
- iOS/TV/HarmonyOS 打包：[`scripts/select-xcode-27.sh`](../../scripts/select-xcode-27.sh)、[`scripts/build-ios-unsigned.sh`](../../scripts/build-ios-unsigned.sh)（向 `tauri ios build` 传入 `HGHUBX_SKIP_IOS_ICONS=1` 避免重复生成/同步图标）、
  [`scripts/build-android-tv.mjs`](../../scripts/build-android-tv.mjs)（含 `--android-init` / `--android-build` 临时覆盖与自动清理，并支持 `HGHUBX_SKIP_TYPECHECK=1` 切用 `build:web`）、
  [`scripts/patch-android-tv.mjs`](../../scripts/patch-android-tv.mjs)、[`scripts/patch-tv-apk.py`](../../scripts/patch-tv-apk.py)、
  [`scripts/patch-ohos-cargo.mjs`](../../scripts/patch-ohos-cargo.mjs) 与 [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs)（仅在 HarmonyOS CI job 临时切换 OpenHarmony Tauri 依赖、能力配置并注入分享桥接）；图标/启动屏：
  `generate-ios-icons.mjs`、`sync-ios-icons.mjs`、`patch-ios-splash.mjs`、
  `sync-android-icons.mjs`（同步 `src-tauri/icons/android/` 含 Android 13+ Material You 单色自适应图层 `drawable/ic_launcher_monochrome.xml` 与 `mipmap-anydpi-v26/ic_launcher*.xml`）、`patch-android-splash.mjs`。
- 本地入口：[`Makefile`](../../Makefile) 的 `check`、`test-rust`、`test-web`、`test-tv`、`test-smoke`、
  `i18n`、`docs`、`budget`、`release-check`、`purity`、`workflows`。

## 主运行时路径

1. 安装依赖用 `pnpm install --frozen-lockfile`（CI 全部如此）。`pnpm build` 通过 `node scripts/typecheck.mjs` 并行执行
   `tsconfig.json`（`--noEmit`）、`tsconfig.node.json`、`tsconfig.tests.json` 三次 TypeScript 检查（任一失败时汇总完整诊断并以非零状态退出），再执行 `vite build`；`package.json` 另提供 `build:web`（仅运行 `vite build`），供前置已校验类型的 CI/Tauri 构建复用。`vite.config.ts` 标准版从
   `package.json`、TV 版（`VITE_APP_EDITION=tv`）从 `src-tauri/tauri.tv.conf.json` 注入 `__APP_VERSION__`，避免界面版本写死；Rust 诊断日志（`playback_log.rs`、`net_diag.rs`）支持在 TV 编译期通过 `HGHUBX_APP_VERSION` 覆盖 `CARGO_PKG_VERSION`，避免前后端日志版本分裂。
   标准版 Vite 构建目标是 `["chrome66","safari14.1"]`，保留 ESM 分包与 `hls` 独立块，全端统一保持 `cssCodeSplit: false` 产出单主样式表（本地 WebView 资产无网络分包收益，避免按路由重复输出级联层脚手架与异步 `<link>` 顺序漂移，且路由拆分 CSS 会在进入设置页等冷路由时并发向 `<head>` 插入多份 `<link rel="stylesheet">` 并重排已激活样式表，引发 Android 12 / MIUI 13 旧版 WebView 闪退），并通过 `standardCssLayerPlugin()` 将全部未分层共享/功能样式表（`ios.css`、`scroll-edge-buttons.css`、`source-transfer-progress.css` 及各功能页样式表）包入 `@layer components`（统一声明 `@layer properties, theme, base, components, utilities;`），将 Android 专属 `html.theme-dynamic` 样式收口进独立 MD3 样式表（非 Android 与经典模式零加载）。同时显式关闭 `build.modulePreload.polyfill`（避免 Safari/iOS < 17 与旧版 WebKitGTK 等不支持原生 `<link rel="modulepreload">` 的 WebView 通过无 `.catch()` 的 `fetch()` 预加载分包而被生产 `connect-src` CSP 拦截触发冷启动 `TypeError`，同时不放宽 CSP），并在构建期通过 `vite.config.ts` 插件裁剪未引用的 TV 专属 i18n 键（保留 `i18n/packs/*.json` 单一事实来源不变），将 `src/styles/ios-duo.css` 抽离为仅在双屏形态激活（`layout.active`）时按需挂载的独立 CSS 资产（`assets/ios-duo-*.css` / `assets/ios-duo-legacy-*.css`），将 `src/styles/md3-*.css` 抽离为仅标准 Android MD3 模式挂载的独立 CSS 资产（`assets/md3-*.css` / `assets/md3-legacy-*.css`）；TV 版（`VITE_APP_EDITION=tv`）下探至 Android 7.1 系统 WebView（`chrome52`，CSS 目标 `chrome52`，`rollupOptions.output` 采用 `format: "iife"` + `inlineDynamicImports: true`，并由 `tvClassicScriptPlugin` 在构建后将入口 `<script type="module">` 改写为经典 `<script defer>`、移除 `modulepreload`，同时配合 [`scripts/patch-tv-apk.py`](../../scripts/patch-tv-apk.py) 在打包后将 `libhghubx_lib.so` 内嵌 Tauri IPC 引导脚本的对象展开语法等长改写为 ES5 `Object.assign`），且在生产构建中通过 `tvBundleSlimPlugin` 与 `editionI18nPrunePlugin` 剔除 TV 不可达模块（`SuperResolutionCanvas`、`AmbientGlow`、`balanceVolume`、`DesktopChrome`、`DesktopWindowBar`、`layoutDiagnostics`）、裁剪标准版专属 i18n 键，并将 `hls.min.js`（完整版以支持 `#EXT-X-MEDIA:TYPE=AUDIO` 独立音轨，经 esbuild 编译至 `chrome52`）与 `zh-TW`/`en` 语言包产出为独立经典 `<script>` 资产（遵循 `script-src 'self'`，不依赖会被生产 `connect-src` CSP 拦截的 `fetch()`）；两端 Worker 统一使用 `format: "iife"`（兼容无 module worker 的 Chromium 60–79），保持 `cssMinify:false`、
   `sourcemap:false`（`frontendDist: "../dist"` 会将构建目录全量打包进各平台安装包且不剥离 `.map` 文件，保持 `sourcemap: false` 以避免源码映射泄露与体积膨胀）；
   并通过别名将 `hls.js` 映射到按需懒加载的完整构建 `hls.js/dist/hls.mjs`（保留独立音轨控制器，TV 生产包改走经典 `<script>` 延迟加载 `assets/hls.*.min.js`），配合 `balanceVolume.ts` 去静态导入、`LaunchAnimation.tsx` 懒加载 `UsageAgreement`、`App.tsx`/`AcceptedApp.tsx` 按需门控 `AppUpdatePrompt`/`SourceImportPrompt`/`QuickLanguageBar`、`Settings.tsx`/`SourceManager.tsx` 懒加载 `LanInterconnect` 与 `UsageAgreementText`、`DesktopWindowBar.tsx` 与 `store.tsx` 解耦及 `cn.ts` 仅保留 `clsx`（tree-shake 掉 `tailwind-merge`）以显著压缩首帧入口体积。
   `scripts/legacy-css.ts`（enforce:post）在 generateBundle 阶段按版本分轨输出：标准版为主样式表、`md3` 与 `ios-duo` 各生成一对资产——**现代轨**（目标 `Chrome >= 111 / Safari >= 16.2`，保留原生 `@layer` 与 `content-visibility` 优化，零 `:not(#\#)` 权重包装、不拼接 `legacy-webview.css`、仅由 lightningcss 压缩）与**旧引擎轨**（目标 `Chrome >= 66 / Safari >= 13`，将 Tailwind v4 的 `@layer properties` 折叠进 `@layer theme` 保持 4 层深度，剔除会触发 Chromium 85–110 Blink `DisplayLock` `SIGTRAP` 崩溃的 `content-visibility: hidden/auto` 及配套 `contain-intrinsic-*`，补齐 `dvh`/`color-mix` 回退、展开 `@layer` 为 `:not(#\#)`，主样式表额外追加 `src/styles/legacy-webview.css`，并导出 `measureMainCssCascadeLayers`/`buildCascadeLayerPadScaffold` 供 `androidMd3CssAssetPlugins()` 对齐独立 `assets/md3-legacy-*.css` 的层级深度），并在打包产物 `dist/index.html` 中用极小同步启动脚本检测 `CSSLayerBlockRule`、`100dvh`、`color-mix()` 与 `translate` 能力后写入对应 `<link rel="stylesheet">`（同时缓存 `window.__HG_MODERN_CSS__` 供 `runtimeDiagnostics.ts` 为 `md3`/`ios-duo` 选择同轨资产，并保留 `<noscript>` 旧轨回退；不放宽 CSP）；TV 版维持单样式表 `Chrome >= 52` 降级处理（追加精简 `TV_COMPATIBILITY_CSS`，避免在旧版 WebView 下输出 `#rrggbbaa`/`#rgba` 并自动补齐 `grid-gap` 回退）。Tailwind 插件以 `optimize:false` 运行，避免其内置优化先吃掉需要降级的语法。TV 构建脚本
   `build-android-tv.mjs` 默认复用 `pnpm build`，设置 `HGHUBX_SKIP_TYPECHECK=1` 时自动切用 `pnpm run build:web`（仍注入 `VITE_APP_EDITION=tv` 与 `HGHUBX_APP_VERSION`），自动获得同一条兼容链，且本地 `pnpm android:tv:init` /
   `pnpm android:tv:build` 会在执行前后自动覆盖并清理 `.gitignore` 中的临时 `src-tauri/tauri.android.conf.json`。
2. Tauri 构建的 `beforeBuildCommand` 为 `node scripts/tauri-before-build.mjs`：
   - 前端构建：设置 `HGHUBX_SKIP_TYPECHECK=1` 时调用 `pnpm run build:web`，否则调用完整 `pnpm run build`（确保本地 `pnpm tauri build` 始终执行类型检查）。
   - 移动端资源钩子：按 `TAURI_ENV_PLATFORM` 分流——`windows`、`macos`/`darwin`、`linux` 桌面平台跳过全部移动端图标与启动屏脚本；`android` 仅执行 `sync-android-icons.mjs` 与 `patch-android-splash.mjs`（同时写入 `proguard-hghubx.pro` keep 规则、`build.gradle.kts` 的 `localeFilters`、`isShrinkResources = true`、`useLegacyPackaging = true`、`META-INF` 排除，以及在 `compile*Kotlin` 之前运行的 `patchWryWebViewClient`、`patchWryPermissions` 与 `patchWryRenderProcessGone` 任务以修补 `wry` 生成的 `RustWebViewClient.kt` 多线程拦截安全、WebView 渲染进程崩溃/OOM 恢复（配合 `WryActivity.kt` `isChangingConfigurations()` 保留 Rust 侧窗口属性重建 `RustWebView`）与 `WryActivity.kt`/`RustWebChromeClient.kt` 并发权限安全）；`ios` 仅执行 `generate-ios-icons.mjs` 与 `sync-ios-icons.mjs`（设置 `HGHUBX_SKIP_IOS_ICONS=1` 时跳过；iOS 启动屏补丁由 `scripts/build-ios-unsigned.sh` 执行）；未设置或未知平台值时回退运行全部 4 个脚本以保持向后兼容（设置 `HGHUBX_SKIP_IOS_ICONS=1` 时跳过 iOS 图标脚本）。
   随后打包 `dist`。桌面入口为 `pnpm tauri build`；开发为 `pnpm tauri dev`。
3. `make check` 等价于 `test-rust` + `test-web` + `i18n` + `docs` + `budget` + `release-check` + `purity` + `workflows`：
   `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check -l`（告警模式，不阻断）、
   `cargo check --manifest-path src-tauri/Cargo.toml --all-targets`、
   `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets`、
   `cargo test --manifest-path src-tauri/Cargo.toml --lib`、
   `pnpm exec tsc -p sdk/source-plugin/v1/tsconfig.json`、`pnpm build`、
   `node scripts/check-i18n.mjs`、`node scripts/check-doc-links.mjs`、
   `node scripts/check-size-budgets.mjs`、`node scripts/check-version-sync.mjs`、
   `node scripts/check-shell-purity.mjs`、`node scripts/check-apple-workflows.mjs`。它**不包含**
   `pnpm test:smoke` 与 TV 验收；smoke 由 CI 的独立 job 和 `make test-smoke` 执行。
4. 标准版 CI 日常校验（`ci.yml`，`pull_request`、推送 `main`、每周一 `03:00 UTC` 定时审计或手动 `mode=ci|playback|audit`）：
   - `frontend`：Node 22、pnpm 12、版本字段检查（同时校验标准版与 TV 版）、i18n 源键与官方包检查（`check-i18n.mjs`，官方包缺词仅作非阻断告警）、语言包静态安全与覆盖率检查（`check-i18n-packs.mjs --no-summary`）、文档链接、纯壳边界守卫（`check-shell-purity.mjs`，覆盖 `i18n/`）、Apple 工作流与 Xcode 27 选择器检查（`check-apple-workflows.mjs`）、标准版 `pnpm build`、源插件 SDK 类型声明检查（`pnpm exec tsc -p sdk/source-plugin/v1/tsconfig.json`）、尺寸预算。
   - `rust`：Linux 系统依赖、`cargo fmt -- --check -l`（普通日志提示模式，不发 PR `::warning::` 注解，避免在独立格式化与预算重算 PR 前误阻断历史紧凑排版文件）、`cargo check --all-targets`、`cargo clippy --all-targets`（默认告警模式保留 `clippy::correctness` deny）、`cargo test --lib`。
   - `smoke`：安装 Chromium，以 `matrix.shard`（`1/4`、`2/4`、`3/4`、`4/4`，`fail-fast: false`）按耗时权重均衡并行运行 `pnpm test:smoke --shard "${{ matrix.shard }}"`（覆盖全部 35 项无需 FFmpeg 的离线浏览器常驻回归，包括迁自 `playback` 的 `test-ios-native-media.mjs`、`test-inplace-search-back.mjs`、`test-network-settings.mjs`，以及 `test-error-boundary.mjs`、`test-ui-resilience.mjs` 等；本地无参 `pnpm test:smoke` 仍运行全量）。
   - `playback`：优先使用运行器的 FFmpeg 和浏览器；需要安装 FFmpeg 时沿用维护者指定的清华源
     `https://mirrors.tuna.tsinghua.edu.cn/ubuntu/`，失败不自动换源。单次工作流并行执行 `core`（`seek,legacy,lifecycle,gesture,fullscreen-identity,portrait-fit,ambient`）与 `extended`（`proxy,post-flicker,episode-toast,balance-volume,recovery`），覆盖全部 12 项依赖 FFmpeg 的播放诊断场景；无需 FFmpeg 的 `ios-native` 与 `review`（搜索返回键与网络设置）已在 `smoke` 中并行覆盖，不在此重复执行（手动 `mode=playback` 或本地 `pnpm test:playback --scenarios ios-native,review` 仍保持可用）。
   - `audit`：仅在每周定时（`schedule`）或手动 `mode=audit` 运行，执行 `pnpm audit --audit-level=high` 与 `cargo audit --file src-tauri/Cargo.lock`（缓存 `cargo-audit`），不阻塞日常 PR。
5. 标准版 CD 打包与发布（`release.yml`，推送 `v*` tag 或手动触发）：在分支上手动运行且 `tag` 留空时，
   只构建所选范围（如 `platforms=ios` 仅验证未签名 ipa），不发布 GitHub Release。`preflight` 统一先跑 `node scripts/typecheck.mjs`、`check-i18n.mjs`、`check-doc-links.mjs`，因此下游各平台构建 job 统一设 `HGHUBX_SKIP_TYPECHECK=1` 避免重复类型检查；各平台构建 job 先跑
   `node scripts/set-version.mjs "$V"`：同步 `package.json`、`tauri.conf.json`（含
   `bundle.android.versionCode`）、`Cargo.toml` 和 `Cargo.lock` 的 `hghubx` 版本。
   `versionCode = major*1_000_000 + minor*1_000 + patch`，minor/patch 超过 999 会报错。
   正式发布各平台 job 直接沿用 `src-tauri/Cargo.toml` `[profile.release]`（`lto = true`、`codegen-units = 1`、`opt-level = "z"`、`panic = "abort"`、`strip = true`，仅 `harmonyos` 安装宿主工具 `ohrs`/`tauri-cli` 时局部用 `thin`/`8` 加速），手动 `quick=true` 仅缩减编译架构（跳过 Android `x86_64` 与 macOS Intel），不再改变 LTO/codegen 参数。
6. 平台产物：
   - Windows：NSIS 安装包 + `HGhubX_<version>_x64_portable.zip`（桌面 `TAURI_ENV_PLATFORM` 自动跳过移动端图标/启动屏脚本）；NSIS 安装与卸载界面由 [`tauri.windows.conf.json`](../../src-tauri/tauri.windows.conf.json)、自托管模板 [`src-tauri/nsis/installer.nsi`](../../src-tauri/nsis/installer.nsi)、[`src-tauri/nsis/updater-guard.nsh`](../../src-tauri/nsis/updater-guard.nsh)（原生 `dwmapi` 深色标题栏跟随、`/UPDATE` 防降级与 `.json` 关联钩子）、[`src-tauri/nsis/languages/`](../../src-tauri/nsis/languages/SimpChinese.nsh)（简中 `Microsoft YaHei UI` / 繁中 `Microsoft JhengHei UI` / 英文 `Segoe UI`）及 [`scripts/generate-nsis-artwork.mjs`](../../scripts/generate-nsis-artwork.mjs) 生成的 2× 品牌 BMP 统一驱动：版本升级直接原地覆盖并保留数据与安装目录（不再默认先调用旧卸载器），同版本重装/卸载与降级防护及 `/P /UPDATE` 静默升级链路完整保留；卸载向导与安装向导 1:1 共享品牌图标（`MUI_UNICON`）、2× 右侧顶栏图（`MUI_HEADERIMAGE_UNBITMAP`）、2× 欢迎/完成侧图（`MUI_UNWELCOMEFINISHPAGE_BITMAP`）、四页向导（欢迎→确认含默认不勾选「同时删除应用数据」→进度→完成）并由安装段持久化 `$LANGUAGE` 供卸载器无损继承。
   - Android 标准版：`android` job 拆分为三 ABI 并行动态矩阵（正式发布与 `platforms=android` 编 `aarch64`、`armv7`、`x86_64`；手动 `quick=true` 缩减为 `aarch64`、`armv7`；显式 `platforms=android-arm64` 仅编 `aarch64`）。每个矩阵分片仅安装对应单个 Rust target（`aarch64-linux-android`/`armv7-linux-androideabi`/`x86_64-linux-android`），使用独立 `rust-cache` 键 `android-standard-${{ matrix.abi }}`，并经 `.github/actions/setup-android-sdk` 启用 Gradle 缓存（`android-gradle-v1`）且按已安装组件跳过多余的 `sdkmanager --install`；随后执行 `pnpm tauri android build --apk --split-per-abi --target ${{ matrix.abi }}`，用 secrets 中的 keystore `apksigner` 签名，文件名为 `HGhubX_<version>_<abi>.apk`，随后 `aapt2 dump badging` 打印实际 `versionCode` 并上传独立 artifact `android-${{ matrix.abi }}`。
   - macOS：应用图标 [`src-tauri/icons/icon.icns`](../../src-tauri/icons/icon.icns) 按 Apple macOS HIG 规范在 `1024×1024` 画布中居中绘制 `824×824` 圆角主体（四周留 `100px` 透明边距与微阴影），独立于满幅的 Windows/Linux/移动端图标以避免在 Dock 与启动台视觉偏大。合入单个运行在 `macos-latest` 上的 `macos` job（避免额外占用多个稀缺 macOS runner 排队），并由 [`scripts/check-apple-workflows.mjs`](../../scripts/check-apple-workflows.mjs) 校验 `release.yml`（禁止拆回 `macos-build`、要求 `macos` 使用 `rust-cache` 键 `macos`，所有 `macos`/`macos-*` job 运行在 `macos-latest`、缓存键以 `macos` 开头并与 `ios-xcode27` 隔离，且不得引用 `xcode-27`/`xcode-select`/`select-xcode-27.sh`）。该 runner 安装 `aarch64-apple-darwin` 与 `x86_64-apple-darwin`（手动 `quick=true` 仅装 `aarch64-apple-darwin`），先准备桌面更新公钥、只执行一次 `pnpm run build:web`，并通过 `tiffutil -cathidpicheck` 将 `src-tauri/icons/dmg-background.png`（`660×400` @ 72 DPI）与 `dmg-background@2x.png`（`1320×800` @ 144 DPI，均由 [`scripts/generate-dmg-background.mjs`](../../scripts/generate-dmg-background.mjs) 从 `src-tauri/icons/dmg-background.svg` 生成）合成为 Retina 多分辨率 `src-tauri/target/dmg-background.tiff`，再以 `TAURI_BUNDLER_DMG_IGNORE_CI=true` 与 `beforeBuildCommand: ""` 按 `aarch64-apple-darwin`（`arm64`）和 `x86_64-apple-darwin`（`x86_64`，`quick=true` 时跳过）顺序执行 `pnpm tauri build --target ...` 并校验单架构切片（`lipo -archs`），产出 ad-hoc 签名的 `HGhubX_<version>_arm64.dmg` 与 `HGhubX_<version>_x86_64.dmg`（`quick` 仅产 `_arm64.dmg`），不产生中间 `macos-bin-*` 产物；在 `updater_mode != 'off'` 时分别归档经 `codesign --verify --deep --strict` 与 `lipo -archs` 校验的 `HGhubX_<version>_arm64.app.tar.gz` 与 `HGhubX_<version>_x86_64.app.tar.gz`，在 `verify` 模式下经 `desktop-updater-release.mjs` 统一签验后上传 `macos`。
   - iOS：运行在 `xcode-27` 镜像，Rust 工具链仅安装 `aarch64-apple-ios`（移除未使用的 `aarch64-apple-ios-sim`），通过 [`scripts/select-xcode-27.sh`](../../scripts/select-xcode-27.sh) 自动匹配最新 `Xcode 27.x`（兼容补丁号、`beta`、`RC`、连字符命名及单 `Xcode.app` 的 `PlistBuddy` 版本回退），在未找到 `Xcode 27.x` 或 `xcodebuild -showsdks` 缺少 `iphoneos27` SDK 时立即失败（仅检测到 `iphoneos27.0` 时发出告警）；随后执行 `pnpm tauri ios init --ci`，用 PlistBuddy 补横竖屏与相机权限（同时由 `Info.ios.plist` 提供本地网络权限与 `hghubx://` 深链），再跑
     `scripts/build-ios-unsigned.sh <version>`（前置执行一次 `generate-ios-icons.mjs` 与 `sync-ios-icons.mjs --required` 后向 `pnpm tauri ios build` 传入 `HGHUBX_SKIP_IOS_ICONS=1`，避免 `beforeBuildCommand` 重复生成/同步图标）；Xcode `CODE_SIGNING_ALLOWED=NO` 编译后执行 `xattr -cr`、`codesign --force --deep --sign - --timestamp=none`、`otool -l` 校验 `LC_CODE_SIGNATURE` 并以 `zip -qrX` 产出 `HGhubX_<version>_ios.ipa`，同时打印打包后 `Info.plist` 的 `DTSDKName`/`DTXcode` 以便核验。
   - Linux：运行在 `ubuntu-22.04`（保持清华 APT 镜像与 `install-webkitgtk` 缓存；保持 `rustc` 默认链接器不变，因 Rust ≥ 1.90 stable 在 `x86_64-unknown-linux-gnu` 上已默认使用内置 `rust-lld`，无需额外安装系统 `lld` 破坏 WebKitGTK 缓存），`pnpm tauri build` 按 `src-tauri/tauri.linux.conf.json` 与自托管桌面模板 [`src-tauri/linux/hghubx.desktop`](../../src-tauri/linux/hghubx.desktop)（`Exec={{exec}} %U`、`StartupNotify=true`）同时产出 deb 与 rpm，文件名 `HGhubX_<version>_amd64.deb` 与 `HGhubX_<version>_x86_64.rpm`。
   - HarmonyOS：`harmonyos` job 先执行 `node scripts/patch-ohos-cargo.mjs`（仅在 CI 临时切换 `richerfu/tauri` `feat-openharmony` 依赖、剥离桌面端 `deep-link`/`single-instance`/`updater` 与 `core:app:allow-exit` 权限，并精确锁定全套 `ohos-*-binding` 与传递依赖的 `ohos-*-sys` 版本，防止无锁重新解析时因上游 `0.0.x`/`0.1.x` 漂移触发双份 `ohos-udmf-sys`/`ohos-image-native-sys` 类型冲突），在 `cargo tauri ohos init --ci` 前仅运行一次 `pnpm run build:web`，初始化后执行 `node scripts/patch-ohos-project.mjs`（注入原生桥接插件，并为 `entry_mobile`/`entry_desktop` 的 `module.json5` 统一开启 `compressNativeLibs: true` 以压缩打入 `.hap` 的 `.so`、安装时由系统自动解压），再通过 OpenHarmony SDK 与 `cargo tauri ohos build --target aarch64 --config '{"build":{"beforeBuildCommand":""}}'`（跳过重复前端构建；若仅产出 `libhghubx_lib.so` 未产出 `.hap`，回退 `ohpm install` + `hvigorw assembleHap`）产出未签名包 `HGhubX_<version>_ohos_arm64_unsigned.hap`。
7. 标准版 `release` job（`release.yml`）依赖 `preflight`、六个标准版平台构建 job（不含 TV）以及 `sign-desktop-update`，在 `!cancelled()` 且
   `windows`、`android`、`macos`、`linux` 全部成功（`ios` 与 `harmonyos` 允许成功或失败）、且桌面更新处于发布签名模式时 `sign-desktop-update` 成功时执行；发布条件是 `v*` tag ref，
   或手动触发且 `tag` 非空、`platforms=all`、`quick=false`、`verify_desktop_updater=false`。它按 `pattern: '@(windows|android-*|macos|ios|linux|harmonyos|signed-desktop-update)'` 与 `merge-multiple: true` 下载全部最终 artifact（汇总各 `android-*` 分片），生成并执行 `sha256sum -c SHA256SUMS.txt` 校验清单，在主仓库（`zxsos/HGhubX`）调用 `actions/attest-build-provenance` 为全部产物产出 SLSA 构建溯源证明，再用
   `softprops/action-gh-release` 上传 `artifacts/*`（含 `SHA256SUMS.txt`）；如果存在 `docs/release-notes/<tag>.md` 就作为正文，
   否则开启 `generate_release_notes` 自动生成说明。
   正文格式以 `docs/release-notes/TEMPLATE.md` 与 AGENTS.md「Release 描述格式」为准：维护者发布前
   按模板写 `docs/release-notes/<tag>.md`；自动生成说明只是缺文件时的兜底。
8. TV 子项目独立 CI / CD 工作流（`tv.yml` + `tv-release.yml`）：
   - `tv.yml`（`TV CI`）：在 `pull_request` / 推送 `main` 且 TV 专属或共享依赖路径变化时（或手动触发）执行
     `node scripts/check-version-sync.mjs --target tv`、`VITE_APP_EDITION=tv pnpm build`、
     `node scripts/test-tv-remote.mjs` 与 `node scripts/test-tv-fixes.mjs`（本地可用 `pnpm test:tv-fixes` 单独运行 7 场景 TV 回归）。
   - `tv-release.yml`（`TV Release`）的 `preflight` 增加 `node scripts/typecheck.mjs`；`package` 拆分为三 ABI 并行矩阵（`aarch64`、`armv7`、`x86_64`，手动 `quick=true` 时缩减为 `aarch64`、`armv7`），统一沿用 `src-tauri/Cargo.toml` `[profile.release]`（`lto = true`、`codegen-units = 1`、`opt-level = "z"`）并设 `HGHUBX_SKIP_TYPECHECK=1`，每分片仅安装对应单个 Rust target、使用独立 `rust-cache` 键 `android-tv-${{ matrix.abi }}` 与 `setup-android-sdk` Gradle 缓存（`android-gradle-v1`），在推送 `tv-v*` tag 或手动触发时执行 `node scripts/set-version.mjs --target tv "$V"`
     并注入 `HGHUBX_APP_VERSION="$V"`，复制 `src-tauri/tauri.tv.conf.json` 到 `src-tauri/tauri.android.conf.json`、
     执行 `pnpm tauri android init --ci` 与 `pnpm tauri android build --apk --split-per-abi --target ${{ matrix.abi }}`（由 `scripts/patch-android-tv.mjs` 在 `src-tauri/gen/android/build.gradle.kts` 全子工程锁定 Jackson `2.13.5`，从根源消除 Android 7.1 / API 25 缺失 `java.lang.BootstrapMethodError` 导致的启动崩溃）；随后由 `scripts/patch-tv-apk.py` 等长修补 `libhghubx_lib.so` 内 Tauri IPC 对象展开为 ES5 `Object.assign`（保留各条目压缩方式并校验 `resources.arsc` 未压缩、全部 `classes*.dex` 零 `BootstrapMethodError` 引用），再经 `zipalign -p -f 4` 对齐、继续使用 `ANDROID_KEY_*` `apksigner` 签名（保障存量 `com.hghubx.tv`
     覆盖升级连续性）并由 `apksigner verify`、`zipalign -c -p 4` 与 `aapt2` 复核，产出 `HGhubX-TV_<version>_<abi>.apk` 并上传 `android-tv-${{ matrix.abi }}`。
   - `tv-release.yml` 的 `release`：在 `tv-v*` tag（或手动触发且 `tag` 非空、`quick=false`）且 `package` 成功时，
     按 `pattern: 'android-tv-*'` + `merge-multiple: true` 汇合全部 ABI 产物，生成并自检 `SHA256SUMS.txt` 校验清单，在主仓库调用 `actions/attest-build-provenance` 生成 SLSA Provenance 证明，读取 `docs/release-notes/tv/<tag>.md`（模板见 [`docs/release-notes/tv/TEMPLATE.md`](../release-notes/tv/TEMPLATE.md)），
     以 `--latest=false` 发布独立 TV GitHub Release（不抢占仓库 `Latest` 徽章；仅当去掉 `tv-v` 前缀后含 `-` 或显式勾选
     `prerelease` 时标为 Pre-release）。TV 客户端通过 `check_update(edition="tv")` 读取该 Release 资产摘要与大小，
     校验 SHA-256 后由系统安装器覆盖升级。

## 客户端更新

- 标准版与 TV 版分别检查自己的正式发布。标准版在用户同意使用协议后检查，不依赖登录或导入视频源；
  TV 在协议、启动解锁和片库状态就绪后检查。两端启动延迟 3 秒，只在界面可见时发起，成功后间隔
  6 小时、失败后间隔 15 分钟；恢复前台仅在到期时检查。自动与手动检查共享同一正在进行的请求。
  自动检查失败不弹窗；发现新版本后在「设置」入口显示提示，不会自行下载、切换页面或打断播放。
  调度见 [`updateSchedule.ts`](../../src/shared/lib/updateSchedule.ts)。
- 标准 Android 点「下载并安装」后，按本机 ABI 下载仓库正式 APK，校验通过后交给 Android 安装器。
  TV 在「设置 → 关于」保留「一键更新」与自身的 APK 下载策略。用户须在系统安装界面确认覆盖，
  无安装权限时先走系统授权。更新仅检查正式 Release，TV Release 不抢占标准版 `Latest`。
- Windows NSIS 安装版、macOS 应用及 Linux `.deb`/`.rpm` 在新版提供正式更新清单且本机支持时，
  可点「下载并安装」。只下载与当前安装方式、架构匹配的签名包，安装前校验签名及其绑定的版本。
  Windows 由安装程序接管，macOS/Linux 安装完成后提示重启。没有签名清单、没有内置公钥或无法确认
  安装方式时，仍打开官方发布页；Windows 便携版、iOS/HarmonyOS 自签包沿用原来的下载流程。
  更新弹窗始终提供「重新检查」入口；所选版本已被更新的正式版替代时明确提示，不自动安装其他版本。
  旧版首次接入桌面更新能力需手动覆盖安装一次；旧版 macOS Universal 包切换至分架构更新包时同样需手动覆盖对应架构的 `.dmg` 一次。

### iOS 侧载更新源

- 仓库根目录 [`altstore.json`](../../altstore.json) 是 AltStore Classic / SideStore 通用源，指向正式
  Release 的 `HGhubX_<version>_ios.ipa`。在客户端添加
  `https://raw.githubusercontent.com/zxsos/HGhubX/main/altstore.json` 后即可安装并接收更新提示；
  IPA 由侧载客户端用用户的 Apple ID 重签。
- 每次标准版正式发布后，在仓库根目录运行 `node scripts/update-altstore-source.mjs <version>`，随后提交。
  维护脚本需要 Python 3，默认下载正式 IPA，也可用 `--ipa <路径>` 读取已下载的同一产物。
  脚本核对包名和版本，从包内 `Info.plist` 读取最低 iOS 版本及隐私权限说明，以实际文件字节数填写大小，
  并把当版条目写到 `versions` 首位。重跑同版本会保留已有日期与说明，除非传入 `--date` 或 `--notes`。

提交前核对正式发行页、标签指向、主分支最新提交和当前源首项，避免覆盖其他维护者已发布的版本。用正式资产的字节数传入 `--size`，发布日跨天时用 `--date YYYY-MM-DD` 指定实际发布日期。核对差异仅含预期版本、权限和旧版本保留情况。合入后从上面的公开地址重新读取，确认首项版本、下载文件名、最低系统要求和大小；只检查本地文件不能证明订阅端已经更新。

### Telegram 通知部分失败

先分清 **Release 已公开** 和 **群通知全部送达**。在正式版运行记录里分别看发布作业和 `telegram / notify`。若 Release 已公开，先核对标签、资产、标准版 Latest 和 IPA；通知失败不需要重打标签、重新签名或重建安装包。

1. 保存脱敏的发送记录：`message i/n` 是公告，`batch i/n` 是一组附件。分别记录成功行、首个报错和后续未执行批次。连接中断可能丢失回执；状态存疑先核对群内对应版本和文件名，不要盲发。
2. 在[通知工作流](../../.github/workflows/telegram-release.yml)手动选择**准确标签**并勾选 `dry_run`。这会读取 GitHub 发行信息与资产，但不向群发送。使用与原任务一致的脚本版本和完整资产集，比对批次、文件名、字节数和摘要。资产变过就不能只看批次编号。
3. 公告和附件均确认未送达时，才考虑整次补发。**普通重跑或关闭预演的手动触发会从公告开始，不会断点续传。** 目前没有 `--batch` 参数。
4. 部分送达时，在经批准的一次性补发任务中复用[发送脚本](../../scripts/telegram-release.py)的 `plan_asset_batches`，核对目标标签、总批数、目标批的文件清单和摘要；任一不符即停止。用 `verify_destination` 验证机器人和交流群，只对确认缺失的整批调用 `tg_upload_batch`，不调用会从头发送的 `main()`。若仅缺批内部分文件，先人工核对，不能照发整组。
5. 核对 `ok`、返回消息数、目标群、文件名及消息 ID；同一媒体组还应有相同的 `media_group_id`。单文件返回一条消息对象而非数组。只记录核对结果和必要回执，不输出完整响应、令牌或群配置。归档后停用临时入口，保留原失败记录与补发记录。

例如 3.9.3 标准版的[原任务](https://github.com/zxsos/HGhubX/actions/runs/51134333825/job/158190558525)已发公告和前三批；[单独补发](https://github.com/zxsos/HGhubX/actions/runs/51215608870)只发送了第四批的 RPM 和校验清单。其他版本的批次以各自预演为准。

### 桌面更新签名

- 正式更新公钥用仓库 Actions 变量 `TAURI_UPDATER_PUBLIC_KEY` 配置并编入正式桌面安装包。
  正式签名私钥 `TAURI_SIGNING_PRIVATE_KEY` 及可选的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  放在 `desktop-updater-release` 环境的 secrets；该环境应限制为受保护的正式发版来源，私钥需离线备份。
  只在获准的标准版正式发布流程签名；未设置公钥时不启用应用内更新，设置公钥后签名或清单失败不得发布。
- 发布仍保留 Windows 安装包和便携包、macOS 分架构 DMG（`arm64`/`x86_64`）、Linux `.deb`/`.rpm`。正式签名另上传分别对应 `darwin-aarch64-app` / `darwin-x86_64-app` 的 macOS `arm64` / `x86_64` 应用更新归档与已内嵌各安装格式签名的 `latest.json`（不单独上传冗余的 `*.sig` 文件）；清单按安装格式与架构匹配，同一标准版标签同时覆盖
  Windows x64 NSIS、macOS Intel/Apple 芯片、Linux x64 DEB/RPM。TV 不参与桌面私钥签名与 `latest.json` 发布。打包和
  签名分离，清单由 [`desktop-updater-release.mjs`](../../scripts/desktop-updater-release.mjs) 生成。
- 验证用 Actions 的 `release.yml`，选 `platforms=desktop`、`verify_desktop_updater=true`，
  `quick=false` 且 `tag` 留空。验证任务使用临时签名密钥，只上传 Actions 产物，不发布、不使用正式签名密钥。
  打包和签名验证不等于实机覆盖验证。

### 官方语言包发布与 Ed25519 签名配置

- **滚动预发布通道（`i18n-packs`）**：[`i18n-packs-publish.yml`](../../.github/workflows/i18n-packs-publish.yml) 在 `environment: i18n-packs-publish` 下维护独立的滚动预发布 GitHub Release `i18n-packs`（`--prerelease --latest=false`，不抢占标准版 `Latest` 徽章，也被 `telegram-release.yml` 非预发布 `v*`/`tv-v*` 守卫排除）。首次创建后永不强推或移动 `i18n-packs` Git tag；每次变更严格**先上传不可变内容寻址包 `<locale>.<sha8>.json`**（与 Git 内 `i18n/packs/<locale>.json` 字节 1:1 一致），再原子覆盖 `registry.json`（及可选 `registry.json.sig`）、`template.json` 与 `SHA256SUMS.txt`；被替换的旧哈希资产保留至少 24 小时后按 TTL 自动清理，客户端遇 404 时会自动强刷一次目录并重试。
- **官方包缺词门禁策略（发版仅告警）**：[`scripts/check-i18n.mjs`](../../scripts/check-i18n.mjs) 校验源码 `tr()`/`N_()` 键提取与官方包 `i18n/packs/{zh-TW,en}.json` 的语法和占位符等价性；官方包缺失词条仅输出非阻断告警提示（发版仅告警），运行期缺失词条自动平滑回退（非中文语言包默认回退内置英语 `en`，中文变体回退简体中文基准模板），而占位符失配、重复键、Schema 非法或安全扫描违规仍强制阻断。
- **维护者启用 Ed25519 签名步骤**：
  1. 在本地执行 `node scripts/build-i18n-registry.mjs --keygen` 生成专用 Ed25519 密钥对（默认 `keyId` 为 `k1`，可通过仓库变量 `I18N_PACKS_SIGNING_KEY_ID` 轮换）；
  2. 将输出的公钥元组 `("k1", "<base64url-32-byte-public-key>")` 提交至 [`src-tauri/src/i18n_packs/verify.rs`](../../src-tauri/src/i18n_packs/verify.rs) 的 `TRUSTED_KEYS`；
  3. 将生成的 PKCS#8 私钥 PEM 仅存入 GitHub Environment `i18n-packs-publish` 的 secret `I18N_PACKS_SIGNING_PRIVATE_KEY`（须离线备份，严禁入仓）；
  4. 在 GitHub Actions 手动运行 `Publish i18n Packs`（`workflow_dispatch`）并勾选 `force=true`，签出并上传 `registry.json.sig`。
- **双轨引导期安全策略（`TRUSTED_KEYS` 为空时）**：当客户端内置 `TRUSTED_KEYS` 为空、尚未启用 Ed25519 签名时，[`src-tauri/src/i18n_packs/net.rs`](../../src-tauri/src/i18n_packs/net.rs) 自动运行于严格双轨模式——`registry.json` **只直连官方 `github.com`**（含 DoH 回退与仅放行 `release-assets.githubusercontent.com`/`objects.githubusercontent.com` 的逐跳 HTTPS 重定向白名单，绝不经第三方镜像拉取未签名目录），而加速镜像（`gh-proxy.com`、`ghfast.top`）**仅**用于下载已由 `registry.json` 锁定 `fileSha256` 的语言包文件；配置 `TRUSTED_KEYS` 后，客户端允许经镜像拉取 `registry.json` 与 `registry.json.sig`，并强制执行 `ring::signature::ED25519` 验签及单调 `revision` 防回滚校验。

## 状态转换

- 版本：源版本（tag 或 `tauri.conf.json` / `tauri.tv.conf.json`）→ `set-version.mjs` 校验 `major.minor.patch`（支持预发布后缀）→
  标准版写四份文件、TV 版（`--target tv`）写 `src-tauri/tauri.tv.conf.json` → 平台构建。`check-version-sync.mjs` 由 `ci.yml` 的 `frontend` job 调用；
  它要求标准版四处版本字符串一致，并检查标准版与 TV 版 Android `versionCode` 与公式推导值一致。
- 双端同版发布时，在同一提交中分别更新标准版和 TV 版的版本字段与说明，推送指向该提交的 `vX.Y.Z` 和 `tv-vX.Y.Z` 标签。两条发布工作流独立构建，TV 版不抢占 Latest，首次正式发布的群通知串行发送。
- Android versionCode：版本号解析 → `major*1e6 + minor*1e3 + patch` → 写入
  `bundle.android.versionCode` → APK 签名 → `aapt2` 复核。
- iOS：`ios init` 生成工程 → 补 plist → 启动 Tauri options server → Xcode release 构建 →
  `CODE_SIGNING_ALLOWED=NO` → `xattr -cr` + ad-hoc `codesign` + `LC_CODE_SIGNATURE` 校验 → `zip -qrX` 打包 Payload → `unzip -tq` 校验 → artifact。
- CI / CD：PR 或推送 `main` 触发 `ci.yml`（`frontend`/`rust`/`smoke`/`playback`，不打包；每周一 `03:00 UTC` 或手动 `mode=audit` 运行 `audit`，手动另支持 `mode=ci|playback`）。
  `v*` tag 触发 `release.yml` 全平台构建；手动打包通过 `release.yml` 的 `platforms`、`quick`、`verify_desktop_updater` 选范围，
  `tag` 留空或开启 `verify_desktop_updater` 时只上传 Actions 产物，不进入发布任务。
- 发布：预检产生唯一的 `release_tag` 与预发布标记 → 构建与签名 → release job 读取同一标签的
  版本说明并创建或更新 GitHub Release。预检先校验版本字符格式，手动标签与触发引用冲突则失败；
  手动运行须明确提供 `v*` 标签、选择全平台并关闭 `quick` 与 `verify_desktop_updater` 才进入发布任务。

## 约束与失败行为

- **CI Ubuntu APT 镜像源固定为清华源**：所有在 Ubuntu 运行器上通过 `apt-get` 安装构建或测试依赖的步骤（`.github/actions/install-webkitgtk`、`.github/actions/setup-ffmpeg-chrome`、`.github/workflows/release.yml` 的 `harmonyos` job）统一清理 `/etc/apt/sources.list.d` 下除 `ubuntu.sources` 外的第三方源（避免预装第三方源如 `packages.microsoft.com` 403 阻断更新），并将 Ubuntu 软件源固定指向 `https://mirrors.tuna.tsinghua.edu.cn/ubuntu/`，不添加自动换源回退；仅修改临时 CI 运行器的软件源，不影响客户端线路或本机配置。镜像请求失败时记录失败步骤、原始错误、退出状态与 Actions 链接，可在同一镜像重跑，替换镜像前须获维护者明确同意。（历史案例：[CI 44402407330](https://github.com/zxsos/HGhubX/actions/runs/44402407330/job/135148647519) 曾因擅自添加官方源回退被撤销。）
- **GitHub Actions 测试阶段 CI 与 CD 同步并行**：仅限于 GitHub Actions 测试打包流程（如 `CI` 与按需手动触发且 `tag` 留空的 `Release` / `TV Release` 产物构建），CI 只是验证项，测试构建无需串行卡在 CI 通过之后，可与 CI 同步并行执行；若构建先通过而 CI 未通过，再按 CI 结论驳回或修复，以缩短测试等待时间。
- **全量校验默认通过 PR 交由 GitHub Actions 执行**：常规全量检查（`make check`、`pnpm test:smoke`、`make test-tv`、`cargo test` 与播放回归）直接提 PR 由 GitHub Actions 承担，不在本地耗时执行全量 check；本地仅按需做轻量定向核验或响应维护者明确要求，验证记录以 Actions 结果及实际已跑命令的字面输出为准。

- 版本字段必须同步：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、
  `src-tauri/Cargo.lock` 的 `hghubx`。只改一处会造成“关于页/更新检查/安装包”版本错位。
- `custom-protocol` feature 不能删；Tauri 打 iOS/桌面包会传这个 feature，缺失会导致
  `tauri ios build` 直接报错。
- 尺寸预算按关注点只降不升：`check-size-budgets.mjs` 计非空非注释代码行；`--update` 默认拒绝
  提高预算，必须先搬走关注点。纯文件→目录移动若新增模块/`use` 头，必须在配置中保留
  `previous` 和原因，行为代码不能增加。删注释不能过关。
- Android release 缺 `ANDROID_KEY_BASE64` 必须失败，不能产出未签名包冒充 release；签名后
  必须复核 APK 里的 versionCode。
- iOS 是 unsigned ipa，不能宣称可直接安装/上架；真机安装需要用户自己的签名流程。
- CI 失败不能靠删测试/放宽断言修绿；平台专属测试应 `cfg` 或拆 job，联网测试保持 `#[ignore]`
  并显式运行。
- 签名与正式产物上传始终由受保护的 GitHub Actions release workflow 完成，不在本地上传 secrets/产物；维护者明确要求发布时，agent 可直接创建并推送 `v*` / `tv-v*` tag 触发正式发布（未获要求不得擅自打标）。

## 验证命令

```sh
pnpm install --frozen-lockfile
node scripts/typecheck.mjs
pnpm build
pnpm run build:web
pnpm test:smoke
pnpm test:error-boundary
pnpm test:ui-resilience
pnpm test:tv-fixes
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check -l
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib
make check
make test-tv
node scripts/check-i18n.mjs
node scripts/check-i18n-packs.mjs --no-summary
node scripts/check-doc-links.mjs
node scripts/check-shell-purity.mjs
node scripts/check-apple-workflows.mjs
node scripts/check-version-sync.mjs
node scripts/check-version-sync.mjs --target tv
```

`make check` 已包含 `cargo fmt -- --check -l`（告警模式）、`cargo clippy --all-targets`、Rust 单元测试、`sdk/source-plugin/v1` 类型声明校验与各项静态门禁，不包含 smoke 与 TV 验收；需要浏览器用例时单独运行 `pnpm test:smoke`（含 `error-boundary`、`ui-resilience`、`account-sync`；各套回归也可单独执行）与 `node scripts/test-tv-remote.mjs`、`pnpm test:tv-fixes`。`pnpm test:playback` 需要
FFmpeg/Chromium，iOS 打包校验通过 `release.yml`（`platforms=ios`，`tag` 留空）在 macOS runner 执行。
报告里必须写清命令、版本/输入、字面结果和退出状态；没有运行的命令不能写成“已通过”。
