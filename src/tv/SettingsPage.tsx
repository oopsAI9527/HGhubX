import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  APP_VERSION,
  isPictureEnhanceSupported,
  type CacheStatsReport,
  type LineItem,
  type LineState,
  type ProxyState,
  type SourceStateSnapshot,
} from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import {
  clearPlaybackLog,
  formatLogSize,
  initPlaybackLog,
  LOG_LIMIT_TIERS,
  refreshPlaybackLogStatus,
  setPlaybackLog,
  setPlaybackLogLimit,
  usePlaybackLog,
} from "../shared/diagnostics/playbackDiagnostics";
import {
  BUILTIN_METAS,
  compareByEnglishName,
  downloadAndApplyLocale,
  filterDownloadablePacks,
  formatLocaleOptionSummary,
  getLocaleMeta,
  N_,
  refreshLocaleRegistry,
  removeLocalePack,
  setLocale,
  tr,
  trDynamic,
  useLocaleCatalog,
  type DownloadTaskState,
  type MessageKey,
} from "../shared/i18n";
import { formatPackSize } from "../shared/i18n/packs";
import { useContentPreferences } from "../shared/model/contentPreferences";
import {
  clearSleepTimer,
  extendSleepTimer,
  formatSleepRemaining,
  setSleepTimerEndOfEpisode,
  setSleepTimerMinutes,
  SLEEP_TIMER_PRESETS,
  sleepTimerActionKind,
  useSleepTimer,
} from "../shared/model/sleepTimer";
import { BOLD_TEXT_PREFERENCES, useBoldText } from "../shared/lib/boldText";
import { autoLineEnabled } from "../shared/network/autoLine";
import { Logo } from "../shared/ui/icons";
import { UsageAgreementText } from "../shared/ui/UsageAgreement";
import { setTvDisplay, useTvDisplay } from "./display";
import { lockTvSession, useTvPin } from "./pinLock";
import { setPlaybackPreferences, TV_PLAYBACK_RATES, usePlaybackPreferences } from "./preferences";
import { focusElement } from "./remote";
import SettingsSourcesPanel from "./SettingsSourcesPanel";
import TvLanInterconnect from "./TvLanInterconnect";
import { TvPinSettingsModal, type TvPinModalMode } from "./TvPinGate";
import { TvDanmakuSettingsModal } from "./TvDanmakuModal";
import { EngineChoice } from "../features/playback/native/EngineChoice";
import TvLibraryDialog from "../features/library/TvLibraryDialog";
import { useTvActions, useTvSource } from "./TvProvider";
import { TvModal } from "./ui";
import {
  cancelTvUpdateDownload,
  checkTvUpdate,
  downloadAndInstallTvUpdate,
  formatApkSize,
  installCachedTvUpdate,
  parseTvReleaseNotes,
  resetCachedTvUpdate,
  useTvUpdater,
} from "./updater";

const GROUPS = [
  "playback",
  "sources",
  "sync",
  "general",
  "network",
  "about",
] as const;
type SettingsGroup = (typeof GROUPS)[number];

const GROUP_LABELS: Record<SettingsGroup, MessageKey> = {
  playback: N_("tv.settingsGroup.playbackDisplay"),
  sources: N_("tv.settingsGroup.sourcesLines"),
  sync: N_("lan.title"),
  general: N_("tv.settingsGroup.generalSecurity"),
  network: N_("tv.settingsGroup.networkStorage"),
  about: N_("tv.settings.group.about"),
};

const REQUESTED_GROUP_MAP: Record<string, SettingsGroup> = {
  playback: "playback",
  display: "playback",
  "播放偏好": "playback",
  "画面边距": "playback",
  sources: "sources",
  lines: "sources",
  "视频源": "sources",
  "线路": "sources",
  sync: "sync",
  lan: "sync",
  tv: "sync",
  "手机同步": "sync",
  "局域网互联": "sync",
  "连接 TV": "sync",
  general: "general",
  bold: "general",
  boldText: "general",
  language: "general",
  pin: "general",
  tags: "general",
  "字体加粗": "general",
  "语言": "general",
  "启动密码": "general",
  "标签屏蔽": "general",
  network: "network",
  cache: "network",
  log: "network",
  "网络": "network",
  "缓存": "network",
  "日志": "network",
  about: "about",
  "关于": "about",
};

function resolveRequestedGroup(raw?: string | null): SettingsGroup | null {
  if (!raw) return null;
  return REQUESTED_GROUP_MAP[raw] ?? null;
}

const SKIP_PRESETS = [0, 30, 60, 90] as const;
const MARGIN_PRESETS = [0, 3, 5, 8] as const;
const CACHE_LIMIT_TIERS = [128, 256, 512, 1024, 0] as const;
const TOAST_AUTO_CLEAR_MS = 5000;

type SettingsToast = { text: string; isError: boolean };

const formatLimit = (mb: number) =>
  mb === 0
    ? tr("settings.unlimited")
    : mb >= 1024 && mb % 1024 === 0
      ? `${mb / 1024} GB`
      : `${mb} MB`;

const formatCacheBytes = (bytes: number) =>
  bytes >= 1024 * 1024 * 1024
    ? `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(/\.0+$/, "")} GB`
    : bytes >= 1024 * 1024
      ? `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`
      : bytes >= 1024
        ? `${Math.round(bytes / 1024)} KB`
        : bytes > 0
          ? "< 1 KB"
          : "0 KB";

function isPackDownloading(task?: DownloadTaskState): boolean {
  return Boolean(task && task.phase !== "error" && task.phase !== "ready");
}

function formatTvPackPhase(task: DownloadTaskState): string {
  if (task.phase === "connecting") return tr("i18n.connecting");
  if (task.phase === "verifying") return tr("i18n.verifying");
  if (task.phase === "saving") return tr("common.saving");
  if (task.percent !== null) return `${task.percent}%`;
  return tr("i18n.downloading");
}

function formatSettingsError(error: unknown, fallback = tr("common.failed")): string {
  const formatted = formatUserError(error, N_("common.failed"));
  const raw = typeof error === "string" ? error.trim() : error instanceof Error ? error.message.trim() : "";
  return raw ? formatted : fallback;
}

function progressFillStyle(percent: number | null | undefined, fallbackPercent: number) {
  const clamped = Math.max(4, Math.min(100, percent ?? fallbackPercent));
  return {
    width: "100%",
    transformOrigin: "left center",
    transform: `scaleX(${clamped / 100})`,
  };
}

export default memo(function SettingsPage({
  active = true,
  requestedGroup,
}: {
  active?: boolean;
  requestedGroup?: { group: string; seq: number } | null;
} = {}) {
  const localeCatalog = useLocaleCatalog();
  const locale = localeCatalog.locale;
  const [localeBusy, setLocaleBusy] = useState(false);

  const tv = useTvSource();
  const tvActions = useTvActions();
  const { activeSource, sourceState } = tv;
  const activeRef = useRef(active);
  activeRef.current = active;
  const allowLines = sourceState === "unsupported" || Boolean(activeSource?.capabilities.lines);

  const [group, setGroup] = useState<SettingsGroup>(
    () => resolveRequestedGroup(requestedGroup?.group) ?? "playback",
  );
  const [toast, setToast] = useState<SettingsToast | null>(null);
  const [busy, setBusy] = useState(false);
  const [agreement, setAgreement] = useState(false);
  const [pinModal, setPinModal] = useState<TvPinModalMode | null>(null);
  const [danmakuModal, setDanmakuModal] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  useEffect(() => {
    if (!active || group !== "playback") setLibraryOpen(false);
  }, [active, group]);
  const [clearBlockedConfirm, setClearBlockedConfirm] = useState(false);

  const [lines, setLines] = useState<LineState | null>(null);
  const [proxy, setProxy] = useState<ProxyState | null>(null);
  const [auto, setAuto] = useState(autoLineEnabled);
  const [sources, setSources] = useState<SourceStateSnapshot | null>(null);
  const [cacheInfo, setCacheInfo] = useState<CacheStatsReport | null>(null);
  const [mirrors, setMirrors] = useState<LineItem[]>([]);
  const [mirrorError, setMirrorError] = useState("");

  const operation = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const preferences = useContentPreferences();
  const display = useTvDisplay();
  const playback = usePlaybackPreferences();
  const boldText = useBoldText();
  const pin = useTvPin();
  const updater = useTvUpdater();
  const playbackLog = usePlaybackLog();
  const sleep = useSleepTimer();

  const showInfo = useCallback((text: string) => {
    setToast(text ? { text, isError: false } : null);
  }, []);

  const showError = useCallback((text: string) => {
    setToast(text ? { text, isError: true } : null);
  }, []);

  const isSettingsVisible = useCallback(
    () => Boolean(activeRef.current && rootRef.current && !rootRef.current.closest("[hidden]")),
    [],
  );

  useEffect(() => {
    void initPlaybackLog();
  }, []);

  useEffect(() => {
    if (!toast || toast.isError) return;
    const timer = window.setTimeout(() => setToast(null), TOAST_AUTO_CLEAR_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const mapped = resolveRequestedGroup(requestedGroup?.group);
    if (!mapped) return;
    setGroup(mapped);
    setToast(null);
    const frame = requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(`[data-tv-focus="settings-${mapped}"]`);
      if (target) focusElement(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [requestedGroup?.group, requestedGroup?.seq]);

  useEffect(() => {
    let current = true;
    let generation = 0;
    const refresh = () => {
      const token = ++generation;
      setAuto(autoLineEnabled());
      void Promise.all([
        allowLines ? api.lineState() : Promise.resolve(null),
        api.proxyState(),
        api.sourceState().catch(() => null),
      ])
        .then(([l, p, s]) => {
          if (current && token === generation) {
            setLines(l);
            setProxy(p);
            if (s) setSources(s);
          }
        })
        .catch((e) => {
          if (current && token === generation) showError(formatSettingsError(e));
        });
    };
    refresh();
    const events = ["hg:line-changed", "hg:proxy-changed", "hg:auto-line-changed", "hg:source-changed"];
    events.forEach((name) => window.addEventListener(name, refresh));
    return () => {
      current = false;
      events.forEach((name) => window.removeEventListener(name, refresh));
    };
  }, [allowLines, showError]);

  const readMirrors = useCallback(async () => {
    if (!allowLines) return;
    setMirrorError("");
    try {
      const result = await api.lineMirrors();
      setMirrors(result.items);
    } catch (e) {
      const msg = formatSettingsError(e, tr("network.failedToFetchMirrorLines"));
      setMirrorError(msg);
      throw new Error(msg);
    }
  }, [allowLines]);

  const refreshSources = useCallback(() => {
    void api.sourceState().then(setSources).catch(() => {});
  }, []);

  const refreshCache = useCallback(
    () =>
      api.cacheStats()
        .then((s) => {
          if (s && typeof s.usedBytes === "number") setCacheInfo(s);
        })
        .catch(() => {}),
    [],
  );

  useEffect(() => {
    if (!allowLines) {
      setMirrors([]);
      setMirrorError("");
    }
  }, [allowLines]);

  useEffect(() => {
    if (!active) return;
    setClearBlockedConfirm(false);
    if (group === "general") void refreshLocaleRegistry();
    if (group === "sources") {
      refreshSources();
      if (allowLines) void readMirrors().catch(() => {});
    }
    if (group === "network") {
      void refreshCache();
      void refreshPlaybackLogStatus();
    }
  }, [group, active, allowLines, readMirrors, refreshCache, refreshSources]);

  const run = useCallback(
    async (action: () => Promise<unknown>, success = tr("common.saved")) => {
      if (operation.current) return;
      const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const triggerFocusId = trigger?.getAttribute("data-tv-focus") ?? "";
      operation.current = true;
      setBusy(true);
      setToast(null);
      try {
        await action();
        if (success) showInfo(success);
      } catch (e) {
        showError(formatSettingsError(e));
      } finally {
        operation.current = false;
        setBusy(false);
        if (triggerFocusId) {
          requestAnimationFrame(() => {
            if (document.querySelector("[data-tv-modal]")) return;
            const activeElement = document.activeElement;
            // Recover lost focus, but do not override navigation made since the action started.
            if (
              activeElement?.isConnected
              && activeElement !== document.body
              && activeElement !== document.documentElement
              && activeElement !== trigger
            ) return;
            const target = document.querySelector<HTMLElement>(`[data-tv-focus=${JSON.stringify(triggerFocusId)}]`);
            if (target && !target.matches(":disabled")) focusElement(target);
          });
        }
      }
    },
    [showError, showInfo],
  );

  const updatePlayback = (patch: Parameters<typeof setPlaybackPreferences>[0]) => {
    try {
      setPlaybackPreferences(patch);
    } catch (e) {
      showError(formatSettingsError(e));
      return;
    }
    // Rust 侧不持久化广告过滤开关：切换时同步媒体层，切换前的清单缓存由后端递增代次。
    if (typeof patch.hlsAdFilter === "boolean") {
      void api.hlsAdFilterSet(patch.hlsAdFilter).catch(() => { /* 浏览器预览无宿主时忽略 */ });
    }
  };

  const applyMargin = (next: { horizontal: number; top: number; bottom: number }) => {
    if (!setTvDisplay(next)) {
      showError(tr("tv.marginsAppliedButFailedToSave"));
    }
  };

  const strictSecurity = tv.strictSecurity;
  const toggleStrictSecurity = () => {
    const next = !strictSecurity;
    void run(async () => {
      const confirmed = await tvActions.setStrictSecurity(next);
      showInfo(confirmed ? tr("settings.strictSecurityModeEnabled") : tr("settings.switchedToCompatibilityMode"));
    }, "");
  };

  const cacheLimitMb = cacheInfo
    ? (cacheInfo.unlimited || cacheInfo.limitMb === 0
      ? 0
      : (cacheInfo.limitMb ?? Math.round(cacheInfo.limitBytes / (1024 * 1024))))
    : 128;
  const logLimitMb = playbackLog.unlimited || playbackLog.limitMb === 0 ? 0 : playbackLog.limitMb;
  const logUnlimited = logLimitMb === 0;

  const hasUpdate = Boolean(updater.info?.has_update);
  const apkSize = formatApkSize(updater.info?.asset?.size);
  const notes = parseTvReleaseNotes(updater.info?.notes);
  const prog = updater.progress;
  const sizeDetail = prog?.downloaded
    ? ` · ${formatApkSize(prog.downloaded)}${prog.total ? ` / ${formatApkSize(prog.total)}` : ""}`
    : "";
  const progressText = prog
    ? prog.phase === "connecting"
      ? tr("tv.connectingToDownloadSource")
      : prog.phase === "verifying"
        ? tr("tv.verifyingUpdatePackage")
        : prog.percent != null
          ? `${tr("tv.downloadingUpdatePercent", prog.percent)}${sizeDetail}`
          : `${tr("tv.downloadingUpdate")}${sizeDetail}`
    : "";
  const showUpdateCard =
    updater.status === "up-to-date" ||
    updater.status === "available" ||
    updater.status === "downloaded" ||
    updater.status === "downloading" ||
    Boolean(updater.installerMessage) ||
    Boolean(updater.error);
  const hasCompatibleAsset = Boolean(updater.info?.asset?.url);
  const primaryUpdateLabel =
    updater.status === "checking"
      ? tr("tv.checkingForUpdates")
      : updater.status === "downloading"
        ? tr("tv.cancelDownload")
        : updater.status === "downloaded"
          ? (updater.info?.latest ? tr("tv.installDownloadedV", updater.info.latest) : tr("tv.installDownloadedUpdate"))
          : updater.status === "available" && hasCompatibleAsset
            ? tr("tv.updateToV", updater.info?.latest ?? "")
            : tr("common.checkForUpdates");
  const showRecheckButton =
    updater.status === "downloaded" ||
    (updater.status === "available" && hasCompatibleAsset);

  const onPrimaryUpdate = () => {
    if (updater.status === "downloading") { cancelTvUpdateDownload(); return; }
    if (updater.status === "downloaded") { installCachedTvUpdate(); return; }
    if (updater.status === "available" && hasCompatibleAsset) { void downloadAndInstallTvUpdate(); return; }
    void checkTvUpdate(true);
  };

  const activeToast: SettingsToast | null = busy
    ? { text: tr("tv.applying"), isError: false }
    : toast ?? (preferences.storageError ? { text: preferences.storageError, isError: true } : null);

  return (
    <>
      <header className="tv-page-heading"><h1>{tr("nav.settings")}</h1></header>
      <div ref={rootRef} className="tv-settings">
        <div className="tv-settings-groups" data-tv-region="settings-groups" data-tv-columns="1">
          {GROUPS.map((id) => (
            <button
              key={id}
              data-tv-focus={`settings-${id}`}
              aria-pressed={group === id}
              onClick={() => { setGroup(id); setToast(null); }}
            >
              {tr(GROUP_LABELS[id])}
              {id === "about" && hasUpdate && <span className="tv-badge">{tr("tv.new2")}</span>}
            </button>
          ))}
        </div>

        <section className="tv-settings-options">
          <h2>{tr(GROUP_LABELS[group])}</h2>

          {group === "playback" && (
            <>
              <div className="tv-pref-card tv-pref-toggle-row">
                <h3 id="tv-default-rate-label">{tr("tv.defaultSpeed")}</h3>
                <div
                  className="tv-options"
                  role="radiogroup"
                  aria-labelledby="tv-default-rate-label"
                  data-tv-region="default-rate"
                >
                  {TV_PLAYBACK_RATES.map((rate) => (
                    <button
                      key={rate}
                      role="radio"
                      aria-checked={playback.rate === rate}
                      data-tv-focus={`rate-${rate}`}
                      onClick={() => updatePlayback({ rate })}
                    >
                      {rate}×
                    </button>
                  ))}
                </div>
              </div>

              <EngineChoice tv />
              <div className="tv-pref-card tv-pref-toggle-row">
                <h3 id="tv-default-quality-label">{tr("tv.defaultQuality")}</h3>
                <div
                  className="tv-options"
                  role="radiogroup"
                  aria-labelledby="tv-default-quality-label"
                  data-tv-region="default-quality"
                >
                  {(["main", "hevc"] as const).map((quality) => (
                    <button
                      key={quality}
                      role="radio"
                      aria-checked={playback.quality === quality}
                      data-tv-focus={`quality-${quality}`}
                      onClick={() => updatePlayback({ quality })}
                    >
                      {quality === "main" ? tr("tv.qualityStandard") : tr("tv.qualityHevc")}
                    </button>
                  ))}
                </div>
              </div>

              <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="autoplay-toggle">
                <div className="tv-pref-toggle-copy">
                  <h3 id="tv-autoplay-next-label">{tr("tv.autoPlayNextEpisode")}</h3>
                  <p className="tv-pref-effect">{tr("tv.automaticallyPlayTheNextEpisodeWhen")}</p>
                </div>
                <button
                  role="switch"
                  aria-labelledby="tv-autoplay-next-label"
                  aria-checked={playback.autoplayNext}
                  data-tv-focus="autoplay-next"
                  onClick={() => updatePlayback({ autoplayNext: !playback.autoplayNext })}
                >
                  {playback.autoplayNext ? tr("common.enabled") : tr("common.disabled")}
                </button>
              </div>

              <div className="tv-pref-card">
                <div className="tv-pref-head">
                  <h3 id="tv-skip-intro-label">{tr("settings.skipIntro")}</h3>
                  <span className="tv-pref-hint">{tr("tv.autoSkipAtStartIgnoredOn")}</span>
                  <span className="tv-pref-value">
                    {playback.skipIntroSecs > 0 ? tr("settings.s", playback.skipIntroSecs) : tr("common.disabled")}
                  </span>
                </div>
                <div
                  className="tv-options"
                  role="radiogroup"
                  aria-labelledby="tv-skip-intro-label"
                  data-tv-region="skip-intro-preset"
                >
                  {SKIP_PRESETS.map((secs) => (
                    <button
                      key={secs}
                      role="radio"
                      aria-checked={playback.skipIntroSecs === secs}
                      data-tv-focus={`skip-intro-${secs}`}
                      onClick={() => updatePlayback({ skipIntroSecs: secs })}
                    >
                      {secs === 0 ? tr("common.off") : tr("settings.s", secs)}
                    </button>
                  ))}
                </div>
                <div className="tv-options tv-settings-row-gap" data-tv-region="skip-intro-step">
                  <button
                    data-tv-focus="skip-intro-minus"
                    disabled={playback.skipIntroSecs <= 0}
                    aria-label={tr("settings.decreaseIntroSkipBy5Seconds")}
                    onClick={() => updatePlayback({ skipIntroSecs: Math.max(0, playback.skipIntroSecs - 5) })}
                  >
                    {tr("tv.n5s")}
                  </button>
                  <button
                    data-tv-focus="skip-intro-plus"
                    disabled={playback.skipIntroSecs >= 600}
                    aria-label={tr("settings.increaseIntroSkipBy5Seconds")}
                    onClick={() => updatePlayback({ skipIntroSecs: Math.min(600, playback.skipIntroSecs + 5) })}
                  >
                    {tr("tv.plus5s")}
                  </button>
                </div>
              </div>

              <div className="tv-pref-card">
                <div className="tv-pref-head">
                  <h3 id="tv-skip-outro-label">{tr("settings.skipOutro")}</h3>
                  <span className="tv-pref-hint">
                    {playback.autoplayNext
                      ? tr("tv.autoAdvanceNearEndPlaysThrough")
                      : tr("tv.enableAutoPlayNextEpisodeAbove")}
                  </span>
                  <span className="tv-pref-value">
                    {playback.skipOutroSecs > 0
                      ? (playback.autoplayNext
                        ? tr("tv.nextAtSLeft", playback.skipOutroSecs)
                        : tr("tv.sRequiresAutoNext", playback.skipOutroSecs))
                      : tr("common.disabled")}
                  </span>
                </div>
                <div
                  className="tv-options"
                  role="radiogroup"
                  aria-labelledby="tv-skip-outro-label"
                  data-tv-region="skip-outro-preset"
                >
                  {SKIP_PRESETS.map((secs) => (
                    <button
                      key={secs}
                      role="radio"
                      aria-checked={playback.skipOutroSecs === secs}
                      data-tv-focus={`skip-outro-${secs}`}
                      onClick={() => updatePlayback({ skipOutroSecs: secs })}
                    >
                      {secs === 0 ? tr("common.off") : tr("settings.s", secs)}
                    </button>
                  ))}
                </div>
                <div className="tv-options tv-settings-row-gap" data-tv-region="skip-outro-step">
                  <button
                    data-tv-focus="skip-outro-minus"
                    disabled={playback.skipOutroSecs <= 0}
                    aria-label={tr("settings.decreaseOutroSkipBy5Seconds")}
                    onClick={() => updatePlayback({ skipOutroSecs: Math.max(0, playback.skipOutroSecs - 5) })}
                  >
                    {tr("tv.n5s")}
                  </button>
                  <button
                    data-tv-focus="skip-outro-plus"
                    disabled={playback.skipOutroSecs >= 600}
                    aria-label={tr("settings.increaseOutroSkipBy5Seconds")}
                    onClick={() => updatePlayback({ skipOutroSecs: Math.min(600, playback.skipOutroSecs + 5) })}
                  >
                    {tr("tv.plus5s")}
                  </button>
                </div>
              </div>

              <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="hls-ad-filter-toggle">
                <div className="tv-pref-toggle-copy">
                  <h3 id="tv-hls-ad-filter-label">{tr("settings.filterHlsAds")}</h3>
                  <p className="tv-pref-effect">{tr("settings.filterHlsAdsDesc")}</p>
                </div>
                <button
                  role="switch"
                  aria-labelledby="tv-hls-ad-filter-label"
                  aria-checked={playback.hlsAdFilter}
                  data-tv-focus="hls-ad-filter"
                  onClick={() => updatePlayback({ hlsAdFilter: !playback.hlsAdFilter })}
                >
                  {playback.hlsAdFilter ? tr("common.enabled") : tr("common.disabled")}
                </button>
              </div>

              {isPictureEnhanceSupported() && (
                <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="picture-enhancement-toggle">
                  <div className="tv-pref-toggle-copy">
                    <h3 id="tv-picture-enhancement-label">{tr("common.pictureEnhancement")}</h3>
                    <p className="tv-pref-effect">{tr("tv.pictureEnhanceDesc")}</p>
                  </div>
                  <button
                    role="switch"
                    aria-labelledby="tv-picture-enhancement-label"
                    aria-checked={playback.pictureEnhancement}
                    data-tv-focus="picture-enhancement"
                    onClick={() => updatePlayback({ pictureEnhancement: !playback.pictureEnhancement })}
                  >
                    {playback.pictureEnhancement ? tr("common.enabled") : tr("common.disabled")}
                  </button>
                </div>
              )}

              <div className="tv-pref-card">
                <h3 id="tv-sleep-timer-label">
                  {tr("sleepTimer.title")}
                  {sleep.mode !== "off"
                    ? ` · ${sleep.mode === "countdown" ? formatSleepRemaining(sleep.remainingMs) : tr("sleepTimer.afterEpisode")}`
                    : ""}
                </h3>
                <p className="tv-pref-effect">
                  {sleepTimerActionKind() === "exit"
                    ? tr("sleepTimer.descExit")
                    : sleepTimerActionKind() === "background"
                      ? tr("sleepTimer.descBackground")
                      : tr("sleepTimer.descPause")}
                </p>
                <div
                  className="tv-options"
                  role="group"
                  aria-labelledby="tv-sleep-timer-label"
                  data-tv-region="sleep-timer"
                >
                  <button
                    data-tv-focus="sleep-off"
                    aria-pressed={sleep.mode === "off"}
                    onClick={() => { clearSleepTimer(); showInfo(tr("sleepTimer.cancelled")); }}
                  >
                    {tr("common.off")}
                  </button>
                  <button
                    data-tv-focus="sleep-episode"
                    aria-pressed={sleep.mode === "episode"}
                    onClick={() => { setSleepTimerEndOfEpisode(); showInfo(tr("sleepTimer.setEpisode")); }}
                  >
                    {tr("sleepTimer.afterEpisode")}
                  </button>
                  {SLEEP_TIMER_PRESETS.map((mins) => (
                    <button
                      key={mins}
                      data-tv-focus={`sleep-${mins}`}
                      aria-pressed={sleep.mode === "countdown" && sleep.durationMinutes === mins}
                      onClick={() => { setSleepTimerMinutes(mins); showInfo(tr("sleepTimer.setMinutes", mins)); }}
                    >
                      {tr("sleepTimer.minutes", mins)}
                    </button>
                  ))}
                  {sleep.mode === "countdown" && (
                    <button
                      data-tv-focus="sleep-extend"
                      onClick={() => {
                        const next = extendSleepTimer(15);
                        showInfo(tr("sleepTimer.extended", formatSleepRemaining(next.remainingMs)));
                      }}
                    >
                      {tr("sleepTimer.extend15")}
                    </button>
                  )}
                </div>
              </div>

              <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="oled-guard-toggle">
                <div className="tv-pref-toggle-copy">
                  <h3 id="tv-oled-guard-label">{tr("settings.oledBurnInProtection")}</h3>
                  <p className="tv-pref-effect">{tr("tv.oledGuardDesc")}</p>
                </div>
                <button
                  role="switch"
                  aria-labelledby="tv-oled-guard-label"
                  aria-checked={playback.oledGuard}
                  data-tv-focus="oled-guard"
                  onClick={() => updatePlayback({ oledGuard: !playback.oledGuard })}
                >
                  {playback.oledGuard ? tr("common.enabled") : tr("common.disabled")}
                </button>
              </div>

              <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="library-settings">
                <div className="tv-pref-toggle-copy">
                  <h3>{tr("library.title")}</h3>
                  <p className="tv-pref-effect">{tr("library.services")}</p>
                </div>
                <button type="button" data-tv-focus="library-open" onClick={() => setLibraryOpen(true)}>
                  {tr("library.browse")}
                </button>
              </div>

              <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="danmaku-settings">
                <div className="tv-pref-toggle-copy">
                  <h3>{tr("danmaku.title")}</h3>
                  <p className="tv-pref-effect">{tr("danmaku.noServersShort")}</p>
                </div>
                <button
                  type="button"
                  data-tv-focus="danmaku-manage"
                  onClick={() => setDanmakuModal(true)}
                >
                  {tr("danmaku.manage")}
                </button>
              </div>

              <div className="tv-pref-card">
                <h3 id="tv-display-margin-label">{tr("tv.settings.group.margins")}</h3>
                <p className="tv-pref-effect">{tr("tv.backgroundAndVideoAlwaysFillThe")}</p>
                <div
                  className="tv-options"
                  role="radiogroup"
                  aria-labelledby="tv-display-margin-label"
                  data-tv-region="display-margin"
                >
                  {MARGIN_PRESETS.map((pct) => (
                    <button
                      key={pct}
                      role="radio"
                      aria-checked={display.horizontal === pct && display.top === pct && display.bottom === pct}
                      data-tv-focus={`margin-preset-${pct}`}
                      onClick={() => applyMargin({ horizontal: pct, top: pct, bottom: pct })}
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
                {([
                  ["horizontal", N_("tv.horizontal")],
                  ["top", N_("tv.top")],
                  ["bottom", N_("tv.bottom")],
                ] as const).map(([key, label]) => {
                  const labelText = tr(label);
                  return (
                    <div className="tv-setting-row" data-tv-region={`margin-${key}`} key={key}>
                      <span>{labelText} {display[key]}%</span>
                      <button
                        data-tv-focus={`margin-${key}-minus`}
                        disabled={display[key] <= 0}
                        aria-label={tr("tv.decreaseMargin", labelText)}
                        onClick={() => applyMargin({ ...display, [key]: display[key] - 1 })}
                      >
                        −
                      </button>
                      <button
                        data-tv-focus={`margin-${key}-plus`}
                        disabled={display[key] >= 12}
                        aria-label={tr("tv.increaseMargin", labelText)}
                        onClick={() => applyMargin({ ...display, [key]: display[key] + 1 })}
                      >
                        +
                      </button>
                    </div>
                  );
                })}
                <div className="tv-options" data-tv-region="margin-actions">
                  <button
                    data-tv-focus="margin-reset"
                    onClick={() => applyMargin({ horizontal: 3, top: 3, bottom: 3 })}
                  >
                    {tr("tv.resetTo3PercentMargin")}
                  </button>
                </div>
              </div>
            </>
          )}

          <SettingsSourcesPanel
            active={group === "sources"}
            isSettingsVisible={isSettingsVisible}
            allowLines={allowLines}
            busy={busy}
            sources={sources}
            setSources={setSources}
            lines={lines}
            setLines={setLines}
            auto={auto}
            setAuto={setAuto}
            mirrors={mirrors}
            mirrorError={mirrorError}
            readMirrors={readMirrors}
            run={run}
            showInfo={showInfo}
            showError={showError}
            onGoSync={() => { setToast(null); setGroup("sync"); }}
            formatError={formatSettingsError}
          />

          {group === "sync" && active && (
            <TvLanInterconnect
              onImported={refreshSources}
              onMessage={showInfo}
              onError={showError}
            />
          )}

          {group === "general" && (() => {
            const communityInstalled = localeCatalog.installed
              .filter((item) => !item.builtin)
              .sort(compareByEnglishName);
            const registryByLocale = new Map(
              (localeCatalog.registry?.packs ?? []).map((pack) => [pack.locale, pack]),
            );
            const downloadable = filterDownloadablePacks(localeCatalog.registry, localeCatalog.installed);
            const missingMeta = localeCatalog.missingSavedLocale
              ? getLocaleMeta(localeCatalog.missingSavedLocale)
              : null;

            return (
              <>
                {missingMeta && localeCatalog.missingSavedLocale && (
                  <div className="tv-source-card tv-settings-stack-gap">
                    <div className="tv-source-head">
                      <span className="tv-source-name">
                        {localeCatalog.autoRecovering
                          ? tr("i18n.restoringLanguage", formatLocaleOptionSummary(missingMeta))
                          : tr("i18n.previouslyUsedLanguageIsNotInstalled", formatLocaleOptionSummary(missingMeta))}
                      </span>
                    </div>
                    {!localeCatalog.autoRecovering && (
                      <div className="tv-source-actions-row" data-tv-region="locale-recovery">
                        <button
                          data-tv-focus="locale-recover"
                          disabled={localeBusy}
                          onClick={() => {
                            setToast(null);
                            void downloadAndApplyLocale(localeCatalog.missingSavedLocale!).then((ok) => {
                              if (!ok) showError(tr("i18n.downloadFailed"));
                            });
                          }}
                        >
                          {tr("i18n.restoreLanguage")}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="tv-pref-card tv-settings-stack-gap">
                  <h3 id="tv-bold-text-label">{tr("settings.boldText")}</h3>
                  {boldText.preference === "system" && boldText.systemBold !== null && (
                    <p className="tv-pref-effect">
                      {tr("settings.systemCurrently", boldText.resolved ? tr("settings.boldTextOn") : tr("settings.boldTextOff"))}
                    </p>
                  )}
                  <div
                    className="tv-options"
                    role="radiogroup"
                    aria-labelledby="tv-bold-text-label"
                    data-tv-region="bold-text-options"
                  >
                    {BOLD_TEXT_PREFERENCES.map((value) => {
                      const activeOpt = boldText.preference === value;
                      const label =
                        value === "system"
                          ? tr("settings.auto")
                          : value === "on"
                            ? tr("settings.boldTextOn")
                            : tr("settings.boldTextOff");
                      return (
                        <button
                          key={value}
                          role="radio"
                          aria-checked={activeOpt}
                          data-tv-focus={`bold-text-${value}`}
                          onClick={() => boldText.setPreference(value)}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <h3 id="tv-locale-builtin-label">{tr("i18n.builtInLanguages")}</h3>
                <div
                  className="tv-options"
                  role="radiogroup"
                  aria-labelledby="tv-locale-builtin-label"
                  data-tv-region="locale-builtin"
                >
                  {BUILTIN_METAS.map((item) => {
                    const active = locale === item.code;
                    return (
                      <button
                        key={item.code}
                        role="radio"
                        aria-checked={active}
                        data-tv-focus={`locale-${item.code}`}
                        disabled={localeBusy}
                        onClick={() => {
                          if (localeBusy || (active && !localeCatalog.missingSavedLocale)) return;
                          setLocaleBusy(true);
                          setToast(null);
                          void setLocale(item.code)
                            .catch((e) => showError(formatSettingsError(e, tr("i18n.loadFailed"))))
                            .finally(() => setLocaleBusy(false));
                        }}
                      >
                        {formatLocaleOptionSummary(item)}
                      </button>
                    );
                  })}
                </div>

                {communityInstalled.length > 0 && (
                  <>
                    <h3>{tr("i18n.downloadedCommunityPacks")}</h3>
                    <div className="tv-source-list">
                      {communityInstalled.map((item) => {
                        const active = locale === item.code;
                        const regPack = registryByLocale.get(item.code);
                        const task = localeCatalog.downloads[item.code];
                        const downloading = isPackDownloading(task);
                        const hasPackUpdate = Boolean(
                          regPack && item.packVersion && regPack.packVersion !== item.packVersion,
                        );
                        const englishName = item.englishName || item.label || item.code;
                        return (
                          <div key={item.code} className={`tv-source-card${active ? " is-active" : ""}`}>
                            <div className="tv-source-head">
                              <span className="tv-source-name">{englishName}</span>
                              {item.label && item.label.toLowerCase() !== englishName.toLowerCase() && (
                                <span className="tv-source-ver">{item.label}</span>
                              )}
                              <span className="tv-source-ver">{item.code}</span>
                              {typeof item.coverage === "number" && item.coverage < 100 && (
                                <span className="tv-source-ver">{tr("i18n.percentTranslated", item.coverage)}</span>
                              )}
                              {active && <span className="tv-badge">{tr("common.active")}</span>}
                            </div>
                            <div className="tv-source-actions-row" data-tv-region={`locale-row-${item.code}`}>
                              <button
                                aria-pressed={active}
                                data-tv-focus={`locale-${item.code}`}
                                disabled={localeBusy || downloading}
                                onClick={() => {
                                  if (localeBusy || (active && !localeCatalog.missingSavedLocale)) return;
                                  setLocaleBusy(true);
                                  setToast(null);
                                  void setLocale(item.code)
                                    .catch((e) => showError(formatSettingsError(e, tr("i18n.loadFailed"))))
                                    .finally(() => setLocaleBusy(false));
                                }}
                              >
                                {active ? tr("common.active") : tr("tv.use")}
                              </button>
                              {hasPackUpdate && (
                                <button
                                  data-tv-focus={`locale-upd-${item.code}`}
                                  disabled={localeBusy || downloading}
                                  onClick={() => {
                                    setToast(null);
                                    void downloadAndApplyLocale(item.code).then((ok) => {
                                      if (!ok) showError(tr("i18n.downloadFailed"));
                                    });
                                  }}
                                >
                                  {downloading && task ? formatTvPackPhase(task) : tr("i18n.update")}
                                </button>
                              )}
                              <button
                                className="tv-danger-btn"
                                data-tv-focus={`locale-rm-${item.code}`}
                                disabled={localeBusy || downloading}
                                onClick={() => {
                                  if (localeBusy) return;
                                  setLocaleBusy(true);
                                  setToast(null);
                                  void removeLocalePack(item.code)
                                    .then(() => showInfo(tr("common.removed")))
                                    .catch((e) => showError(formatSettingsError(e, tr("i18n.failedToRemove"))))
                                    .finally(() => setLocaleBusy(false));
                                }}
                              >
                                {tr("common.remove")}
                              </button>
                            </div>
                            {downloading && task && (
                              <div
                                className="tv-update-bar"
                                role="progressbar"
                                aria-label={tr("tv.progressBarLabel")}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={task.percent ?? 0}
                              >
                                <div className="tv-update-bar-fill" style={progressFillStyle(task.percent, 20)} />
                              </div>
                            )}
                            {task?.phase === "error" && (
                              <p role="alert" className="tv-lan-error">{task.error ? trDynamic(task.error) : tr("i18n.downloadFailed")}</p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                <h3>{tr("i18n.moreOfficialPacks")}</h3>
                <div className="tv-options" data-tv-region="locale-actions">
                  <button
                    data-tv-focus="locale-refresh"
                    disabled={localeCatalog.registryStatus === "loading"}
                    onClick={() => { setToast(null); void refreshLocaleRegistry(true); }}
                  >
                    {localeCatalog.registryStatus === "loading"
                      ? tr("i18n.loadingLanguages")
                      : tr("i18n.refreshLanguageList")}
                  </button>
                </div>
                {localeCatalog.registryStatus === "loading" && !localeCatalog.registry && (
                  <p>{tr("i18n.loadingLanguages")}</p>
                )}
                {localeCatalog.registryStatus === "error" && (
                  <>
                    <p role="alert" className="tv-lan-error">
                      {localeCatalog.registryError ? trDynamic(localeCatalog.registryError) : tr("i18n.failedToLoadLanguages")}
                    </p>
                    <div className="tv-options" data-tv-region="locale-retry">
                      <button
                        data-tv-focus="locale-retry"
                        onClick={() => { setToast(null); void refreshLocaleRegistry(true); }}
                      >
                        {tr("common.retry")}
                      </button>
                    </div>
                  </>
                )}
                {downloadable.length > 0 && (
                  <div className="tv-source-list">
                    {downloadable.map((pack) => {
                      const task = localeCatalog.downloads[pack.locale];
                      const downloading = isPackDownloading(task);
                      const sizeLabel = formatPackSize(pack.sizeBytes);
                      const englishName = pack.name || pack.nativeName || pack.locale;
                      return (
                        <div key={pack.locale} className="tv-source-card">
                          <div className="tv-source-head">
                            <span className="tv-source-name">{englishName}</span>
                            {pack.nativeName && pack.nativeName.toLowerCase() !== englishName.toLowerCase() && (
                              <span className="tv-source-ver">{pack.nativeName}</span>
                            )}
                            <span className="tv-source-ver">{pack.locale}</span>
                            {sizeLabel && <span className="tv-source-ver">{sizeLabel}</span>}
                            {pack.coverage < 100 && (
                              <span className="tv-source-ver">{tr("i18n.percentTranslated", pack.coverage)}</span>
                            )}
                            {localeCatalog.recommendedLocale === pack.locale && (
                              <span className="tv-badge">{tr("common.recommended")}</span>
                            )}
                          </div>
                          <div className="tv-source-actions-row" data-tv-region={`locale-row-${pack.locale}`}>
                            <button
                              data-tv-focus={`locale-${pack.locale}`}
                              disabled={downloading}
                              onClick={() => {
                                setToast(null);
                                void downloadAndApplyLocale(pack.locale).then((ok) => {
                                  if (!ok) showError(tr("i18n.downloadFailed"));
                                });
                              }}
                            >
                              {downloading && task
                                ? formatTvPackPhase(task)
                                : task?.phase === "error"
                                  ? tr("common.retry")
                                  : tr("i18n.download")}
                            </button>
                          </div>
                          {downloading && task && (
                            <div
                              className="tv-update-bar"
                              role="progressbar"
                              aria-label={tr("tv.progressBarLabel")}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={task.percent ?? 0}
                            >
                              <div className="tv-update-bar-fill" style={progressFillStyle(task.percent, 20)} />
                            </div>
                          )}
                          {task?.phase === "error" && (
                            <p role="alert" className="tv-lan-error">{task.error ? trDynamic(task.error) : tr("i18n.downloadFailed")}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {localeCatalog.registry && localeCatalog.registryStatus !== "error" && downloadable.length === 0 && (
                  <p>{tr("i18n.noMorePacks")}</p>
                )}

                <div className="tv-pref-card tv-settings-stack-gap">
                  <div className="tv-pref-toggle-row" data-tv-region="pin-toggle-row">
                    <div className="tv-pref-toggle-copy">
                      <h3 id="tv-pin-label">{tr("tv.settings.group.pin")}</h3>
                      <p className="tv-pref-effect">{tr("tv.whenEnabledA4DigitPin")}</p>
                      <p className="tv-pref-effect">{tr("tv.pinRecoveryHint")}</p>
                    </div>
                    <button
                      role="switch"
                      aria-labelledby="tv-pin-label"
                      aria-checked={pin.enabled}
                      data-tv-focus="pin-toggle"
                      onClick={() => { setToast(null); setPinModal(pin.enabled ? "disable" : "setup"); }}
                    >
                      {pin.enabled ? tr("common.enabled") : tr("common.disabled")}
                    </button>
                  </div>
                  {pin.enabled && (
                    <div className="tv-options tv-settings-row-gap" data-tv-region="pin-options">
                      <button
                        data-tv-focus="pin-change"
                        onClick={() => { setToast(null); setPinModal("change"); }}
                      >
                        {tr("tv.change4DigitPin")}
                      </button>
                      <button data-tv-focus="pin-lock-now" onClick={() => lockTvSession()}>
                        {tr("tv.lockAppNow")}
                      </button>
                    </div>
                  )}
                </div>

                <h3 id="tv-blocked-tags-label">{tr("tv.blockedTags")}</h3>
                <div data-tv-region="tag-switches" data-tv-columns="1">
                  <button
                    role="switch"
                    aria-checked={!preferences.preferences.paused}
                    data-tv-focus="block-paused"
                    onClick={() => preferences.setPaused(!preferences.preferences.paused)}
                  >
                    {preferences.preferences.paused ? tr("tv.contentBlockingOff") : tr("tv.contentBlockingOn")}
                  </button>
                  <button
                    role="switch"
                    aria-checked={preferences.preferences.hideUntagged}
                    disabled={preferences.preferences.paused}
                    data-tv-focus="hide-untagged"
                    onClick={() => preferences.setHideUntagged(!preferences.preferences.hideUntagged)}
                  >
                    {preferences.preferences.hideUntagged
                      ? tr("tv.hideUntaggedContentOn")
                      : tr("tv.hideUntaggedContentOff")}
                  </button>
                </div>
                <p className="tv-pref-effect">{tr("tv.blockTagsFromMoreOnA")}</p>
                {preferences.preferences.blockedTags.length > 0 && (
                  <>
                    <div className="tv-options tv-settings-stack-gap" data-tv-region="blocked-tags-actions">
                      <button
                        className="tv-danger-btn"
                        data-tv-focus="blocked-tags-clear"
                        onClick={() => setClearBlockedConfirm(true)}
                      >
                        {tr("content.clearBlockedTags")}
                      </button>
                    </div>
                    <div className="tv-tags" data-tv-region="blocked-tags" data-tv-columns="3">
                      {preferences.preferences.blockedTags.map((tag) => (
                        <button
                          key={tag}
                          data-tv-focus={`blocked-${tag}`}
                          onClick={() => preferences.unblockTag(tag)}
                        >
                          {tr("tv.unblock", tag)}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </>
            );
          })()}

          {group === "network" && (
            <>
              <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="strict-security-toggle">
                <div className="tv-pref-toggle-copy">
                  <h3 id="tv-strict-security-label">{tr("tv.strictSecurityTitle")}</h3>
                  <p className="tv-pref-effect">{tr("tv.strictSecurityDesc")}</p>
                </div>
                <button
                  role="switch"
                  aria-labelledby="tv-strict-security-label"
                  aria-checked={strictSecurity}
                  data-tv-focus="strict-security"
                  disabled={busy}
                  onClick={toggleStrictSecurity}
                >
                  {strictSecurity ? tr("common.enabled") : tr("common.disabled")}
                </button>
              </div>

              <h3 id="tv-proxy-label">{tr("network.proxyMode")}</h3>
              <p className="tv-pref-effect">{tr("tv.networkProxyAccurateDesc")}</p>
              <div
                className="tv-options"
                role="radiogroup"
                aria-labelledby="tv-proxy-label"
                data-tv-region="proxy-options"
              >
                {(["system", "off"] as const).map((mode) => (
                  <button
                    key={mode}
                    disabled={busy}
                    role="radio"
                    aria-checked={proxy?.mode === mode}
                    data-tv-focus={`proxy-${mode}`}
                    onClick={() => void run(async () => {
                      setProxy(await api.proxySet(mode, ""));
                      window.dispatchEvent(new Event("hg:proxy-changed"));
                    })}
                  >
                    {mode === "system" ? tr("tv.followSystemProxy") : tr("common.direct")}
                  </button>
                ))}
              </div>

              <h3 id="tv-cache-limit-label">{tr("settings.cacheLimit")}</h3>
              <p>
                {cacheInfo && cacheInfo.usedBytes > 0
                  ? (cacheLimitMb === 0
                    ? tr("tv.cachedLimitUnlimitedNoAutomatic", formatCacheBytes(cacheInfo.usedBytes))
                    : tr("tv.cachedLimitOlderCacheEvicted", formatCacheBytes(cacheInfo.usedBytes), formatLimit(cacheLimitMb)))
                  : (cacheLimitMb === 0
                    ? tr("tv.noCacheUsedLimitUnlimitedNo")
                    : tr("tv.noCacheUsedLimitOlderCache", formatLimit(cacheLimitMb)))}
              </p>
              <div
                className="tv-options"
                role="radiogroup"
                aria-labelledby="tv-cache-limit-label"
                data-tv-region="cache-limit"
              >
                {CACHE_LIMIT_TIERS.map((mb) => (
                  <button
                    key={mb}
                    role="radio"
                    aria-checked={cacheLimitMb === mb}
                    data-tv-focus={`cache-limit-${mb}`}
                    disabled={busy}
                    onClick={() => void run(
                      async () => { setCacheInfo(await api.setCacheLimit(mb)); },
                      mb === 0
                        ? tr("settings.cacheLimitSetToUnlimited")
                        : tr("settings.cacheLimitSetTo", formatLimit(mb)),
                    )}
                  >
                    {formatLimit(mb)}
                  </button>
                ))}
              </div>
              <div className="tv-options" data-tv-region="cache-actions">
                <button
                  data-tv-focus="clear-cache"
                  disabled={busy}
                  onClick={() => void run(async () => {
                    const res = await api.clearCache();
                    resetCachedTvUpdate();
                    await refreshCache();
                    showInfo(
                      res.freedBytes && res.freedBytes > 0
                        ? tr("tv.cacheClearedFreedLibraryAndPreferences", formatCacheBytes(res.freedBytes))
                        : tr("tv.cacheClearedLibraryAndPreferencesKept"),
                    );
                  }, "")}
                >
                  {tr("settings.clearCache")}
                </button>
              </div>

              <div className="tv-pref-card tv-pref-toggle-row tv-settings-stack-gap" data-tv-region="log-toggle">
                <div className="tv-pref-toggle-copy">
                  <h3 id="tv-log-enabled-label">{tr("settings.playbackDiagnosticLog")}</h3>
                  <p className="tv-pref-effect">{tr("settings.versionPlatformActiveLineAndPlayback")}</p>
                </div>
                <button
                  role="switch"
                  aria-labelledby="tv-log-enabled-label"
                  aria-checked={playbackLog.enabled}
                  data-tv-focus="log-enabled"
                  disabled={busy || !playbackLog.ready || playbackLog.pending}
                  onClick={() => void run(
                    async () => { await setPlaybackLog(!playbackLog.enabled); },
                    !playbackLog.enabled
                      ? tr("settings.playbackDiagnosticsEnabledPlease")
                      : tr("settings.playbackDiagnosticsDisabledExisting"),
                  )}
                >
                  {playbackLog.enabled ? tr("common.enabled") : tr("common.disabled")}
                </button>
              </div>
              <p>
                {playbackLog.usedBytes > 0
                  ? (logUnlimited
                    ? tr("settings.usingUnlimited", formatLogSize(playbackLog.usedBytes))
                    : tr("settings.usingOf", formatLogSize(playbackLog.usedBytes), formatLimit(logLimitMb)))
                  : (logUnlimited
                    ? tr("settings.noLogUsageUnlimited")
                    : tr("settings.noLogUsageLimit", formatLimit(logLimitMb)))}
                {" · "}
                {logUnlimited
                  ? tr("settings.noLogSizeCapBestWhen")
                  : tr("settings.olderLogsRotateAutomaticallyPast", formatLimit(logLimitMb))}
              </p>
              {playbackLog.error && <p role="alert" className="tv-lan-error">{trDynamic(playbackLog.error)}</p>}

              <h3 id="tv-log-limit-label">{tr("settings.logLimit")}</h3>
              <div
                className="tv-options"
                role="radiogroup"
                aria-labelledby="tv-log-limit-label"
                data-tv-region="log-limit"
              >
                {LOG_LIMIT_TIERS.map((mb) => (
                  <button
                    key={mb}
                    role="radio"
                    aria-checked={logLimitMb === mb}
                    data-tv-focus={`log-limit-${mb}`}
                    disabled={busy || !playbackLog.ready || playbackLog.pending}
                    onClick={() => void run(
                      async () => { await setPlaybackLogLimit(mb); },
                      mb === 0
                        ? tr("settings.logLimitSetToUnlimited")
                        : tr("settings.logLimitSetTo", formatLimit(mb)),
                    )}
                  >
                    {formatLimit(mb)}
                  </button>
                ))}
              </div>
              <div className="tv-options" data-tv-region="log-actions">
                <button
                  data-tv-focus="clear-log"
                  disabled={busy || !playbackLog.ready || playbackLog.pending}
                  onClick={() => void run(async () => {
                    const res = await clearPlaybackLog();
                    showInfo(
                      res.freedBytes > 0
                        ? tr("settings.logsClearedFreed", formatLogSize(res.freedBytes))
                        : tr("settings.logsCleared"),
                    );
                  }, "")}
                >
                  {tr("settings.clearLogs")}
                </button>
              </div>
              {playbackLog.path && (
                <p className="tv-pref-effect" style={{ wordBreak: "break-all" }}>
                  {tr("tv.logPath", playbackLog.path)}
                </p>
              )}
            </>
          )}

          {group === "about" && (
            <>
              <div className="tv-about-head">
                <Logo size={40} />
                <h3>HGhubX TV {APP_VERSION}</h3>
              </div>
              {showUpdateCard && (
                <div className="tv-update-card">
                  {updater.status === "up-to-date" && (
                    <p>{tr("tv.youreUpToDateV", updater.info?.latest || APP_VERSION)}</p>
                  )}
                  {(updater.status === "available" || updater.status === "downloaded") && updater.info && (
                    <>
                      <p className="tv-update-title">
                        {tr("common.newVersionV", updater.info.latest)}
                        {apkSize ? ` · ${apkSize}` : ""}
                        {updater.info.asset?.name
                          ? tr("tv.updateAssetName", updater.info.asset.name)
                          : tr("tv.noCompatibleApkForThisDevice")}
                      </p>
                      {notes.length > 0 && (
                        <div
                          className="tv-update-notes-box"
                          data-tv-focus="update-notes"
                          data-tv-scroll
                          tabIndex={0}
                          aria-label={tr("update.releaseNotes")}
                        >
                          {notes.map((entry, idx) =>
                            entry.kind === "heading" ? (
                              <h4 key={idx} className="tv-update-notes-heading">{entry.text}</h4>
                            ) : (
                              <p key={idx} className="tv-update-notes-item">{entry.text}</p>
                            ),
                          )}
                        </div>
                      )}
                    </>
                  )}
                  {updater.status === "downloading" && (
                    <>
                      <p className="tv-update-title">{progressText}</p>
                      <div
                        className="tv-update-bar"
                        role="progressbar"
                        aria-label={tr("tv.progressBarLabel")}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={prog?.percent ?? 0}
                      >
                        <div className="tv-update-bar-fill" style={progressFillStyle(prog?.percent, 4)} />
                      </div>
                    </>
                  )}
                  {updater.installerMessage && (
                    <p className="tv-update-hint">{trDynamic(updater.installerMessage)}</p>
                  )}
                  {updater.error && (
                    <p className="tv-update-error" role="alert">{trDynamic(updater.error)}</p>
                  )}
                </div>
              )}
              <div className="tv-options" data-tv-region="about-actions">
                <button
                  className="tv-update-primary"
                  data-tv-focus="update-action"
                  disabled={updater.status === "checking"}
                  onClick={onPrimaryUpdate}
                >
                  {primaryUpdateLabel}
                </button>
                {showRecheckButton && (
                  <button data-tv-focus="update-recheck" onClick={() => void checkTvUpdate(true)}>
                    {tr("tv.checkAgain")}
                  </button>
                )}
                <button data-tv-focus="read-agreement" onClick={() => setAgreement(true)}>
                  {tr("tv.usageAgreement")}
                </button>
              </div>
            </>
          )}
        </section>
      </div>

      {activeToast && (
        <div
          className={`tv-settings-toast${activeToast.isError ? " is-error" : ""}`}
          role={activeToast.isError ? "alert" : "status"}
          aria-live={activeToast.isError ? "assertive" : "polite"}
        >
          {activeToast.text}
        </div>
      )}

      {agreement && (
        <TvModal id="about-agreement" title={tr("agreement.title")} onClose={() => setAgreement(false)}>
          <div data-tv-focus="about-agreement-text" data-tv-scroll tabIndex={0} className="tv-agreement-review">
            <UsageAgreementText />
          </div>
        </TvModal>
      )}

      {pinModal && (
        <TvPinSettingsModal
          mode={pinModal}
          onClose={() => setPinModal(null)}
          onDone={(msg) => { setPinModal(null); showInfo(msg); }}
        />
      )}
      {danmakuModal && <TvDanmakuSettingsModal onClose={() => setDanmakuModal(false)} />}
      {libraryOpen && active && group === "playback" && (
        <TvLibraryDialog key={tv.sourceKey} onClose={() => setLibraryOpen(false)} />
      )}

      {clearBlockedConfirm && (
        <TvModal
          id="tv-clear-blocked-tags"
          title={tr("content.clearAllBlockedTags", preferences.preferences.blockedTags.length)}
          hideClose
          compact
          onClose={() => setClearBlockedConfirm(false)}
        >
          <div className="tv-options" data-tv-region="clear-blocked-confirm">
            <button
              data-tv-initial=""
              data-tv-focus="clear-blocked-cancel"
              onClick={() => setClearBlockedConfirm(false)}
            >
              {tr("common.cancel")}
            </button>
            <button
              className="tv-danger-btn"
              data-tv-focus="clear-blocked-ok"
              onClick={() => {
                preferences.clearBlockedTags();
                setClearBlockedConfirm(false);
                showInfo(tr("content.clearedAllBlockedTags"));
              }}
            >
              {tr("common.clearAll")}
            </button>
          </div>
        </TvModal>
      )}
    </>
  );
});
