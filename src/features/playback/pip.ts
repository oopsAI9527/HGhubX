import { isAndroid } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import {
  enterDesktopMiniPip,
  exitDesktopMiniPip,
  isDesktopMiniPipActive,
  isDesktopMiniPipSupported,
  subscribeDesktopMiniPip,
} from "../../shared/model/desktopMiniPip";
import {
  enterNativePip,
  isNativePipActive,
  isNativePipSupported,
  setPipTargetVideo,
  subscribeNativePip,
} from "./nativePip";
import {
  isAnyWebPipActive,
  isVideoInWebPip,
  isWebPipSupported,
  subscribeWebPip,
  toggleWebPip,
} from "./webPip";

export type TogglePipOptions = {
  onBeforeEnter?: () => void;
  onNotice?: (message: string) => void;
};

/**
 * True when manual Picture-in-Picture / floating mini-window playback is available
 * on the current runtime (never on Android TV).
 */
export function isManualPipSupported(video?: HTMLVideoElement | null): boolean {
  if (import.meta.env.VITE_APP_EDITION === "tv") return false;
  if (isDesktopMiniPipSupported()) return true;
  if (isAndroid && isNativePipSupported()) return true;
  return isWebPipSupported(video);
}

/** True when any PiP mode (desktop mini-window, Android native PiP, or Web/WebKit PiP) is active. */
export function isAnyPipActive(video?: HTMLVideoElement | null): boolean {
  if (isDesktopMiniPipActive() || isNativePipActive()) return true;
  return video ? isVideoInWebPip(video) : isAnyWebPipActive();
}

/** Subscribe to transitions across desktop mini-window, Android native PiP, and Web/WebKit PiP. */
export function subscribeAnyPip(listener: () => void): () => void {
  const unsubDesktop = subscribeDesktopMiniPip(listener);
  const unsubNative = subscribeNativePip(listener);
  const unsubWeb = subscribeWebPip(listener);
  return () => {
    unsubDesktop();
    unsubNative();
    unsubWeb();
  };
}

/**
 * Trigger or exit the active platform's PiP mode while preserving transient user activation
 * synchronously on WKWebView and ArkWeb (zero leading `await`).
 */
export function toggleUniversalPip(
  video: HTMLVideoElement | null,
  opts: TogglePipOptions = {},
): void {
  if (import.meta.env.VITE_APP_EDITION === "tv") return;

  if (isDesktopMiniPipSupported()) {
    if (isDesktopMiniPipActive()) {
      void exitDesktopMiniPip();
      return;
    }
    if (!video || video.readyState < 1) {
      opts.onNotice?.(tr("player.pipWaitForVideo"));
      return;
    }
    opts.onBeforeEnter?.();
    setPipTargetVideo(video);
    void enterDesktopMiniPip(video);
    return;
  }

  if (isAndroid && isNativePipSupported()) {
    if (!video) {
      opts.onNotice?.(tr("player.pipWaitForVideo"));
      return;
    }
    opts.onBeforeEnter?.();
    setPipTargetVideo(video);
    if (!enterNativePip()) {
      opts.onNotice?.(tr("player.pipUnavailable"));
    }
    return;
  }

  if (!video) {
    opts.onNotice?.(tr("player.pipWaitForVideo"));
    return;
  }
  if (!isVideoInWebPip(video) && video.readyState < 1) {
    opts.onNotice?.(tr("player.pipWaitForVideo"));
    return;
  }
  setPipTargetVideo(video);
  const result = toggleWebPip(video);
  if (result === "entered") {
    opts.onBeforeEnter?.();
    return;
  }
  if (result === "exited") {
    return;
  }
  if (result === "not-ready") {
    opts.onNotice?.(tr("player.pipWaitForVideo"));
    return;
  }
  if (result === "unsupported") {
    opts.onNotice?.(tr("player.pipUnavailable"));
    return;
  }
  opts.onBeforeEnter?.();
  void result.then((outcome) => {
    if (outcome === "failed") {
      opts.onNotice?.(tr("player.pipUnavailable"));
    }
  });
}
