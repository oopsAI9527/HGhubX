import { useEffect, useRef } from "react";
import { LOCAL, platform } from "../../shared/api/api";
import { playbackSource } from "./mediaTransport";
import type { PlaybackClock } from "./playbackClock";

/** Lead window before effective episode end to prefetch the next episode's playback URL. */
export const NEXT_EP_URL_LEAD_SECONDS = 45;
/** Short-form duration threshold (inclusive) that still prefetches the next episode URL right after start. */
export const NEXT_EP_SHORT_DURATION_SECONDS = 120;
/** Lead window before effective episode end to warm the next episode's playlist, key, init map, and segments. */
export const PREHEAT_LEAD_SECONDS = 20;
const MAX_ATTEMPTED_KEYS = 24;
const DIRECT_PREHEAT_RANGE = "bytes=0-524287";
const DEFAULT_PREHEAT_SEGMENTS = 2;

export type HlsPreheatOptions = {
  startTimeSec?: number;
  preferredHeight?: number;
  targetSegments?: number;
};

/**
 * Compute effective end time in seconds, accounting for `skipOutroSecs` when active
 * so URL prefetch and media preheat land before outro-skip countdown fires.
 */
export function effectiveEpisodeEnd(
  duration: number,
  skipOutroSecs = 0,
  skipIntroSecs = 0,
  skipOutroEnabled = false,
): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const outro = Number.isFinite(skipOutroSecs) && skipOutroSecs > 0 ? skipOutroSecs : 0;
  const intro = Number.isFinite(skipIntroSecs) && skipIntroSecs > 0 ? skipIntroSecs : 0;
  if (skipOutroEnabled && outro > 0 && duration > intro + outro + 15) {
    return Math.max(0, duration - outro);
  }
  return duration;
}

/** Decide whether the next episode's playback URL should be fetched now so it stays fresh until playback switches. */
export function shouldPrefetchNextUrl(
  time: number,
  duration: number,
  skipOutroSecs = 0,
  skipIntroSecs = 0,
  skipOutroEnabled = false,
): boolean {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || time < 0 || time >= duration) {
    return false;
  }
  const end = effectiveEpisodeEnd(duration, skipOutroSecs, skipIntroSecs, skipOutroEnabled);
  if (end <= 0) return false;
  if (end <= NEXT_EP_SHORT_DURATION_SECONDS) return true;
  const remaining = end - time;
  return remaining <= Math.min(NEXT_EP_URL_LEAD_SECONDS, end * 0.5);
}

/** Decide whether the next episode's first media chunks should be preheated into Rust's cache now. */
export function shouldPreheatNext(
  time: number,
  duration: number,
  skipOutroSecs = 0,
  skipIntroSecs = 0,
  skipOutroEnabled = false,
): boolean {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || time <= 0 || time >= duration) {
    return false;
  }
  const end = effectiveEpisodeEnd(duration, skipOutroSecs, skipIntroSecs, skipOutroEnabled);
  if (end <= 0) return false;
  const remaining = end - time;
  return remaining <= Math.min(PREHEAT_LEAD_SECONDS, end * 0.5);
}

/** Map a user-selected quality ID (e.g. "2160p", "4k", "8k") to target short-side resolution height. */
export function parsePreferredQualityHeight(selectedQualityId?: string | null): number | undefined {
  const raw = selectedQualityId?.trim().toLowerCase() || "";
  if (!raw || raw === "auto" || raw === "hevc" || raw === "main") return undefined;
  if (raw === "4k") return 2160;
  if (raw === "8k") return 4320;
  const match = /^(\d+)p$/i.exec(raw);
  if (match) {
    const n = Number(match[1]);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

function isAllowedLocalMediaUrl(candidate: string, localOrigin: string): boolean {
  return candidate.startsWith(`${localOrigin}/seg?`) || candidate.startsWith(`${localOrigin}/hls?`);
}

function withPreheatQuery(url: string): string {
  if (/[?&]preheat=1(?:&|$)/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}preheat=1`;
}

function extractQuotedUri(line: string): string | null {
  const match = /\bURI="([^"]+)"/i.exec(line);
  return match?.[1]?.trim() || null;
}

type StreamVariant = { url: string; width: number; height: number; bandwidth: number; audioGroup: string };
type AudioTrackVariant = { groupId: string; uri: string; isDefault: boolean; autoSelect: boolean };

function pickViewportVariant(
  variants: StreamVariant[],
  viewport?: { width: number; height: number },
  preferredHeight?: number,
): StreamVariant | undefined {
  if (!variants.length) return undefined;
  if (variants.length === 1) return variants[0];
  const withRes = variants.filter((v) => v.width > 0 && v.height > 0);
  if (preferredHeight && preferredHeight > 0 && withRes.length > 0) {
    const ranked = [...withRes].sort((a, b) => {
      const diffA = Math.abs(Math.min(a.width, a.height) - preferredHeight);
      const diffB = Math.abs(Math.min(b.width, b.height) - preferredHeight);
      if (diffA !== diffB) return diffA - diffB;
      const bwDiff = b.bandwidth - a.bandwidth;
      if (bwDiff !== 0) return bwDiff;
      return b.width * b.height - a.width * a.height;
    });
    return ranked[0];
  }
  if (withRes.length > 0) {
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const vw = viewport?.width ?? (typeof window !== "undefined" ? window.innerWidth : 1280);
    const vh = viewport?.height ?? (typeof window !== "undefined" ? window.innerHeight : 720);
    const maxW = vw * dpr * 1.05;
    const maxH = vh * dpr * 1.05;
    const fitting = withRes.filter((v) => v.width <= maxW && v.height <= maxH);
    const pool = [...(fitting.length > 0 ? fitting : withRes)];
    pool.sort((a, b) => {
      const areaDiff = a.width * a.height - b.width * b.height;
      if (areaDiff !== 0) return fitting.length > 0 ? -areaDiff : areaDiff;
      return fitting.length > 0 ? b.bandwidth - a.bandwidth : a.bandwidth - b.bandwidth;
    });
    return pool[0];
  }
  const withBw = variants.filter((v) => v.bandwidth > 0);
  if (withBw.length > 0) {
    const ranked = [...withBw].sort((a, b) => a.bandwidth - b.bandwidth);
    return ranked[0];
  }
  return variants[0];
}

export function extractHlsPreheatTargets(
  playlistText: string,
  localOrigin: string = LOCAL,
  viewport?: { width: number; height: number },
  options?: HlsPreheatOptions,
): { variantUrl?: string; audioVariantUrl?: string; assetUrls: string[] } {
  const lines = playlistText.replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith("#EXTM3U")) return { assetUrls: [] };

  let pendingInf: { width: number; height: number; bandwidth: number; audioGroup: string } | null = null;
  let sawAnyStreamInf = false;
  const variants: StreamVariant[] = [];
  const audioTracks: AudioTrackVariant[] = [];
  for (const line of lines) {
    if (line.startsWith("#EXT-X-MEDIA:") && /\bTYPE=AUDIO\b/i.test(line)) {
      const uri = extractQuotedUri(line);
      if (uri && isAllowedLocalMediaUrl(uri, localOrigin)) {
        const groupMatch = /\bGROUP-ID="([^"]*)"/i.exec(line);
        audioTracks.push({
          groupId: groupMatch?.[1]?.trim() || "",
          uri,
          isDefault: /\bDEFAULT=YES\b/i.test(line),
          autoSelect: /\bAUTOSELECT=YES\b/i.test(line),
        });
      }
      continue;
    }
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      sawAnyStreamInf = true;
      const res = /\bRESOLUTION=(\d+)x(\d+)/i.exec(line);
      const bw = /\bBANDWIDTH=(\d+)/i.exec(line);
      const audioMatch = /\bAUDIO="([^"]+)"/i.exec(line);
      pendingInf = {
        width: res ? Number(res[1]) : 0,
        height: res ? Number(res[2]) : 0,
        bandwidth: bw ? Number(bw[1]) : 0,
        audioGroup: audioMatch?.[1]?.trim() || "",
      };
      continue;
    }
    if (pendingInf && !line.startsWith("#")) {
      if (isAllowedLocalMediaUrl(line, localOrigin)) {
        variants.push({ url: line, ...pendingInf });
      }
      pendingInf = null;
    }
  }
  if (sawAnyStreamInf) {
    const picked = pickViewportVariant(variants, viewport, options?.preferredHeight);
    if (!picked) return { assetUrls: [] };
    const pickAudio = (list: AudioTrackVariant[]) =>
      list.find((t) => t.isDefault) || list.find((t) => t.autoSelect) || list[0];
    let audioCandidate = picked.audioGroup
      ? pickAudio(audioTracks.filter((t) => t.groupId === picked.audioGroup))
      : undefined;
    if (!audioCandidate) audioCandidate = pickAudio(audioTracks);
    const audioVariantUrl = audioCandidate && audioCandidate.uri !== picked.url ? audioCandidate.uri : undefined;
    return audioVariantUrl
      ? { variantUrl: picked.url, audioVariantUrl, assetUrls: [] }
      : { variantUrl: picked.url, assetUrls: [] };
  }

  let currentKey: string | null = null;
  let currentMap: string | null = null;
  let pendingDur = 0;
  let pendingByterange = false;
  let totalDuration = 0;
  const segments: Array<{
    url: string;
    start: number;
    end: number;
    key: string | null;
    map: string | null;
    byterange: boolean;
  }> = [];

  for (const line of lines) {
    if (line.startsWith("#EXT-X-KEY:")) {
      currentKey = /\bMETHOD=NONE\b/i.test(line) ? null : extractQuotedUri(line);
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      currentMap = /\bBYTERANGE=/i.test(line) ? null : extractQuotedUri(line);
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const match = /^#EXTINF:([0-9]+(?:\.[0-9]+)?)/.exec(line);
      pendingDur = match ? Number(match[1]) || 0 : 0;
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByterange = true;
      continue;
    }
    if (!line.startsWith("#")) {
      const start = totalDuration;
      const end = start + pendingDur;
      segments.push({ url: line, start, end, key: currentKey, map: currentMap, byterange: pendingByterange });
      totalDuration = end;
      pendingDur = 0;
      pendingByterange = false;
    }
  }

  const rawStart = options?.startTimeSec;
  const startTimeSec = typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart > 0 ? rawStart : 0;
  let startIdx = 0;
  if (startTimeSec > 0 && totalDuration > startTimeSec + 15) {
    const found = segments.findIndex((seg) => seg.end > startTimeSec);
    startIdx = found >= 0 ? found : 0;
  }

  const segCount = Math.max(1, Math.min(4, Math.floor(options?.targetSegments ?? DEFAULT_PREHEAT_SEGMENTS)));
  const assets: string[] = [];
  const pushUnique = (candidate: string | null) => {
    if (candidate && isAllowedLocalMediaUrl(candidate, localOrigin) && !assets.includes(candidate)) {
      assets.push(candidate);
    }
  };
  for (const seg of segments.slice(startIdx, startIdx + segCount)) {
    pushUnique(seg.key);
    pushUnique(seg.map);
    if (!seg.byterange) pushUnique(seg.url);
  }
  return { assetUrls: assets };
}

/**
 * Best-effort warm-up of the next episode's media through the local Rust media proxy cache:
 * for HLS, warms playlist (`PL_CACHE`), paired alt-audio track (when present), AES key
 * (`KEY_CACHE`), init map, and target starting segments (`SEG_CACHE`, skipping intro
 * when configured); for direct `/seg` MP4, warms the bounded 512 KiB head (`RANGE_CACHE`).
 * Never fetches non-local URLs (`127.0.0.1` loopback origins stay out of WebView CSP).
 */
export async function preheatHlsStart(
  rawUrl: string,
  signal: AbortSignal,
  preferDirect = false,
  options?: HlsPreheatOptions,
  preferFlv = false,
): Promise<boolean> {
  if (!rawUrl || signal.aborted) return false;
  const source = playbackSource(rawUrl, true, preferDirect, preferFlv);
  if (source.engine === "flv" || !source.url.startsWith(`${LOCAL}/`)) return false;

  if (source.route.startsWith("/seg")) {
    try {
      const resp = await fetch(withPreheatQuery(source.url), {
        signal,
        headers: { Range: DIRECT_PREHEAT_RANGE },
      });
      if (!resp.ok || signal.aborted) return false;
      if (resp.status !== 204) {
        await resp.arrayBuffer();
      }
      return !signal.aborted;
    } catch {
      return false;
    }
  }

  if (!source.route.startsWith("/hls")) return false;

  try {
    const playlistResp = await fetch(withPreheatQuery(source.url), { signal });
    if (!playlistResp.ok || signal.aborted) return false;
    const text = await playlistResp.text();
    if (signal.aborted) return false;

    let { variantUrl, audioVariantUrl, assetUrls } = extractHlsPreheatTargets(text, LOCAL, undefined, options);
    if (variantUrl) {
      const fetchVariantAssets = async (url: string, required: boolean): Promise<string[] | null> => {
        try {
          const resp = await fetch(withPreheatQuery(url), { signal });
          if (!resp.ok || signal.aborted) return required ? null : [];
          const variantText = await resp.text();
          if (signal.aborted) return required ? null : [];
          return extractHlsPreheatTargets(variantText, LOCAL, undefined, options).assetUrls;
        } catch {
          return required ? null : [];
        }
      };
      const [videoAssets, audioAssets] = await Promise.all([
        fetchVariantAssets(variantUrl, true),
        audioVariantUrl ? fetchVariantAssets(audioVariantUrl, false) : Promise.resolve([]),
      ]);
      if (!videoAssets || signal.aborted) return false;
      const merged: string[] = [];
      for (const candidate of [...videoAssets, ...(audioAssets || [])]) {
        if (!merged.includes(candidate)) merged.push(candidate);
      }
      assetUrls = merged;
    }

    if (assetUrls.length === 0) return false;
    const settled = await Promise.all(
      assetUrls.map(async (assetUrl) => {
        if (signal.aborted) return false;
        const resp = await fetch(withPreheatQuery(assetUrl), { signal });
        if (!resp.ok || signal.aborted) return false;
        if (resp.status !== 204) {
          await resp.arrayBuffer();
        }
        return !signal.aborted;
      }),
    );
    return settled.every(Boolean);
  } catch {
    return false;
  }
}

export function rememberAttemptedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  if (set.size >= MAX_ATTEMPTED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
  return true;
}

/* 延后下一部视频预热（桌面/Android/HarmonyOS 5 秒，iOS 8 秒），避免用户快速滑过 Feed 时叠加并发预热、
   ArrayBuffer 分配与取消风暴；同时要求当前视频已平稳缓冲且处于活跃播放态。 */
export const NEXT_FEED_PREHEAT_AFTER_SECONDS = platform === "ios" ? 8 : 5;
export const PREHEAT_MIN_BUFFER_SECONDS = 4;

const activePlaybackVideos = new Set<HTMLVideoElement>();

/** Track active foreground <video> elements so preheat only runs once current playback buffers smoothly. */
export function registerActivePlaybackVideo(video: HTMLVideoElement): () => void {
  activePlaybackVideos.add(video);
  return () => {
    activePlaybackVideos.delete(video);
  };
}

export function getBufferedAheadSeconds(video: HTMLVideoElement): number {
  const ranges = video.buffered;
  if (!ranges || ranges.length === 0) return 0;
  const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const start = ranges.start(i);
    const end = ranges.end(i);
    if (t >= start - 0.5 && t <= end + 0.5) {
      return Math.max(0, end - t);
    }
  }
  return 0;
}

export function isVideoBufferedSmoothly(video: HTMLVideoElement, minAheadSeconds = PREHEAT_MIN_BUFFER_SECONDS): boolean {
  if (video.paused || video.seeking || video.ended || video.readyState < 3) return false;
  const ahead = getBufferedAheadSeconds(video);
  if (ahead >= minAheadSeconds) return true;
  const d = video.duration;
  if (Number.isFinite(d) && d > 0) {
    const remaining = Math.max(0, d - video.currentTime);
    if (remaining <= 0.5 || ahead >= Math.max(0, remaining - 0.5)) return true;
  }
  return false;
}

export function isCurrentPlaybackBufferedSmoothly(minAheadSeconds = PREHEAT_MIN_BUFFER_SECONDS): boolean {
  if (activePlaybackVideos.size === 0) return true;
  for (const video of activePlaybackVideos) {
    if (video.isConnected && isVideoBufferedSmoothly(video, minAheadSeconds)) return true;
  }
  return false;
}

export function useNextEpisodePreheat(opts: {
  enabled: boolean;
  clock: PlaybackClock;
  duration: number;
  nextUrl: string;
  scopeKey: string;
  preferDirect?: boolean;
  preferFlv?: boolean;
  active?: boolean;
  paused?: boolean;
  isBuffered?: () => boolean;
  skipIntroSecs?: number;
  skipOutroSecs?: number;
  skipOutroEnabled?: boolean;
  preferredQualityId?: string | null;
  isNextUrlFresh?: () => boolean;
  nextFeedEnabled?: boolean;
  nextFeedUrl?: string;
  nextFeedScopeKey?: string;
}) {
  const {
    enabled, clock, duration, nextUrl, scopeKey, preferDirect = false, preferFlv = false,
    active = true, paused = false, isBuffered,
    skipIntroSecs = 0, skipOutroSecs = 0, skipOutroEnabled = false,
    preferredQualityId, isNextUrlFresh,
    nextFeedEnabled = false, nextFeedUrl = "", nextFeedScopeKey = "",
  } = opts;
  const preferredHeight = parsePreferredQualityHeight(preferredQualityId);
  const safeIntro = Number.isFinite(skipIntroSecs) && skipIntroSecs > 0 ? Math.floor(skipIntroSecs) : 0;
  const attemptedRef = useRef(new Set<string>());
  const flightRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const isBufferedRef = useRef(isBuffered);
  isBufferedRef.current = isBuffered;
  const isNextUrlFreshRef = useRef(isNextUrlFresh);
  isNextUrlFreshRef.current = isNextUrlFresh;

  useEffect(() => {
    const cancelFlight = () => {
      if (flightRef.current) {
        flightRef.current.controller.abort();
        flightRef.current = null;
      }
    };
    const canRun = active && !paused;
    const hasEpTarget = canRun && enabled && Boolean(nextUrl) && duration > 0;
    const hasFeedTarget = canRun && nextFeedEnabled && Boolean(nextFeedUrl);
    if (!hasEpTarget && !hasFeedTarget) {
      cancelFlight();
      return;
    }

    const epKey = hasEpTarget ? `${scopeKey}|${nextUrl}|i${safeIntro}|q${preferredHeight ?? 0}` : "";
    const feedKey = hasFeedTarget ? `${nextFeedScopeKey}|${nextFeedUrl}|q${preferredHeight ?? 0}` : "";
    let visiblePlayStartMs = Date.now();
    const trigger = (key: string, url: string, preheatOpts?: HlsPreheatOptions) => {
      if (flightRef.current?.key === key || attemptedRef.current.has(key)) return;
      cancelFlight();
      const controller = new AbortController();
      flightRef.current = { key, controller };
      void preheatHlsStart(url, controller.signal, preferDirect, preheatOpts, preferFlv).finally(() => {
        if (flightRef.current?.controller === controller) flightRef.current = null;
        if (!controller.signal.aborted) rememberAttemptedKey(attemptedRef.current, key);
      });
    };
    const check = () => {
      if (!canRun || (typeof document !== "undefined" && document.hidden)) return;
      const bufferedOk = isBufferedRef.current ? isBufferedRef.current() : isCurrentPlaybackBufferedSmoothly();
      if (!bufferedOk) return;
      const t = clock.getSnapshot();
      if (
        hasEpTarget
        && shouldPreheatNext(t, duration, skipOutroSecs, safeIntro, skipOutroEnabled)
        && (!isNextUrlFreshRef.current || isNextUrlFreshRef.current())
      ) {
        trigger(epKey, nextUrl, { startTimeSec: safeIntro, preferredHeight });
        return;
      }
      const elapsedVisibleMs = Date.now() - visiblePlayStartMs;
      if (
        hasFeedTarget
        && t >= NEXT_FEED_PREHEAT_AFTER_SECONDS
        && elapsedVisibleMs >= NEXT_FEED_PREHEAT_AFTER_SECONDS * 1000
        && !flightRef.current
      ) {
        trigger(feedKey, nextFeedUrl, { startTimeSec: 0, preferredHeight });
      }
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.hidden) {
        cancelFlight();
        return;
      }
      visiblePlayStartMs = Date.now();
      check();
    };

    check();
    const unsub = clock.subscribe(check);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      unsub();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (flightRef.current && (flightRef.current.key === epKey || flightRef.current.key === feedKey)) cancelFlight();
    };
  }, [
    active, paused, enabled, clock, duration, nextUrl, scopeKey,
    safeIntro, skipIntroSecs, skipOutroSecs, skipOutroEnabled, preferredHeight,
    nextFeedEnabled, nextFeedUrl, nextFeedScopeKey, preferDirect, preferFlv,
  ]);
}
