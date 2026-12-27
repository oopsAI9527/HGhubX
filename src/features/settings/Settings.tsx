import { Button, SegmentedControl, TextArea } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, APP_VERSION, hostOf, isMobile, isPictureEnhanceSupported, logLine, platform, type CacheStatsReport } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { useAccount, useHistory, useNavigationStack, usePreferences, useSourceState, useToast } from "../../shared/model/store";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { PageCoveredContext, PageEnteringContext } from "../../shared/model/pageVisibility";
import { clearFavoriteSnapshots } from "../../shared/model/favoriteDetailCache";
import { ConfirmDialog, DialogHeader, Empty, Modal, Toggle } from "../../shared/ui/ui";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { LanInterconnectIcon } from "./lan/lanIcons";
import ContentPreferencesSettings from "./ContentPreferencesSettings";
import SettingsSection from "./SettingsSection";
import SettingsDisclosure from "./SettingsDisclosure";
import AppUpdateSettings from "./AppUpdateSettings";
import AboutView from "./AboutView";
import { useAppUpdate } from "../../shared/model/appUpdater";
import { USAGE_AGREEMENT_VERSION } from "../../shared/storage/usageAgreement";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { clearPlaybackLog, exportPlaybackLog, formatLogSize, initPlaybackLog, LOG_LIMIT_TIERS, refreshPlaybackLogStatus, setPlaybackLog, setPlaybackLogLimit, tracePlayback, usePlaybackLog } from "../../shared/diagnostics/playbackDiagnostics";
import { formatNetDiag, shortVerdict } from "../../shared/diagnostics/netDiagReport";
import { copyText } from "../../shared/lib/clipboard";
import { HAPTIC_LEVELS, setHapticLevel, triggerHaptic, useHapticLevel, type HapticLevel } from "../../shared/lib/haptics";
import { BOLD_TEXT_PREFERENCES, useBoldText } from "../../shared/lib/boldText";
import {
  DYNAMIC_COLOR_SPECS,
  DYNAMIC_COLOR_STYLES,
  type DynamicColorSpec,
  type DynamicColorStyle,
} from "../../shared/lib/dynamicColor";
import { isAmbientGlowSupported } from "../playback/AmbientGlow";
import { isBalanceVolumeSupported } from "../playback/balanceVolume";
import { requestAndroidNotificationPermission } from "../playback/mediaSession";
import { isNativePipSupported } from "../playback/nativePip";
import { PLAYBACK_RATES } from "../playback/playbackRates";
import { PictureEnhanceSetting } from "../playback/PictureEnhanceSetting";
import SkipIntroOutroSetting from "./SkipIntroOutroSetting";
import SleepTimerSetting from "./SleepTimerSetting";
import DanmakuSettings from "../danmaku/DanmakuSettings";
import { formatSleepRemaining, useSleepTimer } from "../../shared/model/sleepTimer";
import IdleControlsSetting from "./IdleControlsSetting";
import PlaybackControlSettings from "./PlaybackControlSettings";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { IBack, IBold, IBoltF, IBroom, IChevR, IClock, ICompress, IDesignSpec, IFileText, IFilm, IFilter, IGlobe, IHeadphones, IHeart, IHome, IInfo, ILayers, ILink, ILockF, IMoon, IPalette, IPip, IRefresh, ISearch, ISettings, IShare, ISpark, ISun, ISwatchBook, IVol, IVolMute } from "../../shared/ui/icons";
import { formatLocaleOptionSummary, getLocaleMeta, N_, tr, trDynamic, useLocale } from "../../shared/i18n";
import LanguageSettings from "./LanguageSettings";
import { SourceSelect } from "../../shared/ui/SourceSelect";
import { matchSettingGroups, SETTING_CLUSTERS, SETTING_GROUP_TITLES, type SettingGroup } from "./settingsSearch";

const LinePicker = lazy(() => import("./LinePicker"));
const ProxySettings = lazy(() => import("./ProxySettings"));
const SourceManager = lazy(() => import("./SourceManager"));
const SiteCookieManagerModal = lazy(() => import("./SiteCookieManagerModal"));
const LanInterconnect = lazy(() => import("./LanInterconnect"));
import { EngineChoice } from "../playback/native/EngineChoice";
const LibraryDialog = lazy(() => import("../library/LibraryDialog"));
const UsageAgreementText = lazy(() => import("../../shared/ui/UsageAgreement").then((m) => ({ default: m.UsageAgreementText })));

function IShield({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      <path d="m9.5 12.2 1.8 1.8 3.5-3.8" />
    </svg>
  );
}

const CACHE_LIMIT_TIERS = [128, 256, 512, 1024, 0] as const;
const DYNAMIC_COLOR_STYLE_GROUPS = [{
  options: DYNAMIC_COLOR_STYLES.map((style) => ({ value: style, label: style })),
}] as const;
const DYNAMIC_COLOR_SPEC_GROUPS = [{
  options: DYNAMIC_COLOR_SPECS.map((spec) => ({ value: spec, label: spec })),
}] as const;
const FIXED_PLAYBACK_RATE_GROUPS = [{
  options: PLAYBACK_RATES.map((rate) => ({ value: String(rate), label: `${rate}×` })),
}] as const;

// 展开时复用在途读取，后台补读跳过已请求项；数据变更则以最新一轮为准。
function summaryReader<T>(load: () => Promise<T>, apply: (value: T) => void, fail?: () => void) {
  let latest: { pending: boolean } | undefined;
  const read = async (reason: "initial" | "open" | "refresh" = "refresh") => {
    if (reason === "initial" && latest) return;
    if (reason === "open" && latest?.pending) return;
    const current = { pending: true };
    latest = current;
    try {
      const value = await load();
      if (current === latest) apply(value);
    } catch {
      if (current === latest) fail?.();
    } finally {
      current.pending = false;
    }
  };
  read.reset = () => { latest = undefined; };
  return read;
}

function useDelayedUnmount(open: boolean): boolean {
  const [rendered, setRendered] = useState(open);
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const reduced = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setRendered(false), reduced ? 0 : 220);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);
  return open || rendered;
}

/** On narrow mobile phones, 4–5 option labels like "Categories" or "Unlimited" clip inside equal-width segmented tracks; use wrapping 44px filter pills instead. */
function SettingsOptionPicker({
  ariaLabel,
  activeIndex,
  options,
  desktopClassName = "w-full",
}: {
  ariaLabel: string;
  activeIndex: number;
  options: readonly { key: string | number; label: string; active: boolean; disabled?: boolean; onSelect: () => void }[];
  desktopClassName?: string;
}) {
  if (isMobile) {
    return (
      <div role="group" aria-label={ariaLabel} className="ios-option-grid w-full" data-count={options.length}>
        {options.map((opt) => (
          <Button
            key={opt.key}
            type="button"
            disabled={opt.disabled}
            aria-pressed={opt.active}
            onClick={opt.onSelect}
            className="ios-filter-pill is-toolbar-action w-full justify-center min-w-0 min-h-11 px-2.5 text-[13px] whitespace-nowrap"
          >
            {opt.label}
          </Button>
        ))}
      </div>
    );
  }
  return (
    <SegmentedControl className={desktopClassName} aria-label={ariaLabel} activeIndex={activeIndex}>
      {options.map((opt) => (
        <Button
          key={opt.key}
          type="button"
          disabled={opt.disabled}
          aria-pressed={opt.active}
          onClick={opt.onSelect}
        >
          {opt.label}
        </Button>
      ))}
    </SegmentedControl>
  );
}

/* 独立设置页：由桌面侧栏或移动端「我的」进入。 */
export default function Settings({ onBack, wide, initialSection }: { onBack?: () => void; wide: boolean; initialSection?: "content" }) {
  const covered = useContext(PageCoveredContext);
  const entering = useContext(PageEnteringContext);
  const deferSummaries = isMobile && (entering || covered);
  const locale = useLocale();
  const hapticLevel = useHapticLevel();
  const sleepTimer = useSleepTimer();
  const boldText = useBoldText();
  const {
    theme, themePreference, setTheme,
    androidUiStyle, androidUiStyleSupported, setAndroidUiStyle,
    dynamicColor, dynamicColorSupported, setDynamicColor,
    dynamicColorStyle, setDynamicColorStyle,
    dynamicColorSpec, setDynamicColorSpec,
    muteOnStartup, setMuteOnStartup, playbackRate, setPlaybackRate, preferHevc, setPreferHevc, balanceVolume, setBalanceVolume,
    startupTab, setStartupTab, ambientGlow, setAmbientGlow, skipIntroSecs, skipOutroSecs,
    hlsAdFilter, setHlsAdFilter,
    hiddenPlaybackButtons, oledGuard, setOledGuard, backgroundPlay, setBackgroundPlay, autoPip, setAutoPip,
    strictSecurity, strictSecurityReady, securityPending, setStrictSecurity,
  } = usePreferences();
  const { favs, accountScope, accountGeneration } = useAccount();
  const initialGroup: SettingGroup | undefined = initialSection === "content" ? "content" : undefined;
  const [openGroups, setOpenGroups] = useState(() => new Set<SettingGroup>(initialGroup ? [initialGroup] : []));
  const [activeGroup, setActiveGroup] = useState<SettingGroup>(initialGroup ?? "general");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCollapsed, setSearchCollapsed] = useState(() => new Set<SettingGroup>());
  const [containerWide, setContainerWide] = useState(
    () => typeof window === "undefined" || (window.innerWidth >= 760 && window.innerHeight > 520),
  );
  const normalizedSearch = searchQuery.trim();
  const searchActive = normalizedSearch.length > 0;
  const wideDesktop = wide && containerWide;
  const masterDetail = wideDesktop && !searchActive;
  const storageSubscribed = !covered && (
    masterDetail
      ? activeGroup === "storage"
      : searchActive
        ? !searchCollapsed.has("storage")
        : openGroups.has("storage")
  );
  const history = useHistory(storageSubscribed);
  const { capabilities, activeSource, lineEpoch } = useSourceState();
  const { stack } = useNavigationStack();
  const toast = useToast();
  const { preferences: contentPrefs } = useContentPreferences();
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const canCategory = capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const startupTabs = ([
    ...(capabilities.home ? [["home", tr("nav.home")] as const] : []),
    ...(capabilities.search ? [["search", tr("common.search")] as const] : []),
    ...(canCategory ? [["category", tr("nav.categories")] as const] : []),
    ["profile", tr("nav.profile")] as const,
  ]);
  const [about, setAbout] = useState(false);
  const [agreementOpen, setAgreementOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [cookieManagerOpen, setCookieManagerOpen] = useState(false);
  const [cookieSummary, setCookieSummary] = useState<{ sources: number; cookies: number } | null>(null);
  const [lineOpen, setLineOpen] = useState(false);
  const [lineVisited, setLineVisited] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [lanOpen, setLanOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  useEffect(() => {
    if (covered) setLibraryOpen(false);
  }, [covered]);
  const [sourcesGroupVisited, setSourcesGroupVisited] = useState(false);
  const [lanGroupVisited, setLanGroupVisited] = useState(false);
  const [networkGroupVisited, setNetworkGroupVisited] = useState(false);
  const sourceMounted = useDelayedUnmount(sourceOpen);
  useEffect(() => {
    if (lineOpen) setLineVisited(true);
  }, [lineOpen]);
  const [pairedCount, setPairedCount] = useState(0);
  const [lineBase, setLineBase] = useState("");
  const [lineLoaded, setLineLoaded] = useState(false);
  const [autoLineOn, setAutoLineOn] = useState(autoLineEnabled);
  const clearBusy = useRef(false);
  const [clearError, setClearError] = useState("");
  const [cacheInfo, setCacheInfo] = useState<CacheStatsReport | null>(null);
  const [cacheSavingLimit, setCacheSavingLimit] = useState(false);
  const [lineError, setLineError] = useState("");
  const [clearing, setClearing] = useState(false);
  const appUpdate = useAppUpdate();
  const playbackLog = usePlaybackLog();
  const [exportingLog, setExportingLog] = useState(false);
  const [logSavingLimit, setLogSavingLimit] = useState(false);
  const [clearLogOpen, setClearLogOpen] = useState(false);
  const [clearingLog, setClearingLog] = useState(false);
  const [clearLogError, setClearLogError] = useState("");
  const clearLogBusy = useRef(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagReport, setDiagReport] = useState<string | null>(null);
  const [copyingReport, setCopyingReport] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const railJumpUntil = useRef(0);
  const masterDetailRef = useRef(masterDetail);
  masterDetailRef.current = masterDetail;

  useLayoutEffect(() => {
    const el = pageRef.current;
    if (!el || !wide) return;
    const syncWidth = () => setContainerWide(el.clientWidth >= 760 && el.clientHeight > 520);
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [wide]);

  useEffect(() => {
    if (!wideDesktop) return;
    if (sourceOpen) {
      setSourceOpen(false);
      setActiveGroup("sources");
    }
    if (lanOpen) {
      setLanOpen(false);
      setActiveGroup("lan");
    }
  }, [wideDesktop, sourceOpen, lanOpen]);

  useEffect(() => {
    if (isMobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const root = pageRef.current;
      if (!root || root.closest("[inert]")) return;
      if (document.querySelector(".ios-overlay.is-open")) return;
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (
          target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable
        ),
      );
      const isFind = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f";
      const isSlash = event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey;
      const input = searchInputRef.current;
      if (!input) return;
      if (inEditable) {
        if (isFind && target === input) {
          event.preventDefault();
          event.stopPropagation();
          input.select();
        }
        return;
      }
      if (!isFind && !isSlash) return;
      event.preventDefault();
      event.stopPropagation();
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const changeSearch = (value: string) => {
    if (searchCollapsed.size && value.trim() !== normalizedSearch) setSearchCollapsed(new Set());
    setSearchQuery(value);
  };

  useEffect(() => {
    if (!initialGroup) return;
    setActiveGroup(initialGroup);
    setOpenGroups((previous) => (previous.has(initialGroup) ? previous : new Set(previous).add(initialGroup)));
    if (masterDetailRef.current) {
      scrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    railJumpUntil.current = Date.now() + 450;
    const frame = requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${initialGroup}`);
      target?.scrollIntoView({ block: "start", behavior: "instant" });
      target?.querySelector<HTMLElement>(".ios-settings-trigger")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialGroup]);

  const sourceOrganization = useSourceOrganization();
  const sourceHint = activeSource ? `${sourceDisplayName(activeSource, sourceOrganization)} v${activeSource.version}` : "";
  const readLine = useMemo(() => summaryReader(
    api.lineState,
    (state) => { setLineBase(state.base); setLineError(""); setLineLoaded(true); },
    () => setLineError(tr("settings.failedToReadLineTapTo")),
  ), []);
  const refreshPeers = useMemo(() => summaryReader(
    () => api.lanListPeers().catch(() => api.tvPeerList()),
    (list) => setPairedCount(list.length),
  ), []);
  const readCache = useMemo(() => summaryReader(
    api.cacheStats,
    (stats) => { if (stats && typeof stats.usedBytes === "number") setCacheInfo(stats); },
  ), []);
  const readCookies = useMemo(() => summaryReader(
    api.sourceCookieListAll,
    (list) => {
      const cookies = list.reduce((sum, item) => sum + (item.status.cookieCount || 0), 0);
      setCookieSummary({ sources: list.length, cookies });
    },
  ), []);
  const formatCacheBytes = (bytes: number) => {
    if (bytes >= 1024 * 1024 * 1024) {
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 * 1024 ? 1 : 2).replace(/\.0+$/, "")} GB`;
    }
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return bytes > 0 ? "< 1 KB" : "0 KB";
  };
  const formatCacheLimitLabel = (mb: number) =>
    mb === 0 ? tr("settings.unlimited") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
  const cacheLimitMb = cacheInfo
    ? (cacheInfo.unlimited || cacheInfo.limitMb === 0 ? 0 : (cacheInfo.limitMb ?? Math.round(cacheInfo.limitBytes / (1024 * 1024))))
    : 128;
  const cacheUnlimited = cacheLimitMb === 0;
  // 手机进场结束后再排空闲任务；主动展开不等待，离场或遮盖时取消排队。
  const deferLineRead = isMobile && capabilities.lines;
  useEffect(() => {
    if (deferSummaries) return;
    let cancelled = false;
    let timerId: number | undefined;
    let idleId: number | undefined;
    const run = () => {
      if (cancelled) return;
      if (deferLineRead) void readLine("initial");
      void initPlaybackLog();
      void refreshPeers("initial");
      void readCache("initial");
      void readCookies("initial");
    };
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(run, { timeout: 220 });
    } else {
      timerId = window.setTimeout(run, 120);
    }
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
      if (idleId !== undefined) window.cancelIdleCallback?.(idleId);
    };
  }, [deferSummaries, deferLineRead, readLine, refreshPeers, readCache, readCookies]);
  useEffect(() => {
    const onCookiesUpdated = () => {
      if (deferSummaries) readCookies.reset();
      else void readCookies();
    };
    window.addEventListener("hg:source-cookies-updated", onCookiesUpdated);
    return () => window.removeEventListener("hg:source-cookies-updated", onCookiesUpdated);
  }, [deferSummaries, readCookies]);
  useEffect(() => {
    const syncNetwork = () => {
      if (deferSummaries) readLine.reset();
      else if (capabilities.lines) void readLine();
      setAutoLineOn(autoLineEnabled());
    };
    let rafId: number | undefined;
    if (!capabilities.lines) {
      readLine.reset();
    } else if (!isMobile) {
      rafId = window.requestAnimationFrame(() => { void readLine("initial"); });
    }
    window.addEventListener("hg:line-changed", syncNetwork);
    window.addEventListener("hg:auto-line-changed", syncNetwork);
    window.addEventListener("hg:source-changed", syncNetwork);
    return () => {
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      window.removeEventListener("hg:line-changed", syncNetwork);
      window.removeEventListener("hg:auto-line-changed", syncNetwork);
      window.removeEventListener("hg:source-changed", syncNetwork);
    };
  }, [capabilities.lines, deferSummaries, readLine]);

  const showBack = Boolean(onBack) || isMobile || stack.length > 1;
  const themeSummary = themePreference === "system" ? tr("settings.auto") : theme === "dark" ? tr("settings.dark") : tr("settings.light");
  const boldTextSummary = boldText.resolved ? tr("settings.boldText") : undefined;
  const uiStyleSummary = androidUiStyleSupported
    ? (androidUiStyle === "classic" ? tr("settings.uiStyleClassic") : tr("settings.uiStyleMd3"))
    : undefined;
  const startupTabLabel = startupTabs.find(([value]) => value === startupTab)?.[1];
  const languageSummaryText = formatLocaleOptionSummary(getLocaleMeta(locale));
  const generalSummary = [themeSummary, boldTextSummary, languageSummaryText, uiStyleSummary, startupTabLabel].filter(Boolean).join(" · ");
  const hasPictureEnhance = isPictureEnhanceSupported();
  const hasAmbientGlow = isAmbientGlowSupported();
  const hasBalanceVolume = isBalanceVolumeSupported();
  const hasAutoPip = isNativePipSupported();
  const playbackSummary = [
    sleepTimer.mode === "countdown"
      ? `${tr("sleepTimer.title")} ${formatSleepRemaining(sleepTimer.remainingMs)}`
      : sleepTimer.mode === "episode"
        ? `${tr("sleepTimer.title")} · ${tr("sleepTimer.afterEpisodeShort")}`
        : false,
    playbackRate !== 1 && tr("feed.speedXWithValue", playbackRate),
    preferHevc && tr("feed.preferHd"),
    backgroundPlay && tr("settings.backgroundPlay"),
    autoPip && hasAutoPip && tr("settings.autoPip"),
    skipIntroSecs > 0 && tr("settings.introS", skipIntroSecs),
    skipOutroSecs > 0 && tr("settings.outroS", skipOutroSecs),
    isMobile && hiddenPlaybackButtons.length > 0 && tr("settings.hidden", hiddenPlaybackButtons.length),
  ].filter(Boolean).join(" · ");
  const contentSummary = contentPrefs.paused
    ? tr("settings.blockingPaused")
    : contentPrefs.blockedTags.length > 0
      ? tr("settings.blockedTags", contentPrefs.blockedTags.length)
      : tr("settings.noBlockedTags");
  const dataSummary = cacheInfo
    ? `${formatCacheBytes(cacheInfo.usedBytes)} / ${formatCacheLimitLabel(cacheLimitMb)}`
    : tr("settings.favoritesWatchHistoryItems", favs.length, history.length);
  const sourceSummary = [
    sourceHint || tr("common.notSet"),
    capabilities.lines && lineBase ? hostOf(lineBase) : "",
  ].filter(Boolean).join(" · ");
  const lanSummary = pairedCount > 0 ? tr("settings.paired", pairedCount) : undefined;
  const networkSummary = strictSecurityReady
    ? (strictSecurity ? tr("settings.strictSecurityMode") : tr("settings.compatibilityMode"))
    : undefined;
  const logLimitMb = playbackLog.unlimited || playbackLog.limitMb === 0 ? 0 : playbackLog.limitMb;
  const logUnlimited = logLimitMb === 0;
  const diagSummary = playbackLog.ready && playbackLog.usedBytes > 0
    ? `${playbackLog.enabled ? tr("settings.detailedLogsOn") : tr("settings.basicLogsOnly")} · ${formatLogSize(playbackLog.usedBytes)}`
    : (playbackLog.enabled ? tr("settings.detailedLogsOn") : tr("settings.basicLogsOnly"));
  const storageSummary = playbackLog.enabled ? `${dataSummary} · ${tr("settings.detailedLogsOn")}` : dataSummary;
  const aboutSummary = appUpdate?.has_update ? tr("common.newVersionV", appUpdate.latest) : `v${APP_VERSION}`;
  const handleToggleAutoLine = useCallback((on: boolean) => {
    void setAutoLine(on).catch(() => toast(tr("settings.failedToPauseAutoLineSelection"), "info"));
    setAutoLineOn(on);
    toast(on ? tr("settings.autoLineSelectionEnabled") : tr("settings.autoLineSelectionDisabledChooseA"), "info");
  }, [toast]);

  const visibleGroups = useMemo(
    () => matchSettingGroups(
      normalizedSearch,
      { isMobile, hasLines: capabilities.lines, hasPictureEnhance, hasAmbientGlow, hasBalanceVolume, hasUiStyle: androidUiStyleSupported, hasDynamicColor: dynamicColorSupported, hasAutoPip },
      {
        general: generalSummary,
        playback: `${playbackSummary} ${tr("library.title")} ${tr("library.services")}`,
        content: contentSummary,
        sources: sourceSummary,
        lan: lanSummary,
        network: networkSummary,
        storage: `${storageSummary} ${diagSummary}`,
        about: aboutSummary,
      },
    ),
    [
      normalizedSearch, locale, capabilities.lines, hasPictureEnhance, hasAmbientGlow, hasBalanceVolume, androidUiStyleSupported, dynamicColorSupported, hasAutoPip,
      generalSummary, playbackSummary, contentSummary, sourceSummary, lanSummary, networkSummary, storageSummary, diagSummary, aboutSummary,
    ],
  );
  const visibleGroupSet = useMemo(() => new Set(visibleGroups), [visibleGroups]);
  useEffect(() => {
    if (visibleGroups.length && !visibleGroups.includes(activeGroup)) {
      setActiveGroup(visibleGroups[0]);
    }
  }, [activeGroup, visibleGroups]);

  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    for (const prev of root.querySelectorAll<HTMLElement>('[data-search-match="true"]')) {
      prev.removeAttribute("data-search-match");
    }
    if (!normalizedSearch) return;
    const tokens = normalizedSearch.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return;
    const frame = requestAnimationFrame(() => {
      const container = contentRef.current;
      if (!container) return;
      const rows = [
        ...container.querySelectorAll<HTMLElement>(
          ".ios-settings-panel:not([hidden]) .ios-settings-row, .ios-settings-panel:not([hidden]) .ios-appearance-row, .ios-settings-panel:not([hidden]) .ios-settings-disclosure",
        ),
      ];
      const exact = rows.filter((el) => {
        const text = (el.textContent ?? "").toLowerCase();
        return tokens.every((token) => text.includes(token));
      });
      const matched = exact.length > 0
        ? exact
        : rows.filter((el) => {
          const text = (el.textContent ?? "").toLowerCase();
          return tokens.some((token) => text.includes(token));
        });
      for (const el of matched) el.setAttribute("data-search-match", "true");
      const first = matched[0];
      const scroller = scrollRef.current;
      if (!first || !scroller) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const firstRect = first.getBoundingClientRect();
      if (firstRect.top < scrollerRect.top + 12 || firstRect.bottom > scrollerRect.bottom - 12) {
        const reduced = typeof window !== "undefined"
          && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        const nextTop = Math.max(0, scroller.scrollTop + (firstRect.top - scrollerRect.top) - 72);
        scroller.scrollTo({ top: nextTop, behavior: reduced ? "instant" : "smooth" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [normalizedSearch, visibleGroups]);

  const showRail = masterDetail;
  const groupIcons: Record<SettingGroup, ReactNode> = {
    general: <ISpark size={16} />,
    playback: <IFilm size={16} />,
    content: <IFilter size={16} />,
    sources: <ILayers size={16} />,
    lan: <LanInterconnectIcon size={16} />,
    network: <ILink size={16} />,
    storage: <IBroom size={16} />,
    about: <IInfo size={16} />,
  };

  const isGroupVisible = (group: SettingGroup) => (
    masterDetail
      ? activeGroup === group
      : searchActive
        ? (visibleGroupSet.has(group) && !searchCollapsed.has(group))
        : openGroups.has(group)
  );
  const sourcesVisible = !covered && isGroupVisible("sources");
  const lanVisible = !covered && isGroupVisible("lan");
  const networkVisible = !covered && isGroupVisible("network");
  useEffect(() => {
    if (sourcesVisible) setSourcesGroupVisited(true);
  }, [sourcesVisible]);
  useEffect(() => {
    if (lanVisible) setLanGroupVisited(true);
  }, [lanVisible]);
  useEffect(() => {
    if (networkVisible) setNetworkGroupVisited(true);
  }, [networkVisible]);

  // 搜索自动展开只补齐尚未派发的摘要，不因摘要返回后命中列表重算而反复刷新。
  const searchStorage = searchActive && !covered && visibleGroupSet.has("storage");
  const searchLan = isMobile && searchActive && lanVisible;
  const searchLines = deferLineRead && searchActive && sourcesVisible;
  useEffect(() => {
    if (searchStorage && isMobile) {
      void readCache("initial");
      void readCookies("initial");
    }
    if (searchLan) void refreshPeers("initial");
    if (searchLines) void readLine("initial");
  }, [searchStorage, searchLan, searchLines, readCache, readCookies, refreshPeers, readLine]);
  useEffect(() => {
    if (searchStorage) void refreshPlaybackLogStatus();
  }, [searchStorage]);

  const readGroup = (group: SettingGroup) => {
    if (group === "storage") {
      void readCache("open");
      void readCookies("open");
      if (playbackLog.ready) void refreshPlaybackLogStatus();
      else void initPlaybackLog();
    }
    if (group === "lan") void refreshPeers("open");
    if (group === "sources" && capabilities.lines && !lineLoaded) void readLine("open");
  };

  const selectGroup = (group: SettingGroup) => {
    setActiveGroup(group);
    readGroup(group);
    if (masterDetail) {
      scrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    setOpenGroups((previous) => (previous.has(group) ? previous : new Set(previous).add(group)));
    railJumpUntil.current = Date.now() + 650;
    requestAnimationFrame(() => {
      const target = contentRef.current?.querySelector<HTMLElement>(`#settings-${group}`);
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      target?.scrollIntoView({ block: "start", behavior: reduced ? "instant" : "smooth" });
    });
  };

  useEffect(() => () => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  const handleScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const scroller = scrollRef.current;
      if (!scroller) return;
      const nextScrolled = scroller.scrollTop > 4;
      if (scrolledRef.current !== nextScrolled) {
        scrolledRef.current = nextScrolled;
        setScrolled(nextScrolled);
      }
      if (masterDetailRef.current || !showRail || !visibleGroups.length || Date.now() < railJumpUntil.current) return;
      const scrollerTop = scroller.getBoundingClientRect().top;
      const viewportH = scroller.clientHeight;
      const maxScroll = Math.max(0, scroller.scrollHeight - viewportH);
      if (scroller.scrollTop <= 4) {
        const first = visibleGroups[0];
        setActiveGroup((previous) => (previous === first ? previous : first));
        return;
      }
      const bandBottom = Math.min(440, Math.max(180, viewportH * 0.55));
      const entries: { group: SettingGroup; top: number; bottom: number }[] = [];
      for (const group of visibleGroups) {
        const el = contentRef.current?.querySelector<HTMLElement>(`#settings-${group}`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        entries.push({ group, top: rect.top - scrollerTop, bottom: rect.bottom - scrollerTop });
      }
      if (!entries.length) return;
      let current: SettingGroup = entries[0].group;
      let bestOverlap = -1;
      for (const entry of entries) {
        const overlap = Math.max(0, Math.min(entry.bottom, bandBottom) - Math.max(entry.top, 0));
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          current = entry.group;
        }
      }
      if (bestOverlap <= 0) {
        for (const entry of entries) {
          if (entry.top <= bandBottom) current = entry.group;
        }
      }
      if (maxScroll > 16 && scroller.scrollTop >= maxScroll - 6) {
        const visibleOpen = entries.filter((entry) => openGroups.has(entry.group) && entry.bottom > 0 && entry.top < viewportH);
        current = visibleOpen.length > 0 ? visibleOpen[visibleOpen.length - 1].group : entries[entries.length - 1].group;
      }
      setActiveGroup((previous) => (previous === current ? previous : current));
    });
  };

  const section = (group: SettingGroup, summary: ReactNode, renderBody: () => ReactNode, clustered = false) => {
    if (searchActive && !visibleGroupSet.has(group)) return null;
    const directAction = !wideDesktop && !searchActive && (group === "lan" || (group === "sources" && !capabilities.lines));
    const isOpen = directAction ? false : isGroupVisible(group);
    return (
      <SettingsSection
        key={group}
        group={group}
        title={SETTING_GROUP_TITLES[group]}
        icon={groupIcons[group]}
        summary={summary}
        open={isOpen}
        pane={masterDetail}
        active={masterDetail ? activeGroup === group : isOpen}
        clustered={clustered}
        directAction={directAction}
        eagerMount={!isMobile && group === "storage"}
        onToggle={() => {
          if (directAction) {
            if (group === "lan") {
              readGroup(group);
              setLanOpen(true);
            } else if (group === "sources") {
              setSourceOpen(true);
            }
            return;
          }
          const opening = !isOpen;
          if (opening) readGroup(group);
          if (searchActive) {
            setSearchCollapsed((previous) => {
              const next = new Set(previous);
              if (next.has(group)) next.delete(group); else next.add(group);
              return next;
            });
          } else {
            if (opening) setActiveGroup(group);
            setOpenGroups((previous) => {
              const next = new Set(previous);
              if (next.has(group)) next.delete(group); else next.add(group);
              return next;
            });
          }
        }}
      >
        {renderBody}
      </SettingsSection>
    );
  };

  const renderGroup = (group: SettingGroup, clustered: boolean): ReactNode => {
    switch (group) {
      case "general":
        return section("general", generalSummary, () => <>
            <div className="ios-appearance-row items-center">
              <span className="ios-setting-icon">{themePreference === "system" ? <IRefresh size={16} /> : theme === "dark" ? <IMoon size={16} /> : <ISun size={16} />}</span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("settings.appearanceMode")}</div>
                {themePreference === "system" && (
                  <div className="text-[12px] text-mut">{tr("settings.systemCurrently", theme === "dark" ? tr("settings.dark") : tr("settings.light"))}</div>
                )}
              </div>
              <SegmentedControl className="ios-appearance-picker" aria-label={tr("settings.appearanceMode")} activeIndex={(["system", "light", "dark"] as const).indexOf(themePreference)}>
                {([['system', tr("settings.auto")], ['light', tr("settings.light")], ['dark', tr("settings.dark")]] as const).map(([value, label]) => (
                  <Button key={value} type="button" aria-pressed={themePreference === value}
                    onClick={() => setTheme(value)}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            <div className="ios-appearance-row items-center">
              <span className="ios-setting-icon"><IBold size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.boldText")}</div>
                {boldText.preference === "system" && boldText.systemBold !== null && (
                  <div className="text-[12px] text-mut">
                    {tr("settings.systemCurrently", boldText.resolved ? tr("settings.boldTextOn") : tr("settings.boldTextOff"))}
                  </div>
                )}
              </div>
              <SegmentedControl
                className="ios-appearance-picker"
                aria-label={tr("settings.boldText")}
                activeIndex={BOLD_TEXT_PREFERENCES.indexOf(boldText.preference)}
              >
                {([
                  ["system", tr("settings.auto")],
                  ["on", tr("settings.boldTextOn")],
                  ["off", tr("settings.boldTextOff")],
                ] as const).map(([value, label]) => (
                  <Button
                    key={value}
                    type="button"
                    aria-pressed={boldText.preference === value}
                    onClick={() => boldText.setPreference(value)}
                  >
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>
            {androidUiStyleSupported && (
              <div className="ios-appearance-row items-center">
                <span className="ios-setting-icon"><ILayers size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.uiStyle")}</div>
                </div>
                <SegmentedControl
                  className="ios-appearance-picker"
                  aria-label={tr("settings.uiStyle")}
                  activeIndex={(["classic", "md3"] as const).indexOf(androidUiStyle)}
                >
                  {([
                    ["classic", tr("settings.uiStyleClassic")],
                    ["md3", tr("settings.uiStyleMd3")],
                  ] as const).map(([value, label]) => (
                    <Button
                      key={value}
                      type="button"
                      aria-pressed={androidUiStyle === value}
                      onClick={() => setAndroidUiStyle(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </SegmentedControl>
              </div>
            )}
            {dynamicColorSupported && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IPalette size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.dynamicColor")}</div>
                <div className="text-[12px] text-mut">{tr("settings.dynamicColorDesc")}</div>
              </div>
              <Toggle desktop on={dynamicColor} onChange={setDynamicColor} label={tr("settings.dynamicColor")} />
            </div>}
            {dynamicColorSupported && dynamicColor && <>
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><ISwatchBook size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.dynamicColorStyle")}</div>
                </div>
                <SourceSelect
                  inline
                  mode="menu"
                  align="end"
                  label={tr("settings.dynamicColorStyle")}
                  value={dynamicColorStyle}
                  groups={DYNAMIC_COLOR_STYLE_GROUPS}
                  onChange={(next) => setDynamicColorStyle(next as DynamicColorStyle)}
                />
              </div>
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IDesignSpec size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.dynamicColorSpec")}</div>
                </div>
                <SourceSelect
                  inline
                  mode="menu"
                  align="end"
                  label={tr("settings.dynamicColorSpec")}
                  value={dynamicColorSpec}
                  groups={DYNAMIC_COLOR_SPEC_GROUPS}
                  onChange={(next) => setDynamicColorSpec(next as DynamicColorSpec)}
                />
              </div>
            </>}
            {isMobile && <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.hapticFeedback")}</div>
                <div className="text-[12px] text-mut">{tr("settings.vibrationStrengthForButtonTapsAnd")}</div>
              </div>
              <SegmentedControl className="w-full" aria-label={tr("settings.hapticFeedback")} activeIndex={HAPTIC_LEVELS.indexOf(hapticLevel)}>
                {([["off", tr("common.off")], ["light", tr("settings.light2")], ["medium", tr("settings.medium")], ["strong", tr("player.strong")]] as readonly [HapticLevel, string][]).map(([level, label]) => (
                  <Button key={level} type="button" data-no-haptic aria-pressed={hapticLevel === level}
                    onClick={() => {
                      setHapticLevel(level);
                      if (level !== "off") triggerHaptic("tap", level);
                    }}>
                    {label}
                  </Button>
                ))}
              </SegmentedControl>
            </div>}
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><IHome size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.startupPage")}</div>
              </div>
              <SettingsOptionPicker
                ariaLabel={tr("settings.startupPage")}
                desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                activeIndex={Math.max(0, startupTabs.findIndex(([value]) => value === startupTab))}
                options={startupTabs.map(([value, label]) => ({
                  key: value,
                  label,
                  active: startupTab === value,
                  onSelect: () => setStartupTab(value),
                }))}
              />
            </div>
            <div className="ios-settings-subhead">
              <span className="ios-setting-icon" aria-hidden="true"><IGlobe size={16} /></span>
              <span>{tr("settings.language.title")}</span>
            </div>
            <LanguageSettings open={isGroupVisible("general")} />
          </>, clustered);
      case "playback":
        return section("playback", playbackSummary, () => <>
            <Button onClick={() => setLibraryOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IFilm size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("library.title")}</div>
                <div className="text-[12px] text-mut">{tr("library.services")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-subhead">
              <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
              <span>{tr("settings.subhead.playbackCore")}</span>
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IClock size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.fixedPlaybackSpeed")}</div>
                <div className="text-[12px] text-mut">{tr("settings.fixedPlaybackSpeedDesc")}</div>
              </div>
              <SourceSelect
                inline
                align="end"
                label={tr("settings.fixedPlaybackSpeed")}
                value={String(playbackRate)}
                groups={FIXED_PLAYBACK_RATE_GROUPS}
                onChange={(next) => setPlaybackRate(Number(next))}
              />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVolMute size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.muteOnStartup")}</div>
                <div className="text-[12px] text-mut">{tr("settings.enabledByDefaultSoEveryLaunch")}</div>
              </div>
              <Toggle desktop on={muteOnStartup} onChange={setMuteOnStartup} label={tr("settings.muteOnStartup")} />
            </div>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IBoltF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("feed.preferHd")}</div>
                <div className="text-[12px] text-mut">{tr("settings.useHevcWhenAvailableAndAutomatically")}</div>
              </div>
              <Toggle desktop on={preferHevc} onChange={setPreferHevc} label={tr("feed.preferHd")} />
            </div>
            <EngineChoice />
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IHeadphones size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.backgroundPlay")}</div>
                <div className="text-[12px] text-mut">{tr("settings.backgroundPlayDesc")}</div>
              </div>
              <Toggle
                desktop
                on={backgroundPlay}
                onChange={(next) => {
                  setBackgroundPlay(next);
                  if (next) requestAndroidNotificationPermission();
                }}
                label={tr("settings.backgroundPlay")}
              />
            </div>
            {hasAutoPip && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IPip size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.autoPip")}</div>
                <div className="text-[12px] text-mut">{tr("settings.autoPipDesc")}</div>
              </div>
              <Toggle desktop on={autoPip} onChange={setAutoPip} label={tr("settings.autoPip")} />
            </div>}
            <SleepTimerSetting />
            {(hasPictureEnhance || hasAmbientGlow || hasBalanceVolume) && (
              <div className="ios-settings-subhead">
                <span className="ios-setting-icon" aria-hidden="true"><ISpark size={16} /></span>
                <span>{tr("settings.subhead.playbackMedia")}</span>
              </div>
            )}
            {isPictureEnhanceSupported() && <PictureEnhanceSetting />}
            {isAmbientGlowSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><ISun size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.ambientGlow")}</div>
                <div className="text-[12px] text-mut">{tr("settings.softlyExtendsVideoColorsIntoBlack")}</div>
              </div>
              <Toggle desktop on={ambientGlow} onChange={setAmbientGlow} label={tr("settings.ambientGlow")} />
            </div>}
            {isBalanceVolumeSupported() && <div className="ios-settings-row">
              <span className="ios-setting-icon"><IVol size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.balanceVolume")}</div>
                <div className="text-[12px] text-mut">{tr("settings.lowersSuddenLoudEffectsToKeep")}</div>
              </div>
              <Toggle desktop on={balanceVolume} onChange={setBalanceVolume} label={tr("settings.balanceVolume")} />
            </div>}
            <div className="ios-settings-subhead">
              <span className="ios-setting-icon" aria-hidden="true"><IFilter size={16} /></span>
              <span>{tr("settings.subhead.playbackAssist")}</span>
            </div>
            <SkipIntroOutroSetting />
            <DanmakuSettings />
            <div className="ios-settings-row">
              <span className="ios-setting-icon" aria-hidden="true"><IFilter size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.filterHlsAds")}</div>
                <div className="text-[12px] text-mut">{tr("settings.filterHlsAdsDesc")}</div>
              </div>
              <Toggle desktop on={hlsAdFilter} onChange={setHlsAdFilter} label={tr("settings.filterHlsAds")} />
            </div>
            <div className="ios-settings-subhead">
              <span className="ios-setting-icon" aria-hidden="true"><ISettings size={16} /></span>
              <span>{tr("settings.subhead.playbackControls")}</span>
            </div>
            {isMobile && (
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IMoon size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.oledBurnInProtection")}</div>
                </div>
                <Toggle desktop on={oledGuard} onChange={setOledGuard} label={tr("settings.oledBurnInProtection")} />
              </div>
            )}
            <IdleControlsSetting />
            {isMobile && <PlaybackControlSettings />}
          </>, clustered);
      case "content":
        return section("content", contentSummary, () => <ContentPreferencesSettings />, clustered);
      case "sources":
        return section("sources", sourceSummary, () => (wideDesktop ? (
            (sourcesGroupVisited || sourcesVisible) ? (
              <Suspense fallback={<div className="flex justify-center py-8"><Loader className="w-6 h-6" /></div>}>
                <SourceManager
                  embedded
                  open={sourcesVisible}
                  onClose={() => {}}
                  onOpenLines={capabilities.lines ? () => setLineOpen(true) : undefined}
                  lineBase={lineBase}
                  lineLoaded={lineLoaded}
                  lineError={lineError}
                  autoLineOn={autoLineOn}
                  onToggleAutoLine={handleToggleAutoLine}
                />
              </Suspense>
            ) : null
          ) : <>
            <Button onClick={() => setSourceOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("nav.sources")}</div>
                <div className="text-[12px] text-mut truncate">{sourceHint || tr("common.notSet")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {capabilities.lines && (
              <Button onClick={() => setLineOpen(true)} className="ios-settings-row text-left pressable">
                <span className="ios-setting-icon"><IBoltF size={16} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.playbackLine")}</div>
                  <div className="text-[12px] text-mut truncate">{lineError || (lineBase ? hostOf(lineBase) : lineLoaded ? tr("common.notSet") : tr("network.loading"))}</div>
                </div>
                <IChevR size={15} className="text-mut" />
              </Button>
            )}
            {capabilities.lines && (
              <div className="ios-settings-row">
                <span className="ios-setting-icon"><IRefresh size={15} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-[14px] text-on">{tr("settings.autoLineSelection")}</div>
                  <div className="text-[12px] text-mut">{tr("settings.probeAlternativeLinesWhenDefaultIs")}</div>
                </div>
                <Toggle desktop label={tr("settings.autoLineSelection")} on={autoLineOn} onChange={handleToggleAutoLine} />
              </div>
            )}
          </>), clustered);
      case "lan":
        return section("lan", lanSummary, () => (wideDesktop ? (
            (lanGroupVisited || lanVisible) ? (
              <Suspense fallback={<div className="flex justify-center py-8"><Loader className="w-6 h-6" /></div>}>
                <LanInterconnect
                  embedded
                  open={lanVisible}
                  onClose={refreshPeers}
                  onSourcesChanged={refreshPeers}
                />
              </Suspense>
            ) : null
          ) : (
            <Button onClick={() => setLanOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><LanInterconnectIcon size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("lan.title")}</div>
                {pairedCount > 0 && <div className="text-[12px] text-mut">{tr("settings.paired", pairedCount)}</div>}
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          )), clustered);
      case "network":
        return section("network", networkSummary, () => <>
            {(networkGroupVisited || networkVisible) && (
              <Suspense fallback={null}>
                <ProxySettings />
              </Suspense>
            )}
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><ILockF size={15} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.strictSecurityMode")}</div>
                <div className="text-[12px] text-mut">
                  {strictSecurityReady && !strictSecurity
                    ? tr("settings.compatibilityModeIsActiveYouCan")
                    : tr("settings.addsProtectionForExternalContentAnd")}
                </div>
              </div>
              <Toggle desktop
                on={strictSecurity}
                disabled={!strictSecurityReady || securityPending}
                onChange={(on) => {
                  void setStrictSecurity(on).then(() => {
                    toast(on ? tr("settings.strictSecurityModeEnabled") : tr("settings.switchedToCompatibilityMode"), "info");
                  }).catch(() => toast(tr("settings.failedToSaveSecuritySettingPrevious"), "info"));
                }}
                label={tr("settings.strictSecurityMode")}
              />
            </div>
          </>, clustered);
      case "storage":
        return section("storage", storageSummary, () => <>
            <div className="ios-settings-subhead">
              <span className="ios-setting-icon" aria-hidden="true"><IBroom size={16} /></span>
              <span>{tr("settings.subhead.storageCache")}</span>
            </div>
            <div className="ios-settings-row bg-s2/60 cursor-default" data-readonly="true">
              <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-(--r-sm) bg-s3 text-mut" aria-hidden="true">
                <IHeart size={16} />
              </span>
              <div className="flex-1 min-w-0">
                <div className="text-[12.5px] font-medium text-mut">{tr("settings.localLibrary")}</div>
                <div className="text-[14px] font-semibold text-on tabular-nums mt-0.5">{tr("settings.favoritesWatchHistoryItems", favs.length, history.length)}</div>
              </div>
            </div>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.cacheLimit")}</div>
                <div className="text-[12px] text-mut">{cacheUnlimited
                  ? tr("settings.noCacheSizeLimitRecommendedWhen")
                  : tr("settings.evictsOldestCacheAbove", formatCacheLimitLabel(cacheLimitMb))}</div>
              </div>
              <div className="basis-full pt-0.5">
                <SettingsOptionPicker
                  ariaLabel={tr("settings.cacheLimit")}
                  desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                  activeIndex={CACHE_LIMIT_TIERS.indexOf(cacheLimitMb as typeof CACHE_LIMIT_TIERS[number])}
                  options={CACHE_LIMIT_TIERS.map((mb) => ({
                    key: mb,
                    label: formatCacheLimitLabel(mb),
                    active: cacheLimitMb === mb,
                    disabled: cacheSavingLimit,
                    onSelect: () => {
                      if (cacheSavingLimit || cacheLimitMb === mb) return;
                      setCacheSavingLimit(true);
                      void api.setCacheLimit(mb)
                        .then((next) => {
                          setCacheInfo(next);
                          toast(mb === 0
                            ? tr("settings.cacheLimitSetToUnlimited")
                            : tr("settings.cacheLimitSetTo", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(formatUserError(e, N_("settings.failedToSavePleaseRetry")), "info"))
                        .finally(() => setCacheSavingLimit(false));
                    },
                  }))}
                />
              </div>
            </div>
            <Button onClick={() => { setClearError(""); void readCache(); setClearOpen(true); }} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.clearCache")}</div>
                <div className="text-[12px] text-mut">{cacheInfo && cacheInfo.usedBytes > 0
                  ? (cacheUnlimited
                      ? tr("settings.usingUnlimited", formatCacheBytes(cacheInfo.usedBytes))
                      : tr("settings.usingOf", formatCacheBytes(cacheInfo.usedBytes), formatCacheLimitLabel(cacheLimitMb)))
                  : (cacheUnlimited
                      ? tr("settings.noCacheUsedUnlimited")
                      : tr("settings.noCacheUsedLimit", formatCacheLimitLabel(cacheLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button onClick={() => setCookieManagerOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IShield size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.siteCookies")}</div>
                {cookieSummary !== null && (
                  <div className="text-[12px] text-mut">
                    {cookieSummary.cookies > 0
                      ? tr("settings.siteCookiesSummary", cookieSummary.sources, cookieSummary.cookies)
                      : tr("settings.siteCookiesEmpty")}
                  </div>
                )}
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-subhead">
              <span className="ios-setting-icon" aria-hidden="true"><IFileText size={16} /></span>
              <span>{tr("settings.group.diagnostics")}</span>
            </div>
            {/* 打不开时先点这里：把 DNS / 代理 / HTTP 结果复制给维护者 */}
            <Button disabled={diagnosing} onClick={async () => {
              setDiagnosing(true);
              try {
                const diag = await api.netDiag();
                // 落盘走原始 JSON（便于脚本统计），复制给对方的是分段可读报告。
                logLine(`[net_diag] ${JSON.stringify(diag)}`);
                const http = (diag.http ?? {}) as { ms?: number; status?: number };
                const dns = (diag.dns ?? {}) as { count?: number; has_fake_ip?: boolean };
                const env = (diag.env ?? {}) as Record<string, unknown>;
                tracePlayback("net.diag", {
                  verdict: String(diag.verdict ?? ""),
                  host: hostOf(String(diag.host ?? "")), http_status: http.status ?? null, http_ms: http.ms ?? null,
                  dns_count: dns.count ?? null, fake_ip: dns.has_fake_ip ?? null,
                  proxy: Object.values(env).some(Boolean), strict: strictSecurity,
                });
                const report = formatNetDiag(diag);
                try {
                  await copyText(report);
                  toast(tr("settings.diagnosticsCopied", shortVerdict(diag)), "ok");
                } catch {
                  setDiagReport(report);
                  toast(tr("settings.diagnosticsFinishedCopyFailedRetryFrom"), "info");
                }
              } catch (e) {
                toast(tr("settings.networkDiagnosticsFailed", formatUserError(e, N_("settings.pleaseTryAgainLater"))), "info");
              } finally {
                setDiagnosing(false);
                void refreshPlaybackLogStatus();
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><ILink size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{diagnosing ? tr("settings.runningDiagnostics") : tr("settings.networkDiagnostics")}</div>
                <div className="text-[12px] text-mut">{tr("settings.checkTheConnectionAndCopyA")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.playbackDiagnosticLog")}</div>
                <div className="text-[12px] text-mut">{tr("settings.versionPlatformActiveLineAndPlayback")}</div>
                {playbackLog.error && <div role="alert" className="text-[12px] text-danger">{trDynamic(playbackLog.error)}</div>}
              </div>
              <Toggle desktop label={tr("settings.playbackDiagnosticLog")} on={playbackLog.enabled} disabled={!playbackLog.ready || playbackLog.pending}
                onChange={(on) => { void setPlaybackLog(on).then(() => toast(on ? tr("settings.playbackDiagnosticsEnabledPlease") : tr("settings.playbackDiagnosticsDisabledExisting"), "ok")).catch(() => toast(tr("settings.failedToSaveLogSettingPlease"), "info")); }} />
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || exportingLog} onClick={async () => {
              setExportingLog(true);
              try {
                const res = await exportPlaybackLog({ title: tr("settings.hghubxDiagnosticLog"), isMobile, platform });
                if (res.method === "cancelled") return;
                const size = formatLogSize(res.bytes);
                if (res.method === "share") toast(tr("settings.shareSheetOpened", size), "ok");
                else if (res.method === "reveal") toast(tr("settings.diagnosticLogSavedAndRevealed", size), "ok");
                else if (res.path && !isMobile) toast(tr("settings.diagnosticLogSaved", size, res.path), "ok");
                else toast(tr("settings.diagnosticLogExported", size), "ok");
              } catch (e) {
                toast(formatUserError(e, N_("settings.failedToExportLog")), "info");
              } finally {
                setExportingLog(false);
                void refreshPlaybackLogStatus();
              }
            }} className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IShare size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{exportingLog ? tr("settings.exporting") : tr("settings.exportDiagnosticLog")}</div>
                <div className="text-[12px] text-mut">{(isMobile || platform === "harmony") ? tr("settings.exportFullLogsIncludingRotatedAnd") : tr("settings.exportFullLogsToDownloadsAnd")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <div className="ios-settings-row flex-wrap">
              <span className="ios-setting-icon"><ICompress size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.logLimit")}</div>
                <div className="text-[12px] text-mut">{logUnlimited
                  ? tr("settings.noLogSizeCapBestWhen")
                  : tr("settings.olderLogsRotateAutomaticallyPast", formatCacheLimitLabel(logLimitMb))}</div>
              </div>
              <div className="basis-full pt-0.5">
                <SettingsOptionPicker
                  ariaLabel={tr("settings.logLimit")}
                  desktopClassName={wideDesktop ? "is-compact" : "w-full"}
                  activeIndex={LOG_LIMIT_TIERS.indexOf(logLimitMb as typeof LOG_LIMIT_TIERS[number])}
                  options={LOG_LIMIT_TIERS.map((mb) => ({
                    key: mb,
                    label: formatCacheLimitLabel(mb),
                    active: logLimitMb === mb,
                    disabled: !playbackLog.ready || playbackLog.pending || logSavingLimit,
                    onSelect: () => {
                      if (!playbackLog.ready || playbackLog.pending || logSavingLimit || logLimitMb === mb) return;
                      setLogSavingLimit(true);
                      void setPlaybackLogLimit(mb)
                        .then(() => {
                          toast(mb === 0
                            ? tr("settings.logLimitSetToUnlimited")
                            : tr("settings.logLimitSetTo", formatCacheLimitLabel(mb)), "ok");
                        })
                        .catch((e) => toast(formatUserError(e, N_("settings.failedToSavePleaseRetry")), "info"))
                        .finally(() => setLogSavingLimit(false));
                    },
                  }))}
                />
              </div>
            </div>
            <Button disabled={!playbackLog.ready || playbackLog.pending || clearingLog}
              onClick={() => { setClearLogError(""); void refreshPlaybackLogStatus(); setClearLogOpen(true); }}
              className="ios-settings-row text-left pressable disabled:opacity-60">
              <span className="ios-setting-icon"><IBroom size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("settings.clearLogs")}</div>
                <div className="text-[12px] text-mut">{playbackLog.usedBytes > 0
                  ? (logUnlimited
                      ? tr("settings.usingUnlimited", formatLogSize(playbackLog.usedBytes))
                      : tr("settings.usingOf", formatLogSize(playbackLog.usedBytes), formatCacheLimitLabel(logLimitMb)))
                  : (logUnlimited
                      ? tr("settings.noLogUsageUnlimited")
                      : tr("settings.noLogUsageLimit", formatCacheLimitLabel(logLimitMb)))}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            {playbackLog.path && <SettingsDisclosure title={tr("settings.logStorageLocation")} icon={<IFileText size={16} />}>
              {playbackLog.path}
            </SettingsDisclosure>}
          </>, clustered);
      case "about":
        return section("about", aboutSummary, () => <>
            <AppUpdateSettings available={appUpdate} />
            <Button onClick={() => setAbout(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><IInfo size={16} /></span>
              <div className="flex-1">
                <div className="text-[14px] text-on">{tr("settings.aboutHghubx")}</div>
                <div className="text-[12px] text-mut">{tr("settings.versionNonCommercialUseOnly", APP_VERSION)}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
            <Button onClick={() => setAgreementOpen(true)} className="ios-settings-row text-left pressable">
              <span className="ios-setting-icon"><ILockF size={16} /></span>
              <div className="flex-1 min-w-0">
                <div className="text-[14px] text-on">{tr("common.termsOfUseAndDisclaimer")}</div>
                <div className="text-[12px] text-mut">{tr("settings.viewFullAgreementAndMainlandChina")}</div>
              </div>
              <IChevR size={15} className="text-mut" />
            </Button>
          </>, clustered);
    }
  };

  const mobileClustered = !masterDetail && !searchActive;
  const columnClass = wideDesktop ? "ios-settings-column is-wide-rail" : "ios-settings-column";

  return (
    <div ref={pageRef} className={`ios-page ios-settings-page ${showBack ? "has-glass-header" : ""} absolute inset-0 bg-bg flex flex-col`}>
      {showBack ? (
        <div data-settings-header className="ios-subpage-header shrink-0" style={{ paddingTop: isMobile ? "var(--sat, 0px)" : 0 }}>
          <div className={`ios-subpage-bar ${columnClass}`}>
            <Button onClick={() => onBack?.()} aria-label={tr("common.back")} className="ios-nav-btn"><IBack size={20} /></Button>
            <h1 className="text-[17px] font-bold text-on">{tr("nav.settings")}</h1>
          </div>
        </div>
      ) : (
        <div data-settings-header className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className={columnClass}>
            <h1 className="ios-page-title text-on">{tr("nav.settings")}</h1>
          </div>
        </div>
      )}
      <div ref={scrollRef} data-settings-scroll className="ios-page-body ios-settings-body flex-1 min-h-0 scroll-y" onScroll={handleScroll}>
        <div ref={contentRef} className={`${columnClass} ios-settings-content`}>
          <div className="ios-settings-search">
            <LocalSearchInput
              ref={searchInputRef}
              value={searchQuery}
              onChange={changeSearch}
              placeholder={tr("settings.searchSettingsPending")}
              ariaLabel={tr("settings.searchSettings")}
              clearLabel={tr("common.clearSearch")}
              data-settings-search=""
            />
          </div>
          <div className={`ios-settings-layout ${masterDetail ? "is-master-detail" : ""}`}>
            {showRail && (
              <nav aria-label={tr("settings.settingsSections")} data-settings-rail="" className="ios-settings-rail">
                {SETTING_CLUSTERS.map((cluster) => {
                  const groupsInCluster = cluster.groups.filter((g) => visibleGroupSet.has(g));
                  if (!groupsInCluster.length) return null;
                  return (
                    <div key={cluster.id} className="ios-settings-rail-cluster" data-settings-rail-cluster={cluster.id}>
                      <div className="ios-settings-rail-cluster-label" aria-hidden="true">{tr(cluster.label)}</div>
                      {groupsInCluster.map((group) => (
                        <Button
                          key={group}
                          id={`settings-title-${group}`}
                          type="button"
                          data-settings-rail-item={group}
                          aria-current={activeGroup === group ? "location" : undefined}
                          aria-controls={`settings-panel-${group}`}
                          onClick={() => selectGroup(group)}
                          className="ios-settings-rail-item"
                        >
                          <span className="shrink-0 flex items-center" aria-hidden="true">{groupIcons[group]}</span>
                          <span className="ios-settings-rail-label">{tr(SETTING_GROUP_TITLES[group])}</span>
                          {group === "about" && appUpdate?.has_update && <span aria-hidden="true" className="ios-settings-rail-dot" />}
                        </Button>
                      ))}
                    </div>
                  );
                })}
              </nav>
            )}
            <div className="ios-settings-sections">
              {searchActive && visibleGroups.length === 0 ? (
                <Empty
                  icon={<ISearch size={24} />}
                  title={tr("settings.noMatchingSettingsFound")}
                  action={tr("common.clearSearch")}
                  onAction={() => { changeSearch(""); searchInputRef.current?.focus(); }}
                />
              ) : mobileClustered ? (
                SETTING_CLUSTERS.map((cluster) => {
                  const items = cluster.groups
                    .map((group) => renderGroup(group, true))
                    .filter(Boolean);
                  if (!items.length) return null;
                  return (
                    <div key={cluster.id} className="ios-settings-cluster" data-settings-cluster={cluster.id}>
                      <div className="ios-section-label ios-settings-cluster-label">{tr(cluster.label)}</div>
                      <div className="ios-settings-cluster-card">{items}</div>
                    </div>
                  );
                })
              ) : (
                SETTING_CLUSTERS.flatMap((cluster) => cluster.groups.map((group) => renderGroup(group, false)))
              )}
            </div>
          </div>

          {isMobile && <div className="text-center text-[12px] text-dim mt-5">{tr("account.hghubxClient", APP_VERSION, platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "harmony" ? "HarmonyOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows")}</div>}
        </div>
      </div>
      <ScrollEdgeButtons
        target={scrollRef}
        inset="page"
        active={!covered && !about && !agreementOpen && !clearOpen && !clearLogOpen && !cookieManagerOpen && !lineOpen && !sourceOpen && !lanOpen && !libraryOpen && diagReport === null}
      />

      {libraryOpen && !covered && (
        <Suspense fallback={null}>
          <LibraryDialog key={`${accountScope}:${accountGeneration}:${lineEpoch}`} onClose={() => setLibraryOpen(false)} />
        </Suspense>
      )}

      {cookieManagerOpen && (
        <Suspense fallback={null}>
          <SiteCookieManagerModal
            open={cookieManagerOpen}
            onClose={() => { setCookieManagerOpen(false); void readCookies(); }}
            onChanged={readCookies}
          />
        </Suspense>
      )}

      {capabilities.lines && (lineVisited || lineOpen) && (
        <Suspense fallback={null}>
          <LinePicker open={lineOpen} onClose={() => { setLineOpen(false); readLine(); }} />
        </Suspense>
      )}
      {!wideDesktop && sourceMounted && (
        <Suspense fallback={null}>
          <SourceManager
            open={sourceOpen}
            onClose={() => setSourceOpen(false)}
            onOpenLines={capabilities.lines ? () => setLineOpen(true) : undefined}
            lineBase={lineBase}
            lineLoaded={lineLoaded}
            lineError={lineError}
            autoLineOn={autoLineOn}
            onToggleAutoLine={handleToggleAutoLine}
          />
        </Suspense>
      )}
      {!wideDesktop && lanOpen && (
        <Suspense fallback={null}>
          <LanInterconnect
            open={lanOpen}
            onClose={() => { setLanOpen(false); refreshPeers(); }}
            onSourcesChanged={refreshPeers}
          />
        </Suspense>
      )}

      <Modal label={tr("common.termsOfUseAndDisclaimer")} open={agreementOpen} onClose={() => setAgreementOpen(false)} width={680}>
        <div className="flex flex-col min-h-0 max-h-[78dvh]">
          <DialogHeader title={tr("common.termsOfUseAndDisclaimer")} onClose={() => setAgreementOpen(false)} />
          <div className="flex-1 min-h-0 scroll-y p-5 select-text" tabIndex={0} aria-label={tr("agreement.agreementText")}>
            <p className="text-[12px] text-mut mb-4">{tr("settings.agreementVViewingDoesNotAlter", USAGE_AGREEMENT_VERSION)}</p>
            {agreementOpen && (
              <Suspense fallback={<div className="flex justify-center py-8"><Loader className="w-6 h-6" /></div>}>
                <UsageAgreementText />
              </Suspense>
            )}
          </div>
        </div>
      </Modal>

      <Modal label={tr("settings.networkDiagnosticReport")} open={diagReport !== null} onClose={() => setDiagReport(null)} width={520}>
        <div className="flex flex-col min-h-0">
          <DialogHeader title={tr("settings.networkDiagnosticReport")} onClose={() => setDiagReport(null)} />
          <div className="p-5">
            <p className="text-[13px] text-mut">{tr("settings.diagnosticsCompleteButAutoCopyFailed")}</p>
            <TextArea readOnly aria-label={tr("settings.networkDiagnosticReport")} value={diagReport ?? ""}
              className="w-full h-64 mt-3 p-3 rounded-(--r-sm) bg-s3 text-[12px] text-on resize-none" />
            <div className="flex gap-2 mt-4">
              <Button variant="secondary" onClick={() => setDiagReport(null)} className={`flex-1 ${isMobile ? "min-h-11" : "min-h-10"}`}>{tr("common.close")}</Button>
              <Button variant="primary" disabled={copyingReport} onClick={async () => {
                if (diagReport === null) return;
                setCopyingReport(true);
                try { await copyText(diagReport); toast(tr("settings.networkDiagnosticReportCopied"), "ok"); setDiagReport(null); }
                catch { toast(tr("settings.copyFailedPleaseSelectTheReport"), "info"); }
                finally { setCopyingReport(false); }
              }} className={`flex-1 ${isMobile ? "min-h-11 px-4" : "min-h-10"}`}>{copyingReport ? tr("settings.copying") : tr("settings.copyReport")}</Button>
            </div>
          </div>
        </div>
      </Modal>

      <AboutView
        open={about}
        onClose={() => setAbout(false)}
        onOpenAgreement={() => setAgreementOpen(true)}
        wide={wide}
      />

      <ConfirmDialog
        open={clearOpen}
        onClose={() => { if (!clearBusy.current) setClearOpen(false); }}
        title={tr("settings.clearCache")}
        body={
          cacheUnlimited
            ? tr("settings.thoroughlyClearsCachedImagesVideo")
            : tr("settings.thoroughlyClearsCachedImagesVideoWithValue", formatCacheLimitLabel(cacheLimitMb))
        }
        confirmLabel={clearing ? tr("settings.clearing") : tr("settings.clearNow")}
        danger
        busy={clearing}
        error={clearError || null}
        onConfirm={async () => {
          if (clearBusy.current) return;
          clearBusy.current = true;
          setClearing(true); setClearError("");
          try {
            const res = await api.clearCache();
            clearFavoriteSnapshots();
            window.dispatchEvent(new Event("hg:home-cache-clear"));
            await readCache();
            setClearOpen(false);
            toast(
              res.freedBytes && res.freedBytes > 0
                ? tr("settings.cacheClearedFreed", formatCacheBytes(res.freedBytes))
                : tr("settings.cacheCleared"),
              "ok",
            );
          } catch (error) {
            setClearError(formatUserError(error, N_("settings.clearFailedPleaseRetry")));
          } finally { clearBusy.current = false; setClearing(false); }
        }}
      />

      <ConfirmDialog
        open={clearLogOpen}
        onClose={() => { if (!clearLogBusy.current) setClearLogOpen(false); }}
        title={tr("settings.clearLogs")}
        body={
          logUnlimited
            ? tr("settings.removesLocallyStoredPlaybackDiagnostic")
            : tr("settings.removesLocallyStoredPlaybackDiagnosticWithValue", formatCacheLimitLabel(logLimitMb))
        }
        confirmLabel={clearingLog ? tr("settings.clearing") : tr("settings.clearNow")}
        danger
        busy={clearingLog}
        error={clearLogError || null}
        onConfirm={async () => {
          if (clearLogBusy.current) return;
          clearLogBusy.current = true;
          setClearingLog(true); setClearLogError("");
          try {
            const res = await clearPlaybackLog();
            setClearLogOpen(false);
            toast(
              res.freedBytes > 0
                ? tr("settings.logsClearedFreed", formatLogSize(res.freedBytes))
                : tr("settings.logsCleared"),
              "ok",
            );
          } catch (error) {
            setClearLogError(formatUserError(error, N_("settings.clearFailedPleaseRetry")));
          } finally { clearLogBusy.current = false; setClearingLog(false); }
        }}
      />

    </div>
  );
}
