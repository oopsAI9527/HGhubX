import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import { api, logLine } from "../../shared/api/api";
import type { Detail, Episode, PlayDanmakuSource, PlayInfo, PlayQuality, Post, VideoCard } from "../../shared/api/types";
import { useSourceState } from "../../shared/model/store";
import { useDanmakuSession } from "../danmaku/useDanmakuSession";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { tr } from "../../shared/i18n";
import type { PlaybackClock, VideoHandle } from "../playback";
import { useNextEpisodePreheat } from "../playback/nextEpisodePreheat";
import { resolvePreferredStreamUrl, sanitizePlayQualities } from "../playback/qualityPolicy";
import { canDecodeHevc } from "../playback/hevcCapability";
import { isPlayKeyPinned, MAX_VIDEO_CACHE, setBoundedStringRecord } from "./feedCache";
import { episodeDisplayTitle } from "../../shared/lib/episodeDisplay";

const NEXT_EP_REUSE_TTL_MS = 120_000;
import type { FeedMeta } from "./useFeedActions";
import type { FeedPanel } from "./useFeedViewport";
import { useNextEpisodeUrlPrefetch, useNextVideoPrefetch } from "./useNextEpisodePrefetch";

type ActionContext = {
  accountScope: string;
  lineEpoch: number;
  id: number;
  ep: number;
  kind: "video" | "post";
};

type PlayGuard = {
  allowed: boolean;
  id: number | undefined;
  permissionKey: string;
  playKey: string;
};

/** 统一视图模型：视频与图文帖子共用同一套播放界面 */
export function buildFeedMeta(kind: "video" | "post", detail: Detail | undefined, post: Post | undefined, currentEpisode: Episode | undefined): FeedMeta {
  return kind === "post"
    ? {
        title: post?.title || "",
        cover: post?.cover || "", cover_fallbacks: post?.cover_fallbacks,
        desc: post?.content || post?.desc || "",
        author: post?.author?.name || "",
        authorId: post?.author?.id || -1,
        tags: post?.tags || [],
        score: 0,
        like: post?.counts?.like ?? 0,
        comment: Number(post?.counts?.comment) || Number(post?.comment_count) || 0,
        collect: post?.counts?.collect ?? 0,
        episodes: [] as Episode[],
      }
    : {
        title: detail?.title || "",
        episodeTitle: (detail?.episodes?.length ?? 0) > 1 ? episodeDisplayTitle(currentEpisode) : undefined,
        cover: detail?.cover?.trim() || "", cover_fallbacks: detail?.cover_fallbacks,
        desc: detail?.description || "",
        author: detail?.author?.name || "",
        authorId: detail?.author?.id || -1,
        tags: detail?.tags || [],
        score: detail?.score || 0,
        like: detail?.counts?.like ?? 0,
        comment: Number(detail?.counts?.comment) || Number(detail?.comment_count) || 0,
        collect: detail?.counts?.collect ?? 0,
        episodes: detail?.episodes || [],
      };
}

type Args = {
  active: boolean;
  interactiveOnOpen: boolean;
  mounted: MutableRefObject<boolean>;
  mode: "home" | "context";
  kind: "video" | "post";
  index: number;
  effectiveVideoIds: number[];
  curId: number | undefined;
  curEp: number;
  nextVideoId: number | undefined;
  episodes: Episode[];
  accountScope: string;
  lineEpoch: number;
  activeSourceRev?: string;
  browserMode: boolean;
  proxyRetry: number;
  setProxyRetry: Dispatch<SetStateAction<number>>;
  setOriginEpoch: Dispatch<SetStateAction<number>>;
  filtering: boolean;
  allowed: boolean;
  blockReason: (tags: readonly string[] | undefined) => string | null;
  onBlocked?: (id: number) => void;
  canPlayHls: boolean;
  canPlayMp4: boolean;
  canPlayFlv?: boolean;
  canRelated: boolean;
  preferDirect: boolean;
  preferFlv?: boolean;
  preferHevc: boolean;
  selectedQualityId?: string | null;
  skipIntroSecs?: number;
  skipOutroSecs?: number;
  panel: FeedPanel;
  seatedDetail: boolean;
  relatedKey: string;
  permissionKey: string;
  playKey: string;
  playingKey: string;
  setPlayingKey: Dispatch<SetStateAction<string>>;
  playUrl: string;
  paused: boolean;
  duration: number;
  err: string;
  setErr: Dispatch<SetStateAction<string>>;
  setWaiting: Dispatch<SetStateAction<boolean>>;
  videoRef: RefObject<VideoHandle | null>;
  playbackClock: PlaybackClock;
  actionContext: MutableRefObject<ActionContext>;
  playGuard: MutableRefObject<PlayGuard>;
  idsRef: MutableRefObject<number[]>;
  details: Record<number, Detail>;
  detailsRef: MutableRefObject<Record<number, Detail>>;
  postsRef: MutableRefObject<Record<number, Post>>;
  checkedRef: MutableRefObject<Record<string, boolean>>;
  tagErrorsRef: MutableRefObject<Record<string, string>>;
  playUrls: Record<string, string>;
  playUrlsRef: MutableRefObject<Record<string, string>>;
  hevcUrls: Record<string, string>;
  relatedByVideoRef: MutableRefObject<Record<string, VideoCard[]>>;
  pinnedIds: () => Set<number>;
  requestDetail: (id: number) => Promise<Detail>;
  putDetail: (id: number, value: Detail, pinned?: ReadonlySet<number>) => void;
  putPost: (id: number, value: Post, pinned?: ReadonlySet<number>) => void;
  markChecked: (key: string) => void;
  setTagError: (key: string, msg: string) => void;
  clearTagError: (key: string) => void;
  putPlayUrl: (key: string, url: string) => void;
  putHevcUrl: (key: string, url: string) => void;
  clearPlayUrl: (key: string) => void;
  clearAllPlayUrls: () => void;
  keepOnlyPlayUrl: (key: string) => void;
  isPlayUrlFresh: (key: string, ttlMs?: number) => boolean;
  hasPlayUrl: (key: string) => boolean;
  putRelated: (key: string, items: VideoCard[]) => void;
  isCurrentPlayback: () => boolean;
  recordPlayStart: (id: number, ep: number, durationHint?: number) => void;
  hasHistoryFor: (id: number | undefined) => boolean;
  resolvePrefetchEp: (id: number | undefined, itemDetail?: Detail) => number;
};

/**
 * Coordinates per-Feed metadata/tag-gate loading, playback stream resolution,
 * line/proxy change recovery, and next-episode / next-video prefetch & preheat.
 */
export function useFeedMediaLoader({
  active, interactiveOnOpen, mounted, mode, kind, index, effectiveVideoIds, curId, curEp, nextVideoId, episodes,
  accountScope, lineEpoch, activeSourceRev = "", browserMode, proxyRetry, setProxyRetry, setOriginEpoch, filtering, allowed, blockReason, onBlocked,
  canPlayHls, canPlayMp4, canPlayFlv = false, canRelated, preferDirect, preferFlv = false, preferHevc, selectedQualityId, skipIntroSecs = 0, skipOutroSecs = 0, panel, seatedDetail, relatedKey, permissionKey,
  playKey, playingKey, setPlayingKey, playUrl, paused, duration, err, setErr, setWaiting, videoRef, playbackClock,
  actionContext, playGuard, idsRef, details, detailsRef, postsRef, checkedRef, tagErrorsRef,
  playUrls, playUrlsRef, hevcUrls, relatedByVideoRef, pinnedIds,
  requestDetail, putDetail, putPost, markChecked, setTagError, clearTagError,
  putPlayUrl, putHevcUrl, clearPlayUrl, clearAllPlayUrls, keepOnlyPlayUrl, isPlayUrlFresh, hasPlayUrl, putRelated, isCurrentPlayback, recordPlayStart, hasHistoryFor, resolvePrefetchEp,
}: Args) {
  const [playQualities, setPlayQualities] = useState<Record<string, PlayQuality[]>>({});
  const playQualitiesRef = useRef(playQualities);
  playQualitiesRef.current = playQualities;
  const [playDanmaku, setPlayDanmaku] = useState<Record<string, PlayDanmakuSource>>({});
  const resolvedQualitiesRef = useRef(new Map<string, PlayQuality[]>());
  const activePlayKeyRef = useRef(playKey);
  activePlayKeyRef.current = playKey;
  const playRequests = useRef(new Map<string, Promise<PlayInfo>>());
  const autoRefreshRef = useRef<{ scope: string; failedAttempt: string } | null>(null);
  const initialInteractionPending = useRef(mode === "context");
  const manualInteraction = useRef("");
  const currentAttempt = useRef<{ key: string; request: Promise<PlayInfo> } | null>(null);
  const getAttemptKey = (episode: number, retry: number) => JSON.stringify([
    activeSourceRev, lineEpoch, permissionKey, `${accountScope}:${curId}:${episode}`, retry,
  ]);
  const attemptKey = getAttemptKey(curEp, proxyRetry);

  const putPlayQualities = useCallback((key: string, qualities: PlayQuality[]) => {
    const pinned = pinnedIds();
    const activeKey = activePlayKeyRef.current;
    setPlayQualities((prev) => {
      const next = setBoundedStringRecord(prev, key, qualities, MAX_VIDEO_CACHE, (k) => k === activeKey || isPlayKeyPinned(k, pinned));
      playQualitiesRef.current = next;
      return next;
    });
  }, [pinnedIds]);

  const clearPlayQualities = useCallback((key: string) => {
    setPlayQualities((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      playQualitiesRef.current = next;
      return next;
    });
  }, []);

  const clearAllPlayQualities = useCallback(() => {
    resolvedQualitiesRef.current.clear();
    playQualitiesRef.current = {};
    setPlayQualities({});
  }, []);

  const keepOnlyPlayQualities = useCallback((key: string) => {
    resolvedQualitiesRef.current.clear();
    setPlayQualities((prev) => {
      const next = prev[key] ? { [key]: prev[key] } : {};
      playQualitiesRef.current = next;
      return next;
    });
  }, []);

  const requestPlay = useCallback((id: number, episode: number, interactive = false) => {
    const key = `${accountScope}:${lineEpoch}:${id}:${episode}`;
    const requestKey = interactive ? `${key}:interactive` : key;
    let request = playRequests.current.get(requestKey);
    if (!request) {
      request = interactive ? api.play(id, episode, true) : api.play(id, episode);
      request = request
        .then((info) => {
          const qualities = sanitizePlayQualities(info?.qualities);
          resolvedQualitiesRef.current.set(key, qualities);
          if (resolvedQualitiesRef.current.size > 24) {
            resolvedQualitiesRef.current.delete(resolvedQualitiesRef.current.keys().next().value!);
          }
          return info;
        })
        .finally(() => {
          if (playRequests.current.get(requestKey) === request) playRequests.current.delete(requestKey);
        });
      playRequests.current.set(requestKey, request);
      if (playRequests.current.size > 12) playRequests.current.delete(playRequests.current.keys().next().value!);
    }
    return request;
  }, [accountScope, lineEpoch]);

  const putPrefetchPlayUrl = useCallback((key: string, url: string) => {
    putPlayUrl(key, url);
    const parts = key.split(":");
    if (parts.length < 3) return;
    if (parts.slice(0, -2).join(":") !== accountScope) return;
    const ep = parts[parts.length - 1];
    const id = parts[parts.length - 2];
    const reqKey = `${accountScope}:${lineEpoch}:${id}:${ep}`;
    const qualities = resolvedQualitiesRef.current.get(reqKey);
    if (qualities && qualities.length > 0) putPlayQualities(key, qualities);
    else clearPlayQualities(key);
  }, [accountScope, lineEpoch, putPlayUrl, putPlayQualities, clearPlayQualities]);

  const autoRefreshScope = getAttemptKey(curEp, 0);
  useEffect(() => { autoRefreshRef.current = null; }, [autoRefreshScope]);

  const isActivelyPlayingCurrent = useCallback(() => {
    const v = videoRef.current?.el();
    return Boolean(
      playUrlsRef.current[playKey]
      && playingKey === playKey
      && !err
      && v
      && !v.paused
      && !v.ended
      && v.readyState >= 3,
    );
  }, [videoRef, playUrlsRef, playKey, playingKey, err]);

  const refreshCurrentPlay = useCallback((source: "manual_refresh" | "stale_refresh" | "native_load_refresh", playWanted?: boolean, taint = false) => {
    setErr("");
    setWaiting(true);
    if (kind !== "video" || !curId || !allowed || (!canPlayHls && !canPlayMp4 && !canPlayFlv)) {
      if (playUrl && videoRef.current) videoRef.current.retry();
      else setProxyRetry(value => value + 1);
      return;
    }
    if (playUrl && videoRef.current) {
      videoRef.current.stash(source, playWanted, taint);
    }
    clearPlayUrl(playKey);
    clearPlayQualities(playKey);
    setPlayingKey("");
    setProxyRetry(value => value + 1);
  }, [kind, curId, allowed, canPlayHls, canPlayMp4, canPlayFlv, playUrl, videoRef, clearPlayUrl, clearPlayQualities, playKey, setErr, setWaiting, setPlayingKey, setProxyRetry]);

  const retryStream = useCallback(() => {
    autoRefreshRef.current = null;
    refreshCurrentPlay("manual_refresh", true, true);
  }, [refreshCurrentPlay]);

  const allowInteractivePlayback = (episode: number, retry: number) => {
    if (active && kind === "video" && allowed && curId && (canPlayHls || canPlayMp4 || canPlayFlv)) {
      manualInteraction.current = getAttemptKey(episode, retry);
    }
  };

  const retryStreamInteractive = () => {
    allowInteractivePlayback(curEp, proxyRetry + 1);
    retryStream();
  };

  const handleStreamError = useCallback((nativeErrorCode?: number) => {
    if (!active || document.hidden) return false;
    // Ignore further events from the attempt that is already being replaced.
    if (autoRefreshRef.current?.failedAttempt === attemptKey) return true;
    const nativeStartFailed = playingKey !== playKey && (nativeErrorCode === 2 || nativeErrorCode === 4);
    if (
      kind !== "video"
      || !curId
      || !allowed
      || (!canPlayHls && !canPlayMp4 && !canPlayFlv)
      || !playUrlsRef.current[playKey]
      || (!nativeStartFailed && isPlayUrlFresh(playKey))
      || autoRefreshRef.current?.scope === autoRefreshScope
    ) {
      return false;
    }
    autoRefreshRef.current = { scope: autoRefreshScope, failedAttempt: attemptKey };
    refreshCurrentPlay(nativeStartFailed ? "native_load_refresh" : "stale_refresh", undefined, true);
    return true;
  }, [active, attemptKey, playingKey, kind, curId, allowed, canPlayHls, canPlayMp4, canPlayFlv, playUrlsRef, playKey, isPlayUrlFresh, autoRefreshScope, refreshCurrentPlay]);

  const markStreamHealthy = useCallback(() => {
    autoRefreshRef.current = null;
  }, []);

  const putBoundedDetail = useCallback((id: number, value: Detail) => putDetail(id, value, pinnedIds()), [putDetail, pinnedIds]);
  const putBoundedPost = useCallback((id: number, value: Post) => putPost(id, value, pinnedIds()), [putPost, pinnedIds]);

  const prevSourceRevRef = useRef(activeSourceRev);
  useEffect(() => {
    if (prevSourceRevRef.current === activeSourceRev) return;
    prevSourceRevRef.current = activeSourceRev;
    // Active source was updated, overwritten, rolled back, or switched: Rust media::clear_caches()
    // has already purged inline playlists, PlayInfo headers, and decrypt bindings, so drop cached
    // stream URLs and details unconditionally to force fresh api.video() / api.play().
    autoRefreshRef.current = null;
    setOriginEpoch(value => value + 1);
    clearAllPlayUrls();
    clearAllPlayQualities();
    setPlayingKey("");
    setErr("");
    if (active) setWaiting(true);
    setProxyRetry(value => value + 1);
  }, [activeSourceRev, active, setOriginEpoch, clearAllPlayUrls, clearAllPlayQualities, setPlayingKey, setErr, setWaiting, setProxyRetry]);

  useEffect(() => {
    const onProxyChanged = () => {
      setErr("");
      // Resolved media is retried in VideoSurface. Only an unresolved API call
      // needs another lookup, so a working stream keeps its episode and position.
      if (!playUrl) {
        if (active) setWaiting(true);
        setProxyRetry(value => value + 1);
      } else if (active) {
        setWaiting(true);
      }
    };
    const onLineChanged = () => {
      autoRefreshRef.current = null;
      setOriginEpoch(value => value + 1);
      // Keep an actively playing, healthy stream uninterrupted while purging all
      // prefetched/inactive/errored URLs from the previous line.
      if (active && playingKey === playKey && !err && playUrl) {
        keepOnlyPlayUrl(playKey);
        keepOnlyPlayQualities(playKey);
        return;
      }
      clearAllPlayUrls();
      clearAllPlayQualities();
      setPlayingKey("");
      setErr("");
      if (active) setWaiting(true);
      setProxyRetry(value => value + 1);
    };
    window.addEventListener("hg:proxy-changed", onProxyChanged);
    window.addEventListener("hg:line-changed", onLineChanged);
    return () => {
      window.removeEventListener("hg:proxy-changed", onProxyChanged);
      window.removeEventListener("hg:line-changed", onLineChanged);
    };
  }, [active, playUrl, playingKey, playKey, err, setErr, setWaiting, setProxyRetry, setOriginEpoch, clearAllPlayUrls, clearAllPlayQualities, keepOnlyPlayUrl, keepOnlyPlayQualities, setPlayingKey]);

  useEffect(() => {
    if (!active || kind !== "video" || !curId || !allowed || (!canPlayHls && !canPlayMp4 && !canPlayFlv)) return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (!playUrlsRef.current[playKey] || isPlayUrlFresh(playKey) || isActivelyPlayingCurrent()) return;
      refreshCurrentPlay("stale_refresh");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [active, kind, curId, allowed, canPlayHls, canPlayMp4, canPlayFlv, playKey, playUrlsRef, isPlayUrlFresh, isActivelyPlayingCurrent, refreshCurrentPlay]);

  /* With filtering enabled, details are the gate: no media is requested before tags settle. */
  useEffect(() => {
    if (!active) return;
    const epoch = lineEpoch;
    // Browser video reads can share an exclusive navigation lock. The existing
    // post-playing prefetch checks the next video; neither neighbor gates this one.
    const candidates = filtering && !(browserMode && kind === "video")
      ? [effectiveVideoIds[index], effectiveVideoIds[index + 1], effectiveVideoIds[index - 1]]
      : [effectiveVideoIds[index]];
    const need = candidates.filter((id): id is number => id !== undefined);
    need.forEach(id => {
      const key = `${accountScope}:${epoch}:${kind}:${id}`;
      const hasItem = kind === "post" ? Boolean(postsRef.current[id]) : Boolean(detailsRef.current[id]);
      if ((checkedRef.current[key] && hasItem) || tagErrorsRef.current[key]) return;
      const request = kind === "post" ? api.post(id) : requestDetail(id);
      request.then(value => {
        if (!mounted.current || actionContext.current.accountScope !== accountScope || actionContext.current.lineEpoch !== epoch) return;
        if (!value) {
          setTagError(key, tr("feed.tagsUnavailablePleaseRetry"));
          return;
        }
        if (kind === "post") putBoundedPost(id, value as Post);
        else putBoundedDetail(id, value as Detail);
        clearTagError(key);
        markChecked(key);
      }).catch(error => {
        if (mounted.current && actionContext.current.accountScope === accountScope && actionContext.current.lineEpoch === epoch) {
          setTagError(key, error instanceof Error ? error.message : tr("feed.tagsUnavailablePleaseRetry"));
        }
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, kind, index, effectiveVideoIds, proxyRetry, lineEpoch, accountScope, requestDetail, filtering, browserMode]);

  /* 相关推荐只在用户打开详情时拉取，避免和首播抢占网络。 */
  useEffect(() => {
    if (!active || !curId || kind !== "video" || !allowed || !canRelated || (panel !== "detail" && !seatedDetail) || relatedByVideoRef.current[relatedKey]) return;
    api.related(curId).then((r) => {
      if (mounted.current) putRelated(relatedKey, r?.items || []);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, curId, kind, allowed, panel, seatedDetail, relatedKey]);

  /* 拉播放地址 */
  useEffect(() => {
    if (currentAttempt.current?.key !== attemptKey) currentAttempt.current = null;
    if (!active || kind !== "video" || !curId || !allowed || (!canPlayHls && !canPlayMp4 && !canPlayFlv)) return;
    const interactive = !document.hidden && (
      (initialInteractionPending.current && interactiveOnOpen) || manualInteraction.current === attemptKey
    );
    initialInteractionPending.current = false;
    manualInteraction.current = "";
    if (playUrlsRef.current[playKey]) {
      if (isPlayUrlFresh(playKey) || isActivelyPlayingCurrent()) return;
      refreshCurrentPlay("stale_refresh");
      return;
    }
    let alive = true;
    // Uncovering the same page is not a retry (including dismissal of verification).
    const request = currentAttempt.current?.request ?? requestPlay(curId, curEp, interactive);
    currentAttempt.current = { key: attemptKey, request };
    request
      .then((info) => {
        if (!alive || !isCurrentPlayback()) return;
        const qualities = sanitizePlayQualities(info?.qualities);
        const hevcStream = info?.streams?.hevc || info?.video_url_hevc || "";
        const streamUrl = info?.streams?.main || info?.video_url || hevcStream || qualities[0]?.url || "";
        const kind = info?.streams?.main ? "main" : info?.video_url ? "video_url" : hevcStream ? "hevc" : qualities.length ? "qualities" : "none";
        const hasQualities = qualities.length > 0;
        const episode = Number.isSafeInteger(curEp) && curEp > 0 ? curEp : undefined;
        logLine(`[play] resolved=${!!streamUrl} kind=${kind} has_qualities=${hasQualities}`);
        tracePlayback("play.resolve", { episode, resolved: !!streamUrl, kind, has_qualities: hasQualities });
        if (!streamUrl) throw new Error(tr("feed.noPlaybackStreamAvailable"));
        putPlayUrl(playKey, streamUrl);
        if (hevcStream) putHevcUrl(playKey, hevcStream);
        if (qualities.length) putPlayQualities(playKey, qualities);
        else clearPlayQualities(playKey);
        if (info?.danmaku) {
          setPlayDanmaku((prev) => ({ ...prev, [playKey]: info.danmaku! }));
        }
        recordPlayStart(curId, curEp, info?.isLive ? 0 : info?.duration);
      })
      .catch((e) => {
        if (alive && isCurrentPlayback()) {
          setErr((e as Error).message || tr("feed.failedToResolvePlaybackUrl"));
          setWaiting(false);
        }
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, curId, curEp, attemptKey, interactiveOnOpen, allowed, requestPlay, canPlayHls, canPlayMp4, canPlayFlv]);

  /* 当前集起播后按 episodes 数组顺序与有效片尾窗口预取下一集，进入预热窗口再预热下一集媒体与（含跳过片头时的）目标分片。 */
  const curEpIndex = episodes.findIndex((e) => e.ep_num === curEp);
  const currentEpisode = curEpIndex >= 0 ? episodes[curEpIndex] : undefined;
  const nextEpisodeNum = curEpIndex >= 0 ? episodes[curEpIndex + 1]?.ep_num : undefined;
  const nextEpKey = nextEpisodeNum !== undefined ? `${accountScope}:${curId}:${nextEpisodeNum}` : "";
  const nextFeedEp = nextVideoId ? resolvePrefetchEp(nextVideoId, details[nextVideoId]) : 1;
  const nextFeedKey = nextVideoId ? `${accountScope}:${nextVideoId}:${nextFeedEp}` : "";
  const skipOutroEnabled = nextEpisodeNum !== undefined && skipOutroSecs > 0;
  const preheatReady = active && kind === "video" && allowed && playingKey === playKey && !paused && !err;
  const hasFreshNextEpUrl = Boolean(nextEpKey && isPlayUrlFresh(nextEpKey));
  const hasFreshNextFeedUrl = Boolean(nextFeedKey && isPlayUrlFresh(nextFeedKey));
  const nextEpPreheatUrl = hasFreshNextEpUrl
    ? resolvePreferredStreamUrl({
        qualities: playQualities[nextEpKey],
        mainUrl: playUrls[nextEpKey],
        hevcUrl: hevcUrls[nextEpKey],
        preferHevc,
        selectedQualityId,
        hevcSupported: canDecodeHevc(),
      })
    : "";
  const nextFeedPreheatUrl = hasFreshNextFeedUrl
    ? resolvePreferredStreamUrl({
        qualities: playQualities[nextFeedKey],
        mainUrl: playUrls[nextFeedKey],
        hevcUrl: hevcUrls[nextFeedKey],
        preferHevc,
        selectedQualityId,
        hevcSupported: canDecodeHevc(),
      })
    : "";
  const qualityScopeTag = selectedQualityId || (preferHevc ? "h" : "m");
  useNextEpisodeUrlPrefetch({
    active, curId, nextEpisode: nextEpisodeNum, kind, allowed, playingKey, playKey,
    accountScope, permissionKey, clock: playbackClock, duration, skipIntroSecs, skipOutroSecs, skipOutroEnabled,
    isNextUrlFresh: () => Boolean(nextEpKey && isPlayUrlFresh(nextEpKey, NEXT_EP_REUSE_TTL_MS)),
    playGuard, requestPlay, putPlayUrl: putPrefetchPlayUrl, putHevcUrl,
  });
  useNextEpisodePreheat({
    enabled: preheatReady && nextEpisodeNum !== undefined && hasFreshNextEpUrl, clock: playbackClock, duration, preferDirect, preferFlv,
    nextUrl: nextEpPreheatUrl,
    scopeKey: `${accountScope}:${lineEpoch}:${proxyRetry}:${permissionKey}:${curId}:${nextEpisodeNum ?? 0}:${qualityScopeTag}`,
    skipIntroSecs, skipOutroSecs, skipOutroEnabled, preferredQualityId: selectedQualityId,
    isNextUrlFresh: () => Boolean(nextEpKey && isPlayUrlFresh(nextEpKey)),
    nextFeedEnabled: preheatReady && Boolean(nextVideoId) && hasFreshNextFeedUrl,
    nextFeedUrl: nextFeedPreheatUrl,
    nextFeedScopeKey: `${accountScope}:${lineEpoch}:${proxyRetry}:${permissionKey}:feed:${nextVideoId ?? 0}:${nextFeedEp}:${qualityScopeTag}`,
  });
  useNextVideoPrefetch({
    active, mounted, curId, index, nextVideoId, kind, mode, allowed, playingKey, playKey,
    nextFeedKey, hasNextFeedUrl: hasFreshNextFeedUrl, permissionKey, accountScope,
    lineEpoch, filtering, blockReason, onBlocked, requestDetail, requestPlay, hasHistoryFor,
    resolvePrefetchEp, idsRef, detailsRef, playGuard, putDetail: putBoundedDetail, markChecked, putPlayUrl: putPrefetchPlayUrl, putHevcUrl, hasPlayUrl,
  });

  const { capabilities: activeCaps } = useSourceState();
  const danmaku = useDanmakuSession({
    active: active && kind === "video" && allowed,
    sourceId: activeSourceRev ? activeSourceRev.split("@")[0] : "",
    videoId: curId,
    episodeNum: curEp,
    episodes,
    videoTitle: (curId && details[curId]?.title) || "",
    playKey,
    playingKey,
    paused,
    hasNativeCap: Boolean(activeCaps.playback.danmaku),
    playDanmaku: playDanmaku[playKey],
  });

  return { currentEpisode, nextEpisodeNum, retryStream, retryStreamInteractive, allowInteractivePlayback, handleStreamError, markStreamHealthy, playQualities, danmaku };
}
