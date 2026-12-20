import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isMobile, platform } from "../api/api";
import { readPortraitDockPref, writePortraitDockPref, type PortraitDockPref } from "../storage/storage";

export type PortraitDockGeometry = {
  active: boolean;
  width: number;
  height: number;
  x: number;
  y: number;
};

export type PortraitDockState = {
  active: boolean;
  isPortrait: boolean;
  aspectRatio: number;
  width: number;
  height: number;
  busy: boolean;
};

export type ExitPortraitDockOptions = {
  restoreMaximized?: boolean;
  restoreBounds?: boolean;
};

const DEFAULT_PORTRAIT_ASPECT_RATIO = 9 / 16;
const MIN_PORTRAIT_ASPECT_RATIO = 0.35;
const MAX_PORTRAIT_ASPECT_RATIO = 0.95;
const DEFAULT_TITLEBAR_HEIGHT = 44;
const SETTLE_GRACE_MS = 380;
const CAPTURE_DEBOUNCE_MS = 280;

const INITIAL_STATE: PortraitDockState = {
  active: false,
  isPortrait: false,
  aspectRatio: DEFAULT_PORTRAIT_ASPECT_RATIO,
  width: 0,
  height: 0,
  busy: false,
};

let state: PortraitDockState = INITIAL_STATE;
let dimensionOwner: symbol | null = null;
let opSeq = 0;
let opChain: Promise<void> = Promise.resolve();
let settleUntil = 0;
let captureTimer = 0;
let unlistenMoved: (() => void) | null = null;
let unlistenResized: (() => void) | null = null;
let listenersGeneration = 0;
let startupResetDone = false;

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<PortraitDockState>): void {
  const next: PortraitDockState = { ...state, ...patch };
  if (
    next.active === state.active
    && next.isPortrait === state.isPortrait
    && next.aspectRatio === state.aspectRatio
    && next.width === state.width
    && next.height === state.height
    && next.busy === state.busy
  ) {
    return;
  }
  state = next;
  emit();
}

function hasTauriInternals(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Windows / macOS / Linux 标准桌面端对等支持竖屏高度最大化模式（不变量 14）。 */
export function isDesktopPortraitDockSupported(): boolean {
  return import.meta.env.VITE_APP_EDITION !== "tv"
    && !isMobile
    && (platform === "windows" || platform === "macos" || platform === "linux");
}

export function getPortraitDockSnapshot(): PortraitDockState {
  return state;
}

export function subscribePortraitDock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePortraitDock(): PortraitDockState {
  return useSyncExternalStore(subscribePortraitDock, getPortraitDockSnapshot, getPortraitDockSnapshot);
}

export function reportDesktopVideoDimensions(width: number, height: number, owner?: symbol): void {
  if (!isDesktopPortraitDockSupported()) return;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  dimensionOwner = owner ?? null;
  const isPortrait = height > width;
  const aspectRatio = width / height;
  setState({ isPortrait, aspectRatio, width, height });
}

export function clearDesktopVideoDimensions(owner?: symbol): void {
  if (owner !== undefined && dimensionOwner !== owner) return;
  dimensionOwner = null;
  setState({
    isPortrait: false,
    aspectRatio: DEFAULT_PORTRAIT_ASPECT_RATIO,
    width: 0,
    height: 0,
  });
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

async function captureDockPrefNow(): Promise<PortraitDockPref | null> {
  if (!hasTauriInternals()) return null;
  try {
    const pref = await invoke<PortraitDockPref | null>("desktop_portrait_capture_dock");
    if (pref && (pref.side === "left" || pref.side === "right") && Number.isFinite(pref.xRatio)) {
      writePortraitDockPref(pref);
      return pref;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function scheduleCaptureDockPref(): void {
  if (typeof window === "undefined" || !state.active || state.busy) return;
  clearCaptureTimer();
  captureTimer = window.setTimeout(() => {
    captureTimer = 0;
    if (!state.active || state.busy || Date.now() < settleUntil) return;
    void captureDockPrefNow();
  }, CAPTURE_DEBOUNCE_MS);
}

function attachWindowListeners(): void {
  detachWindowListeners();
  if (!hasTauriInternals()) return;
  const gen = listenersGeneration;
  const win = getCurrentWindow();
  const onMoved = () => {
    if (listenersGeneration !== gen || !state.active || state.busy || Date.now() < settleUntil) return;
    scheduleCaptureDockPref();
  };
  const onResized = () => {
    if (listenersGeneration !== gen || !state.active || state.busy || Date.now() < settleUntil) return;
    void Promise.all([
      win.isMaximized().catch(() => false),
      win.isFullscreen().catch(() => false),
    ]).then(([maxed, fs]) => {
      if (listenersGeneration !== gen || !state.active || state.busy || Date.now() < settleUntil) return;
      if (maxed || fs) {
        void exitPortraitDock({ restoreMaximized: false, restoreBounds: false });
        return;
      }
      scheduleCaptureDockPref();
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

function measureTitlebarHeight(): number {
  if (typeof document === "undefined") return DEFAULT_TITLEBAR_HEIGHT;
  const bar = document.querySelector<HTMLElement>(".win-titlebar");
  const h = bar?.getBoundingClientRect().height ?? 0;
  return Number.isFinite(h) && h > 0 ? Math.min(80, Math.round(h)) : DEFAULT_TITLEBAR_HEIGHT;
}

function resolveEnterAspectRatio(): number {
  const raw = state.isPortrait && Number.isFinite(state.aspectRatio) && state.aspectRatio > 0
    ? state.aspectRatio
    : DEFAULT_PORTRAIT_ASPECT_RATIO;
  return Math.max(MIN_PORTRAIT_ASPECT_RATIO, Math.min(MAX_PORTRAIT_ASPECT_RATIO, raw));
}

export function enterPortraitDock(): Promise<boolean> {
  if (!isDesktopPortraitDockSupported() || !hasTauriInternals()) {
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
      const pref = readPortraitDockPref();
      const aspectRatio = resolveEnterAspectRatio();
      const titlebarHeight = measureTitlebarHeight();
      const geom = await invoke<PortraitDockGeometry | null>("desktop_portrait_enter", {
        aspectRatio,
        titlebarHeight,
        preferredSide: pref?.side ?? null,
        preferredXRatio: pref ? pref.xRatio : null,
      });
      if (opSeq !== seq) return false;
      const entered = Boolean(geom?.active);
      if (entered) {
        settleUntil = Date.now() + SETTLE_GRACE_MS;
        setState({ active: true, busy: false });
        attachWindowListeners();
        return true;
      }
      setState({ active: false, busy: false });
      return false;
    } catch {
      if (opSeq === seq) setState({ active: false, busy: false });
      return false;
    }
  });
  opChain = run.then(() => undefined, () => undefined);
  return run;
}

export function exitPortraitDock(options: ExitPortraitDockOptions = {}): Promise<boolean> {
  if (!isDesktopPortraitDockSupported()) {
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
        await captureDockPrefNow();
      }
      if (hasTauriInternals()) {
        await invoke<boolean>("desktop_portrait_exit", {
          restoreMaximized,
          restoreBounds,
        }).catch(() => false);
      }
      if (opSeq === seq) {
        setState({ active: false, busy: false });
      }
      return true;
    } catch {
      if (opSeq === seq) {
        setState({ active: false, busy: false });
      }
      return false;
    }
  });
  opChain = run.then(() => undefined, () => undefined);
  return run;
}

export function togglePortraitDock(): Promise<boolean> {
  if (!isDesktopPortraitDockSupported() || state.busy) {
    return Promise.resolve(state.active);
  }
  if (state.active) {
    return exitPortraitDock().then(() => false);
  }
  if (!state.isPortrait) {
    return Promise.resolve(false);
  }
  return enterPortraitDock();
}

/** 静默清退前端竖屏停靠态（原始窗口快照已由桌面迷你小窗接管，不再调用 `desktop_portrait_exit`）。 */
export function clearPortraitDockForTransfer(): void {
  opSeq += 1;
  detachWindowListeners();
  setState({ active: false, busy: false });
}

/** 启动阶段复位内存态并清理可能的重载残留，确保应用冷启动绝不卡在窄窗态。 */
export function resetPortraitDockOnStartup(): void {
  if (startupResetDone || !isDesktopPortraitDockSupported()) return;
  startupResetDone = true;
  detachWindowListeners();
  setState({ active: false, busy: false });
  if (hasTauriInternals()) {
    void invoke<boolean>("desktop_portrait_exit", {
      restoreMaximized: true,
      restoreBounds: true,
    }).catch(() => false);
  }
}
