export type WebkitPresentationMode = "inline" | "fullscreen" | "picture-in-picture";

export type WebkitPipVideo = HTMLVideoElement & {
  webkitPresentationMode?: WebkitPresentationMode;
  webkitSupportsPresentationMode?: (mode: WebkitPresentationMode) => boolean;
  webkitSetPresentationMode?: (mode: WebkitPresentationMode) => void;
};

export type WebPipSyncResult = "entered" | "exited" | "not-ready" | "unsupported";
export type WebPipToggleResult = WebPipSyncResult | Promise<"entered" | "exited" | "failed">;

type WebPipListener = (video: HTMLVideoElement | null, active: boolean) => void;

const listeners = new Set<WebPipListener>();
let activeWebkitPipVideo: HTMLVideoElement | null = null;

function notifyListeners(video: HTMLVideoElement | null, active: boolean): void {
  for (const listener of listeners) {
    try {
      listener(video, active);
    } catch {
      /* Isolate individual listener errors from PiP transitions. */
    }
  }
}

/** Returns true when `video` is currently presented via standard or WebKit Picture-in-Picture. */
export function isVideoInWebPip(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  if (typeof document !== "undefined" && document.pictureInPictureElement === video) {
    return true;
  }
  const wk = video as WebkitPipVideo;
  return wk.webkitPresentationMode === "picture-in-picture";
}

/** Returns true when any `<video>` is currently in standard or WebKit Picture-in-Picture. */
export function isAnyWebPipActive(): boolean {
  if (typeof document !== "undefined" && document.pictureInPictureElement) {
    return true;
  }
  if (activeWebkitPipVideo) {
    if (!activeWebkitPipVideo.isConnected || !isVideoInWebPip(activeWebkitPipVideo)) {
      activeWebkitPipVideo = null;
      return false;
    }
    return true;
  }
  return false;
}

/** Probe whether standard W3C or WebKit presentation-mode Picture-in-Picture is available. */
export function isWebPipSupported(video?: HTMLVideoElement | null): boolean {
  if (typeof document === "undefined" || typeof HTMLVideoElement === "undefined") {
    return false;
  }
  if (video) {
    const wk = video as WebkitPipVideo;
    if (typeof wk.webkitSetPresentationMode === "function") {
      if (video.readyState < 1 || typeof wk.webkitSupportsPresentationMode !== "function") {
        return true;
      }
      try {
        return Boolean(wk.webkitSupportsPresentationMode("picture-in-picture"));
      } catch {
        return false;
      }
    }
    return Boolean(
      document.pictureInPictureEnabled
      && typeof video.requestPictureInPicture === "function"
      && !video.disablePictureInPicture,
    );
  }
  const proto = HTMLVideoElement.prototype as WebkitPipVideo;
  if (typeof proto.webkitSetPresentationMode === "function") {
    return true;
  }
  return Boolean(
    document.pictureInPictureEnabled
    && typeof proto.requestPictureInPicture === "function",
  );
}

/** Subscribe to standard and non-bubbling WebKit Picture-in-Picture transitions. */
export function subscribeWebPip(listener: WebPipListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Bind `enterpictureinpicture`, `leavepictureinpicture`, and non-bubbling
 * `webkitpresentationmodechanged` listeners on `video` and forward normalized state.
 */
export function bindVideoWebPipEvents(
  video: HTMLVideoElement,
  onChange: (active: boolean) => void,
): () => void {
  let lastActive = isVideoInWebPip(video);
  const sync = () => {
    const next = isVideoInWebPip(video);
    if (next) {
      activeWebkitPipVideo = (video as WebkitPipVideo).webkitPresentationMode === "picture-in-picture"
        ? video
        : activeWebkitPipVideo;
    } else if (activeWebkitPipVideo === video) {
      activeWebkitPipVideo = null;
    }
    if (next !== lastActive) {
      lastActive = next;
      onChange(next);
      notifyListeners(video, next);
    }
  };
  video.addEventListener("enterpictureinpicture", sync);
  video.addEventListener("leavepictureinpicture", sync);
  video.addEventListener("webkitpresentationmodechanged", sync);
  return () => {
    video.removeEventListener("enterpictureinpicture", sync);
    video.removeEventListener("leavepictureinpicture", sync);
    video.removeEventListener("webkitpresentationmodechanged", sync);
    if (activeWebkitPipVideo === video) {
      activeWebkitPipVideo = null;
      notifyListeners(video, false);
    }
  };
}

/**
 * Synchronously trigger or exit Web/WebKit Picture-in-Picture within the active user gesture
 * stack (no leading `await` so WKWebView and ArkWeb preserve transient user activation).
 */
export function toggleWebPip(video: HTMLVideoElement): WebPipToggleResult {
  const wk = video as WebkitPipVideo;
  if (wk.webkitPresentationMode === "picture-in-picture" && typeof wk.webkitSetPresentationMode === "function") {
    try {
      wk.webkitSetPresentationMode("inline");
      return "exited";
    } catch {
      return "unsupported";
    }
  }
  if (typeof document !== "undefined" && document.pictureInPictureElement === video) {
    if (typeof document.exitPictureInPicture !== "function") return "unsupported";
    return document.exitPictureInPicture().then(() => "exited" as const, () => "failed" as const);
  }
  if (video.readyState < 1) {
    return "not-ready";
  }
  if (typeof wk.webkitSetPresentationMode === "function") {
    let supported = true;
    if (typeof wk.webkitSupportsPresentationMode === "function") {
      try {
        supported = Boolean(wk.webkitSupportsPresentationMode("picture-in-picture"));
      } catch {
        supported = false;
      }
    }
    if (supported) {
      try {
        wk.webkitSetPresentationMode("picture-in-picture");
        return "entered";
      } catch {
        /* Fall through to standard API when WebKit rejects presentation mode. */
      }
    }
  }
  if (
    typeof document !== "undefined"
    && document.pictureInPictureEnabled
    && typeof video.requestPictureInPicture === "function"
    && !video.disablePictureInPicture
  ) {
    try {
      return video.requestPictureInPicture().then(() => "entered" as const, () => "failed" as const);
    } catch {
      return "unsupported";
    }
  }
  return "unsupported";
}
