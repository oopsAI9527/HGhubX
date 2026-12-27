import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { takePreloadedBoot, takePreloadedSourceState } from "../api/bootPreload";
import {
  api,
  canSilentReloginForSource,
  DEFAULT_ACCOUNT_FEATURES,
  platform as envPlatform,
  resolveAccountFeatures,
  type InstalledSourceSummary,
  type ResolvedAccountFeatures,
  type SourceStateSnapshot,
} from "../api/api";
import { exitDocumentFullscreen, getFullscreenElement } from "../lib/fullscreen";
import { setSiteOrigin } from "../lib/siteOrigin";
import { applySourceCatalogChange, extractSourceChangedSnapshot, isSourceStateSnapshot, mergeSourceCatalogSnapshot, notifySourceChanged, SOURCE_CATALOG_CHANGED_EVENT } from "../lib/sourceEvents";
import { setActiveCoverAspectSource } from "../ui/coverFit";
import { isStrictSecurity, setStrictSecurity as setHtmlStrictSecurity } from "../lib/securityMode";
import {
  applyDynamicColor,
  setAndroidUiStyle as setAndroidUiStylePref,
  setDynamicColorEnabled,
  setDynamicColorSpec as setDynamicColorSpecPref,
  setDynamicColorStyle as setDynamicColorStylePref,
  useDynamicColorState,
  type AndroidUiStyle,
  type DynamicColorSpec,
  type DynamicColorStyle,
} from "../lib/dynamicColor";
import {
  claimSystemThemeOwner,
  resolveSystemTheme,
  subscribeSystemTheme,
  syncNativeAppTheme,
  syncNativeSystemBarTheme,
} from "../lib/systemTheme";
import type { User } from "../api/types";
import { clearHomePagesForSource, pruneRecentSourceIds, readAutoPip, readBackgroundPlay, readStorage, recordRecentSourceId, STORAGE_KEYS, writeAutoPip, writeBackgroundPlay } from "../storage/storage";
import {
  getHistorySnapshot,
  pickGuestData,
  useAccountData,
  useHistory,
  type GuestData,
  type MergePeerLibraryOptions,
  type MultiSourceMergeResult,
  type PeerLibraryMergeInput,
  type PeerLibraryMergeResult,
  type SaveGuestOptions,
  type SourceLibrarySnapshot,
} from "./accountData";
import type { LanSourceLibraryBucket } from "../lan/types";
import { normalizeHiddenPlaybackButtons, type PlaybackButton } from "./playbackControls";
import { DEFAULT_PLAYBACK_RATE, normalizePlaybackRate } from "../lib/playbackRates";
import { runSilentSourceUpdate } from "./sourceAutoUpdate";
import { tr } from "../i18n";

export { getHistorySnapshot, useHistory };

export type Platform = "android" | "ios" | "windows" | "macos" | "linux" | "harmony";
export type Theme = "dark" | "light";
export type ThemePreference = Theme | "system";
export type Tab = "home" | "search" | "category" | "library" | "profile";
export type RailBucket = "ranks" | "settings";
export type NavBucket = Tab | RailBucket;
export const NAV_BUCKETS: readonly NavBucket[] = ["home", "search", "category", "library", "profile", "ranks", "settings"];

function limitNavStack(bucket: NavBucket, pages: Page[]): Page[] {
  if (pages.length <= 8) return pages;
  // Rail destinations own a real root page; tabs render their roots outside the stack.
  return bucket === "ranks" || bucket === "settings"
    ? [pages[0], ...pages.slice(-7)]
    : pages.slice(-8);
}

function createEmptyNavStacks(): Record<NavBucket, Page[]> {
  return { home: [], search: [], category: [], library: [], profile: [], ranks: [], settings: [] };
}

/** 播放页上下文：ids 是来源列表，index 是当前条目。 */
export type FeedContext = {
  kind: "feed";
  key: string;
  videoIds: number[];
  index: number;
  title: string;
  source: string;
  feedKind?: "video" | "post";
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
};

export type Page =
  | FeedContext
  | { kind: "channel"; key: string; cate: string; name: string }
  | { kind: "ranks"; key: string }
  | { kind: "settings"; key: string; section?: "content" }
  | { kind: "posts"; key: string }
  | { kind: "post"; key: string; id: number }
  | { kind: "topics"; key: string }
  | { kind: "topic"; key: string; slug: string; name: string }
  | { kind: "tags"; key: string }
  | { kind: "tag"; key: string; tag: string; name: string }
  | { kind: "authors"; key: string }
  | { kind: "following"; key: string }
  | { kind: "user"; key: string; id: number; name?: string };

export type PageInput =
  | { kind: "feed"; videoIds: number[]; index: number; title: string; source?: string; feedKind?: "video" | "post"; startEp?: number; startTime?: number }
  | { kind: "channel"; cate: string; name: string }
  | { kind: "ranks" }
  | { kind: "settings"; section?: "content" }
  | { kind: "posts" }
  | { kind: "post"; id: number }
  | { kind: "topics" }
  | { kind: "topic"; slug: string; name: string }
  | { kind: "tags" }
  | { kind: "tag"; tag: string; name: string }
  | { kind: "authors" }
  | { kind: "following" }
  | { kind: "user"; id: number; name?: string };

/** Player picture-enhancement mode. CAS only sharpens; detail is the FSRCNNX 2x path. */
export type EnhanceMode = "off" | "fsr" | "cas" | "detail";

/** Production strength presets for the AI detail path. */
export const ENHANCE_STRENGTHS = ["standard", "strong", "extreme"] as const;
export type EnhanceStrength = (typeof ENHANCE_STRENGTHS)[number];

/** Test-only output scale override; "auto" keeps the normal display-driven sizing. */
export type SuperResolutionTestScale = "auto" | "1x" | "2x";

/** Test-only gain for the FSRCNNX detail composite. */
export type SuperResolutionTestDetailGain = 1 | 1.5 | 2 | 3;

/** Test-only mid-frequency contrast for skin and facial detail. */
export type SuperResolutionTestPortraitContrast = 0 | 0.2 | 0.3 | 0.4 | 0.6 | 0.8;

/** Test-only edge-preserving deblock strength for compressed sources. */
export type SuperResolutionTestDeblock = 0 | 0.2 | 0.4;

/** Test-only film-grain amplitude for synthetic faces. */
export type SuperResolutionTestGrain = 0 | 0.03 | 0.06 | 0.08;

/** Test-only soft skin-tone mask strength for portrait contrast. */
export type SuperResolutionTestFaceMask = 0 | 0.5 | 1;

export type Toast = {
  id: number;
  msg: string;
  icon?: "ok" | "heart" | "star" | "info";
  /** 线路切换专用的结构化内容，有这个就不看 msg */
  line?: { region: "cn" | "intl"; host: string; ms: number };
  /** 同 tag 的 toast 原地替换（如 playback-hint 统一承载播放状态提示），快速触发不堆叠；无 tag 正常堆叠。 */
  tag?: string;
};

/** Shared slot for transient action and playback hints; same-tag toasts replace in place. */
export const ACTION_TOAST_SLOT = "playback-hint";

/** 观看记录：看到第几集、第几秒（`dur` 用来判断是否已看完） */
export type WatchProgress = { id: number; ep: number; t: number; dur: number; at: number };

type Persist = GuestData & {
  muted: boolean;
  muteOnStartup: boolean;
  volume: number;
  /** 全局固定播放倍速（0.5×–5×，默认 1×；跨视频与重启生效，播放器内切倍速同步更新） */
  playbackRate: number;
  searchHist: string[];
  /** 上下划切集：多集视频上下滑就换集，而不是换下一部 */
  swipeEp: boolean;
  /** 优先高清：有 HEVC 就用 HEVC，播不了自动回退标准 */
  preferHevc: boolean;
  /** App-level volume leveling: compress peaks and use slow AGC to level sources. */
  balanceVolume: boolean;
  /** 播放控件开始淡化的闲置秒数；沿用原全屏设置键，0=关闭。 */
  fsIdleSecs: number;
  idleControlsTransparency: number;
  /** 启动时打开的页面：默认首页；选非首页可避免开机自动播放污染观看历史（#180-1） */
  startupTab: Tab;
  /** Ambient light around the player, sampled from the current frame. */
  ambientGlow: boolean;
  /** Experimental picture enhancement for the player; "detail" is the FSRCNNX 2x path. */
  enhanceMode: EnhanceMode;
  /** Strength preset used when the picture-enhancement switch is on. */
  enhanceStrength: EnhanceStrength;
  /** Seconds to skip at video start (0 = off, max 600). */
  skipIntroSecs: number;
  /** Seconds before episode end to auto-advance to next episode (0 = off, max 600). */
  skipOutroSecs: number;
  /** Filter short ad blocks inserted into VOD HLS playlists (off by default). */
  hlsAdFilter: boolean;
  /** Mobile long-press left-half slow motion (0.5x); default false = whole-screen fast hold. */
  holdSlowEnabled: boolean;
  /** Mobile Feed controls hidden from the on-screen chrome (`settings` is always visible). */
  hiddenPlaybackButtons: PlaybackButton[];
  /** OLED burn-in protection: pixel shift on static UI and dimming when paused/idle. */
  oledGuard: boolean;
};

const LS = STORAGE_KEYS.app;
const DEFAULTS: Persist = {
  likes: [], favs: [], history: [], follows: [],
  muted: true, muteOnStartup: true, volume: 0.7, playbackRate: DEFAULT_PLAYBACK_RATE, searchHist: [], swipeEp: true, preferHevc: true,
  balanceVolume: false, fsIdleSecs: 3, startupTab: "home", ambientGlow: false, enhanceMode: "off", enhanceStrength: "standard",
  idleControlsTransparency: 60,
  skipIntroSecs: 0, skipOutroSecs: 0, hlsAdFilter: false, holdSlowEnabled: false, hiddenPlaybackButtons: [], oledGuard: false,
};

function clampSkipSecs(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(600, Math.round(n)) : 0;
}

function normalizeIdleControlsTransparency(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(10, Math.min(90, Math.round(raw))) : DEFAULTS.idleControlsTransparency;
}

function normalizeEnhanceMode(raw: unknown): EnhanceMode | null {
  // The four experimental modes are collapsed into the single production
  // switch; legacy FSR/CAS values migrate to the AI detail preset.
  if (raw === "fsr" || raw === "cas" || raw === "detail") return "detail";
  return raw === "off" ? "off" : null;
}

function normalizeEnhanceStrength(raw: unknown): EnhanceStrength | null {
  return typeof raw === "string" && (ENHANCE_STRENGTHS as readonly string[]).includes(raw)
    ? raw as EnhanceStrength
    : null;
}

const PERSIST_DEFAULT_KEYS = Object.keys(DEFAULTS) as (keyof Persist)[];
const DROPPED_PERSIST_KEYS = [
  "playbackWheelEnabled",
  "playbackWheel",
  "playbackWheelLandscape",
  "playbackWheelSplit",
  "playbackWheelTransparency",
  "playbackWheelHaptics",
  "playbackWheelSize",
  "playbackWheelEdgeMode",
] as const;

function sameStringArray(raw: unknown, normalized: readonly string[]): boolean {
  if (!Array.isArray(raw) || raw.length !== normalized.length) return false;
  for (let i = 0; i < normalized.length; i++) {
    if (raw[i] !== normalized[i]) return false;
  }
  return true;
}

/** 旧版本 history 是 number[]，读出来时升级成带进度的结构，并回报是否发生迁移/规范化。 */
function normalizeHistoryWithChanged(raw: unknown): { items: WatchProgress[]; changed: boolean } {
  if (!Array.isArray(raw)) return { items: [], changed: true };
  const out: WatchProgress[] = [];
  let changed = false;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item === "number") {
      out.push({ id: item, ep: 1, t: 0, dur: 0, at: Date.now() - i });
      changed = true;
      continue;
    }
    const h = item as Partial<WatchProgress> | null;
    if (h && typeof h === "object" && typeof h.id === "number") {
      const ep = Number(h.ep) || 1;
      const t = Number(h.t) || 0;
      const dur = Number(h.dur) || 0;
      const at = Number(h.at) || Date.now() - i;
      if (h.ep !== ep || h.t !== t || h.dur !== dur || h.at !== at) changed = true;
      out.push({ id: h.id, ep, t, dur, at });
    } else {
      changed = true;
    }
  }
  return { items: out, changed };
}

const PERSIST_DEBOUNCE_MS = 400;
type LoadedPersist = { value: Persist; needsInitialWrite: boolean; initialRaw: string | null };

function isOnlyVolumeOrMutedChanged(prev: Persist, next: Persist): boolean {
  const keys = Object.keys(next) as (keyof Persist)[];
  for (const key of keys) {
    if (key === "volume" || key === "muted") continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

function loadPersistWithMeta(): LoadedPersist {
  try {
    const raw = readStorage(LS);
    const swipeMigration = readStorage(STORAGE_KEYS.swipeEp);
    if (!raw) {
      if (swipeMigration !== "1") {
        try { localStorage.setItem(STORAGE_KEYS.swipeEp, "1"); } catch { /* ignore */ }
      }
      return { value: DEFAULTS, needsInitialWrite: false, initialRaw: null };
    }
    const saved = JSON.parse(raw) as Partial<Persist> | null;
    const savedObj = saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : null;
    const p = { ...DEFAULTS, ...(savedObj as Partial<Persist> | null) };
    // 只在启动时应用；本次使用中取消静音不会关闭此偏好。
    const muteOnStartup = p.muteOnStartup !== false;
    /* 1.2.9 起上下划默认就是切集。老配置里 swipeEp 存的 false 是当年的默认值，
       不是用户主动关的，所以这里做一次性迁移；用户之后自己关掉不会再被改回来。 */
    let swipeEp = p.swipeEp !== false;
    try {
      if (swipeMigration !== "1") {
        swipeEp = true;
        localStorage.setItem(STORAGE_KEYS.swipeEp, "1");
      }
    } catch { /* ignore */ }
    const fsIdleSecs = [0, 3, 5, 10].includes(p.fsIdleSecs) ? p.fsIdleSecs : DEFAULTS.fsIdleSecs;
    const startupTab: Tab = (["home", "search", "category", "library", "profile"] as Tab[]).includes(p.startupTab) ? p.startupTab : "home";
    const ambientGlow = p.ambientGlow === true;
    const balanceVolume = p.balanceVolume === true;
    const enhanceMode = normalizeEnhanceMode(p.enhanceMode) ?? "off";
    const enhanceStrength = normalizeEnhanceStrength(p.enhanceStrength) ?? "standard";
    const skipIntroSecs = clampSkipSecs(p.skipIntroSecs);
    const skipOutroSecs = clampSkipSecs(p.skipOutroSecs);
    const hlsAdFilter = p.hlsAdFilter === true;
    const holdSlowEnabled = p.holdSlowEnabled === true;
    const hiddenPlaybackButtons = normalizeHiddenPlaybackButtons(p.hiddenPlaybackButtons);
    const oledGuard = p.oledGuard === true;
    const playbackRate = normalizePlaybackRate(p.playbackRate, DEFAULT_PLAYBACK_RATE);
    const idleControlsTransparency = normalizeIdleControlsTransparency(p.idleControlsTransparency);
    // Drop removed playback-wheel keys on upgrade while preserving all user data and preferences.
    const {
      playbackWheelEnabled: _pwe,
      playbackWheel: _pw,
      playbackWheelLandscape: _pwl,
      playbackWheelSplit: _pws,
      playbackWheelTransparency: _pwt,
      playbackWheelHaptics: _pwh,
      playbackWheelSize: _pwz,
      playbackWheelEdgeMode: _pwem,
      ...rest
    } = p as Persist & Record<string, unknown>;
    const historyResult = normalizeHistoryWithChanged(p.history);
    const normalized: Persist = {
      ...rest,
      swipeEp,
      muteOnStartup,
      muted: muteOnStartup || p.muted === true,
      playbackRate,
      balanceVolume,
      fsIdleSecs,
      idleControlsTransparency,
      startupTab,
      ambientGlow,
      enhanceMode,
      enhanceStrength,
      skipIntroSecs,
      skipOutroSecs,
      hlsAdFilter,
      holdSlowEnabled,
      hiddenPlaybackButtons,
      oledGuard,
      history: historyResult.items,
    };
    let changed = !savedObj
      || historyResult.changed
      || !sameStringArray(savedObj.hiddenPlaybackButtons, hiddenPlaybackButtons);
    if (!changed && savedObj) {
      for (const droppedKey of DROPPED_PERSIST_KEYS) {
        if (Object.prototype.hasOwnProperty.call(savedObj, droppedKey)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed && savedObj) {
      for (const key of PERSIST_DEFAULT_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(savedObj, key)) {
          changed = true;
          break;
        }
        if (key === "history" || key === "hiddenPlaybackButtons") continue;
        if (key === "muted") {
          if (savedObj.muted !== normalized.muted && !(muteOnStartup && savedObj.muted === false)) {
            changed = true;
            break;
          }
          continue;
        }
        if (!Object.is(savedObj[key], normalized[key])) {
          changed = true;
          break;
        }
      }
    }
    return { value: normalized, needsInitialWrite: changed, initialRaw: changed ? null : raw };
  } catch {
    return { value: DEFAULTS, needsInitialWrite: false, initialRaw: null };
  }
}

function readThemePreference(): ThemePreference {
  try {
    const saved = readStorage(STORAGE_KEYS.theme);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
    return "system";
  } catch {
    return "system";
  }
}

function resolveTheme(preference: ThemePreference): Theme {
  if (preference !== "system") return preference;
  return resolveSystemTheme();
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.classList.toggle("theme-light", theme === "light");
  document.documentElement.style.colorScheme = theme;
  root.dataset.theme = theme;
  applyDynamicColor(theme);
  syncNativeSystemBarTheme(theme);
  syncNativeAppTheme(theme);
}

let themeTransitionTimer = 0;
function beginThemeTransition() {
  const root = document.documentElement;
  if (root.hasAttribute("data-hg-launching") || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  root.style.setProperty("--theme-transition-surface", getComputedStyle(root).getPropertyValue("--p-bg").trim());
  root.classList.add("theme-transitioning");
  window.clearTimeout(themeTransitionTimer);
  themeTransitionTimer = window.setTimeout(() => root.classList.remove("theme-transitioning"), 420);
}

type Store = {
  platform: Platform;
  theme: Theme; themePreference: ThemePreference; setTheme: (t: ThemePreference) => void;
  androidUiStyle: AndroidUiStyle; androidUiStyleSupported: boolean; setAndroidUiStyle: (style: AndroidUiStyle) => void;
  dynamicColor: boolean; dynamicColorSupported: boolean; setDynamicColor: (on: boolean) => void;
  dynamicColorStyle: DynamicColorStyle; setDynamicColorStyle: (style: DynamicColorStyle) => void;
  dynamicColorSpec: DynamicColorSpec; setDynamicColorSpec: (spec: DynamicColorSpec) => void;
  tab: Tab; railBucket: RailBucket | null; activeBucket: NavBucket; setTab: (t: Tab, mode?: "root") => void;
  stack: Page[]; navStacks: Record<NavBucket, Page[]>; push: (p: PageInput) => void; openRootPage: (p: PageInput) => void; pop: () => void;
  activateSourceAndPush: (sourceId: string, page: PageInput) => Promise<void>;
  user: User | null; setUser: (u: User | null, origin?: string) => void;
  accountScope: string; accountSync: { busy: boolean; error: string; authError: boolean; lastSynced: number; favoritesKnown: boolean };
  accountGeneration: () => number;
  syncAccount: (options?: { manual?: boolean }) => Promise<void>;
  setCollected: (kind: "video" | "post", id: number, on: boolean, knownEpisodes?: number) => Promise<void>;
  setLiked: (kind: "video" | "post", id: number, ep: number, on: boolean) => Promise<void>;
  setFollowing: (id: number, on: boolean) => Promise<void>;
  actionPending: (key: string) => boolean;
  loginOpen: boolean; setLoginOpen: (b: boolean) => void;
  logout: () => Promise<void>;
  likes: number[]; favs: number[]; postLikes: number[]; postFavs: number[]; history: WatchProgress[]; follows: number[];
  favSet: ReadonlySet<number>; postFavSet: ReadonlySet<number>; likeSet: ReadonlySet<number>; postLikeSet: ReadonlySet<number>; followSet: ReadonlySet<number>;
  favEpCounts: Record<number, number>;
  seedFavoriteEpisodes: (entries: Record<number, number>) => void;
  ackFavoriteEpisodes: (id: number, knownEpisodes: number) => void;
  isLiked: (id: number, ep?: number, kind?: "video" | "post") => boolean; isFav: (id: number, kind?: "video" | "post") => boolean;
  isFollowing: (id: number) => boolean;
  toggleLikeLocal: (id: number) => boolean;
  toggleFavLocal: (id: number) => boolean;
  /** 记一条观看记录；`ep/t/dur` 省略时保留原进度，`ep` 变了就把进度归零 */
  addHistory: (id: number, ep?: number, t?: number, dur?: number) => void;
  clearHistory: () => Promise<void>;
  removeHistory: (ids: number[]) => Promise<void>;
  mergePeerLibrary: (incoming: PeerLibraryMergeInput, targetOrOptions?: string | null | MergePeerLibraryOptions) => PeerLibraryMergeResult;
  mergePeerLibraries: (buckets: Readonly<Record<string, PeerLibraryMergeInput>> | null | undefined, installedSourceIds?: Iterable<string>, expectedAccountScope?: string) => MultiSourceMergeResult;
  exportSourceLibraries: (installedSourceIds?: Iterable<string>) => Record<string, LanSourceLibraryBucket>;
  sourceLibraryRevision: number;
  readSourceLibrarySnapshot: (sourceId: string, session?: { userId: number; origin: string } | null, sourceOrigins?: readonly string[]) => SourceLibrarySnapshot;
  removeOtherSourceFavorite: (sourceId: string, kind: "video" | "post", id: number, session?: { userId: number; origin: string } | null, sourceOrigins?: readonly string[]) => boolean;
  toggleFollowLocal: (uid: number) => boolean;
  theater: boolean; setTheater: (v: boolean | ((p: boolean) => boolean)) => void;
  fs: boolean; setFs: (v: boolean | ((p: boolean) => boolean)) => void;
  /** 移动端「净屏」：只留画面，UI 全隐 */
  clean: boolean; setClean: (v: boolean | ((p: boolean) => boolean)) => void;
  /** 锁屏状态：锁屏期间隐藏移动端底栏 */
  locked: boolean; setLocked: (v: boolean) => void;
  muted: boolean; setMuted: (v: boolean | ((p: boolean) => boolean)) => void;
  muteOnStartup: boolean; setMuteOnStartup: (on: boolean) => void;
  playbackRate: number; setPlaybackRate: (rate: number) => void;
  swipeEp: boolean; setSwipeEp: (on: boolean) => void;
  preferHevc: boolean; setPreferHevc: (on: boolean) => void;
  balanceVolume: boolean; setBalanceVolume: (on: boolean) => void;
  fsIdleSecs: number; setFsIdleSecs: (s: number) => void;
  idleControlsTransparency: number; setIdleControlsTransparency: (percent: number) => void;
  startupTab: Tab; setStartupTab: (t: Tab) => void;
  ambientGlow: boolean; setAmbientGlow: (on: boolean) => void;
  enhanceMode: EnhanceMode; setEnhanceMode: (mode: EnhanceMode) => void;
  enhanceStrength: EnhanceStrength; setEnhanceStrength: (strength: EnhanceStrength) => void;
  skipIntroSecs: number; setSkipIntroSecs: (secs: number) => void;
  skipOutroSecs: number; setSkipOutroSecs: (secs: number) => void;
  hlsAdFilter: boolean; setHlsAdFilter: (on: boolean) => void;
  holdSlowEnabled: boolean; setHoldSlowEnabled: (on: boolean) => void;
  hiddenPlaybackButtons: PlaybackButton[]; setHiddenPlaybackButtons: (buttons: PlaybackButton[]) => void;
  oledGuard: boolean; setOledGuard: (on: boolean) => void;
  backgroundPlay: boolean; setBackgroundPlay: (on: boolean) => void;
  autoPip: boolean; setAutoPip: (on: boolean) => void;
  /** Test-only override for the super-resolution canvas size. */
  srTestScale: SuperResolutionTestScale; setSrTestScale: (scale: SuperResolutionTestScale) => void;
  /** Test-only gain for the FSRCNNX detail composite. */
  srTestDetailGain: SuperResolutionTestDetailGain; setSrTestDetailGain: (gain: SuperResolutionTestDetailGain) => void;
  /** Test-only mid-frequency contrast for skin and facial detail. */
  srTestPortraitContrast: SuperResolutionTestPortraitContrast; setSrTestPortraitContrast: (contrast: SuperResolutionTestPortraitContrast) => void;
  /** Test-only edge-preserving deblock strength for compressed sources. */
  srTestDeblock: SuperResolutionTestDeblock; setSrTestDeblock: (strength: SuperResolutionTestDeblock) => void;
  /** Test-only film-grain amplitude for synthetic faces. */
  srTestGrain: SuperResolutionTestGrain; setSrTestGrain: (grain: SuperResolutionTestGrain) => void;
  /** Test-only soft skin-tone mask strength for portrait contrast. */
  srTestFaceMask: SuperResolutionTestFaceMask; setSrTestFaceMask: (mask: SuperResolutionTestFaceMask) => void;
  volume: number; setVolume: (v: number) => void;
  searchHist: string[]; addSearch: (q: string) => void; removeSearch: (q: string) => void; clearSearchHist: () => void;
  strictSecurity: boolean; strictSecurityReady: boolean; securityPending: boolean; cliRelaxed: boolean; setStrictSecurity: (on: boolean) => Promise<void>;
  toasts: Toast[]; toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
  /** 线路切换计数：变了就让列表页重挂载，重新拉一遍数据 */
  lineEpoch: number;
  sourceState: SourceStateSnapshot | null | "unsupported";
  sourceStateStatus: "loading" | "ready" | "unsupported";
  activeSource: InstalledSourceSummary | null;
  capabilities: ResolvedSourceCapabilities;
  accountFeatures: ResolvedAccountFeatures;
  refreshSourceState: () => void;
};

export type ResolvedSourceCapabilities = {
  home: boolean;
  search: boolean;
  catalog: { categories: boolean; topics: boolean; tags: boolean; rankings: boolean; authors: boolean };
  detail: { episodes: boolean; related: boolean; comments: boolean };
  playback: { hls: boolean; mp4: boolean; flv: boolean; subtitles: boolean; danmaku: boolean };
  posts: boolean;
  account: boolean;
  lines: boolean;
};

const ALL_CAPABILITIES: ResolvedSourceCapabilities = {
  home: true,
  search: true,
  catalog: { categories: true, topics: true, tags: true, rankings: true, authors: true },
  detail: { episodes: true, related: true, comments: true },
  playback: { hls: true, mp4: true, flv: true, subtitles: true, danmaku: false },
  posts: true,
  account: true,
  lines: true,
};

const NO_CAPABILITIES: ResolvedSourceCapabilities = {
  home: false,
  search: false,
  catalog: { categories: false, topics: false, tags: false, rankings: false, authors: false },
  detail: { episodes: false, related: false, comments: false },
  playback: { hls: false, mp4: false, flv: false, subtitles: false, danmaku: false },
  posts: false,
  account: false,
  lines: false,
};

/** Test-only query override used by the playback fixture; defaults to the standard gain. */
function readTestDetailGain(): SuperResolutionTestDetailGain {
  if (typeof window === "undefined") return 1;
  const raw = new URLSearchParams(window.location.search).get("srgain");
  return raw === "2" ? 2 : raw === "1.5" ? 1.5 : 1;
}

function readTestPortraitContrast(): SuperResolutionTestPortraitContrast {
  if (typeof window === "undefined") return 0;
  const raw = new URLSearchParams(window.location.search).get("srcontrast");
  return raw === "0.4" ? 0.4 : raw === "0.3" ? 0.3 : raw === "0.2" ? 0.2 : 0;
}

function readTestDeblock(): SuperResolutionTestDeblock {
  if (typeof window === "undefined") return 0;
  const raw = new URLSearchParams(window.location.search).get("srdeblock");
  return raw === "0.4" ? 0.4 : raw === "0.2" ? 0.2 : 0;
}

function readTestGrain(): SuperResolutionTestGrain {
  if (typeof window === "undefined") return 0;
  const raw = new URLSearchParams(window.location.search).get("srgrain");
  return raw === "0.06" ? 0.06 : raw === "0.03" ? 0.03 : 0;
}

function readTestFaceMask(): SuperResolutionTestFaceMask {
  if (typeof window === "undefined") return 0;
  const raw = new URLSearchParams(window.location.search).get("srmask");
  return raw === "1" ? 1 : raw === "0.5" ? 0.5 : 0;
}

export type NavigationActions = Pick<Store, "setTab" | "push" | "openRootPage" | "pop" | "activateSourceAndPush">;
export type NavigationStackState = Pick<Store, "stack" | "navStacks" | "activeBucket" | "railBucket" | "push" | "openRootPage" | "pop">;
export type NavigationState = Pick<Store, "tab" | "railBucket" | "activeBucket" | "stack" | "navStacks" | "setTab" | "push" | "openRootPage" | "pop">;
export type PlaybackChromeState = Pick<Store, "theater" | "setTheater" | "fs" | "setFs" | "clean" | "setClean" | "locked" | "setLocked">;
export type PlaybackAudioState = Pick<Store, "muted" | "setMuted" | "volume" | "setVolume">;
export type PlaybackUiState = PlaybackChromeState & PlaybackAudioState;
export type LoginModalState = Pick<Store, "loginOpen" | "setLoginOpen">;
export type AccountScopeState = Pick<Store, "accountScope" | "accountGeneration">;
export type AccountState = Pick<
  Store,
  | "user" | "setUser" | "setLoginOpen" | "logout"
  | "accountScope" | "accountSync" | "accountGeneration" | "syncAccount"
  | "likes" | "favs" | "postLikes" | "postFavs" | "history" | "follows"
  | "favSet" | "postFavSet" | "likeSet" | "postLikeSet" | "followSet"
  | "favEpCounts" | "seedFavoriteEpisodes" | "ackFavoriteEpisodes"
  | "isLiked" | "isFav" | "isFollowing"
  | "setCollected" | "setLiked" | "setFollowing" | "actionPending"
  | "toggleLikeLocal" | "toggleFavLocal" | "toggleFollowLocal"
  | "addHistory" | "clearHistory" | "removeHistory" | "mergePeerLibrary" | "mergePeerLibraries" | "exportSourceLibraries"
  | "sourceLibraryRevision" | "readSourceLibrarySnapshot" | "removeOtherSourceFavorite"
>;
export type PreferencesState = Pick<
  Store,
  | "theme" | "themePreference" | "setTheme"
  | "androidUiStyle" | "androidUiStyleSupported" | "setAndroidUiStyle"
  | "dynamicColor" | "dynamicColorSupported" | "setDynamicColor"
  | "dynamicColorStyle" | "setDynamicColorStyle"
  | "dynamicColorSpec" | "setDynamicColorSpec"
  | "muteOnStartup" | "setMuteOnStartup"
  | "playbackRate" | "setPlaybackRate"
  | "swipeEp" | "setSwipeEp"
  | "preferHevc" | "setPreferHevc"
  | "balanceVolume" | "setBalanceVolume"
  | "fsIdleSecs" | "setFsIdleSecs"
  | "idleControlsTransparency" | "setIdleControlsTransparency"
  | "startupTab" | "setStartupTab"
  | "ambientGlow" | "setAmbientGlow"
  | "enhanceMode" | "setEnhanceMode"
  | "enhanceStrength" | "setEnhanceStrength"
  | "skipIntroSecs" | "setSkipIntroSecs"
  | "skipOutroSecs" | "setSkipOutroSecs"
  | "hlsAdFilter" | "setHlsAdFilter"
  | "holdSlowEnabled" | "setHoldSlowEnabled"
  | "hiddenPlaybackButtons" | "setHiddenPlaybackButtons"
  | "oledGuard" | "setOledGuard"
  | "backgroundPlay" | "setBackgroundPlay"
  | "autoPip" | "setAutoPip"
  | "srTestScale" | "setSrTestScale"
  | "srTestDetailGain" | "setSrTestDetailGain"
  | "srTestPortraitContrast" | "setSrTestPortraitContrast"
  | "srTestDeblock" | "setSrTestDeblock"
  | "srTestGrain" | "setSrTestGrain"
  | "srTestFaceMask" | "setSrTestFaceMask"
  | "strictSecurity" | "strictSecurityReady" | "securityPending" | "cliRelaxed" | "setStrictSecurity"
>;
export type SearchHistoryState = Pick<
  Store,
  "searchHist" | "addSearch" | "removeSearch" | "clearSearchHist"
>;
export type SourceStateValue = Pick<
  Store,
  "lineEpoch" | "sourceState" | "sourceStateStatus" | "activeSource" | "capabilities" | "accountFeatures" | "refreshSourceState"
>;

const Ctx = createContext<Store>(null as unknown as Store);
const NavigationActionsCtx = createContext<NavigationActions>(null as unknown as NavigationActions);
const NavigationStackCtx = createContext<NavigationStackState>(null as unknown as NavigationStackState);
const NavigationCtx = createContext<NavigationState>(null as unknown as NavigationState);
const PlaybackChromeCtx = createContext<PlaybackChromeState>(null as unknown as PlaybackChromeState);
const PlaybackAudioCtx = createContext<PlaybackAudioState>(null as unknown as PlaybackAudioState);
const LoginModalCtx = createContext<LoginModalState>(null as unknown as LoginModalState);
const AccountScopeCtx = createContext<AccountScopeState>(null as unknown as AccountScopeState);
const AccountCtx = createContext<AccountState>(null as unknown as AccountState);
const PreferencesCtx = createContext<PreferencesState>(null as unknown as PreferencesState);
const SearchHistoryCtx = createContext<SearchHistoryState>(null as unknown as SearchHistoryState);
const SourceStateCtx = createContext<SourceStateValue>(null as unknown as SourceStateValue);

export const useStore = () => useContext(Ctx);
export const useNavigationActions = () => useContext(NavigationActionsCtx);
export const useNavigationStack = () => useContext(NavigationStackCtx);
export const useNavigation = () => useContext(NavigationCtx);
export const usePlaybackChrome = () => useContext(PlaybackChromeCtx);
export const usePlaybackAudio = () => useContext(PlaybackAudioCtx);
export function usePlaybackUi(): PlaybackUiState {
  const chrome = useContext(PlaybackChromeCtx);
  const audio = useContext(PlaybackAudioCtx);
  return useMemo(() => ({ ...chrome, ...audio }), [chrome, audio]);
}
export const useLoginModal = () => useContext(LoginModalCtx);
export const useAccountScope = () => useContext(AccountScopeCtx);
export const useAccount = () => useContext(AccountCtx);
export const usePreferences = () => useContext(PreferencesCtx);
export const useSearchHistory = () => useContext(SearchHistoryCtx);
export const useSourceState = () => useContext(SourceStateCtx);
let seq = 0;

/* 独立订阅 Toast 列表：弹出/消失只重渲染 ToastHost，不惊动全应用 30 个 useStore() 页面 */
let toastList: Toast[] = [];
let toastNextId = 0;
const toastTimers = new Map<number, number>();
const toastListeners = new Set<() => void>();
function updateToasts(updater: (prev: Toast[]) => Toast[]) {
  toastList = updater(toastList);
  toastListeners.forEach((fn) => fn());
}
function scheduleToastRemoval(id: number, durationMs: number) {
  const prev = toastTimers.get(id);
  if (prev !== undefined) window.clearTimeout(prev);
  if (durationMs <= 0) {
    toastTimers.delete(id);
    return;
  }
  toastTimers.set(id, window.setTimeout(() => {
    toastTimers.delete(id);
    updateToasts((list) => list.filter((x) => x.id !== id));
  }, durationMs));
}
function pushToastItem(item: Omit<Toast, "id">, durationMs: number) {
  const existing = item.tag ? toastList.find((x) => x.tag === item.tag) : undefined;
  if (existing) {
    // 同 tag：原地换内容并重置计时——不新增卡片、不重放入场动画。
    updateToasts((prev) => prev.map((x) => (x.id === existing.id ? { ...item, id: existing.id } : x)));
    scheduleToastRemoval(existing.id, durationMs);
    return;
  }
  const id = ++toastNextId;
  updateToasts((prev) => [...prev.slice(-2), { ...item, id }]);
  scheduleToastRemoval(id, durationMs);
}
const subscribeToasts = (fn: () => void) => {
  toastListeners.add(fn);
  return () => { toastListeners.delete(fn); };
};
const getToasts = () => toastList;
export const useToasts = () => useSyncExternalStore(subscribeToasts, getToasts);

/** Show a transient toast without subscribing the caller to any React context. */
export function showToast(msg: string, icon?: Toast["icon"], tag?: string) {
  pushToastItem({ msg, icon, tag }, 2200);
}

/** Return the stable toast publisher without subscribing to monolithic StoreContext updates. */
export function useToast() {
  return showToast;
}

/** Show a toast that stays until explicitly dismissed or replaced by another same-tag toast. */
export function showStickyToast(msg: string, icon?: Toast["icon"], tag?: string) {
  pushToastItem({ msg, icon, tag }, 0);
}

/** Remove toasts with the given tag and optional exact message, and cancel their expiry timers. */
export function dismissToast(tag: string, msg?: string) {
  const matches = (item: Toast) => item.tag === tag && (msg === undefined || item.msg === msg);
  const removed = toastList.filter(matches);
  if (!removed.length) return;
  for (const item of removed) {
    const timer = toastTimers.get(item.id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimers.delete(item.id);
    }
  }
  updateToasts((list) => list.filter((item) => !matches(item)));
}

/**
 * Keep a tagged sticky toast in sync with a transient visible condition.
 * The toast stays mounted while visible, updates in place when the message
 * changes, and is removed when the condition or its owner goes away.
 */
export function useStickyToast(visible: boolean, msg: string, tag: string, icon?: Toast["icon"]) {
  const active = useRef(false);
  const text = useRef<string | null>(null);
  useEffect(() => {
    if (!visible) {
      if (!active.current) return;
      active.current = false;
      const previous = text.current;
      text.current = null;
      dismissToast(tag, previous ?? undefined);
      return;
    }
    active.current = true;
    text.current = msg;
    showStickyToast(msg, icon, tag);
  }, [icon, msg, tag, visible]);
  useEffect(() => () => {
    if (!active.current) return;
    active.current = false;
    const previous = text.current;
    text.current = null;
    dismissToast(tag, previous ?? undefined);
  }, [tag]);
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const initialPersistRef = useRef<LoadedPersist | null>(null);
  if (!initialPersistRef.current) initialPersistRef.current = loadPersistWithMeta();
  const [p, setP] = useState<Persist>(() => initialPersistRef.current!.value);
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>(readThemePreference);
  const [theme, setThemeState] = useState<Theme>(() => resolveTheme(themePreference));
  const dynamicColorState = useDynamicColorState();
  const [backgroundPlay, setBackgroundPlayState] = useState<boolean>(readBackgroundPlay);
  const [autoPip, setAutoPipState] = useState<boolean>(readAutoPip);
  const themeRef = useRef(theme);
  const [nav, setNav] = useState<{ tab: Tab; railBucket: RailBucket | null; stacks: Record<NavBucket, Page[]> }>(() => ({
    tab: p.startupTab,
    railBucket: null,
    stacks: createEmptyNavStacks(),
  }));
  const tab = nav.tab;
  const railBucket = nav.railBucket;
  const activeBucket: NavBucket = railBucket ?? tab;
  const navStacks = nav.stacks;
  const stack = navStacks[activeBucket];
  const [srTestScale, setSrTestScale] = useState<SuperResolutionTestScale>("auto");
  const [srTestDetailGain, setSrTestDetailGain] = useState<SuperResolutionTestDetailGain>(readTestDetailGain);
  const [srTestPortraitContrast, setSrTestPortraitContrast] = useState<SuperResolutionTestPortraitContrast>(readTestPortraitContrast);
  const [srTestDeblock, setSrTestDeblock] = useState<SuperResolutionTestDeblock>(readTestDeblock);
  const [srTestGrain, setSrTestGrain] = useState<SuperResolutionTestGrain>(readTestGrain);
  const [srTestFaceMask, setSrTestFaceMask] = useState<SuperResolutionTestFaceMask>(readTestFaceMask);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const navRef = useRef(nav);
  navRef.current = nav;
  const persistRef = useRef<Persist>(p);
  persistRef.current = p;
  const guestOverrideRef = useRef<GuestData | null>(null);
  const persistTimerRef = useRef<number | undefined>(undefined);
  const persistDirtyRef = useRef(false);
  const volumeOnlyPersistRef = useRef(false);
  const initialWriteNeededRef = useRef(initialPersistRef.current.needsInitialWrite);
  const lastPersistEffectRef = useRef<Persist>(p);
  const lastWrittenJsonRef = useRef<string | null>(initialPersistRef.current.initialRaw);
  const initialGuestRef = useRef<GuestData | null>(null);
  if (!initialGuestRef.current) initialGuestRef.current = pickGuestData(p);
  const clearPersistTimer = useCallback(() => {
    if (persistTimerRef.current !== undefined) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = undefined;
    }
  }, []);
  const writePersistNow = useCallback(() => {
    clearPersistTimer();
    persistDirtyRef.current = false;
    const payload = guestOverrideRef.current ? { ...persistRef.current, ...guestOverrideRef.current } : persistRef.current;
    const serialized = JSON.stringify(payload);
    if (serialized === lastWrittenJsonRef.current) return;
    try {
      localStorage.setItem(LS, serialized);
      lastWrittenJsonRef.current = serialized;
    } catch { /* ignore */ }
  }, [clearPersistTimer]);
  // Guest library writes must not roll back sound, quality, gestures or search preferences.
  const saveGuest = useCallback((data: GuestData, options?: SaveGuestOptions) => {
    const picked = pickGuestData(data);
    if (options?.quiet) {
      guestOverrideRef.current = picked;
      if (options.flush) {
        clearPersistTimer();
        persistDirtyRef.current = false;
        const serialized = JSON.stringify({ ...persistRef.current, ...picked });
        if (serialized !== lastWrittenJsonRef.current) {
          try {
            localStorage.setItem(LS, serialized);
            lastWrittenJsonRef.current = serialized;
          } catch { /* ignore */ }
        }
      }
      return;
    }
    guestOverrideRef.current = null;
    const prevPersist = persistRef.current;
    const nextPersist = { ...prevPersist, ...picked };
    persistRef.current = nextPersist;
    if (options?.flush) {
      clearPersistTimer();
      persistDirtyRef.current = false;
      const serialized = JSON.stringify(nextPersist);
      if (serialized !== lastWrittenJsonRef.current) {
        try {
          localStorage.setItem(LS, serialized);
          lastWrittenJsonRef.current = serialized;
        } catch { /* ignore */ }
      }
    }
    setP((previous) => (previous === prevPersist ? nextPersist : { ...previous, ...picked }));
  }, [clearPersistTimer]);
  const account = useAccountData(initialGuestRef.current, saveGuest);
  const { user, setUser } = account;
  const accountRef = useRef(account); accountRef.current = account;
  const [loginOpen, setLoginOpen] = useState(false);
  const [lineEpoch, setLineEpoch] = useState(0);
  const [theater, setTheaterState] = useState(false);
  const [fs, setFsState] = useState(false);
  const [clean, setCleanState] = useState(false);
  const [locked, setLockedState] = useState(false);
  const lastVolumeRef = useRef(p.volume > 0 ? p.volume : 0.7);
  const [strictSecurity, setStrictSecurityState] = useState<boolean>(isStrictSecurity);
  const [cliRelaxed, setCliRelaxed] = useState(false);
  const [strictSecurityReady, setStrictSecurityReady] = useState(false);
  const [securityPending, setSecurityPending] = useState(false);
  const [sourceState, setSourceState] = useState<SourceStateSnapshot | null | "unsupported">(null);
  const sourceReqRef = useRef(0);
  const loadedSourceIdRef = useRef<string | null | undefined>(undefined);
  const loadedSourceRevRef = useRef<string | undefined>(undefined);
  const loadedSourceRevsRef = useRef<Map<string, string>>(new Map());
  const pendingEpochBumpRef = useRef(false);
  const sourceReadyPromiseRef = useRef<Promise<void> | null>(null);
  const resolveSourceReadyRef = useRef<(() => void) | null>(null);
  if (!sourceReadyPromiseRef.current) {
    sourceReadyPromiseRef.current = new Promise<void>((resolve) => {
      resolveSourceReadyRef.current = resolve;
    });
  }
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resolveSourceReadyRef.current?.();
      resolveSourceReadyRef.current = null;
    };
  }, []);

  const applySourceSnapshot = useCallback((snap: SourceStateSnapshot | "unsupported", bumpEpoch: boolean) => {
    if (bumpEpoch) pendingEpochBumpRef.current = true;
    const markSourceReady = () => {
      resolveSourceReadyRef.current?.();
      resolveSourceReadyRef.current = null;
    };
    if (snap !== "unsupported" && isSourceStateSnapshot(snap)) {
      const nextSource =
        snap.sources.find((s) => s.active) ??
        (snap.activeSourceId
          ? snap.sources.find((s) => s.id === snap.activeSourceId) ?? null
          : null);
      const nextSourceId = nextSource?.id ?? null;
      const nextSourceRev = nextSource ? `${nextSource.id}@${nextSource.version}@${nextSource.installedAt}` : "";
      const prevSourceId = loadedSourceIdRef.current;
      const prevSourceRev = loadedSourceRevRef.current;
      const prevRevs = loadedSourceRevsRef.current;
      const nextRevs = new Map<string, string>();
      for (const s of snap.sources) {
        const rev = `${s.version}@${s.installedAt}`;
        nextRevs.set(s.id, rev);
        if (prevSourceId !== undefined) {
          const oldRev = prevRevs.get(s.id);
          if (oldRev !== undefined && oldRev !== rev) {
            // Same-ID update / overwrite / rollback: clear cached Home page-count BEFORE React remounts <Home>.
            clearHomePagesForSource(s.id);
          }
        }
      }
      if (prevSourceId !== undefined) {
        for (const oldId of prevRevs.keys()) {
          if (!nextRevs.has(oldId)) clearHomePagesForSource(oldId);
        }
      }
      loadedSourceRevsRef.current = nextRevs;
      loadedSourceIdRef.current = nextSourceId;
      loadedSourceRevRef.current = nextSourceRev;
      pruneRecentSourceIds(new Set(snap.sources.map((s) => s.id)));
      if (nextSourceId) recordRecentSourceId(nextSourceId);
      const sameSourceUpdated =
        prevSourceId !== undefined &&
        prevSourceId !== null &&
        prevSourceId === nextSourceId &&
        prevSourceRev !== nextSourceRev;
      const sourceChanged = prevSourceId !== undefined && (prevSourceId !== nextSourceId || prevSourceRev !== nextSourceRev);
      const shouldBump = pendingEpochBumpRef.current || sourceChanged;
      pendingEpochBumpRef.current = false;
      accountRef.current.setGuestSource(nextSourceId);
      accountRef.current.setAccountEnabled(nextSource ? !!nextSource.capabilities.account : false);
      accountRef.current.setAccountFeatures(resolveAccountFeatures(nextSource));
      accountRef.current.setSilentReloginEnabled(canSilentReloginForSource(nextSource));
      if (sameSourceUpdated) {
        accountRef.current.resetUnsupported();
      }
      setActiveCoverAspectSource(nextSourceId, nextSource?.coverAspect ?? null);
      markSourceReady();
      setSourceState(prev => bumpEpoch ? snap : mergeSourceCatalogSnapshot(prev, snap));
      if (shouldBump) {
        setLineEpoch((n) => n + 1);
      }
    } else {
      pendingEpochBumpRef.current = false;
      accountRef.current.setGuestSource(null);
      accountRef.current.setAccountEnabled(true);
      accountRef.current.setAccountFeatures(DEFAULT_ACCOUNT_FEATURES);
      accountRef.current.setSilentReloginEnabled(true);
      setActiveCoverAspectSource(null, null);
      markSourceReady();
      setSourceState("unsupported");
    }
  }, []);

  const loadSourceState = useCallback((bumpEpoch = false) => {
    if (bumpEpoch === true) pendingEpochBumpRef.current = true;
    const req = ++sourceReqRef.current;
    if (!resolveSourceReadyRef.current) {
      sourceReadyPromiseRef.current = new Promise<void>((resolve) => {
        resolveSourceReadyRef.current = resolve;
      });
    }
    const sourceReq = req === 1 && !bumpEpoch
      ? (takePreloadedSourceState<SourceStateSnapshot>() ?? api.sourceState())
      : api.sourceState();
    void sourceReq
      .then((snap) => {
        if (!mountedRef.current || req !== sourceReqRef.current) return;
        applySourceSnapshot(isSourceStateSnapshot(snap) ? snap : "unsupported", false);
      })
      .catch(() => {
        if (!mountedRef.current || req !== sourceReqRef.current) return;
        applySourceSnapshot("unsupported", false);
      });
  }, [applySourceSnapshot]);

  const refreshSourceState = useCallback(() => loadSourceState(false), [loadSourceState]);

  useEffect(() => {
    loadSourceState(false);
    const onSourceChanged = (event: Event) => {
      const snapshot = extractSourceChangedSnapshot(event);
      if (snapshot) {
        sourceReqRef.current += 1;
        applySourceSnapshot(snapshot, true);
        return;
      }
      loadSourceState(true);
    };
    const onCatalogChanged = (event: Event) => setSourceState(prev => applySourceCatalogChange(prev, event));
    window.addEventListener("hg:source-changed", onSourceChanged);
    window.addEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    return () => {
      window.removeEventListener("hg:source-changed", onSourceChanged);
      window.removeEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    };
  }, [applySourceSnapshot, loadSourceState]);

  const sourceStateRef = useRef(sourceState);
  sourceStateRef.current = sourceState;
  const sourceReady = sourceState !== null && sourceState !== "unsupported";

  useEffect(() => {
    if (!sourceReady) return;
    const timer = window.setTimeout(() => {
      void runSilentSourceUpdate(sourceStateRef.current, { force: true });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [sourceReady]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void runSilentSourceUpdate(sourceStateRef.current);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const sourceStateStatus: "loading" | "ready" | "unsupported" =
    sourceState === null ? "loading" : sourceState === "unsupported" ? "unsupported" : "ready";

  const activeSource = useMemo<InstalledSourceSummary | null>(() => {
    if (!sourceState || sourceState === "unsupported") return null;
    return (
      sourceState.sources.find((s) => s.active) ??
      (sourceState.activeSourceId
        ? sourceState.sources.find((s) => s.id === sourceState.activeSourceId) ?? null
        : null)
    );
  }, [sourceState]);

  const capabilities = useMemo<ResolvedSourceCapabilities>(() => {
    if (sourceState === null || sourceState === "unsupported") return ALL_CAPABILITIES;
    if (!activeSource) return NO_CAPABILITIES;
    const c = activeSource.capabilities;
    return {
      home: !!c.home,
      search: !!c.search,
      catalog: {
        categories: !!c.catalog?.categories,
        topics: c.catalog?.topics ?? !!c.catalog?.categories,
        tags: !!c.catalog?.tags,
        rankings: !!c.catalog?.rankings,
        authors: !!c.catalog?.authors,
      },
      detail: {
        episodes: !!c.detail?.episodes,
        related: !!c.detail?.related,
        comments: !!c.detail?.comments,
      },
      playback: {
        hls: !!c.playback?.hls,
        mp4: !!c.playback?.mp4,
        flv: !!c.playback?.flv,
        subtitles: !!c.playback?.subtitles,
        danmaku: !!c.playback?.danmaku,
      },
      posts: !!c.posts,
      account: !!c.account,
      lines: !!c.lines,
    };
  }, [sourceState, activeSource]);

  const accountFeatures = useMemo<ResolvedAccountFeatures>(
    () => resolveAccountFeatures(activeSource),
    [activeSource],
  );
  const canSilentRelogin = useMemo(
    () => canSilentReloginForSource(activeSource),
    [activeSource],
  );

  const prevSourceIdRef = useRef<string | null | undefined>(undefined);
  const prevSourceSigRef = useRef<string | undefined>(undefined);
  const activeSourceIdRef = useRef<string | null>(null);
  activeSourceIdRef.current = activeSource?.id ?? null;
  const pendingSourceNavRef = useRef<{ sourceId: string; page: PageInput; seq: number } | null>(null);
  const pendingSourceNavSeqRef = useRef(0);
  const readBootRef = useRef<() => void>(() => {});
  const activeSourceSig = activeSource
    ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}@${activeSource.origins.join(",")}`
    : "";
  useLayoutEffect(() => {
    accountRef.current.setGuestSource(activeSource?.id ?? null);
    accountRef.current.setAccountEnabled(capabilities.account);
    accountRef.current.setAccountFeatures(accountFeatures);
    accountRef.current.setSilentReloginEnabled(canSilentRelogin);
  }, [activeSource?.id, capabilities.account, accountFeatures, canSilentRelogin]);
  useEffect(() => {
    if (sourceState === null) return;
    const nextId = activeSource?.id ?? null;
    const idChanged = prevSourceIdRef.current !== undefined && prevSourceIdRef.current !== nextId;
    const sigChanged = prevSourceSigRef.current !== undefined && prevSourceSigRef.current !== activeSourceSig;
    if (idChanged || sigChanged) {
      const pendingNav = pendingSourceNavRef.current;
      if (pendingNav && nextId && pendingNav.sourceId === nextId) {
        pendingSourceNavRef.current = null;
        if (getFullscreenElement()) {
          void exitDocumentFullscreen().catch(() => {});
        }
        setFsState(false);
        setCleanState(false);
        setLockedState(false);
        if (pendingNav.page.kind !== "feed") setTheaterState(false);
        const page = { ...pendingNav.page, key: `p${++seq}` } as Page;
        setNav((prev) => {
          const nextStacks = createEmptyNavStacks();
          nextStacks[prev.tab] = [page];
          return { tab: prev.tab, railBucket: null, stacks: nextStacks };
        });
      } else {
        setNav((prev) => {
          let changed = false;
          const nextStacks = { ...prev.stacks };
          for (const bucket of NAV_BUCKETS) {
            const cur = prev.stacks[bucket];
            const kept = cur.filter((p) => p.kind === "settings");
            if (kept.length !== cur.length) {
              nextStacks[bucket] = kept;
              changed = true;
            }
          }
          const nextRailBucket = prev.railBucket && nextStacks[prev.railBucket].length === 0 ? null : prev.railBucket;
          if (!changed && nextRailBucket === prev.railBucket) return prev;
          return { tab: prev.tab, railBucket: nextRailBucket, stacks: nextStacks };
        });
      }
      // Run app_boot AFTER useLayoutEffect has updated guestSourceId & generation,
      // so setGuestSource cannot invalidate restoreSession when switching back to a logged-in source.
      readBootRef.current();
    }
    prevSourceIdRef.current = nextId;
    prevSourceSigRef.current = activeSourceSig;
  }, [sourceState, activeSource?.id, activeSourceSig]);

  useEffect(() => claimSystemThemeOwner(), []);

  useEffect(() => {
    const sync = () => {
      const next = resolveTheme(themePreference);
      if (themeRef.current !== next) beginThemeTransition();
      themeRef.current = next;
      setThemeState(next);
    };
    sync();
    if (themePreference === "system") {
      return subscribeSystemTheme(sync);
    }
  }, [themePreference]);

  useLayoutEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const setTheme = useCallback((next: ThemePreference) => {
    const resolved = resolveTheme(next);
    if (resolved !== themeRef.current) beginThemeTransition();
    themeRef.current = resolved;
    try { localStorage.setItem(STORAGE_KEYS.theme, next); } catch { /* ignore */ }
    setThemePreferenceState(next);
    setThemeState(resolved);
  }, []);

  const setAndroidUiStyle = useCallback((style: AndroidUiStyle) => {
    if (style !== dynamicColorState.uiStyle && dynamicColorState.uiStyleSupported) {
      beginThemeTransition();
    }
    setAndroidUiStylePref(style);
  }, [dynamicColorState.uiStyle, dynamicColorState.uiStyleSupported]);

  const setDynamicColor = useCallback((on: boolean) => {
    const next = Boolean(on);
    if (next !== dynamicColorState.enabled && dynamicColorState.supported) {
      beginThemeTransition();
    }
    setDynamicColorEnabled(next);
  }, [dynamicColorState.enabled, dynamicColorState.supported]);

  const setDynamicColorStyle = useCallback((style: DynamicColorStyle) => {
    if (style !== dynamicColorState.style && dynamicColorState.supported && dynamicColorState.enabled) {
      beginThemeTransition();
    }
    setDynamicColorStylePref(style);
  }, [dynamicColorState.style, dynamicColorState.supported, dynamicColorState.enabled]);

  const setDynamicColorSpec = useCallback((spec: DynamicColorSpec) => {
    if (spec !== dynamicColorState.spec && dynamicColorState.supported && dynamicColorState.enabled) {
      beginThemeTransition();
    }
    setDynamicColorSpecPref(spec);
  }, [dynamicColorState.spec, dynamicColorState.supported, dynamicColorState.enabled]);

  useEffect(() => {
    if (initialWriteNeededRef.current) {
      initialWriteNeededRef.current = false;
      lastPersistEffectRef.current = p;
      writePersistNow();
      return;
    }
    const previous = lastPersistEffectRef.current;
    if (p === previous) return;
    lastPersistEffectRef.current = p;
    const deferVolume = volumeOnlyPersistRef.current
      && previous.volume !== p.volume
      && isOnlyVolumeOrMutedChanged(previous, p);
    volumeOnlyPersistRef.current = false;
    if (deferVolume) {
      persistDirtyRef.current = true;
      clearPersistTimer();
      persistTimerRef.current = window.setTimeout(() => {
        persistTimerRef.current = undefined;
        if (persistDirtyRef.current) writePersistNow();
      }, PERSIST_DEBOUNCE_MS);
      return;
    }
    writePersistNow();
  }, [p, clearPersistTimer, writePersistNow]);

  useEffect(() => {
    const flushIfDirty = () => {
      if (persistDirtyRef.current) writePersistNow();
    };
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") flushIfDirty();
    };
    window.addEventListener("pagehide", flushIfDirty);
    window.addEventListener("beforeunload", flushIfDirty);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      flushIfDirty();
      clearPersistTimer();
      window.removeEventListener("pagehide", flushIfDirty);
      window.removeEventListener("beforeunload", flushIfDirty);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [clearPersistTimer, writePersistNow]);

  useEffect(() => {
    let request = 0;
    let active = true;
    const readBoot = () => {
      const current = ++request;
      const generation = accountRef.current.generation();
      const bootReq = current === 1
        ? (takePreloadedBoot<Awaited<ReturnType<typeof api.boot>>>() ?? api.boot())
        : api.boot();
      void bootReq.then(async (r) => {
        while (resolveSourceReadyRef.current) {
          await sourceReadyPromiseRef.current;
        }
        if (!active || current !== request) return;
        if (accountRef.current.generation() === generation) {
          setSiteOrigin(r.base || "");
          accountRef.current.restoreSession(r.user && (r.user as User).id ? r.user as User : null, r.base || "", generation);
        }
        if (typeof r.strict_security === "boolean") {
          setStrictSecurityState(r.strict_security);
          setHtmlStrictSecurity(r.strict_security);
          setStrictSecurityReady(true);
        }
        setCliRelaxed(!!r.cli_relaxed);
      }).catch(() => { /* 离线也能用 */ });
    };
    readBootRef.current = readBoot;
    readBoot();
    // 切线/代理变化后由 boot 决定会话：可信线路间后端保留登录（rebase），
    // 不再先 setUser(null) 闪退；不可信/自定义切线后端已清会话，boot 返回 null 正常登出。
    // 切源后的 boot 由上方 activeSource?.id effect 在 setGuestSource 完成后触发，避免 generation 竞态丢会话。
    const changed = () => { readBoot(); };
    window.addEventListener("hg:line-changed", changed);
    window.addEventListener("hg:proxy-changed", changed);
    return () => {
      active = false;
      readBootRef.current = () => {};
      window.removeEventListener("hg:line-changed", changed);
      window.removeEventListener("hg:proxy-changed", changed);
    };
  }, []);

  // Rust 侧广告过滤默认关闭且不持久化：仅当本端已保存开启时在挂载时同步一次，
  // 默认关闭时零启动 IPC；后续变更由 setHlsAdFilter 直接同步。
  useEffect(() => {
    if (p.hlsAdFilter) {
      void api.hlsAdFilterSet(true).catch(() => { /* 浏览器预览无宿主时忽略 */ });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setStrictSecurity = useCallback(async (on: boolean) => {
    if (!strictSecurityReady) throw new Error(tr("shared.securitySettingNotReadyYetPlease"));
    setSecurityPending(true);
    try {
      const saved = await api.securitySet(on);
      setHtmlStrictSecurity(saved);
      setStrictSecurityState(saved);
    } finally {
      setSecurityPending(false);
    }
  }, [strictSecurityReady]);

  const toast = showToast;
  /** 自动选线切换成功后由 `autoLine.ts` 派发，这里只负责显示 */
  useEffect(() => {
    const onLine = (e: Event) => {
      const d = (e as CustomEvent<{ region: "cn" | "intl"; host: string; ms: number }>).detail;
      if (!d) return;
      pushToastItem({ msg: "", line: d }, 3200);
    };
    window.addEventListener("hg:line", onLine);
    return () => window.removeEventListener("hg:line", onLine);
  }, []);
  /** 自动选线：默认线路与备选线路全都不通。
   *
   * 只说一次（60s 节流）——巡检本身 10s 一轮，不节流会一直弹。
   * 以前这种情况会悄悄切到 `.ai`（接口全 404），用户只看到「加载失败」，
   * 根本不知道是网络的事。
   */
  useEffect(() => {
    let last = 0;
    const onDown = () => {
      const now = Date.now();
      if (now - last < 60_000) return;
      last = now;
      pushToastItem({ msg: tr("shared.allLinesUnreachableCheckYourNetwork"), icon: "info" }, 3600);
    };
    window.addEventListener("hg:line-down", onDown);
    return () => window.removeEventListener("hg:line-down", onDown);
  }, []);
  /** 线路真的换了（自动、手切都算）：
   *
   * 旧数据全是在上一个域名上拉的，留着等于对着一条死链路。但各列表页只在
   * 挂载时拉一次，所以这里给一个递增的 key，让它们重挂载、重新请求。
   */
  useEffect(() => {
    const bump = () => setLineEpoch((n) => n + 1);
    window.addEventListener("hg:line-changed", bump);
    window.addEventListener("hg:proxy-changed", bump);
    return () => {
      window.removeEventListener("hg:line-changed", bump);
      window.removeEventListener("hg:proxy-changed", bump);
    };
  }, []);

  const exitNativeFs = useCallback(() => {
    if (getFullscreenElement()) {
      void exitDocumentFullscreen().catch(() => {});
    }
  }, []);

  const activeCanTheater = (activeBucket === "home" && stack.length === 0) || stack[stack.length - 1]?.kind === "feed";
  useLayoutEffect(() => {
    if (!activeCanTheater) setTheaterState(false);
  }, [activeCanTheater]);

  const setTab = useCallback((t: Tab, mode?: "root") => {
    exitNativeFs();
    setFsState(false);
    setCleanState(false);
    setLockedState(false);
    const curNav = navRef.current;
    const currentBucket: NavBucket = curNav.railBucket ?? curNav.tab;
    if (currentBucket !== t || t !== "home") setTheaterState(false);
    setNav((prev) => {
      const bucket: NavBucket = prev.railBucket ?? prev.tab;
      if (bucket === t || mode === "root") {
        if (bucket === t && !prev.stacks[t].length) return prev;
        return { tab: t, railBucket: null, stacks: { ...prev.stacks, [t]: [] } };
      }
      return { tab: t, railBucket: null, stacks: prev.stacks };
    });
  }, [exitNativeFs]);
  const lastProfileAutoSyncRef = useRef<{ scope: string; at: number }>({ scope: "", at: 0 });
  useEffect(() => {
    if (activeBucket !== "profile") return undefined;
    // Defer auto-sync past the 210ms tab entrance animation so busy-state re-renders never collide with the slide.
    const timer = window.setTimeout(() => {
      const acc = accountRef.current;
      const scope = `${acc.accountScope}:${lineEpoch}`;
      const now = Date.now();
      const needsSync = !acc.accountSync.favoritesKnown || Boolean(acc.accountSync.error) || Boolean(acc.accountSync.authError);
      if (!needsSync && lastProfileAutoSyncRef.current.scope === scope && now - lastProfileAutoSyncRef.current.at < 20_000) {
        return;
      }
      lastProfileAutoSyncRef.current = { scope, at: now };
      void acc.syncAccount().catch(() => {});
    }, 240);
    return () => window.clearTimeout(timer);
  }, [activeBucket, lineEpoch]);
  const push = useCallback((pg: PageInput) => {
    if (pg.kind === "feed" && pg.source === "season") {
      const page: FeedContext = { ...pg, source: pg.source, key: `p${++seq}` };
      setNav((prev) => {
        const bucket: NavBucket = prev.railBucket ?? prev.tab;
        const cur = prev.stacks[bucket];
        const nextStack = cur[cur.length - 1]?.kind === "feed" ? [...cur.slice(0, -1), page] : [...cur, page];
        return { ...prev, stacks: { ...prev.stacks, [bucket]: limitNavStack(bucket, nextStack) } };
      });
      return;
    }
    exitNativeFs();
    setFsState(false);
    setCleanState(false);
    setLockedState(false);
    if (pg.kind !== "feed") setTheaterState(false);
    const page = { ...pg, key: `p${++seq}` } as Page;
    setNav((prev) => {
      const bucket: NavBucket = prev.railBucket ?? prev.tab;
      const next = [...prev.stacks[bucket], page];
      const capped = limitNavStack(bucket, next);
      return { ...prev, stacks: { ...prev.stacks, [bucket]: capped } };
    });
  }, [exitNativeFs]);
  const openRootPage = useCallback((pg: PageInput) => {
    exitNativeFs();
    setFsState(false);
    setCleanState(false);
    setLockedState(false);
    if (pg.kind !== "feed") setTheaterState(false);
    if (pg.kind === "ranks" || pg.kind === "settings") {
      const targetBucket: RailBucket = pg.kind;
      const forceSection = pg.kind === "settings" && Boolean(pg.section);
      setNav((prev) => {
        const currentBucket: NavBucket = prev.railBucket ?? prev.tab;
        const existing = prev.stacks[targetBucket];
        if (currentBucket === targetBucket) {
          if (forceSection) {
            return { ...prev, stacks: { ...prev.stacks, [targetBucket]: [{ ...pg, key: `p${++seq}` } as Page] } };
          }
          if (existing.length > 1) {
            return { ...prev, stacks: { ...prev.stacks, [targetBucket]: existing.slice(0, 1) } };
          }
          return prev;
        }
        if (existing.length > 0 && !forceSection) {
          return { ...prev, railBucket: targetBucket };
        }
        return {
          ...prev,
          railBucket: targetBucket,
          stacks: { ...prev.stacks, [targetBucket]: [{ ...pg, key: `p${++seq}` } as Page] },
        };
      });
      return;
    }
    const page = { ...pg, key: `p${++seq}` } as Page;
    setNav((prev) => ({
      tab: prev.tab,
      railBucket: null,
      stacks: { ...prev.stacks, [prev.tab]: [page] },
    }));
  }, [exitNativeFs]);
  const pop = useCallback(() => {
    exitNativeFs();
    setFsState(false);
    setCleanState(false);
    setLockedState(false);
    setNav((prev) => {
      const bucket: NavBucket = prev.railBucket ?? prev.tab;
      const cur = prev.stacks[bucket];
      if (prev.railBucket !== null) {
        if (cur.length > 1) {
          return { ...prev, stacks: { ...prev.stacks, [bucket]: cur.slice(0, -1) } };
        }
        return {
          ...prev,
          railBucket: null,
          stacks: cur.length ? { ...prev.stacks, [bucket]: [] } : prev.stacks,
        };
      }
      if (!cur.length) return prev;
      return { ...prev, stacks: { ...prev.stacks, [bucket]: cur.slice(0, -1) } };
    });
  }, [exitNativeFs]);
  const activateSourceAndPush = useCallback(async (sourceId: string, page: PageInput) => {
    const targetId = sourceId.trim();
    if (!targetId) return;
    if (activeSourceIdRef.current === targetId) {
      push(page);
      return;
    }
    const navSeq = ++pendingSourceNavSeqRef.current;
    pendingSourceNavRef.current = { sourceId: targetId, page, seq: navSeq };
    try {
      const next = await api.sourceActivate(targetId);
      const resolvedActive =
        next?.sources?.find((s) => s.active)?.id ?? next?.activeSourceId ?? null;
      if (resolvedActive !== targetId) {
        if (pendingSourceNavRef.current?.seq === navSeq) pendingSourceNavRef.current = null;
        throw new Error(tr("account.failedToSwitchSourceForFavorite"));
      }
      notifySourceChanged(next);
    } catch (error) {
      if (pendingSourceNavRef.current?.seq === navSeq) pendingSourceNavRef.current = null;
      throw error;
    }
  }, [push]);

  const addSearch = useCallback((q: string) => {
    const t = q.trim();
    if (!t) return;
    setP((s) => ({ ...s, searchHist: [t, ...s.searchHist.filter((x) => x !== t)].slice(0, 12) }));
  }, []);
  const removeSearch = useCallback((q: string) => {
    const t = q.trim();
    if (!t) return;
    setP((s) => ({ ...s, searchHist: s.searchHist.filter((x) => x !== t) }));
  }, []);
  const clearSearchHist = useCallback(() => setP((s) => ({ ...s, searchHist: [] })), []);

  const logout = useCallback(async () => {
    await accountRef.current.logout();
    window.dispatchEvent(new Event("hg:home-cache-clear"));
    toast(tr("shared.signedOut"), "info");
  }, [toast]);

  const setTheater = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTheaterState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
  }, []);

  const setFs = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setFsState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
    // 进出全屏/净屏时把「净屏」收掉，避免退出后 UI 还藏着
    setCleanState(false);
  }, []);

  const setClean = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setCleanState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
  }, []);

  const setLocked = useCallback((v: boolean) => {
    setLockedState(v);
  }, []);

  const setMuted = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setP((s) => {
      const nextMuted = typeof v === "function" ? v(s.muted) : v;
      if (!nextMuted && s.volume === 0) {
        return { ...s, muted: false, volume: lastVolumeRef.current || 0.7 };
      }
      return { ...s, muted: nextMuted };
    });
  }, []);
  const setMuteOnStartup = useCallback((on: boolean) => {
    setP((s) => ({ ...s, muteOnStartup: on }));
  }, []);
  const setPlaybackRate = useCallback((rate: number) => {
    setP((s) => {
      const next = normalizePlaybackRate(rate, s.playbackRate);
      return next === s.playbackRate ? s : { ...s, playbackRate: next };
    });
  }, []);
  const setSwipeEp = useCallback((on: boolean) => {
    setP((s) => ({ ...s, swipeEp: on }));
  }, []);
  const setPreferHevc = useCallback((on: boolean) => {
    setP((s) => ({ ...s, preferHevc: on }));
  }, []);
  const setBalanceVolume = useCallback((on: boolean) => {
    setP((s) => ({ ...s, balanceVolume: on }));
  }, []);
  const setFsIdleSecs = useCallback((secs: number) => {
    setP((s) => ({ ...s, fsIdleSecs: [0, 3, 5, 10].includes(secs) ? secs : 3 }));
  }, []);
  const setIdleControlsTransparency = useCallback((percent: number) => {
    setP((s) => ({ ...s, idleControlsTransparency: normalizeIdleControlsTransparency(percent) }));
  }, []);
  const setStartupTab = useCallback((t: Tab) => {
    setP((s) => ({ ...s, startupTab: (["home", "search", "category", "library", "profile"] as Tab[]).includes(t) ? t : "home" }));
  }, []);
  const setAmbientGlow = useCallback((on: boolean) => {
    setP((s) => ({ ...s, ambientGlow: on }));
  }, []);
  const setEnhanceMode = useCallback((mode: EnhanceMode) => {
    setP((s) => ({ ...s, enhanceMode: normalizeEnhanceMode(mode) ?? "off" }));
  }, []);
  const setEnhanceStrength = useCallback((strength: EnhanceStrength) => {
    setP((s) => ({ ...s, enhanceStrength: normalizeEnhanceStrength(strength) ?? "standard" }));
  }, []);
  const setSkipIntroSecs = useCallback((secs: number) => {
    setP((s) => ({ ...s, skipIntroSecs: clampSkipSecs(secs) }));
  }, []);
  const setSkipOutroSecs = useCallback((secs: number) => {
    setP((s) => ({ ...s, skipOutroSecs: clampSkipSecs(secs) }));
  }, []);
  const setHlsAdFilter = useCallback((on: boolean) => {
    setP((s) => ({ ...s, hlsAdFilter: on }));
    // Rust 侧不持久化该开关，默认关闭；把手势之外的每次变更都同步到媒体层。
    void api.hlsAdFilterSet(on).catch(() => { /* 浏览器预览无宿主时忽略 */ });
  }, []);
  const setHoldSlowEnabled = useCallback((on: boolean) => {
    setP((s) => ({ ...s, holdSlowEnabled: on }));
  }, []);
  const setHiddenPlaybackButtons = useCallback((buttons: PlaybackButton[]) => {
    const hiddenPlaybackButtons = normalizeHiddenPlaybackButtons(buttons);
    setP((s) => ({ ...s, hiddenPlaybackButtons }));
  }, []);
  const setOledGuard = useCallback((on: boolean) => {
    setP((s) => ({ ...s, oledGuard: on }));
  }, []);
  const setBackgroundPlay = useCallback((on: boolean) => {
    writeBackgroundPlay(on);
    setBackgroundPlayState(on);
  }, []);
  const setAutoPip = useCallback((on: boolean) => {
    writeAutoPip(on);
    setAutoPipState(on);
  }, []);
  const setVolume = useCallback((v: number) => {
    const volume = Math.max(0, Math.min(1, v));
    if (volume > 0) lastVolumeRef.current = volume;
    volumeOnlyPersistRef.current = true;
    setP((s) => ({ ...s, volume, muted: volume === 0 }));
  }, []);

  const sourceStateValue = useMemo<SourceStateValue>(() => ({
    lineEpoch, sourceState, sourceStateStatus, activeSource, capabilities, accountFeatures, refreshSourceState,
  }), [lineEpoch, sourceState, sourceStateStatus, activeSource, capabilities, accountFeatures, refreshSourceState]);

  const navigationActionsValue = useMemo<NavigationActions>(() => ({
    setTab, push, openRootPage, pop, activateSourceAndPush,
  }), [setTab, push, openRootPage, pop, activateSourceAndPush]);

  const navigationStackValue = useMemo<NavigationStackState>(() => ({
    stack, navStacks, activeBucket, railBucket, push, openRootPage, pop,
  }), [stack, navStacks, activeBucket, railBucket, push, openRootPage, pop]);

  const navigationValue = useMemo<NavigationState>(() => ({
    tab, railBucket, activeBucket, setTab, stack, navStacks, push, openRootPage, pop,
  }), [tab, railBucket, activeBucket, setTab, stack, navStacks, push, openRootPage, pop]);

  const playbackChromeValue = useMemo<PlaybackChromeState>(() => ({
    theater, setTheater, fs, setFs, clean, setClean, locked, setLocked,
  }), [theater, setTheater, fs, setFs, clean, setClean, locked, setLocked]);

  const playbackAudioValue = useMemo<PlaybackAudioState>(() => ({
    muted: p.muted, setMuted, volume: p.volume, setVolume,
  }), [p.muted, setMuted, p.volume, setVolume]);

  const loginModalValue = useMemo<LoginModalState>(() => ({
    loginOpen, setLoginOpen,
  }), [loginOpen, setLoginOpen]);

  const accountScopeValue = useMemo<AccountScopeState>(() => ({
    accountScope: account.accountScope, accountGeneration: account.generation,
  }), [account.accountScope, account.generation]);

  const accountValue = useMemo<AccountState>(() => ({
    user, setUser, setLoginOpen, logout,
    accountScope: account.accountScope, accountSync: account.accountSync, syncAccount: account.syncAccount,
    accountGeneration: account.generation,
    likes: account.likes, favs: account.favs, postLikes: account.postLikes, postFavs: account.postFavs,
    favSet: account.favSet, postFavSet: account.postFavSet, likeSet: account.likeSet, postLikeSet: account.postLikeSet, followSet: account.followSet,
    get history() { return getHistorySnapshot(); }, follows: account.follows,
    favEpCounts: account.favEpCounts, seedFavoriteEpisodes: account.seedFavoriteEpisodes, ackFavoriteEpisodes: account.ackFavoriteEpisodes,
    isLiked: account.isLiked, isFav: account.isFav, isFollowing: account.isFollowing,
    setCollected: account.setCollected, setLiked: account.setLiked, setFollowing: account.setFollowing, actionPending: account.actionPending,
    toggleLikeLocal: account.toggleLikeLocal, toggleFavLocal: account.toggleFavLocal, toggleFollowLocal: account.toggleFollowLocal,
    addHistory: account.addHistory, clearHistory: account.clearHistory, removeHistory: account.removeHistory, mergePeerLibrary: account.mergePeerLibrary, mergePeerLibraries: account.mergePeerLibraries, exportSourceLibraries: account.exportSourceLibraries,
    sourceLibraryRevision: account.sourceLibraryRevision, readSourceLibrarySnapshot: account.readSourceLibrarySnapshot, removeOtherSourceFavorite: account.removeOtherSourceFavorite,
  }), [user, setUser, setLoginOpen, logout, account]);

  const preferencesValue = useMemo<PreferencesState>(() => ({
    theme, themePreference, setTheme,
    androidUiStyle: dynamicColorState.uiStyle,
    androidUiStyleSupported: dynamicColorState.uiStyleSupported,
    setAndroidUiStyle,
    dynamicColor: dynamicColorState.enabled,
    dynamicColorSupported: dynamicColorState.supported,
    setDynamicColor,
    dynamicColorStyle: dynamicColorState.style,
    setDynamicColorStyle,
    dynamicColorSpec: dynamicColorState.spec,
    setDynamicColorSpec,
    muteOnStartup: p.muteOnStartup, setMuteOnStartup,
    playbackRate: p.playbackRate, setPlaybackRate,
    swipeEp: p.swipeEp, setSwipeEp,
    preferHevc: p.preferHevc, setPreferHevc,
    balanceVolume: p.balanceVolume, setBalanceVolume,
    fsIdleSecs: p.fsIdleSecs, setFsIdleSecs,
    idleControlsTransparency: p.idleControlsTransparency, setIdleControlsTransparency,
    startupTab: p.startupTab, setStartupTab,
    ambientGlow: p.ambientGlow, setAmbientGlow,
    enhanceMode: p.enhanceMode, setEnhanceMode,
    enhanceStrength: p.enhanceStrength, setEnhanceStrength,
    skipIntroSecs: p.skipIntroSecs, setSkipIntroSecs,
    skipOutroSecs: p.skipOutroSecs, setSkipOutroSecs,
    hlsAdFilter: p.hlsAdFilter, setHlsAdFilter,
    holdSlowEnabled: p.holdSlowEnabled, setHoldSlowEnabled,
    hiddenPlaybackButtons: p.hiddenPlaybackButtons, setHiddenPlaybackButtons,
    oledGuard: p.oledGuard, setOledGuard,
    backgroundPlay, setBackgroundPlay,
    autoPip, setAutoPip,
    srTestScale, setSrTestScale,
    srTestDetailGain, setSrTestDetailGain,
    srTestPortraitContrast, setSrTestPortraitContrast,
    srTestDeblock, setSrTestDeblock,
    srTestGrain, setSrTestGrain,
    srTestFaceMask, setSrTestFaceMask,
    strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity,
  }), [
    theme, themePreference, setTheme,
    dynamicColorState.uiStyle, dynamicColorState.uiStyleSupported, setAndroidUiStyle,
    dynamicColorState.enabled, dynamicColorState.supported, setDynamicColor,
    dynamicColorState.style, setDynamicColorStyle,
    dynamicColorState.spec, setDynamicColorSpec,
    p.muteOnStartup, setMuteOnStartup,
    p.playbackRate, setPlaybackRate,
    p.swipeEp, setSwipeEp,
    p.preferHevc, setPreferHevc,
    p.balanceVolume, setBalanceVolume,
    p.fsIdleSecs, setFsIdleSecs,
    p.idleControlsTransparency, setIdleControlsTransparency,
    p.startupTab, setStartupTab,
    p.ambientGlow, setAmbientGlow,
    p.enhanceMode, setEnhanceMode,
    p.enhanceStrength, setEnhanceStrength,
    p.skipIntroSecs, setSkipIntroSecs,
    p.skipOutroSecs, setSkipOutroSecs,
    p.hlsAdFilter, setHlsAdFilter,
    p.holdSlowEnabled, setHoldSlowEnabled,
    p.hiddenPlaybackButtons, setHiddenPlaybackButtons,
    p.oledGuard, setOledGuard,
    backgroundPlay, setBackgroundPlay,
    autoPip, setAutoPip,
    srTestScale, srTestDetailGain, srTestPortraitContrast, srTestDeblock, srTestGrain, srTestFaceMask,
    strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity,
  ]);

  const searchHistoryValue = useMemo<SearchHistoryState>(() => ({
    searchHist: p.searchHist, addSearch, removeSearch, clearSearchHist,
  }), [p.searchHist, addSearch, removeSearch, clearSearchHist]);

  const value = useMemo<Store>(() => ({
    platform: envPlatform,
    ...preferencesValue,
    ...searchHistoryValue,
    ...navigationValue,
    activateSourceAndPush,
    ...accountValue,
    ...loginModalValue,
    ...playbackChromeValue,
    ...playbackAudioValue,
    ...sourceStateValue,
    get history() { return getHistorySnapshot(); },
    get toasts() { return toastList; }, toast,
  }), [preferencesValue, searchHistoryValue, navigationValue, activateSourceAndPush, accountValue, loginModalValue, playbackChromeValue, playbackAudioValue, sourceStateValue, toast]);

  return (
    <SourceStateCtx.Provider value={sourceStateValue}>
      <NavigationActionsCtx.Provider value={navigationActionsValue}>
        <NavigationStackCtx.Provider value={navigationStackValue}>
          <NavigationCtx.Provider value={navigationValue}>
          <PlaybackChromeCtx.Provider value={playbackChromeValue}>
            <PlaybackAudioCtx.Provider value={playbackAudioValue}>
              <LoginModalCtx.Provider value={loginModalValue}>
                <AccountScopeCtx.Provider value={accountScopeValue}>
                  <AccountCtx.Provider value={accountValue}>
                    <PreferencesCtx.Provider value={preferencesValue}>
                      <SearchHistoryCtx.Provider value={searchHistoryValue}>
                        <Ctx.Provider value={value}>{children}</Ctx.Provider>
                      </SearchHistoryCtx.Provider>
                    </PreferencesCtx.Provider>
                  </AccountCtx.Provider>
                </AccountScopeCtx.Provider>
              </LoginModalCtx.Provider>
            </PlaybackAudioCtx.Provider>
          </PlaybackChromeCtx.Provider>
          </NavigationCtx.Provider>
        </NavigationStackCtx.Provider>
      </NavigationActionsCtx.Provider>
    </SourceStateCtx.Provider>
  );
}
