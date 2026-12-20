import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isMobile, platform } from "../api/api";
import {
  exitDocumentFullscreen,
  getFullscreenElement,
  setTauriWindowFullscreen,
} from "../lib/fullscreen";
import {
  readDesktopMiniPipPref,
  writeDesktopMiniPipPref,
  type DesktopMiniPipPref,
} from "../storage/storage";
import { clearPortraitDockForTransfer, getPortraitDockSnapshot } from "./portraitDock";

export type MiniPipGeometry = {
  active: boolean;
  width: number;
  height: number;
  x: number;
  y: number;
  pinned: boolean;
};

type CapturedMiniPipPref = {
  xRatio: number;
  yRatio: number;
  width: number;
  height: number;
  portrait: boolean;
};

export type DesktopMiniPipState = {
  active: boolean;
  busy: boolean;
  pinned: boolean;
};

export type ExitDesktopMiniPipOptions = {
  restoreMaximized?: boolean;
  restoreBounds?: boolean;
};

const ALWAYS_ON_TOP_EVENT = "hg:always-on-top-changed";
const DEFAULT_LANDSCAPE_RATIO = 16 / 9;
const DEFAULT_PORTRAIT_RATIO = 9 / 16;
const SETTLE_GRACE_MS = 380;
const CAPTURE_DEBOUNCE_MS = 280;

const INITIAL_STATE: DesktopMiniPipState = {
  active: false,
  busy: false,
  pinned: false,
};

let state: DesktopMiniPipState = INITIAL_STATE;
let opSeq = 0;
let opChain: Promise<void> = Promise.resolve();
let settleUntil = 0;
let captureTimer = 0;
let unlistenMoved: (() => void) | null = null;
let unlistenResized: (() => void) | null = null;
let listenersGeneration = 0;
let startupResetDone = false;
let pinBusy = false;
let pinnedTargetHost: HTMLElement | null = null;

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* Isolate individual listener errors from mini PiP transitions. */
    }
  }
}

function syncRootClass(active: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("desktop-mini-pip", active);
  if (active) {
    document.documentElement.dataset.desktopMiniPip = "true";
  } else {
    delete document.documentElement.dataset.desktopMiniPip;
  }
}

function setState(patch: Partial<DesktopMiniPipState>): void {
  const next: DesktopMiniPipState = { ...state, ...patch };
  if (
    next.active === state.active
    && next.busy === state.busy
    && next.pinned === state.pinned
  ) {
    return;
  }
  const activeChanged = next.active !== state.active;
  state = next;
  if (activeChanged) {
    syncRootClass(next.active);
  }
  emit();
}

function dispatchAlwaysOnTop(active: boolean): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(ALWAYS_ON_TOP_EVENT, {
    detail: { source: "button", requested: active, active },
  }));
}

function hasTauriInternals(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function markMiniPipTarget(video: HTMLVideoElement | null): void {
  if (typeof document === "undefined") return;
  const nextHost = video && video.isConnected
    ? (video.closest<HTMLElement>("[data-hg-video-surface]") ?? video.parentElement)
    : null;
  if (pinnedTargetHost && pinnedTargetHost !== nextHost) {
    pinnedTargetHost.removeAttribute("data-hg-mini-pip-target");
    pinnedTargetHost = null;
  }
  if (nextHost) {
    nextHost.setAttribute("data-hg-mini-pip-target", "1");
    pinnedTargetHost = nextHost;
  }
}

function clearMiniPipTarget(): void {
  if (pinnedTargetHost) {
    pinnedTargetHost.removeAttribute("data-hg-mini-pip-target");
    pinnedTargetHost = null;
  }
}

/** True on Windows / macOS / Linux standard Tauri desktop hosts (parity per Invariant 14). */
export function isDesktopMiniPipSupported(): boolean {
  return import.meta.env.VITE_APP_EDITION !== "tv"
    && !isMobile
    && (platform === "windows" || platform === "macos" || platform === "linux")
    && hasTauriInternals();
}

export function isDesktopMiniPipActive(): boolean {
  return state.active;
}

export function getDesktopMiniPipSnapshot(): DesktopMiniPipState {
  return state;
}

export function subscribeDesktopMiniPip(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDesktopMiniPip(): DesktopMiniPipState {
  return useSyncExternalStore(
    subscribeDesktopMiniPip,
    getDesktopMiniPipSnapshot,
    getDesktopMiniPipSnapshot,
  );
}

function clearCaptureTimer(): void {
  if (captureTimer && typeof window !== "undefined") {
    window.clearTimeout(captureTimer);
  }
  captureTimer = 0;
}

function detachWindowListeners(): void {
  listenersGeneration += 1;
  clearCaptureTimer();
  const moveFn = unlistenMoved;
  const resizeFn = unlistenResized;
  unlistenMoved = null;
  unlistenResized = null;
  try { moveFn?.(); } catch { /* ignore */ }
  try { resizeFn?.(); } catch { /* ignore */ }
}

async function captureMiniPipPrefNow(): Promise<void> {
  if (!hasTauriInternals()) return;
  try {
    const captured = await invoke<CapturedMiniPipPref | null>("desktop_mini_pip_capture");
    if (!captured || !Number.isFinite(captured.xRatio) || !Number.isFinite(captured.yRatio)) {
      return;
    }
    const prev = readDesktopMiniPipPref();
    const next: DesktopMiniPipPref = {
      xRatio: captured.xRatio,
      yRatio: captured.yRatio,
      landscapeWidth: captured.portrait ? prev?.landscapeWidth : captured.width,
      landscapeHeight: captured.portrait ? prev?.landscapeHeight : captured.height,
      portraitWidth: captured.portrait ? captured.width : prev?.portraitWidth,
      portraitHeight: captured.portrait ? captured.height : prev?.portraitHeight,
    };
    writeDesktopMiniPipPref(next);
  } catch {
    /* ignore */
  }
}

function scheduleCaptureMiniPipPref(): void {
  if (typeof window === "undefined" || !state.active || state.busy) return;
  clearCaptureTimer();
  captureTimer = window.setTimeout(() => {
    captureTimer = 0;
    if (!state.active || state.busy || Date.now() < settleUntil) return;
    void captureMiniPipPrefNow();
  }, CAPTURE_DEBOUNCE_MS);
}

function attachWindowListeners(): void {
  detachWindowListeners();
  if (!hasTauriInternals()) return;
  const gen = listenersGeneration;
  const win = getCurrentWindow();
  const onMoved = () => {
    if (listenersGeneration !== gen || !state.active || state.busy || Date.now() < settleUntil) return;
    scheduleCaptureMiniPipPref();
  };
  const onResized = () => {
    if (listenersGeneration !== gen || !state.active || state.busy || Date.now() < settleUntil) return;
    void Promise.all([
      win.isMaximized().catch(() => false),
      win.isFullscreen().catch(() => false),
    ]).then(([maxed, fs]) => {
      if (listenersGeneration !== gen || !state.active || state.busy || Date.now() < settleUntil) return;
      if (maxed || fs) {
        void exitDesktopMiniPip({ restoreMaximized: false, restoreBounds: false });
        return;
      }
      scheduleCaptureMiniPipPref();
    });
  };
  void win.onMoved(onMoved).then((fn) => {
    if (listenersGeneration !== gen) {
      try { fn(); } catch { /* ignore */ }
    } else {
      unlistenMoved = fn;
    }
  }).catch(() => {});
  void win.onResized(onResized).then((fn) => {
    if (listenersGeneration !== gen) {
      try { fn(); } catch { /* ignore */ }
    } else {
      unlistenResized = fn;
    }
  }).catch(() => {});
}

function resolveAspectRatio(video: HTMLVideoElement | null): number {
  if (video && video.videoWidth > 0 && video.videoHeight > 0) {
    const ratio = video.videoWidth / video.videoHeight;
    if (Number.isFinite(ratio) && ratio > 0) return ratio;
  }
  const dock = getPortraitDockSnapshot();
  if (dock.width > 0 && dock.height > 0) {
    const ratio = dock.width / dock.height;
    if (Number.isFinite(ratio) && ratio > 0) return ratio;
  }
  if (dock.isPortrait) return DEFAULT_PORTRAIT_RATIO;
  return DEFAULT_LANDSCAPE_RATIO;
}

export function enterDesktopMiniPip(video: HTMLVideoElement | null): Promise<boolean> {
  if (!isDesktopMiniPipSupported()) {
    return Promise.resolve(false);
  }
  if (state.active || state.busy) {
    return Promise.resolve(state.active);
  }
  const seq = ++opSeq;
  setState({ busy: true });

  const run = opChain.then(async () => {
    if (opSeq !== seq) return false;
    try {
      const hasHtmlFs = Boolean(getFullscreenElement());
      const hasDesktopFs = typeof document !== "undefined" && document.documentElement.dataset.desktopFs === "true";
      if (hasHtmlFs) {
        await exitDocumentFullscreen().catch(() => {});
      }
      if (hasDesktopFs) {
        setTauriWindowFullscreen(false);
        if (typeof document !== "undefined") {
          delete document.documentElement.dataset.desktopFs;
        }
      }
      const portraitSnap = getPortraitDockSnapshot();
      if (portraitSnap.active) {
        await invoke("desktop_portrait_capture_dock").catch(() => null);
        clearPortraitDockForTransfer();
      }
      markMiniPipTarget(video);
      const aspectRatio = resolveAspectRatio(video);
      const isPortrait = aspectRatio < 1;
      const pref = readDesktopMiniPipPref();
      const preferredWidth = isPortrait ? pref?.portraitWidth : pref?.landscapeWidth;
      const preferredHeight = isPortrait ? pref?.portraitHeight : pref?.landscapeHeight;
      const geom = await invoke<MiniPipGeometry | null>("desktop_mini_pip_enter", {
        aspectRatio,
        preferredXRatio: pref ? pref.xRatio : null,
        preferredYRatio: pref ? pref.yRatio : null,
        preferredWidth: preferredWidth ?? null,
        preferredHeight: preferredHeight ?? null,
      });
      if (opSeq !== seq) return false;
      const entered = Boolean(geom?.active);
      if (entered) {
        const pinned = Boolean(geom?.pinned);
        settleUntil = Date.now() + SETTLE_GRACE_MS;
        setState({ active: true, busy: false, pinned });
        dispatchAlwaysOnTop(pinned);
        attachWindowListeners();
        return true;
      }
      clearMiniPipTarget();
      setState({ active: false, busy: false });
      return false;
    } catch {
      clearMiniPipTarget();
      if (opSeq === seq) setState({ active: false, busy: false });
      return false;
    }
  });
  opChain = run.then(() => undefined, () => undefined);
  return run;
}

export function exitDesktopMiniPip(options: ExitDesktopMiniPipOptions = {}): Promise<boolean> {
  if (!isDesktopMiniPipSupported()) {
    return Promise.resolve(false);
  }
  const { restoreMaximized = true, restoreBounds = true } = options;
  if (!state.active && !state.busy) {
    return Promise.resolve(false);
  }
  const seq = ++opSeq;
  const shouldCapture = state.active && restoreBounds;
  detachWindowListeners();
  setState({ busy: true });

  const run = opChain.then(async () => {
    try {
      if (shouldCapture) {
        await captureMiniPipPrefNow();
      }
      if (hasTauriInternals()) {
        await invoke<boolean>("desktop_mini_pip_exit", {
          restoreMaximized,
          restoreBounds,
        }).catch(() => false);
      }
      clearMiniPipTarget();
      const actualPinned = hasTauriInternals()
        ? Boolean(await getCurrentWindow().isAlwaysOnTop().catch(() => false))
        : false;
      if (opSeq === seq) {
        setState({ active: false, busy: false, pinned: actualPinned });
        dispatchAlwaysOnTop(actualPinned);
      }
      return true;
    } catch {
      clearMiniPipTarget();
      if (opSeq === seq) {
        setState({ active: false, busy: false });
      }
      return false;
    }
  });
  opChain = run.then(() => undefined, () => undefined);
  return run;
}

export function toggleDesktopMiniPip(video: HTMLVideoElement | null): Promise<boolean> {
  if (!isDesktopMiniPipSupported() || state.busy) {
    return Promise.resolve(state.active);
  }
  if (state.active) {
    return exitDesktopMiniPip().then(() => false);
  }
  if (!video) {
    return Promise.resolve(false);
  }
  return enterDesktopMiniPip(video);
}

export async function toggleDesktopMiniPipPin(): Promise<boolean> {
  if (!isDesktopMiniPipSupported() || !state.active || pinBusy) {
    return state.pinned;
  }
  pinBusy = true;
  try {
    const win = getCurrentWindow();
    const current = await win.isAlwaysOnTop().catch(() => state.pinned);
    const requested = !current;
    await win.setAlwaysOnTop(requested);
    const actual = Boolean(await win.isAlwaysOnTop().catch(() => requested));
    setState({ pinned: actual });
    dispatchAlwaysOnTop(actual);
    return actual;
  } catch {
    return state.pinned;
  } finally {
    pinBusy = false;
  }
}

/** 启动阶段复位内存态并清理重载残留，避免冷启动卡在迷你小窗态。 */
export function resetDesktopMiniPipOnStartup(): void {
  if (startupResetDone || !isDesktopMiniPipSupported()) return;
  startupResetDone = true;
  detachWindowListeners();
  clearMiniPipTarget();
  setState({ active: false, busy: false, pinned: false });
  if (hasTauriInternals()) {
    void invoke<boolean>("desktop_mini_pip_exit", {
      restoreMaximized: true,
      restoreBounds: true,
    }).catch(() => false);
  }
}
