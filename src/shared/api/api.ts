import type { MetadataReply, MetadataRequest } from "./libraryMetadata";
import { invoke, type Channel } from "@tauri-apps/api/core";
import { tracePlayback } from "../diagnostics/playbackDiagnostics";
import type {
  AccountHistoryPage, AccountIdentity, AccountSnapshot, CommentPage, DanmakuAnimeOption, DanmakuEpisodeOption, DanmakuFetchResult, DanmakuMatchResult, DanmakuServerTestResult, Detail, HotSearchVideo, HotTagItem, Paged, PlayInfo, Post, PostCategory, RankItem, SourceCategory, SourcePlaybackCapabilities, TagGroup, TopicCard, TopicDetail, User, UserDirectory, UserProfile, VideoCard,
} from "./types";
import type {
  LanConnectResult,
  LanDeviceConfig,
  LanDeviceKind,
  LanDiscoveredPeer,
  LanEdition,
  LanHandoffPayload,
  LanHandoffResult,
  LanPairedPeerSummary,
  LanPeerCatalog,
  LanSessionInfo,
  LanSourceTransferReport,
  LanSyncPayload,
  LanSyncStateResult,
} from "../lan/types";
import { tr } from "../i18n";
import { classifyApiError, type ApiCallError, type ClassifiedApiError } from "./errorFormat";

/* ── 运行环境 ───────────────────────────────────────────── */

/** 应用版本（构建时由 vite.config.ts 从 package.json 注入） */
export const APP_VERSION = __APP_VERSION__;

const ua = navigator.userAgent;
export const isAndroid = /Android/i.test(ua);
/** iPhone 的 UA 也带「like Mac OS X」，必须先于 macOS 判断；iPadOS 默认伪装成 Mac，用触点数区分。 */
export const isIos =
  /iPhone|iPad|iPod/i.test(ua) ||
  (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) ||
  // iPadOS 13+ 默认把自己报成 MacIntel，只能靠触点数认
  (typeof navigator.platform === "string" && navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isMacos = !isIos && /Macintosh|Mac OS X/i.test(ua);
export const isHarmony = /OpenHarmony|HarmonyOS|ArkWeb/i.test(ua);
/** Linux 桌面：webkit2gtk 的 UA 是「X11; Linux x86_64」。必须排在 Windows 之前判断，
 *  否则会被当成 Windows；而 Android / OpenHarmony 的 UA 里同样可能带「Linux」，必须先排除。 */
export const isLinux = !isAndroid && !isIos && !isMacos && !isHarmony && /Linux|X11/i.test(ua);
/** Linux 桌面 WebKitGTK 宿主（区别于 Linux 下的 Chromium 自动化测试环境）。 */
export const isLinuxWebKit = isLinux && !/Chrome|Chromium|Edg\//i.test(ua);
/** macOS 桌面 WKWebView / Safari 宿主（区别于 macOS 下的 Chromium 自动化测试环境）。 */
export const isMacosWebKit = isMacos && !/Chrome|Chromium|Edg\//i.test(ua);
/** 画面增强在 WebKit 宿主（Linux WebKitGTK、iOS/iPadOS WKWebView、macOS WKWebView）禁用：
 *  WebKit 硬件解码 `<video>` 表面向 WebGL 纹理采样与帧同步存在底层限制，隐藏开关并跳过画布渲染（保留既有本地偏好不删）。 */
export function isPictureEnhanceSupported(): boolean { return !isLinuxWebKit && !isIos && !isMacosWebKit; }
export const platform: "android" | "ios" | "windows" | "macos" | "linux" | "harmony" =
  isAndroid ? "android" : isIos ? "ios" : isHarmony ? "harmony" : isMacos ? "macos" : isLinux ? "linux" : "windows";
/** WebView 内核版本：能不能走 MSE、能解哪些封装，是「无法播放」的首要判据。
 *  安卓取 Chrome/xxx（System WebView），Linux/macOS 取 WebKit 的 Version/xxx。 */
export const webviewVersion =
  /Chrome\/([\d.]+)/.exec(ua)?.[1] || /Version\/([\d.]+)/.exec(ua)?.[1] || "?";
/** 移动端（安卓 / iOS / 鸿蒙手持设备）共用触屏界面 */
export const isMobile = isAndroid || isIos || (isHarmony && !/\bPC\b/i.test(ua));

/** 媒体基址随平台不同（Rust 侧对应 `media::LOCAL_ORIGIN`，两边必须一致）：
 *  Windows / Android → `http://<scheme>.localhost`（自定义协议，WebView 自己加载）
 *  macOS / iOS / HarmonyOS → `hg://localhost`（原生 scheme handler）
 *  Linux → `http://127.0.0.1:17650`：WebKitGTK 的 <video> 由 GStreamer 播放，
 *          它拿不到自定义 scheme，所以由 Rust 侧在 loopback 上起 HTTP 代理
 *          （`src-tauri/src/linux_http.rs`，端口必须与此一致）。 */
export const LOCAL =
  isMacos || isIos || isHarmony ? "hg://localhost" : isLinux ? "http://127.0.0.1:17650" : "http://hg.localhost";

const SAFE_INLINE_IMAGE = /^data:image\/(?:svg\+xml|png|jpeg|webp|gif)(?:;charset=[^;,]+)?(?:;base64)?,/i;

/** 封面：经本地协议加载或解码（离线示例的静态 data:image 内联图直接透传）；可选附带源 ID 供跨源收藏应用对应解密与防盗链策略。 */
export const cover = (url?: string, _w = 480, sourceId?: string | null) => {
  if (!url) return "";
  if (SAFE_INLINE_IMAGE.test(url)) return url;
  const sid = typeof sourceId === "string" ? sourceId.trim() : "";
  return `${LOCAL}/img?u=${encodeURIComponent(url)}${sid ? `&sid=${encodeURIComponent(sid)}` : ""}`;
};

/** 按优先顺序生成去重后的封面候选 URL 列表，主地址失败时依次尝试备选地址。 */
export function coverCandidates(src?: string, fallbacks?: readonly string[], raw = false, sourceId?: string | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [src, ...(fallbacks ?? [])]) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed) continue;
    const resolved = raw ? trimmed : cover(trimmed, 480, sourceId);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

/** 播放列表：经本地协议改写分片地址，规避 CORS 与防盗链。 */
export const playlist = (url: string) => `${LOCAL}/hls?u=${encodeURIComponent(url)}`;

/* ── 调用封装 ───────────────────────────────────────────── */

const DEBUG_LOG_BATCH_LIMIT = 16;
const DEBUG_LOG_BATCH_BYTES = 8192;
const DEBUG_LOG_FLUSH_MS = 200;
const DEBUG_LOG_URGENT_RE = /^\[(?:error|reject|error-boundary|env)\]/;

let debugLogQueue: string[] = [];
let debugLogQueueChars = 0;
let debugLogTimer: ReturnType<typeof setTimeout> | null = null;
let debugLogLifecycleBound = false;

export function flushDebugLog(): Promise<void> {
  if (debugLogTimer !== null) {
    clearTimeout(debugLogTimer);
    debugLogTimer = null;
  }
  if (!debugLogQueue.length) return Promise.resolve();
  const payload = debugLogQueue.join("\n");
  debugLogQueue = [];
  debugLogQueueChars = 0;
  return invoke("debug_log", { msg: payload }).then(() => undefined, () => undefined);
}

function ensureDebugLogLifecycle(): void {
  if (debugLogLifecycleBound || typeof window === "undefined") return;
  debugLogLifecycleBound = true;
  window.addEventListener("pagehide", () => { void flushDebugLog(); });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) void flushDebugLog();
    });
  }
}

/** 写一行到应用数据目录 debug.log（用户反馈「打不开」时要的就是它） */
export const logLine = (msg: string): Promise<void> => {
  if (DEBUG_LOG_URGENT_RE.test(msg)) {
    void flushDebugLog();
    return invoke("debug_log", { msg }).then(() => undefined, () => undefined);
  }
  ensureDebugLogLifecycle();
  debugLogQueue.push(msg);
  debugLogQueueChars += msg.length + 1;
  if (debugLogQueue.length >= DEBUG_LOG_BATCH_LIMIT || debugLogQueueChars >= DEBUG_LOG_BATCH_BYTES) {
    return flushDebugLog();
  }
  if (debugLogTimer === null) {
    debugLogTimer = setTimeout(() => { void flushDebugLog(); }, DEBUG_LOG_FLUSH_MS);
  }
  return Promise.resolve();
};

/** 只读命令：链路抖动时可以安全重试一次；写操作绝不重试（避免重复提交） */
const READ_ONLY = new Set([
  "api_me", "api_account_history", "api_feed", "api_original_videos", "api_category", "api_categories", "api_rank", "api_search",
  "api_posts", "api_post", "api_post_comments", "api_video", "api_play", "api_comments",
  "api_topics", "api_topic", "api_tags", "api_hot_tags", "api_tag_videos", "api_search_hot",
  "api_post_playback", "api_post_categories", "api_post_category", "api_post_tag", "api_related", "api_following", "api_user", "api_user_stats", "api_user_videos", "api_popular_authors",
]);
/** 给自动选线用的观察点。api.ts 不反向依赖 autoLine，避免循环 import。 */
export type NetObserver = (r: { ok: boolean; cmd: string; msg?: string; networkish?: boolean }) => void;
let netObserver: NetObserver | null = null;
export const setNetObserver = (fn: NetObserver | null) => { netObserver = fn; };
const notifyNet = (r: Parameters<NetObserver>[0]) => {
  try { netObserver?.(r); } catch { /* 观察者不能影响请求本身 */ }
};

let sourceChangeEpoch = 0;
export function bumpSourceChangeEpoch(): number {
  return ++sourceChangeEpoch;
}
if (typeof window !== "undefined") {
  window.addEventListener("hg:source-changed", () => {
    sourceChangeEpoch++;
  });
}

function makeApiError(classified: ClassifiedApiError): ApiCallError {
  const err = new Error(classified.message) as ApiCallError;
  err.code = classified.code;
  err.reasonCode = classified.reasonCode;
  err.networkish = classified.networkish;
  if (classified.needsSiteAccess) err.needsSiteAccess = true;
  return err;
}

function apiDiagnostic(cmd: string, error: ClassifiedApiError) {
  const status = error.status !== null && /^[1-5]\d{2}$/.test(error.status) ? error.status : null;
  return { cmd, code: error.code, status, networkish: error.networkish, needs_site_access: error.needsSiteAccess === true };
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const startSourceEpoch = sourceChangeEpoch;
  const once = () => invoke(cmd, args) as Promise<T>;
  try {
    const r = await once();
    notifyNet({ ok: true, cmd });
    return r;
  } catch (e) {
    const first = classifyApiError(e);
    if (first.code === "SRC_CANCELLED") {
      throw makeApiError(first);
    }
    const switchedMidCall = sourceChangeEpoch !== startSourceEpoch;
    // 两种日志只记录固定分类；请求方仍收到原有的用户提示和错误属性。
    logLine(`[api] ${cmd} [${first.code}] failed`);
    tracePlayback("api.fail", apiDiagnostic(cmd, first));
    if (!switchedMidCall) {
      notifyNet({ ok: false, cmd, msg: first.message, networkish: first.networkish || first.status === "403" });
    }
    // 线路可能正被自动切走：给切换留一点时间，只读请求重试一次，用户就不用看见这条错误
    if (first.networkish && READ_ONLY.has(cmd) && !switchedMidCall && args?.interactive !== true) {
      logLine(`[api] ${cmd} [${first.code}] transient network error, retrying once in 1.2s`);
      tracePlayback("api.retry", apiDiagnostic(cmd, first));
      await new Promise((r) => setTimeout(r, 1200));
      if (sourceChangeEpoch !== startSourceEpoch) {
        throw makeApiError(classifyApiError("SRC_CANCELLED"));
      }
      try {
        const r = await once();
        logLine(`[api] ${cmd} retry succeeded`);
        tracePlayback("api.retry_ok", { cmd });
        notifyNet({ ok: true, cmd });
        return r;
      } catch (e2) {
        const second = classifyApiError(e2 ?? e);
        if (second.code === "SRC_CANCELLED") {
          throw makeApiError(second);
        }
        logLine(`[api] ${cmd} [${second.code}] retry failed`);
        tracePlayback("api.retry_failed", apiDiagnostic(cmd, second));
        throw makeApiError(second);
      }
    }
    throw makeApiError(first);
  }
}

/* ── 接口 ───────────────────────────────────────────────── */

export type CacheStatsReport = {
  usedBytes: number;
  memoryBytes?: number;
  diskBytes?: number;
  limitBytes: number;
  limitMb?: number;
  unlimited?: boolean;
  imageCount: number;
  segmentCount: number;
  playlistCount: number;
};

export type CacheClearReport = {
  webCache: boolean;
  platform: string;
  freedBytes?: number;
  remainingBytes?: number;
};

type WindowWithCacheBridge = Window & {
  __HG_CACHE__?: { clearWebCache?: () => number };
  __HG_ANDROID__?: { getLanInterfacesJson?: () => string };
};

async function syncAndroidLanInterfaces(): Promise<void> {
  if (typeof window === "undefined") return;
  const bridge = (window as WindowWithCacheBridge).__HG_ANDROID__;
  if (!bridge || typeof bridge.getLanInterfacesJson !== "function") return;
  try {
    // Call directly on the bridge receiver (never detached) for Chromium Gin JavaBridge.
    const raw = bridge.getLanInterfacesJson();
    if (typeof raw !== "string" || !raw.trim()) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    await call<void>("lan_set_platform_interfaces", { interfaces: parsed }).catch(() => {});
  } catch {
    /* Fall back cleanly to Rust native enumeration */
  }
}

const accountIdentityArgs = (identity?: AccountIdentity) => {
  if (!identity) return {};
  const expectedSourceId = identity.expectedSourceId?.trim();
  return {
    expectedUserId: identity.expectedUserId,
    expectedOrigin: identity.expectedOrigin,
    ...(expectedSourceId ? { expectedSourceId } : {}),
  };
};

export const api = {
  // 独立媒体库不参与普通源切线、重试和认证。
  libraryMetadata: (id: string, request: MetadataRequest) =>
    invoke<MetadataReply>("library_metadata", { id, request }),
  boot: () =>
    call<{
      user: User | null;
      logged_in: boolean;
      base: string;
      strict_security?: boolean;
      cli_relaxed?: boolean;
      pending_migration_identity?: { origin: string; user_id: number } | null;
    }>("app_boot"),
  securitySet: (strict: boolean) => call<boolean>("security_set", { strict }),
  /** 同步 VOD HLS 插播广告过滤开关到媒体层；Rust 侧会同时递增 PL_CACHE 代次。 */
  hlsAdFilterSet: (enabled: boolean) => call<boolean>("hls_ad_filter_set", { enabled }),
  login: (
    username: string,
    password: string,
    reauth?: AccountIdentity & { credentialOrigin: string },
    extra?: AuthSubmitExtra,
  ) => {
    const resolvedSourceId = extra?.sourceId?.trim() || reauth?.expectedSourceId?.trim() || "";
    const reauthArgs = reauth
      ? {
          ...accountIdentityArgs(reauth),
          credentialOrigin: reauth.credentialOrigin,
        }
      : undefined;
    return call<AccountSnapshot>("api_login", {
      username,
      password,
      ...reauthArgs,
      ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
      ...(extra?.fields ? { fields: extra.fields } : {}),
      ...(extra?.challenges && Object.keys(extra.challenges).length ? { challenges: extra.challenges } : {}),
    });
  },
  register: (username: string, password: string, email = "", extra?: AuthSubmitExtra) =>
    call<AccountSnapshot>("api_register", {
      username,
      password,
      email,
      ...(extra?.fields ? { fields: extra.fields } : {}),
      ...(extra?.challenges && Object.keys(extra.challenges).length ? { challenges: extra.challenges } : {}),
    }),
  authSendCode: (input: AuthSendCodeInput) =>
    call<AuthSendCodeResult>("api_auth_send_code", {
      mode: input.mode,
      field: input.field,
      target: input.target,
      ...(input.purpose ? { purpose: input.purpose } : {}),
      ...(input.fields ? { fields: input.fields } : {}),
      ...(input.challenges && Object.keys(input.challenges).length ? { challenges: input.challenges } : {}),
    }),
  authCaptcha: (input: AuthCaptchaInput) =>
    call<AuthCaptchaResult>("api_auth_captcha", {
      mode: input.mode,
      field: input.field,
      ...(input.purpose ? { purpose: input.purpose } : {}),
    }),
  logout: (identity?: AccountIdentity) => call<{ ok: boolean }>("api_logout", accountIdentityArgs(identity)),
  me: (identity?: AccountIdentity) => call<AccountSnapshot>("api_me", accountIdentityArgs(identity)),
  accountHistory: (identity: AccountIdentity, page = 1, size = 50) => call<AccountHistoryPage>("api_account_history", { ...accountIdentityArgs(identity), page, size }),
  accountHistoryRecord: (identity: AccountIdentity, videoId: number, ep: number) => call<unknown>("api_account_history_record", { ...accountIdentityArgs(identity), videoId, ep }),
  accountHistoryDelete: (identity: AccountIdentity, ids: number[]) => call<unknown>("api_account_history_delete", { ...accountIdentityArgs(identity), ids }),

  feed: (page = 1, size = 20) => call<Paged<VideoCard>>("api_feed", { page, size }),
  topics: () => call<{ items: TopicCard[] }>("api_topics"),
  /** `sort` is the optional list sort key (`catalog.sorts`); omitted when the source declares none. */
  topic: (slug: string, page = 1, size = 20, sort?: string) =>
    call<TopicDetail>("api_topic", { slug, page, size, ...(sort ? { sort } : {}) }),
  tags: () => call<{ categories: TagGroup[] }>("api_tags"),
  hotTags: () => call<{ items: HotTagItem[] }>("api_hot_tags"),
  /** Runtime categories; `supported: false` when the plugin does not implement `categories()`. */
  categories: () => call<{ items: SourceCategory[]; supported?: boolean }>("api_categories"),
  tagVideos: (tag: string, page = 1, size = 20, sort: string = "latest") =>
    call<Paged<VideoCard>>("api_tag_videos", { tag, page, size, sort }),
  postTag: (tag: string, page = 1, size = 20) =>
    call<Paged<Post>>("api_post_tag", { tag, page, size }),
  /** `sort` is the channel tab key (`channel.sorts`); `order` is the optional list sort key (`catalog.sorts`). */
  category: (cate: string, page = 1, size = 20, sort?: string, jsonOnly = false, order?: string) =>
    call<Paged<VideoCard>>("api_category", {
      cate,
      page,
      size,
      sort: sort ?? null,
      jsonOnly,
      ...(order ? { order } : {}),
    }),
  originalVideos: (cate: string, page = 1, size = 20, sort?: string, jsonOnly = false) =>
    call<Paged<VideoCard>>("api_original_videos", { cate, page, size, sort: sort ?? null, jsonOnly }),
  rank: (kind: "hot" | "recommend" | "potential") =>
    call<{ type: string; items: RankItem[] }>("api_rank", { kind }),
  /** 全站搜索。`kind` 省略时默认搜视频；图文帖子需显式传 "post"。 */
  search: (q: string, page = 1, size = 20, kind?: "video" | "post") =>
    call<{ items: VideoCard[]; pagination: Paged<VideoCard>["pagination"]; keyword: string }>(
      "api_search", { q, page, size, kind: kind ?? null },
    ),
  /** 只搜图文帖子：返回结构是 Post 而不是 VideoCard。 */
  searchPosts: (q: string, page = 1, size = 20) =>
    call<{ items: Post[]; pagination: Paged<Post>["pagination"]; keyword: string }>(
      "api_search", { q, page, size, kind: "post" },
    ),
  searchHot: () => call<{ items: HotSearchVideo[] }>("api_search_hot"),
  posts: (page = 1, size = 20, sort?: string) =>
    call<Paged<Post>>("api_posts", { page, size, sort: sort ?? null }),
  post: (id: number) => call<Post & { content?: string; video_url?: string }>("api_post", { id }),
  /** 帖子视频：详情里 video_url 为空时，由 playback 接口下发地址（可能多段）。 */
  postPlayback: (id: number, interactive = false) =>
    call<{ mode?: number; videos?: { index: number; url: string }[] }>("api_post_playback", interactive ? { id, interactive } : { id }),

  video: (id: number) => call<Detail>("api_video", { id }),
  play: (id: number, ep: number, interactive = false) =>
    call<PlayInfo>("api_play", interactive ? { id, ep, interactive } : { id, ep }),

  comments: (id: number, ep: number, page = 1, size = 20) =>
    call<CommentPage>("api_comments", { id, ep, page, size }),
  commentSend: (id: number, ep: number, text: string, replyId?: number) =>
    call<unknown>("api_comment_send", { id, ep, text, replyId: replyId ?? null }),

  cacheStats: () => invoke<CacheStatsReport>("cache_stats"),
  setCacheLimit: (limitMb: number) => invoke<CacheStatsReport>("cache_set_limit", { limitMb }),
  clearCache: async (): Promise<CacheClearReport> => {
    let nativeCleared = false;
    let nativeFreed = 0;
    try {
      const res = (window as WindowWithCacheBridge).__HG_CACHE__?.clearWebCache?.();
      if (typeof res === "number" && res >= 0) {
        nativeCleared = true;
        nativeFreed = res;
      }
    } catch { /* ignore */ }
    try {
      if (typeof caches !== "undefined" && typeof caches.keys === "function") {
        const names = await caches.keys();
        await Promise.all(names.map((name) => caches.delete(name)));
      }
    } catch { /* ignore */ }
    const report = await invoke<CacheClearReport>("cache_clear");
    return {
      ...report,
      webCache: Boolean(report?.webCache || nativeCleared),
      freedBytes: (typeof report?.freedBytes === "number" ? report.freedBytes : 0) + nativeFreed,
    };
  },
  netDiag: () => invoke<Record<string, unknown>>("net_diag"),
  postLike: (id: number, on: boolean, identity?: AccountIdentity) => call<unknown>("api_post_like", { id, on, ...accountIdentityArgs(identity) }),
  postCollect: (id: number, on: boolean, identity?: AccountIdentity) => call<unknown>("api_post_collect", { id, on, ...accountIdentityArgs(identity) }),
  postComments: (id: number, page: number, size: number) => call<CommentPage>("api_post_comments", { id, page, size }),
  postCategories: () => call<{ items: PostCategory[] }>("api_post_categories"),
  postCategory: (route: string, page = 1, size = 20, sort?: string) =>
    call<Paged<Post>>("api_post_category", { route, page, size, sort: sort ?? null }),
  related: (id: number) => call<{ items: VideoCard[] }>("api_related", { id }),
  following: (page = 1, size = 20) => call<Paged<VideoCard>>("api_following", { page, size }),
  /** `sort` is the declared `catalog.authorSorts` default key; omitted when the source declares none. */
  popularAuthors: (page = 1, size = 100, sort?: string) =>
    call<UserDirectory>("api_popular_authors", { page, size, ...(sort ? { sort } : {}) }),
  user: (id: number) => call<UserProfile>("api_user", { id }),
  userStats: (id: number) => call<{ user_id: number; like_count: number; following: number; followers: number; video_count: number; post_count: number }>("api_user_stats", { id }),
  /** `sort` is the optional list sort key (`catalog.sorts`); omitted when the source declares none. */
  userVideos: (id: number, page = 1, size = 20, sort?: string) =>
    call<Paged<VideoCard>>("api_user_videos", { id, page, size, ...(sort ? { sort } : {}) }),
  like: (id: number, ep: number, on: boolean, identity?: AccountIdentity) => call<unknown>("api_like", { id, ep, on, ...accountIdentityArgs(identity) }),
  collect: (id: number, on: boolean, identity?: AccountIdentity) => call<unknown>("api_collect", { id, on, ...accountIdentityArgs(identity) }),
  follow: (uid: number, on: boolean, identity?: AccountIdentity) => call<unknown>("api_follow", { uid, on, ...accountIdentityArgs(identity) }),

  /* 线路（数据源）：由当前激活的视频源声明与管理 */
  lineState: () => call<LineState>("line_state"),
  lineSet: (url: string) => call<string>("line_set", { url }),
  lineCustomSet: (url: string) => call<LineApply>("line_custom_set", { url }),
  lineReset: () => call<LineApply>("line_reset"),
  lineCancel: () => call<void>("line_cancel"),
  lineMirrors: () => call<LineMirrors>("line_mirrors"),
  lineProbe: (urls: string[]) => call<LineProbe[]>("line_probe", { urls }),
  lineAuto: () => call<LineAuto>("line_auto"),
  /* 当前为备选线路时尝试切回主线路（不清会话） */
  lineTryMain: () => call<LineTryMain>("line_try_main"),
  /* 线路体检：按当前视频源的探活规则检测连通性 */
  lineHealth: () => call<LineHealth>("line_health"),

  /* 应用内代理：只影响本应用的上游网络请求。 */
  proxyState: () => call<ProxyState>("proxy_state"),
  proxySet: (mode: ProxyMode, url: string) => call<ProxyState>("proxy_set", { mode, url }),
  proxyTest: (mode: ProxyMode, url: string) => call<ProxyProbe>("proxy_test", { mode, url }),

  /* 视频源插件（QuickJS 沙箱 + 剪贴板口令 / JSON / 链接导入） */
  sourceState: () => call<SourceStateSnapshot>("source_state"),
  sourceIconsCached: (sourceIds: string[]): Promise<Record<string, string>> => {
    if (!sourceIds.length || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return Promise.resolve({});
    }
    return (invoke("source_icons_cached", { sourceIds }) as Promise<Record<string, string>>)
      .then((res) => (res && typeof res === "object" ? res : {}))
      .catch(() => ({}));
  },
  sourceIconGet: (sourceId: string, force = false): Promise<string | null> => {
    if (!sourceId || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return Promise.resolve(null);
    }
    return (invoke("source_icon_get", { sourceId, force }) as Promise<string | null>)
      .then((res) => (typeof res === "string" && res.startsWith("data:image/") ? res : null))
      .catch(() => null);
  },
  sourceImport: (input: string, activate = false) =>
    call<InstalledSourceSummary>("source_import", { input, activate }),
  sourceResolveImport: (input: string, activate = false) =>
    call<SourceResolveResult>("source_resolve_import", { input, activate }),
  sourcePreviewImport: (input: string) =>
    call<SourceImportPreview>("source_preview_import", { input }),
  sourceCommitPreview: (previewId: string, selectedIds?: string[] | null, activate = false) =>
    call<SourceResolveResult>("source_commit_preview", {
      previewId,
      selectedIds: selectedIds ?? null,
      activate,
    }),
  sourceDiscardPreview: (previewId: string) =>
    call<void>("source_discard_preview", { previewId }),
  sourceResolveFileImport: (id: string, activate = false) =>
    call<SourceResolveResult>("source_resolve_file_import", { id, activate }),
  sourceImportSubscription: (items: SubscriptionSiteInput[], activateFirst = true) =>
    call<SubscriptionImportOutcome>("source_import_subscription", { items, activateFirst }),
  sourceProbeSubscription: (items: SubscriptionSiteInput[]) =>
    call<SubscriptionProbeResult[]>("source_probe_subscription", { items }),
  sourceActivate: (id: string | null) => {
    bumpSourceChangeEpoch();
    return call<SourceStateSnapshot>("source_activate", { id });
  },
  sourceRollback: (id: string) => call<InstalledSourceSummary>("source_rollback", { id }),
  sourceRemove: (id: string) => call<SourceStateSnapshot>("source_remove", { id }),
  sourceRemoveMany: (ids: string[]) => call<SourceStateSnapshot>("source_remove_many", { ids }),
  sourceSetAllowUntrusted: (allow: boolean) =>
    call<SourceStateSnapshot>("source_set_allow_untrusted", { allow }),
  sourceCreateShareLink: (ids: string[]) => call<string>("source_create_share_link", { ids }),
  sourceCheckUpdate: (id: string) => call<SourceUpdateOutcome>("source_check_update", { id }),
  sourceTest: (id: string, query?: string) =>
    call<SourceTestOutcome>("source_test", { id, query: query ?? null }),
  sourceCookieStatus: (id: string) =>
    call<SourceCookieStatus>("source_cookie_status", { id }),
  sourceCookieListAll: () =>
    call<SourceCookieOverviewItem[]>("source_cookie_list_all"),
  sourceImportCookies: (id: string, raw: string) =>
    call<SourceCookieStatus>("source_import_cookies", { id, raw }),
  sourceClearCookies: (id: string, origin?: string | null) =>
    call<SourceCookieStatus>("source_clear_cookies", { id, origin: origin ?? null }),
  sourceClearAllCookies: () =>
    call<void>("source_clear_all_cookies"),
  sourceVerifySite: (id: string) =>
    call<SourceSiteVerifyResult>("source_verify_site", { id }),
  sourceSessions: (): Promise<Record<string, SourceSessionSummary>> =>
    invoke<Record<string, SourceSessionSummary>>("source_sessions").catch(() => ({})),
  sourceVideoDetail: (sourceId: string, id: number): Promise<Detail> =>
    invoke<Detail>("source_video_detail", { sourceId, id }),
  sourcePostDetail: (sourceId: string, id: number): Promise<Post> =>
    invoke<Post>("source_post_detail", { sourceId, id }),
  sourceSearch: <T = VideoCard>(sourceId: string, q: string, page = 1, size = 20, kind?: "video" | "post"): Promise<Paged<T>> =>
    invoke<Paged<T>>("source_search", { sourceId, q, page, size, kind: kind ?? null }),
  browserVerifyFocus: () => invoke<void>("browser_verify_focus"),
  browserVerifyCancel: () => invoke<void>("browser_verify_cancel"),
  browserVerifyConfirm: () => invoke<boolean>("browser_verify_confirm"),
  browserVerifyReload: () => invoke<boolean>("browser_verify_reload"),
  browserVerifyBounds: (x: number, y: number, width: number, height: number) =>
    invoke<void>("browser_verify_bounds", { x, y, width, height }),
  sourceTakeDeepLink: () => call<string | null>("source_take_deep_link"),
  sourceBrowserFetchComplete: (requestId: string, token: string, result: BrowserFetchBridgeResult) =>
    call<void>("source_browser_fetch_complete", { requestId, token, result }),
  sourceLanPushStart: async () => {
    await syncAndroidLanInterfaces();
    return call<LanPushSession>("source_lan_push_start");
  },
  sourceLanPushStop: () => call<void>("source_lan_push_stop"),
  sourceLanPushStatus: () => call<LanPushStatus>("source_lan_push_status"),
  sourceLanPushToTv: (targetUrl: string, includeSource: boolean, sync?: TvSyncData | null) =>
    call<LanPushClientResult>("source_lan_push_to_tv", { targetUrl, includeSource, sync: sync ?? null }),
  tvPeerStart: async (deviceName?: string) => {
    await syncAndroidLanInterfaces();
    return call<LanPushSession>("tv_peer_start", { deviceName: deviceName ?? null });
  },
  tvPeerUpdateSnapshot: (snapshot: TvSyncData) => call<void>("tv_peer_update_snapshot", { snapshot }),
  tvPeerDiscover: async () => {
    await syncAndroidLanInterfaces();
    return call<DiscoveredTv[]>("tv_peer_discover");
  },
  tvPeerList: () => call<PairedPeerSummary[]>("tv_peer_list"),
  tvPeerRemove: (pairId: string) => call<PairedPeerSummary[]>("tv_peer_remove", { pairId }),
  tvPeerPairQr: (targetUrl: string, phoneName: string, includeSource: boolean, sync?: TvSyncData | null) =>
    call<TvBidirectionalSyncResult>("tv_peer_pair_qr", { targetUrl, phoneName, includeSource, sync: sync ?? null }),
  tvPeerPairCode: (ip: string, port: number, code: string, phoneName: string, includeSource: boolean, sync?: TvSyncData | null) =>
    call<TvBidirectionalSyncResult>("tv_peer_pair_code", { ip, port, code, phoneName, includeSource, sync: sync ?? null }),
  tvPeerSync: (pairId: string, ipOverride?: string | null, portOverride?: number | null, includeSource = true, sync?: TvSyncData | null) =>
    call<TvBidirectionalSyncResult>("tv_peer_sync", { pairId, ipOverride: ipOverride ?? null, portOverride: portOverride ?? null, includeSource, sync: sync ?? null }),
  scanQrNative: () => invoke<NativeQrScanResult>("scan_qr_native"),

  /* 局域网互联 v2（跨端对称发现、加密握手、多源传输、分源片库同步与跨屏接力） */
  lanSessionStart: async (opts: {
    deviceName?: string | null;
    deviceKind: LanDeviceKind;
    edition: LanEdition;
    appVersion?: string;
    discoverable: boolean;
    allowBackground?: boolean | null;
  }) => {
    await syncAndroidLanInterfaces();
    return call<LanSessionInfo>("lan_session_start", {
      deviceName: opts.deviceName ?? null,
      deviceKind: opts.deviceKind,
      edition: opts.edition,
      appVersion: opts.appVersion ?? APP_VERSION,
      discoverable: opts.discoverable,
      allowBackground: opts.allowBackground ?? null,
    });
  },
  lanSessionStop: (opts?: { keepBackground?: boolean | null } | boolean) =>
    call<void>("lan_session_stop", {
      keepBackground: typeof opts === "boolean" ? opts : opts?.keepBackground ?? null,
    }),
  lanSessionUpdateConfig: (opts: { deviceName?: string | null; allowBackground?: boolean | null }) =>
    call<LanDeviceConfig>("lan_session_update_config", {
      deviceName: opts.deviceName ?? null,
      allowBackground: opts.allowBackground ?? null,
    }),
  lanGetConfig: () => call<LanDeviceConfig>("lan_get_config"),
  lanDiscoverRefresh: async () => {
    await syncAndroidLanInterfaces();
    return call<LanDiscoveredPeer[]>("lan_discover_refresh");
  },
  lanConnect: (opts: {
    ip: string;
    port: number;
    deviceId?: string | null;
    pairId?: string | null;
    code?: string | null;
    token?: string | null;
    wantRemember?: boolean;
  }) =>
    call<LanConnectResult>("lan_connect", {
      ip: opts.ip,
      port: opts.port,
      deviceId: opts.deviceId ?? null,
      pairId: opts.pairId ?? null,
      code: opts.code ?? null,
      token: opts.token ?? null,
      wantRemember: opts.wantRemember ?? true,
    }),
  lanConnectCancel: (reqId: string) => call<void>("lan_connect_cancel", { reqId }),
  lanRespondRequest: (reqId: string, accept: boolean, remember = true) =>
    call<void>("lan_respond_request", { reqId, accept, remember }),
  lanDisconnect: (sessionId: string) => call<void>("lan_disconnect", { sessionId }),
  lanFetchPeerCatalog: (sessionId: string) =>
    call<LanPeerCatalog>("lan_fetch_peer_catalog", { sessionId }),
  lanPushSources: (
    sessionId: string,
    sourceIds: string[],
    opts?: { overwriteConflicts?: boolean | null; activateFirstIfNone?: boolean | null; includeCookies?: boolean | null },
  ) =>
    call<LanSourceTransferReport>("lan_push_sources", {
      sessionId,
      sourceIds,
      overwriteConflicts: opts?.overwriteConflicts ?? null,
      activateFirstIfNone: opts?.activateFirstIfNone ?? null,
      includeCookies: opts?.includeCookies ?? null,
    }),
  lanPushSourceCookies: (sessionId: string, sourceId: string) =>
    call<LanCookiePushReport>("lan_push_source_cookies", { sessionId, sourceId }),
  lanPullSources: (
    sessionId: string,
    sourceIds: string[],
    opts?: { overwriteConflicts?: boolean | null },
  ) =>
    call<LanSourceTransferReport>("lan_pull_sources", {
      sessionId,
      sourceIds,
      overwriteConflicts: opts?.overwriteConflicts ?? null,
    }),
  lanSyncState: (sessionId: string, payload: LanSyncPayload) =>
    call<LanSyncStateResult>("lan_sync_state", { sessionId, payload }),
  lanUpdateLocalSnapshot: (snapshot: LanSyncPayload) =>
    call<void>("lan_update_local_snapshot", { snapshot }),
  lanSendHandoff: (opts: {
    sessionId?: string | null;
    pairId?: string | null;
    ip?: string | null;
    port?: number | null;
    payload: LanHandoffPayload;
  }) =>
    call<LanHandoffResult>("lan_send_handoff", {
      sessionId: opts.sessionId ?? null,
      pairId: opts.pairId ?? null,
      ip: opts.ip ?? null,
      port: opts.port ?? null,
      payload: opts.payload,
    }),
  lanListPeers: () => call<LanPairedPeerSummary[]>("lan_list_peers"),
  lanUnpairPeer: (pairId: string) => call<void>("lan_unpair_peer", { pairId }),

  /* 更新检查：对比 GitHub Release 的 tag */
  checkUpdate: (opts?: { edition?: "tv"; currentVersion?: string }) =>
    call<UpdateInfo>("check_update", opts),
  downloadAndroidUpdate: (expectedTag: string, onProgress: Channel<{ phase: string; percent: number | null }>) =>
    invoke<{ ok: boolean }>("download_android_update", { expectedTag, onProgress }),
  cancelAndroidUpdate: () => invoke<void>("cancel_android_update"),
  desktopUpdateCapability: () => invoke<DesktopUpdateCapability | null>("desktop_update_capability"),
  reserveDesktopUpdate: () => invoke<{ attemptId: number }>("reserve_desktop_update"),
  installDesktopUpdate: (expectedTag: string, attemptId: number, onProgress: Channel<DesktopUpdateProgress>) =>
    invoke<{ ok: boolean; restartRequired: boolean }>("install_desktop_update", { expectedTag, attemptId, onProgress }),
  cancelDesktopUpdate: (attemptId: number) => invoke<boolean>("cancel_desktop_update", { attemptId }),
  openUrl: (url: string) => call<void>("open_url", { url }),

  /* 官方语言包：仅拉取官方 Release 目录与下载校验，不开放任意第三方 URL / 文件导入 */
  i18nFetchRegistry: (forceRefresh = false) =>
    call<I18nRegistrySnapshot>("i18n_fetch_registry", { forceRefresh }),
  i18nDownloadPack: (locale: string) =>
    call<I18nInstalledPack>("i18n_download_pack", { locale }),
  i18nListInstalled: () => call<I18nInstalledPack[]>("i18n_list_installed"),
  i18nReadPack: (locale: string) => call<I18nLoadedPack>("i18n_read_pack", { locale }),
  i18nRemovePack: (locale: string) => call<I18nInstalledPack[]>("i18n_remove_pack", { locale }),
  danmakuTestServer: (opts: { serverUrl: string; token?: string | null; allowLocalHttp?: boolean }) =>
    invoke<DanmakuServerTestResult>("danmaku_test_server", {
      serverUrl: opts.serverUrl,
      token: opts.token ?? null,
      allowLocalHttp: Boolean(opts.allowLocalHttp),
    }),
  danmakuSearch: (opts: { serverUrl: string; token?: string | null; allowLocalHttp?: boolean; keyword: string }) =>
    invoke<DanmakuAnimeOption[]>("danmaku_search", {
      serverUrl: opts.serverUrl,
      token: opts.token ?? null,
      allowLocalHttp: Boolean(opts.allowLocalHttp),
      keyword: opts.keyword,
    }),
  danmakuBangumi: (opts: { serverUrl: string; token?: string | null; allowLocalHttp?: boolean; animeId: string }) =>
    invoke<DanmakuEpisodeOption[]>("danmaku_bangumi", {
      serverUrl: opts.serverUrl,
      token: opts.token ?? null,
      allowLocalHttp: Boolean(opts.allowLocalHttp),
      animeId: opts.animeId,
    }),
  danmakuMatch: (opts: {
    serverUrl: string;
    token?: string | null;
    allowLocalHttp?: boolean;
    title: string;
    episode?: number | null;
    episodeTitle?: string | null;
    totalEpisodes?: number | null;
  }) =>
    invoke<DanmakuMatchResult>("danmaku_match", {
      serverUrl: opts.serverUrl,
      token: opts.token ?? null,
      allowLocalHttp: Boolean(opts.allowLocalHttp),
      title: opts.title,
      episode: opts.episode ?? null,
      episodeTitle: opts.episodeTitle ?? null,
      totalEpisodes: opts.totalEpisodes ?? null,
    }),
  danmakuFetchComments: (opts: {
    serverUrl: string;
    token?: string | null;
    allowLocalHttp?: boolean;
    episodeId: string;
    chConvert?: number;
  }) =>
    invoke<DanmakuFetchResult>("danmaku_fetch_comments", {
      serverUrl: opts.serverUrl,
      token: opts.token ?? null,
      allowLocalHttp: Boolean(opts.allowLocalHttp),
      episodeId: opts.episodeId,
      chConvert: opts.chConvert ?? 0,
    }),
  danmakuFetchUrl: (opts: { url: string; headers?: Record<string, string> | null; allowLocalHttp?: boolean }) =>
    invoke<DanmakuFetchResult>("danmaku_fetch_url", {
      url: opts.url,
      headers: opts.headers ?? null,
      allowLocalHttp: Boolean(opts.allowLocalHttp),
    }),
  danmakuSourceFetch: (id: number, ep: number) =>
    invoke<DanmakuFetchResult | null>("danmaku_source_fetch", { id, ep }),
};

export type NativeQrScanResult = {
  outcome: "ok" | "cancelled" | "unavailable" | "busy" | "error";
  value?: string | null;
  detail?: string | null;
};

/* ── 更新检查 ───────────────────────────────────────────── */

export type UpdateAsset = {
  name: string;
  url: string;
  size?: number | null;
  sha256?: string | null;
};

export type DesktopUpdateCapability = { kind: "nsis" | "app" | "deb" | "rpm" } | { pendingRestart: true };
export type DesktopUpdateProgress = {
  phase: "connecting" | "downloading" | "verifying" | "installing" | "ready";
  percent: number | null;
};

export type UpdateInfo = {
  /** 当前平台对应的安装包；没有就是这次 release 没给本平台出包 */
  asset?: UpdateAsset | null;
  current: string;
  latest: string;
  tag?: string;
  desktop_update?: boolean;
  has_update: boolean;
  url: string;
  name?: string;
  published_at?: string;
  notes?: string;
};

/* ── 线路（数据源） ─────────────────────────────────────── */

export type LineItem = { name?: string; url: string; host?: string };
export type LineState = { base: string; default: string; fixed: LineItem[]; custom?: boolean };
export type LineApply = { base: string; custom: boolean };
export type LineMirrors = { source: string; script?: string; items: LineItem[]; recommended_source?: string; recommended: LineItem[] };
export type LineProbe = { url: string; ok: boolean; status?: number; ms: number; error?: string };
export type LineHealth = { base: string; ok: boolean; ms: number; status: number | null };

export type ProxyMode = "system" | "custom" | "off";
export type ProxyState = {
  mode: ProxyMode;
  /** 保存过的自定义地址，仅用于设置表单回填，不写入日志。 */
  url: string;
  /** 不含认证信息的实际出口。 */
  effective?: string | null;
  system_proxy?: boolean;
  env_proxy?: boolean;
};
export type ProxyProbe = { ok: boolean; status?: number | null; ms: number; error?: string; via?: string };

/** 自动选线：优先主线路，不可用时检测视频源提供的备选线路。 */
export type LineAutoCandidate = {
  tier: "main" | "cn" | "mirror";
  url: string;
  ok: boolean;
  reachable: boolean;
  ms: number;
  status: number | null;
};
export type LineAuto = {
  cancelled?: boolean;
  previous: string;
  base: string;
  switched: boolean;
  pick: {
    base: string;
    tier: "main" | "cn" | "mirror" | "none";
    ms: number;
    reason: string;
    candidates: LineAutoCandidate[];
  };
};

/** 回切默认线路的探测结果 */
export type LineTryMain = {
  cancelled?: boolean;
  previous: string;
  base: string;
  switched: boolean;
  probe: { ok: boolean; base: string; tier: string; ms: number; status: number | null };
};

export type CatalogSort = string | { key: string; name?: string; default?: boolean };

/** API key sent to the source; named sorts keep a stable key separate from the tab label. */
export const catalogSortKey = (sort?: CatalogSort): string =>
  typeof sort === "string" ? sort : sort?.key ?? "";

/** Default API key: the first sort flagged `default: true`, otherwise the first sort. */
export const catalogSortDefaultKey = (sorts?: readonly CatalogSort[]): string => {
  const list = sorts ?? [];
  const selected = list.find((sort) => typeof sort !== "string" && sort.default === true);
  return catalogSortKey(selected ?? list[0]);
};

export type CatalogPreview = {
  limit?: number;
  cate?: string;
  moreLabel?: string;
  moreCate?: string;
  moreName?: string;
  moreKind?: "channel" | "ranks";
};

export type CatalogChannel = {
  id: string;
  label: string;
  kind?: string;
  icon?: string;
  sorts?: CatalogSort[];
  preview?: CatalogPreview;
};

export type CatalogShortcut = {
  id: string;
  label: string;
  icon?: string;
  sorts?: CatalogSort[];
};

export type SourceCatalogConfig = {
  shortcuts?: CatalogShortcut[];
  channels?: CatalogChannel[];
  /** List sort options shown in the channel/tag/author-profile/topic sort menus; undeclared sources keep the local metric menu. */
  sorts?: CatalogSort[];
  /** Declaring author sorts keeps the directory in the source's returned order (default key is passed as `sort`); no sort menu is rendered. */
  authorSorts?: CatalogSort[];
};

export type SourceLinksConfig = {
  videoIdPathPattern?: string;
};

export type AuthFieldType = "text" | "email" | "tel" | "password" | "code" | "captcha" | "turnstile";

export type SourceAuthField = {
  name: string;
  type: AuthFieldType;
  label: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  autoComplete?: string;
  confirmOf?: string;
  targetField?: string;
  purpose?: string;
  sendLabel?: string;
  cooldownSecs?: number;
  siteKey?: string;
  action?: string;
};

export type SourceAuthFormConfig = {
  enabled?: boolean;
  fields?: SourceAuthField[];
  submitLabel?: string;
  notice?: string;
};

export type SourceAccountFeatures = {
  favorites?: boolean;
  history?: boolean;
  following?: boolean;
  profile?: boolean;
};

export type SourceAccountConfig = {
  login?: SourceAuthFormConfig;
  register?: SourceAuthFormConfig;
  features?: SourceAccountFeatures;
};

export type ResolvedAccountFeatures = {
  favorites: boolean;
  history: boolean;
  following: boolean;
  profile: boolean;
};

export type AuthSubmitExtra = {
  fields?: Record<string, string>;
  challenges?: Record<string, string>;
  sourceId?: string;
};

export type AuthSendCodeInput = {
  mode: "login" | "register";
  field: string;
  target: string;
  purpose?: string;
  fields?: Record<string, string>;
  challenges?: Record<string, string>;
};

export type AuthSendCodeResult = {
  ok: boolean;
  cooldownSecs: number;
  message?: string;
};

export type AuthCaptchaInput = {
  mode: "login" | "register";
  field: string;
  purpose?: string;
};

export type AuthCaptchaResult = {
  challengeId?: string;
  image: string;
  expiresInSecs?: number;
};

export const DEFAULT_ACCOUNT_FEATURES: ResolvedAccountFeatures = {
  favorites: true,
  history: true,
  following: true,
  profile: true,
};

export function resolveAccountFeatures(source: InstalledSourceSummary | null): ResolvedAccountFeatures {
  const f = source?.account?.features;
  if (!f) return DEFAULT_ACCOUNT_FEATURES;
  return {
    favorites: f.favorites !== false,
    history: f.history !== false,
    following: f.following !== false,
    profile: f.profile !== false,
  };
}

export function canSilentReloginForSource(source: InstalledSourceSummary | null): boolean {
  const fields = source?.account?.login?.fields;
  if (!fields || fields.length === 0) return true;
  return !fields.some((f) => f.type === "code" || f.type === "captcha" || f.type === "turnstile");
}

export type SourceCapabilities = {
  home: boolean;
  search: boolean;
  catalog: { categories: boolean; topics?: boolean; tags: boolean; rankings: boolean; authors?: boolean };
  detail: { episodes: boolean; related: boolean; comments: boolean };
  playback: SourcePlaybackCapabilities;
  posts: boolean;
  account: boolean;
  lines: boolean;
};

export type InstalledSourceSummary = {
  id: string;
  name: string;
  version: string;
  previousVersion?: string | null;
  description: string;
  author: string;
  apiVersion: string;
  runtimeKind: string;
  origins: string[];
  networkMode?: "http" | "browser";
  coverAspect?: "portrait" | "landscape" | "square";
  capabilities: SourceCapabilities;
  catalog?: SourceCatalogConfig;
  links?: SourceLinksConfig;
  account?: SourceAccountConfig;
  updateUrls: string[];
  signature: { status: "trusted" | "self_signed" | "unsigned" | string; keyId: string; fingerprint: string };
  installedAt: number;
  active: boolean;
};

export type SourceStateSnapshot = {
  activeSourceId: string | null;
  allowUntrusted: boolean;
  sources: InstalledSourceSummary[];
};

export function hasBrowsableSourceOrigin(origins: readonly string[] | null | undefined): boolean {
  if (!origins || origins.length === 0) return false;
  for (const raw of origins) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("https://") && !lower.startsWith("https://*.")) {
      return true;
    }
  }
  return false;
}

export type BrowserFetchBridgeResult = {
  ok: boolean;
  status: number;
  url: string;
  value?: string;
  loadSeq?: number;
  userCancelled?: boolean;
  userConfirmed?: boolean;
  hiddenOnNav?: boolean;
  cookies: Record<string, string>;
  error?: string;
};

export type SourceUpdateOutcome = {
  updated: boolean;
  fromVersion: string;
  toVersion: string;
  summary: InstalledSourceSummary;
};

export type SourceTestOutcome = {
  ok: boolean;
  ms: number;
  method: string;
  itemCount: number;
  sampleTitle?: string | null;
  error?: string | null;
};

export type SourceCookieOriginSummary = {
  origin: string;
  count: number;
  cookieNames: string[];
  hasClearance: boolean;
  source: "browser" | "manual" | "auto" | "lan" | string;
  updatedAt: number;
};

export type SourceCookieStatus = {
  cookieCount: number;
  manualCount: number;
  clearanceCount: number;
  hasClearance: boolean;
  hasLearnedUa: boolean;
  preferBrowser: boolean;
  updatedAt?: number | null;
  origins?: SourceCookieOriginSummary[];
};

export type SourceCookieOverviewItem = {
  sourceId: string;
  sourceName: string;
  status: SourceCookieStatus;
};

export type SourceCookiesUpdatedEvent = {
  sourceId: string | null;
  sourceName?: string | null;
  fromLan: boolean;
  fromName?: string | null;
  cookieCount: number;
  originCount?: number;
};

export type LanCookiePushReport = {
  sourceId: string;
  cookieCount: number;
  originCount: number;
};

export type SourceSiteVerifyResult = {
  verified: boolean;
  nativeVerified: boolean;
  status: SourceCookieStatus;
};

export type SubscriptionSitePreview = {
  id: string;
  key: string;
  name: string;
  api: string;
  origin: string;
  installed: boolean;
};

export type SubscriptionPreview = {
  format: string;
  totalCount: number;
  skippedHttpCount: number;
  skippedUnsupportedCount: number;
  items: SubscriptionSitePreview[];
};

export type BundleImportFailure = {
  id: string;
  name: string;
  error: string;
};

export type SourcePreviewInstallStatus = "new" | "upgrade" | "same" | "downgrade" | "conflict";

export type SourcePreviewItem = {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  origins: string[];
  networkMode?: "http" | "browser";
  capabilities: SourceCapabilities;
  signature: { status: "trusted" | "self_signed" | "unsigned" | string; keyId: string; fingerprint: string };
  codeBytes: number;
  hasUpdateUrls: boolean;
  installStatus: SourcePreviewInstallStatus;
  installedVersion?: string | null;
  installedActive: boolean;
};

export type SourceImportPreview =
  | { kind: "single"; previewId: string; sourceHost?: string | null; item: SourcePreviewItem }
  | {
      kind: "bundle";
      previewId: string;
      sourceHost?: string | null;
      items: SourcePreviewItem[];
      invalid: { id: string; name: string; error: string }[];
    }
  | { kind: "subscription"; sourceHost?: string | null; preview: SubscriptionPreview };

export type SourceResolveResult =
  | { kind: "imported"; summary: InstalledSourceSummary }
  | {
      kind: "bundleImported";
      imported: InstalledSourceSummary[];
      failed: BundleImportFailure[];
      activeSourceId: string | null;
    }
  | { kind: "subscription"; preview: SubscriptionPreview };

export type SubscriptionSiteInput = {
  id?: string;
  name: string;
  api: string;
};

export type SubscriptionProbeResult = {
  id: string;
  ok: boolean;
  ms: number;
  playable: boolean;
  reason: string | null;
};

export type SubscriptionImportFailure = {
  name: string;
  api: string;
  error: string;
};

export type SubscriptionImportOutcome = {
  imported: InstalledSourceSummary[];
  failed: SubscriptionImportFailure[];
  activeSourceId: string | null;
};

export type LanPushSession = {
  url: string;
  ip: string;
  port: number;
  token: string;
  code?: string;
  deviceId?: string;
  name?: string;
};

export type TvSyncHistoryItem = {
  id: number;
  ep: number;
  t: number;
  dur: number;
  at: number;
};

export type TvSyncContentPrefs = {
  blockedTags: string[];
  pinnedTags: string[];
  paused: boolean;
  hideUntagged: boolean;
};

export type TvSyncData = {
  favs: number[];
  postFavs: number[];
  history: TvSyncHistoryItem[];
  contentPreferences?: TvSyncContentPrefs | null;
  preferHevc?: boolean | null;
  autoLine?: boolean | null;
  lineBase?: string | null;
};

export type TvSyncEnvelope = {
  syncId: number;
  source?: InstalledSourceSummary | null;
  sync: TvSyncData;
  peerName?: string | null;
};

export type PairedPeerSummary = {
  pairId: string;
  peerDeviceId: string;
  name: string;
  lastIp: string;
  lastPort: number;
  pairedAt: number;
  lastSyncedAt: number;
};

export type DiscoveredTv = {
  deviceId: string;
  name: string;
  ip: string;
  port: number;
  pairing: boolean;
  pairId?: string | null;
  lastSyncedAt?: number | null;
};

export type TvBidirectionalSyncResult = {
  ok: boolean;
  pairId?: string | null;
  tvName: string;
  tvIp: string;
  sourceName?: string | null;
  sourceVersion?: string | null;
  pushedFavs: number;
  pushedPostFavs: number;
  pushedHistory: number;
  tvSync: TvSyncData;
  importedSourceFromTv?: InstalledSourceSummary | null;
  legacySourceOnly: boolean;
};

export type LanPushClientResult = {
  ok: boolean;
  sourceName?: string | null;
  sourceVersion?: string | null;
  syncedFavs: number;
  syncedPostFavs: number;
  syncedHistory: number;
  legacySourceOnly: boolean;
};

export type {
  LanCatalogItem,
  LanCatalogStatus,
  LanConnectResult,
  LanConnectStatus,
  LanDeviceConfig,
  LanDeviceKind,
  LanDiscoveredPeer,
  LanEdition,
  LanHandoffEvent,
  LanHandoffKind,
  LanHandoffPayload,
  LanHandoffResult,
  LanIncomingRequest,
  LanOutgoingSas,
  LanPairedPeerSummary,
  LanPeerCatalog,
  LanSessionClosedEvent,
  LanSessionConnectedEvent,
  LanSessionInfo,
  LanSourceLibraryBucket,
  LanSourceOrgEntry,
  LanSourcesReceivedEvent,
  LanSourceTransferFailure,
  LanSourceTransferReport,
  LanSyncContentPrefs,
  LanSyncPayload,
  LanSyncPlaybackPrefs,
  LanSyncReceivedEvent,
  LanSyncStateResult,
} from "../lan/types";

export type LanPushStatus = {
  active: boolean;
  pairing?: boolean;
  url?: string | null;
  code?: string | null;
  lastImported?: InstalledSourceSummary | null;
  lastSync?: TvSyncEnvelope | null;
};

/* ── 官方语言包 ─────────────────────────────────────────── */

export type I18nRegistryPack = {
  locale: string;
  name: string;
  nativeName: string;
  htmlLang: string;
  dir: string;
  tier: "official" | "community" | string;
  packVersion: string;
  author: string;
  translatedKeys: number;
  totalKeys: number;
  coverage: number;
  sizeBytes: number;
  fileSha256: string;
  asset: string;
};

export type I18nRegistrySnapshot = {
  revision: number;
  generatedAt: string;
  sourceKeyCount: number;
  packs: I18nRegistryPack[];
  stale: boolean;
  verifiedSignature: boolean;
  fetchedAt: number;
};

export type I18nInstalledPack = {
  locale: string;
  name: string;
  nativeName: string;
  htmlLang: string;
  dir: string;
  packVersion: string;
  author: string;
  fileSha256: string;
  sizeBytes: number;
  installedAt: number;
  coverage?: number;
  tier?: string;
};

export type I18nLoadedPack = {
  locale: string;
  name: string;
  nativeName: string;
  htmlLang: string;
  dir: string;
  packVersion: string;
  author: string;
  fileSha256: string;
  messages: Record<string, string>;
};

export type I18nDownloadProgress = {
  locale: string;
  phase: "connecting" | "downloading" | "verifying" | "saving" | "ready" | "error";
  downloaded: number;
  total: number | null;
  percent: number | null;
};

export type SourceSessionSummary = {
  userId: number;
  origin: string;
};

/** `https://a.b/c` → `a.b`（线路展示用） */
export const hostOf = (url: string) => {
  try { return new URL(url).host; } catch { return url.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); }
};

/* ── 自检：验证 webview → 本地协议 → 上游 的取流链路 ───────── */
export async function selfTest(): Promise<string> {
  const steps: string[] = [];
  try {
    const feed = await api.feed(1, 1);
    const firstId = feed?.items?.[0]?.id;
    if (!firstId) return "skip:no-item";
    const detail = await api.video(firstId).catch(() => null);
    const ep = detail?.episodes?.[0]?.ep_num ?? 1;
    const info = await api.play(firstId, ep);
    const playUrl = info?.streams?.main || info?.video_url || info?.streams?.hevc || info?.video_url_hevc || "";
    steps.push(`play:${playUrl ? "ok" : "empty"}`);
    if (!playUrl) return steps.join(" | ");
    const hlsUrl = `${LOCAL}/hls?u=${encodeURIComponent(playUrl)}`;
    const r1 = await fetch(hlsUrl);
    const txt = await r1.text();
    steps.push(`hls:${r1.status}/${txt.length}/${txt.startsWith("#EXTM3U") ? "m3u8" : "bad"}`);
    const keyLine = txt.split("\n").find((l) => l.startsWith("#EXT-X-KEY"));
    if (keyLine) {
      const m = keyLine.match(/URI="([^"]+)"/);
      if (m) {
        const rustUrl = m[1];
        // A/B：用 JS 重新编码同一条上游地址（不在日志中输出原始 key URL）
        const inner = decodeURIComponent(rustUrl.split("?u=")[1] || "");
        try {
          const rk = await fetch(rustUrl);
          const bk = await rk.arrayBuffer();
          steps.push(`keyRust:${rk.status}/${bk.byteLength}`);
        } catch (e) { steps.push(`keyRust:throw:${(e as Error).message.slice(0, 30)}`); }
        try {
          const rk2 = await fetch(`${LOCAL}/seg?u=${encodeURIComponent(inner)}`);
          const bk2 = await rk2.arrayBuffer();
          steps.push(`keyJs:${rk2.status}/${bk2.byteLength}`);
        } catch (e) { steps.push(`keyJs:throw:${(e as Error).message.slice(0, 30)}`); }
      }
    }
    const segLine = txt.split("\n").find((l) => l && !l.startsWith("#") && l.includes("/seg?u="));
    if (segLine) {
      try {
        const r2 = await fetch(segLine.trim());
        const buf = await r2.arrayBuffer();
        steps.push(`seg:${r2.status}/${buf.byteLength}`);
      } catch (e) { steps.push(`seg:throw:${(e as Error).message.slice(0, 40)}`); }
    } else steps.push("seg:no-line");
  } catch (e) {
    steps.push(`err:${(e as Error).message.slice(0, 60)}`);
  }
  return steps.join(" | ");
}

/* ── 格式化 ─────────────────────────────────────────────── */

export const fmt = (n: number | undefined) => {
  const v = Number(n) || 0;
  if (v >= 100_000_000) return tr("shared.n00m", (v / 100_000_000).toFixed(1).replace(/\.0$/, ""));
  if (v >= 10_000) return tr("shared.n0k", (v / 10_000).toFixed(1).replace(/\.0$/, ""));
  return String(v);
};

export const fmtTime = (s: number) => {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  return `${m}:${ss.toString().padStart(2, "0")}`;
};
