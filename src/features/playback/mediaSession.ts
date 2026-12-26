import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isAndroid, isHarmony, isIos, isLinuxWebKit, LOCAL } from "../../shared/api/api";
import { consumeExpiredSleepTimer, SLEEP_TIMER_FIRED_EVENT } from "../../shared/model/sleepTimer";
import { tr, useLocale } from "../../shared/i18n";
import {
  clearNativePipState,
  isNativePipActive,
  registerNativePipDismissHandler,
  subscribeNativePip,
  syncNativePipState,
} from "./nativePip";
import { bindVideoWebPipEvents, isVideoInWebPip } from "./webPip";

export type MediaSessionActionType =
  | "play"
  | "pause"
  | "toggle"
  | "next"
  | "prev"
  | "seekTo"
  | "seekBy"
  | "stop"
  | "duck"
  | "unduck"
  | "bg_resume";

export type NativeMediaActionDetail = {
  action: MediaSessionActionType;
  positionMs?: number;
  deltaMs?: number;
};

type AndroidMediaBridge = {
  updateMediaSession?: (payloadJson: string) => void;
  clearMediaSession?: () => void;
  setBackgroundPlayActive?: (active: boolean) => void;
  requestNotificationPermission?: () => void;
};

type NativeMediaSessionState = {
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  canPrev: boolean;
  canNext: boolean;
  backgroundPlay: boolean;
  muted?: boolean;
  buffering?: boolean;
  pipActive?: boolean;
  artworkKey: string;
  artworkBase64?: string;
};

type NativeIpcOp =
  | { kind: "sync"; state: NativeMediaSessionState }
  | { kind: "clear" };

type CapturedArtwork = {
  key: string;
  dataUrl: string;
  base64: string;
  width: number;
  height: number;
};

type OwnerHandlers = {
  getVideo: () => HTMLVideoElement | null;
  onPlay: () => void;
  onPause: () => void;
  onToggle?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSeekTo: (seconds: number) => void;
  onStop?: () => void;
};

type OwnerState = {
  ownerId: number;
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  muted: boolean;
  buffering: boolean;
  position: number;
  duration: number;
  playbackRate: number;
  canPrev: boolean;
  canNext: boolean;
  backgroundPlay: boolean;
  autoPip: boolean;
  pipActive: boolean;
  bgKeepAlive: boolean;
  androidPaused: boolean;
  artwork: CapturedArtwork | null;
  handlers: OwnerHandlers;
};

export type ActivePlaybackControlsSnapshot = {
  hasOwner: boolean;
  title: string;
  playing: boolean;
  muted: boolean;
  duration: number;
  canPrev: boolean;
  canNext: boolean;
  video: HTMLVideoElement | null;
};

const EMPTY_ACTIVE_CONTROLS: ActivePlaybackControlsSnapshot = {
  hasOwner: false,
  title: "",
  playing: false,
  muted: false,
  duration: 0,
  canPrev: false,
  canNext: false,
  video: null,
};

let activeControlsSnapshot: ActivePlaybackControlsSnapshot = EMPTY_ACTIVE_CONTROLS;
const activeControlsListeners = new Set<() => void>();

function notifyActiveControls(): void {
  const owner = activeOwner;
  const video = owner?.handlers.getVideo() ?? null;
  const next: ActivePlaybackControlsSnapshot = owner
    ? {
        hasOwner: true,
        title: owner.title,
        playing: owner.playing,
        muted: owner.muted,
        duration: safeDuration(owner.duration),
        canPrev: owner.canPrev,
        canNext: owner.canNext,
        video,
      }
    : EMPTY_ACTIVE_CONTROLS;
  const prev = activeControlsSnapshot;
  if (
    prev.hasOwner === next.hasOwner
    && prev.title === next.title
    && prev.playing === next.playing
    && prev.muted === next.muted
    && prev.duration === next.duration
    && prev.canPrev === next.canPrev
    && prev.canNext === next.canNext
    && prev.video === next.video
  ) {
    return;
  }
  activeControlsSnapshot = next;
  for (const listener of activeControlsListeners) {
    try {
      listener();
    } catch { /* ignore */ }
  }
}

export function getActivePlaybackControlsSnapshot(): ActivePlaybackControlsSnapshot {
  return activeControlsSnapshot;
}

export function subscribeActivePlaybackControls(listener: () => void): () => void {
  activeControlsListeners.add(listener);
  return () => {
    activeControlsListeners.delete(listener);
  };
}

export function triggerActivePlaybackToggle(): void {
  const owner = activeOwner;
  if (!owner) return;
  if (owner.handlers.onToggle) owner.handlers.onToggle();
  else if (owner.playing) owner.handlers.onPause();
  else owner.handlers.onPlay();
}

export function triggerActivePlaybackPrev(): void {
  activeOwner?.handlers.onPrev?.();
}

export function triggerActivePlaybackNext(): void {
  activeOwner?.handlers.onNext?.();
}

export function triggerActivePlaybackSeek(seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  activeOwner?.handlers.onSeekTo(seconds);
}

export function triggerActivePlaybackToggleMute(): void {
  const video = activeOwner?.handlers.getVideo() ?? null;
  if (typeof window !== "undefined") {
    const evt = new Event("hg:mini-pip-toggle-mute", { cancelable: true });
    window.dispatchEvent(evt);
    if (evt.defaultPrevented) return;
  }
  if (video) {
    video.muted = !video.muted;
  }
}

const ARTWORK_MAX_DIM = 256;
const ARTWORK_RETRY_DIM = 192;
const ARTWORK_JPEG_QUALITY = 0.78;
const ARTWORK_CAPTURE_DEBOUNCE_MS = 300;
const ARTWORK_FALLBACK_QUALITY = 0.56;
// Keep base64 well within Android's 256 KB raw decode budget and lightweight across JNI.
const ARTWORK_MAX_BASE64_CHARS = 180_000;
// iOS WebKit decodes data: URLs out-of-process for Lock Screen / Dynamic Island;
// keep payloads compact so SpringBoard XPC decode does not drop to a blank box.
const ARTWORK_IOS_MAX_DIM = 192;
const ARTWORK_IOS_RETRY_DIM = 128;
const ARTWORK_IOS_JPEG_QUALITY = 0.72;
const ARTWORK_IOS_FALLBACK_QUALITY = 0.55;
const ARTWORK_IOS_MAX_BASE64_CHARS = 48_000;
const ARTWORK_CACHE_MAX = 16;
const POSITION_SYNC_INTERVAL_MS = 1500;
const POSITION_DRIFT_RESYNC_SECS = 1.5;
const VOLUME_MUTE_EPSILON = 0.001;
const VOLUME_DEBOUNCE_MS = 120;
const RATE_DEBOUNCE_MS = 180;
const BG_PAUSE_GRACE_MS = 4500;
const INACTIVE_RELEASE_GRACE_MS = 300;
const IOS_RECENT_PLAYING_WINDOW_MS = 2000;
const IOS_UNMUTE_SYNC_TIMEOUT_MS = 450;
const DEFAULT_SEEK_STEP_SECS = 10;
const JPEG_PREFIX = "data:image/jpeg;base64,";

type WebAudioSessionLike = {
  type?: string;
};

/** Align WebKit's own AudioSessionIOS (iOS 16.4+) with mute state so GPUProcess stays in sync with host AVAudioSession. */
export function syncIosWebAudioSession(muted: boolean): void {
  if (!isIos || typeof navigator === "undefined") return;
  const audioSession = (navigator as Navigator & { audioSession?: WebAudioSessionLike }).audioSession;
  if (!audioSession || typeof audioSession !== "object") return;
  const target = muted ? "ambient" : "playback";
  if (audioSession.type !== target) {
    try {
      audioSession.type = target;
    } catch { /* ignore on unsupported WebViews */ }
  }
}

let ownerSeq = 0;
let artworkKeySeq = 0;
let activeOwner: OwnerState | null = null;
let lastWebMetaDigest = "";
let lastWebHandlersDigest = "";
let lastWebPlaybackState: MediaSessionPlaybackState | "" = "";
let lastWebPositionHadDur = false;
let lastNativeArtworkKey = "";
let lastNativeBgActive: boolean | null = null;
let lastNativeBgBridge: AndroidMediaBridge | undefined;
let lastIosSyncDigest = "";
let iosNativeSessionActive = false;
let iosPlaybackApplied = false;
let iosPendingUnmuteLegacy = false;
let iosAudioPrepSeq = 0;
const activeIosAudioPreps = new Set<number>();
let iosNativeIpcTail: Promise<void> = Promise.resolve();
let deferredReleaseTimer: number | null = null;
let deferredReleaseVisibilityBound = false;

function isIosAudioPrepPending(): boolean {
  return iosPendingUnmuteLegacy || activeIosAudioPreps.size > 0;
}

/** True when iOS native exclusive Playback session is confirmed active for the given backgroundPlay flag. */
export function isIosAudioSessionPlaybackReady(backgroundPlay: boolean): boolean {
  if (!isIos) return true;
  const bg = backgroundPlay ? 1 : 0;
  return iosNativeSessionActive
    && iosPlaybackApplied
    && (lastIosSyncDigest === `1:${bg}:0:0` || lastIosSyncDigest === `1:${bg}:0:1`);
}
let lastHarmonySyncDigest = "";
let lastHarmonySyncPosMs = 0;
let lastHarmonySyncAtMs = 0;
let lastHarmonySyncPlaying = false;
let lastHarmonySyncRate = 1;
let lastPositionSyncAt = 0;
let lastPublishedStateDigest = "";
let lastPublishedClock: {
  playing: boolean;
  position: number;
  duration: number;
  rate: number;
  at: number;
} | null = null;
let lastAndroidFullDigest = "";
let lastAndroidPlaying: boolean | null = null;
let lastAndroidSessionSent = false;
let nativeListenerBound = false;
let tauriListenerBound = false;
let nativeIpcRunning = false;
let pendingNativeIpcOp: NativeIpcOp | null = null;
let pendingNativeArtwork: { key: string; base64: string } | null = null;

type PublishReason = "state" | "seek" | "position" | "resize";

function isVideoEffectivelyMuted(video: HTMLVideoElement): boolean {
  return Boolean(video.muted || video.volume <= VOLUME_MUTE_EPSILON);
}

const artworkCache = new Map<string, CapturedArtwork>();
const duckedVolumes = new WeakMap<HTMLVideoElement, number>();
const videoPlayWantedGetters = new WeakMap<HTMLVideoElement, () => boolean>();

/** Register a playback-intent reader for a `<video>` element so mobile background audio guards respect explicit pauses. */
export function registerVideoPlayWanted(video: HTMLVideoElement | null, getter: () => boolean): () => void {
  if (!video) return () => {};
  videoPlayWantedGetters.set(video, getter);
  return () => {
    if (videoPlayWantedGetters.get(video) === getter) videoPlayWantedGetters.delete(video);
  };
}

function isVideoPlayWanted(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  const getter = videoPlayWantedGetters.get(video);
  return getter ? Boolean(getter()) : false;
}

type TauriInternalsLike = {
  invoke?: unknown;
  transformCallback?: unknown;
};

function getTauriInternals(): TauriInternalsLike | undefined {
  if (typeof window === "undefined") return undefined;
  const raw = (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  return raw && typeof raw === "object" ? (raw as TauriInternalsLike) : undefined;
}

function hasTauriInvoke(): boolean {
  return typeof getTauriInternals()?.invoke === "function";
}

function hasTauriEventBridge(): boolean {
  const internals = getTauriInternals();
  return typeof internals?.invoke === "function" && typeof internals?.transformCallback === "function";
}

function getAndroidBridge(): AndroidMediaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HG_ANDROID__?: AndroidMediaBridge }).__HG_ANDROID__;
}

/** Prompt Android 13+ notification permission non-blockingly when background playback is toggled on. */
export function requestAndroidNotificationPermission(): void {
  const bridge = getAndroidBridge();
  if (typeof bridge?.requestNotificationPermission !== "function") return;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    bridge.requestNotificationPermission();
  } catch {
    /* Never block UI when permission prompt is unavailable. */
  }
}

/** True while the active media session owner is intentionally continuing playback in a hidden page. */
export function isBackgroundSessionActive(): boolean {
  return Boolean(activeOwner?.backgroundPlay && activeOwner.bgKeepAlive);
}

function sanitizeText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return raw.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function safeDuration(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function safePosition(raw: number, dur: number): number {
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return dur > 0 ? Math.min(dur, raw) : raw;
}

function safeRate(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.min(16, Math.max(0.0625, raw)) : 1;
}

function isSafeLocalArtworkUrl(url: string): boolean {
  if (!url) return false;
  return url.startsWith(`${LOCAL}/img`) || url.startsWith("data:image/") || url.startsWith("blob:");
}

function putArtworkCache(cacheKey: string, value: CapturedArtwork): void {
  artworkCache.delete(cacheKey);
  artworkCache.set(cacheKey, value);
  while (artworkCache.size > ARTWORK_CACHE_MAX) {
    const oldest = artworkCache.keys().next().value;
    if (oldest === undefined) break;
    artworkCache.delete(oldest);
  }
}

const FRAME_ARTWORK_COOLDOWN_MS = 3000;
const FRAME_ARTWORK_MAX_ATTEMPTS = 2;

type FrameCaptureResult = {
  art: CapturedArtwork | null;
  tainted: boolean;
};

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}

async function drawBoundedJpegCheckedAsync(
  source: CanvasImageSource,
  naturalW: number,
  naturalH: number,
  maxDim: number,
  quality: number,
  maxBase64Chars: number,
): Promise<FrameCaptureResult> {
  if (naturalW <= 0 || naturalH <= 0) {
    return { art: null, tainted: false };
  }
  const scale = Math.min(1, maxDim / Math.max(naturalW, naturalH));
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));
  let blob: Blob | null = null;
  let dataUrl: string | null = null;
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      try {
        const offscreen = new OffscreenCanvas(width, height);
        const ctx = offscreen.getContext("2d", { alpha: false });
        if (ctx && typeof offscreen.convertToBlob === "function") {
          ctx.drawImage(source, 0, 0, width, height);
          blob = await offscreen.convertToBlob({ type: "image/jpeg", quality });
        }
      } catch (err) {
        const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
        if (name === "SecurityError") return { art: null, tainted: true };
        blob = null;
      }
    }
    if (!blob) {
      if (typeof document === "undefined") {
        return { art: null, tainted: false };
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return { art: null, tainted: false };
      ctx.drawImage(source, 0, 0, width, height);
      if (typeof canvas.toBlob === "function") {
        blob = await new Promise<Blob | null>((resolve, reject) => {
          try {
            canvas.toBlob((result) => resolve(result), "image/jpeg", quality);
          } catch (err) {
            reject(err);
          }
        });
      } else {
        dataUrl = canvas.toDataURL("image/jpeg", quality);
      }
    }
    if (blob) {
      if (blob.size === 0 || Math.ceil(blob.size / 3) * 4 > maxBase64Chars) {
        return { art: null, tainted: false };
      }
      dataUrl = await blobToDataUrl(blob);
    }
    if (!dataUrl || !dataUrl.startsWith(JPEG_PREFIX)) return { art: null, tainted: false };
    const base64 = dataUrl.slice(JPEG_PREFIX.length);
    if (!base64 || base64.length > maxBase64Chars) return { art: null, tainted: false };
    return { art: { key: `art-${++artworkKeySeq}`, dataUrl, base64, width, height }, tainted: false };
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
    return { art: null, tainted: name === "SecurityError" };
  }
}

async function captureCanvasArtworkCheckedAsync(
  source: CanvasImageSource,
  naturalW: number,
  naturalH: number,
  signal?: { cancelled: boolean },
): Promise<FrameCaptureResult> {
  const primary = isIos
    ? await drawBoundedJpegCheckedAsync(source, naturalW, naturalH, ARTWORK_IOS_MAX_DIM, ARTWORK_IOS_JPEG_QUALITY, ARTWORK_IOS_MAX_BASE64_CHARS)
    : await drawBoundedJpegCheckedAsync(source, naturalW, naturalH, ARTWORK_MAX_DIM, ARTWORK_JPEG_QUALITY, ARTWORK_MAX_BASE64_CHARS);
  if (primary.art || primary.tainted || signal?.cancelled) return primary;
  return isIos
    ? drawBoundedJpegCheckedAsync(source, naturalW, naturalH, ARTWORK_IOS_RETRY_DIM, ARTWORK_IOS_FALLBACK_QUALITY, ARTWORK_IOS_MAX_BASE64_CHARS)
    : drawBoundedJpegCheckedAsync(source, naturalW, naturalH, ARTWORK_RETRY_DIM, ARTWORK_FALLBACK_QUALITY, ARTWORK_MAX_BASE64_CHARS);
}

async function captureCanvasArtworkAsync(
  source: CanvasImageSource,
  naturalW: number,
  naturalH: number,
  signal?: { cancelled: boolean },
): Promise<CapturedArtwork | null> {
  return (await captureCanvasArtworkCheckedAsync(source, naturalW, naturalH, signal)).art;
}

function findLoadedDomPoster(posterUrl: string): HTMLImageElement | null {
  if (typeof document === "undefined" || !posterUrl) return null;
  const images = document.images;
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) continue;
    if (img.currentSrc === posterUrl || img.src === posterUrl) return img;
  }
  return null;
}

async function capturePosterArtwork(posterUrl: string, signal: { cancelled: boolean }): Promise<CapturedArtwork | null> {
  if (!posterUrl || !isSafeLocalArtworkUrl(posterUrl)) return null;
  const cached = artworkCache.get(posterUrl);
  if (cached) {
    putArtworkCache(posterUrl, cached);
    return cached;
  }
  const existing = findLoadedDomPoster(posterUrl);
  if (existing) {
    const captured = await captureCanvasArtworkAsync(existing, existing.naturalWidth, existing.naturalHeight, signal);
    if (signal.cancelled) return null;
    if (captured) {
      putArtworkCache(posterUrl, captured);
      return captured;
    }
  }
  if (typeof Image === "undefined") return null;
  const loaded = await new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    const finish = (res: HTMLImageElement | null) => {
      img.onload = null;
      img.onerror = null;
      resolve(res);
    };
    img.onload = () => finish(signal.cancelled ? null : img);
    img.onerror = () => finish(null);
    img.src = posterUrl;
  });
  if (!loaded || signal.cancelled) return null;
  const captured = await captureCanvasArtworkAsync(loaded, loaded.naturalWidth, loaded.naturalHeight, signal);
  if (signal.cancelled) return null;
  if (captured) putArtworkCache(posterUrl, captured);
  return captured;
}

async function captureVideoFrameArtworkAsync(
  video: HTMLVideoElement | null,
  signal?: { cancelled: boolean },
): Promise<FrameCaptureResult> {
  // Never sample <video> into a 2D canvas on Linux WebKitGTK (DMABUF/External OES hang, #291).
  if (isLinuxWebKit || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return { art: null, tainted: false };
  }
  return captureCanvasArtworkCheckedAsync(video, video.videoWidth, video.videoHeight, signal);
}

function restoreDuckedVolume(video: HTMLVideoElement | null): void {
  if (!video) return;
  const saved = duckedVolumes.get(video);
  if (saved === undefined) return;
  duckedVolumes.delete(video);
  try {
    video.volume = Math.max(0, Math.min(1, saved));
  } catch { /* ignore */ }
}

function applyDuck(video: HTMLVideoElement | null, ducked: boolean): void {
  if (!video) return;
  if (!ducked) {
    restoreDuckedVolume(video);
    return;
  }
  if (!duckedVolumes.has(video)) {
    duckedVolumes.set(video, video.volume);
  }
  const base = duckedVolumes.get(video) ?? video.volume;
  try {
    video.volume = Math.max(0, Math.min(1, base * 0.25));
  } catch { /* ignore */ }
}

function setWebActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !navigator.mediaSession) return;
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    /* Some browsers do not support every MediaSessionAction (e.g. "stop" or "seekto"). */
  }
}

function handleOwnerSeekBy(owner: OwnerState, deltaSecs: number): void {
  if (!Number.isFinite(deltaSecs)) return;
  const video = owner.handlers.getVideo();
  const cur = video && Number.isFinite(video.currentTime) ? video.currentTime : owner.position;
  const dur = safeDuration(video?.duration ?? owner.duration);
  const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, cur + deltaSecs)) : Math.max(0, cur + deltaSecs);
  owner.handlers.onSeekTo(target);
}

function handleOwnerStop(owner: OwnerState): void {
  const ownerId = owner.ownerId;
  restoreDuckedVolume(owner.handlers.getVideo());
  owner.handlers.onPause();
  owner.handlers.onStop?.();
  releaseMediaSession(ownerId);
}

function dispatchActionToActiveOwner(detail: NativeMediaActionDetail): void {
  const owner = activeOwner;
  if (!owner || !detail || typeof detail.action !== "string") return;
  try {
    switch (detail.action) {
      case "play":
        owner.handlers.onPlay();
        break;
      case "pause":
        if (isIos) {
          lastIosSyncDigest = "";
          iosPlaybackApplied = false;
        }
        owner.handlers.onPause();
        break;
      case "toggle":
        if (isAndroid && owner.backgroundPlay && document.hidden && !owner.pipActive) {
          // Use the explicit media-session path: a normal UI toggle cannot revive an inactive surface.
          if (owner.handlers.getVideo()?.paused ?? !owner.playing) owner.handlers.onPlay();
          else owner.handlers.onPause();
        } else if (owner.handlers.onToggle) owner.handlers.onToggle();
        else if (owner.playing) owner.handlers.onPause();
        else owner.handlers.onPlay();
        break;
      case "next":
        if (owner.canNext) owner.handlers.onNext?.();
        break;
      case "prev":
        if (owner.canPrev) owner.handlers.onPrev?.();
        break;
      case "seekTo":
        if (typeof detail.positionMs === "number" && Number.isFinite(detail.positionMs) && detail.positionMs >= 0) {
          owner.handlers.onSeekTo(detail.positionMs / 1000);
        }
        break;
      case "seekBy":
        if (typeof detail.deltaMs === "number" && Number.isFinite(detail.deltaMs)) {
          handleOwnerSeekBy(owner, detail.deltaMs / 1000);
        }
        break;
      case "stop":
        handleOwnerStop(owner);
        break;
      case "duck":
        applyDuck(owner.handlers.getVideo(), true);
        break;
      case "unduck":
        applyDuck(owner.handlers.getVideo(), false);
        break;
      case "bg_resume": {
        // iOS WKWebView and Android WebView may auto-pause <video> upon backgrounding/onPause.
        // Only resume when opt-in backgroundPlay is active, the page is hidden, and explicit play intent
        // is still true (never override an explicit user pause).
        const video = owner.handlers.getVideo();
        if (
          (isIos || isAndroid)
          && owner.backgroundPlay
          && owner.bgKeepAlive
          && typeof document !== "undefined"
          && document.hidden
          && video
          && video.paused
          && !video.ended
          && !(isIos && isVideoEffectivelyMuted(video))
          && isVideoPlayWanted(video)
        ) {
          owner.handlers.onPlay();
        }
        break;
      }
      default:
        break;
    }
  } catch {
    /* Isolate external media action failures from playback loop. */
  }
}

function ensureNativeEventListener(): void {
  if (typeof window === "undefined") return;
  if (!nativeListenerBound) {
    nativeListenerBound = true;
    window.addEventListener("hg:media-action", (event: Event) => {
      const detail = (event as CustomEvent<NativeMediaActionDetail | undefined>).detail;
      if (detail) dispatchActionToActiveOwner(detail);
    });
    registerNativePipDismissHandler(() => {
      const owner = activeOwner;
      if (!owner) {
        clearNativePipState();
        return;
      }
      const video = owner.handlers.getVideo();
      const isPlaying = video
        ? ((!video.paused || (isAndroid && isVideoPlayWanted(video))) && !video.ended)
        : Boolean(owner.playing);
      if (owner.backgroundPlay && isPlaying) {
        owner.bgKeepAlive = true;
        publishOwner(owner, true);
        return;
      }
      handleOwnerStop(owner);
    });
  }
  if (!tauriListenerBound && hasTauriEventBridge()) {
    tauriListenerBound = true;
    try {
      void listen<NativeMediaActionDetail>("hg:media-action", (event) => {
        if (event.payload) dispatchActionToActiveOwner(event.payload);
      }).catch(() => {
        tauriListenerBound = false;
      });
    } catch {
      tauriListenerBound = false;
    }
  }
}

function flushNativeIpcQueue(): void {
  if (nativeIpcRunning) return;
  const next = pendingNativeIpcOp;
  if (!next) return;
  pendingNativeIpcOp = null;
  if (next.kind === "sync" && next.state.artworkBase64 && pendingNativeArtwork?.key === next.state.artworkKey) {
    pendingNativeArtwork = null;
  }
  nativeIpcRunning = true;
  try {
    const req = next.kind === "clear"
      ? invoke("clear_native_media_session")
      : invoke("sync_native_media_session", { state: next.state });
    void Promise.resolve(req)
      .catch(() => {})
      .finally(() => {
        nativeIpcRunning = false;
        flushNativeIpcQueue();
      });
  } catch {
    nativeIpcRunning = false;
    flushNativeIpcQueue();
  }
}

function queueNativeIpcSync(state: NativeMediaSessionState): void {
  if (state.artworkKey && state.artworkBase64) {
    pendingNativeArtwork = { key: state.artworkKey, base64: state.artworkBase64 };
  } else if (state.artworkKey && pendingNativeArtwork?.key === state.artworkKey) {
    state.artworkBase64 = pendingNativeArtwork.base64;
  } else if (!state.artworkKey || (pendingNativeArtwork && pendingNativeArtwork.key !== state.artworkKey)) {
    pendingNativeArtwork = null;
  }
  pendingNativeIpcOp = { kind: "sync", state };
  flushNativeIpcQueue();
}

function queueNativeIpcClear(): void {
  pendingNativeArtwork = null;
  pendingNativeIpcOp = { kind: "clear" };
  flushNativeIpcQueue();
}

function syncNativeBgActive(active: boolean): void {
  const bridge = getAndroidBridge();
  if (typeof bridge?.setBackgroundPlayActive !== "function") return;
  if (lastNativeBgActive === active && lastNativeBgBridge === bridge) return;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    bridge.setBackgroundPlayActive(active);
    lastNativeBgActive = active;
    lastNativeBgBridge = bridge;
  } catch { /* ignore */ }
}

function syncWebSession(owner: OwnerState, syncPosition: boolean, positionOnly = false): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !navigator.mediaSession) return;
  const ms = navigator.mediaSession;
  const suppressIosMuted = isIos && owner.muted;
  if (!positionOnly) {
    const artKey = owner.artwork?.key ?? "";
    const metaDigest = `${owner.title}\0${owner.artist}\0${owner.album}\0${artKey}`;
    if (metaDigest !== lastWebMetaDigest) {
      lastWebMetaDigest = metaDigest;
      if (typeof MediaMetadata !== "undefined") {
        try {
          ms.metadata = new MediaMetadata({
            title: owner.title,
            artist: owner.artist,
            album: owner.album,
            artwork: owner.artwork
              ? [{ src: owner.artwork.dataUrl, sizes: `${owner.artwork.width}x${owner.artwork.height}`, type: "image/jpeg" }]
              : [],
          });
        } catch { /* ignore */ }
      }
    }
    syncIosWebAudioSession(owner.muted);
    const targetPlaybackState: MediaSessionPlaybackState = suppressIosMuted
      ? "none"
      : (owner.playing ? "playing" : "paused");
    if (targetPlaybackState !== lastWebPlaybackState) {
      lastWebPlaybackState = targetPlaybackState;
      try {
        ms.playbackState = targetPlaybackState;
      } catch { /* ignore */ }
    }

    const handlersDigest = `${owner.canPrev ? 1 : 0}:${owner.canNext ? 1 : 0}`;
    if (handlersDigest !== lastWebHandlersDigest) {
      lastWebHandlersDigest = handlersDigest;
      setWebActionHandler("play", () => activeOwner?.handlers.onPlay());
      setWebActionHandler("pause", () => activeOwner?.handlers.onPause());
      setWebActionHandler("previoustrack", owner.canPrev ? () => {
        if (activeOwner?.canPrev) activeOwner.handlers.onPrev?.();
      } : null);
      setWebActionHandler("nexttrack", owner.canNext ? () => {
        if (activeOwner?.canNext) activeOwner.handlers.onNext?.();
      } : null);
      setWebActionHandler("seekbackward", (details) => {
        if (!activeOwner) return;
        const offset = typeof details?.seekOffset === "number" && Number.isFinite(details.seekOffset) && details.seekOffset > 0
          ? details.seekOffset
          : DEFAULT_SEEK_STEP_SECS;
        handleOwnerSeekBy(activeOwner, -offset);
      });
      setWebActionHandler("seekforward", (details) => {
        if (!activeOwner) return;
        const offset = typeof details?.seekOffset === "number" && Number.isFinite(details.seekOffset) && details.seekOffset > 0
          ? details.seekOffset
          : DEFAULT_SEEK_STEP_SECS;
        handleOwnerSeekBy(activeOwner, offset);
      });
      setWebActionHandler("seekto", (details) => {
        if (!activeOwner || typeof details?.seekTime !== "number" || !Number.isFinite(details.seekTime)) return;
        const dur = safeDuration(activeOwner.handlers.getVideo()?.duration ?? activeOwner.duration);
        const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, details.seekTime)) : Math.max(0, details.seekTime);
        activeOwner.handlers.onSeekTo(target);
      });
      setWebActionHandler("stop", () => {
        if (activeOwner) handleOwnerStop(activeOwner);
      });
    }
  }

  if (syncPosition && typeof ms.setPositionState === "function") {
    const dur = safeDuration(owner.duration);
    if (!suppressIosMuted && dur > 0) {
      try {
        ms.setPositionState({
          duration: dur,
          position: safePosition(owner.position, dur),
          playbackRate: safeRate(owner.playbackRate),
        });
        lastWebPositionHadDur = true;
      } catch { /* ignore */ }
    } else if (lastWebPositionHadDur) {
      try {
        ms.setPositionState();
      } catch { /* ignore */ }
      lastWebPositionHadDur = false;
    }
  }
}

function enqueueIosNativeIpc(run: () => Promise<unknown>): Promise<void> {
  const next = iosNativeIpcTail.then(() => {
    try {
      return Promise.resolve(run()).then(() => undefined, () => undefined);
    } catch {
      return undefined;
    }
  });
  iosNativeIpcTail = next;
  return next;
}

/** Clear the pending iOS unmute flag once `video.muted = false` has been applied or cancelled. */
export function finishIosUnmute(invalidateDigest = false): void {
  iosPendingUnmuteLegacy = false;
  if (invalidateDigest) {
    lastIosSyncDigest = "";
    iosPlaybackApplied = false;
  }
}

function syncIosPlaybackActivation(backgroundPlay: boolean, forceSync: boolean, buffering = false): Promise<void> {
  cancelDeferredRelease();
  syncIosWebAudioSession(false);
  if (!hasTauriInvoke()) {
    iosPlaybackApplied = true;
    return Promise.resolve();
  }
  const owner = activeOwner;
  const bg = owner ? owner.backgroundPlay : backgroundPlay;
  const iosDigest = `1:${bg ? 1 : 0}:0:${buffering ? 1 : 0}`;
  let waitTask: Promise<void>;
  if (!forceSync && iosDigest === lastIosSyncDigest && iosNativeSessionActive && iosPlaybackApplied) {
    waitTask = iosNativeIpcTail;
  } else {
    lastIosSyncDigest = iosDigest;
    iosNativeSessionActive = true;
    iosPlaybackApplied = false;
    const dur = owner ? safeDuration(owner.duration) : 0;
    const pos = owner ? safePosition(owner.position, dur) : 0;
    const payload: NativeMediaSessionState = {
      title: owner?.title || "HGhubX",
      artist: owner?.artist || "",
      album: owner?.album || "HGhubX",
      playing: true,
      positionMs: Math.round(pos * 1000),
      durationMs: Math.round(dur * 1000),
      playbackRate: owner ? safeRate(owner.playbackRate) : 1,
      canPrev: owner?.canPrev ?? false,
      canNext: owner?.canNext ?? false,
      backgroundPlay: bg,
      muted: false,
      buffering,
      artworkKey: owner?.artwork?.key ?? "",
      artworkBase64: undefined,
    };
    waitTask = enqueueIosNativeIpc(() =>
      Promise.resolve(invoke("sync_native_media_session", { state: payload })).then(() => {
        if (iosNativeSessionActive && lastIosSyncDigest === iosDigest) {
          iosPlaybackApplied = true;
        }
      }),
    );
  }
  return Promise.race([
    waitTask,
    new Promise<void>((resolve) => {
      if (typeof window !== "undefined") window.setTimeout(resolve, IOS_UNMUTE_SYNC_TIMEOUT_MS);
      else resolve();
    }),
  ]);
}

/**
 * Begin a token-tracked iOS exclusive `AVAudioSession` activation BEFORE unmuting or
 * starting/resuming unmuted `<video>` playback so host activation completes before
 * WebKit.GPU starts audio output.
 */
export function beginIosAudioPlaybackPrep(
  backgroundPlay: boolean,
  forceSync = true,
  buffering = false,
): { done: Promise<void>; finish: (invalidateDigest?: boolean) => void } {
  if (!isIos) {
    return { done: Promise.resolve(), finish: () => {} };
  }
  const token = ++iosAudioPrepSeq;
  activeIosAudioPreps.add(token);
  let finished = false;
  const finish = (invalidateDigest = false) => {
    if (finished) return;
    finished = true;
    activeIosAudioPreps.delete(token);
    if (invalidateDigest) {
      lastIosSyncDigest = "";
      iosPlaybackApplied = false;
    }
  };
  const done = syncIosPlaybackActivation(backgroundPlay, forceSync, buffering);
  return { done, finish };
}

/**
 * Pre-activate iOS AVAudioSession as exclusive Playback BEFORE clearing `video.muted`,
 * so native category/active transitions complete before WebKit.GPU starts unmuted audio.
 */
export async function prepareIosUnmute(backgroundPlay: boolean, forceSync = true, buffering = false): Promise<void> {
  if (!isIos) return;
  iosPendingUnmuteLegacy = true;
  await syncIosPlaybackActivation(backgroundPlay, forceSync, buffering);
}

function syncNativeSession(owner: OwnerState, immediate: boolean, forcePosition = false): void {
  if (isIos && hasTauriInvoke()) {
    // While an unmute or unmuted-play pre-activation is in flight, keep its
    // `playing: true, muted: false` sync authoritative until `<video>` finishes starting.
    if (!(isIosAudioPrepPending() && !owner.muted && !owner.playing)) {
      // iOS Control Center / Lockscreen / Dynamic Island read metadata, artwork, and position
      // from Web navigator.mediaSession; only sync (playing, backgroundPlay, muted, buffering, pipActive)
      // transitions to native AVAudioSession so 1.5s position ticks never spam IPC.
      const iosBuffering = owner.playing && !owner.muted && owner.buffering;
      const iosPip = owner.pipActive;
      const iosDigest = `${owner.playing ? 1 : 0}:${owner.backgroundPlay ? 1 : 0}:${owner.muted ? 1 : 0}:${iosBuffering ? 1 : 0}:${iosPip ? 1 : 0}`;
      if (iosDigest !== lastIosSyncDigest) {
        lastIosSyncDigest = iosDigest;
        iosNativeSessionActive = true;
        if (owner.muted && !iosPip) iosPlaybackApplied = false;
        const dur = safeDuration(owner.duration);
        const pos = safePosition(owner.position, dur);
        const payload: NativeMediaSessionState = {
          title: owner.title,
          artist: owner.artist,
          album: owner.album,
          playing: owner.playing,
          positionMs: Math.round(pos * 1000),
          durationMs: Math.round(dur * 1000),
          playbackRate: safeRate(owner.playbackRate),
          canPrev: owner.canPrev,
          canNext: owner.canNext,
          backgroundPlay: owner.backgroundPlay,
          muted: owner.muted,
          buffering: iosBuffering,
          pipActive: iosPip,
          artworkKey: owner.artwork?.key ?? "",
          artworkBase64: undefined,
        };
        const activatingPlayback = owner.playing && !owner.muted;
        void enqueueIosNativeIpc(() =>
          Promise.resolve(invoke("sync_native_media_session", { state: payload })).then(() => {
            if (activatingPlayback && iosNativeSessionActive && lastIosSyncDigest === iosDigest) {
              iosPlaybackApplied = true;
            }
          }),
        );
      }
    }
  }

  const bridge = getAndroidBridge();
  const video = owner.handlers.getVideo();
  const playWanted = Boolean(video && !video.ended && isVideoPlayWanted(video));
  // Never keep Android WebView resumed in background once playback is paused and not wanted.
  const bgActive = owner.backgroundPlay && (owner.playing || playWanted);
  syncNativeBgActive(bgActive);
  const hasAndroidBridge = typeof bridge?.updateMediaSession === "function";
  const useHarmonyIpc = !hasAndroidBridge && isHarmony && hasTauriInvoke();
  if (!hasAndroidBridge && !useHarmonyIpc) return;

  const artKey = owner.artwork?.key ?? "";
  const dur = safeDuration(owner.duration);
  const pos = safePosition(owner.position, dur);
  const posMs = Math.round(pos * 1000);
  const durMs = Math.round(dur * 1000);
  const rate = safeRate(owner.playbackRate);

  if (hasAndroidBridge && bridge?.updateMediaSession) {
    const labels = {
      channel: sanitizeText(tr("feed.playbackControls"), 64),
      play: sanitizeText(tr("common.play"), 32),
      pause: sanitizeText(tr("common.pause"), 32),
      next: sanitizeText(tr("feed.next"), 32),
      prev: sanitizeText(tr("feed.previous"), 32),
    };
    const androidFullDigest = [
      owner.title,
      owner.artist,
      owner.album,
      owner.playing ? 1 : 0,
      durMs,
      rate,
      owner.canPrev ? 1 : 0,
      owner.canNext ? 1 : 0,
      owner.backgroundPlay ? 1 : 0,
      artKey,
      labels.channel,
      labels.play,
      labels.pause,
      labels.next,
      labels.prev,
    ].join("\0");
    // Resending artworkBase64 on pause->play ensures a restarted MediaPlaybackService recovers cover art.
    const resumingFromPause = lastAndroidPlaying === false && owner.playing;
    const sendArtwork = Boolean(
      artKey
      && owner.artwork?.base64
      && (artKey !== lastNativeArtworkKey || resumingFromPause || !lastAndroidSessionSent),
    );
    const canSendPositionOnly = lastAndroidSessionSent
      && !sendArtwork
      && owner.playing
      && lastAndroidPlaying === true
      && androidFullDigest === lastAndroidFullDigest;

    if (canSendPositionOnly) {
      try {
        bridge.updateMediaSession(JSON.stringify({
          positionOnly: true,
          playing: true,
          positionMs: posMs,
          durationMs: durMs,
          playbackRate: rate,
          forcePosition,
        }));
      } catch { /* ignore */ }
      return;
    }

    const payload: Record<string, unknown> = {
      title: owner.title,
      artist: owner.artist,
      album: owner.album,
      playing: owner.playing,
      positionMs: posMs,
      durationMs: durMs,
      playbackRate: rate,
      canPrev: owner.canPrev,
      canNext: owner.canNext,
      backgroundPlay: owner.backgroundPlay,
      resumeAvailable: owner.androidPaused,
      artworkKey: artKey,
      forcePosition,
      labels,
    };
    if (sendArtwork && owner.artwork) {
      payload.artworkBase64 = owner.artwork.base64;
    }
    try {
      bridge.updateMediaSession(JSON.stringify(payload));
      lastNativeArtworkKey = artKey;
      lastAndroidFullDigest = androidFullDigest;
      lastAndroidPlaying = owner.playing;
      lastAndroidSessionSent = true;
    } catch { /* ignore */ }
    return;
  }

  if (useHarmonyIpc) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const effectiveBgPlay = owner.backgroundPlay || owner.pipActive;
    const harmonyDigest = `${owner.title}\0${owner.artist}\0${owner.album}\0${owner.playing ? 1 : 0}\0${durMs}\0${rate}\0${owner.canPrev ? 1 : 0}\0${owner.canNext ? 1 : 0}\0${effectiveBgPlay ? 1 : 0}\0${artKey}`;
    const expectedPosMs = lastHarmonySyncPlaying
      ? lastHarmonySyncPosMs + Math.max(0, now - lastHarmonySyncAtMs) * lastHarmonySyncRate
      : lastHarmonySyncPosMs;
    const driftThresholdMs = immediate ? 500 : 2000;
    const positionDrifted = forcePosition || Math.abs(posMs - expectedPosMs) >= driftThresholdMs;
    const sendArtwork = Boolean(
      artKey
      && owner.artwork?.base64
      && (artKey !== lastNativeArtworkKey || (!lastHarmonySyncPlaying && owner.playing)),
    );
    if (harmonyDigest !== lastHarmonySyncDigest || positionDrifted || sendArtwork) {
      const baseState: NativeMediaSessionState = {
        title: owner.title,
        artist: owner.artist,
        album: owner.album,
        playing: owner.playing,
        positionMs: posMs,
        durationMs: durMs,
        playbackRate: rate,
        canPrev: owner.canPrev,
        canNext: owner.canNext,
        backgroundPlay: effectiveBgPlay,
        artworkKey: artKey,
      };
      if (sendArtwork && owner.artwork) {
        baseState.artworkBase64 = owner.artwork.base64;
      }
      lastHarmonySyncDigest = harmonyDigest;
      lastHarmonySyncPosMs = posMs;
      lastHarmonySyncAtMs = now;
      lastHarmonySyncPlaying = baseState.playing;
      lastHarmonySyncRate = rate;
      lastNativeArtworkKey = artKey;
      queueNativeIpcSync(baseState);
    }
  }
}

function syncOwnerNativePip(owner: OwnerState): void {
  syncNativePipState({
    enabled: owner.autoPip,
    playing: owner.playing,
    canPrev: owner.canPrev,
    canNext: owner.canNext,
    video: owner.handlers.getVideo(),
    labels: {
      play: sanitizeText(tr("common.play"), 32),
      pause: sanitizeText(tr("common.pause"), 32),
      prev: sanitizeText(tr("feed.previous"), 32),
      next: sanitizeText(tr("feed.next"), 32),
    },
  });
}

function computeOwnerStateDigest(owner: OwnerState): string {
  const video = owner.handlers.getVideo();
  const playWanted = Boolean(video && !video.ended && isVideoPlayWanted(video));
  const durTenths = Math.round(safeDuration(owner.duration) * 10);
  return [
    owner.ownerId,
    owner.title,
    owner.artist,
    owner.album,
    owner.playing ? 1 : 0,
    owner.buffering ? 1 : 0,
    playWanted ? 1 : 0,
    owner.muted ? 1 : 0,
    durTenths,
    safeRate(owner.playbackRate),
    owner.canPrev ? 1 : 0,
    owner.canNext ? 1 : 0,
    owner.backgroundPlay ? 1 : 0,
    owner.autoPip ? 1 : 0,
    owner.pipActive ? 1 : 0,
    owner.bgKeepAlive ? 1 : 0,
    owner.androidPaused ? 1 : 0,
    owner.artwork?.key ?? "",
  ].join("\0");
}

function publishOwner(
  owner: OwnerState,
  immediate: boolean,
  reason: PublishReason = immediate ? "state" : "position",
): void {
  if (activeOwner?.ownerId !== owner.ownerId) return;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const stateDigest = computeOwnerStateDigest(owner);
  const stateChanged = stateDigest !== lastPublishedStateDigest;
  const dur = safeDuration(owner.duration);
  const pos = safePosition(owner.position, dur);
  const rate = safeRate(owner.playbackRate);

  if (reason === "resize") {
    syncOwnerNativePip(owner);
    if (!stateChanged) return;
  }

  if (!immediate && !stateChanged) {
    if (now - lastPositionSyncAt < POSITION_SYNC_INTERVAL_MS) return;
    lastPositionSyncAt = now;
    if (lastPublishedClock) {
      const elapsedSecs = Math.max(0, (now - lastPublishedClock.at) / 1000);
      const expectedPos = lastPublishedClock.playing
        ? lastPublishedClock.position + elapsedSecs * lastPublishedClock.rate
        : lastPublishedClock.position;
      if (Math.abs(pos - expectedPos) < POSITION_DRIFT_RESYNC_SECS) {
        return;
      }
    }
  } else if (immediate && !stateChanged && reason === "state" && lastPublishedClock) {
    const elapsedSecs = Math.max(0, (now - lastPublishedClock.at) / 1000);
    const expectedPos = lastPublishedClock.playing
      ? lastPublishedClock.position + elapsedSecs * lastPublishedClock.rate
      : lastPublishedClock.position;
    if (Math.abs(pos - expectedPos) < POSITION_DRIFT_RESYNC_SECS) {
      return;
    }
  }

  const positionOnly = !stateChanged && (reason === "position" || reason === "seek");
  lastPositionSyncAt = now;
  lastPublishedStateDigest = stateDigest;
  lastPublishedClock = { playing: owner.playing, position: pos, duration: dur, rate, at: now };
  syncWebSession(owner, true, positionOnly);
  syncNativeSession(owner, immediate, reason === "seek");
  if (!positionOnly) {
    syncOwnerNativePip(owner);
  }
  notifyActiveControls();
}

function cancelDeferredRelease(): void {
  if (deferredReleaseTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(deferredReleaseTimer);
    deferredReleaseTimer = null;
  }
}

function detachActiveOwnerDigests(): void {
  lastWebMetaDigest = "";
  lastWebHandlersDigest = "";
  lastWebPlaybackState = "";
  lastWebPositionHadDur = false;
  lastNativeArtworkKey = "";
  lastPositionSyncAt = 0;
  lastPublishedStateDigest = "";
  lastPublishedClock = null;
  lastAndroidFullDigest = "";
  lastAndroidPlaying = null;
  lastAndroidSessionSent = false;
  lastHarmonySyncDigest = "";
  lastHarmonySyncPosMs = 0;
  lastHarmonySyncAtMs = 0;
  lastHarmonySyncPlaying = false;
  lastHarmonySyncRate = 1;
}

function finalizeMediaSessionTeardown(): void {
  cancelDeferredRelease();
  detachActiveOwnerDigests();

  if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
    const ms = navigator.mediaSession;
    try { ms.playbackState = "none"; } catch { /* ignore */ }
    try { ms.metadata = null; } catch { /* ignore */ }
    try { ms.setPositionState?.(); } catch { /* ignore */ }
    const actions: MediaSessionAction[] = [
      "play", "pause", "previoustrack", "nexttrack", "seekbackward", "seekforward", "seekto", "stop",
    ];
    for (const action of actions) setWebActionHandler(action, null);
  }

  const bridge = getAndroidBridge();
  try { bridge?.clearMediaSession?.(); } catch { /* ignore */ }
  lastNativeBgActive = null;
  lastNativeBgBridge = undefined;
  syncNativeBgActive(false);
  const hadIosSession = iosNativeSessionActive;
  iosNativeSessionActive = false;
  iosPlaybackApplied = false;
  iosPendingUnmuteLegacy = false;
  activeIosAudioPreps.clear();
  lastIosSyncDigest = "";
  syncIosWebAudioSession(true);
  if (isIos && hadIosSession && hasTauriInvoke()) {
    void enqueueIosNativeIpc(() => invoke("clear_native_media_session"));
  }
  if (isHarmony && hasTauriInvoke()) {
    queueNativeIpcClear();
  }
  clearNativePipState();
  notifyActiveControls();
}

function ensureDeferredReleaseVisibilityFlush(): void {
  if (deferredReleaseVisibilityBound || typeof document === "undefined") return;
  deferredReleaseVisibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && deferredReleaseTimer !== null && !activeOwner) {
      finalizeMediaSessionTeardown();
    }
  });
}

function scheduleForegroundUnmountRelease(ownerId: number): void {
  if (activeOwner?.ownerId !== ownerId) return;
  restoreDuckedVolume(activeOwner.handlers.getVideo());
  activeOwner = null;
  notifyActiveControls();
  detachActiveOwnerDigests();
  if (typeof window === "undefined") {
    finalizeMediaSessionTeardown();
    return;
  }
  ensureDeferredReleaseVisibilityFlush();
  cancelDeferredRelease();
  deferredReleaseTimer = window.setTimeout(() => {
    deferredReleaseTimer = null;
    if (!activeOwner) {
      finalizeMediaSessionTeardown();
    }
  }, INACTIVE_RELEASE_GRACE_MS);
}

function releaseMediaSession(ownerId: number): void {
  if (activeOwner?.ownerId !== ownerId) return;
  restoreDuckedVolume(activeOwner.handlers.getVideo());
  activeOwner = null;
  notifyActiveControls();
  finalizeMediaSessionTeardown();
}

export type UseMediaSessionOptions = {
  /** True only when this player is active and has playable media. */
  active: boolean;
  getVideo: () => HTMLVideoElement | null;
  backgroundPlay: boolean;
  autoPip?: boolean;
  title: string;
  artist?: string;
  album?: string;
  posterUrl?: string;
  /** Changes on item/episode/segment switch to refresh metadata & artwork cleanly. */
  mediaKey: string;
  playing?: boolean;
  muted?: boolean;
  duration?: number;
  playbackRate?: number;
  canPrev?: boolean;
  canNext?: boolean;
  onPlay: () => void;
  onPause: () => void;
  onToggle?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSeekTo: (seconds: number) => void;
  onStop?: () => void;
};

/**
 * Bind an active player to standard Web MediaSession and native platform bridges
 * (Android `MediaPlaybackService` via `__HG_ANDROID__`, iOS `AVAudioSession` and
 * HarmonyOS `@kit.AVSessionKit` via Tauri `sync_native_media_session` /
 * `clear_native_media_session` & `hg:media-action`) with strict single-owner token guards.
 */
export function useMediaSession(options: UseMediaSessionOptions): void {
  const locale = useLocale();
  const ownerIdRef = useRef<number>(0);
  if (!ownerIdRef.current) ownerIdRef.current = ++ownerSeq;
  const ownerId = ownerIdRef.current;

  const [docHidden, setDocHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  const [nativePip, setNativePip] = useState(isNativePipActive);
  const [webPip, setWebPip] = useState(() => isVideoInWebPip(options.getVideo()));
  const [bgKeepAlive, setBgKeepAlive] = useState(false);
  const bgKeepAliveRef = useRef(false);
  // A paused Android card owns transport controls, not permission to load or auto-resume media.
  const pausedAndroidKey = useRef<string | null>(null);
  const bgPauseTimerRef = useRef<number | null>(null);
  const releaseGraceTimerRef = useRef<number | null>(null);
  const rateDebounceTimerRef = useRef<number | null>(null);
  const lastNonRateSyncSigRef = useRef("");
  const clearRateDebounce = () => {
    if (rateDebounceTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(rateDebounceTimerRef.current);
      rateDebounceTimerRef.current = null;
    }
  };
  const stoppedHiddenRef = useRef(false);
  const recentPlayingAtRef = useRef(0);
  const lastLocaleRef = useRef(locale);
  const artworkRef = useRef<{
    mediaKey: string;
    posterUrl: string;
    art: CapturedArtwork | null;
    fromPoster: boolean;
    posterPending: boolean;
    settled: boolean;
    frameInFlight: boolean;
    frameAttempts: number;
    lastFrameAttemptAt: number;
    frameBlocked: boolean;
  }>({
    mediaKey: "",
    posterUrl: "",
    art: null,
    fromPoster: false,
    posterPending: false,
    settled: false,
    frameInFlight: false,
    frameAttempts: 0,
    lastFrameAttemptAt: 0,
    frameBlocked: false,
  });

  const tryCaptureVideoFrameAsync = async (
    video: HTMLVideoElement | null,
    mediaKey: string,
    signal?: { cancelled: boolean },
  ): Promise<CapturedArtwork | null> => {
    const state = artworkRef.current;
    if (
      isLinuxWebKit
      || state.art
      || state.mediaKey !== mediaKey
      || !state.settled
      || state.posterPending
      || state.frameInFlight
      || state.frameBlocked
      || state.frameAttempts >= FRAME_ARTWORK_MAX_ATTEMPTS
      || (typeof document !== "undefined" && document.hidden)
      || !video
      || video.readyState < 2
      || video.videoWidth <= 0
      || video.videoHeight <= 0
    ) {
      return null;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (state.lastFrameAttemptAt > 0 && now - state.lastFrameAttemptAt < FRAME_ARTWORK_COOLDOWN_MS) {
      return null;
    }
    state.lastFrameAttemptAt = now;
    state.frameAttempts += 1;
    state.frameInFlight = true;
    try {
      const { art, tainted } = await captureVideoFrameArtworkAsync(video, signal);
      if (signal?.cancelled || artworkRef.current.mediaKey !== mediaKey) return null;
      if (art) {
        artworkRef.current.art = art;
        artworkRef.current.fromPoster = false;
        return art;
      }
      if (tainted || artworkRef.current.frameAttempts >= FRAME_ARTWORK_MAX_ATTEMPTS) {
        artworkRef.current.frameBlocked = true;
      }
      return null;
    } finally {
      if (artworkRef.current.mediaKey === mediaKey) {
        artworkRef.current.frameInFlight = false;
      }
    }
  };

  const latest = useRef(options);
  latest.current = options;

  const clearBgPauseTimer = () => {
    if (bgPauseTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(bgPauseTimerRef.current);
      bgPauseTimerRef.current = null;
    }
  };

  const isInAnyPip = (video: HTMLVideoElement | null): boolean => (
    isVideoInWebPip(video)
    || (isNativePipActive() && latest.current.active)
  );

  const releaseBackgroundKeepAlive = () => {
    pausedAndroidKey.current = null;
    clearBgPauseTimer();
    recentPlayingAtRef.current = 0;
    stoppedHiddenRef.current = true;
    bgKeepAliveRef.current = false;
    if (activeOwner?.ownerId === ownerId) {
      activeOwner.bgKeepAlive = false;
    }
    setBgKeepAlive(false);
    releaseMediaSession(ownerId);
  };

  const armBackgroundPause = () => {
    if (bgPauseTimerRef.current !== null || typeof window === "undefined") return;
    const key = latest.current.mediaKey;
    bgPauseTimerRef.current = window.setTimeout(() => {
      bgPauseTimerRef.current = null;
      const cur = latest.current;
      if (!document.hidden || !bgKeepAliveRef.current || activeOwner?.ownerId !== ownerId
        || cur.mediaKey !== key || !cur.active || !cur.backgroundPlay) return;
      const video = cur.getVideo();
      if (isInAnyPip(video) || (video ? !video.paused && !video.ended : cur.playing)) return;
      if (isAndroid && video && !video.ended && isVideoPlayWanted(video)) {
        // Recovery window expired. Stop loading, but leave explicit Play available.
        activeOwner.handlers.onPause();
      } else {
        releaseBackgroundKeepAlive();
      }
    }, BG_PAUSE_GRACE_MS);
  };

  useEffect(() => {
    if (!isAndroid || typeof window === "undefined") return;
    const onSleep = () => {
      if (activeOwner?.ownerId === ownerId && document.hidden) releaseBackgroundKeepAlive();
    };
    window.addEventListener(SLEEP_TIMER_FIRED_EVENT, onSleep);
    return () => window.removeEventListener(SLEEP_TIMER_FIRED_EVENT, onSleep);
  }, [ownerId]);

  // Keep MediaSession ownership aligned across native Android PiP enter/exit/dismiss transitions.
  useEffect(() => subscribeNativePip(({ active: pipActive, dismissed }) => {
    setNativePip(pipActive);
    if (!pipActive && dismissed) {
      const cur = latest.current;
      const video = cur.getVideo();
      const isPlaying = video
        ? ((!video.paused || (isAndroid && isVideoPlayWanted(video))) && !video.ended)
        : Boolean(cur.playing);
      if (cur.backgroundPlay && cur.active && isPlaying) {
        bgKeepAliveRef.current = true;
        setBgKeepAlive(true);
      } else {
        stoppedHiddenRef.current = true;
        bgKeepAliveRef.current = false;
        setBgKeepAlive(false);
      }
    }
  }), []);

  // Track hidden transitions so MediaSession clears when suspended (backgroundPlay OFF)
  // and stays alive when backgroundPlay is ON for an active playback session.
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onVisibility = () => {
      const hidden = document.hidden;
      if (hidden) {
        const cur = latest.current;
        if (pausedAndroidKey.current === cur.mediaKey && cur.active && cur.backgroundPlay) return;
        const video = cur.getVideo();
        const inPip = isVideoInWebPip(video) || (isNativePipActive() && cur.active);
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const recentSystemPause = (isIos || isAndroid)
          && Boolean(video && video.paused && !video.ended && isVideoPlayWanted(video))
          && recentPlayingAtRef.current > 0
          && now - recentPlayingAtRef.current <= IOS_RECENT_PLAYING_WINDOW_MS;
        const isPlaying = Boolean(cur.playing || (video && !video.paused && !video.ended) || recentSystemPause);
        const isMuted = video ? isVideoEffectivelyMuted(video) : Boolean(cur.muted);
        const keep = cur.active && (inPip || (cur.backgroundPlay && isPlaying && !(isIos && isMuted)));
        bgKeepAliveRef.current = keep && cur.backgroundPlay;
        if (activeOwner?.ownerId === ownerId) {
          activeOwner.bgKeepAlive = bgKeepAliveRef.current;
        }
        if (bgKeepAliveRef.current) {
          if (isAndroid && !inPip && video?.paused && isVideoPlayWanted(video)) armBackgroundPause();
          syncNativeBgActive(true);
        }
        setBgKeepAlive(bgKeepAliveRef.current);
        if (!keep) {
          clearBgPauseTimer();
          releaseMediaSession(ownerId);
        }
        setDocHidden(true);
      } else {
        clearBgPauseTimer();
        pausedAndroidKey.current = null;
        bgKeepAliveRef.current = false;
        stoppedHiddenRef.current = false;
        if (isIos) {
          lastIosSyncDigest = "";
          iosPlaybackApplied = false;
        }
        if (activeOwner?.ownerId === ownerId) {
          activeOwner.bgKeepAlive = false;
        }
        setBgKeepAlive(false);
        setDocHidden(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [ownerId]);

  const videoEl = options.getVideo();
  if (options.playing && !docHidden && stoppedHiddenRef.current) {
    stoppedHiddenRef.current = false;
  }
  const inPip = isVideoInWebPip(videoEl)
    || (nativePip && options.active)
    || (webPip && options.active);
  const sessionEnabled = options.active
    && !stoppedHiddenRef.current
    && (!docHidden || inPip || (options.backgroundPlay && (bgKeepAlive || pausedAndroidKey.current === options.mediaKey)));

  const buildOwnerState = (): OwnerState => {
    const cur = latest.current;
    const video = cur.getVideo();
    const dur = safeDuration(video?.duration ?? cur.duration ?? 0);
    const pos = safePosition(video?.currentTime ?? 0, dur);
    const rate = safeRate(video?.playbackRate ?? cur.playbackRate ?? 1);
    const isPlaying = video ? (!video.paused && !video.ended) : Boolean(cur.playing);
    const androidPaused = pausedAndroidKey.current === cur.mediaKey;
    const isBuffering = Boolean(isPlaying && (!video || video.readyState < 3));
    const rawMuted = video ? isVideoEffectivelyMuted(video) : Boolean(cur.muted);
    const isMuted = isIos && isIosAudioPrepPending() && !cur.muted && (!video || video.volume > VOLUME_MUTE_EPSILON) ? false : rawMuted;
    if (isPlaying) {
      recentPlayingAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
    } else if (!video || video.ended || !isVideoPlayWanted(video)) {
      recentPlayingAtRef.current = 0;
    }
    return {
      ownerId,
      title: sanitizeText(cur.title, 200) || "HGhubX",
      artist: sanitizeText(cur.artist, 120),
      album: sanitizeText(cur.album, 120) || "HGhubX",
      playing: isPlaying,
      muted: isMuted,
      buffering: isBuffering,
      position: pos,
      duration: dur,
      playbackRate: rate,
      canPrev: !androidPaused && Boolean(cur.canPrev && cur.onPrev),
      canNext: !androidPaused && Boolean(cur.canNext && cur.onNext),
      backgroundPlay: cur.backgroundPlay,
      autoPip: Boolean(cur.autoPip),
      pipActive: isInAnyPip(video),
      bgKeepAlive: bgKeepAliveRef.current,
      androidPaused,
      artwork: artworkRef.current.mediaKey === cur.mediaKey ? artworkRef.current.art : null,
      handlers: {
        getVideo: () => latest.current.getVideo(),
        onPlay: () => {
          const current = latest.current;
          if (isAndroid && document.hidden && !isInAnyPip(current.getVideo())) {
            if (!current.active || !current.backgroundPlay || stoppedHiddenRef.current
              || current.mediaKey !== cur.mediaKey || activeOwner?.ownerId !== ownerId) return;
            if (consumeExpiredSleepTimer()) return;
            pausedAndroidKey.current = null;
            bgKeepAliveRef.current = true;
            activeOwner.bgKeepAlive = true;
            setBgKeepAlive(true);
            syncNativeBgActive(true);
            armBackgroundPause();
          }
          current.onPlay();
        },
        onPause: () => {
          recentPlayingAtRef.current = 0;
          const current = latest.current;
          current.onPause();
          const video = current.getVideo();
          if (typeof document === "undefined" || !document.hidden || isInAnyPip(video)) return;
          if (isAndroid && current.backgroundPlay && current.active && video && !video.ended
            && activeOwner?.ownerId === ownerId && current.mediaKey === cur.mediaKey) {
            clearBgPauseTimer();
            pausedAndroidKey.current = current.mediaKey;
            bgKeepAliveRef.current = false;
            setBgKeepAlive(false);
            // Publish before WebView timers sleep, even if the element was already paused.
            activeOwner = buildOwnerState();
            publishOwner(activeOwner, true, "state");
          } else {
            releaseBackgroundKeepAlive();
          }
        },
        onToggle: latest.current.onToggle ? () => latest.current.onToggle?.() : undefined,
        onPrev: latest.current.onPrev ? () => latest.current.onPrev?.() : undefined,
        onNext: latest.current.onNext ? () => latest.current.onNext?.() : undefined,
        onSeekTo: (seconds: number) => {
          if (pausedAndroidKey.current === null) latest.current.onSeekTo(seconds);
        },
        onStop: () => {
          pausedAndroidKey.current = null;
          clearBgPauseTimer();
          recentPlayingAtRef.current = 0;
          if (typeof document !== "undefined" && document.hidden) {
            stoppedHiddenRef.current = true;
            bgKeepAliveRef.current = false;
            setBgKeepAlive(false);
          }
          latest.current.onStop?.();
        },
      },
    };
  };

  // Claim ownership and sync metadata/playback state when active or metadata changes.
  useEffect(() => {
    if (releaseGraceTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(releaseGraceTimerRef.current);
      releaseGraceTimerRef.current = null;
    }
    if (!sessionEnabled) {
      pausedAndroidKey.current = null;
      clearRateDebounce();
      lastNonRateSyncSigRef.current = "";
      // Short foreground tab switches defer tearing down native MediaSession / PiP / artwork
      // so rapid Home <-> Category bounces do not thrash JNI/IPC; backgrounding or unmount releases immediately.
      if (
        typeof window !== "undefined"
        && typeof document !== "undefined"
        && !document.hidden
        && !options.active
        && activeOwner?.ownerId === ownerId
      ) {
        releaseGraceTimerRef.current = window.setTimeout(() => {
          releaseGraceTimerRef.current = null;
          releaseMediaSession(ownerId);
        }, INACTIVE_RELEASE_GRACE_MS);
        return;
      }
      releaseMediaSession(ownerId);
      return;
    }
    ensureNativeEventListener();
    const nonRateSig = [
      ownerId,
      options.mediaKey,
      options.title,
      options.artist ?? "",
      options.album ?? "",
      options.playing ? 1 : 0,
      options.muted ? 1 : 0,
      options.duration ?? 0,
      options.canPrev ? 1 : 0,
      options.canNext ? 1 : 0,
      options.backgroundPlay ? 1 : 0,
      options.autoPip ? 1 : 0,
      nativePip ? 1 : 0,
      webPip ? 1 : 0,
      bgKeepAlive ? 1 : 0,
      locale,
    ].join("\0");
    if (
      activeOwner?.ownerId === ownerId
      && lastNonRateSyncSigRef.current === nonRateSig
      && typeof window !== "undefined"
    ) {
      clearRateDebounce();
      rateDebounceTimerRef.current = window.setTimeout(() => {
        rateDebounceTimerRef.current = null;
        if (activeOwner?.ownerId !== ownerId) return;
        const next = buildOwnerState();
        activeOwner = next;
        publishOwner(next, true, "state");
      }, RATE_DEBOUNCE_MS);
      return;
    }
    clearRateDebounce();
    cancelDeferredRelease();
    lastNonRateSyncSigRef.current = nonRateSig;
    const state = buildOwnerState();
    const prevOwner = activeOwner;
    if (prevOwner && prevOwner.ownerId !== ownerId) {
      restoreDuckedVolume(prevOwner.handlers.getVideo());
      lastWebMetaDigest = "";
      lastWebHandlersDigest = "";
      lastWebPlaybackState = "";
      lastWebPositionHadDur = false;
      lastNativeArtworkKey = "";
      lastPublishedStateDigest = "";
      lastPublishedClock = null;
      lastAndroidFullDigest = "";
      lastAndroidPlaying = null;
      lastAndroidSessionSent = false;
      lastHarmonySyncDigest = "";
      lastHarmonySyncPosMs = 0;
      lastHarmonySyncAtMs = 0;
      lastHarmonySyncPlaying = false;
      lastHarmonySyncRate = 1;
    }
    if (lastLocaleRef.current !== locale) {
      lastLocaleRef.current = locale;
      // Locale change updates notification action labels even if owner fields are unchanged.
      lastPublishedStateDigest = "";
    }
    activeOwner = state;
    publishOwner(state, true, "state");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    ownerId,
    sessionEnabled,
    options.mediaKey,
    options.title,
    options.artist,
    options.album,
    options.playing,
    options.muted,
    options.duration,
    options.playbackRate,
    options.canPrev,
    options.canNext,
    options.backgroundPlay,
    options.autoPip,
    nativePip,
    webPip,
    bgKeepAlive,
    locale,
  ]);

  // Capture bounded cover artwork (or video-frame fallback) off-band without leaking URLs.
  useEffect(() => {
    if (!sessionEnabled) return undefined;
    const posterUrl = options.posterUrl || "";
    const hasSafePoster = isSafeLocalArtworkUrl(posterUrl);
    const mediaKey = options.mediaKey;
    if (artworkRef.current.mediaKey !== mediaKey) {
      artworkRef.current = {
        mediaKey,
        posterUrl,
        art: null,
        fromPoster: false,
        posterPending: hasSafePoster,
        settled: false,
        frameInFlight: false,
        frameAttempts: 0,
        lastFrameAttemptAt: 0,
        frameBlocked: false,
      };
    } else if (artworkRef.current.posterUrl !== posterUrl) {
      artworkRef.current.posterUrl = posterUrl;
      if (!artworkRef.current.fromPoster) {
        artworkRef.current.posterPending = hasSafePoster;
        artworkRef.current.frameAttempts = 0;
        artworkRef.current.lastFrameAttemptAt = 0;
        artworkRef.current.frameBlocked = false;
      }
    }
    if (artworkRef.current.fromPoster && artworkRef.current.art) {
      artworkRef.current.posterPending = false;
      artworkRef.current.settled = true;
      return undefined;
    }
    if (hasSafePoster) {
      const cached = artworkCache.get(posterUrl);
      if (cached) {
        putArtworkCache(posterUrl, cached);
        artworkRef.current = {
          mediaKey,
          posterUrl,
          art: cached,
          fromPoster: true,
          posterPending: false,
          settled: true,
          frameInFlight: false,
          frameAttempts: 0,
          lastFrameAttemptAt: 0,
          frameBlocked: false,
        };
        if (activeOwner?.ownerId === ownerId) {
          const next = buildOwnerState();
          activeOwner = next;
          publishOwner(next, true);
        }
        return undefined;
      }
    }
    const signal = { cancelled: false };
    artworkRef.current.posterPending = hasSafePoster;
    const runCapture = () => {
      if (signal.cancelled || latest.current.mediaKey !== mediaKey) return;
      if (artworkRef.current.mediaKey === mediaKey) {
        artworkRef.current.settled = true;
      }
      if (!hasSafePoster) {
        artworkRef.current.posterPending = false;
        if (!artworkRef.current.art) {
          void tryCaptureVideoFrameAsync(latest.current.getVideo(), mediaKey, signal).then((frame) => {
            if (signal.cancelled || !frame || latest.current.mediaKey !== mediaKey) return;
            if (activeOwner?.ownerId === ownerId) {
              const next = buildOwnerState();
              activeOwner = next;
              publishOwner(next, true);
            }
          });
        }
        return;
      }
      void capturePosterArtwork(posterUrl, signal).then((art) => {
        if (artworkRef.current.mediaKey === mediaKey && artworkRef.current.posterUrl === posterUrl) {
          artworkRef.current.posterPending = false;
        }
        if (signal.cancelled || latest.current.mediaKey !== mediaKey) return;
        if (art) {
          artworkRef.current = {
            mediaKey,
            posterUrl,
            art,
            fromPoster: true,
            posterPending: false,
            settled: true,
            frameInFlight: false,
            frameAttempts: 0,
            lastFrameAttemptAt: 0,
            frameBlocked: false,
          };
          if (activeOwner?.ownerId === ownerId) {
            const next = buildOwnerState();
            activeOwner = next;
            publishOwner(next, true);
          }
          return;
        }
        // Fallback to a bounded frame from the active <video> if poster is unavailable/tainted.
        if (!artworkRef.current.art) {
          void tryCaptureVideoFrameAsync(latest.current.getVideo(), mediaKey, signal).then((frame) => {
            if (signal.cancelled || !frame || latest.current.mediaKey !== mediaKey) return;
            if (activeOwner?.ownerId === ownerId) {
              const next = buildOwnerState();
              activeOwner = next;
              publishOwner(next, true);
            }
          });
        }
      });
    };
    const debounceTimer = typeof window !== "undefined"
      ? window.setTimeout(runCapture, ARTWORK_CAPTURE_DEBOUNCE_MS)
      : null;
    if (debounceTimer === null) {
      runCapture();
    }
    return () => {
      signal.cancelled = true;
      if (debounceTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(debounceTimer);
      }
      if (artworkRef.current.mediaKey === mediaKey && artworkRef.current.posterUrl === posterUrl) {
        artworkRef.current.posterPending = false;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, sessionEnabled, options.mediaKey, options.posterUrl]);

  // Observe native <video> playback & clock events without forcing React re-renders.
  useEffect(() => {
    if (!sessionEnabled) return undefined;
    const video = options.getVideo();
    if (!video) return undefined;

    let lastObservedMuted = isVideoEffectivelyMuted(video);
    let lastRawMutedProp = Boolean(video.muted);
    let volumeDebounceTimer: number | null = null;

    const clearVolumeDebounce = () => {
      if (volumeDebounceTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(volumeDebounceTimer);
        volumeDebounceTimer = null;
      }
    };

    const sync = (immediate: boolean, reason: PublishReason) => {
      if (activeOwner?.ownerId !== ownerId) return;
      if (immediate) clearRateDebounce();
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (!immediate && now - lastPositionSyncAt < POSITION_SYNC_INTERVAL_MS) {
        if (!video.paused && !video.ended) {
          recentPlayingAtRef.current = now;
        } else if (video.ended || !isVideoPlayWanted(video)) {
          recentPlayingAtRef.current = 0;
        }
        return;
      }
      const next = buildOwnerState();
      const hiddenNow = typeof document !== "undefined" && document.hidden;
      if (hiddenNow && bgKeepAliveRef.current && !isInAnyPip(video)) {
        if (next.playing) {
          clearBgPauseTimer();
        } else if (!isVideoPlayWanted(video)) {
          releaseBackgroundKeepAlive();
          return;
        } else {
          armBackgroundPause();
        }
      } else {
        clearBgPauseTimer();
      }
      activeOwner = next;
      publishOwner(next, immediate, reason);
    };

    const frameSignal = { cancelled: false };
    const onStateImmediate = () => sync(true, "state");
    const onSteadyFrame = () => {
      sync(true, "state");
      const mediaKey = latest.current.mediaKey;
      const artState = artworkRef.current;
      if (artState.settled && !artState.art && !artState.posterPending && !artState.frameBlocked && !artState.frameInFlight) {
        void tryCaptureVideoFrameAsync(video, mediaKey, frameSignal).then((frame) => {
          if (frameSignal.cancelled || !frame || latest.current.mediaKey !== mediaKey) return;
          if (activeOwner?.ownerId === ownerId) {
            const next = buildOwnerState();
            activeOwner = next;
            publishOwner(next, true);
          }
        });
      }
    };
    const onSeeked = () => sync(true, "seek");
    const onResize = () => sync(true, "resize");
    const onTimeUpdate = () => sync(false, "position");
    const onRateChange = () => {
      if (typeof window === "undefined") {
        sync(true, "state");
        return;
      }
      clearRateDebounce();
      rateDebounceTimerRef.current = window.setTimeout(() => {
        rateDebounceTimerRef.current = null;
        sync(true, "state");
      }, RATE_DEBOUNCE_MS);
    };
    const onVolumeChange = () => {
      const nextRawMutedProp = Boolean(video.muted);
      const nextMuted = isVideoEffectivelyMuted(video);
      const mutedPropFlipped = nextRawMutedProp !== lastRawMutedProp;
      lastRawMutedProp = nextRawMutedProp;
      if (nextMuted === lastObservedMuted) return;
      if (mutedPropFlipped) {
        clearVolumeDebounce();
        lastObservedMuted = nextMuted;
        sync(true, "state");
        return;
      }
      if (typeof window === "undefined") {
        lastObservedMuted = nextMuted;
        sync(true, "state");
        return;
      }
      clearVolumeDebounce();
      volumeDebounceTimer = window.setTimeout(() => {
        volumeDebounceTimer = null;
        const settledMuted = isVideoEffectivelyMuted(video);
        if (settledMuted === lastObservedMuted) return;
        lastObservedMuted = settledMuted;
        sync(true, "state");
      }, VOLUME_DEBOUNCE_MS);
    };
    const unbindWebPip = bindVideoWebPipEvents(video, (active) => {
      setWebPip(active);
      if (!active && typeof document !== "undefined" && document.hidden && !latest.current.backgroundPlay) {
        releaseMediaSession(ownerId);
      }
    });

    video.addEventListener("play", onStateImmediate);
    video.addEventListener("playing", onSteadyFrame);
    video.addEventListener("pause", onStateImmediate);
    video.addEventListener("ended", onStateImmediate);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("volumechange", onVolumeChange);
    video.addEventListener("durationchange", onStateImmediate);
    video.addEventListener("loadedmetadata", onStateImmediate);
    video.addEventListener("loadeddata", onSteadyFrame);
    video.addEventListener("resize", onResize);
    video.addEventListener("timeupdate", onTimeUpdate);
    return () => {
      frameSignal.cancelled = true;
      clearVolumeDebounce();
      clearRateDebounce();
      clearBgPauseTimer();
      unbindWebPip();
      video.removeEventListener("play", onStateImmediate);
      video.removeEventListener("playing", onSteadyFrame);
      video.removeEventListener("pause", onStateImmediate);
      video.removeEventListener("ended", onStateImmediate);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("ratechange", onRateChange);
      video.removeEventListener("volumechange", onVolumeChange);
      video.removeEventListener("durationchange", onStateImmediate);
      video.removeEventListener("loadedmetadata", onStateImmediate);
      video.removeEventListener("loadeddata", onSteadyFrame);
      video.removeEventListener("resize", onResize);
      video.removeEventListener("timeupdate", onTimeUpdate);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, sessionEnabled, options.mediaKey, videoEl]);

  // Always release ownership cleanly on unmount; defer native teardown across same-commit
  // foreground remounts (e.g. Home refresh `<Feed key={refreshCycle}>`) so AVAudioSession
  // and platform media notifications do not thrash clear -> re-activate.
  useEffect(() => () => {
    if (releaseGraceTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(releaseGraceTimerRef.current);
      releaseGraceTimerRef.current = null;
    }
    clearRateDebounce();
    clearBgPauseTimer();
    if (
      typeof window !== "undefined"
      && typeof document !== "undefined"
      && !document.hidden
      && activeOwner?.ownerId === ownerId
    ) {
      scheduleForegroundUnmountRelease(ownerId);
    } else {
      releaseMediaSession(ownerId);
    }
  }, [ownerId]);
}
