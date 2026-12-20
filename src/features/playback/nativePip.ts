export type NativePipEventDetail = {
  active: boolean;
  dismissed: boolean;
};

export type NativePipSyncInput = {
  enabled: boolean;
  playing: boolean;
  canPrev: boolean;
  canNext: boolean;
  video: HTMLVideoElement | null;
  labels: {
    play: string;
    pause: string;
    prev: string;
    next: string;
  };
};

type AndroidPipBridge = {
  isPipSupported?: () => boolean;
  isInPipMode?: () => boolean;
  updatePipState?: (payloadJson: string) => void;
  clearPipState?: () => void;
  enterPictureInPicture?: () => boolean;
};

type PipWindow = Window & {
  __HG_ANDROID__?: AndroidPipBridge;
  __HG_NATIVE_PIP__?: boolean;
};

type VideoSourceRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  viewportWidth: number;
  viewportHeight: number;
};

const listeners = new Set<(detail: NativePipEventDetail) => void>();
const dismissHandlers = new Set<() => void>();

let listenerBound = false;
let nativePipActive = false;
let probedBridge: AndroidPipBridge | undefined;
let supportedBridge: AndroidPipBridge | undefined;
let supportedFn: (() => boolean) | undefined;
let supportedCached = false;
let activeTargetEl: HTMLElement | null = null;
let activeTargetVideo: HTMLVideoElement | null = null;
let lastPayloadDigest = "";

let rectListenersBound = false;
let rectResizeObserver: ResizeObserver | null = null;
let rectObservedVideo: HTMLVideoElement | null = null;
let rectObservedHost: HTMLElement | null = null;
let rectCacheDirty = true;
let rectCacheVideo: HTMLVideoElement | null = null;
let rectCacheNatW = 0;
let rectCacheNatH = 0;
let rectCacheVw = 0;
let rectCacheVh = 0;
let rectCacheClassName = "";
let rectCacheInlineFit = "";
let cachedSourceRect: VideoSourceRect | null = null;

function getPipWindow(): PipWindow | undefined {
  return typeof window !== "undefined" ? (window as PipWindow) : undefined;
}

function getAndroidPipBridge(): AndroidPipBridge | undefined {
  return getPipWindow()?.__HG_ANDROID__;
}

function invalidateSourceRectCache(): void {
  rectCacheDirty = true;
}

function handleSourceRectScroll(event: Event): void {
  if (rectCacheDirty) return;
  const target = event.target;
  const video = rectObservedVideo ?? activeTargetVideo;
  if (!video) {
    rectCacheDirty = true;
    return;
  }
  if (
    target === window
    || (typeof document !== "undefined"
      && (target === document || target === document.documentElement || target === document.body))
  ) {
    rectCacheDirty = true;
    return;
  }
  if (typeof Node !== "undefined" && target instanceof Node && target.contains(video)) {
    rectCacheDirty = true;
  }
}

function detachSourceRectObservers(): void {
  rectResizeObserver?.disconnect();
  rectObservedVideo = null;
  rectObservedHost = null;
  if (rectListenersBound && typeof window !== "undefined") {
    rectListenersBound = false;
    window.removeEventListener("resize", invalidateSourceRectCache);
    window.removeEventListener("orientationchange", invalidateSourceRectCache);
    window.removeEventListener("scroll", handleSourceRectScroll, true);
    if (typeof document !== "undefined") {
      document.removeEventListener("fullscreenchange", invalidateSourceRectCache);
      document.removeEventListener("webkitfullscreenchange", invalidateSourceRectCache);
    }
  }
  rectCacheDirty = true;
  rectCacheVideo = null;
  cachedSourceRect = null;
}

function ensureSourceRectObservers(video: HTMLVideoElement | null): void {
  if (!video || !video.isConnected || typeof window === "undefined") {
    detachSourceRectObservers();
    return;
  }
  if (!rectListenersBound) {
    rectListenersBound = true;
    window.addEventListener("resize", invalidateSourceRectCache, { passive: true });
    window.addEventListener("orientationchange", invalidateSourceRectCache, { passive: true });
    window.addEventListener("scroll", handleSourceRectScroll, { capture: true, passive: true });
    if (typeof document !== "undefined") {
      document.addEventListener("fullscreenchange", invalidateSourceRectCache);
      document.addEventListener("webkitfullscreenchange", invalidateSourceRectCache);
    }
  }
  if (typeof ResizeObserver === "function") {
    const host = activeTargetEl;
    if (rectObservedVideo !== video || rectObservedHost !== host) {
      if (!rectResizeObserver) {
        rectResizeObserver = new ResizeObserver(invalidateSourceRectCache);
      } else {
        rectResizeObserver.disconnect();
      }
      rectResizeObserver.observe(video);
      if (host && host !== video) rectResizeObserver.observe(host);
      rectObservedVideo = video;
      rectObservedHost = host;
      rectCacheDirty = true;
    }
  }
}

function syncRootClass(active: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("native-pip", active);
}

function resolveVideoHost(video: HTMLVideoElement | null): HTMLElement | null {
  if (!video || !video.isConnected) return null;
  return video.closest<HTMLElement>("[data-hg-video-surface]") ?? video.parentElement;
}

export function getActivePipTargetVideo(): HTMLVideoElement | null {
  return activeTargetVideo && activeTargetVideo.isConnected ? activeTargetVideo : null;
}

export function setPipTargetVideo(video: HTMLVideoElement | null): void {
  if (
    video
    && video === activeTargetVideo
    && activeTargetEl
    && activeTargetEl.isConnected
    && activeTargetEl.contains(video)
    && activeTargetEl.getAttribute("data-hg-pip-target") === "1"
  ) {
    return;
  }
  const nextHost = resolveVideoHost(video);
  if (activeTargetEl && activeTargetEl !== nextHost) {
    activeTargetEl.removeAttribute("data-hg-pip-target");
  }
  if (nextHost) {
    if (nextHost.getAttribute("data-hg-pip-target") !== "1") {
      nextHost.setAttribute("data-hg-pip-target", "1");
    }
  }
  activeTargetEl = nextHost;
  activeTargetVideo = video;
}

function queryNativePipBridge(bridge: AndroidPipBridge | undefined): boolean | null {
  if (typeof bridge?.isInPipMode !== "function") return null;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    return Boolean(bridge.isInPipMode());
  } catch {
    return null;
  }
}

function applyNativePipState(active: boolean, dismissed: boolean): void {
  const prevActive = nativePipActive;
  nativePipActive = active;
  const win = getPipWindow();
  if (win) win.__HG_NATIVE_PIP__ = active;
  syncRootClass(active);
  if (prevActive !== active) {
    invalidateSourceRectCache();
  }
  if (active && activeTargetVideo) {
    setPipTargetVideo(activeTargetVideo);
  }
  if (prevActive !== active || dismissed) {
    const detail: NativePipEventDetail = { active, dismissed };
    for (const listener of listeners) {
      try {
        listener(detail);
      } catch { /* Isolate individual listener errors from PiP transitions. */ }
    }
  }
  if (dismissed) {
    for (const handler of dismissHandlers) {
      try {
        handler();
      } catch { /* Isolate dismissal handler errors. */ }
    }
  }
}

function handleNativePipEvent(event: Event): void {
  const raw = (event as CustomEvent<Partial<NativePipEventDetail> | undefined>).detail;
  const active = Boolean(raw?.active);
  const dismissed = !active && Boolean(raw?.dismissed);
  applyNativePipState(active, dismissed);
}

function syncNativePipFromBridge(): void {
  const bridge = getAndroidPipBridge();
  if (!bridge) return;
  probedBridge = bridge;
  const active = queryNativePipBridge(bridge);
  if (active !== null && active !== nativePipActive) {
    applyNativePipState(active, false);
  }
}

function ensureNativePipListener(): void {
  if (listenerBound) return;
  const win = getPipWindow();
  if (!win) return;
  listenerBound = true;
  const bridge = win.__HG_ANDROID__;
  let initialActive = false;
  if (typeof win.__HG_NATIVE_PIP__ === "boolean") {
    initialActive = win.__HG_NATIVE_PIP__;
    probedBridge = bridge;
  } else if (bridge) {
    probedBridge = bridge;
    initialActive = queryNativePipBridge(bridge) === true;
  }
  nativePipActive = initialActive;
  if (initialActive) syncRootClass(true);
  win.addEventListener("hg:native-pip", handleNativePipEvent);
  if (typeof document !== "undefined") {
    // Capture phase ensures cached PiP state reconciles before bubble-phase playback visibility handlers.
    document.addEventListener("visibilitychange", syncNativePipFromBridge, true);
  }
}

/** True only on Android 8+ devices with system Picture-in-Picture support via the native bridge. */
export function isNativePipSupported(): boolean {
  const bridge = getAndroidPipBridge();
  const fn = bridge?.isPipSupported;
  if (typeof fn !== "function") return false;
  if (bridge === supportedBridge && fn === supportedFn) return supportedCached;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    supportedCached = Boolean(bridge!.isPipSupported!());
    supportedBridge = bridge;
    supportedFn = fn;
    return supportedCached;
  } catch {
    return false;
  }
}

/** True while the Android activity is currently inside native Picture-in-Picture mode. */
export function isNativePipActive(): boolean {
  ensureNativePipListener();
  const win = getPipWindow();
  if (!win) return nativePipActive;
  if (typeof win.__HG_NATIVE_PIP__ === "boolean") {
    if (win.__HG_NATIVE_PIP__ !== nativePipActive) {
      nativePipActive = win.__HG_NATIVE_PIP__;
      syncRootClass(nativePipActive);
    }
    return nativePipActive;
  }
  if (nativePipActive) return true;
  const bridge = win.__HG_ANDROID__;
  if (bridge && bridge !== probedBridge && typeof bridge.isInPipMode === "function") {
    probedBridge = bridge;
    const active = queryNativePipBridge(bridge);
    if (active === true) {
      nativePipActive = true;
      syncRootClass(true);
      return true;
    }
  }
  return false;
}

/** True when the given `<video>` is the active target rendered inside native Android PiP. */
export function isNativePipVideo(video: HTMLVideoElement | null): boolean {
  if (!video || !isNativePipActive()) return false;
  if (activeTargetVideo === video) return true;
  const host = resolveVideoHost(video);
  return Boolean(host && host.getAttribute("data-hg-pip-target") === "1");
}

/** Subscribe to native Android PiP enter/exit transitions. */
export function subscribeNativePip(listener: (detail: NativePipEventDetail) => void): () => void {
  ensureNativePipListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Register a coordinator callback fired when the user explicitly dismisses the PiP window. */
export function registerNativePipDismissHandler(handler: () => void): () => void {
  ensureNativePipListener();
  dismissHandlers.add(handler);
  return () => {
    dismissHandlers.delete(handler);
  };
}

function measureVideoSourceRect(video: HTMLVideoElement | null): VideoSourceRect | null {
  if (!video || !video.isConnected || typeof window === "undefined") return null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 0 || vh <= 0) return null;
  const rect = video.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width < 16 || rect.height < 16) {
    return null;
  }
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;

  // Match the visible letterboxed/pillarboxed video frame inside object-fit:contain boxes.
  const natW = video.videoWidth || 0;
  const natH = video.videoHeight || 0;
  if (natW > 0 && natH > 0) {
    const objectFit = typeof getComputedStyle === "function" ? getComputedStyle(video).objectFit : "contain";
    if (objectFit !== "cover" && objectFit !== "fill") {
      const boxRatio = rect.width / rect.height;
      const vidRatio = natW / natH;
      if (vidRatio > boxRatio) {
        const renderedH = rect.width / vidRatio;
        const insetY = (rect.height - renderedH) / 2;
        top += insetY;
        bottom -= insetY;
      } else {
        const renderedW = rect.height * vidRatio;
        const insetX = (rect.width - renderedW) / 2;
        left += insetX;
        right -= insetX;
      }
    }
  }

  const cLeft = Math.max(0, Math.min(vw, Math.round(left)));
  const cTop = Math.max(0, Math.min(vh, Math.round(top)));
  const cRight = Math.max(0, Math.min(vw, Math.round(right)));
  const cBottom = Math.max(0, Math.min(vh, Math.round(bottom)));
  if (cRight - cLeft < 16 || cBottom - cTop < 16) return null;
  return {
    left: cLeft,
    top: cTop,
    right: cRight,
    bottom: cBottom,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

function getVideoSourceRect(video: HTMLVideoElement | null, natW: number, natH: number): VideoSourceRect | null {
  if (!video || !video.isConnected || typeof window === "undefined") return null;
  ensureSourceRectObservers(video);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const className = video.className;
  const inlineFit = video.style.objectFit;
  const canReuse = !rectCacheDirty
    && typeof ResizeObserver === "function"
    && rectCacheVideo === video
    && rectCacheNatW === natW
    && rectCacheNatH === natH
    && rectCacheVw === vw
    && rectCacheVh === vh
    && rectCacheClassName === className
    && rectCacheInlineFit === inlineFit;
  if (canReuse) return cachedSourceRect;
  const rect = measureVideoSourceRect(video);
  rectCacheVideo = video;
  rectCacheNatW = natW;
  rectCacheNatH = natH;
  rectCacheVw = vw;
  rectCacheVh = vh;
  rectCacheClassName = className;
  rectCacheInlineFit = inlineFit;
  cachedSourceRect = rect;
  rectCacheDirty = false;
  return rect;
}

/** Sync active playback owner state, DOM PiP target marker, and native Android PiP params. */
export function syncNativePipState(input: NativePipSyncInput): void {
  ensureNativePipListener();
  setPipTargetVideo(input.video);
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.updatePipState !== "function") return;

  const video = input.video;
  const width = video && video.videoWidth > 0 ? Math.round(video.videoWidth) : 0;
  const height = video && video.videoHeight > 0 ? Math.round(video.videoHeight) : 0;
  const inPip = isNativePipActive();
  const enabled = Boolean(input.enabled);
  const playing = Boolean(input.playing);
  const canPrev = Boolean(input.canPrev);
  const canNext = Boolean(input.canNext);
  const rect = !inPip && enabled && playing ? getVideoSourceRect(video, width, height) : null;

  const digest = `${enabled ? 1 : 0}|${playing ? 1 : 0}|${canPrev ? 1 : 0}|${canNext ? 1 : 0}|${width}x${height}|${input.labels.play}\0${input.labels.pause}\0${input.labels.prev}\0${input.labels.next}|${rect ? `${rect.left},${rect.top},${rect.right},${rect.bottom},${rect.viewportWidth}x${rect.viewportHeight}` : ""}`;
  if (digest === lastPayloadDigest) return;

  const payload: Record<string, unknown> = {
    enabled,
    playing,
    canPrev,
    canNext,
    width,
    height,
    labels: input.labels,
  };
  if (rect) {
    payload.rectLeft = rect.left;
    payload.rectTop = rect.top;
    payload.rectRight = rect.right;
    payload.rectBottom = rect.bottom;
    payload.viewportWidth = rect.viewportWidth;
    payload.viewportHeight = rect.viewportHeight;
  }

  try {
    bridge.updatePipState(JSON.stringify(payload));
    lastPayloadDigest = digest;
  } catch { /* Never interrupt playback when native PiP params cannot be updated. */ }
}

/** Clear DOM PiP target marker and disable Android auto-enter PiP. */
export function clearNativePipState(): void {
  setPipTargetVideo(null);
  detachSourceRectObservers();
  lastPayloadDigest = "";
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.clearPipState !== "function") return;
  try {
    bridge.clearPipState();
  } catch { /* ignore */ }
}

/** Request immediate transition into native Android Picture-in-Picture when supported. */
export function enterNativePip(): boolean {
  ensureNativePipListener();
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.enterPictureInPicture !== "function") return false;
  try {
    const entered = Boolean(bridge.enterPictureInPicture());
    if (entered) {
      syncNativePipFromBridge();
    }
    return entered;
  } catch {
    return false;
  }
}
