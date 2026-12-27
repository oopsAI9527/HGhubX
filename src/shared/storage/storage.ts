export const UPDATE_DISMISSED_KEY = "hghubx_update_dismissed_v1";

export const STORAGE_KEYS = {
  app: "hghubx_app_v1",
  seasonLinks: "hghubx_season_links_v1",
  swipeEp: "hghubx_swipe_ep_v2",
  theme: "hghubx_theme",
  boldText: "hghubx_bold_text_v1",
  autoLine: "hghubx_auto_line",
  locale: "hghubx_locale",
  haptic: "hghubx_haptic_v1",
  homePages: "hghubx_home_pages_v1",
  tagsCache: "hghubx_tags_cache_v1",
  sourceLibrary: "hghubx_source_library_v1",
  sourceOrganization: "hghubx_source_organization_v1",
  sourceChecks: "hghubx_source_checks_v1",
  recentSources: "hghubx_recent_sources_v1",
  favoriteDetails: "hghubx_favorite_details_v1",
  favoriteOrder: "hghubx_favorite_order_v1",
  updateDismissed: UPDATE_DISMISSED_KEY,
  localeBarDismissed: "hghubx_locale_bar_dismissed_v1",
  lanBgSync: "hghubx_lan_bg_sync_v1",
  androidUiStyle: "hghubx_android_ui_style_v1",
  dynamicColor: "hghubx_dynamic_color_v1",
  dynamicColorStyle: "hghubx_dynamic_color_style_v1",
  dynamicColorSpec: "hghubx_dynamic_color_spec_v1",
  dynamicColorCache: "hghubx_dynamic_color_cache_v1",
  librarySource: "hghubx_library_source_v1",
  lastLibrary: "hghubx_last_library_v1",
  directPlayer: "hghubx_direct_player_v1",
  backgroundPlay: "hghubx_bg_play_v1",
  autoPip: "hghubx_auto_pip_v1",
  miniPip: "hghubx_mini_pip_v1",
  sourceCoverAspect: "hghubx_source_cover_aspect_v1",
  portraitDock: "hghubx_portrait_dock",
  danmakuConfig: "hghubx_danmaku_config_v1",
  danmakuBindings: "hghubx_danmaku_bindings_v1",
} as const;

type StorageKey = typeof STORAGE_KEYS[keyof typeof STORAGE_KEYS];

// 旧名称仅用于升级迁移，运行期始终向 HGhubX 的键写入。
const LEGACY_KEYS: Partial<Record<StorageKey, string>> = {
  hghubx_app_v1: "hghub_app_v1",
  hghubx_swipe_ep_v2: "hghub_swipe_ep_v2",
  hghubx_theme: "hghub_theme",
  hghubx_auto_line: "hg.autoLine",
};

const cleanedLegacyKeys = new Set<string>();

/** 新键优先；确认旧数据已写入新键后才删除旧键。存储写入失败仍可读取旧数据。 */
export function readStorage(key: StorageKey): string | null {
  try {
    const legacyKey = LEGACY_KEYS[key];
    const current = localStorage.getItem(key);
    if (!legacyKey) return current;
    if (current !== null) {
      if (!cleanedLegacyKeys.has(legacyKey)) {
        try {
          if (localStorage.getItem(legacyKey) !== null) {
            localStorage.removeItem(legacyKey);
          }
          cleanedLegacyKeys.add(legacyKey);
        } catch { /* 下次启动重试清理 */ }
      }
      return current;
    }
    if (cleanedLegacyKeys.has(legacyKey)) return null;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy === null) {
      cleanedLegacyKeys.add(legacyKey);
      return null;
    }
    try {
      localStorage.setItem(key, legacy);
      if (localStorage.getItem(key) === legacy) {
        localStorage.removeItem(legacyKey);
        cleanedLegacyKeys.add(legacyKey);
      }
    } catch { /* 配额不足或禁止写入时保留旧数据，下次启动重试 */ }
    return legacy;
  } catch {
    return null;
  }
}

/** 读取用户已选择「此版忽略」的应用更新版本标识；存储不可用时安全返回空串。 */
export function readDismissedUpdateTag(): string {
  try {
    return (localStorage.getItem(UPDATE_DISMISSED_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

/** 写入已忽略的应用更新版本标识（空串时清除）；存储异常时静默忽略。 */
export function writeDismissedUpdateTag(tag: string): void {
  const normalized = tag.trim();
  try {
    if (normalized) localStorage.setItem(UPDATE_DISMISSED_KEY, normalized);
    else localStorage.removeItem(UPDATE_DISMISSED_KEY);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取底部语言快捷条收起状态；存储不可用时安全返回 false。 */
export function readLocaleBarDismissed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.localeBarDismissed) === "1";
  } catch {
    return false;
  }
}

/** 写入底部语言快捷条收起状态；存储异常时静默忽略。 */
export function writeLocaleBarDismissed(dismissed: boolean): void {
  try {
    if (dismissed) localStorage.setItem(STORAGE_KEYS.localeBarDismissed, "1");
    else localStorage.removeItem(STORAGE_KEYS.localeBarDismissed);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取局域网互联后台已配对同步监听开关（默认关闭）；存储不可用时安全返回 false。 */
export function readLanBgSync(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.lanBgSync) === "1";
  } catch {
    return false;
  }
}

/** 写入局域网互联后台已配对同步监听开关；存储异常时静默忽略。 */
export function writeLanBgSync(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(STORAGE_KEYS.lanBgSync, "1");
    else localStorage.removeItem(STORAGE_KEYS.lanBgSync);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export const BOLD_TEXT_PREFERENCES = ["system", "on", "off"] as const;
export type BoldTextPreference = (typeof BOLD_TEXT_PREFERENCES)[number];
export const DEFAULT_BOLD_TEXT_PREFERENCE: BoldTextPreference = "system";

export function normalizeBoldTextPreference(raw: unknown): BoldTextPreference {
  if (raw === "on" || raw === "off" || raw === "system") return raw;
  return DEFAULT_BOLD_TEXT_PREFERENCE;
}

/** 读取全局字体加粗偏好（默认 system 跟随系统，支持 on/off 手动覆写）；存储不可用时安全回退 system。 */
export function readBoldTextPreference(): BoldTextPreference {
  try {
    return normalizeBoldTextPreference(localStorage.getItem(STORAGE_KEYS.boldText));
  } catch {
    return DEFAULT_BOLD_TEXT_PREFERENCE;
  }
}

/** 写入全局字体加粗偏好；存储异常时静默忽略并保持当前内存态生效。 */
export function writeBoldTextPreference(pref: BoldTextPreference): void {
  const normalized = normalizeBoldTextPreference(pref);
  try {
    localStorage.setItem(STORAGE_KEYS.boldText, normalized);
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取 Android Material You 动态取色偏好（默认开启，仅在支持的设备上生效）；存储不可用时安全返回 true。 */
export function readDynamicColorEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.dynamicColor);
    return raw !== "0" && raw !== "false";
  } catch {
    return true;
  }
}

export const ANDROID_UI_STYLES = ["classic", "md3"] as const;
export type AndroidUiStyle = (typeof ANDROID_UI_STYLES)[number];
export const DEFAULT_ANDROID_UI_STYLE: AndroidUiStyle = "classic";

export function normalizeAndroidUiStyle(raw: unknown): AndroidUiStyle {
  return raw === "md3" ? "md3" : DEFAULT_ANDROID_UI_STYLE;
}

/** 读取 Android 标准版界面风格偏好（默认 classic 经典风格，可切换 md3）；非法或存储不可用时回退 classic。 */
export function readAndroidUiStyle(): AndroidUiStyle {
  try {
    return normalizeAndroidUiStyle(localStorage.getItem(STORAGE_KEYS.androidUiStyle));
  } catch {
    return DEFAULT_ANDROID_UI_STYLE;
  }
}

/** 写入 Android 标准版界面风格偏好；存储异常时静默忽略。 */
export function writeAndroidUiStyle(style: AndroidUiStyle): void {
  try {
    localStorage.setItem(STORAGE_KEYS.androidUiStyle, normalizeAndroidUiStyle(style));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 写入 Android Material You 动态取色偏好；存储异常时静默忽略。 */
export function writeDynamicColorEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.dynamicColor, enabled ? "1" : "0");
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export const DYNAMIC_COLOR_STYLES = [
  "TonalSpot",
  "Neutral",
  "Vibrant",
  "Expressive",
  "Rainbow",
  "FruitSalad",
  "Monochrome",
  "Fidelity",
  "Content",
] as const;

export type DynamicColorStyle = (typeof DYNAMIC_COLOR_STYLES)[number];
export const DEFAULT_DYNAMIC_COLOR_STYLE: DynamicColorStyle = "TonalSpot";

export const DYNAMIC_COLOR_SPECS = [
  "SPEC_2021",
  "SPEC_2025",
] as const;

export type DynamicColorSpec = (typeof DYNAMIC_COLOR_SPECS)[number];
export const DEFAULT_DYNAMIC_COLOR_SPEC: DynamicColorSpec = "SPEC_2025";

export function normalizeDynamicColorStyle(raw: unknown): DynamicColorStyle {
  if (typeof raw === "string") {
    const found = DYNAMIC_COLOR_STYLES.find((item) => item === raw);
    if (found) return found;
  }
  return DEFAULT_DYNAMIC_COLOR_STYLE;
}

/** 读取 Android Material You 色彩风格偏好（默认 TonalSpot）；非法或存储不可用时回退默认值。 */
export function readDynamicColorStyle(): DynamicColorStyle {
  try {
    return normalizeDynamicColorStyle(localStorage.getItem(STORAGE_KEYS.dynamicColorStyle));
  } catch {
    return DEFAULT_DYNAMIC_COLOR_STYLE;
  }
}

/** 写入 Android Material You 色彩风格偏好；存储异常时静默忽略。 */
export function writeDynamicColorStyle(style: DynamicColorStyle): void {
  try {
    localStorage.setItem(STORAGE_KEYS.dynamicColorStyle, normalizeDynamicColorStyle(style));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export function normalizeDynamicColorSpec(raw: unknown): DynamicColorSpec {
  if (typeof raw === "string") {
    const found = DYNAMIC_COLOR_SPECS.find((item) => item === raw);
    if (found) return found;
  }
  return DEFAULT_DYNAMIC_COLOR_SPEC;
}

/** 读取 Android Material You 色彩标准偏好（默认 SPEC_2025）；非法或存储不可用时回退默认值。 */
export function readDynamicColorSpec(): DynamicColorSpec {
  try {
    return normalizeDynamicColorSpec(localStorage.getItem(STORAGE_KEYS.dynamicColorSpec));
  } catch {
    return DEFAULT_DYNAMIC_COLOR_SPEC;
  }
}

/** 写入 Android Material You 色彩标准偏好；存储异常时静默忽略。 */
export function writeDynamicColorSpec(spec: DynamicColorSpec): void {
  try {
    localStorage.setItem(STORAGE_KEYS.dynamicColorSpec, normalizeDynamicColorSpec(spec));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取后台播放开关（默认关闭）；存储不可用时安全返回 false。 */
export function readBackgroundPlay(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.backgroundPlay) === "1";
  } catch {
    return false;
  }
}

/** 写入后台播放开关；存储异常时静默忽略。 */
export function writeBackgroundPlay(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.backgroundPlay, enabled ? "1" : "0");
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 读取自动画中画开关（默认开启）；仅显式关闭（"0"）时返回 false，存储不可用时安全回退 true。 */
export function readAutoPip(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.autoPip) !== "0";
  } catch {
    return true;
  }
}

/** 写入自动画中画开关；存储异常时静默忽略。 */
export function writeAutoPip(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.autoPip, enabled ? "1" : "0");
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export type PortraitDockSide = "left" | "right";
export type PortraitDockPref = {
  side: PortraitDockSide;
  xRatio: number;
};

/** 读取桌面端竖屏高度最大化模式的水平停靠偏好；无记录、内容损坏或存储受限时返回 null。 */
export function readPortraitDockPref(): PortraitDockPref | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.portraitDock);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const side = record.side === "left" || record.side === "right" ? record.side : null;
    const xRatio = typeof record.xRatio === "number" && Number.isFinite(record.xRatio)
      ? Math.max(0, Math.min(1, record.xRatio))
      : null;
    if (!side || xRatio === null) return null;
    return { side, xRatio };
  } catch {
    return null;
  }
}

/** 写入桌面端竖屏高度最大化模式的水平停靠偏好；存储异常时静默忽略。 */
export function writePortraitDockPref(pref: PortraitDockPref): void {
  const side: PortraitDockSide = pref.side === "left" ? "left" : "right";
  const xRatio = Number.isFinite(pref.xRatio)
    ? Math.round(Math.max(0, Math.min(1, pref.xRatio)) * 10000) / 10000
    : (side === "left" ? 0 : 1);
  try {
    localStorage.setItem(STORAGE_KEYS.portraitDock, JSON.stringify({ side, xRatio }));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

export type DesktopMiniPipPref = {
  xRatio: number;
  yRatio: number;
  landscapeWidth?: number;
  landscapeHeight?: number;
  portraitWidth?: number;
  portraitHeight?: number;
};

function sanitizePositiveDim(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 150 && value <= 4096
    ? Math.round(value)
    : undefined;
}

/** 读取桌面三端迷你悬浮小窗的位置与尺寸偏好；无记录或异常时返回 null。 */
export function readDesktopMiniPipPref(): DesktopMiniPipPref | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.miniPip);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const xRatio = typeof record.xRatio === "number" && Number.isFinite(record.xRatio)
      ? Math.max(0, Math.min(1, record.xRatio))
      : 1;
    const yRatio = typeof record.yRatio === "number" && Number.isFinite(record.yRatio)
      ? Math.max(0, Math.min(1, record.yRatio))
      : 1;
    return {
      xRatio,
      yRatio,
      landscapeWidth: sanitizePositiveDim(record.landscapeWidth),
      landscapeHeight: sanitizePositiveDim(record.landscapeHeight),
      portraitWidth: sanitizePositiveDim(record.portraitWidth),
      portraitHeight: sanitizePositiveDim(record.portraitHeight),
    };
  } catch {
    return null;
  }
}

/** 写入桌面三端迷你悬浮小窗的位置与尺寸偏好；存储异常时静默忽略。 */
export function writeDesktopMiniPipPref(pref: DesktopMiniPipPref): void {
  const safeRatio = (v: number) => (Number.isFinite(v) ? Math.round(Math.max(0, Math.min(1, v)) * 10000) / 10000 : 1);
  const payload: DesktopMiniPipPref = {
    xRatio: safeRatio(pref.xRatio),
    yRatio: safeRatio(pref.yRatio),
    landscapeWidth: sanitizePositiveDim(pref.landscapeWidth),
    landscapeHeight: sanitizePositiveDim(pref.landscapeHeight),
    portraitWidth: sanitizePositiveDim(pref.portraitWidth),
    portraitHeight: sanitizePositiveDim(pref.portraitHeight),
  };
  try {
    localStorage.setItem(STORAGE_KEYS.miniPip, JSON.stringify(payload));
  } catch {
    /* 隐私模式或存储受限时保持内存态生效 */
  }
}

/** 清理指定视频源缓存的首页/标签总页数（同源更新、覆盖、回滚或移除后从第 1 页重新探索）。 */
export function clearHomePagesForSource(sourceId: string): void {
  const sid = sourceId.trim();
  if (!sid) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.homePages);
    if (raw === null) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const feedKey = `feed:${sid}`;
    const tagPrefix = `tag:${sid}:`;
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k === feedKey || k.startsWith(tagPrefix)) {
        changed = true;
      } else {
        next[k] = v;
      }
    }
    if (!changed) return;
    localStorage.setItem(STORAGE_KEYS.homePages, JSON.stringify(next));
  } catch {
    /* 存储受限或内容损坏时保持原值 */
  }
}

const MAX_FAVORITE_ORDER_ENTRIES = 2000;

export function favoriteOrderKey(sourceId: string, kind: "video" | "post", id: number): string {
  return `${encodeURIComponent(sourceId.trim())}:${kind}:${id}`;
}

function readFavoriteOrderRecord(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.favoriteOrder);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { version?: unknown; byKey?: unknown } | null;
    if (!parsed || parsed.version !== 1 || !parsed.byKey || typeof parsed.byKey !== "object" || Array.isArray(parsed.byKey)) {
      return {};
    }
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.byKey as Record<string, unknown>)) {
      if (k && typeof v === "number" && Number.isFinite(v) && v > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeFavoriteOrderRecord(byKey: Record<string, number>): void {
  try {
    const entries = Object.entries(byKey);
    if (entries.length === 0) {
      localStorage.removeItem(STORAGE_KEYS.favoriteOrder);
      return;
    }
    let next = byKey;
    if (entries.length > MAX_FAVORITE_ORDER_ENTRIES) {
      entries.sort((a, b) => b[1] - a[1]);
      next = Object.fromEntries(entries.slice(0, MAX_FAVORITE_ORDER_ENTRIES));
    }
    localStorage.setItem(STORAGE_KEYS.favoriteOrder, JSON.stringify({ version: 1, byKey: next }));
  } catch {
    /* 存储受限时保留原有排序，不阻断收藏操作 */
  }
}

export function readFavoriteOrderMap(): Readonly<Record<string, number>> {
  return readFavoriteOrderRecord();
}

export function recordFavoriteAdded(
  sourceId: string | null | undefined,
  kind: "video" | "post",
  id: number,
  at: number = Date.now(),
): void {
  const sid = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!sid || !Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(at) || at <= 0) return;
  const byKey = readFavoriteOrderRecord();
  byKey[favoriteOrderKey(sid, kind, id)] = at;
  writeFavoriteOrderRecord(byKey);
}

export function removeFavoriteOrderEntry(
  sourceId: string | null | undefined,
  kind: "video" | "post",
  id: number,
): void {
  const sid = typeof sourceId === "string" ? sourceId.trim() : "";
  if (!sid || !Number.isSafeInteger(id) || id <= 0) return;
  const byKey = readFavoriteOrderRecord();
  const key = favoriteOrderKey(sid, kind, id);
  if (!(key in byKey)) return;
  delete byKey[key];
  writeFavoriteOrderRecord(byKey);
}

export const RECENT_SOURCES_CHANGED_EVENT = "hg:recent-sources-changed";
const MAX_RECENT_SOURCES = 8;

function writeRecentSourceIds(ids: readonly string[]): void {
  try {
    if (!ids.length) {
      localStorage.removeItem(STORAGE_KEYS.recentSources);
    } else {
      localStorage.setItem(STORAGE_KEYS.recentSources, JSON.stringify({ version: 1, ids: ids.slice(0, MAX_RECENT_SOURCES) }));
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(RECENT_SOURCES_CHANGED_EVENT));
    }
  } catch {
    /* 存储受限时保持运行态正常 */
  }
}

export function readRecentSourceIds(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.recentSources);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { version?: unknown; ids?: unknown } | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.ids)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed.ids) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_RECENT_SOURCES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function recordRecentSourceId(sourceId: string | null | undefined): string[] {
  const sid = typeof sourceId === "string" ? sourceId.trim() : "";
  const current = readRecentSourceIds();
  if (!sid) return current;
  const next = [sid, ...current.filter((id) => id !== sid)].slice(0, MAX_RECENT_SOURCES);
  if (next.length === current.length && next.every((id, idx) => id === current[idx])) return current;
  writeRecentSourceIds(next);
  return next;
}

export function pruneRecentSourceIds(installedIds: ReadonlySet<string>): void {
  const current = readRecentSourceIds();
  if (!current.length) return;
  const next = current.filter((id) => installedIds.has(id));
  if (next.length === current.length) return;
  writeRecentSourceIds(next);
}
