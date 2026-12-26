import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, fmtTime } from "../shared/api/api";
import { N_, tr, trDynamic, useLocale } from "../shared/i18n";
import VideoSurface, { preloadHls, type VideoHandle } from "../features/playback/VideoSurface";
import { VIDEO_FITS, useVideoFit, videoFitLabel } from "../features/playback/videoFit";
import { createPlaybackClock, type PlaybackClock } from "../features/playback/playbackClock";
import { formatNetSpeed, useMediaSpeed } from "../features/playback/BufferingIndicator";
import {
  effectiveEpisodeEnd,
  isCurrentPlaybackBufferedSmoothly,
  NEXT_EP_SHORT_DURATION_SECONDS,
  NEXT_EP_URL_LEAD_SECONDS,
  parsePreferredQualityHeight,
  preheatHlsStart,
  rememberAttemptedKey,
  shouldPrefetchNextUrl,
  shouldPreheatNext,
} from "../features/playback/nextEpisodePreheat";
import {
  formatQualitySwitchedMessage,
  LEGACY_HD_QUALITY_ID,
  pickFallbackQuality,
  resolvePreferredStreamUrl,
  resolveQualityPlan,
  sanitizePlayQualities,
  type HlsQualityLevel,
  type ResolvedQualityOption,
} from "../features/playback/qualityPolicy";
import { canDecodeHevc } from "../features/playback/hevcCapability";
import { useContentPreferences } from "../shared/model/contentPreferences";
import type { Detail, PlayDanmakuSource, PlayInfo, PlayQuality } from "../shared/api/types";
import { useDanmakuSession } from "../features/danmaku/useDanmakuSession";
import { TvDanmakuModal } from "./TvDanmakuModal";
import type { TvContent, TvProgress } from "./model";
import { focusElement, registerModalElement, useRemoteScope } from "./remote";
import { TvModal, useTvLanCookieSync } from "./ui";
import { TV_PLAYBACK_RATES, usePlaybackPreferences } from "./preferences";
import {
  clearSleepTimer,
  consumeSleepTimerEpisodeEnd,
  extendSleepTimer,
  formatSleepRemaining,
  setSleepTimerEndOfEpisode,
  setSleepTimerMinutes,
  SLEEP_TIMER_PRESETS,
  useSleepTimer,
} from "../shared/model/sleepTimer";
import { detailContent, failureMessage, playStreams, postParts, resolveTvResume, videoParts, type TvPart, type TvStreams } from "./player/content";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { formatTvDisplayError, useTvAutoRetryOnCookies, type TvDisplayError } from "./siteAccessError";
import TvErrorBoundary from "./TvErrorBoundary";
import TvHandoffModal from "./TvHandoffModal";
import { useTvActions, useTvLibraryEntry, useTvSource } from "./TvProvider";
import { seasonContent, seasonLabel, TvSeasonModal, useTvSeasons } from "./TvSeasons";
import "./player/player.css";

type Quality = "main" | "hevc";
type Props = {
  content: TvContent;
  sourceKey: string;
  preferDirect?: boolean;
  preferFlv?: boolean;
  part: string | null;
  resumeSeconds?: number;
  favorite: boolean;
  rate?: number;
  quality?: Quality;
  autoNext?: boolean;
  skipIntroSecs?: number;
  skipOutroSecs?: number;
  onFavorite: (content: TvContent) => void | Promise<void>;
  onProgress: (progress: TvProgress, options?: { flushPeer?: boolean }) => void | Promise<void>;
  onBack: () => void;
  onSeason?: (content: TvContent) => void;
  onMetadata?: (content: TvContent) => void;
  onPartChange?: (part: string) => void;
  onPreferencesChange?: (preferences: { rate: number; quality: Quality }) => void | Promise<void>;
};

type TvPreparedStreams = TvStreams & { qualities?: PlayQuality[]; danmaku?: PlayDanmakuSource };
type Prepared = { request: string; content: TvContent; parts: TvPart[]; streams: TvPreparedStreams; serial: number; transportEpoch: number; detail?: Detail };
type CachedVideoDetail = { scope: string; attempt: number; transportEpoch: number; content: TvContent; parts: TvPart[]; detail: Detail };
type Clock = { key: string; content: TvContent; part: string; seconds: number; duration: number; ready: boolean };

function extractTvStreams(info: PlayInfo, expectedId: number, expectedPart: string): TvPreparedStreams {
  const qualities = sanitizePlayQualities(info.qualities);
  const normalizedInfo: PlayInfo = !info.streams?.main && !info.video_url && !info.streams?.hevc && !info.video_url_hevc && qualities.length > 0
    ? { ...info, video_url: qualities[0].url }
    : info;
  const base = playStreams(normalizedInfo, expectedId, expectedPart);
  return { ...base, ...(qualities.length > 0 ? { qualities } : {}), ...(info.danmaku ? { danmaku: info.danmaku } : {}) };
}

const SEEK_AUTO_COMMIT_MS = 750;
const TV_PREFETCH_TTL_MS = 180_000;
const TV_PREFETCH_REUSE_TTL_MS = 120_000;
const TV_PREFETCH_RETRY_COOLDOWN_MS = 30_000;
const finiteSeconds = (value: number | undefined) => Number.isFinite(value) ? Math.max(0, value || 0) : 0;

function cleanFailure(cause: unknown, fallback: string): string {
  const raw = failureMessage(cause, fallback).replace(/^Error:\s*/i, "").trim();
  return raw ? trDynamic(raw) : fallback;
}

function IconPlay() {
  return (
    <svg className="tv-player-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="7 5 19 12 7 19 7 5" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconPause() {
  return (
    <svg className="tv-player-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="8" y1="5" x2="8" y2="19" />
      <line x1="16" y1="5" x2="16" y2="19" />
    </svg>
  );
}

function IconNext() {
  return (
    <svg className="tv-player-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="5 5 15 12 5 19 5 5" fill="currentColor" stroke="none" />
      <line x1="19" y1="5" x2="19" y2="19" strokeWidth="2.2" />
    </svg>
  );
}

function IconEpisodes() {
  return (
    <svg className="tv-player-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="8" y1="6" x2="20" y2="6" />
      <line x1="8" y1="12" x2="20" y2="12" />
      <line x1="8" y1="18" x2="20" y2="18" />
      <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconOptions() {
  return (
    <svg className="tv-player-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="4" y1="7" x2="20" y2="7" />
      <circle cx="9" cy="7" r="2" fill="currentColor" />
      <line x1="4" y1="17" x2="20" y2="17" />
      <circle cx="15" cy="17" r="2" fill="currentColor" />
    </svg>
  );
}

function IconBack() {
  return (
    <svg className="tv-player-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 18l-6-6 6-6" />
    </svg>
  );
}

const TvPlayerLoadingBadge = memo(function TvPlayerLoadingBadge({ active }: { active: boolean }) {
  useLocale();
  const { bytesPerSec } = useMediaSpeed(active);
  return (
    <div className="tv-player-loading" role="status">
      {bytesPerSec !== null ? tr("tv.loading", formatNetSpeed(bytesPerSec)) : tr("common.loadingPending")}
    </div>
  );
});

const TvPlayerProgress = memo(function TvPlayerProgress({
  playbackClock,
  duration,
  seek,
  active,
  progressFocused,
  seekHintDismissed,
  onFocus,
  onBlur,
  onClick,
}: {
  playbackClock: PlaybackClock;
  duration: number;
  seek: number | null;
  active: boolean;
  progressFocused: boolean;
  seekHintDismissed: boolean;
  onFocus: () => void;
  onBlur: () => void;
  onClick: () => void;
}) {
  useLocale();
  const subscribe = useCallback(
    (listener: () => void) => (active && seek === null ? playbackClock.subscribe(listener) : () => {}),
    [playbackClock, active, seek],
  );
  const clockTime = useSyncExternalStore(subscribe, playbackClock.getSnapshot, playbackClock.getSnapshot);
  const displayTime = seek ?? clockTime;
  const percent = duration > 0 ? Math.max(0, Math.min(100, (displayTime / duration) * 100)) : 0;
  return (
    <div data-tv-region="player-progress" className="tv-player-progress-row">
      <button
        data-tv-focus="player:progress"
        data-seeking={seek !== null || undefined}
        className="tv-player-progress"
        role="slider"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration || 0)}
        aria-valuenow={Math.round(displayTime)}
        aria-valuetext={`${fmtTime(displayTime)} / ${fmtTime(duration)}`}
        disabled={!duration}
        aria-label={tr("tv.positionOfLeftRightToPreview", fmtTime(displayTime), fmtTime(duration))}
        onFocus={onFocus}
        onBlur={onBlur}
        onClick={onClick}
      >
        <span className="tv-player-progress-track">
          <span className="tv-player-progress-fill" style={{ transform: `scaleX(${percent / 100})` }} />
          <span className="tv-player-progress-knob-track" style={{ transform: `translate3d(${percent}%, 0, 0)` }} aria-hidden="true">
            <span className="tv-player-progress-knob" />
          </span>
        </span>
        <span className="tv-player-progress-meta">
          {seek !== null ? (
            <span className="tv-player-seek-hint" role="status">
              {tr("tv.seekPreviewOkToJumpBack", fmtTime(seek))}
            </span>
          ) : progressFocused && !seekHintDismissed ? (
            <span className="tv-player-seek-hint">{tr("tv.seekHint")}</span>
          ) : null}
          <span className="tv-player-progress-time">
            {fmtTime(displayTime)} / {fmtTime(duration)}
          </span>
        </span>
      </button>
    </div>
  );
});

export default function PlayerPage({
  content,
  sourceKey,
  preferDirect = false,
  preferFlv = false,
  part: initialPart,
  resumeSeconds = 0,
  favorite,
  rate: initialRate = 1,
  quality: initialQuality = "main",
  autoNext = true,
  skipIntroSecs = 0,
  skipOutroSecs = 0,
  onFavorite,
  onProgress,
  onBack,
  onSeason,
  onMetadata,
  onPartChange,
  onPreferencesChange,
}: Props) {
  const { activeSource } = useTvSource();
  const sleep = useSleepTimer();
  const { notifySyncNotice } = useTvActions();
  const openLanCookieSync = useTvLanCookieSync();
  const preferences = useContentPreferences();
  const { pictureEnhancement } = usePlaybackPreferences();
  const key = `${content.kind}:${content.id}`;
  const [videoFit, setVideoFit] = useVideoFit(`${sourceKey}:${key}`);
  const [part, setPart] = useState(initialPart ?? "");
  const seasonProgress = useTvLibraryEntry(part ? null : key)?.progress;
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [denied, setDenied] = useState<{ request: string; content: TvContent } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [errorState, setErrorState] = useState<TvDisplayError | null>(null);
  const error = errorState?.message ?? "";
  const errorNeedsSiteAccess = Boolean(errorState?.needsSiteAccess);
  const [fallbackNotice, setFallbackNotice] = useState("");
  const [outroCountdown, setOutroCountdown] = useState<number | null>(null);
  const [saveError, setSaveError] = useState("");
  const [preferenceError, setPreferenceError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(true);
  const [duration, setDuration] = useState(0);
  const [controls, setControls] = useState(true);
  const [seek, setSeek] = useState<number | null>(null);
  const [progressFocused, setProgressFocused] = useState(false);
  const [seekHintDismissed, setSeekHintDismissed] = useState(false);
  const [modal, setModal] = useState<"parts" | "seasons" | "options" | "ended" | "handoff" | "danmaku" | null>(null);
  const resumeAfterSeasons = useRef(false);
  const [rate, setRate] = useState(initialRate);
  const [quality, setQuality] = useState<Quality>(initialQuality);
  const [selectedQualityId, setSelectedQualityId] = useState<string | null>(null);
  const [hlsLevels, setHlsLevels] = useState<HlsQualityLevel[]>([]);
  const [failedQualityIds, setFailedQualityIds] = useState<string[]>([]);
  const [foreground, setForeground] = useState(!document.hidden);
  const [favoritePending, setFavoritePending] = useState(false);
  const playerRootRef = useRef<HTMLElement>(null);
  const video = useRef<VideoHandle>(null);
  const wanted = useRef(true);
  const mounted = useRef(true);
  const serial = useRef(0);
  const transportEpoch = useRef(0);
  const siteAccessFailure = useRef<{ request: string; transport: number } | null>(null);
  const endedSession = useRef("");
  const restoredSession = useRef("");
  const outroSkippedSession = useRef("");
  const pendingNotice = useRef("");
  const pendingRestore = useRef(finiteSeconds(resumeSeconds));
  const clock = useRef<Clock>({ key, content, part, seconds: finiteSeconds(resumeSeconds), duration: 0, ready: false });
  const playbackClockRef = useRef<PlaybackClock | null>(null);
  if (!playbackClockRef.current) {
    const initialClock = createPlaybackClock();
    initialClock.publish(finiteSeconds(resumeSeconds));
    playbackClockRef.current = initialClock;
  }
  const playbackClock = playbackClockRef.current;
  const seekRef = useRef<number | null>(seek); seekRef.current = seek;
  const seekTimerRef = useRef<number>(0);
  const clearSeekTimer = () => {
    if (seekTimerRef.current) {
      window.clearTimeout(seekTimerRef.current);
      seekTimerRef.current = 0;
    }
  };
  const lastSaved = useRef(0);
  const lastPersistedRef = useRef<{ key: string; part: string; seconds: number; duration: number; flushedPeer: boolean } | null>(null);
  const loadedDetailRef = useRef<CachedVideoDetail | null>(null);
  const prefetched = useRef(new Map<string, { streams: TvPreparedStreams; at: number }>());
  const prefetchFlight = useRef("");
  const prefetchFailedAt = useRef(new Map<string, number>());
  const preheated = useRef(new Set<string>());
  const preheatFlight = useRef<{ key: string; controller: AbortController } | null>(null);
  const cancelPreheat = () => { preheatFlight.current?.controller.abort(); preheatFlight.current = null; };
  const sourceReady = !!sourceKey.split("@")[0];
  const request = `${sourceKey}:${key}:${part}:${preferences.revision}:${attempt}`;
  const canRetrySiteAccess = () => siteAccessFailure.current?.request === request
    && siteAccessFailure.current.transport === transportEpoch.current;
  const loaded = sourceReady && prepared?.request === request ? prepared : null;
  const item = denied?.request === request ? denied.content : loaded?.content ?? { ...content, title: tr("tv.loadingFromCurrentSource"), cover: "", description: undefined };
  const blocked = preferences.blockReason(item.tags);
  const qualityPlan = useMemo(
    () => resolveQualityPlan({
      qualities: loaded?.streams.qualities,
      mainUrl: loaded?.streams.main,
      hevcUrl: loaded?.streams.hevc,
      hlsLevels,
      preferHevc: quality === "hevc",
      selectedQualityId,
      failedQualityIds,
      legacyLabels: { hd: tr("tv.qualityHevc"), sd: tr("tv.qualityStandard") },
      hevcSupported: canDecodeHevc(),
    }),
    [loaded?.streams.qualities, loaded?.streams.main, loaded?.streams.hevc, hlsLevels, quality, selectedQualityId, failedQualityIds],
  );
  const mediaSrc = loaded ? qualityPlan.url : "";
  const activeHlsLevel = qualityPlan.hlsLevel;
  const surfaceKey = `${sourceKey}:${key}`;
  const mountedSurfaceKeyRef = useRef("");
  if (blocked || !sourceReady) mountedSurfaceKeyRef.current = "";
  else if (mediaSrc) mountedSurfaceKeyRef.current = surfaceKey;
  const keepSurfaceMounted = !blocked && sourceReady && (Boolean(mediaSrc) || mountedSurfaceKeyRef.current === surfaceKey);
  const streamSessionKey = loaded
    ? (qualityPlan.active?.kind === "hls-level" ? "hls" : (qualityPlan.active?.id || quality))
    : "";
  const session = loaded ? `${request}:${loaded.serial}:${streamSessionKey}` : "";
  const latest = useRef({ request, session, blocked, onProgress, onMetadata, onBack, onPartChange, onPreferencesChange });
  latest.current = { request, session, blocked, onProgress, onMetadata, onBack, onPartChange, onPreferencesChange };

  const persist = (flushPeer = false) => {
    const current = clock.current;
    if (!current.ready) return;
    const seconds = finiteSeconds(current.seconds);
    const curDuration = finiteSeconds(current.duration);
    const prev = lastPersistedRef.current;
    if (
      prev
      && prev.key === current.key
      && prev.part === current.part
      && (flushPeer
        ? (prev.flushedPeer && prev.seconds === seconds && prev.duration === curDuration)
        : (Math.abs(prev.seconds - seconds) < 0.5 && Math.abs(prev.duration - curDuration) < 0.5))
    ) {
      return;
    }
    const nextPersisted = { key: current.key, part: current.part, seconds, duration: curDuration, flushedPeer: flushPeer };
    const progress: TvProgress = { key: current.key, content: current.content, part: current.part, seconds, duration: curDuration, updatedAt: Date.now() };
    lastSaved.current = Date.now();
    lastPersistedRef.current = nextPersisted;
    try {
      Promise.resolve(latest.current.onProgress(progress, flushPeer ? { flushPeer: true } : undefined)).then(() => { if (mounted.current) setSaveError(""); }).catch(cause => {
        if (lastPersistedRef.current === nextPersisted) lastPersistedRef.current = null;
        if (mounted.current) setSaveError(cleanFailure(cause, tr("tv.failedToSaveWatchProgressPlease")));
      });
    } catch (cause) {
      if (lastPersistedRef.current === nextPersisted) lastPersistedRef.current = null;
      if (mounted.current) setSaveError(cleanFailure(cause, tr("tv.failedToSaveWatchProgressPlease")));
    }
  };
  const persistRef = useRef(persist); persistRef.current = persist;
  useLayoutEffect(() => registerModalElement(playerRootRef.current), []);
  const hideControlsTimerRef = useRef<number>(0);
  const clearHideControlsTimer = () => {
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = 0;
    }
  };
  const canAutoHideControls = controls && playing && !waiting && foreground && seek === null && !modal && !error && !blocked;
  const canAutoHideControlsRef = useRef(canAutoHideControls);
  canAutoHideControlsRef.current = canAutoHideControls;
  const resetHideControlsTimer = () => {
    clearHideControlsTimer();
    if (!canAutoHideControlsRef.current) return;
    hideControlsTimerRef.current = window.setTimeout(() => {
      hideControlsTimerRef.current = 0;
      if (mounted.current && canAutoHideControlsRef.current) {
        setControls(false);
      }
    }, 4000);
  };
  const currentSession = (token: string) => mounted.current && !!token && token === latest.current.session && !!loaded && loaded.transportEpoch === transportEpoch.current && !latest.current.blocked && !preferences.blockReason(loaded.content.tags);
  const interact = () => {
    playbackClock.publish(clock.current.seconds);
    setControls(true);
    resetHideControlsTimer();
  };
  const interactRef = useRef(interact); interactRef.current = interact;
  const showControls = () => {
    interact();
    window.requestAnimationFrame(() => focusElement(document.querySelector<HTMLButtonElement>('[data-tv-focus="player:play"]')));
  };

  useEffect(() => {
    if (foreground && sourceReady && !preferDirect && !preferFlv && !blocked) preloadHls();
  }, [foreground, sourceReady, preferDirect, preferFlv, blocked]);

  useEffect(() => {
    mounted.current = true;
    const visibility = () => {
      if (document.hidden) persistRef.current(true);
      setForeground(!document.hidden);
    };
    const pagehide = () => persistRef.current(true);
    const sourceChanged = () => {
      cancelPreheat(); clearSeekTimer(); seekRef.current = null; persistRef.current(true); lastPersistedRef.current = null; transportEpoch.current++; loadedDetailRef.current = null; prefetched.current.clear(); prefetchFlight.current = ""; prefetchFailedAt.current.clear(); pendingNotice.current = ""; setPrepared(null); setDenied(null);
      setHlsLevels([]); setFailedQualityIds([]);
      setFallbackNotice(""); setOutroCountdown(null); setPlaying(false); setWaiting(true); setModal(null); setSeek(null); setControls(true);
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pagehide);
    window.addEventListener("hg:line-changed", sourceChanged);
    window.addEventListener("hg:proxy-changed", sourceChanged);
    window.addEventListener("hg:source-changed", sourceChanged);
    return () => {
      cancelPreheat(); clearSeekTimer(); clearHideControlsTimer(); persistRef.current(true); mounted.current = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("hg:line-changed", sourceChanged);
      window.removeEventListener("hg:proxy-changed", sourceChanged);
      window.removeEventListener("hg:source-changed", sourceChanged);
    };
  }, []);

  useEffect(() => {
    if (!playing || !foreground) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && Date.now() - lastSaved.current >= 4500) {
        persistRef.current(false);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [playing, foreground]);

  useEffect(() => {
    let alive = true;
    const transport = transportEpoch.current;
    const current = () => alive && mounted.current && latest.current.request === request && transport === transportEpoch.current;
    clearSeekTimer(); seekRef.current = null;
    siteAccessFailure.current = null;
    setErrorState(null); setFallbackNotice(pendingNotice.current); pendingNotice.current = ""; setOutroCountdown(null); setWaiting(true); setPlaying(false); setSeek(null); setModal(null); setControls(true);
    setHlsLevels([]); setFailedQualityIds([]);
    persistRef.current(true);
    if (clock.current.key !== key || clock.current.part !== part) {
      clock.current = { key, content, part, seconds: 0, duration: 0, ready: false };
      playbackClock.publish(0); setDuration(0); wanted.current = true;
    }
    pendingRestore.current = clock.current.seconds;
    restoredSession.current = "";
    outroSkippedSession.current = "";
    if (!sourceReady) return;
    if (preferences.blockReason(content.tags)) { setWaiting(false); return; }
    void (async () => {
      let resolved: TvContent;
      let parts: TvPart[];
      let streams: TvPreparedStreams;
      let detail: Detail | undefined;
      if (content.kind === "video") {
        const detailScope = `${sourceKey}:${key}:${preferences.revision}`;
        const cachedDetail = loadedDetailRef.current;
        if (
          cachedDetail
          && cachedDetail.scope === detailScope
          && cachedDetail.attempt === attempt
          && cachedDetail.transportEpoch === transport
          && cachedDetail.parts.some(candidate => candidate.id === part)
        ) {
          resolved = cachedDetail.content;
          parts = cachedDetail.parts;
          detail = cachedDetail.detail;
          if (preferences.blockReason(resolved.tags)) {
            setDenied({ request, content: resolved }); setWaiting(false); return;
          }
        } else {
          const value = await api.video(content.id);
          if (!current()) return;
          if (value.id !== content.id) throw new Error(tr("tv.titleDetailsChangedGoBackAnd"));
          resolved = detailContent(content, value);
          latest.current.onMetadata?.(resolved);
          if (preferences.blockReason(resolved.tags)) {
            setDenied({ request, content: resolved }); setWaiting(false); return;
          }
          detail = value;
          parts = videoParts(value);
          loadedDetailRef.current = { scope: detailScope, attempt, transportEpoch: transport, content: resolved, parts, detail };
          if (!part && parts.length) {
            // Re-enter with a real part in the request key, reusing the validated detail.
            const target = resolveTvResume(parts, key, seasonProgress);
            const seconds = finiteSeconds(target.resumeSeconds);
            clock.current = { key, content: resolved, part: target.firstPart, seconds, duration: 0, ready: false };
            playbackClock.publish(seconds);
            setPart(target.firstPart);
            return;
          }
          if (!parts.some(candidate => candidate.id === part)) throw new Error(tr("tv.thisEpisodeIsNoLongerAvailable"));
        }
        const cacheKey = `${sourceKey}:${key}:${preferences.revision}:${part}`;
        const cached = prefetched.current.get(cacheKey);
        streams = cached && Date.now() - cached.at < TV_PREFETCH_TTL_MS ? cached.streams : extractTvStreams(await api.play(content.id, Number(part)), content.id, part);
        prefetched.current.delete(cacheKey);
      } else {
        const value = await api.post(content.id);
        if (!current()) return;
        if (value.id !== content.id) throw new Error(tr("tv.titleDetailsChangedGoBackAnd"));
        resolved = detailContent(content, value);
        latest.current.onMetadata?.(resolved);
        if (preferences.blockReason(resolved.tags)) {
          setDenied({ request, content: resolved }); setWaiting(false); return;
        }
        // Fresh resolution on every entry/change. No temporary URL goes into progress or IndexedDB.
        const result = await api.postPlayback(content.id);
        parts = postParts(result.videos);
        const segment = result.videos?.find(candidate => String(candidate.index) === part && candidate.url?.trim());
        if (!segment || !parts.some(candidate => candidate.id === part)) throw new Error(tr("tv.thisVideoSegmentIsUnavailableRetry"));
        streams = { main: segment.url };
      }
      if (!current() || preferences.blockReason(resolved.tags)) return;
      clock.current.content = resolved;
      setPrepared({ request, content: resolved, parts, detail, streams, serial: ++serial.current, transportEpoch: transport });
    })().catch(cause => {
      if (current()) {
        const error = formatTvDisplayError(cause, N_("tv.failedToLoadStreamUrlPlease"));
        if (error.needsSiteAccess) siteAccessFailure.current = { request, transport };
        setErrorState(error); setWaiting(false);
      }
    });
    return () => { alive = false; };
  }, [request]);

  useEffect(() => {
    lastPersistedRef.current = null; loadedDetailRef.current = null;
    prefetched.current.clear(); prefetchFlight.current = ""; prefetchFailedAt.current.clear();
  }, [sourceKey, key, preferences.revision]);

  const ensureNextPartPrefetched = (targetSession: string, nextPartId: string, cacheKey: string) => {
    if (document.hidden || !currentSession(targetSession)) return;
    const existing = prefetched.current.get(cacheKey);
    if (existing && Date.now() - existing.at < TV_PREFETCH_REUSE_TTL_MS) return;
    if (prefetchFlight.current === cacheKey) return;
    const failedAt = prefetchFailedAt.current.get(cacheKey);
    if (failedAt !== undefined && Date.now() - failedAt < TV_PREFETCH_RETRY_COOLDOWN_MS) return;
    prefetchFlight.current = cacheKey;
    void api.play(content.id, Number(nextPartId))
      .then(info => {
        prefetchFailedAt.current.delete(cacheKey);
        if (!currentSession(targetSession) || document.hidden) return;
        prefetched.current.clear();
        prefetched.current.set(cacheKey, { streams: extractTvStreams(info, content.id, nextPartId), at: Date.now() });
      })
      .catch(() => {
        if (prefetchFailedAt.current.size >= 32) {
          const oldest = prefetchFailedAt.current.keys().next().value;
          if (oldest !== undefined) prefetchFailedAt.current.delete(oldest);
        }
        prefetchFailedAt.current.set(cacheKey, Date.now());
      })
      .finally(() => {
        if (prefetchFlight.current === cacheKey) prefetchFlight.current = "";
      });
  };

  useEffect(() => {
    if (!playing || !foreground || !loaded || blocked || content.kind !== "video") return;
    const index = loaded.parts.findIndex(candidate => candidate.id === part);
    const next = loaded.parts[index + 1];
    if (!next) return;
    const cacheKey = `${sourceKey}:${key}:${preferences.revision}:${next.id}`;
    const skipOutroEnabled = autoNext && skipOutroSecs > 0;
    const timer = window.setTimeout(() => {
      if (document.hidden || !currentSession(session)) return;
      const d = clock.current.duration;
      if (d <= 0 || effectiveEpisodeEnd(d, skipOutroSecs, skipIntroSecs, skipOutroEnabled) > NEXT_EP_SHORT_DURATION_SECONDS) return;
      ensureNextPartPrefetched(session, next.id, cacheKey);
    }, 3500);
    return () => { window.clearTimeout(timer); };
  }, [playing, foreground, session, blocked]);

  useEffect(() => {
    return () => { cancelPreheat(); prefetchFlight.current = ""; };
  }, [session, foreground]);

  useEffect(() => {
    if (!canAutoHideControls) {
      clearHideControlsTimer();
      return;
    }
    resetHideControlsTimer();
    return clearHideControlsTimer;
  }, [canAutoHideControls]);

  useEffect(() => {
    if (!fallbackNotice) return;
    const timer = window.setTimeout(() => setFallbackNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [fallbackNotice]);

  useEffect(() => {
    if (!error || blocked) return;
    const targetFocus = errorNeedsSiteAccess && openLanCookieSync ? "player:sync-cookies" : "player:retry";
    const frame = window.requestAnimationFrame(() => {
      focusElement(document.querySelector<HTMLButtonElement>(`[data-tv-focus="${targetFocus}"]`));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [error, errorNeedsSiteAccess, openLanCookieSync, blocked]);

  const outroActive = outroCountdown !== null && outroCountdown > 0 && !error;
  useEffect(() => {
    if (!outroActive || controls || modal || blocked) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest('[data-tv-region="player-outro-skip"]')) return;
    const frame = window.requestAnimationFrame(() => {
      focusElement(document.querySelector<HTMLButtonElement>('[data-tv-focus="player:outro-cancel"]'));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [outroActive, controls, modal, blocked]);

  useEffect(() => {
    if (error || blocked || modal) clearSeekTimer();
  }, [error, blocked, modal]);

  const changePart = (next: string) => {
    if (!loaded?.parts.some(candidate => candidate.id === next) || next === part) return;
    clearSeekTimer();
    seekRef.current = null;
    persist(true); wanted.current = true; setPart(next); setModal(null); setSeek(null); interact();
    latest.current.onPartChange?.(next);
  };
  const stepPart = (delta: number, showBoundaryNotice = false) => {
    if (!loaded || !loaded.parts.length) return;
    const index = loaded.parts.findIndex(candidate => candidate.id === part);
    if (index < 0) return;
    const target = loaded.parts[index + delta];
    if (target) {
      pendingNotice.current = tr("tv.switchedToPart", target.label);
      changePart(target.id);
    } else if (showBoundaryNotice) {
      setFallbackNotice(
        delta > 0
          ? (content.kind === "post" ? tr("tv.alreadyLastSegment") : tr("tv.alreadyLastPart"))
          : (content.kind === "post" ? tr("tv.alreadyFirstSegment") : tr("tv.alreadyFirstPart")),
      );
    }
  };
  const exit = () => { clearSeekTimer(); persist(true); wanted.current = false; video.current?.pause(); latest.current.onBack(); };
  const pause = () => { wanted.current = false; video.current?.pause(); setPlaying(false); interact(); persist(true); };
  const play = () => {
    if (session && endedSession.current === session) { replay(); return; }
    wanted.current = true; video.current?.play(); interact();
  };
  const toggle = () => { if (playing || wanted.current && waiting) pause(); else play(); };
  const commitSeek = () => {
    clearSeekTimer();
    const target = seekRef.current;
    if (target === null) return;
    try {
      video.current?.seek(target, "tv_remote");
      if (skipOutroSecs > 0 && duration > 0) {
        if (target >= duration - skipOutroSecs) outroSkippedSession.current = session;
        else if (target < duration - skipOutroSecs - 1 && outroSkippedSession.current === session) outroSkippedSession.current = "";
      }
      clock.current.seconds = target; seekRef.current = null; playbackClock.publish(target); setSeek(null); persist(true); interact();
    } catch { setErrorState({ message: tr("tv.seekFailedPleaseRetry"), needsSiteAccess: false }); }
  };
  const commitSeekRef = useRef(commitSeek); commitSeekRef.current = commitSeek;
  const handleProgressFocus = useCallback(() => {
    setProgressFocused(true);
    setSeekHintDismissed(false);
  }, []);
  const handleProgressBlur = useCallback(() => {
    setProgressFocused(false);
    setSeekHintDismissed(false);
  }, []);
  const handleProgressClick = useCallback(() => {
    if (seekRef.current !== null) {
      commitSeekRef.current();
    } else {
      setSeekHintDismissed(false);
      seekRef.current = clock.current.seconds;
      setSeek(clock.current.seconds);
      interactRef.current();
    }
  }, []);
  const previewSeek = (delta: number) => {
    interact();
    if (!duration || !loaded || blocked) return;
    setSeekHintDismissed(false);
    const next = Math.max(0, Math.min(Math.max(0, duration - .15), (seekRef.current ?? clock.current.seconds) + delta));
    seekRef.current = next;
    setSeek(next);
    clearSeekTimer();
    seekTimerRef.current = window.setTimeout(() => {
      seekTimerRef.current = 0;
      if (mounted.current && seekRef.current !== null) {
        commitSeekRef.current();
      }
    }, SEEK_AUTO_COMMIT_MS);
  };
  const retryPlayback = () => { prefetched.current.clear(); prefetchFlight.current = ""; prefetchFailedAt.current.clear(); persist(true); setAttempt(value => value + 1); interact(); };
  useTvAutoRetryOnCookies({
    enabled: errorNeedsSiteAccess && foreground && !blocked && !modal && canRetrySiteAccess(),
    activeSourceId: activeSource?.id ?? null,
    isCurrent: canRetrySiteAccess,
    onRetry: retryPlayback,
  });
  const replay = () => {
    clock.current.seconds = 0; pendingRestore.current = 0; wanted.current = true;
    outroSkippedSession.current = ""; setOutroCountdown(null);
    playbackClock.publish(0); setAttempt(value => value + 1); setModal(null); interact();
  };
  const onEnded = (token: string, notice = "") => {
    if (!currentSession(token) || endedSession.current === token || document.hidden || !wanted.current) return;
    const element = video.current?.el();
    // VideoSurface also emits near-end from timeupdate. A paused seek/background
    // clock update must not navigate; the actual ended event remains eligible.
    if (!element || element.paused && !element.ended) return;
    endedSession.current = token;
    clock.current.seconds = clock.current.duration || clock.current.seconds;
    persist(true); setPlaying(false); setWaiting(false); interact();
    if (consumeSleepTimerEpisodeEnd()) {
      wanted.current = false;
      return;
    }
    const index = loaded!.parts.findIndex(candidate => candidate.id === part);
    const next = loaded!.parts[index + 1];
    if (next && autoNext) { pendingNotice.current = notice; changePart(next.id); }
    else { wanted.current = false; setModal("ended"); }
  };
  const restore = (token: string, value: number) => {
    if (!currentSession(token) || !Number.isFinite(value) || value <= 0) return;
    clock.current.duration = value; clock.current.ready = true; setDuration(value);
    if (restoredSession.current === token) return;
    try {
      const hasNextPart = loaded ? loaded.parts.findIndex(candidate => candidate.id === part) < loaded.parts.length - 1 : false;
      const resumeTarget = pendingRestore.current >= Math.max(1, value - 3)
        ? 0
        : Math.min(pendingRestore.current, Math.max(0, value - .15));
      const minDurForIntro = skipIntroSecs + (hasNextPart && autoNext ? skipOutroSecs : 0) + 15;
      const shouldSkipIntro = resumeTarget <= 0 && content.kind === "video" && skipIntroSecs > 0 && value > minDurForIntro;
      const target = shouldSkipIntro ? Math.min(skipIntroSecs, Math.max(0, value - .15)) : resumeTarget;
      const curElTime = video.current?.el()?.currentTime ?? 0;
      const prestarted = target > 0 && curElTime > 0.5 && Math.abs(curElTime - target) <= 1.5;
      if (target > 0) {
        if (!prestarted) {
          video.current?.seek(target, shouldSkipIntro ? "tv_skip_intro" : "tv_resume");
        }
        if (shouldSkipIntro) setFallbackNotice(tr("player.skippedIntroS", skipIntroSecs));
      } else if (curElTime > 1) {
        video.current?.seek(0, "tv_resume");
      }
      const settledTime = prestarted ? finiteSeconds(curElTime) : target;
      clock.current.seconds = settledTime; playbackClock.publish(settledTime); restoredSession.current = token;
      if (!wanted.current || (video.current?.el()?.readyState ?? 0) >= 3) setWaiting(false);
      if (!wanted.current) video.current?.pause();
    } catch { /* Loaded-data/time callbacks may retry while the media is still attaching. */ }
  };
  const persistPreferences = (next: { rate: number; quality: Quality }) => {
    setPreferenceError("");
    try {
      Promise.resolve(latest.current.onPreferencesChange?.(next)).catch(cause => {
        if (mounted.current) setPreferenceError(tr("tv.appliedForNowButFailedTo", cleanFailure(cause, tr("tv.pleaseRetry"))));
      });
    } catch (cause) { setPreferenceError(tr("tv.appliedForNowButFailedTo", cleanFailure(cause, tr("tv.pleaseRetry")))); }
  };
  const changeQuality = (next: Quality) => {
    if (next === quality || next === "hevc" && !loaded?.streams.hevc) return;
    // HEVC that this device cannot decode must never be selected by hand either: the stream would play audio
    // over a frozen picture without raising an error. `mediaSrc` comes from qualityPlan, so matching it keeps
    // the manual switch consistent with the capability-guarded plan.
    if (next === "hevc" && !canDecodeHevc() && loaded?.streams.main) {
      setFallbackNotice(tr("tv.hevcHdUnavailableSwitchedBackTo"));
      return;
    }
    setSelectedQualityId(null);
    setFailedQualityIds([]);
    const nextSrc = loaded ? (next === "hevc" ? loaded.streams.hevc || loaded.streams.main : loaded.streams.main) : "";
    if (nextSrc && nextSrc === mediaSrc) {
      setQuality(next);
      persistPreferences({ rate, quality: next });
      return;
    }
    persist(true); pendingRestore.current = clock.current.seconds; restoredSession.current = ""; pendingNotice.current = "";
    setErrorState(null); setFallbackNotice(""); setOutroCountdown(null); setPlaying(false); setWaiting(true); setQuality(next);
    persistPreferences({ rate, quality: next });
  };
  const selectQualityOption = (option: ResolvedQualityOption) => {
    if (!loaded || option.id === qualityPlan.active?.id) return;
    setFailedQualityIds(prev => (prev.includes(option.id) ? prev.filter(id => id !== option.id) : prev));
    if (qualityPlan.mode === "legacy") {
      changeQuality(option.id === LEGACY_HD_QUALITY_ID ? "hevc" : "main");
      return;
    }
    const notice = formatQualitySwitchedMessage(option, qualityPlan.mode);
    if (option.kind === "hls-level") {
      setErrorState(null);
      setSelectedQualityId(option.id);
      setFallbackNotice(notice);
      return;
    }
    const nextSrc = option.url || "";
    if (nextSrc && nextSrc === mediaSrc) {
      setSelectedQualityId(option.id);
      setFallbackNotice(notice);
      return;
    }
    persist(true); pendingRestore.current = clock.current.seconds; restoredSession.current = ""; pendingNotice.current = "";
    setErrorState(null); setFallbackNotice(notice); setOutroCountdown(null); setPlaying(false); setWaiting(true);
    setSelectedQualityId(option.id);
  };
  const changeRate = (next: number) => {
    setRate(next); video.current?.rate(next); persistPreferences({ rate: next, quality });
  };
  const toggleFavorite = async () => {
    if (favoritePending) return;
    setFavoritePending(true);
    try { await onFavorite(item); }
    catch (cause) { setSaveError(cleanFailure(cause, tr("tv.failedToSaveFavoritePleaseRetry"))); }
    finally { if (mounted.current) setFavoritePending(false); }
  };

  useEffect(() => {
    if (outroCountdown === null) return;
    if (!playing || waiting || error || blocked || !foreground || modal) { setOutroCountdown(null); return; }
    if (outroCountdown <= 0) {
      setOutroCountdown(null);
      onEnded(session, tr("player.skippedOutroPlayingNextEpisode"));
      return;
    }
    const timer = window.setTimeout(() => setOutroCountdown(prev => (prev === null ? null : prev - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [outroCountdown, playing, waiting, error, blocked, foreground, modal, session]);

  useRemoteScope({
    id: `player:${key}`,
    priority: 60,
    onKey: (remote, meta) => {
      if (remote === "back") {
        if (outroCountdown !== null && !modal) { setOutroCountdown(null); interact(); }
        else if (seek !== null) { clearSeekTimer(); seekRef.current = null; setSeek(null); setSeekHintDismissed(true); interact(); }
        else if (modal) setModal(null);
        else if (controls && loaded && !blocked && !error) setControls(false);
        else exit();
        return true;
      }
      if (modal) return false;
      if (remote === "playPause") { toggle(); return true; }
      if (remote === "play") { play(); return true; }
      if (remote === "pause") { pause(); return true; }
      if (remote === "next" || remote === "previous") { stepPart(remote === "next" ? 1 : -1, true); return true; }
      if (seek !== null) {
        if (remote === "left" || remote === "right") previewSeek(remote === "left" ? -10 : 10);
        else if (remote === "confirm") commitSeek();
        return true;
      }
      if (!controls && !outroActive) {
        if (remote === "left" || remote === "right") { previewSeek(remote === "left" ? -10 : 10); return true; }
        if (remote === "down" || remote === "up") {
          if (meta?.repeat) return true;
          stepPart(remote === "down" ? 1 : -1, true);
          return true;
        }
        if (remote === "confirm") { showControls(); return true; }
      }
      if ((remote === "left" || remote === "right") && document.activeElement?.getAttribute("data-tv-focus") === "player:progress") {
        previewSeek(remote === "left" ? -10 : 10); return true;
      }
      if (!outroActive || controls) interact();
      return false;
    },
  });

  const partLabel = loaded?.parts.find(candidate => candidate.id === part)?.label || (content.kind === "post" ? tr("posts.videoParts") : tr("common.ep", part));
  const nextExists = loaded ? loaded.parts.findIndex(candidate => candidate.id === part) < loaded.parts.length - 1 : false;
  const seasonDetail = !blocked && onSeason ? loaded?.detail : undefined;
  const series = useTvSeasons(seasonDetail, sourceKey, foreground && (modal === "seasons" || (!nextExists && modal === "ended")), modal === "seasons");
  const nextSeason = !nextExists && seasonDetail ? series.next : undefined;
  const changeSeason = (target: TvContent) => {
    if (!onSeason || !currentSession(session) || target.id === content.id || preferences.blockReason(target.tags)) return;
    clearSeekTimer();
    persist(true);
    wanted.current = false;
    video.current?.pause();
    onSeason(target);
  };
  const hasDynamicQualities = qualityPlan.mode === "declared" || qualityPlan.mode === "hls";
  const hevcActive = Boolean(!hasDynamicQualities && loaded?.streams.hevc && quality === "hevc");
  const qualityBadgeLabel = hasDynamicQualities ? (qualityPlan.active?.label || "") : (hevcActive ? "HEVC" : "");
  const hasSkipBadge = content.kind === "video" && (skipIntroSecs > 0 || (autoNext && nextExists && skipOutroSecs > 0));

  const enhancementProp = useMemo(
    () => ({ enabled: pictureEnhancement, strength: "standard" as const }),
    [pictureEnhancement],
  );
  const loadedSerial = loaded?.serial ?? 0;
  const diagnosticContextProp = useMemo(
    () => ({ view: "tv_player", content_kind: content.kind, content_id: content.id, part, playback_session: loadedSerial }),
    [content.kind, content.id, part, loadedSerial],
  );

  const initialStartTime = pendingRestore.current > 1
    ? pendingRestore.current
    : (content.kind === "video" && skipIntroSecs > 0 ? skipIntroSecs : undefined);

  const danmakuEpisodes = useMemo(
    () => (loaded?.parts ?? []).map((p, idx) => ({
      ep_num: Number(p.id) || idx + 1,
      title: p.label,
      duration: 0,
      status: 1,
    })),
    [loaded?.parts],
  );
  const danmaku = useDanmakuSession({
    active: foreground && !blocked && content.kind === "video",
    sourceId: activeSource?.id ?? "",
    videoId: content.id,
    episodeNum: Number(part) || 1,
    episodes: danmakuEpisodes,
    videoTitle: item.title,
    playKey: session,
    playingKey: playing ? session : "",
    paused: !playing,
    hasNativeCap: Boolean(activeSource?.capabilities?.playback?.danmaku),
    playDanmaku: loaded?.streams.danmaku,
  });

  return (
    <section ref={playerRootRef} className="tv-player" data-tv-modal={`player:${key}`} aria-label={tr("tv.player", item.title)}>
      {keepSurfaceMounted && (
        <TvErrorBoundary name="tv-video-surface" inline resetKeys={[session]} onBack={exit}>
          <VideoSurface
            key={surfaceKey}
            ref={video}
            src={mediaSrc}
            fit={videoFit}
            preferDirect={preferDirect}
            preferFlv={preferFlv}
            active={foreground}
            autoPlay={wanted.current}
            rate={rate}
            initialStartTime={initialStartTime}
            initialStartKey={session}
            measurementKey={session}
            hlsLevel={activeHlsLevel}
            onHlsLevelsChange={setHlsLevels}
            pictureEnhancement={enhancementProp}
            diagnosticContext={diagnosticContextProp}
            danmaku={danmaku.canvasProps}
            className="tv-player-surface"
            onDuration={value => restore(session, value)}
            onTime={value => {
              if (!currentSession(session)) return;
              if (restoredSession.current !== session) { restore(session, video.current?.el()?.duration || 0); return; }
              const sec = finiteSeconds(value);
              clock.current.seconds = sec;
              clock.current.ready = true;
              playbackClock.publish(sec);
              if (Date.now() - lastSaved.current >= 5000) persist(false);
              if (
                playing && !waiting && !error && !blocked && foreground && content.kind === "video" && loaded
                && autoNext && nextExists && skipOutroSecs > 0
                && clock.current.duration > skipIntroSecs + skipOutroSecs + 15
                && value >= clock.current.duration - skipOutroSecs
                && outroSkippedSession.current !== session && endedSession.current !== session
              ) {
                outroSkippedSession.current = session;
                setOutroCountdown(5);
                return;
              }
              if (playing && !waiting && !error && !blocked && foreground && content.kind === "video" && loaded && nextExists && clock.current.duration > 0) {
                const tvSkipOutroEnabled = autoNext && skipOutroSecs > 0;
                const nextPart = loaded.parts[loaded.parts.findIndex(candidate => candidate.id === part) + 1];
                const nextCacheKey = nextPart ? `${sourceKey}:${key}:${preferences.revision}:${nextPart.id}` : "";
                const effectiveEnd = effectiveEpisodeEnd(clock.current.duration, skipOutroSecs, skipIntroSecs, tvSkipOutroEnabled);
                if (
                  nextPart
                  && shouldPrefetchNextUrl(sec, clock.current.duration, skipOutroSecs, skipIntroSecs, tvSkipOutroEnabled)
                  && (effectiveEnd > NEXT_EP_SHORT_DURATION_SECONDS || sec >= 3.5 || effectiveEnd - sec <= NEXT_EP_URL_LEAD_SECONDS)
                ) {
                  ensureNextPartPrefetched(session, nextPart.id, nextCacheKey);
                }
                if (
                  nextPart
                  && isCurrentPlaybackBufferedSmoothly()
                  && shouldPreheatNext(sec, clock.current.duration, skipOutroSecs, skipIntroSecs, tvSkipOutroEnabled)
                ) {
                  const cached = prefetched.current.get(nextCacheKey);
                  const freshCached = cached && Date.now() - cached.at < TV_PREFETCH_TTL_MS ? cached : undefined;
                  const nextUrl = freshCached
                    ? resolvePreferredStreamUrl({
                        qualities: freshCached.streams.qualities,
                        mainUrl: freshCached.streams.main,
                        hevcUrl: freshCached.streams.hevc,
                        preferHevc: quality === "hevc",
                        selectedQualityId,
                        hevcSupported: canDecodeHevc(),
                      })
                    : "";
                  const preferredHeight = parsePreferredQualityHeight(selectedQualityId);
                  const safeIntro = skipIntroSecs > 0 ? Math.floor(skipIntroSecs) : 0;
                  const preheatKey = nextUrl ? `${session}:${nextPart.id}:${nextUrl}:i${safeIntro}:q${preferredHeight ?? 0}` : "";
                  if (typeof AbortController === "function" && preheatKey && !preheated.current.has(preheatKey) && preheatFlight.current?.key !== preheatKey) {
                    cancelPreheat();
                    const controller = new AbortController();
                    preheatFlight.current = { key: preheatKey, controller };
                    void preheatHlsStart(nextUrl, controller.signal, preferDirect, { startTimeSec: safeIntro, preferredHeight }).finally(() => {
                      if (preheatFlight.current?.controller === controller) preheatFlight.current = null;
                      if (!controller.signal.aborted) rememberAttemptedKey(preheated.current, preheatKey);
                    });
                  }
                }
              }
            }}
            onPlaying={() => { if (currentSession(session)) { setPlaying(true); setWaiting(false); setErrorState(null); } }}
            onPause={() => { if (currentSession(session)) { setOutroCountdown(null); setPlaying(false); playbackClock.publish(clock.current.seconds); setControls(true); persist(true); } }}
            onWaiting={() => { if (currentSession(session)) { setWaiting(true); playbackClock.publish(clock.current.seconds); setControls(true); } }}
            onEnded={() => onEnded(session)}
            onError={message => {
              if (!currentSession(session)) return;
              const fallback = pickFallbackQuality(qualityPlan, failedQualityIds, { useTvLegacyMessage: true });
              if (fallback) {
                setFailedQualityIds(prev => (prev.includes(fallback.failed.id) ? prev : [...prev, fallback.failed.id]));
                if (qualityPlan.mode === "legacy") {
                  persist(true); pendingRestore.current = clock.current.seconds; restoredSession.current = "";
                  setErrorState(null); setPlaying(false); setWaiting(true); setQuality("main"); setSelectedQualityId(null);
                  setFallbackNotice(fallback.message);
                  persistPreferences({ rate, quality: "main" });
                } else if (fallback.fallback.kind === "hls-level") {
                  setErrorState(null);
                  setSelectedQualityId(fallback.fallback.id);
                  setFallbackNotice(fallback.message);
                  video.current?.retry();
                } else {
                  persist(true); pendingRestore.current = clock.current.seconds; restoredSession.current = "";
                  setErrorState(null); setPlaying(false); setWaiting(true);
                  setSelectedQualityId(fallback.fallback.id);
                  setFallbackNotice(fallback.message);
                }
                return;
              }
              const error = formatTvDisplayError(message, N_("tv.failedToLoadStreamUrlPlease"));
              if (error.needsSiteAccess) siteAccessFailure.current = { request, transport: transportEpoch.current };
              setFallbackNotice(""); setErrorState(error); setWaiting(false); setPlaying(false); setControls(false);
            }}
            onClick={showControls}
          />
        </TvErrorBoundary>
      )}
      {blocked ? (
        <div className="tv-player-message">
          <h1>{tr("account.contentBlocked")}</h1>
          <p role="status">{blocked}</p>
          <div data-tv-region="player-blocked">
            <button data-tv-focus="player:blocked-back" onClick={exit}>{tr("tv.backToDetails")}</button>
          </div>
        </div>
      ) : (
        <>
          {fallbackNotice && !error && outroCountdown === null && (
            <div className="tv-player-notice" role="status">{fallbackNotice}</div>
          )}
          {outroActive && (
            <div className="tv-player-outro-bar" role="status" data-tv-region="player-outro-skip">
              <span>{tr("tv.skippingOutroInSPressBack", outroCountdown)}</span>
              <button data-tv-focus="player:outro-cancel" onClick={() => { setOutroCountdown(null); interact(); }}>
                {tr("common.cancel")}
              </button>
              <button
                data-tv-focus="player:outro-next"
                onClick={() => { setOutroCountdown(null); onEnded(session, tr("player.skippedOutroPlayingNextEpisode")); }}
              >
                {tr("player.nextNow")}
              </button>
            </div>
          )}
          {waiting && !error && (
            <TvPlayerLoadingBadge active />
          )}
          {error && (
            <div className="tv-player-message" role="alert">
              <h2>{tr("tv.playbackInterrupted")}</h2>
              <p>{error}</p>
              <div className="tv-player-error-actions" data-tv-region="player-error">
                {errorNeedsSiteAccess && openLanCookieSync && (
                  <button
                    type="button"
                    className="tv-primary"
                    data-tv-focus="player:sync-cookies"
                    onClick={openLanCookieSync}
                  >
                    {tr("tv.syncCookiesFromPhoneOrPc")}
                  </button>
                )}
                <button type="button" data-tv-focus="player:retry" onClick={retryPlayback}>
                  {content.kind === "post" ? tr("tv.retrySegment") : tr("tv.retryEpisode")}
                </button>
                <button type="button" data-tv-focus="player:error-back" onClick={exit}>
                  {tr("tv.backToDetails")}
                </button>
              </div>
            </div>
          )}
          <div className="tv-player-controls" hidden={!controls || !!error}>
            <div className="tv-player-heading">
              <h1>{item.title}</h1>
              <span>{partLabel}</span>
              {(rate !== 1 || qualityBadgeLabel || hasSkipBadge || sleep.mode !== "off") && (
                <div className="tv-player-status-badges">
                  {rate !== 1 && <span className="tv-player-badge">{rate}×</span>}
                  {qualityBadgeLabel && <span className="tv-player-badge">{qualityBadgeLabel}</span>}
                  {sleep.mode !== "off" && (
                    <span className="tv-player-badge">
                      {tr("sleepTimer.title")} · {sleep.mode === "countdown" ? formatSleepRemaining(sleep.remainingMs) : tr("sleepTimer.afterEpisodeShort")}
                    </span>
                  )}
                  {hasSkipBadge && (
                    <span className="tv-player-skip-pill">
                      {skipIntroSecs > 0 && autoNext && nextExists && skipOutroSecs > 0
                        ? tr("tv.skipSS", skipIntroSecs, skipOutroSecs)
                        : skipIntroSecs > 0
                          ? tr("tv.skipIntroS", skipIntroSecs)
                          : tr("tv.skipOutroS", skipOutroSecs)}
                    </span>
                  )}
                </div>
              )}
            </div>
            {saveError && <p role="alert">{saveError}</p>}
            {preferenceError && <p role="alert">{preferenceError}</p>}
            <TvPlayerProgress
              playbackClock={playbackClock}
              duration={duration}
              seek={seek}
              active={controls && !error}
              progressFocused={progressFocused}
              seekHintDismissed={seekHintDismissed}
              onFocus={handleProgressFocus}
              onBlur={handleProgressBlur}
              onClick={handleProgressClick}
            />
            <div data-tv-region="player-controls" className="tv-player-control-row">
              <button data-tv-focus="player:play" data-tv-initial disabled={!loaded || !!error} onClick={toggle}>
                {playing ? <IconPause /> : <IconPlay />}
                <span>{playing ? tr("common.pause") : tr("common.play")}</span>
              </button>
              {nextExists && (
                <button data-tv-focus="player:next" disabled={!loaded || !!error} onClick={() => stepPart(1)}>
                  <IconNext />
                  <span>{content.kind === "post" ? tr("tv.nextSegment") : tr("feed.nextEpisode")}</span>
                </button>
              )}
              <button data-tv-focus="player:parts" disabled={!loaded?.parts.length} onClick={() => { setModal("parts"); interact(); }}>
                <IconEpisodes />
                <span>{content.kind === "post" ? tr("tv.segments2") : tr("common.episodes")}</span>
              </button>
              {seasonDetail && (
                <button data-tv-focus="player:seasons" onClick={() => {
                  resumeAfterSeasons.current = wanted.current;
                  if (wanted.current) pause();
                  setModal("seasons");
                }}>
                  <span>{tr("series.seasons")}</span>
                </button>
              )}
              <button data-tv-focus="player:options" onClick={() => { setModal("options"); interact(); }}>
                <IconOptions />
                <span>{tr("tv.options")}</span>
              </button>
              {content.kind === "video" && (
                <button data-tv-focus="player:danmaku" aria-pressed={danmaku.enabled} onClick={() => { setModal("danmaku"); interact(); }}>
                  <span>{tr("danmaku.title")}</span>
                </button>
              )}
              <button data-tv-focus="player:back" onClick={exit}>
                <IconBack />
                <span>{tr("common.back")}</span>
              </button>
            </div>
          </div>
        </>
      )}
      {modal === "seasons" && seasonDetail && (
        <TvSeasonModal
          series={series}
          currentId={content.id}
          onSeason={changeSeason}
          onClose={() => {
            setModal(null);
            if (resumeAfterSeasons.current && currentSession(session) && !error) play();
          }}
        />
      )}
      {modal === "parts" && !blocked && loaded && (
        <TvModal id="player-parts" title={content.kind === "post" ? tr("posts.videoParts") : tr("tv.selectEpisode")} onClose={() => setModal(null)}>
          <div data-tv-region="player-parts" data-tv-columns="4" className="tv-player-parts">
            {loaded.parts.map(candidate => (
              <button
                key={candidate.id}
                data-tv-focus={`player:part:${candidate.id}`}
                title={candidate.label}
                aria-pressed={part === candidate.id}
                onClick={() => { if (part === candidate.id) setModal(null); else changePart(candidate.id); }}
              >
                <span className="tv-part-title">{candidate.label}</span>
                {part === candidate.id && <small className="tv-part-current">{tr("tv.currentPlaying")}</small>}
              </button>
            ))}
          </div>
        </TvModal>
      )}
      {modal === "options" && !blocked && (
        <TvModal id="player-options" title={tr("tv.playbackOptions")} onClose={() => setModal(null)}>
          {preferenceError && (
            <div role="alert">
              <p>{preferenceError}</p>
              <div data-tv-region="player-preference-retry">
                <button data-tv-focus="player:preference-retry" onClick={() => persistPreferences({ rate, quality })}>
                  {tr("tv.retrySavingSettings")}
                </button>
              </div>
            </div>
          )}
          <h3 id="player-rate-heading">{tr("common.speed")}</h3>
          <div data-tv-region="player-rates" role="group" aria-labelledby="player-rate-heading" className="tv-player-options-row">
            {TV_PLAYBACK_RATES.map(value => (
              <button key={value} data-tv-focus={`player:rate:${value}`} aria-pressed={rate === value} onClick={() => changeRate(value)}>
                {value}×
              </button>
            ))}
          </div>
          <h3 id="player-quality-heading">{tr("tv.quality")}</h3>
          <div data-tv-region="player-quality" role="group" aria-labelledby="player-quality-heading" className="tv-player-options-row">
            {hasDynamicQualities ? (
              qualityPlan.options.map(option => (
                <button
                  key={option.id}
                  data-tv-focus={`player:quality:${option.id}`}
                  aria-pressed={qualityPlan.active?.id === option.id}
                  onClick={() => selectQualityOption(option)}
                >
                  {option.badge ? `${option.label} · ${option.badge}` : option.label}
                </button>
              ))
            ) : (
              <>
                <button data-tv-focus="player:quality:main" aria-pressed={quality === "main"} onClick={() => changeQuality("main")}>
                  {tr("tv.qualityStandard")}
                </button>
                <button data-tv-focus="player:quality:hevc" disabled={!loaded?.streams.hevc} aria-pressed={quality === "hevc"} onClick={() => changeQuality("hevc")}>
                  {tr("tv.qualityHevc")}
                </button>
              </>
            )}
          </div>
          <h3 id="player-fit-heading">{tr("feed.aspectFit")}</h3>
          <div data-tv-region="player-fit" role="group" aria-labelledby="player-fit-heading" className="tv-player-options-row">
            {VIDEO_FITS.map(value => (
              <button key={value} data-tv-focus={`player:fit:${value}`} aria-pressed={videoFit === value} onClick={() => setVideoFit(value)}>
                {videoFitLabel(value)}
              </button>
            ))}
          </div>
          <h3 id="player-sleep-heading">
            {tr("sleepTimer.title")}
            {sleep.mode !== "off"
              ? ` · ${sleep.mode === "countdown" ? formatSleepRemaining(sleep.remainingMs) : tr("sleepTimer.afterEpisode")}`
              : ""}
          </h3>
          <div data-tv-region="player-sleep" role="group" aria-labelledby="player-sleep-heading" className="tv-player-options-row">
            <button data-tv-focus="player:sleep:off" aria-pressed={sleep.mode === "off"} onClick={() => { clearSleepTimer(); interact(); }}>
              {tr("common.off")}
            </button>
            <button data-tv-focus="player:sleep:episode" aria-pressed={sleep.mode === "episode"} onClick={() => { setSleepTimerEndOfEpisode(); interact(); }}>
              {tr("sleepTimer.afterEpisode")}
            </button>
            {SLEEP_TIMER_PRESETS.map(mins => (
              <button
                key={mins}
                data-tv-focus={`player:sleep:${mins}`}
                aria-pressed={sleep.mode === "countdown" && sleep.durationMinutes === mins}
                onClick={() => { setSleepTimerMinutes(mins); interact(); }}
              >
                {tr("sleepTimer.minutes", mins)}
              </button>
            ))}
            {sleep.mode === "countdown" && (
              <button data-tv-focus="player:sleep:extend" onClick={() => { extendSleepTimer(15); interact(); }}>
                {tr("sleepTimer.extend15")}
              </button>
            )}
          </div>
          <div data-tv-region="player-options-actions" className="tv-player-options-row">
            <button data-tv-focus="player:favorite" aria-pressed={favorite} disabled={!loaded || favoritePending} onClick={() => void toggleFavorite()}>
              {favorite ? tr("account.unfavorite") : tr("tv.addFavorite")}
            </button>
            {activeSource && !isDemoOfflineSource(activeSource) && (
              <button data-tv-focus="player:handoff" disabled={!loaded} onClick={() => { setModal("handoff"); interact(); }}>
                {tr("lan.handoffTitle")}
              </button>
            )}
            <button data-tv-focus="player:detail" onClick={exit}>
              {tr("tv.backToDetails")}
            </button>
          </div>
          <p>{tr("tv.volumeIsControlledByYourTv")}</p>
        </TvModal>
      )}
      {modal === "ended" && !blocked && (
        <TvModal id="player-ended" title={nextExists ? tr("tv.episodeEnded") : tr("tv.playbackFinished")} onClose={() => setModal(null)}>
          {nextSeason && <p>{seasonLabel(nextSeason)}</p>}
          <div data-tv-region="player-ended" className="tv-player-options-row">
            {nextSeason && (
              <button data-tv-focus="player:ended-next-season" onClick={() => changeSeason(seasonContent(nextSeason))}>
                {tr("series.next")}
              </button>
            )}
            {nextExists && (
              <button data-tv-focus="player:ended-next" onClick={() => stepPart(1)}>
                {content.kind === "post" ? tr("tv.nextSegment") : tr("feed.nextEpisode")}
              </button>
            )}
            <button data-tv-focus="player:replay" onClick={replay}>{tr("tv.replay")}</button>
            <button data-tv-focus="player:ended-back" onClick={exit}>{tr("tv.backToDetails")}</button>
          </div>
        </TvModal>
      )}
      {modal === "danmaku" && !blocked && content.kind === "video" && (
        <TvDanmakuModal controller={danmaku} onClose={() => setModal(null)} />
      )}
      {modal === "handoff" && !blocked && activeSource && !isDemoOfflineSource(activeSource) && (
        <TvHandoffModal
          payload={{
            sourceId: activeSource.id,
            kind: content.kind,
            id: content.id,
            title: item.title,
            ep: content.kind === "video" ? Math.max(1, Number(part) || 1) : null,
            positionSecs: Math.floor(clock.current.seconds),
          }}
          onClose={() => setModal(null)}
          onSent={(peerName, sourceInstalled) => {
            const msg = sourceInstalled
              ? tr("lan.handoffSent", peerName)
              : `${tr("lan.handoffSent", peerName)} · ${tr("lan.handoffSourceMissing")}`;
            notifySyncNotice(msg);
          }}
        />
      )}
    </section>
  );
}
