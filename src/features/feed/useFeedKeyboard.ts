import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { PlaybackClock, VideoHandle } from "../playback";
import { stepPlaybackRate } from "../playback/playbackRates";
import { getFullscreenElement } from "../../shared/lib/fullscreen";
import { getPortraitDockSnapshot, isDesktopPortraitDockSupported, togglePortraitDock } from "../../shared/model/portraitDock";
import { isManualPipSupported, toggleUniversalPip } from "../playback/pip";
import type { Toast } from "../../shared/model/store";
import type { FeedPanel } from "./useFeedViewport";
import { tr } from "../../shared/i18n";

export type FeedKeyboardArgs = {
  active: boolean;
  allowed: boolean;
  controlsLocked: boolean;
  showHoldGuide: boolean;
  tagMenu: boolean;
  searching: boolean;
  shortcutsOpen: boolean;
  setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  isDesktop: boolean;
  mode: "home" | "context";
  kind: "video" | "post";
  hasVideoUrl: boolean;
  canPlay: boolean;
  canSearch: boolean;
  canComments: boolean;
  canEpisodes: boolean;
  panel: FeedPanel;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  closePanels: () => void;
  setSearching: Dispatch<SetStateAction<boolean>>;
  videoRef: RefObject<VideoHandle | null>;
  playbackClock: PlaybackClock;
  duration: number;
  effRate: number;
  setRate: Dispatch<SetStateAction<number>>;
  onUnlockSpeed: () => void;
  muted: boolean;
  setMuted: Dispatch<SetStateAction<boolean>>;
  volume: number;
  setVolume: (v: number) => void;
  fs: boolean;
  landscapeVideo: boolean;
  toggleFull: () => void;
  enterFs: (landscape: boolean) => void;
  exitFs: () => void;
  setTheater: Dispatch<SetStateAction<boolean>>;
  togglePlayback: () => void;
  stepDir: (dir: number) => void;
  onLike: () => Promise<void>;
  onFav: () => Promise<void>;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
};

const SEEK_STEP_SECS = 5;
const VOLUME_STEP = 0.1;

function isEditableElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable) {
    return true;
  }
  return Boolean(el.closest('[contenteditable=""], [contenteditable="true"]'));
}

function hasBlockingDialog(target: HTMLElement | null): boolean {
  const targetDialog = target?.closest?.('[role="dialog"]');
  if (targetDialog && !targetDialog.closest(".feed-panel-overlay")) return true;
  for (const dialog of document.querySelectorAll<HTMLElement>('[role="dialog"]')) {
    if (dialog.closest(".feed-panel-overlay")) continue;
    if (dialog.closest('[inert], [hidden], [aria-hidden="true"]')) continue;
    if (dialog.getAttribute("aria-hidden") === "true") continue;
    return true;
  }
  return false;
}

function hasOpenMenu(target: HTMLElement | null): boolean {
  if (target?.closest?.('[role="menu"]')) return true;
  for (const menu of document.querySelectorAll<HTMLElement>('[role="menu"]')) {
    if (!menu.closest('[inert], [hidden], [aria-hidden="true"]')) return true;
  }
  return false;
}

/**
 * Panel-friendly Feed keyboard shortcuts.
 * Keeps playback and panel-toggle shortcuts working while detail/episodes/comments/settings
 * panels are open, as long as focus is not inside a text input or another modal dialog.
 */
export function useFeedKeyboard(args: FeedKeyboardArgs) {
  const latest = useRef(args);
  latest.current = args;

  const enabled = args.active && args.allowed && !args.controlsLocked
    && !args.showHoldGuide && !args.tagMenu && !args.searching && !args.shortcutsOpen;

  useEffect(() => {
    if (!enabled) return undefined;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (isEditableElement(target)) return;
      if (hasOpenMenu(target) || hasBlockingDialog(target)) return;

      const s = latest.current;
      const key = e.key;

      if (key === "Escape") {
        if (!s.panel || e.repeat) return;
        // Mobile Sheet dialogs own Escape via DialogFrame so focus restores to the opener.
        if (document.querySelector(".feed-panel-overlay [role='dialog']")) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        s.setPanel(null);
        return;
      }

      if (key === "/" && !e.repeat) {
        if (s.mode === "context" && s.canSearch) {
          e.preventDefault();
          e.stopImmediatePropagation();
          s.closePanels();
          s.setSearching(true);
        }
        return;
      }

      if (key === "?" && !e.repeat) {
        e.preventDefault();
        e.stopImmediatePropagation();
        s.setShortcutsOpen(true);
        return;
      }

      if (key === "ArrowLeft" || key === "ArrowRight") {
        if (!s.canPlay || target?.closest?.('[role="slider"], [role="tablist"]')) return;
        e.preventDefault();
        e.stopPropagation();
        const delta = key === "ArrowLeft" ? -SEEK_STEP_SECS : SEEK_STEP_SECS;
        const video = s.videoRef.current?.el();
        const current = video && Number.isFinite(video.currentTime)
          ? video.currentTime
          : s.playbackClock.getSnapshot();
        const rawDur = s.duration > 0 ? s.duration : (video?.duration && Number.isFinite(video.duration) ? video.duration : 0);
        const max = rawDur > 0 ? Math.max(0, rawDur - 0.15) : Number.POSITIVE_INFINITY;
        const next = Math.max(0, Math.min(max, current + delta));
        s.videoRef.current?.seek(next, "keyboard_shortcut");
        s.playbackClock.publish(next);
        s.toast(
          delta < 0 ? tr("feed.rewindS", SEEK_STEP_SECS) : tr("feed.forwardS", SEEK_STEP_SECS),
          "info",
          "playback-hint",
        );
        return;
      }

      if (e.shiftKey && (key === "ArrowUp" || key === "ArrowDown")) {
        if (!s.isDesktop || !s.canPlay) return;
        e.preventDefault();
        e.stopPropagation();
        const delta = key === "ArrowUp" ? VOLUME_STEP : -VOLUME_STEP;
        const base = s.muted ? 0 : s.volume;
        const next = Math.max(0, Math.min(1, Math.round((base + delta) * 10) / 10));
        if (next > 0 && s.muted) s.setMuted(false);
        s.setVolume(next);
        s.toast(tr("feed.volumePercent", Math.round(next * 100)), "info", "playback-hint");
        return;
      }

      if (e.repeat) return;

      if (key === "ArrowDown" || key === "ArrowUp") {
        if (s.panel) return;
        e.preventDefault();
        s.stepDir(key === "ArrowDown" ? 1 : -1);
        return;
      }

      if (key === " ") {
        if (!s.canPlay || target?.closest?.('button, summary, [role="button"], a[href], select, [role="switch"], [role="menuitemradio"]')) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        s.togglePlayback();
        return;
      }

      if (key === "[" || key === "]") {
        if (!s.canPlay) return;
        e.preventDefault();
        e.stopPropagation();
        s.onUnlockSpeed();
        const next = stepPlaybackRate(s.effRate, key === "]" ? 1 : -1);
        s.setRate(next);
        s.videoRef.current?.rate(next);
        s.toast(tr("feed.speedXWithValue", next), "info", "playback-hint");
        return;
      }

      switch (key.toLowerCase()) {
        case "k":
          if (!s.canPlay) return;
          e.preventDefault();
          e.stopPropagation();
          s.togglePlayback();
          break;
        case "m": {
          if (!s.canPlay) return;
          e.preventDefault();
          e.stopPropagation();
          const next = !s.muted;
          s.setMuted(next);
          s.toast(next ? tr("feed.muted") : tr("feed.unmuted"), "info", "playback-hint");
          break;
        }
        case "f":
          if (e.shiftKey) {
            if (!s.isDesktop || !isDesktopPortraitDockSupported()) return;
            if (getFullscreenElement() || document.documentElement.dataset.desktopFs === "true") return;
            const dock = getPortraitDockSnapshot();
            if (!dock.isPortrait && !dock.active) return;
            e.preventDefault();
            e.stopPropagation();
            void togglePortraitDock();
            break;
          }
          e.preventDefault();
          e.stopPropagation();
          if (s.isDesktop) s.toggleFull();
          else if (s.fs) s.exitFs();
          else s.enterFs(s.landscapeVideo);
          break;
        case "r":
          if (!s.canPlay) return;
          e.preventDefault();
          e.stopPropagation();
          s.videoRef.current?.seek(0, "keyboard_replay");
          s.playbackClock.publish(0);
          s.videoRef.current?.play("keyboard_replay");
          s.toast(tr("feed.replayingFromStart"), "info", "playback-hint");
          break;
        case "p":
          if (!s.isDesktop || !s.canPlay || !isManualPipSupported()) return;
          e.preventDefault();
          e.stopPropagation();
          toggleUniversalPip(s.videoRef.current?.el() ?? null, {
            onNotice: (msg) => s.toast(msg, "info", "playback-hint"),
          });
          break;
        case "t":
          if (!s.isDesktop || getPortraitDockSnapshot().active) return;
          e.preventDefault();
          e.stopPropagation();
          s.setTheater((v) => !v);
          break;
        case "l":
          e.preventDefault();
          e.stopPropagation();
          void s.onLike();
          break;
        case "s":
          e.preventDefault();
          e.stopPropagation();
          void s.onFav();
          break;
        case "c":
          if (!s.canComments) return;
          e.preventDefault();
          e.stopPropagation();
          s.setPanel((p) => (p === "comments" ? null : "comments"));
          break;
        case "e":
          if (s.kind !== "video" || !s.canEpisodes) return;
          e.preventDefault();
          e.stopPropagation();
          s.setPanel((p) => (p === "episodes" ? null : "episodes"));
          break;
        case "d": {
          e.preventDefault();
          e.stopPropagation();
          const targetPanel: FeedPanel = s.kind === "post" && !s.hasVideoUrl ? "article" : "detail";
          s.setPanel((p) => (p === targetPanel ? null : targetPanel));
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
}
