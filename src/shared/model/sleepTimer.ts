import { useSyncExternalStore } from "react";
import { platform } from "../api/api";
import { exitApp } from "../lib/appLifecycle";

export const SLEEP_TIMER_PRESETS = [15, 30, 45, 60, 90] as const;
export const SLEEP_TIMER_MIN_MINUTES = 1;
export const SLEEP_TIMER_MAX_MINUTES = 480;
export const SLEEP_TIMER_FIRED_EVENT = "hg:sleep-timer-fired";
export const SLEEP_TIMER_WARN_EVENT = "hg:sleep-timer-warn";

const WARNING_THRESHOLD_MS = 30_000;
const EXIT_FLUSH_DELAY_MS = 260;

export type SleepTimerMode = "off" | "countdown" | "episode";
export type SleepTimerActionKind = "exit" | "background" | "pause";

export type SleepTimerSnapshot = {
  mode: SleepTimerMode;
  endsAt: number | null;
  remainingMs: number;
  durationMinutes: number;
};

export type SleepTimerFiredDetail = {
  reason: "countdown" | "episode";
  action: SleepTimerActionKind;
};

export type SleepTimerWarnDetail = {
  seconds: number;
  action: SleepTimerActionKind;
};

const IDLE_SNAPSHOT: SleepTimerSnapshot = {
  mode: "off",
  endsAt: null,
  remainingMs: 0,
  durationMinutes: 0,
};

let snapshot: SleepTimerSnapshot = IDLE_SNAPSHOT;
let tickTimer: number | null = null;
let exitTimer: number | null = null;
let warned = false;
let visibilityBound = false;
const listeners = new Set<() => void>();

export function sleepTimerActionKind(): SleepTimerActionKind {
  if (platform === "ios" || platform === "harmony") return "pause";
  if (platform === "android") return "background";
  return "exit";
}

export function clampSleepMinutes(raw: number): number {
  if (!Number.isFinite(raw)) return SLEEP_TIMER_MIN_MINUTES;
  return Math.max(SLEEP_TIMER_MIN_MINUTES, Math.min(SLEEP_TIMER_MAX_MINUTES, Math.round(raw)));
}

export function formatSleepRemaining(ms: number): string {
  const totalSecs = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function emit() {
  for (const listener of listeners) listener();
}

function stopTicker() {
  if (tickTimer !== null && typeof window !== "undefined") {
    window.clearInterval(tickTimer);
    tickTimer = null;
  }
  if (visibilityBound && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibilityCheck);
    visibilityBound = false;
  }
}

function cancelPendingExit() {
  if (exitTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(exitTimer);
    exitTimer = null;
  }
}

function pauseAllMediaElements() {
  if (typeof document === "undefined") return;
  const media = document.querySelectorAll<HTMLMediaElement>("video, audio");
  for (const el of media) {
    try {
      if (!el.paused) el.pause();
    } catch { /* ignore */ }
  }
}

function fireSleepTimer(reason: "countdown" | "episode") {
  stopTicker();
  cancelPendingExit();
  warned = false;
  snapshot = IDLE_SNAPSHOT;
  emit();

  const action = sleepTimerActionKind();
  pauseAllMediaElements();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<SleepTimerFiredDetail>(SLEEP_TIMER_FIRED_EVENT, {
      detail: { reason, action },
    }));
  }
  if (action !== "pause" && typeof window !== "undefined") {
    exitTimer = window.setTimeout(() => {
      exitTimer = null;
      pauseAllMediaElements();
      void exitApp().catch(() => { /* dev preview / unsupported host: media is already paused */ });
    }, EXIT_FLUSH_DELAY_MS);
  }
}

/** A background WebView can wake for a transport command before its deferred timer tick. */
export function consumeExpiredSleepTimer(now = Date.now()): boolean {
  if (snapshot.mode !== "countdown" || snapshot.endsAt === null || now < snapshot.endsAt) return false;
  fireSleepTimer("countdown");
  return true;
}

function tick() {
  if (snapshot.mode !== "countdown" || snapshot.endsAt === null) {
    stopTicker();
    return;
  }
  const now = Date.now();
  if (consumeExpiredSleepTimer(now)) return;
  const remainingMs = snapshot.endsAt - now;
  if (!warned && snapshot.durationMinutes >= 1 && remainingMs <= WARNING_THRESHOLD_MS) {
    warned = true;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<SleepTimerWarnDetail>(SLEEP_TIMER_WARN_EVENT, {
        detail: { seconds: Math.max(1, Math.ceil(remainingMs / 1000)), action: sleepTimerActionKind() },
      }));
    }
  }
  if (Math.ceil(remainingMs / 1000) !== Math.ceil(snapshot.remainingMs / 1000)) {
    snapshot = { ...snapshot, remainingMs };
    emit();
  }
}

function onVisibilityCheck() {
  if (typeof document !== "undefined" && !document.hidden) tick();
}

function startTicker() {
  stopTicker();
  if (typeof window === "undefined") return;
  tickTimer = window.setInterval(tick, 1000);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityCheck);
    visibilityBound = true;
  }
}

export function getSleepTimerSnapshot(): SleepTimerSnapshot {
  return snapshot;
}

export function subscribeSleepTimer(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSleepTimer(): SleepTimerSnapshot {
  return useSyncExternalStore(subscribeSleepTimer, getSleepTimerSnapshot, getSleepTimerSnapshot);
}

export function setSleepTimerMinutes(rawMinutes: number): SleepTimerSnapshot {
  cancelPendingExit();
  const minutes = clampSleepMinutes(rawMinutes);
  const remainingMs = minutes * 60_000;
  warned = false;
  snapshot = {
    mode: "countdown",
    endsAt: Date.now() + remainingMs,
    remainingMs,
    durationMinutes: minutes,
  };
  startTicker();
  emit();
  return snapshot;
}

export function extendSleepTimer(extraMinutes = 15): SleepTimerSnapshot {
  cancelPendingExit();
  if (snapshot.mode !== "countdown" || snapshot.endsAt === null) {
    return setSleepTimerMinutes(extraMinutes);
  }
  const now = Date.now();
  const maxRemainingMs = SLEEP_TIMER_MAX_MINUTES * 60_000;
  const nextRemainingMs = Math.min(maxRemainingMs, Math.max(0, snapshot.endsAt - now) + extraMinutes * 60_000);
  warned = nextRemainingMs <= WARNING_THRESHOLD_MS;
  snapshot = {
    mode: "countdown",
    endsAt: now + nextRemainingMs,
    remainingMs: nextRemainingMs,
    durationMinutes: Math.max(SLEEP_TIMER_MIN_MINUTES, Math.round(nextRemainingMs / 60_000)),
  };
  startTicker();
  emit();
  return snapshot;
}

export function setSleepTimerEndOfEpisode(): SleepTimerSnapshot {
  cancelPendingExit();
  stopTicker();
  warned = false;
  snapshot = {
    mode: "episode",
    endsAt: null,
    remainingMs: 0,
    durationMinutes: 0,
  };
  emit();
  return snapshot;
}

export function clearSleepTimer(): SleepTimerSnapshot {
  cancelPendingExit();
  stopTicker();
  warned = false;
  if (snapshot.mode === "off") return snapshot;
  snapshot = IDLE_SNAPSHOT;
  emit();
  return snapshot;
}

/**
 * Intercepts natural or skip-outro episode completion when "end of episode" sleep timer is armed.
 * Returns true if the sleep timer handled completion (caller must pause and NOT advance episodes).
 */
export function consumeSleepTimerEpisodeEnd(): boolean {
  if (snapshot.mode !== "episode") return false;
  fireSleepTimer("episode");
  return true;
}
