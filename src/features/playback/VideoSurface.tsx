import { useCallback, useContext, useEffect, useLayoutEffect, useImperativeHandle, useRef, forwardRef, useState, type MutableRefObject } from "react";
import { createPortal } from "react-dom";
import type Hls from "hls.js";
import type { ErrorData, Events as HlsEvents, FragBufferedData, ManifestParsedData, MediaAttachingData } from "hls.js";
import { isIos, isLinuxWebKit, isMobile, isPictureEnhanceSupported, LOCAL, platform } from "../../shared/api/api";
import { PageCoveredContext } from "../../shared/model/pageVisibility";
import { clearDesktopVideoDimensions, reportDesktopVideoDimensions } from "../../shared/model/portraitDock";
import { connectNativeMedia, playbackSource, releaseMediaElement } from "./mediaTransport";
import { getBufferedAheadSeconds, registerActivePlaybackVideo } from "./nextEpisodePreheat";
import { flvErrorMessage, hlsErrorMessage, mediaErrorMessage } from "./mediaErrors";
import type { FlvPlayerHandle } from "./flvPlayer";
import { mediaHost, mediaResource, observeHls, playbackLogEnabled, registerHlsVersion, usePlayerDiagnostics } from "../../shared/diagnostics/playbackDiagnostics";
import { usePlaybackActivity } from "./usePlaybackActivity";
import { beginIosAudioPlaybackPrep, isIosAudioSessionPlaybackReady, syncIosWebAudioSession } from "./mediaSession";
import { isNativePipActive } from "./nativePip";
import { isAnyPipActive, subscribeAnyPip } from "./pip";
import { bindVideoWebPipEvents, isVideoInWebPip } from "./webPip";
import { useProxyPlaybackRecovery } from "./useProxyPlaybackRecovery";
import { createHlsRecovery, type HlsRecovery } from "./hlsRecovery";
import AmbientGlow, { isAmbientGlowSupported } from "./AmbientGlow";
import { superResolutionRequested, superResolutionVariant, type SuperResolutionVariant } from "./superResolutionRequest";
import type { PictureEnhancementSession } from "./PictureEnhancementCanvas";
import type {
  EnhanceStrength,
  SuperResolutionTestDeblock,
  SuperResolutionTestDetailGain,
  SuperResolutionTestFaceMask,
  SuperResolutionTestGrain,
  SuperResolutionTestPortraitContrast,
  SuperResolutionTestScale,
  Toast,
} from "../../shared/model/store";
import { disposeBalanceVolume, setBalanceVolume } from "./balanceVolume";
import type { HlsQualityLevel } from "./qualityPolicy";
import {
  consumeSleepTimerEpisodeEnd,
  getSleepTimerSnapshot,
  SLEEP_TIMER_FIRED_EVENT,
} from "../../shared/model/sleepTimer";
import { tr } from "../../shared/i18n";
import { DanmakuCanvas, type DanmakuCanvasProps } from "../danmaku/DanmakuCanvas";
import type { VideoFit } from "./videoFit";

export type { HlsQualityLevel } from "./qualityPolicy";

declare const __HGHUBX_HLS_WORKER_PATH__: string | undefined;

const OUTRO_COUNTDOWN_SECS = 5;
const SEEK_WAIT_PROGRESS_SECONDS = 0.05;
const VOLUME_EPSILON = 0.001;
const RATE_EPSILON = 0.001;
const IOS_AUDIO_TRANSITION_GUARD_MS = 800;
const PAUSE_STOP_LOAD_GRACE_MS = 6000;
const PAUSE_STOP_LOAD_MAX_MS = 12000;
const PAUSE_RESUME_BUFFER_SECS = 6;
const GAP_CONTROLLER_TICK_MS = 100;
const GAP_CONTROLLER_STEADY_TICK_MS = 500;
const GAP_STEADY_BUFFER_SECS = 4;
const STREAM_CONTROLLER_TICK_MS = 100;
const STREAM_CONTROLLER_EOS_MULTI_TICK_MS = 750;
const STALL_NUDGE_DELAY_MS = 2500;
const STALL_RECOVER_DELAY_MS = 3500;
const STALL_PROGRESS_RESET_SECS = 0.25;
const PROXY_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/;

function extractHlsProxyError(data: ErrorData): string {
  const net = data.networkDetails as
    | {
        getResponseHeader?: (name: string) => string | null;
        headers?: { get?: (name: string) => string | null };
      }
    | null
    | undefined;
  if (!net || typeof net !== "object") return "";
  try {
    const headerCode =
      (typeof net.getResponseHeader === "function"
        ? net.getResponseHeader("X-HG-Error-Code")
        : typeof net.headers?.get === "function"
          ? net.headers.get("X-HG-Error-Code")
          : null)?.trim() ?? "";
    if (PROXY_ERROR_CODE_RE.test(headerCode)) return headerCode;
  } catch {
    /* ignore unreadable networkDetails */
  }
  return "";
}

interface HlsTaskLoopLike {
  hasInterval?: () => boolean;
  setInterval?: (millis: number) => boolean;
  clearInterval?: () => boolean;
  clearNextTick?: () => boolean;
}

interface HlsGapControllerLike extends HlsTaskLoopLike {
  media?: HTMLMediaElement | null;
}

interface HlsStreamControllerLike extends HlsTaskLoopLike {
  state?: string;
  getLevelDetails?: () => { live?: boolean } | null | undefined;
}

const gapIntervalMsMap = new WeakMap<object, number>();
const streamIntervalMsMap = new WeakMap<object, number>();

function setHlsTaskLoopInterval(
  ctrl: HlsTaskLoopLike,
  targetMs: number,
  tracked: WeakMap<object, number>,
  defaultRunningMs: number,
): void {
  const running = ctrl.hasInterval ? ctrl.hasInterval() : false;
  if (targetMs <= 0) {
    if (!ctrl.hasInterval || running) {
      ctrl.clearInterval!();
    }
    ctrl.clearNextTick?.();
    tracked.set(ctrl, 0);
    return;
  }
  const current = running ? (tracked.get(ctrl) ?? defaultRunningMs) : 0;
  if (!running || current !== targetMs) {
    if (running) ctrl.clearInterval!();
    ctrl.setInterval!(targetMs);
    tracked.set(ctrl, targetMs);
  }
}

function getHlsGapController(hls: Hls | null): HlsGapControllerLike | null {
  if (!hls || typeof hls !== "object") return null;
  const candidate = (hls as unknown as { gapController?: unknown }).gapController;
  if (!candidate || typeof candidate !== "object") return null;
  const gap = candidate as HlsGapControllerLike;
  if (typeof gap.setInterval !== "function" || typeof gap.clearInterval !== "function") return null;
  return gap;
}

function getHlsStreamController(hls: Hls | null): HlsStreamControllerLike | null {
  if (!hls || typeof hls !== "object") return null;
  const candidate = (hls as unknown as { streamController?: unknown }).streamController;
  if (!candidate || typeof candidate !== "object") return null;
  const sc = candidate as HlsStreamControllerLike;
  if (typeof sc.setInterval !== "function" || typeof sc.clearInterval !== "function") return null;
  return sc;
}

function notifyRustPrefetchPause(hlsUrl: string): void {
  if (
    !hlsUrl
    || typeof window === "undefined"
    || !("__TAURI_INTERNALS__" in window)
    || typeof fetch !== "function"
    || !hlsUrl.startsWith(`${LOCAL}/hls?`)
  ) {
    return;
  }
  const pauseUrl = `${hlsUrl}${hlsUrl.includes("?") ? "&" : "?"}stop_prefetch=1`;
  void fetch(pauseUrl, { cache: "no-store" }).catch(() => {});
}
const IS_LOW_MEM_TV = import.meta.env.VITE_APP_EDITION === "tv"
  && (((typeof navigator !== "undefined" ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined) ?? 4) <= 2);
const HLS_CONFIG_KEY = `${platform}:${IS_LOW_MEM_TV ? 1 : 0}:${isMobile ? 1 : 0}`;

type HlsModule = typeof import("hls.js");
type HlsCtor = HlsModule["default"];
type CapLevelControllerCtor = HlsModule["CapLevelController"];
type MediaSourceCtor = { isTypeSupported?: (mime: string) => boolean };
type MseGlobal = typeof globalThis & {
  MediaSource?: MediaSourceCtor;
  ManagedMediaSource?: MediaSourceCtor;
  WebKitMediaSource?: MediaSourceCtor;
  SourceBuffer?: { prototype?: { appendBuffer?: unknown; remove?: unknown } };
  WebKitSourceBuffer?: { prototype?: { appendBuffer?: unknown; remove?: unknown } };
};

let cachedHlsCtor: HlsCtor | null = null;
let cachedCapLevelController: CapLevelControllerCtor | undefined;
let pendingHlsLoad: Promise<HlsCtor> | null = null;
let hlsWorkerDisabled = false;

function resolveHlsWorkerPath(): string | undefined {
  if (platform === "ios" || hlsWorkerDisabled) return undefined;
  const asset = typeof __HGHUBX_HLS_WORKER_PATH__ === "string" ? __HGHUBX_HLS_WORKER_PATH__ : "";
  if (!asset) return undefined;
  const base = import.meta.env.BASE_URL || "/";
  return `${base.endsWith("/") ? base : `${base}/`}${asset.replace(/^\/+/, "")}`;
}

const MIN_SEEDED_BANDWIDTH_BPS = 500_000;
const MAX_SEEDED_BANDWIDTH_BPS = 20_000_000;
let lastMeasuredBandwidthBps: number | null = null;
let bandwidthResetBound = false;

function resetSessionBandwidth(): void {
  lastMeasuredBandwidthBps = null;
}

function recordSessionBandwidth(bps: number): void {
  if (!Number.isFinite(bps) || bps <= 0) return;
  if (!bandwidthResetBound && typeof window !== "undefined") {
    bandwidthResetBound = true;
    window.addEventListener("hg:line-changed", resetSessionBandwidth);
    window.addEventListener("hg:proxy-changed", resetSessionBandwidth);
    window.addEventListener("hg:source-changed", resetSessionBandwidth);
  }
  lastMeasuredBandwidthBps = Math.max(
    MIN_SEEDED_BANDWIDTH_BPS,
    Math.min(MAX_SEEDED_BANDWIDTH_BPS, Math.round(bps)),
  );
}

function isTimeBuffered(v: HTMLVideoElement, target: number): boolean {
  const buffered = v.buffered;
  if (!buffered || buffered.length === 0) return false;
  const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
  for (let i = 0; i < buffered.length; i += 1) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (target >= start - 0.1 && (target <= end - 0.1 || (dur > 0 && end >= dur - 0.5 && target <= end + 0.1))) {
      return true;
    }
  }
  return false;
}

function isInFlightFragCovering(hls: Hls, target: number): boolean {
  const frag = hls.inFlightFragments?.main?.frag;
  if (!frag || !Number.isFinite(frag.start)) return false;
  const duration = Number.isFinite(frag.duration) ? frag.duration : 0;
  return target >= frag.start - 0.5 && target <= frag.start + duration + 0.5;
}

function createHlsConfig(startPosition: number) {
  const workerPath = resolveHlsWorkerPath();
  return {
    // 禁用从插播/内容引导 JSON 派生直连 URL 的可选功能。
    interstitialsController: undefined,
    contentSteeringController: undefined,
    enableInterstitialPlayback: false,
    // WKWebView 里 hls.js 的 worker 不稳，iOS 关掉；worker 异常时自动回退主线程。
    enableWorker: platform !== "ios" && !hlsWorkerDisabled,
    ...(workerPath ? { workerPath } : undefined),
    // Prefer standard MSE on macOS; hls.js handles MMS-only fallback and seek recovery.
    preferManagedMediaSource: false,
    lowLatencyMode: false,
    autoStartLoad: false,
    startFragPrefetch: true,
    capLevelToPlayerSize: true,
    ...(cachedCapLevelController ? { capLevelController: cachedCapLevelController } : undefined),
    ...(lastMeasuredBandwidthBps !== null ? { abrEwmaDefaultEstimate: lastMeasuredBandwidthBps } : undefined),
    startPosition,
    ...(IS_LOW_MEM_TV
      ? { maxBufferSize: 20_000_000, maxBufferLength: 12, maxMaxBufferLength: 20, backBufferLength: 6 }
      : {
          ...(isMobile ? { maxBufferSize: 30_000_000 } : undefined),
          maxBufferLength: isMobile ? 18 : 28,
          maxMaxBufferLength: isMobile ? 32 : 55,
          backBufferLength: isMobile ? 12 : 24,
        }),
    maxBufferHole: 0.5,
    nudgeOffset: 0.25,
    nudgeMaxRetry: 6,
    manifestLoadingTimeOut: 24000,
    manifestLoadingMaxRetry: 0,
    fragLoadingTimeOut: 25000,
    fragLoadingMaxRetry: 3,
    fragLoadingRetryDelay: 400,
  };
}

function clampVolume(vol: number): number {
  if (!Number.isFinite(vol)) return 1;
  return Math.max(0, Math.min(1, vol));
}

function setVideoVolume(v: HTMLVideoElement, target: number): void {
  const next = clampVolume(target);
  if (Math.abs(v.volume - next) > VOLUME_EPSILON) {
    v.volume = next;
  }
}

function setVideoPlaybackRate(v: HTMLVideoElement, target: number): void {
  if (!Number.isFinite(target) || target <= 0) return;
  if (Math.abs(v.playbackRate - target) > RATE_EPSILON) {
    v.playbackRate = target;
  }
}

function hasPauseResumeBuffer(video: HTMLVideoElement): boolean {
  if (video.ended) return true;
  const ahead = getBufferedAheadSeconds(video);
  if (ahead >= PAUSE_RESUME_BUFFER_SECS) return true;
  const d = video.duration;
  if (Number.isFinite(d) && d > 0) {
    const remaining = Math.max(0, d - video.currentTime);
    if (remaining <= 0.5 || ahead >= Math.max(0, remaining - 0.5)) return true;
  }
  return false;
}

/**
 * Replace hls.js's unconditional 1 Hz setInterval(getBoundingClientRect) poll with ResizeObserver
 * + play/visibility gating so paused/hidden players incur zero layout-poll wakeups while keeping
 * resize/fullscreen ABR capping immediate during active playback.
 */
function createResponsiveCapLevelController(
  Hls: HlsCtor,
  Base: CapLevelControllerCtor,
): CapLevelControllerCtor {
  return class ResponsiveCapLevelController extends Base {
    private hlsOwner: Hls | null = null;
    private mediaEl: HTMLVideoElement | null = null;
    private capping = false;
    private initialCapped = false;
    private resizeObserver: ResizeObserver | null = null;
    private fallbackTimer: number | undefined;
    private onLevelsUpdatedBound: () => void;
    private onMediaResumeBound: () => void;
    private onMediaIdleBound: () => void;
    private onWindowResizeBound: () => void;
    private onVisibilityChangeBound: () => void;

    constructor(hls: Hls) {
      super(hls);
      this.hlsOwner = hls;
      this.onLevelsUpdatedBound = () => {
        if (this.capping) this.detectPlayerSize();
      };
      this.onMediaResumeBound = () => {
        if (!this.capping) return;
        this.detectPlayerSize();
        this.syncFallbackTimer();
      };
      this.onMediaIdleBound = () => {
        this.clearFallbackTimer();
      };
      this.onWindowResizeBound = () => {
        if (this.capping) this.detectPlayerSize();
      };
      this.onVisibilityChangeBound = () => {
        if (!this.capping) return;
        if (typeof document !== "undefined" && document.hidden) {
          this.clearFallbackTimer();
        } else {
          this.detectPlayerSize();
          this.syncFallbackTimer();
        }
      };
      hls.on(Hls.Events.LEVELS_UPDATED, this.onLevelsUpdatedBound);
    }

    private clearFallbackTimer(): void {
      if (this.fallbackTimer !== undefined) {
        window.clearInterval(this.fallbackTimer);
        this.fallbackTimer = undefined;
      }
    }

    private syncFallbackTimer(): void {
      if (typeof ResizeObserver === "function") {
        this.clearFallbackTimer();
        return;
      }
      const media = this.mediaEl;
      const shouldPoll = this.capping
        && !!media
        && !media.paused
        && !media.ended
        && !(typeof document !== "undefined" && document.hidden);
      if (!shouldPoll) {
        this.clearFallbackTimer();
        return;
      }
      if (this.fallbackTimer === undefined) {
        this.fallbackTimer = window.setInterval(() => this.detectPlayerSize(), 1000);
      }
    }

    private detachObservers(): void {
      this.clearFallbackTimer();
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
      if (this.mediaEl) {
        this.mediaEl.removeEventListener("play", this.onMediaResumeBound);
        this.mediaEl.removeEventListener("playing", this.onMediaResumeBound);
        this.mediaEl.removeEventListener("seeking", this.onMediaResumeBound);
        this.mediaEl.removeEventListener("pause", this.onMediaIdleBound);
        this.mediaEl.removeEventListener("ended", this.onMediaIdleBound);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", this.onWindowResizeBound);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", this.onVisibilityChangeBound);
      }
    }

    private attachObservers(): void {
      this.detachObservers();
      const media = this.mediaEl;
      if (!this.capping || !media) return;
      media.addEventListener("play", this.onMediaResumeBound);
      media.addEventListener("playing", this.onMediaResumeBound);
      media.addEventListener("seeking", this.onMediaResumeBound);
      media.addEventListener("pause", this.onMediaIdleBound);
      media.addEventListener("ended", this.onMediaIdleBound);
      if (typeof window !== "undefined") {
        window.addEventListener("resize", this.onWindowResizeBound, { passive: true });
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", this.onVisibilityChangeBound);
      }
      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(() => {
          if (this.capping) this.detectPlayerSize();
        });
        ro.observe(media);
        this.resizeObserver = ro;
      } else {
        this.syncFallbackTimer();
      }
    }

    protected override onMediaAttaching(event: HlsEvents.MEDIA_ATTACHING, data: MediaAttachingData): void {
      this.detachObservers();
      this.mediaEl = data.media instanceof HTMLVideoElement ? data.media : null;
      super.onMediaAttaching(event, data);
      if (this.capping && this.mediaEl) {
        this.attachObservers();
        if (this.hlsOwner?.levels.length) this.detectPlayerSize();
      }
    }

    protected override onManifestParsed(event: HlsEvents.MANIFEST_PARSED, data: ManifestParsedData): void {
      // Reset capping on every manifest (including reused Hls.loadSource() transitions) and
      // immediately cap manifests that declare RESOLUTION= even when CODECS= is omitted,
      // so initial startLoad() selects the viewport-matched preheated variant instead of
      // downloading an oversized uncached variant before BUFFER_CODECS arrives.
      this.stopCapping();
      if (this.hlsOwner) this.hlsOwner.autoLevelCapping = -1;
      super.onManifestParsed(event, data);
      if (
        !this.capping
        && this.hlsOwner?.config.capLevelToPlayerSize
        && data.levels.some((level) => level.width > 0 && level.height > 0)
      ) {
        this.startCapping();
      }
    }

    protected override onMediaDetaching(): void {
      this.detachObservers();
      this.mediaEl = null;
      this.capping = false;
      this.initialCapped = false;
      super.onMediaDetaching();
    }

    override startCapping(): void {
      if (this.capping) return;
      this.capping = true;
      this.initialCapped = false;
      this.attachObservers();
      this.detectPlayerSize();
    }

    override stopCapping(): void {
      this.capping = false;
      this.initialCapped = false;
      this.detachObservers();
      super.stopCapping();
    }

    override detectPlayerSize(): void {
      if (!this.mediaEl) return;
      if (typeof document !== "undefined" && document.hidden) return;
      if (this.initialCapped && this.mediaEl.paused && !this.mediaEl.seeking) return;
      if (this.hlsOwner?.levels.length && this.mediaWidth > 0 && this.mediaHeight > 0) {
        this.initialCapped = true;
      }
      super.detectPlayerSize();
    }

    override destroy(): void {
      this.capping = false;
      this.initialCapped = false;
      this.detachObservers();
      if (this.hlsOwner) {
        this.hlsOwner.off(Hls.Events.LEVELS_UPDATED, this.onLevelsUpdatedBound);
        this.hlsOwner = null;
      }
      this.mediaEl = null;
      super.destroy();
    }
  };
}

function loadHls(): Promise<HlsCtor> {
  if (cachedHlsCtor) return Promise.resolve(cachedHlsCtor);
  if (!pendingHlsLoad) {
    pendingHlsLoad = import("hls.js").then(
      (module) => {
        const ctor = module.default;
        cachedHlsCtor = ctor;
        const baseCapLevelController =
          typeof module.CapLevelController === "function"
            ? module.CapLevelController
            : (ctor as unknown as { DefaultConfig?: { capLevelController?: CapLevelControllerCtor } }).DefaultConfig?.capLevelController;
        if (typeof baseCapLevelController === "function") {
          cachedCapLevelController = createResponsiveCapLevelController(ctor, baseCapLevelController);
        }
        if (ctor.version) registerHlsVersion(ctor.version);
        return ctor;
      },
      (error) => {
        pendingHlsLoad = null;
        throw error;
      },
    );
  }
  return pendingHlsLoad;
}

/** Synchronous MSE/MMS probe matching hls.js so native MP4 / iOS / Linux paths never load hls.js. */
function canUseHlsJs(): boolean {
  if (cachedHlsCtor) return cachedHlsCtor.isSupported();
  if (typeof globalThis === "undefined") return false;
  const g = globalThis as MseGlobal;
  const mediaSource = g.ManagedMediaSource || g.MediaSource || g.WebKitMediaSource;
  if (!mediaSource || typeof mediaSource.isTypeSupported !== "function") return false;
  const sourceBuffer = g.SourceBuffer || g.WebKitSourceBuffer;
  if (
    sourceBuffer &&
    (!sourceBuffer.prototype ||
      typeof sourceBuffer.prototype.appendBuffer !== "function" ||
      typeof sourceBuffer.prototype.remove !== "function")
  ) {
    return false;
  }
  return (
    ["avc1.42E01E,mp4a.40.2", "av01.0.01M.08", "vp09.00.50.08"].some((codec) =>
      mediaSource.isTypeSupported!(`video/mp4;codecs=${codec}`),
    ) ||
    ["mp4a.40.2", "fLaC"].some((codec) => mediaSource.isTypeSupported!(`audio/mp4;codecs=${codec}`))
  );
}

/** Warm the lazy hls.js chunk in parallel with initial playback API resolution. */
export function preloadHls(): void {
  if (canUseHlsJs()) void loadHls().catch(() => {});
}

type SuperResolutionComponent = typeof import("./SuperResolutionCanvas")["default"];
type PictureEnhancementComponent = typeof import("./PictureEnhancementCanvas")["default"];

function mapHlsLevels(hls: Hls): HlsQualityLevel[] {
  return hls.levels.map((level, index) => ({
    index,
    width: Number.isFinite(level.width) ? level.width : 0,
    height: Number.isFinite(level.height) ? level.height : 0,
    bitrate: Number.isFinite(level.bitrate) ? level.bitrate : 0,
    ...(level.name ? { name: level.name } : undefined),
    ...(level.videoCodec ? { videoCodec: level.videoCodec } : undefined),
    ...(level.audioCodec ? { audioCodec: level.audioCodec } : undefined),
  }));
}

export type VideoHandle = {
  el: () => HTMLVideoElement | null;
  play: (source?: string, automatic?: boolean) => void;
  retry: () => void;
  stash: (source?: string, playWanted?: boolean, taint?: boolean) => void;
  pause: (source?: string) => void;
  toggle: () => void;
  seek: (t: number, source?: string) => void;
  trace: (event: string, data?: Record<string, unknown>) => void;
  rate: (r: number) => void;
  mute: (m: boolean) => void;
  volume: (v: number) => void;
  isActive: () => boolean;
  isPlayWanted: () => boolean;
};

type Props = {
  src: string;
  preferDirect?: boolean;
  preferFlv?: boolean;
  poster?: string;
  autoPlay?: boolean;
  active?: boolean;
  backgroundPlay?: boolean;
  fadeIn?: boolean;
  videoElementRef?: MutableRefObject<HTMLVideoElement | null>;
  /** Report active desktop video natural dimensions to the portrait-dock controller. */
  reportPortraitDock?: boolean;
  measurementKey?: string;
  enhancementKey?: string;
  /** Stable logical stream key (e.g. Feed playKey) so refreshed signed URLs keep stashed position/intent. */
  streamKey?: string;
  diagnosticContext?: Record<string, unknown>;
  muted?: boolean;
  loop?: boolean;
  fit?: VideoFit;
  /** 换源后重新套用，避免切集时音量/倍速被浏览器重置 */
  volume?: number;
  rate?: number;
  /** Subtle color wash sampled from the current frame; requires a readable video source. */
  ambientGlow?: boolean;
  pictureEnhancement?: { enabled: boolean; strength?: EnhanceStrength };
  /** App-level volume leveling; the Settings toggle wires it into the Web Audio chain. */
  balanceVolume?: boolean;
  /** Settings-driven skip mode: `"intro"` for single/final episodes, `"both"` when a next episode exists. */
  skipTiming?: "intro" | "both";
  skipIntroSecs?: number;
  skipOutroSecs?: number;
  /** Scoped initial start position hint (history resume) to avoid fetching segment 0 on HLS. */
  initialStartTime?: number;
  initialStartKey?: string;
  initialStartDuration?: number;
  /** Optional HLS variant lock: `-1`/omitted = Auto ABR with viewport capping; `>= 0` = lock level & disable viewport capping. */
  hlsLevel?: number;
  /** Emitted on HLS `MANIFEST_PARSED` / `LEVELS_UPDATED`, and cleared with `[]` on source change/reset/suspend/native fallback. */
  onHlsLevelsChange?: (levels: HlsQualityLevel[]) => void;
  srTestOptions?: {
    scale?: SuperResolutionTestScale;
    detailGain?: SuperResolutionTestDetailGain;
    portraitContrast?: SuperResolutionTestPortraitContrast;
    deblock?: SuperResolutionTestDeblock;
    grain?: SuperResolutionTestGrain;
    faceMask?: SuperResolutionTestFaceMask;
  };
  danmaku?: DanmakuCanvasProps;
  onToast?: (msg: string, icon?: Toast["icon"], tag?: string) => void;
  onTime?: (t: number) => void;
  onDuration?: (d: number) => void;
  onSize?: (w: number, h: number, measurementKey: string) => boolean | void;
  onPlay?: () => void;
  onPlaying?: () => void;
  onPause?: () => void;
  onWaiting?: () => void;
  onSeekWaitResolved?: () => void;
  onSeeked?: () => void;
  onEnded?: () => void;
  onError?: (msg: string, nativeErrorCode?: number) => void;
  onClearError?: () => void;
  onClick?: () => void;
  className?: string;
};

/** 只负责「播」：hls.js + video 元素，控制条由外层渲染。 */
const VideoSurface = forwardRef<VideoHandle, Props>(function VideoSurface(
  {
    src, preferDirect = false, preferFlv = false, poster, autoPlay = true, active = true, backgroundPlay = false, fadeIn = true, videoElementRef,
    reportPortraitDock = false, measurementKey = src, enhancementKey, streamKey, diagnosticContext = {}, muted = false, loop = false, fit = "contain",
    volume = 1, rate = 1, ambientGlow = false, pictureEnhancement, balanceVolume = false,
    skipTiming, skipIntroSecs = 0, skipOutroSecs = 0, initialStartTime, initialStartKey, initialStartDuration,
    hlsLevel, onHlsLevelsChange,
    srTestOptions, danmaku, onToast,
    onTime, onDuration, onSize, onPlay, onPlaying, onPause, onWaiting, onSeekWaitResolved, onSeeked, onEnded, onError, onClearError, onClick, className = "",
  },
  ref,
) {
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoElementRefRef = useRef(videoElementRef);
  videoElementRefRef.current = videoElementRef;
  const initializedVideoNodeRef = useRef<HTMLVideoElement | null>(null);
  const latestSource = useRef(src); latestSource.current = src;
  const latestPreferDirectRef = useRef(preferDirect); latestPreferDirectRef.current = preferDirect;
  const latestPreferFlvRef = useRef(preferFlv); latestPreferFlvRef.current = preferFlv;
  const attachedSource = useRef<string | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const flvRef = useRef<FlvPlayerHandle | null>(null);
  const hlsPoolRef = useRef<{ hls: Hls; ctor: HlsCtor; video: HTMLVideoElement; configKey: string; tainted: boolean } | null>(null);
  const recoveryRef = useRef<HlsRecovery | null>(null);
  const nearEndFiredRef = useRef(false);
  const seekWaitRef = useRef<{ stream: typeof streamKey; position: number | null; advanced: boolean } | null>(null);
  const introHandledSrcRef = useRef("");
  const outroHandledSrcRef = useRef("");
  const resumingSrcRef = useRef(false);
  const startPlanRef = useRef<{ src: string; kind: "proxy" | "history" | "intro" | "none"; target: number; fallbackApplied: boolean } | null>(null);
  const initialStartRef = useRef({ time: initialStartTime, key: initialStartKey, duration: initialStartDuration });
  initialStartRef.current = { time: initialStartTime, key: initialStartKey, duration: initialStartDuration };
  const consumedStartKeyRef = useRef("");
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const hlsLevelRef = useRef(hlsLevel);
  hlsLevelRef.current = hlsLevel;
  const onHlsLevelsChangeRef = useRef(onHlsLevelsChange);
  onHlsLevelsChangeRef.current = onHlsLevelsChange;
  const lastLevelsSigRef = useRef("");
  const emitHlsLevels = useCallback((levels: HlsQualityLevel[]) => {
    const sig = levels.length
      ? levels.map((l) => `${l.index}:${l.width}x${l.height}:${l.bitrate}:${l.name ?? ""}`).join("|")
      : "";
    if (sig === lastLevelsSigRef.current) return;
    lastLevelsSigRef.current = sig;
    onHlsLevelsChangeRef.current?.(levels);
  }, []);
  const reportedSizeRef = useRef({ key: "", w: 0, h: 0 });
  const reportedDurationRef = useRef(0);
  const measurementRef = useRef({ key: measurementKey, onSize });
  measurementRef.current = { key: measurementKey, onSize };
  const portraitOwnerRef = useRef<symbol | null>(null);
  if (!portraitOwnerRef.current) portraitOwnerRef.current = Symbol("video-surface");
  const reportPortraitDockRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [outroCountdown, setOutroCountdown] = useState<number | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const pageCovered = useContext(PageCoveredContext);
  const [inPip, setInPip] = useState(() => isNativePipActive() && active);
  const [idleSuspended, setIdleSuspended] = useState(false);
  useEffect(() => {
    if (active || inPip) { setIdleSuspended(false); return; }
    const timer = window.setTimeout(() => setIdleSuspended(true), 20000);
    return () => window.clearTimeout(timer);
  }, [active, inPip]);

  const skipPrefsRef = useRef<{ intro: number; outro: number; mode?: "intro" | "both" }>({ intro: 0, outro: 0, mode: skipTiming });
  skipPrefsRef.current = { intro: skipIntroSecs, outro: skipOutroSecs, mode: skipTiming };
  const querySuperResolution = superResolutionRequested();
  const enhanceEnabled = pictureEnhancement?.enabled ?? false;
  const enhanceStrength: EnhanceStrength = pictureEnhancement?.strength ?? "standard";
  const effectiveEnhancementKey = enhancementKey ?? measurementKey;
  const enhancementSession = useRef<PictureEnhancementSession>({ key: effectiveEnhancementKey, enabled: enhanceEnabled, bypass: false });
  if (enhancementSession.current.key !== effectiveEnhancementKey || enhancementSession.current.enabled !== enhanceEnabled) {
    enhancementSession.current = { key: effectiveEnhancementKey, enabled: enhanceEnabled, bypass: false };
  }
  // WebKit hosts (Linux WebKitGTK, iOS/macOS WKWebView) have hardware <video>-to-WebGL texture sampling/sync limitations.
  const showEnhancement = enhanceEnabled && !querySuperResolution && isPictureEnhanceSupported();
  const [PictureEnhancementCanvas, setPictureEnhancementCanvas] = useState<PictureEnhancementComponent | null>(null);
  useEffect(() => {
    if (!active || !showEnhancement || PictureEnhancementCanvas) return;
    let cancelled = false;
    void import("./PictureEnhancementCanvas")
      .then(module => { if (!cancelled) setPictureEnhancementCanvas(() => module.default); })
      .catch(() => { /* The original video continues playing. */ });
    return () => { cancelled = true; };
  }, [active, showEnhancement, PictureEnhancementCanvas]);

  const srTestScale = srTestOptions?.scale ?? "auto";
  const srTestDetailGain = srTestOptions?.detailGain ?? 1;
  const srTestPortraitContrast = srTestOptions?.portraitContrast ?? 0;
  const srTestDeblock = srTestOptions?.deblock ?? 0;
  const srTestGrain = srTestOptions?.grain ?? 0;
  const srTestFaceMask = srTestOptions?.faceMask ?? 0;
  const activeSuperResolutionVariant: SuperResolutionVariant = superResolutionVariant();
  const [SuperResolutionCanvas, setSuperResolutionCanvas] = useState<SuperResolutionComponent | null>(null);
  useEffect(() => {
    if (!active || !querySuperResolution || SuperResolutionCanvas) return;
    let cancelled = false;
    /* A hidden ?sr= opt-in loads the overlay and its shader chunk on demand. */
    void import("./SuperResolutionCanvas")
      .then(module => { if (!cancelled) setSuperResolutionCanvas(() => module.default); })
      .catch(() => { /* Native <video> remains the fallback. */ });
    return () => { cancelled = true; };
  }, [active, querySuperResolution, SuperResolutionCanvas]);
  const { trace, requestSeek } = usePlayerDiagnostics(videoRef, hlsRef, { ...diagnosticContext, active, sourceUrl: src }, platform === "ios");
  const traceRef = useRef(trace);
  traceRef.current = trace;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const bindVideoRef = useCallback((node: HTMLVideoElement | null) => {
    videoRef.current = node;
    if (videoElementRefRef.current) videoElementRefRef.current.current = node;
    if (node && initializedVideoNodeRef.current !== node) {
      initializedVideoNodeRef.current = node;
      if (node.muted !== mutedRef.current) node.muted = mutedRef.current;
    }
  }, []);
  const backgroundPlayRef = useRef(backgroundPlay);
  backgroundPlayRef.current = backgroundPlay;
  const muteSyncSeqRef = useRef(0);
  const playPrepSeqRef = useRef(0);
  const pendingMutedRef = useRef<boolean | null>(null);
  const pendingMutedFinishRef = useRef<((invalidateDigest?: boolean) => void) | null>(null);
  const muteGuardUntilRef = useRef(0);
  const muteGuardRetriesRef = useRef(0);
  const armIosAudioGuard = useCallback(() => {
    if (!isIos) return;
    muteGuardUntilRef.current = (typeof performance !== "undefined" ? performance.now() : Date.now()) + IOS_AUDIO_TRANSITION_GUARD_MS;
    muteGuardRetriesRef.current = 0;
  }, []);
  const prepareUnmutedPlay = useCallback(
    (video: HTMLVideoElement, _source: string, isStillCurrent: () => boolean): Promise<void> | void => {
      if (!isIos) return;
      // Muted playback (or an in-flight mute -> unmute transition that clears video.muted and resumes
      // on its own) does not need exclusive AVAudioSession pre-activation before video.play().
      if (mutedRef.current || video.muted || pendingMutedRef.current !== null || video.volume <= VOLUME_EPSILON) {
        return;
      }
      // If no transport is attached yet (e.g. manual click while media_http_origin is resolving),
      // let video.play() execute synchronously to record intent; native_autoplay/manifest_autoplay
      // will pre-activate once media attaches.
      const hasAttachedMedia = Boolean(hlsRef.current || video.currentSrc || video.getAttribute("src"));
      if (!hasAttachedMedia) return;
      if (!video.paused && !video.ended && isIosAudioSessionPlaybackReady(backgroundPlayRef.current)) {
        syncIosWebAudioSession(false);
        return;
      }
      armIosAudioGuard();
      const seq = ++playPrepSeqRef.current;
      const prep = beginIosAudioPlaybackPrep(backgroundPlayRef.current, true, video.readyState < 3);
      return prep.done.then(() => {
        const stillValid = playPrepSeqRef.current === seq
          && videoRef.current === video
          && !mutedRef.current
          && !video.muted
          && isStillCurrent();
        prep.finish(!stillValid);
        if (stillValid) {
          armIosAudioGuard();
        }
      });
    },
    [armIosAudioGuard],
  );
  const activity = usePlaybackActivity(videoRef, hlsRef, { active, autoPlay, src, trace, backgroundPlay, beforePlay: prepareUnmutedPlay });
  const activityRef = useRef(activity);
  activityRef.current = activity;
  useEffect(() => {
    const onSleepFired = () => {
      setOutroCountdown(null);
      activityRef.current.pause("sleep_timer");
      flvRef.current?.pauseStream();
      const hls = hlsRef.current;
      if (hls?.levels.length) {
        try { hls.stopLoad(); } catch { /* ignore */ }
      }
    };
    window.addEventListener(SLEEP_TIMER_FIRED_EVENT, onSleepFired);
    return () => window.removeEventListener(SLEEP_TIMER_FIRED_EVENT, onSleepFired);
  }, []);
  const effectiveIdleSuspended = idleSuspended && !active;
  const suspendReason = pageCovered
    ? "page_covered"
    : activity.backgroundSuspended
      ? "page_hidden"
      : effectiveIdleSuspended
        ? "page_idle"
        : null;
  const suspended = suspendReason !== null && !inPip;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  reportPortraitDockRef.current = Boolean(reportPortraitDock && active && !suspended);
  const suspendReasonRef = useRef(suspendReason);
  suspendReasonRef.current = suspendReason;
  const pauseStopTimerRef = useRef<number | undefined>(undefined);
  const pauseStopHardTimerRef = useRef<number | undefined>(undefined);
  const pauseStopGraceElapsedRef = useRef(false);
  const stoppedByPauseRef = useRef(false);
  const recoveryPendingRef = useRef(false);
  const activeHlsRouteRef = useRef("");
  const stallTimerRef = useRef<number | undefined>(undefined);
  const stallAnchorTimeRef = useRef(0);
  const stallStepRef = useRef<0 | 1 | 2>(0);
  const selfNudgeUntilRef = useRef(0);
  const resumedFromHiddenRef = useRef(false);
  const prevHiddenRef = useRef(activity.hidden);
  const armStallWatchdogRef = useRef<(video?: HTMLVideoElement | null, delayOverride?: number, allowWhileSeeking?: boolean, anchorOverride?: number) => void>(() => {});
  const clearStallWatchdog = useCallback((resetStep = false) => {
    if (stallTimerRef.current !== undefined) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = undefined;
    }
    if (resetStep) stallStepRef.current = 0;
  }, []);
  const syncGapController = useCallback((targetHls?: Hls | null, targetVideo?: HTMLVideoElement | null, forceStop = false, forceFast = false) => {
    const hls = targetHls ?? hlsRef.current;
    const v = targetVideo ?? videoRef.current;
    const gap = getHlsGapController(hls);
    if (!gap) return;
    const attached = Boolean(!forceStop && v && hls && hls.media === v && (gap.media === undefined || gap.media === v));
    const shouldRun = attached
      && !suspendedRef.current
      && activityRef.current.isActive()
      && ((!v!.paused && !v!.ended) || v!.seeking);
    try {
      if (shouldRun) {
        const isSteady = !forceFast
          && v!.readyState >= 3
          && !v!.seeking
          && v!.buffered.length === 1
          && getBufferedAheadSeconds(v!) >= GAP_STEADY_BUFFER_SECS;
        setHlsTaskLoopInterval(
          gap,
          isSteady ? GAP_CONTROLLER_STEADY_TICK_MS : GAP_CONTROLLER_TICK_MS,
          gapIntervalMsMap,
          GAP_CONTROLLER_TICK_MS,
        );
      } else {
        setHlsTaskLoopInterval(gap, 0, gapIntervalMsMap, GAP_CONTROLLER_TICK_MS);
      }
    } catch { /* Guard defensively against internal hls.js version changes. */ }
  }, []);
  const syncStreamController = useCallback((targetHls?: Hls | null, mode: "normal" | "eos" = "normal") => {
    const hls = targetHls ?? hlsRef.current;
    const sc = getHlsStreamController(hls);
    if (!hls || !sc) return;
    try {
      if (mode === "normal") {
        if (hls.loadingEnabled && sc.state !== "STOPPED") {
          setHlsTaskLoopInterval(sc, STREAM_CONTROLLER_TICK_MS, streamIntervalMsMap, STREAM_CONTROLLER_TICK_MS);
        } else {
          streamIntervalMsMap.delete(sc);
        }
        return;
      }
      const v = videoRef.current;
      if (!hls.loadingEnabled || recoveryPendingRef.current || v?.seeking) return;
      const details = sc.getLevelDetails?.()
        ?? hls.levels[hls.loadLevel]?.details
        ?? hls.levels[hls.currentLevel]?.details;
      if (!details || details.live) return;
      const targetMs = hls.levels.length > 1 ? STREAM_CONTROLLER_EOS_MULTI_TICK_MS : 0;
      setHlsTaskLoopInterval(sc, targetMs, streamIntervalMsMap, STREAM_CONTROLLER_TICK_MS);
    } catch { /* Guard defensively against internal hls.js version changes. */ }
  }, []);
  const applyHlsLevel = useCallback((hls: Hls | null, level: number | undefined, beforeStartLoad = false) => {
    if (!hls || !hls.levels.length) return;
    const locked = typeof level === "number" && Number.isInteger(level) && level >= 0 && level < hls.levels.length;
    const target = locked ? level : -1;
    try {
      if (locked) {
        if (hls.capLevelToPlayerSize) hls.capLevelToPlayerSize = false;
        if (hls.autoLevelCapping !== -1) hls.autoLevelCapping = -1;
        if (hls.manualLevel !== target) {
          if (beforeStartLoad) hls.loadLevel = target;
          else if (!hls.hasEnoughToStart) hls.currentLevel = target;
          else hls.nextLevel = target;
          syncStreamController(hls, "normal");
          traceRef.current("hls.level_change", { level: target, cap_to_size: false });
        }
      } else {
        let changed = false;
        if (hls.manualLevel !== -1) {
          if (beforeStartLoad) hls.loadLevel = -1;
          else if (!hls.hasEnoughToStart) hls.currentLevel = -1;
          else hls.nextLevel = -1;
          changed = true;
        }
        if (!hls.capLevelToPlayerSize) {
          hls.capLevelToPlayerSize = true;
          changed = true;
        }
        if (changed) {
          syncStreamController(hls, "normal");
          traceRef.current("hls.level_change", { level: -1, cap_to_size: true });
        }
      }
    } catch { /* Guard defensively against internal hls.js state transitions. */ }
  }, [syncStreamController]);
  const ratePropRef = useRef(rate);
  const rateRef = useRef(rate);
  const restoredRateRef = useRef<number | null>(null);
  if (ratePropRef.current !== rate) {
    ratePropRef.current = rate;
    rateRef.current = rate;
    restoredRateRef.current = null;
  }
  const clearPauseStopTimers = useCallback(() => {
    if (pauseStopTimerRef.current !== undefined) {
      window.clearTimeout(pauseStopTimerRef.current);
      pauseStopTimerRef.current = undefined;
    }
    if (pauseStopHardTimerRef.current !== undefined) {
      window.clearTimeout(pauseStopHardTimerRef.current);
      pauseStopHardTimerRef.current = undefined;
    }
    pauseStopGraceElapsedRef.current = false;
  }, []);
  const maybeStopLoadForPause = useCallback((reason: string) => {
    const hls = hlsRef.current;
    const v = videoRef.current;
    if (
      !hls || !v
      || !hls.levels.length || !hls.loadingEnabled
      || !v.paused || v.seeking
      || recoveryPendingRef.current
      || suspendedRef.current
      || !activityRef.current.isActive()
    ) {
      clearPauseStopTimers();
      return;
    }
    clearPauseStopTimers();
    stoppedByPauseRef.current = true;
    hls.stopLoad();
    const sc = getHlsStreamController(hls);
    if (sc) streamIntervalMsMap.delete(sc);
    notifyRustPrefetchPause(activeHlsRouteRef.current);
    traceRef.current("hls.pause_stop_load", { reason, buffered_ahead: Number(getBufferedAheadSeconds(v).toFixed(2)) });
  }, [clearPauseStopTimers]);
  const schedulePauseStop = useCallback(() => {
    const hls = hlsRef.current;
    const v = videoRef.current;
    if (
      !hls || !v
      || !hls.levels.length || !hls.loadingEnabled
      || !v.paused || v.seeking
      || recoveryPendingRef.current
      || suspendedRef.current
      || !activityRef.current.isActive()
    ) return;
    if (pauseStopTimerRef.current !== undefined || pauseStopHardTimerRef.current !== undefined) return;
    pauseStopGraceElapsedRef.current = false;
    pauseStopTimerRef.current = window.setTimeout(() => {
      pauseStopTimerRef.current = undefined;
      const curHls = hlsRef.current;
      const curV = videoRef.current;
      if (
        curHls !== hls || !curV
        || !curHls.levels.length || !curHls.loadingEnabled
        || !curV.paused || curV.seeking
        || recoveryPendingRef.current
        || suspendedRef.current
        || !activityRef.current.isActive()
      ) {
        clearPauseStopTimers();
        return;
      }
      pauseStopGraceElapsedRef.current = true;
      if (hasPauseResumeBuffer(curV)) {
        maybeStopLoadForPause("grace_buffered");
      }
    }, PAUSE_STOP_LOAD_GRACE_MS);
    pauseStopHardTimerRef.current = window.setTimeout(() => {
      pauseStopHardTimerRef.current = undefined;
      if (hlsRef.current !== hls) return;
      maybeStopLoadForPause("max_grace");
    }, PAUSE_STOP_LOAD_MAX_MS);
  }, [clearPauseStopTimers, maybeStopLoadForPause]);
  const resumeLoadFromPause = useCallback((targetTime?: number) => {
    clearPauseStopTimers();
    const wasStoppedByPause = stoppedByPauseRef.current;
    stoppedByPauseRef.current = false;
    const hls = hlsRef.current;
    const v = videoRef.current;
    if (
      !hls || !v
      || !hls.levels.length || hls.loadingEnabled
      || recoveryPendingRef.current
      || suspendedRef.current
      || !activityRef.current.isActive()
    ) return;
    if (!wasStoppedByPause && targetTime === undefined && v.paused) return;
    const target = targetTime !== undefined && Number.isFinite(targetTime)
      ? targetTime
      : (v.currentTime > 0 ? v.currentTime : (hls.config.startPosition >= 0 ? hls.config.startPosition : -1));
    try {
      hls.startLoad(target);
      syncStreamController(hls, "normal");
      traceRef.current("hls.pause_resume_load", { target });
    } catch { /* ignore */ }
  }, [clearPauseStopTimers, syncStreamController]);
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !activity.active || suspended) return;
    return registerActivePlaybackVideo(v);
  }, [activity.active, suspended, src]);
  const applyMuted = (nextMuted: boolean) => {
    const v = videoRef.current;
    if (!v) return;
    if (!isIos) {
      pendingMutedRef.current = null;
      if (v.muted !== nextMuted) v.muted = nextMuted;
      return;
    }
    if (pendingMutedRef.current === nextMuted) return;
    const isSlideActive = activityRef.current.isActive();
    const hadPending = pendingMutedRef.current !== null;
    const wasMuted = v.muted;
    const livePlaying = !v.paused && !v.ended && isSlideActive && activityRef.current.isPlayWanted();
    if (nextMuted === wasMuted && !hadPending) {
      if (!nextMuted && livePlaying) syncIosWebAudioSession(false);
      return;
    }
    const seq = ++muteSyncSeqRef.current;
    const cancelPendingMutedPrep = (invalidateDigest: boolean) => {
      const finish = pendingMutedFinishRef.current;
      pendingMutedFinishRef.current = null;
      finish?.(invalidateDigest);
    };
    const armMuteGuard = () => {
      if (!livePlaying) return;
      armIosAudioGuard();
    };
    if (nextMuted) {
      pendingMutedRef.current = null;
      if (hadPending) cancelPendingMutedPrep(true);
      armMuteGuard();
      v.muted = true;
      if (isSlideActive) syncIosWebAudioSession(true);
      return;
    }
    if (!livePlaying) {
      pendingMutedRef.current = null;
      if (hadPending) cancelPendingMutedPrep(true);
      if (isSlideActive) syncIosWebAudioSession(false);
      v.muted = false;
      return;
    }
    // iOS unmute while actively playing: switch AVAudioSession from Ambient/Inactive to
    // exclusive Playback BEFORE clearing video.muted so WebKit.GPU does not collide or pause.
    cancelPendingMutedPrep(false);
    pendingMutedRef.current = false;
    armMuteGuard();
    const prep = beginIosAudioPlaybackPrep(backgroundPlayRef.current, true, v.readyState < 3);
    pendingMutedFinishRef.current = prep.finish;
    void prep.done.then(() => {
      if (muteSyncSeqRef.current !== seq) {
        prep.finish(true);
        return;
      }
      pendingMutedRef.current = null;
      if (pendingMutedFinishRef.current === prep.finish) {
        pendingMutedFinishRef.current = null;
      }
      const cur = videoRef.current;
      if (!cur || cur !== v) {
        prep.finish(true);
        return;
      }
      armIosAudioGuard();
      cur.muted = false;
      prep.finish(false);
      if (
        cur.paused
        && !cur.ended
        && activityRef.current.isActive()
        && activityRef.current.isPlayWanted()
        && !(typeof document !== "undefined" && document.hidden)
      ) {
        trace("ios.unmute_resume", { phase: "post_prepare" });
        const p = cur.play();
        if (p && p.catch) p.catch(() => {});
      }
    });
  };
  const applyMutedRef = useRef(applyMuted);
  applyMutedRef.current = applyMuted;
  useEffect(() => () => {
    muteSyncSeqRef.current += 1;
    playPrepSeqRef.current += 1;
    if (pendingMutedRef.current !== null) {
      pendingMutedRef.current = null;
    }
    const finish = pendingMutedFinishRef.current;
    pendingMutedFinishRef.current = null;
    finish?.(true);
    muteGuardUntilRef.current = 0;
  }, []);
  const proxyRecovery = useProxyPlaybackRecovery(videoRef, src, activity, trace, streamKey);
  const proxyRecoveryRef = useRef(proxyRecovery);
  proxyRecoveryRef.current = proxyRecovery;
  const latestRevisionRef = useRef(proxyRecovery.revision);
  latestRevisionRef.current = proxyRecovery.revision;

  const armStallWatchdog = useCallback((video?: HTMLVideoElement | null, delayOverride?: number, allowWhileSeeking = false, anchorOverride?: number) => {
    const v = video ?? videoRef.current;
    if (
      !v
      || v.paused
      || (!allowWhileSeeking && v.seeking)
      || v.ended
      || suspendedRef.current
      || !activityRef.current.isActive()
      || !activityRef.current.isPlayWanted()
      || recoveryPendingRef.current
      || stallStepRef.current >= 2
      || stallTimerRef.current !== undefined
    ) {
      return;
    }
    stallAnchorTimeRef.current = anchorOverride ?? (Number.isFinite(v.currentTime) ? v.currentTime : 0);
    const delay = delayOverride ?? (stallStepRef.current === 0 ? STALL_NUDGE_DELAY_MS : STALL_RECOVER_DELAY_MS);
    stallTimerRef.current = window.setTimeout(() => {
      stallTimerRef.current = undefined;
      const curV = videoRef.current;
      const hls = hlsRef.current;
      if (
        !curV
        || curV.paused
        || (stallStepRef.current === 0 && curV.seeking)
        || curV.ended
        || suspendedRef.current
        || !activityRef.current.isActive()
        || !activityRef.current.isPlayWanted()
        || recoveryPendingRef.current
      ) {
        return;
      }
      if (curV.currentTime - stallAnchorTimeRef.current >= STALL_PROGRESS_RESET_SECS) {
        stallStepRef.current = 0;
        resumedFromHiddenRef.current = false;
        return;
      }
      syncStreamController(hls, "normal");
      syncGapController(hls, curV, false, true);
      const bufferedAhead = getBufferedAheadSeconds(curV);
      if (stallStepRef.current === 0) {
        if (bufferedAhead >= 0.5) {
          stallStepRef.current = 1;
          const dur = Number.isFinite(curV.duration) && curV.duration > 0 ? curV.duration : Infinity;
          const nudge = Math.min(dur - 0.1, Math.max(0, curV.currentTime + 0.05));
          selfNudgeUntilRef.current = Date.now() + 800;
          try { curV.currentTime = nudge; } catch { /* ignore */ }
          stallAnchorTimeRef.current = nudge;
          if (hls?.levels.length && !hls.loadingEnabled) {
            try {
              hls.startLoad(nudge);
              syncStreamController(hls, "normal");
            } catch { /* ignore */ }
          }
          traceRef.current("playback.stall_nudge", {
            kind: "buffered_seek_nudge",
            buffered_ahead: Number(bufferedAhead.toFixed(2)),
            target: Number(nudge.toFixed(2)),
          });
          armStallWatchdogRef.current(curV, STALL_RECOVER_DELAY_MS, true, nudge);
        } else if (hls?.levels.length && (!hls.loadingEnabled || !hls.inFlightFragments?.main?.frag)) {
          stallStepRef.current = 1;
          const target = curV.currentTime > 0 ? curV.currentTime : (hls.config.startPosition >= 0 ? hls.config.startPosition : -1);
          try {
            hls.stopLoad();
            hls.startLoad(target);
            syncStreamController(hls, "normal");
          } catch { /* ignore */ }
          traceRef.current("playback.stall_nudge", {
            kind: "hls_kick_load",
            target: Number(Math.max(0, target).toFixed(2)),
          });
          armStallWatchdogRef.current(curV, STALL_RECOVER_DELAY_MS, true, curV.currentTime);
        } else if (!hls && curV.networkState === HTMLMediaElement.NETWORK_IDLE) {
          stallStepRef.current = 1;
          selfNudgeUntilRef.current = Date.now() + 800;
          try { curV.currentTime = curV.currentTime; } catch { /* ignore */ }
          traceRef.current("playback.stall_nudge", {
            kind: "native_idle_nudge",
            time: Number(curV.currentTime.toFixed(2)),
          });
          armStallWatchdogRef.current(curV, STALL_RECOVER_DELAY_MS, true, curV.currentTime);
        }
      } else if (stallStepRef.current === 1) {
        stallStepRef.current = 2;
        resumedFromHiddenRef.current = false;
        if (hls?.levels.length && bufferedAhead >= 0.5) {
          traceRef.current("playback.stall_recover", {
            kind: "hls_media_recover",
            buffered_ahead: Number(bufferedAhead.toFixed(2)),
          });
          try {
            hls.recoverMediaError();
            hls.startLoad(curV.currentTime || 0);
            syncStreamController(hls, "normal");
            activityRef.current.play("stall_recovery", true);
          } catch { /* ignore */ }
        } else if (!hls && (bufferedAhead >= 0.5 || curV.networkState === HTMLMediaElement.NETWORK_IDLE)) {
          traceRef.current("playback.stall_recover", {
            kind: "native_proxy_retry",
            buffered_ahead: Number(bufferedAhead.toFixed(2)),
          });
          proxyRecoveryRef.current.retry("stall_recovery", true);
        }
      }
    }, delay);
  }, [syncStreamController, syncGapController]);
  armStallWatchdogRef.current = armStallWatchdog;

  useEffect(() => {
    if (prevHiddenRef.current && !activity.hidden) {
      resumedFromHiddenRef.current = true;
    } else if (activity.hidden) {
      clearStallWatchdog(true);
    }
    prevHiddenRef.current = activity.hidden;
  }, [activity.hidden, clearStallWatchdog]);

  useEffect(() => {
    if (suspended || !activity.active) {
      clearStallWatchdog(true);
    }
  }, [suspended, activity.active, clearStallWatchdog]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const syncPip = () => setInPip(isVideoInWebPip(v) || (isNativePipActive() && active));
    const unbindWebPip = bindVideoWebPipEvents(v, syncPip);
    const unsubAnyPip = subscribeAnyPip(syncPip);
    syncPip();
    return () => {
      unbindWebPip();
      unsubAnyPip();
    };
  }, [active]);

  const reportSize = (v: HTMLVideoElement | null) => {
    if (!v || v !== videoRef.current || attachedSource.current !== latestSource.current || v.readyState < 1) return;
    const w = v.videoWidth || 0;
    const h = v.videoHeight || 0;
    const current = measurementRef.current;
    if (w > 0 && h > 0 && (current.key !== reportedSizeRef.current.key || w !== reportedSizeRef.current.w || h !== reportedSizeRef.current.h)) {
      // A parent may reject an event during an item transition. Keep it eligible
      // for the next metadata/resize event instead of losing the size forever.
      if (current.onSize?.(w, h, current.key) !== false) {
        reportedSizeRef.current = { key: current.key, w, h };
        if (reportPortraitDockRef.current && portraitOwnerRef.current) {
          reportDesktopVideoDimensions(w, h, portraitOwnerRef.current);
        }
      }
    }
  };

  useEffect(() => {
    const owner = portraitOwnerRef.current;
    if (!owner) return undefined;
    if (!reportPortraitDock || !active || suspended || !src) {
      clearDesktopVideoDimensions(owner);
      return undefined;
    }
    const v = videoRef.current;
    if (v && attachedSource.current === latestSource.current && v.readyState >= 1 && v.videoWidth > 0 && v.videoHeight > 0) {
      reportDesktopVideoDimensions(v.videoWidth, v.videoHeight, owner);
    }
    return () => clearDesktopVideoDimensions(owner);
  }, [reportPortraitDock, active, suspended, src]);

  useLayoutEffect(() => {
    // Re-emit existing metadata when the same source becomes current again.
    // A newly selected source is ignored until its transport has been attached.
    reportedSizeRef.current = { key: "", w: 0, h: 0 };
    reportSize(videoRef.current);
  }, [measurementKey, src, active]);

  useImperativeHandle(ref, () => ({
    el: () => videoRef.current,
    play: (source = "handle", automatic = false) => {
      activity.play(source, automatic);
      if (activity.isPlayWanted()) flvRef.current?.resumeStream();
    },
    retry: () => { if (activity.isActive()) proxyRecovery.retry("manual", true); },
    stash: (source = "stream_refresh", playWanted?: boolean, taint = false) => {
      if (taint && hlsPoolRef.current) hlsPoolRef.current.tainted = true;
      proxyRecovery.stash(source, playWanted);
    },
    pause: (source?: string) => {
      activity.pause(source);
      flvRef.current?.pauseStream();
    },
    toggle: () => {
      const v = videoRef.current;
      if (!v) return;
      trace("toggle.request");
      if (v.paused) {
        activity.play("toggle");
        flvRef.current?.resumeStream();
      } else {
        activity.pause("toggle");
        flvRef.current?.pauseStream();
      }
    },
    seek: (t: number, source = "handle") => {
      const v = videoRef.current;
      if (!v || !Number.isFinite(t)) return;
      // iOS 上直接赋到 duration 会卡在 ended 态，夹到结尾前 0.15s；若引擎暂报滞后于 currentTime 的伪时长则不误截断正向跳转
      const rawDur = v.duration && Number.isFinite(v.duration) ? v.duration : 0;
      const dur = rawDur > 0 && rawDur >= v.currentTime - 0.5 ? rawDur : 0;
      const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, t)) : Math.max(0, t);
      if (dur > 0 && target <= dur - 0.3) nearEndFiredRef.current = false;
      // Explicit seeks (history resume or manual scrub) take priority over automatic intro skip;
      // scrubbing into the outro window also lets the user watch the ending uninterrupted.
      introHandledSrcRef.current = latestSource.current;
      const outro = skipPrefsRef.current.outro;
      if (dur > 0 && outro > 0) {
        if (target >= dur - outro) outroHandledSrcRef.current = latestSource.current;
        else if (target < dur - outro - 1 && outroHandledSrcRef.current === latestSource.current) outroHandledSrcRef.current = "";
      }
      requestSeek(target, source);
      clearPauseStopTimers();
      stoppedByPauseRef.current = false;
      const hls = hlsRef.current;
      const plan = startPlanRef.current;
      if (
        hls
        && hls.loadingEnabled
        && !hls.hasEnoughToStart
        && plan
        && plan.src === latestSource.current
        && !plan.fallbackApplied
        && plan.kind !== "none"
        && (source === "history_resume" || source === "tv_resume" || source === "tv_skip_intro")
        && Math.abs(plan.target - target) <= 0.75
      ) {
        trace("seek.prestarted", { target, source });
        return;
      }
      if (hls) {
        syncStreamController(hls, "normal");
        syncGapController(hls, v, false, true);
      }
      if (hls && (!hls.loadingEnabled || (!isTimeBuffered(v, target) && !isInFlightFragCovering(hls, target)))) {
        try { hls.startLoad(target); } catch { /* ignore */ }
      }
      const resume = !v.paused;
      try { v.currentTime = target; trace("seek.assigned", { target, source }); }
      catch (e) { trace("seek.rejected", { error_name: (e as Error).name }); throw e; }
      if (resume) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
    },
    trace,
    rate: (r: number) => {
      rateRef.current = r;
      restoredRateRef.current = null;
      const v = videoRef.current;
      if (v) setVideoPlaybackRate(v, r);
    },
    mute: (m: boolean) => applyMutedRef.current(m),
    volume: (vol: number) => {
      volumeRef.current = vol;
      const v = videoRef.current;
      if (v) setVideoVolume(v, vol);
    },
    isActive: () => activity.isActive(),
    isPlayWanted: () => activity.isPlayWanted(),
  }), [clearPauseStopTimers, syncGapController, syncStreamController]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setBalanceVolume(video, balanceVolume && active);
    return () => setBalanceVolume(video, false);
  }, [balanceVolume, active]);

  useEffect(() => {
    const video = videoRef.current;
    return () => disposeBalanceVolume(video);
  }, []);

  const reapply = (v: HTMLVideoElement) => {
    setVideoVolume(v, volumeRef.current);
    if (pendingMutedRef.current === null && v.muted !== mutedRef.current) v.muted = mutedRef.current;
    setVideoPlaybackRate(v, restoredRateRef.current ?? rateRef.current);
  };

  const destroyPooledHls = useCallback(() => {
    const pooled = hlsPoolRef.current;
    hlsPoolRef.current = null;
    if (pooled) {
      if (hlsRef.current === pooled.hls) hlsRef.current = null;
      pooled.hls.destroy();
    } else if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || suspended) {
      if (suspended) {
        emitHlsLevels([]);
        destroyPooledHls();
      }
      return;
    }
    if (!src) {
      emitHlsLevels([]);
      video.pause();
      setReady(false);
      setOutroCountdown(null);
      return;
    }
    emitHlsLevels([]);
    const revision = proxyRecovery.revision;
    onClearError?.();
    attachedSource.current = null;
    setReady(false);
    reportedSizeRef.current = { key: "", w: 0, h: 0 };
    reportedDurationRef.current = 0;
    nearEndFiredRef.current = false;
    seekWaitRef.current = null;
    introHandledSrcRef.current = "";
    outroHandledSrcRef.current = "";
    setOutroCountdown(null);
    const resume = proxyRecovery.resume();
    const init = initialStartRef.current;
    const hasInitialHistory = Boolean(
      !resume
      && init.time
      && init.time > 1
      && (!init.key || consumedStartKeyRef.current !== init.key)
      && (!init.duration || init.time < init.duration - 3),
    );
    const skipPrefs = skipPrefsRef.current;
    const minIntroDur = skipPrefs.intro + (skipPrefs.mode === "both" ? skipPrefs.outro : 0) + 15;
    const hasInitialIntro = Boolean(
      !resume
      && !hasInitialHistory
      && skipPrefs.mode
      && skipPrefs.intro > 0
      && (!init.duration || init.duration > minIntroDur),
    );
    let startKind: "proxy" | "history" | "intro" | "none" = "none";
    let startPos = -1;
    if (resume) {
      startKind = "proxy";
      startPos = resume.time > 0 ? resume.time : -1;
      restoredRateRef.current = Number.isFinite(resume.rate) && resume.rate > 0 ? resume.rate : null;
      // Preserve explicit pause/play intent when the same logical stream swaps to a refreshed URL.
      activity.setPlayWanted(resume.playing);
    } else if (hasInitialHistory && init.time) {
      startKind = "history";
      startPos = init.duration && init.duration > 0 ? Math.min(init.duration - 0.15, init.time) : init.time;
      if (init.key) consumedStartKeyRef.current = init.key;
      restoredRateRef.current = null;
    } else if (hasInitialIntro) {
      startKind = "intro";
      startPos = skipPrefs.intro;
      restoredRateRef.current = null;
    } else {
      restoredRateRef.current = null;
    }
    startPlanRef.current = { src, kind: startKind, target: startPos, fallbackApplied: false };
    resumingSrcRef.current = startKind === "proxy" || startKind === "history";
    const onVideoResize = () => reportSize(video);
    video.addEventListener("resize", onVideoResize);

    let disposed = false;
    const source = playbackSource(src, canUseHlsJs(), preferDirect, preferFlv);
    if (source.engine === "flv") {
      startKind = "none";
      startPos = -1;
      startPlanRef.current = { src, kind: "none", target: -1, fallbackApplied: false };
      resumingSrcRef.current = false;
    }
    let disconnectNative: (() => void) | undefined;
    let detachHlsListeners: (() => void) | undefined;

    /* 换源时先把音量/倍速套回去：hls 重新 attach 后浏览器会把它们重置成默认值 */
    const applySettings = () => {
      const v = videoRef.current;
      if (!v) return;
      muteSyncSeqRef.current += 1;
      playPrepSeqRef.current += 1;
      if (pendingMutedRef.current !== null) {
        pendingMutedRef.current = null;
      }
      const finish = pendingMutedFinishRef.current;
      pendingMutedFinishRef.current = null;
      finish?.(true);
      muteGuardUntilRef.current = 0;
      setVideoVolume(v, volumeRef.current);
      if (v.muted !== mutedRef.current) v.muted = mutedRef.current;
      setVideoPlaybackRate(v, restoredRateRef.current ?? rateRef.current);
    };
    applySettings();
    attachedSource.current = src;

    const attachNative = () => {
      if (disposed || latestSource.current !== src || videoRef.current !== video) return;
      emitHlsLevels([]);
      destroyPooledHls();
      if (playbackLogEnabled()) trace("source.load", { engine: "native", auto_play: autoPlay, resource: mediaResource(src), host: mediaHost(src) });
      disconnectNative = connectNativeMedia(video, { ...source, engine: "native" }, {
        isCurrent: () => !disposed && latestSource.current === src && videoRef.current === video,
        onReady: () => { if (activity.isPlayWanted() && !resume) activity.play("native_autoplay", true); },
        onError: message => { trace("source.transport_error"); onError?.(message); },
      });
    };

    const attachHls = (Hls: HlsCtor) => {
      if (disposed || latestSource.current !== src || videoRef.current !== video) return;
      if (!Hls.isSupported()) {
        attachNative();
        return;
      }
      const pooled = hlsPoolRef.current;
      // iOS WKWebView runs hls.js without a Web Worker (`enableWorker: false`) over ManagedMediaSource;
      // reusing an Hls instance triggers same-tick detachMedia/attachMedia MMS churn that can hang playback.
      const canReuse = Boolean(
        !isIos
        && pooled
        && !pooled.tainted
        && pooled.ctor === Hls
        && pooled.video === video
        && pooled.configKey === HLS_CONFIG_KEY,
      );
      let hls: Hls;
      if (canReuse && pooled) {
        hls = pooled.hls;
        hls.config.startPosition = startPos;
        hls.startLevel = -1;
        hls.loadLevel = -1;
        hls.autoLevelCapping = -1;
        if (!hls.capLevelToPlayerSize) hls.capLevelToPlayerSize = true;
        if (playbackLogEnabled()) trace("source.load", { engine: "hls.js", reused: true, auto_play: autoPlay, resource: mediaResource(src), host: mediaHost(src) });
      } else {
        destroyPooledHls();
        if (playbackLogEnabled()) trace("source.load", { engine: "hls.js", auto_play: autoPlay, resource: mediaResource(src), host: mediaHost(src) });
        hls = new Hls(createHlsConfig(startPos));
        observeHls(hls, trace, Hls.Events);
        hlsPoolRef.current = { hls, ctor: Hls, video, configKey: HLS_CONFIG_KEY, tainted: false };
      }
      hlsRef.current = hls;
      const baseHlsUrl = source.url
        .replace(/([?&])skip_init=1(?:&|$)/, (_m, sep: string) => (sep === "?" ? "?" : ""))
        .replace(/[?&]$/, "");
      activeHlsRouteRef.current = baseHlsUrl;
      const hlsLoadUrl =
        startPos > 0 && baseHlsUrl.startsWith(`${LOCAL}/hls?`)
          ? `${baseHlsUrl}&skip_init=1`
          : baseHlsUrl;
      const recovery = createHlsRecovery({
        hls, video, url: baseHlsUrl,
        isCurrent: () => !disposed && latestSource.current === src && hlsRef.current === hls,
        isActive: activity.isActive,
        resumePlayback: () => activity.play("media_recovery", true),
        onFatal: data => {
          recoveryPendingRef.current = false;
          if (hlsPoolRef.current?.hls === hls) hlsPoolRef.current.tainted = true;
          const proxyErr = extractHlsProxyError(data);
          const detail = `${data.type}/${data.details}/${data.response?.code ?? ""}/${proxyErr || String(data.reason ?? "").slice(0, 80)}`;
          (window as unknown as { __hlsErr?: string }).__hlsErr = detail;
          const readable = hlsErrorMessage(data.type, data.response?.code, data.details, proxyErr);
          onError?.(readable);
          if (data.type !== Hls.ErrorTypes.NETWORK_ERROR && data.type !== Hls.ErrorTypes.MEDIA_ERROR) {
            destroyPooledHls();
          }
        },
      });
      recoveryRef.current = recovery;
      const onMediaAttached = () => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        syncGapController(hls, video);
      };
      const onManifestParsed = () => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        emitHlsLevels(mapHlsLevels(hls));
        applyHlsLevel(hls, hlsLevelRef.current, true);
        // Resolve startPosition before startLoad without waiting for LEVEL_LOADED
        // (multi-variant master playlists never emit LEVEL_LOADED until startLoad runs).
        if (activity.isActive()) hls.startLoad(startPos);
        if (autoPlay && !resume) activity.play("manifest_autoplay", true);
        syncStreamController(hls, "normal");
        syncGapController(hls, video);
      };
      const onLevelsUpdated = () => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        emitHlsLevels(mapHlsLevels(hls));
        applyHlsLevel(hls, hlsLevelRef.current, false);
      };
      const onLevelLoaded = (_e: unknown, data: { details?: { totalduration?: number; live?: boolean } }) => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        const plan = startPlanRef.current;
        if (!plan || plan.src !== src || plan.fallbackApplied || plan.kind === "none" || plan.kind === "proxy") return;
        const d = data.details?.totalduration;
        if (data.details?.live || !d || !Number.isFinite(d) || d <= 0) return;
        if (plan.kind === "history") {
          if (plan.target >= d - 3) {
            plan.fallbackApplied = true;
            plan.kind = "none";
            resumingSrcRef.current = false;
            hls.config.startPosition = 0;
            if (activity.isActive()) hls.startLoad(0);
            if (video.currentTime > 1) { try { video.currentTime = 0; } catch { /* ignore */ } }
          } else if (plan.target > d - 0.15) {
            const clamped = Math.max(0, d - 0.15);
            plan.target = clamped;
            hls.config.startPosition = clamped;
            if (activity.isActive()) hls.startLoad(clamped);
          }
        } else if (plan.kind === "intro") {
          const prefs = skipPrefsRef.current;
          const minDur = prefs.intro + (prefs.mode === "both" ? prefs.outro : 0) + 15;
          if (d <= minDur) {
            plan.fallbackApplied = true;
            plan.kind = "none";
            introHandledSrcRef.current = src;
            hls.config.startPosition = 0;
            if (activity.isActive()) hls.startLoad(0);
            if (video.currentTime > 1) { try { video.currentTime = 0; } catch { /* ignore */ } }
          }
        }
      };
      const onFragBuffered = (_e: unknown, data: FragBufferedData) => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        const loadMs = data?.stats?.loading ? data.stats.loading.end - data.stats.loading.start : 0;
        if ((loadMs >= 15 || lastMeasuredBandwidthBps === null) && Number.isFinite(hls.bandwidthEstimate) && hls.bandwidthEstimate > 0) {
          recordSessionBandwidth(hls.bandwidthEstimate);
        }
        recoveryPendingRef.current = false;
        recovery.buffered();
        onClearError?.();
        if (pauseStopGraceElapsedRef.current && video.paused && !video.seeking && hasPauseResumeBuffer(video)) {
          maybeStopLoadForPause("buffer_ready");
        }
        syncGapController(hls, video);
      };
      const onBufferEos = (_e: unknown, data?: { type?: string }) => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        if (data?.type === "audio") return;
        syncStreamController(hls, "eos");
      };
      const onStreamNeedsFastTick = () => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        syncStreamController(hls, "normal");
      };
      const onHlsError = (_e: unknown, data: Parameters<HlsRecovery["error"]>[0]) => {
        if (disposed || latestSource.current !== src || hlsRef.current !== hls) return;
        if ((data as { event?: string }).event === "demuxerWorker") {
          hlsWorkerDisabled = true;
          hls.config.enableWorker = false;
          hls.config.workerPath = null;
          if (hlsPoolRef.current?.hls === hls) hlsPoolRef.current.tainted = true;
          trace("hls.worker_fallback");
        }
        syncStreamController(hls, "normal");
        syncGapController(hls, video, false, true);
        if (data.fatal && (data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR)) {
          recoveryPendingRef.current = true;
          clearPauseStopTimers();
          stoppedByPauseRef.current = false;
        }
        recovery.error(data);
      };
      hls.on(Hls.Events.MEDIA_ATTACHED, onMediaAttached);
      hls.on(Hls.Events.MANIFEST_PARSED, onManifestParsed);
      hls.on(Hls.Events.LEVELS_UPDATED, onLevelsUpdated);
      hls.on(Hls.Events.LEVEL_LOADED, onLevelLoaded);
      hls.on(Hls.Events.FRAG_BUFFERED, onFragBuffered);
      hls.on(Hls.Events.BUFFER_EOS, onBufferEos);
      hls.on(Hls.Events.BUFFER_FLUSHED, onStreamNeedsFastTick);
      hls.on(Hls.Events.LEVEL_SWITCHING, onStreamNeedsFastTick);
      hls.on(Hls.Events.ERROR, onHlsError);
      detachHlsListeners = () => {
        hls.off(Hls.Events.MEDIA_ATTACHED, onMediaAttached);
        hls.off(Hls.Events.MANIFEST_PARSED, onManifestParsed);
        hls.off(Hls.Events.LEVELS_UPDATED, onLevelsUpdated);
        hls.off(Hls.Events.LEVEL_LOADED, onLevelLoaded);
        hls.off(Hls.Events.FRAG_BUFFERED, onFragBuffered);
        hls.off(Hls.Events.BUFFER_EOS, onBufferEos);
        hls.off(Hls.Events.BUFFER_FLUSHED, onStreamNeedsFastTick);
        hls.off(Hls.Events.LEVEL_SWITCHING, onStreamNeedsFastTick);
        hls.off(Hls.Events.ERROR, onHlsError);
      };
      hls.loadSource(hlsLoadUrl);
      if (hls.media !== video) hls.attachMedia(video);
      reapply(video);
      syncGapController(hls, video);
    };

    if (source.engine === "hls.js") {
      if (cachedHlsCtor) {
        attachHls(cachedHlsCtor);
      } else {
        void loadHls().then(attachHls, () => {
          if (!disposed) onError?.(tr("player.videoFailedToLoadPleaseRetry"));
        });
      }
    } else if (source.engine === "flv") {
      emitHlsLevels([]);
      destroyPooledHls();
      if (playbackLogEnabled()) trace("source.load", { engine: "flv", auto_play: autoPlay, resource: mediaResource(src), host: mediaHost(src) });
      void import("./flvPlayer").then(({ createFlvPlayer }) => {
        if (disposed || latestSource.current !== src || videoRef.current !== video) return;
        flvRef.current = createFlvPlayer({
          url: source.url,
          video,
          isCurrent: () => !disposed && latestSource.current === src && videoRef.current === video,
          isActive: activity.isActive,
          isPlayWanted: activity.isPlayWanted,
          onReady: () => {
            if (activity.isPlayWanted()) activity.play("flv_autoplay", true);
          },
          onError: (code, status) => {
            trace("source.flv_error", { code, status });
            onError?.(flvErrorMessage(code, status));
          },
        });
      }, () => {
        if (!disposed) onError?.(tr("player.videoFailedToLoadPleaseRetry"));
      });
    } else {
      attachNative();
    }

    return () => {
      disposed = true;
      emitHlsLevels([]);
      clearPauseStopTimers();
      clearStallWatchdog(true);
      stoppedByPauseRef.current = false;
      recoveryPendingRef.current = false;
      const releasingSuspended = suspendedRef.current && latestSource.current === src;
      const cleanupHlsRoute = activeHlsRouteRef.current;
      activeHlsRouteRef.current = "";
      if (releasingSuspended) {
        notifyRustPrefetchPause(cleanupHlsRoute);
        proxyRecovery.stash(suspendReasonRef.current ?? "page_covered");
      }
      attachedSource.current = null;
      flvRef.current?.destroy();
      flvRef.current = null;
      disconnectNative?.();
      video.removeEventListener("resize", onVideoResize);
      recoveryRef.current?.dispose(); recoveryRef.current = null;
      detachHlsListeners?.();
      const pooled = hlsPoolRef.current;
      const nextSrc = latestSource.current;
      const nextIsHlsOrEmpty = nextSrc === ""
        || playbackSource(nextSrc, canUseHlsJs(), latestPreferDirectRef.current, latestPreferFlvRef.current).engine === "hls.js";
      const keepHls = Boolean(
        !isIos
        && pooled
        && !pooled.tainted
        && !suspendedRef.current
        && nextSrc !== src
        && latestRevisionRef.current === revision
        && latestPreferDirectRef.current === preferDirect
        && pooled.video === video
        && pooled.configKey === HLS_CONFIG_KEY
        && nextIsHlsOrEmpty,
      );
      trace("source.cleanup", releasingSuspended ? { suspended: true, reason: suspendReasonRef.current } : keepHls ? { reused: true } : undefined);
      if (keepHls && pooled) {
        pooled.hls.stopLoad();
        const sc = getHlsStreamController(pooled.hls);
        if (sc) streamIntervalMsMap.delete(sc);
        if (nextSrc === "" && pooled.hls.media) pooled.hls.detachMedia();
        else syncGapController(pooled.hls, video, true);
        hlsRef.current = null;
      } else {
        destroyPooledHls();
      }
      if (releasingSuspended && !disconnectNative) {
        // Release Chromium/WebKit/Android MediaCodec & SurfaceTexture while covered, idle, or backgrounded.
        releaseMediaElement(video);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, preferDirect, preferFlv, proxyRecovery.revision, suspended]);

  useEffect(() => {
    applyHlsLevel(hlsRef.current, hlsLevel, false);
  }, [hlsLevel, applyHlsLevel]);

  useEffect(() => () => { flvRef.current?.destroy(); flvRef.current = null; destroyPooledHls(); }, [destroyPooledHls]);

  useLayoutEffect(() => {
    recoveryRef.current?.activityChanged();
    syncGapController();
    if (!activity.active) {
      clearPauseStopTimers();
      clearStallWatchdog(true);
      stoppedByPauseRef.current = false;
      notifyRustPrefetchPause(activeHlsRouteRef.current);
      flvRef.current?.pauseStream();
    } else {
      flvRef.current?.resumeStream();
      const v = videoRef.current;
      if (hlsRef.current?.loadingEnabled) {
        syncStreamController(undefined, "normal");
      }
      if (v && v.paused && !v.seeking && hlsRef.current?.levels.length && hlsRef.current.loadingEnabled) {
        schedulePauseStop();
      }
    }
  }, [activity.active, clearPauseStopTimers, clearStallWatchdog, schedulePauseStop, syncGapController, syncStreamController]);

  // iOS 内联播放：部分 WKWebView 只认 HTML 属性
  useEffect(() => {
    const v = videoRef.current;
    if (v) v.setAttribute("webkit-playsinline", "true");
  }, []);

  useEffect(() => { applyMutedRef.current(muted); }, [muted]);
  useEffect(() => { if (videoRef.current) setVideoVolume(videoRef.current, volume); }, [volume]);
  useEffect(() => { if (videoRef.current) setVideoPlaybackRate(videoRef.current, rate); }, [rate]);

  const handleVideoError = () => {
    if (hlsRef.current || flvRef.current || suspendedRef.current || !attachedSource.current || attachedSource.current !== latestSource.current) return;
    const video = videoRef.current;
    const error = video?.error ?? null;
    onError?.(mediaErrorMessage(error), video?.getAttribute("src") ? error?.code : undefined);
  };

  const maybeSkipIntro = (v: HTMLVideoElement) => {
    const { intro, outro, mode } = skipPrefsRef.current;
    if (!mode || intro <= 0) return;
    if (resumingSrcRef.current || introHandledSrcRef.current === latestSource.current) return;
    const d = v.duration;
    if (!d || !Number.isFinite(d)) return;
    const minDur = intro + (mode === "both" ? outro : 0) + 15;
    introHandledSrcRef.current = latestSource.current;
    const plan = startPlanRef.current;
    if (d <= minDur) {
      if (plan && plan.src === latestSource.current && plan.kind === "intro" && !plan.fallbackApplied && v.currentTime > 1) {
        plan.fallbackApplied = true;
        if (hlsRef.current) {
          hlsRef.current.config.startPosition = 0;
          try { hlsRef.current.startLoad(0); } catch { /* ignore */ }
        }
        try { v.currentTime = 0; onTime?.(0); } catch { /* ignore */ }
      }
      return;
    }
    const target = Math.min(d - 0.15, intro);
    if (v.currentTime >= intro - 0.5) {
      if (plan && plan.src === latestSource.current && plan.kind === "intro") {
        onTime?.(v.currentTime);
        trace("skip.intro", { target, prestarted: true });
        onToastRef.current?.(tr("player.skippedIntroS", intro), "info", "playback-skip");
      }
      return;
    }
    if (
      hlsRef.current
      && hlsRef.current.loadingEnabled
      && !hlsRef.current.hasEnoughToStart
      && plan
      && plan.src === latestSource.current
      && plan.kind === "intro"
      && !plan.fallbackApplied
      && Math.abs(plan.target - target) <= 0.5
    ) {
      onTime?.(target);
      trace("skip.intro", { target, prestarted: true });
      onToastRef.current?.(tr("player.skippedIntroS", intro), "info", "playback-skip");
      return;
    }
    const hls = hlsRef.current;
    if (hls && (!hls.loadingEnabled || (!isTimeBuffered(v, target) && !isInFlightFragCovering(hls, target)))) {
      try { hls.startLoad(target); } catch { /* ignore */ }
    }
    try {
      v.currentTime = target;
      onTime?.(target);
      trace("skip.intro", { target });
      onToastRef.current?.(tr("player.skippedIntroS", intro), "info", "playback-skip");
    } catch { /* ignore */ }
  };

  const handlePlaybackEnded = () => {
    if (consumeSleepTimerEpisodeEnd()) {
      const v = videoRef.current;
      if (v && !v.paused) {
        try { v.pause(); } catch { /* ignore */ }
      }
      setOutroCountdown(null);
      schedulePauseStop();
      onPause?.();
      return;
    }
    onEnded?.();
  };

  const finishOutroSkip = (immediate = false) => {
    const v = videoRef.current;
    setOutroCountdown(null);
    if (!v || v.paused || !activity.isActive() || nearEndFiredRef.current) return;
    nearEndFiredRef.current = true;
    trace("skip.outro", { time: v.currentTime, duration: v.duration, outro: skipPrefsRef.current.outro, immediate });
    if (getSleepTimerSnapshot().mode !== "episode") {
      onToastRef.current?.(tr("player.skippedOutroPlayingNextEpisode"), "info", "playback-skip");
    }
    handlePlaybackEnded();
  };

  useEffect(() => {
    if (outroCountdown === null) return;
    if (!active) { setOutroCountdown(null); return; }
    if (outroCountdown <= 0) {
      finishOutroSkip(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setOutroCountdown((prev) => (prev === null ? null : prev - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [outroCountdown, active]);

  const reportDuration = (v: HTMLVideoElement | null, emitZero = false) => {
    if (!v || v !== videoRef.current || attachedSource.current !== latestSource.current) return;
    const raw = v.duration;
    const d = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (d <= 0) {
      if (emitZero && reportedDurationRef.current === 0) onDuration?.(0);
      return;
    }
    if (reportedDurationRef.current > 0 && Math.abs(d - reportedDurationRef.current) < 0.25) return;
    reportedDurationRef.current = d;
    onDuration?.(d);
    maybeSkipIntro(v);
  };

  const showAmbientGlow = ambientGlow && fit === "contain" && isAmbientGlowSupported();
  const ambientGlowMounted = showAmbientGlow && active && !suspended;
  const outroPortalHost = outroCountdown !== null && outroCountdown > 0 && active
    ? (hostRef.current?.closest(".player-root") as HTMLElement | null)
    : null;

  return (
    <div ref={hostRef} data-hg-video-surface="1" className="relative isolate h-full w-full" style={{ position: "relative", isolation: "isolate", width: "100%", height: "100%", zIndex: 0 }}>
      {ambientGlowMounted && <AmbientGlow videoRef={videoRef} active={active} />}
      {PictureEnhancementCanvas && showEnhancement && !suspended && (
        <PictureEnhancementCanvas key={effectiveEnhancementKey} videoRef={videoRef} fit={fit} strength={enhanceStrength} active={active}
          session={enhancementSession.current} onStatus={data => trace("picture_enhancement.mode", data)} />
      )}
      {SuperResolutionCanvas && querySuperResolution && active && !suspended && (
        <SuperResolutionCanvas videoRef={videoRef} fit={fit} active={active}
          variant={activeSuperResolutionVariant}
          forceScale={srTestScale} detailGain={srTestDetailGain} portraitContrast={srTestPortraitContrast}
          deblock={srTestDeblock} grain={srTestGrain} faceMask={srTestFaceMask} />
      )}
      <video
        ref={bindVideoRef}
        poster={poster}
        playsInline
        crossOrigin={isLinuxWebKit ? undefined : "anonymous"}
        preload={active ? "auto" : "metadata"}
        loop={loop}
        onClick={onClick}
        className={`relative z-[1] w-full h-full ${ambientGlowMounted ? "bg-transparent" : "bg-black"} ${className}`}
        style={{ zIndex: 1, objectFit: fit, ...(fadeIn ? { opacity: ready ? 1 : 0, transition: ready ? "opacity .12s ease-out" : "none" } : undefined) }}
        onLoadedData={(e) => {
          const v = e.target as HTMLVideoElement;
          setReady(true);
          reapply(v);
          reportDuration(v);
          maybeSkipIntro(v);
          reportSize(v);
          syncGapController(undefined, v);
          if (v.paused && !v.seeking && !activityRef.current.isPlayWanted()) {
            schedulePauseStop();
          }
        }}
        onTimeUpdate={(e) => {
          if (suspendedRef.current || attachedSource.current !== latestSource.current) return;
          const v = e.target as HTMLVideoElement;
          reportSize(v);
          reportDuration(v);
          syncGapController(undefined, v);
          if (
            (stallTimerRef.current !== undefined || stallStepRef.current > 0)
            && !v.paused
            && !v.seeking
            && v.currentTime - stallAnchorTimeRef.current >= STALL_PROGRESS_RESET_SECS
          ) {
            clearStallWatchdog(true);
            resumedFromHiddenRef.current = false;
          }
          // Some WebViews continue from a seek without another playing event.
          // A lone position jump is not playback: require two advances after seeked.
          const seekWait = seekWaitRef.current;
          if (seekWait && seekWait.stream === streamKey && seekWait.position !== null
            && activity.isActive() && !v.paused && !v.seeking && !v.ended && v.readyState >= 2) {
            const delta = v.currentTime - seekWait.position;
            if (delta >= SEEK_WAIT_PROGRESS_SECONDS) {
              if (seekWait.advanced) {
                seekWaitRef.current = null;
                onSeekWaitResolved?.();
              } else {
                seekWait.position = v.currentTime;
                seekWait.advanced = true;
              }
            } else if (delta <= -SEEK_WAIT_PROGRESS_SECONDS) {
              seekWait.position = v.currentTime;
              seekWait.advanced = false;
            }
          }
          onTime?.(v.currentTime);
          const d = v.duration;
          const { intro, outro, mode } = skipPrefsRef.current;
          if (
            mode === "both" && outro > 0 && !v.paused && activity.isActive()
            && !(typeof document !== "undefined" && document.hidden)
            && !isAnyPipActive(v)
            && d && Number.isFinite(d) && d > intro + outro + 15
            && v.currentTime >= d - outro && v.currentTime <= d + 0.5
            && outroHandledSrcRef.current !== latestSource.current
            && !nearEndFiredRef.current
          ) {
            outroHandledSrcRef.current = latestSource.current;
            setOutroCountdown(OUTRO_COUNTDOWN_SECS);
            return;
          }
          // iOS 有时不触发 ended：靠近片尾自己补一次，保证自动连播（暂停态拖动不触发切集；排除滞后或亚秒级伪时长防首帧连跳）
          if (!v.paused && activity.isActive() && Number.isFinite(d) && d > 1 && v.currentTime > d - 0.3 && v.currentTime <= d + 0.5 && !nearEndFiredRef.current) {
            nearEndFiredRef.current = true;
            handlePlaybackEnded();
          }
        }}
        onLoadedMetadata={(e) => {
          const v = e.target as HTMLVideoElement;
          reapply(v);
          reportDuration(v, true);
          maybeSkipIntro(v);
          reportSize(v);
        }}
        onDurationChange={(e) => reportDuration(e.target as HTMLVideoElement)}
        onCanPlay={(e) => {
          const v = e.target as HTMLVideoElement;
          if (v.readyState >= 2) setReady(true);
          reportDuration(v);
        }}
        onPlay={(e) => {
          const v = e.target as HTMLVideoElement;
          resumeLoadFromPause();
          if (activity.isActive() && activity.isPlayWanted()) flvRef.current?.resumeStream();
          syncStreamController(undefined, "normal");
          syncGapController(undefined, v);
          if (v.readyState < 3 || resumedFromHiddenRef.current) {
            armStallWatchdog(v);
          }
          if (activity.isActive()) {
            onPlay?.();
            if (v.readyState >= 3 && !v.seeking) onPlaying?.();
          }
        }}
        onPause={(e) => {
          const v = e.target as HTMLVideoElement;
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          if (
            isIos
            && now <= muteGuardUntilRef.current
            && muteGuardRetriesRef.current < 2
            && activityRef.current.isActive()
            && activityRef.current.isPlayWanted()
            && !v.ended
            && !(typeof document !== "undefined" && document.hidden)
          ) {
            muteGuardRetriesRef.current += 1;
            trace("ios.mute_transition_resume", { attempt: muteGuardRetriesRef.current, muted: v.muted });
            const p = v.play();
            if (p && p.catch) {
              p.catch(() => {
                muteGuardUntilRef.current = 0;
                setOutroCountdown(null);
                syncGapController(undefined, v);
                schedulePauseStop();
                onPause?.();
              });
            }
            return;
          }
          setOutroCountdown(null);
          clearStallWatchdog(false);
          syncGapController(undefined, v);
          schedulePauseStop();
          if (!activityRef.current.isPlayWanted()) flvRef.current?.pauseStream();
          onPause?.();
        }}
        onWaiting={(e) => {
          const v = e.target as HTMLVideoElement;
          syncStreamController(undefined, "normal");
          syncGapController(undefined, v, false, true);
          armStallWatchdog(v);
          if (onSeekWaitResolved) {
            seekWaitRef.current = v.seeking && !suspendedRef.current && attachedSource.current === latestSource.current
              ? { stream: streamKey, position: null, advanced: false } : null;
          }
          onWaiting?.();
        }}
        onStalled={(e) => {
          const v = e.target as HTMLVideoElement;
          syncStreamController(undefined, "normal");
          syncGapController(undefined, v, false, true);
          armStallWatchdog(v);
        }}
        onSeeking={(e) => {
          const v = e.target as HTMLVideoElement;
          if (seekWaitRef.current) seekWaitRef.current.position = null;
          if (Date.now() > selfNudgeUntilRef.current) {
            clearStallWatchdog(true);
          }
          resumeLoadFromPause(v.currentTime);
          syncStreamController(undefined, "normal");
          syncGapController(undefined, v, false, true);
        }}
        onSeeked={(e) => {
          setOutroCountdown(null);
          const v = e.target as HTMLVideoElement;
          syncGapController(undefined, v);
          const seekWait = seekWaitRef.current;
          if (seekWait && seekWait.stream === streamKey) {
            seekWait.position = v.currentTime;
            seekWait.advanced = false;
          }
          if (v.paused) schedulePauseStop();
          onSeeked?.();
        }}
        onPlaying={(e) => {
          seekWaitRef.current = null;
          clearPauseStopTimers();
          stoppedByPauseRef.current = false;
          const v = e.target as HTMLVideoElement;
          setReady(true);
          syncGapController(undefined, v);
          reportDuration(v);
          reportSize(v);
          if (activity.isActive()) onPlaying?.();
        }}
        onEnded={(e) => {
          seekWaitRef.current = null;
          clearStallWatchdog(true);
          syncGapController(undefined, e.target as HTMLVideoElement);
          schedulePauseStop();
          if (activity.isActive()) handlePlaybackEnded();
        }}
        onError={handleVideoError}
      />
      {danmaku && !suspended && (
        <DanmakuCanvas videoRef={videoRef} active={active} {...danmaku} />
      )}
      {outroPortalHost && outroCountdown !== null && outroCountdown > 0 && createPortal(
        <div
          role="status"
          data-no-edge-back=""
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="absolute left-1/2 -translate-x-1/2 z-[45] flex items-center gap-2 px-3 py-1.5 rounded-full text-[12px] text-white whitespace-nowrap"
          style={{
            bottom: isMobile ? "calc(env(safe-area-inset-bottom, 0px) + 124px)" : "78px",
            background: "rgba(18, 21, 30, 0.92)",
            boxShadow: "inset 0 0 0 1px rgba(255,255,255,.16), 0 6px 20px rgba(0,0,0,.45)",
          }}
        >
          <span className="tabular-nums font-medium">{tr("player.skippingOutroInS", outroCountdown)}</span>
          <button
            type="button"
            onClick={() => setOutroCountdown(null)}
            className="px-2 py-0.5 rounded-full text-[11.5px] text-white/85 hover:text-white bg-white/12 pressable"
          >
            {tr("common.cancel")}
          </button>
          <button
            type="button"
            onClick={() => finishOutroSkip(true)}
            className="px-2 py-0.5 rounded-full text-[11.5px] font-semibold text-white bg-primary/85 hover:bg-primary pressable"
          >
            {tr("player.nextNow")}
          </button>
        </div>,
        outroPortalHost,
      )}
    </div>
  );
});

export default VideoSurface;
