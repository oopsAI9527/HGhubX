import { invoke } from "@tauri-apps/api/core";
import { isLinuxWebKit, LOCAL, platform, playlist } from "../../shared/api/api";
import { tr } from "../../shared/i18n";

type PlaybackSource = { engine: "hls.js" | "flv" | "native"; url: string; route: string };

const DIRECT_MEDIA_EXT_RE = /\.(?:mp4|m4v|webm|mov|ogv)$/i;
const DIRECT_MEDIA_MIME_RE = /(?:^|[^a-z])video[_/](?:mp4|webm|quicktime|ogg|x-matroska)(?:$|[^a-z])/i;
const FLV_MEDIA_EXT_RE = /\.flv$/i;
const FLV_MEDIA_MIME_RE = /(?:^|[^a-z])(?:video[_/])?x-flv(?:$|[^a-z])/i;
const HLS_PLAYLIST_EXT_RE = /\.(?:m3u8|m3u)$/i;

/**
 * Determine whether a stream URL is an HTTP-FLV live/media stream.
 */
export function isFlvMediaUrl(src: string, preferFlv = false): boolean {
  try {
    const parsed = new URL(src);
    if (parsed.href.startsWith(`${LOCAL}/`)) {
      return parsed.pathname === "/flv";
    }
    if (HLS_PLAYLIST_EXT_RE.test(parsed.pathname) || DIRECT_MEDIA_EXT_RE.test(parsed.pathname)) return false;
    if (FLV_MEDIA_EXT_RE.test(parsed.pathname)) return true;
    const mimeHint = parsed.searchParams.get("mime_type") || parsed.searchParams.get("mime") || parsed.searchParams.get("content_type");
    if (mimeHint && FLV_MEDIA_MIME_RE.test(mimeHint)) return true;
    const fmtHint = parsed.searchParams.get("format") || parsed.searchParams.get("type");
    if (fmtHint && /^flv$/i.test(fmtHint.trim())) return true;
    return preferFlv;
  } catch {
    return false;
  }
}

/**
 * Determine whether a stream URL should bypass HLS/hls.js and play directly via
 * the local `/seg` route + native `<video>` (with byte-range support).
 */
export function isDirectMediaUrl(src: string, preferDirect = false): boolean {
  try {
    const parsed = new URL(src);
    if (parsed.href.startsWith(`${LOCAL}/`)) {
      return parsed.pathname === "/seg";
    }
    if (HLS_PLAYLIST_EXT_RE.test(parsed.pathname)) return false;
    if (DIRECT_MEDIA_EXT_RE.test(parsed.pathname)) return true;
    const mimeHint = parsed.searchParams.get("mime_type") || parsed.searchParams.get("mime") || parsed.searchParams.get("content_type");
    if (mimeHint && DIRECT_MEDIA_MIME_RE.test(mimeHint)) return true;
    return preferDirect;
  } catch {
    return false;
  }
}

/** Only our own media routes carry a wrapped upstream URL. An upstream ?u= is opaque. */
export function playbackSource(src: string, hlsSupported: boolean, preferDirect = false, preferFlv = false): PlaybackSource {
  let route = "";
  let direct = false;
  try {
    const source = new URL(src);
    if (source.href.startsWith(`${LOCAL}/`) && (source.pathname === "/hls" || source.pathname === "/seg")) {
      route = `${source.pathname}${source.search}${source.hash}`;
      direct = source.pathname === "/seg";
    }
  } catch { /* An unwrapped source is passed intact to the local media route. */ }
  if (!route) {
    if (isFlvMediaUrl(src, preferFlv)) {
      if (hlsSupported) {
        return { engine: "flv", url: src, route: "/flv" };
      }
      const url = `${LOCAL}/seg?u=${encodeURIComponent(src)}`;
      return { engine: "native", url, route: url.slice(LOCAL.length) };
    }
    direct = isDirectMediaUrl(src, preferDirect);
    const url = direct ? `${LOCAL}/seg?u=${encodeURIComponent(src)}` : playlist(src);
    route = url.slice(LOCAL.length);
    return { engine: hlsSupported && !direct ? "hls.js" : "native", url, route };
  }
  const url = `${LOCAL}${route}`;
  return { engine: hlsSupported && !direct ? "hls.js" : "native", url, route };
}

/** Detach media source and reset the element so hardware decoders and MSE buffers release. */
export function releaseMediaElement(video: HTMLVideoElement): void {
  video.pause();
  if ("srcObject" in video && video.srcObject !== null) {
    try { video.srcObject = null; } catch { /* ignore */ }
  }
  video.removeAttribute("src");
  video.load();
}

const FOREGROUND_POOL_EVICT_DELAY_MS = 5_000;
let foregroundListenerBound = false;
let hiddenSinceMs: number | null = null;

/** Notify Rust once per real foreground return (>= 5s hidden) so zombie sockets are evicted. */
export function ensureForegroundTransportListener(): void {
  if (foregroundListenerBound || typeof document === "undefined") return;
  foregroundListenerBound = true;
  hiddenSinceMs = document.hidden ? Date.now() : null;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (hiddenSinceMs === null) hiddenSinceMs = Date.now();
      return;
    }
    const hiddenMs = hiddenSinceMs !== null ? Math.max(0, Date.now() - hiddenSinceMs) : 0;
    hiddenSinceMs = null;
    if (
      hiddenMs >= FOREGROUND_POOL_EVICT_DELAY_MS
      && typeof window !== "undefined"
      && "__TAURI_INTERNALS__" in window
    ) {
      void invoke("notify_app_foreground", { hiddenMs }).catch(() => {});
    }
  }, true);
}

let verifiedLoopbackOrigin: string | null = null;
let loopbackOriginListenersBound = false;

function invalidateLoopbackMediaOrigin(): void {
  verifiedLoopbackOrigin = null;
}

function ensureLoopbackOriginInvalidation(): void {
  if (loopbackOriginListenersBound || typeof window === "undefined") return;
  loopbackOriginListenersBound = true;
  window.addEventListener("hg:proxy-changed", invalidateLoopbackMediaOrigin);
  window.addEventListener("hg:line-changed", invalidateLoopbackMediaOrigin);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) invalidateLoopbackMediaOrigin();
    });
  }
}

/**
 * iOS AVFoundation cannot fetch WKURLSchemeHandler's `hg://` resources, and
 * HarmonyOS ArkWeb/Chromium ignores `206`/`Content-Range` on non-HTTP schemes
 * (`hg://`), truncating direct MP4 playback to the first 512 KiB chunk.
 * Both route native `<video>` through Rust's capability-protected loopback HTTP
 * origin (`media_http_origin`).
 */
export function connectNativeMedia(video: HTMLVideoElement, source: PlaybackSource, callbacks: {
  isCurrent: () => boolean;
  onReady: () => void;
  onError: (message: string) => void;
}) {
  let disposed = false;
  let attachedOrigin: string | null = null;
  let detachOriginProbes: (() => void) | null = null;
  const current = () => !disposed && callbacks.isCurrent();
  const clear = () => {
    detachOriginProbes?.();
    detachOriginProbes = null;
    releaseMediaElement(video);
  };
  clear();
  const attach = (url: string) => {
    if (!current()) return;
    if (isLinuxWebKit) video.removeAttribute("crossorigin");
    else video.crossOrigin = "anonymous";
    video.src = url;
    callbacks.onReady();
  };
  const attachLoopbackOrigin = (origin: string) => {
    attachedOrigin = origin;
    const onLive = () => {
      if (!current() || !attachedOrigin) return;
      verifiedLoopbackOrigin = attachedOrigin;
      video.removeEventListener("loadedmetadata", onLive);
      video.removeEventListener("loadeddata", onLive);
      video.removeEventListener("canplay", onLive);
      video.removeEventListener("playing", onLive);
    };
    const onErr = () => {
      if (attachedOrigin && verifiedLoopbackOrigin === attachedOrigin) {
        invalidateLoopbackMediaOrigin();
      }
    };
    video.addEventListener("loadedmetadata", onLive);
    video.addEventListener("loadeddata", onLive);
    video.addEventListener("canplay", onLive);
    video.addEventListener("playing", onLive);
    video.addEventListener("error", onErr);
    detachOriginProbes = () => {
      video.removeEventListener("loadedmetadata", onLive);
      video.removeEventListener("loadeddata", onLive);
      video.removeEventListener("canplay", onLive);
      video.removeEventListener("playing", onLive);
      video.removeEventListener("error", onErr);
    };
    attach(`${origin}${source.route}`);
  };
  if (platform === "ios" || platform === "harmony") {
    ensureLoopbackOriginInvalidation();
    if (verifiedLoopbackOrigin) {
      attachLoopbackOrigin(verifiedLoopbackOrigin);
    } else {
      // Ask only when native playback needs it. Each attempt can retry a failed server start.
      void invoke<string>("media_http_origin").then(origin => {
        if (!current()) return;
        const parsed = new URL(origin);
        if (!parsed.port || !parsed.href.startsWith(`http://127.0.0.1:${parsed.port}/`)
          || parsed.pathname === "/" || parsed.search || parsed.hash) {
          throw new Error("Invalid local media origin");
        }
        attachLoopbackOrigin(origin.replace(/\/$/, ""));
      }).catch(() => {
        invalidateLoopbackMediaOrigin();
        if (current()) callbacks.onError(tr("player.localMediaServiceFailedToStart"));
      });
    }
  } else attach(source.url);
  return () => {
    disposed = true;
    clear();
  };
}
