import { Button, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { lazy, startTransition, Suspense, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type UIEvent } from "react";
import { createPortal } from "react-dom";
import { api, APP_VERSION, fmt, fmtTime, isMobile, platform } from "../../shared/api/api";
import type { Detail, Post } from "../../shared/api/types";
import {
  detailEpisodeCount, favoriteWatchState, filterFavoriteVideoIds, formatWatchProgress, resolveResumeTarget,
  unwatchedEpisodeCount, unwatchedNewEpisodes, watchProgressRatio, type FavoriteSeriesFilter, type FavoriteWatchFilter,
} from "../../shared/model/favoriteProgress";
import {
  DETAIL_LOADED_EVENT,
  FAVORITE_SNAPSHOTS_CLEARED_EVENT,
  flushFavoriteSnapshot,
  readFavoriteSnapshot,
  saveFavoriteSnapshot,
  upsertFavoriteSnapshotEntry,
  type DetailLoadedPayload,
  type FavoriteSnapshotScope,
} from "../../shared/model/favoriteDetailCache";
import {
  buildMergedFavoriteEntries,
  makeFallbackPost,
  makeFallbackVideoDetail,
  makeFavoriteKey,
  parseFavoriteKey,
  type BoundFavoriteEntry,
  type MergedSourceBucket,
} from "../../shared/model/mergedFavorites";
import { sourceDisplayName, sortSourcesWithPinned } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { readFavoriteOrderMap } from "../../shared/storage/storage";
import type { SourceSessionSummary } from "../../shared/api/api";
import { SourceSelect } from "../../shared/ui/SourceSelect";
import { useAccount, useAccountScope, useHistory, useNavigationActions, useSourceState, useToast, type WatchProgress } from "../../shared/model/store";
import { Avatar, ConfirmDialog, Empty, Img, Modal, PosterGridSkeleton, Sheet } from "../../shared/ui/ui";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import AppUpdateDot from "../../shared/ui/AppUpdateDot";
import { MediaCard, VirtualMediaGrid } from "../../shared/ui/cards";
import { classifyCoverAspect, type CoverAspect } from "../../shared/ui/coverFit";
import { HorizontalShelf } from "../../shared/ui/HorizontalShelf";
import { cardEpisodeLabel } from "../../shared/lib/episodeDisplay";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { CollectionLink, CollectionLinks } from "../../shared/ui/CollectionLink";
import { ILayers, ICheck, IChevR, IClock, IHeart, ILogout, IPlayF, IRefresh, IScan, ISearch, ISettingsF, IStar, IUser, IFilter } from "../../shared/ui/icons";
import { formatI18nList, tr } from "../../shared/i18n";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { triggerHaptic } from "../../shared/lib/haptics";
import { getFullscreenElement } from "../../shared/lib/fullscreen";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { registerOverlayBack } from "../../shared/lib/back";

const LibraryDialog = lazy(() => import("../library/LibraryDialog"));
const TvQrSyncModal = lazy(() => import("../settings/TvQrSyncModal"));

const FAVORITE_REFRESH_TOAST_TAG = "favorite-refresh";
const MAX_CONTINUE_WATCHING = 8;
const SNAPSHOT_COALESCE_MS = 1000;
const HYDRATE_UI_BATCH_SIZE = 24;
const HYDRATE_UI_FLUSH_MS = 250;
const TAIL_HYDRATE_UI_BATCH_SIZE = 48;
const TAIL_HYDRATE_UI_FLUSH_MS = 1000;
const TAIL_HYDRATE_IDLE_DELAY_MS = 180;
const FILTER_MENU_GAP = 8;
const FILTER_MENU_MARGIN = 12;
const PULL_REFRESHING_HEIGHT = 40;
const PULL_TRIGGER_HEIGHT = 50;
const PULL_MAX_HEIGHT = 88;
const PULL_DAMPING_DISTANCE = 100;
const PULL_SETTLE_MS = 220;

const getMediaItemKey = (item: { id: number }) => item.id;
const getBoundEntryKey = (item: BoundFavoriteEntry) => item.key;

type FilterMenuPlacement = {
  top: number;
  left: number;
  maxHeight: number;
  side: "bottom" | "top";
  ready: boolean;
};

/* 切换源、账号或线路时同步重挂载 ProfileContent，重置局部状态与批量动作修订（不变量 #2）。 */
export default function Profile({ wide, active = true }: { wide: boolean; active?: boolean }) {
  const { activeSource, lineEpoch } = useSourceState();
  const { accountScope } = useAccountScope();
  return <ProfileContent key={`${activeSource?.id ?? "no-source"}:${accountScope}:${lineEpoch}`} wide={wide} active={active} />;
}

function ProfileContent({ wide, active }: { wide: boolean; active: boolean }) {
  const updateDescription = useId();
  const { blockReason } = useContentPreferences();
  const {
    user, setLoginOpen, logout, favs, favSet, postFavs, favEpCounts,
    seedFavoriteEpisodes, ackFavoriteEpisodes, setCollected,
    clearHistory, removeHistory, accountSync, syncAccount, accountGeneration,
    accountScope, sourceLibraryRevision, readSourceLibrarySnapshot, removeOtherSourceFavorite,
  } = useAccount();
  const { push, setTab: setAppTab, activateSourceAndPush } = useNavigationActions();
  const { lineEpoch, capabilities, accountFeatures, activeSource, sourceState, sourceStateStatus } = useSourceState();
  const sourceOrganization = useSourceOrganization();
  const toast = useToast();
  const history = useHistory(active);
  const snapshotSourceId = activeSource?.id ?? null;
  /* source_state 未返回时不启动 hydration：既避免用兼容模式的假 favs 白发请求，
   * 也让快照在真实源就绪后的同一轮渲染里同步上屏（#386）。 */
  const sourceReady = sourceStateStatus !== "loading";
  const [tab, setTab] = useState<"fav" | "history">("fav");
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [favKind, setFavKind] = useState<"video" | "post">("video");
  const [favSourceFilter, setFavSourceFilter] = useState<string>("all");
  const [favFilter, setFavFilter] = useState<FavoriteWatchFilter>("all");
  const [favSeriesFilter, setFavSeriesFilter] = useState<FavoriteSeriesFilter>("all");
  const [sourceSessions, setSourceSessions] = useState<Record<string, SourceSessionSummary>>({});
  const [otherVideoCache, setOtherVideoCache] = useState<Record<string, Detail>>({});
  const [otherPostCache, setOtherPostCache] = useState<Record<string, Post>>({});
  const otherVideoCacheRef = useRef(otherVideoCache);
  otherVideoCacheRef.current = otherVideoCache;
  const otherPostCacheRef = useRef(otherPostCache);
  otherPostCacheRef.current = otherPostCache;
  const otherHydrateAttemptedRef = useRef(new Set<string>());
  const [otherReloadTick, setOtherReloadTick] = useState(0);
  const switchingFavoriteRef = useRef(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [filterMenuPlacement, setFilterMenuPlacement] = useState<FilterMenuPlacement>({
    top: 0,
    left: 0,
    maxHeight: 360,
    side: "bottom",
    ready: false,
  });
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const filterMenuId = useId();
  /* 冷启动先用上次落盘的详情快照渲染，后台重验逐批覆盖（#386）。 */
  const [videoCache, setVideoCache] = useState<Record<number, Detail>>({});
  const videoCacheRef = useRef(videoCache);
  videoCacheRef.current = videoCache;
  const videoLoadedAtRef = useRef(new Map<number, number>());
  const inFlightVideosRef = useRef(new Map<number, Promise<Detail>>());
  const continueHydrateFailedRef = useRef(new Set<number>());
  const continueCoverRefreshTriedRef = useRef(new Set<string>());
  const [continueCoverFailedKeys, setContinueCoverFailedKeys] = useState<Record<string, true>>({});
  const [continueCoverAspects, setContinueCoverAspects] = useState<Record<string, CoverAspect>>({});
  const [continueCoverRefreshTick, setContinueCoverRefreshTick] = useState(0);
  const refreshedFavorites = useRef(new Set<number>());
  const [postCache, setPostCache] = useState<Record<number, Post>>({});
  const postCacheRef = useRef(postCache);
  postCacheRef.current = postCache;
  /* 首挂载时 source_state 可能尚未返回（activeSource=null）。源就绪当轮直接把快照
   * 合入渲染视图：卡片与重验请求同帧出现，不等任何 api_video 响应（#386）。
   * 内存态（重验结果）优先于快照旧值。 */
  const [snapshotClearTick, setSnapshotClearTick] = useState(0);
  const mountGenerationRef = useRef(accountGeneration());
  const pendingSnapshotRef = useRef<{ videos: Record<number, Detail>; posts: Record<number, Post>; hasData: boolean }>({
    videos: {},
    posts: {},
    hasData: false,
  });
  const snapshotWriteTimerRef = useRef<number | undefined>(undefined);
  const discardPendingSnapshot = useCallback(() => {
    if (snapshotWriteTimerRef.current !== undefined) {
      window.clearTimeout(snapshotWriteTimerRef.current);
      snapshotWriteTimerRef.current = undefined;
    }
    pendingSnapshotRef.current = { videos: {}, posts: {}, hasData: false };
  }, []);
  useEffect(() => {
    const onCleared = () => {
      discardPendingSnapshot();
      setSnapshotClearTick((n) => n + 1);
    };
    window.addEventListener(FAVORITE_SNAPSHOTS_CLEARED_EVENT, onCleared);
    return () => window.removeEventListener(FAVORITE_SNAPSHOTS_CLEARED_EVENT, onCleared);
  }, [discardPendingSnapshot]);
  const snapshotScope = useMemo<FavoriteSnapshotScope>(
    () => ({ sourceId: snapshotSourceId, userId: user?.id ?? null }),
    [snapshotSourceId, user?.id],
  );
  const snapshotScopeRef = useRef(snapshotScope);
  snapshotScopeRef.current = snapshotScope;
  const sourceReadyRef = useRef(sourceReady);
  sourceReadyRef.current = sourceReady;
  const snapshotView = useMemo(
    () => (sourceReady && snapshotScope.sourceId ? readFavoriteSnapshot(snapshotScope) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceReady, snapshotScope, snapshotClearTick],
  );
  const viewVideoCache = useMemo(
    () => (snapshotView && Object.keys(snapshotView.videos).length
      ? { ...snapshotView.videos, ...videoCache }
      : videoCache),
    [snapshotView, videoCache],
  );
  const viewPostCache = useMemo(
    () => (snapshotView && Object.keys(snapshotView.posts).length
      ? { ...snapshotView.posts, ...postCache }
      : postCache),
    [snapshotView, postCache],
  );
  const viewVideoCacheRef = useRef(viewVideoCache);
  viewVideoCacheRef.current = viewVideoCache;
  const viewPostCacheRef = useRef(viewPostCache);
  viewPostCacheRef.current = viewPostCache;
  const historyRef = useRef(history);
  historyRef.current = history;
  const keepSnapshot = () => ({
    videoIds: [...favsRef.current, ...historyRef.current.map(row => row.id)],
    postIds: postFavsRef.current,
  });
  const flushCoalescedSnapshot = useCallback((flushDisk = true, deferWrite = false) => {
    if (snapshotWriteTimerRef.current !== undefined) {
      window.clearTimeout(snapshotWriteTimerRef.current);
      snapshotWriteTimerRef.current = undefined;
    }
    const pending = pendingSnapshotRef.current;
    const sameSession = accountGeneration() === mountGenerationRef.current;
    if (pending.hasData) {
      pendingSnapshotRef.current = { videos: {}, posts: {}, hasData: false };
      if (sameSession && sourceReadyRef.current && snapshotScopeRef.current.sourceId) {
        saveFavoriteSnapshot(
          snapshotScopeRef.current,
          {
            ...(Object.keys(pending.videos).length > 0 ? { videos: pending.videos } : {}),
            ...(Object.keys(pending.posts).length > 0 ? { posts: pending.posts } : {}),
          },
          keepSnapshot(),
          deferWrite ? { defer: true } : undefined,
        );
      }
    }
    if (flushDisk && sameSession) {
      flushFavoriteSnapshot();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountGeneration]);
  const queueSnapshotPatch = useCallback((patch: { videos?: Record<number, Detail>; posts?: Record<number, Post> }, deferWrite = false) => {
    if (!sourceReadyRef.current || !snapshotScopeRef.current.sourceId) return;
    if (accountGeneration() !== mountGenerationRef.current) return;
    const pending = pendingSnapshotRef.current;
    let added = false;
    if (patch.videos) {
      for (const [id, detail] of Object.entries(patch.videos)) {
        pending.videos[Number(id)] = detail;
        added = true;
      }
    }
    if (patch.posts) {
      for (const [id, post] of Object.entries(patch.posts)) {
        pending.posts[Number(id)] = post;
        added = true;
      }
    }
    if (!added) return;
    pending.hasData = true;
    if (snapshotWriteTimerRef.current === undefined) {
      snapshotWriteTimerRef.current = window.setTimeout(() => {
        snapshotWriteTimerRef.current = undefined;
        flushCoalescedSnapshot(false, deferWrite);
      }, deferWrite ? SNAPSHOT_COALESCE_MS * 2 : SNAPSHOT_COALESCE_MS);
    }
  }, [accountGeneration, flushCoalescedSnapshot]);
  useEffect(() => {
    const flushNow = () => flushCoalescedSnapshot(true);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushNow);
      document.removeEventListener("visibilitychange", onVisibility);
      flushCoalescedSnapshot(true);
    };
  }, [flushCoalescedSnapshot]);
  const fetchVideoDetail = (id: number): Promise<Detail> => {
    const existing = inFlightVideosRef.current.get(id);
    if (existing) return existing;
    const request = api.video(id).finally(() => {
      if (inFlightVideosRef.current.get(id) === request) inFlightVideosRef.current.delete(id);
    });
    inFlightVideosRef.current.set(id, request);
    return request;
  };
  useEffect(() => {
    const onDetailLoaded = (event: Event) => {
      const payload = (event as CustomEvent<DetailLoadedPayload>).detail;
      if (!payload || payload.accountScope !== accountScope || payload.lineEpoch !== lineEpoch) return;
      const detail = payload.detail;
      if (!detail || !Number.isSafeInteger(detail.id) || detail.id <= 0) return;
      const relevant = favSetRef.current.has(detail.id) || historyRef.current.some((row) => row.id === detail.id);
      if (!relevant) return;
      videoLoadedAtRef.current.set(detail.id, Date.now());
      setVideoCache((previous) => ({ ...previous, [detail.id]: detail }));
      if (sourceReadyRef.current && snapshotScopeRef.current.sourceId) {
        queueSnapshotPatch({ videos: { [detail.id]: detail } });
      }
    };
    window.addEventListener(DETAIL_LOADED_EVENT, onDetailLoaded);
    return () => window.removeEventListener(DETAIL_LOADED_EVENT, onDetailLoaded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountScope, lineEpoch, queueSnapshotPatch]);
  const initialBatch = isMobile ? 12 : 24;
  const [limits, setLimits] = useState({ favVideo: initialBatch, favPost: initialBatch, history: initialBatch });
  const limitsRef = useRef(limits);
  limitsRef.current = limits;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const scrollRef = useRef<HTMLDivElement>(null);
  const pullContentRef = useRef<HTMLDivElement>(null);
  const pullIndicatorRef = useRef<HTMLDivElement>(null);
  const pullSettleTimerRef = useRef(0);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [failedIds, setFailedIds] = useState<number[]>([]);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [tailHydrating, setTailHydrating] = useState(false);
  const urgentHydrateRef = useRef(false);
  const wakeTailRef = useRef<(() => void) | null>(null);
  const [pullStage, setPullStage] = useState<"idle" | "pulling" | "ready">("idle");
  const pullDistanceRef = useRef(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);
  const pullRefreshingRef = useRef(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const logoutPending = useRef(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [selectedFavKeys, setSelectedFavKeys] = useState<string[]>([]);
  const [managing, setManaging] = useState(false);
  const [localQuery, setLocalQuery] = useState("");
  const localSearchRef = useRef<HTMLInputElement>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const removalPending = useRef(false);
  const [clearHistoryOpen, setClearHistoryOpen] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [clearHistoryError, setClearHistoryError] = useState("");
  const clearHistoryPending = useRef(false);
  const tabIndex = tab === "fav" ? 0 : 1;
  const tabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollRef,
    tabIndex,
    tabCount: 2,
    onTabChange: index => {
      const next = index === 0 ? "fav" : "history";
      if (next === tab) return;
      setTab(next);
      setManaging(false);
      setSelectedIds([]);
      setSelectedFavKeys([]);
      setLocalQuery("");
    },
  });
  const [blockedPrompt, setBlockedPrompt] = useState<{
    id: number; kind: "video" | "post"; reason: string; removableFav: boolean;
    sourceId?: string; sourceName?: string; switchableCloud?: boolean;
  } | null>(null);
  const [removingBlocked, setRemovingBlocked] = useState(false);
  const mounted = useRef(true);
  const actionRevision = useRef(0);
  const networkRevision = useRef(0);
  useLayoutEffect(() => {
    mounted.current = true;
    const invalidateAction = () => { actionRevision.current++; };
    const invalidateNetwork = () => {
      actionRevision.current++;
      networkRevision.current++;
      inFlightVideosRef.current.clear();
    };
    window.addEventListener("hg:line-changed", invalidateNetwork);
    window.addEventListener("hg:proxy-changed", invalidateNetwork);
    window.addEventListener("hg:source-changed", invalidateNetwork);
    return () => {
      mounted.current = false;
      invalidateAction();
      window.removeEventListener("hg:line-changed", invalidateNetwork);
      window.removeEventListener("hg:proxy-changed", invalidateNetwork);
      window.removeEventListener("hg:source-changed", invalidateNetwork);
    };
  }, []);

  const installedSources = useMemo(() => {
    if (!sourceState || sourceState === "unsupported") return [];
    const activeItem = activeSource
      ? sourceState.sources.find((s) => s.id === activeSource.id) ?? activeSource
      : sourceState.sources.find((s) => s.active) ?? null;
    const inactive = sortSourcesWithPinned(
      sourceState.sources.filter((s) => s.id !== activeItem?.id),
      sourceOrganization,
    );
    return activeItem ? [activeItem, ...inactive] : inactive;
  }, [sourceState, activeSource, sourceOrganization]);
  const isMultiSource = installedSources.length > 1;
  const sourceListSig = useMemo(() => installedSources.map((s) => s.id).join("\n"), [installedSources]);
  useEffect(() => {
    if (!sourceReady || !isMultiSource) return;
    let alive = true;
    void api.sourceSessions().then((map) => {
      if (alive && map && typeof map === "object") setSourceSessions(map);
    });
    return () => { alive = false; };
  }, [sourceReady, isMultiSource, sourceListSig, user?.id]);
  useEffect(() => {
    if (favSourceFilter === "all") return;
    if (!installedSources.some((s) => s.id === favSourceFilter)) {
      setFavSourceFilter("all");
      setSelectedFavKeys([]);
    }
  }, [favSourceFilter, installedSources]);

  const favsRef = useRef(favs);
  favsRef.current = favs;
  const favSetRef = useRef(favSet);
  favSetRef.current = favSet;
  const postFavsRef = useRef(postFavs);
  postFavsRef.current = postFavs;
  const userRef = useRef(user);
  userRef.current = user;
  const showingPostsRef = useRef(false);
  const continueWatchingIdRef = useRef<number | null>(null);

  const refreshFavoritesForUpdates = async () => {
    if (pullRefreshingRef.current) return;
    const generation = accountGeneration();
    const revision = actionRevision.current;
    const current = () => mounted.current && accountGeneration() === generation && actionRevision.current === revision;
    pullRefreshingRef.current = true;
    setPullRefreshing(true);
    setFailedIds([]);
    otherHydrateAttemptedRef.current.clear();
    setOtherReloadTick((n) => n + 1);
    continueHydrateFailedRef.current.clear();
    continueCoverRefreshTriedRef.current.clear();
    setContinueCoverFailedKeys({});
    setContinueCoverAspects({});
    setContinueCoverRefreshTick((n) => n + 1);
    try {
      const beforeCounts = new Map<number, number>();
      for (const id of favsRef.current) {
        const prevDetail = viewVideoCacheRef.current[id];
        if (prevDetail) beforeCounts.set(id, detailEpisodeCount(prevDetail));
      }
      if (userRef.current) {
        await syncAccount({ manual: true }).catch(() => {});
        if (!current()) return;
      }
      refreshedFavorites.current.clear();
      const continueId = continueWatchingIdRef.current;
      const refreshContinueOutsideTargets = async () => {
        if (continueId === null) return;
        const result = await fetchVideoDetail(continueId).catch(() => null);
        if (!current() || !result) return;
        videoLoadedAtRef.current.set(continueId, Date.now());
        setVideoCache((previous) => ({ ...previous, [continueId]: result }));
        queueSnapshotPatch({ videos: { [continueId]: result } });
      };
      if (tabRef.current === "history") {
        const targets = historyRef.current.slice(0, limitsRef.current.history).map((row) => row.id);
        const targetSet = new Set(targets);
        const failedList: number[] = [];
        let bufferedVideos: Record<number, Detail> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiVideos = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedVideos;
          bufferedVideos = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setVideoCache((previous) => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        for (let offset = 0; offset < targets.length; offset += 6) {
          const batch = targets.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map((id) => fetchVideoDetail(id)));
          if (!current()) return;
          const loaded: Record<number, Detail> = {};
          let hasUncached = false;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              if (!viewVideoCacheRef.current[id]) hasUncached = true;
              loaded[id] = result.value;
              bufferedVideos[id] = result.value;
              bufferedCount += 1;
              videoLoadedAtRef.current.set(id, Date.now());
            } else if (!viewVideoCacheRef.current[id]) {
              failedList.push(id);
            }
          });
          if (Object.keys(loaded).length > 0) {
            queueSnapshotPatch({ videos: loaded });
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (hasUncached) flushUiVideos(true);
            else if (bufferedCount >= HYDRATE_UI_BATCH_SIZE || now - lastUiFlushAt >= HYDRATE_UI_FLUSH_MS) flushUiVideos(false);
          }
        }
        flushUiVideos(true);
        if (continueId !== null && !targetSet.has(continueId)) {
          await refreshContinueOutsideTargets();
          flushCoalescedSnapshot(true);
          if (!current()) return;
        } else {
          flushCoalescedSnapshot(true);
        }
        setFailedIds(failedList);
        toast(tr("account.watchHistoryRefreshed"), "ok", FAVORITE_REFRESH_TOAST_TAG);
      } else if (showingPostsRef.current) {
        const targets = [...postFavsRef.current];
        const loaded: Record<number, Post> = {};
        const failedList: number[] = [];
        for (let offset = 0; offset < targets.length; offset += 6) {
          const batch = targets.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map((id) => api.post(id)));
          if (!current()) return;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) loaded[id] = result.value;
            else if (!viewPostCacheRef.current[id]) failedList.push(id);
          });
        }
        setPostCache((previous) => ({ ...previous, ...loaded }));
        queueSnapshotPatch({ posts: loaded });
        await refreshContinueOutsideTargets();
        flushCoalescedSnapshot(true);
        if (!current()) return;
        setFailedIds(failedList);
        toast(tr("account.favoritesRefreshed"), "ok", FAVORITE_REFRESH_TOAST_TAG);
      } else {
        const targets = [...favsRef.current];
        const targetSet = new Set(targets);
        const visibleSlice = new Set(targets.slice(0, limitsRef.current.favVideo));
        let updatedShows = 0;
        let addedEpisodes = 0;
        const failedList: number[] = [];
        let bufferedVideos: Record<number, Detail> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiVideos = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedVideos;
          bufferedVideos = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setVideoCache((previous) => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        for (let offset = 0; offset < targets.length; offset += 6) {
          const batch = targets.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map((id) => fetchVideoDetail(id)));
          if (!current()) return;
          const loaded: Record<number, Detail> = {};
          let hasUncachedVisible = false;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              if (!viewVideoCacheRef.current[id] && visibleSlice.has(id)) hasUncachedVisible = true;
              loaded[id] = result.value;
              bufferedVideos[id] = result.value;
              bufferedCount += 1;
              videoLoadedAtRef.current.set(id, Date.now());
              refreshedFavorites.current.add(id);
              const before = beforeCounts.get(id) ?? 0;
              const after = detailEpisodeCount(result.value);
              if (before > 0 && after > before) {
                updatedShows += 1;
                addedEpisodes += after - before;
              }
            } else if (!viewVideoCacheRef.current[id]) {
              failedList.push(id);
            }
          });
          if (Object.keys(loaded).length > 0) {
            queueSnapshotPatch({ videos: loaded });
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (hasUncachedVisible) flushUiVideos(true);
            else if (bufferedCount >= HYDRATE_UI_BATCH_SIZE || now - lastUiFlushAt >= HYDRATE_UI_FLUSH_MS) flushUiVideos(false);
          }
        }
        flushUiVideos(true);
        if (continueId !== null && !targetSet.has(continueId)) {
          await refreshContinueOutsideTargets();
          flushCoalescedSnapshot(true);
          if (!current()) return;
        } else {
          flushCoalescedSnapshot(true);
        }
        setFailedIds(failedList);
        if (updatedShows > 0) {
          triggerHaptic("tap");
          toast(tr("account.favoriteSUpdatedNewEpisodeS", updatedShows, addedEpisodes), "ok", FAVORITE_REFRESH_TOAST_TAG);
        } else if (targets.length > 0) {
          toast(tr("account.favoritesRefreshedNoNewEpisodesYet"), "info", FAVORITE_REFRESH_TOAST_TAG);
        } else {
          toast(tr("account.favoritesRefreshed"), "ok", FAVORITE_REFRESH_TOAST_TAG);
        }
      }
    } finally {
      pullRefreshingRef.current = false;
      if (mounted.current) setPullRefreshing(false);
    }
  };
  const refreshFavoritesRef = useRef(refreshFavoritesForUpdates);
  refreshFavoritesRef.current = refreshFavoritesForUpdates;

  const syncFilterMenuPosition = useCallback(() => {
    const trigger = filterButtonRef.current;
    const menu = filterMenuRef.current;
    if (!trigger || !menu) return;
    const triggerRect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (triggerRect.bottom < 0 || triggerRect.top > vh || triggerRect.right < 0 || triggerRect.left > vw) {
      setFilterMenuOpen(false);
      return;
    }
    const menuWidth = menu.offsetWidth || 196;
    const menuHeight = menu.scrollHeight || 280;
    const left = Math.max(FILTER_MENU_MARGIN, Math.min(triggerRect.right - menuWidth, vw - menuWidth - FILTER_MENU_MARGIN));
    const spaceBelow = vh - triggerRect.bottom - FILTER_MENU_GAP - FILTER_MENU_MARGIN;
    const spaceAbove = triggerRect.top - FILTER_MENU_GAP - FILTER_MENU_MARGIN;
    const openBelow = spaceBelow >= menuHeight || spaceBelow >= spaceAbove;
    const side: "bottom" | "top" = openBelow ? "bottom" : "top";
    const maxHeight = Math.max(120, Math.floor(openBelow ? spaceBelow : spaceAbove));
    const actualHeight = Math.min(menuHeight, maxHeight);
    const top = openBelow
      ? Math.max(FILTER_MENU_MARGIN, triggerRect.bottom + FILTER_MENU_GAP)
      : Math.max(FILTER_MENU_MARGIN, triggerRect.top - FILTER_MENU_GAP - actualHeight);
    setFilterMenuPlacement((prev) =>
      prev.ready && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5 && prev.maxHeight === maxHeight && prev.side === side
        ? prev
        : { top, left, maxHeight, side, ready: true },
    );
  }, []);

  useLayoutEffect(() => {
    if (!filterMenuOpen || isMobile) {
      setFilterMenuPlacement((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    syncFilterMenuPosition();
    let rafId = 0;
    const onScrollOrResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncFilterMenuPosition();
      });
    };
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [filterMenuOpen, syncFilterMenuPosition]);

  useEffect(() => {
    if (!filterMenuOpen || isMobile) return;
    const frame = requestAnimationFrame(() => {
      const menu = filterMenuRef.current;
      (menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')
        ?? menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [filterMenuOpen]);

  useEffect(() => {
    if (!filterMenuOpen || isMobile) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!filterWrapRef.current?.contains(target) && !filterMenuRef.current?.contains(target)) setFilterMenuOpen(false);
    };
    const isCovered = () => !filterWrapRef.current || Boolean(filterWrapRef.current.closest("[inert]"));
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || isCovered()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setFilterMenuOpen(false);
      filterButtonRef.current?.focus();
    };
    const removeBack = registerOverlayBack(() => {
      if (isCovered()) return false;
      setFilterMenuOpen(false);
      filterButtonRef.current?.focus();
      return true;
    });
    document.addEventListener("pointerdown", closeOnOutsidePress, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      removeBack();
      document.removeEventListener("pointerdown", closeOnOutsidePress, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [filterMenuOpen]);

  useEffect(() => {
    setFilterMenuOpen(false);
  }, [tab, favKind, active]);

  const historyById = useMemo(() => {
    const map = new Map<number, WatchProgress>();
    for (const row of history) {
      if (!map.has(row.id)) map.set(row.id, row);
    }
    return map;
  }, [history]);

  const otherSourceBuckets = useMemo<MergedSourceBucket[]>(() => {
    if (!sourceReady || !installedSources.length) return [];
    const out: MergedSourceBucket[] = [];
    for (const src of installedSources) {
      if (src.id === activeSource?.id) continue;
      const displayName = sourceDisplayName(src, sourceOrganization);
      const session = sourceSessions[src.id] ?? null;
      const snap = readSourceLibrarySnapshot(src.id, session, src.origins);
      const favSnap = readFavoriteSnapshot({ sourceId: src.id, userId: snap.userId });
      const otherHistoryById = new Map<number, WatchProgress>();
      for (const row of snap.history) {
        if (!otherHistoryById.has(row.id)) otherHistoryById.set(row.id, row);
      }
      const videoMap: Record<number, Detail> = { ...favSnap.videos };
      for (const id of snap.favs) {
        const cached = otherVideoCache[makeFavoriteKey(src.id, id)];
        if (cached) videoMap[id] = cached;
      }
      const postMap: Record<number, Post> = { ...favSnap.posts };
      for (const id of snap.postFavs) {
        const cached = otherPostCache[makeFavoriteKey(src.id, id)];
        if (cached) postMap[id] = cached;
      }
      const srcFavFeature = src.account?.features?.favorites !== false;
      out.push({
        sourceId: src.id,
        sourceName: src.name,
        displayName,
        active: false,
        isAccountBucket: snap.isAccountBucket,
        isCloudAccount: Boolean(snap.isAccountBucket && src.capabilities.account && srcFavFeature),
        favoritesSupported: srcFavFeature,
        postsSupported: Boolean(src.capabilities.posts),
        userId: snap.userId,
        favs: snap.favs,
        postFavs: snap.postFavs,
        historyById: otherHistoryById,
        favEpCounts: snap.favEpCounts,
        videoCache: videoMap,
        postCache: postMap,
      });
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sourceReady, installedSources, activeSource?.id, sourceOrganization,
    sourceSessions, readSourceLibrarySnapshot, sourceLibraryRevision, snapshotClearTick, otherVideoCache, otherPostCache,
  ]);

  const mergedSourceBuckets = useMemo<MergedSourceBucket[]>(() => {
    if (!sourceReady || !installedSources.length) return [];
    const activeSrc = installedSources.find((src) => src.id === activeSource?.id);
    if (!activeSrc) return otherSourceBuckets;
    const activeBucket: MergedSourceBucket = {
      sourceId: activeSrc.id,
      sourceName: activeSrc.name,
      displayName: sourceDisplayName(activeSrc, sourceOrganization),
      active: true,
      isAccountBucket: Boolean(user),
      isCloudAccount: Boolean(user && accountFeatures.favorites),
      favoritesSupported: accountFeatures.favorites,
      postsSupported: capabilities.posts,
      userId: user?.id ?? null,
      favs,
      postFavs,
      historyById,
      favEpCounts,
      videoCache: viewVideoCache,
      postCache: viewPostCache,
    };
    const out: MergedSourceBucket[] = [];
    let otherIdx = 0;
    for (const src of installedSources) {
      if (src.id === activeSrc.id) out.push(activeBucket);
      else if (otherIdx < otherSourceBuckets.length) out.push(otherSourceBuckets[otherIdx++]);
    }
    return out;
  }, [
    sourceReady, installedSources, activeSource?.id, sourceOrganization, user, accountFeatures.favorites,
    capabilities.posts, favs, postFavs, historyById, favEpCounts, viewVideoCache, viewPostCache, otherSourceBuckets,
  ]);
  const mergedBucketsById = useMemo(
    () => new Map(mergedSourceBuckets.map((bucket) => [bucket.sourceId, bucket])),
    [mergedSourceBuckets],
  );
  const anyPostsSupported = useMemo(
    () => capabilities.posts || (isMultiSource && mergedSourceBuckets.some((b) => b.postFavs.length > 0)),
    [capabilities.posts, isMultiSource, mergedSourceBuckets],
  );

  useEffect(() => {
    if (!anyPostsSupported && favKind === "post") setFavKind("video");
  }, [anyPostsSupported, favKind]);

  const showingPosts = anyPostsSupported && tab === "fav" && favKind === "post";
  showingPostsRef.current = showingPosts;
  const refreshFavorites = tab === "fav" && !showingPosts;
  const selectionMode = managing || (tab === "fav" ? selectedFavKeys.length > 0 : selectedIds.length > 0);
  const effectiveSourceFilter = isMultiSource ? favSourceFilter : (activeSource?.id ?? "all");
  const favoriteOrderMap = useMemo(
    () => readFavoriteOrderMap(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [favs, postFavs, sourceLibraryRevision, otherReloadTick, activeSource?.id],
  );
  const scopedVideoEntries = useMemo(
    () => (isMultiSource ? buildMergedFavoriteEntries(mergedSourceBuckets, "video", effectiveSourceFilter, favoriteOrderMap) : []),
    [isMultiSource, mergedSourceBuckets, effectiveSourceFilter, favoriteOrderMap],
  );
  const scopedPostEntries = useMemo(
    () => (isMultiSource ? buildMergedFavoriteEntries(mergedSourceBuckets, "post", effectiveSourceFilter, favoriteOrderMap) : []),
    [isMultiSource, mergedSourceBuckets, effectiveSourceFilter, favoriteOrderMap],
  );
  const allOtherVideoCount = useMemo(
    () => mergedSourceBuckets.reduce((sum, b) => sum + (b.active ? 0 : b.favs.length), 0),
    [mergedSourceBuckets],
  );
  const allOtherPostCount = useMemo(
    () => mergedSourceBuckets.reduce((sum, b) => sum + (b.active ? 0 : b.postFavs.length), 0),
    [mergedSourceBuckets],
  );
  const allVideoFavoritesTotal = useMemo(
    () => (isMultiSource ? mergedSourceBuckets.reduce((sum, b) => sum + b.favs.length, 0) : favs.length),
    [isMultiSource, mergedSourceBuckets, favs.length],
  );
  const allPostFavoritesTotal = useMemo(
    () => (isMultiSource ? mergedSourceBuckets.reduce((sum, b) => sum + b.postFavs.length, 0) : postFavs.length),
    [isMultiSource, mergedSourceBuckets, postFavs.length],
  );
  const favSourceOptions = useMemo(() => {
    if (!isMultiSource) return [];
    const options = [{
      value: "all",
      label: tr("account.allSourcesWithCount", showingPosts ? allPostFavoritesTotal : allVideoFavoritesTotal),
    }];
    for (const bucket of mergedSourceBuckets) {
      const count = showingPosts ? bucket.postFavs.length : bucket.favs.length;
      if (bucket.active || count > 0 || bucket.sourceId === favSourceFilter) {
        options.push({
          value: bucket.sourceId,
          label: `${bucket.displayName} (${count})`,
        });
      }
    }
    return options;
  }, [isMultiSource, mergedSourceBuckets, showingPosts, allPostFavoritesTotal, allVideoFavoritesTotal, favSourceFilter]);

  const applyPullVisual = useCallback((height: number, animate: boolean) => {
    window.clearTimeout(pullSettleTimerRef.current);
    pullSettleTimerRef.current = 0;
    const clamped = Math.max(0, Math.round(height));
    const prev = pullDistanceRef.current;
    pullDistanceRef.current = clamped;
    const indicator = pullIndicatorRef.current;
    const content = pullContentRef.current;
    const reducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const shouldAnimate = animate && !reducedMotion && (prev > 0 || clamped > 0);
    if (indicator) {
      indicator.style.transition = shouldAnimate
        ? `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease`
        : "none";
      if (clamped > 0) {
        const indicatorY = Math.round(clamped / 2 + PULL_REFRESHING_HEIGHT / 2);
        indicator.style.transform = `translate3d(0, ${indicatorY}px, 0)`;
        indicator.style.opacity = String(Math.min(1, clamped / 28));
      } else if (shouldAnimate) {
        indicator.style.transform = "translate3d(0, 0, 0)";
        indicator.style.opacity = "0";
      } else {
        indicator.style.transform = "";
        indicator.style.opacity = "";
        indicator.style.transition = "";
      }
    }
    if (content) {
      content.style.transition = shouldAnimate
        ? `transform ${PULL_SETTLE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
        : "none";
      if (clamped > 0) {
        content.style.transform = `translate3d(0, ${clamped}px, 0)`;
      } else if (shouldAnimate) {
        content.style.transform = "translate3d(0, 0, 0)";
        pullSettleTimerRef.current = window.setTimeout(() => {
          pullSettleTimerRef.current = 0;
          if (pullDistanceRef.current !== 0) return;
          const target = pullContentRef.current;
          if (target) {
            target.style.transform = "";
            target.style.transition = "";
          }
          if (pullIndicatorRef.current) {
            pullIndicatorRef.current.style.transform = "";
            pullIndicatorRef.current.style.opacity = "";
            pullIndicatorRef.current.style.transition = "";
          }
        }, PULL_SETTLE_MS + 20);
      } else {
        content.style.transform = "";
        content.style.transition = "";
      }
    }
  }, []);

  useEffect(() => () => window.clearTimeout(pullSettleTimerRef.current), []);

  useEffect(() => {
    if (!isMobile) return;
    if (pullRefreshing && active && !selectionMode) {
      applyPullVisual(PULL_REFRESHING_HEIGHT, true);
    } else if (!pullRefreshing && pullDistanceRef.current > 0) {
      applyPullVisual(0, true);
    }
  }, [pullRefreshing, active, selectionMode, applyPullVisual]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!isMobile || !scroller || !active || selectionMode) {
      applyPullVisual(0, false);
      setPullStage("idle");
      return;
    }
    let tracking = false;
    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let currentPull = 0;
    let armedHaptic = false;
    let suppressClick = false;
    let suppressTimer = 0;
    let stage: "idle" | "pulling" | "ready" = "idle";
    let pointerWindowBound = false;
    let touchMoveBound = false;
    let pullRafId = 0;
    let pendingPull = 0;

    const cancelPullFrame = () => {
      if (pullRafId) {
        window.cancelAnimationFrame(pullRafId);
        pullRafId = 0;
      }
    };

    const schedulePullVisual = (height: number) => {
      pendingPull = height;
      if (pullRafId) return;
      pullRafId = window.requestAnimationFrame(() => {
        pullRafId = 0;
        applyPullVisual(pendingPull, false);
      });
    };

    const inRefreshRegion = (target: EventTarget | null) =>
      target instanceof Element
      && scroller.contains(target)
      && !target.closest("input, textarea, select, [role=menu], [role=dialog]");

    const setStage = (next: "idle" | "pulling" | "ready") => {
      if (stage === next) return;
      stage = next;
      setPullStage(next);
    };

    const unbindWindowPointer = () => {
      if (!pointerWindowBound) return;
      pointerWindowBound = false;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };

    const unbindTouchMove = () => {
      if (!touchMoveBound) return;
      touchMoveBound = false;
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("touchcancel", onTouchCancel);
    };

    const resetGesture = (animate = false) => {
      tracking = false;
      activePointerId = null;
      currentPull = 0;
      armedHaptic = false;
      cancelPullFrame();
      unbindWindowPointer();
      unbindTouchMove();
      applyPullVisual(0, animate);
      setStage("idle");
    };

    const updatePull = (dx: number, dy: number, threshold: number, event: Event) => {
      if (currentPull === 0) {
        if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
          tracking = false;
          activePointerId = null;
          unbindWindowPointer();
          unbindTouchMove();
          return;
        }
      } else if (dy <= 0) {
        currentPull = 0;
        armedHaptic = false;
        cancelPullFrame();
        applyPullVisual(0, false);
        setStage("idle");
        return;
      }
      if (scroller.scrollTop > 1) {
        resetGesture(false);
        return;
      }
      if (dy > threshold && (currentPull > 0 || Math.abs(dy) >= Math.abs(dx) * 1.15)) {
        if (event.cancelable) event.preventDefault();
        currentPull = Math.min(
          PULL_MAX_HEIGHT,
          PULL_MAX_HEIGHT * (1 - Math.exp(-(dy - threshold) / PULL_DAMPING_DISTANCE)),
        );
        schedulePullVisual(currentPull);
        setStage(currentPull >= PULL_TRIGGER_HEIGHT ? "ready" : "pulling");
        if (currentPull >= PULL_TRIGGER_HEIGHT && !armedHaptic) {
          armedHaptic = true;
          triggerHaptic("tap");
        } else if (currentPull < PULL_TRIGGER_HEIGHT) {
          armedHaptic = false;
        }
      }
    };

    const finishGesture = (cancelled: boolean) => {
      if (!tracking) return;
      const engaged = currentPull > 0;
      const shouldRefresh = !cancelled && currentPull >= PULL_TRIGGER_HEIGHT && !pullRefreshingRef.current;
      tracking = false;
      activePointerId = null;
      currentPull = 0;
      armedHaptic = false;
      cancelPullFrame();
      unbindWindowPointer();
      unbindTouchMove();
      setStage("idle");
      if (engaged) {
        suppressClick = true;
        window.clearTimeout(suppressTimer);
        suppressTimer = window.setTimeout(() => { suppressClick = false; }, 160);
      }
      if (shouldRefresh) {
        applyPullVisual(PULL_REFRESHING_HEIGHT, true);
        void refreshFavoritesRef.current();
      } else {
        applyPullVisual(0, engaged);
      }
    };

    const clearClickSuppression = () => {
      window.clearTimeout(suppressTimer);
      suppressTimer = 0;
      suppressClick = false;
    };

    const onTouchStart = (event: TouchEvent) => {
      clearClickSuppression();
      if (pullRefreshingRef.current || event.touches.length !== 1 || scroller.scrollTop > 1 || !inRefreshRegion(event.target)) {
        if (currentPull > 0) resetGesture(true);
        else {
          tracking = false;
          unbindTouchMove();
        }
        return;
      }
      const touch = event.touches[0];
      tracking = true;
      activePointerId = null;
      startX = touch.clientX;
      startY = touch.clientY;
      currentPull = 0;
      armedHaptic = false;
      if (!touchMoveBound) {
        touchMoveBound = true;
        scroller.addEventListener("touchmove", onTouchMove, { passive: false });
        scroller.addEventListener("touchend", onTouchEnd, { passive: true });
        scroller.addEventListener("touchcancel", onTouchCancel, { passive: true });
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking || activePointerId !== null) return;
      if (event.touches.length !== 1) {
        finishGesture(true);
        return;
      }
      const touch = event.touches[0];
      updatePull(touch.clientX - startX, touch.clientY - startY, 8, event);
    };

    const onTouchEnd = () => {
      if (activePointerId !== null) return;
      finishGesture(false);
    };

    const onTouchCancel = () => {
      if (activePointerId !== null) return;
      finishGesture(true);
    };

    const onPointerDown = (event: PointerEvent) => {
      clearClickSuppression();
      if (event.pointerType === "touch" || !event.isPrimary || event.button !== 0) return;
      if (pullRefreshingRef.current || scroller.scrollTop > 1 || !inRefreshRegion(event.target)) return;
      tracking = true;
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      currentPull = 0;
      armedHaptic = false;
      if (!pointerWindowBound) {
        pointerWindowBound = true;
        window.addEventListener("pointermove", onPointerMove, { passive: false });
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!tracking || activePointerId !== event.pointerId) return;
      updatePull(event.clientX - startX, event.clientY - startY, 12, event);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (activePointerId !== event.pointerId) return;
      finishGesture(false);
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (activePointerId !== event.pointerId) return;
      finishGesture(true);
    };

    const onClickCapture = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    };

    const onInterrupt = () => {
      if (tracking || currentPull > 0 || stage !== "idle") resetGesture(false);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") onInterrupt();
    };

    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("click", onClickCapture, true);
    window.addEventListener("blur", onInterrupt);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelPullFrame();
      window.clearTimeout(suppressTimer);
      unbindWindowPointer();
      unbindTouchMove();
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("pointerdown", onPointerDown);
      scroller.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("blur", onInterrupt);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, selectionMode, applyPullVisual]);
  const limitKey = tab === "history" ? "history" : showingPosts ? "favPost" : "favVideo";
  const favoriteWatchStateOf = (id: number, detail: Detail) =>
    favoriteWatchState(detail, historyById.get(id));
  const detailOfEntry = useCallback((entry: BoundFavoriteEntry): Detail | undefined => {
    return entry.active ? viewVideoCache[entry.id] : mergedBucketsById.get(entry.sourceId)?.videoCache[entry.id];
  }, [mergedBucketsById, viewVideoCache]);
  const postOfEntry = useCallback((entry: BoundFavoriteEntry): Post | undefined => {
    return entry.active ? viewPostCache[entry.id] : mergedBucketsById.get(entry.sourceId)?.postCache[entry.id];
  }, [mergedBucketsById, viewPostCache]);
  const watchStateOfEntry = useCallback((entry: BoundFavoriteEntry, detail: Detail) => {
    const bucket = mergedBucketsById.get(entry.sourceId);
    return favoriteWatchState(detail, bucket?.historyById.get(entry.id));
  }, [mergedBucketsById]);
  const filteredFavIds = useMemo(
    () => (refreshFavorites && !isMultiSource
      ? filterFavoriteVideoIds(favs, viewVideoCache, favFilter, favSeriesFilter, favoriteWatchStateOf)
      : favs),
    [refreshFavorites, isMultiSource, favs, viewVideoCache, favFilter, favSeriesFilter, historyById, favEpCounts],
  );
  const filteredFavVideoEntries = useMemo(() => {
    if (!isMultiSource) return [];
    if (favFilter === "all" && favSeriesFilter === "all") return scopedVideoEntries;
    return scopedVideoEntries.filter((entry) => {
      const detail = detailOfEntry(entry);
      if (!detail) return false;
      const watch = watchStateOfEntry(entry, detail);
      const series: "ongoing" | "finished" = detail.is_finished ? "finished" : "ongoing";
      return (favFilter === "all" || watch === favFilter) && (favSeriesFilter === "all" || series === favSeriesFilter);
    });
  }, [isMultiSource, scopedVideoEntries, favFilter, favSeriesFilter, detailOfEntry, watchStateOfEntry]);
  const favoriteFilterData = useMemo(() => {
    const watchCounts = { all: 0, watching: 0, watched: 0 };
    const seriesCounts = { all: 0, ongoing: 0, finished: 0 };
    if (isMultiSource) {
      for (const entry of scopedVideoEntries) {
        const detail = detailOfEntry(entry);
        if (!detail) continue;
        const watch = watchStateOfEntry(entry, detail);
        const series: "ongoing" | "finished" = detail.is_finished ? "finished" : "ongoing";
        if (favSeriesFilter === "all" || series === favSeriesFilter) {
          watchCounts.all++;
          if (watch) watchCounts[watch]++;
        }
        if (favFilter === "all" || watch === favFilter) {
          seriesCounts.all++;
          seriesCounts[series]++;
        }
      }
      return { watchCounts, seriesCounts };
    }
    for (const id of favs) {
      const detail = viewVideoCache[id];
      if (!detail) continue;
      const watch = favoriteWatchStateOf(id, detail);
      const series: "ongoing" | "finished" = detail.is_finished ? "finished" : "ongoing";
      if (favSeriesFilter === "all" || series === favSeriesFilter) {
        watchCounts.all++;
        if (watch) watchCounts[watch]++;
      }
      if (favFilter === "all" || watch === favFilter) {
        seriesCounts.all++;
        seriesCounts[series]++;
      }
    }
    return { watchCounts, seriesCounts };
  }, [isMultiSource, scopedVideoEntries, detailOfEntry, watchStateOfEntry, favs, viewVideoCache, historyById, favEpCounts, favFilter, favSeriesFilter]);
  const activeFavoriteFilterLabel = favFilter === "watching" ? tr("account.unwatched")
    : favFilter === "watched" ? tr("account.caughtUp") : "";
  const activeFavoriteFilterCount = favFilter === "watching" ? favoriteFilterData.watchCounts.watching
    : favFilter === "watched" ? favoriteFilterData.watchCounts.watched : 0;
  const activeSeriesFilterLabel = favSeriesFilter === "ongoing" ? tr("account.ongoing")
    : favSeriesFilter === "finished" ? tr("account.completed") : "";
  const activeSeriesFilterCount = favSeriesFilter === "ongoing" ? favoriteFilterData.seriesCounts.ongoing
    : favSeriesFilter === "finished" ? favoriteFilterData.seriesCounts.finished : 0;
  const activeFilterCount = (favFilter !== "all" ? 1 : 0) + (favSeriesFilter !== "all" ? 1 : 0);
  const activeFilterSummary = [
    favFilter !== "all" ? `${activeFavoriteFilterLabel} ${activeFavoriteFilterCount}` : "",
    favSeriesFilter !== "all" ? `${activeSeriesFilterLabel} ${activeSeriesFilterCount}` : "",
  ].filter(Boolean).join(" · ");
  const baseIds = useMemo(
    () => (tab === "history" ? history.map((h) => h.id) : showingPosts ? postFavs : filteredFavIds),
    [tab, history, showingPosts, postFavs, filteredFavIds],
  );
  const baseFavEntries = useMemo<BoundFavoriteEntry[]>(() => {
    if (tab !== "fav") return [];
    if (isMultiSource) return showingPosts ? scopedPostEntries : filteredFavVideoEntries;
    const sid = activeSource?.id || "__active__";
    const displayName = activeSource ? sourceDisplayName(activeSource, sourceOrganization) : "";
    const list = showingPosts ? postFavs : filteredFavIds;
    return list.map((id, sourceRank) => ({
      key: makeFavoriteKey(sid, id),
      sourceId: sid,
      sourceName: displayName,
      active: true,
      kind: showingPosts ? "post" : "video",
      id,
      addedAt: 0,
      bucketOrder: 0,
      sourceRank,
    }));
  }, [tab, isMultiSource, showingPosts, scopedPostEntries, filteredFavVideoEntries, activeSource, sourceOrganization, postFavs, filteredFavIds]);
  const baseVisibleIds = useMemo(() => baseIds.slice(0, limits[limitKey]), [baseIds, limits, limitKey]);
  const deferredLocalQuery = useDeferredValue(localQuery);
  const normalizedLocalQuery = deferredLocalQuery.trim().toLowerCase();
  const localQueryTokens = useMemo(
    () => (normalizedLocalQuery ? normalizedLocalQuery.split(/\s+/).filter(Boolean) : []),
    [normalizedLocalQuery],
  );
  const hasLocalQuery = localQueryTokens.length > 0;
  const ids = useMemo(() => {
    if (!hasLocalQuery) return baseIds;
    return baseIds.filter((id) => {
      if (showingPosts) {
        const post = viewPostCache[id];
        if (!post) return false;
        const haystack = [post.title, post.author?.name, ...(post.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
        return localQueryTokens.every((token) => haystack.includes(token));
      }
      const detail = viewVideoCache[id];
      if (!detail) return false;
      const haystack = [detail.title, detail.author?.name, ...(detail.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
      return localQueryTokens.every((token) => haystack.includes(token));
    });
  }, [hasLocalQuery, baseIds, showingPosts, viewPostCache, viewVideoCache, localQueryTokens]);
  const favEntries = useMemo(() => {
    if (tab !== "fav" || !hasLocalQuery) return baseFavEntries;
    return baseFavEntries.filter((entry) => {
      if (entry.kind === "post") {
        const post = postOfEntry(entry);
        const haystack = [post?.title, post?.author?.name, entry.sourceName, ...(post?.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
        return localQueryTokens.every((token) => haystack.includes(token));
      }
      const detail = detailOfEntry(entry);
      const haystack = [detail?.title, detail?.author?.name, entry.sourceName, ...(detail?.tags ?? [])].filter(Boolean).join("\n").toLowerCase();
      return localQueryTokens.every((token) => haystack.includes(token));
    });
  }, [tab, hasLocalQuery, baseFavEntries, postOfEntry, detailOfEntry, localQueryTokens]);
  const unhydratedCount = useMemo(
    () => (tab === "fav"
      ? baseFavEntries.reduce((count, entry) => count + ((entry.kind === "post" ? postOfEntry(entry) : detailOfEntry(entry)) ? 0 : 1), 0)
      : baseIds.reduce((count, id) => count + (viewVideoCache[id] ? 0 : 1), 0)),
    [tab, baseFavEntries, postOfEntry, detailOfEntry, baseIds, viewVideoCache],
  );
  const visibleIds = useMemo(() => (hasLocalQuery ? ids : ids.slice(0, limits[limitKey])), [hasLocalQuery, ids, limits, limitKey]);
  const visibleFavEntries = useMemo(
    () => (hasLocalQuery ? favEntries : favEntries.slice(0, limits[limitKey])),
    [hasLocalQuery, favEntries, limits, limitKey],
  );
  const visibleSet = useMemo(() => new Set(visibleIds), [visibleIds]);
  const failedSet = useMemo(() => new Set(failedIds), [failedIds]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedFavKeySet = useMemo(() => new Set(selectedFavKeys), [selectedFavKeys]);
  const hasMore = !hasLocalQuery && (tab === "fav" ? visibleFavEntries.length < favEntries.length : visibleIds.length < ids.length);
  const videoCards = useMemo(
    () => (tab === "history" ? visibleIds.map(id => viewVideoCache[id]).filter((card): card is Detail => !!card) : []),
    [tab, visibleIds, viewVideoCache],
  );
  const displayFavEntries = useMemo(() => {
    if (tab !== "fav") return [];
    if (isMultiSource) return visibleFavEntries;
    // Keep single-source rendering identical: only show hydrated cards while initial load settles.
    return visibleFavEntries.filter((entry) => (entry.kind === "post" ? Boolean(postOfEntry(entry)) : Boolean(detailOfEntry(entry))));
  }, [tab, isMultiSource, visibleFavEntries, postOfEntry, detailOfEntry]);
  const cardsCount = tab === "fav" ? displayFavEntries.length : videoCards.length;
  const failed = useMemo(
    () => (tab === "fav" && isMultiSource && favSourceFilter === "all" && allOtherVideoCount + allOtherPostCount > 0
      ? []
      : failedIds.filter(id => visibleSet.has(id))),
    [tab, isMultiSource, favSourceFilter, allOtherVideoCount, allOtherPostCount, failedIds, visibleSet],
  );
  // Hydrate visible cards + continueWatching first; pace remaining full-library
  // favorites in background batches unless a filter/menu requires immediate counts.
  const filterNeedsAllDetails = refreshFavorites && (!isMultiSource || favSourceFilter === "all" || favSourceFilter === activeSource?.id);
  const filterUrgent = favFilter !== "all" || favSeriesFilter !== "all" || filterMenuOpen;
  urgentHydrateRef.current = filterUrgent;
  const hydrateIds = filterNeedsAllDetails ? favs : baseVisibleIds;
  const hydrateKey = hydrateIds.join(",");
  const filteringHydrating = filterNeedsAllDetails
    && (loading || (tailHydrating && filterUrgent))
    && favs.some(id => !viewVideoCache[id] && !failedSet.has(id));
  const filterFailedIds = useMemo(
    () => (filterNeedsAllDetails ? failedIds.filter(id => favSet.has(id)) : []),
    [filterNeedsAllDetails, failedIds, favSet],
  );
  const activeFavTotalInScope = isMultiSource ? (showingPosts ? scopedPostEntries.length : scopedVideoEntries.length) : favs.length;
  const filterEmpty = tab === "fav" && !showingPosts && (favFilter !== "all" || favSeriesFilter !== "all")
    && activeFavTotalInScope > 0 && !loading && !tailHydrating && !filterFailedIds.length
    && (isMultiSource ? filteredFavVideoEntries.length === 0 : filteredFavIds.length === 0);
  const otherFavoritesPresentForCurrentView = isMultiSource && favSourceFilter === "all"
    && (showingPosts ? allOtherPostCount > 0 : allOtherVideoCount > 0);
  const activeSourceUnknownRaw = tab === "fav" && !!user && accountFeatures.favorites && !accountSync.favoritesKnown;
  const activeSourceFocused = !isMultiSource || favSourceFilter === "all" || favSourceFilter === activeSource?.id;
  const favoriteStateUnknown = activeSourceUnknownRaw && activeSourceFocused
    && favs.length === 0 && postFavs.length === 0
    && (favSourceFilter === activeSource?.id || !otherFavoritesPresentForCurrentView);
  const favoritesUnknownBanner = activeSourceUnknownRaw && activeSourceFocused && !favoriteStateUnknown && otherFavoritesPresentForCurrentView;
  const favoritesStillUnknown = activeSourceUnknownRaw && activeSourceFocused;
  const favoriteSyncFailed = favoriteStateUnknown && !accountSync.busy;
  const syncingFavorites = favoriteStateUnknown && !favoriteSyncFailed;
  const localFilterEmpty = hasLocalQuery && (tab === "fav" ? baseFavEntries.length > 0 && favEntries.length === 0 : baseIds.length > 0 && ids.length === 0);
  const hasActiveFavItems = isMultiSource
    ? (showingPosts ? allPostFavoritesTotal > 0 : allVideoFavoritesTotal > 0)
    : (showingPosts ? postFavs.length > 0 : favs.length > 0);
  /* 最近未看完的观看记录（最多 8 条）：先读本地快照/内存缓存秒显，再在后台补齐未命中的封面与标题。 */
  const continueWatchingItems = useMemo(() => {
    if (!history.length) return [];
    let sorted = true;
    for (let i = 1; i < history.length; i++) {
      if (history[i].at > history[i - 1].at) {
        sorted = false;
        break;
      }
    }
    const ordered = sorted ? history : [...history].sort((a, b) => b.at - a.at);
    const items: {
      row: WatchProgress;
      detail: Detail | undefined;
      ep: number;
      t: number;
      progressText: string;
      pct: number | null;
    }[] = [];
    for (const row of ordered) {
      const unfinished = row.dur > 0
        ? row.t < row.dur - 10 && (row.t > 5 || row.ep > 1)
        : row.t > 5 || row.ep > 1;
      if (!unfinished) continue;
      const detail = viewVideoCache[row.id];
      if (detail && blockReason(detail.tags)) continue;
      const target = resolveResumeTarget(detail, row);
      const ep = target.startEp ?? row.ep;
      const t = target.startTime ?? (row.t >= 1 ? row.t : 0);
      const totalEps = detail ? detailEpisodeCount(detail) : 0;
      const showEp = ep > 1 || totalEps > 1;
      const progressText = showEp
        ? (t >= 1 ? tr("common.epWithValue", ep, fmtTime(t)) : tr("common.ep", ep))
        : fmtTime(t);
      const pct = row.dur > 0 && t > 0
        ? Math.max(4, Math.min(100, Math.round((t / row.dur) * 100)))
        : totalEps > 1 && ep > 1
          ? Math.max(4, Math.min(96, Math.round(((ep - 1) / totalEps) * 100)))
          : null;
      items.push({ row, detail, ep, t, progressText, pct });
      if (items.length >= MAX_CONTINUE_WATCHING) break;
    }
    return items;
  }, [history, viewVideoCache, blockReason]);
  const continueWatching = continueWatchingItems[0] ?? null;
  const continueWatchingId = continueWatching?.row.id ?? null;
  const continueWatchingHydrateKey = useMemo(
    () => continueWatchingItems.slice(0, 6).map((item) => item.row.id).join(","),
    [continueWatchingItems],
  );
  continueWatchingIdRef.current = continueWatchingId;

  const handleContinueCoverDimensions = useCallback((coverKey: string, width: number, height: number) => {
    if (!coverKey) return;
    const aspect = classifyCoverAspect(width, height);
    if (!aspect) return;
    setContinueCoverAspects((prev) => (prev[coverKey] === aspect ? prev : { ...prev, [coverKey]: aspect }));
  }, []);

  const handleContinueCoverError = (id: number, failedCover: string, coverKey: string) => {
    setContinueCoverFailedKeys((previous) => (previous[coverKey] ? previous : { ...previous, [coverKey]: true }));
    const loadedAt = videoLoadedAtRef.current.get(id) ?? 0;
    if (loadedAt > 0 && Date.now() - loadedAt < 30_000) return;
    const retryKey = `${id}:${failedCover}`;
    if (continueCoverRefreshTriedRef.current.has(retryKey)) return;
    continueCoverRefreshTriedRef.current.add(retryKey);
    const generation = accountGeneration();
    const netRev = networkRevision.current;
    void fetchVideoDetail(id)
      .then((detail) => {
        if (!mounted.current || accountGeneration() !== generation || networkRevision.current !== netRev || !detail) return;
        videoLoadedAtRef.current.set(id, Date.now());
        setVideoCache((previous) => ({ ...previous, [id]: detail }));
        queueSnapshotPatch({ videos: { [id]: detail } });
      })
      .catch(() => { /* 保持简洁播放占位 */ });
  };

  useEffect(() => {
    if (!active) {
      continueHydrateFailedRef.current.clear();
      return;
    }
    if (!sourceReady || !continueWatchingHydrateKey) return;
    const candidateIds = continueWatchingHydrateKey.split(",").map(Number).filter((id) => Number.isFinite(id) && id > 0);
    const coveredSet = !showingPosts ? new Set(hydrateIds) : null;
    const missingIds = candidateIds.filter(
      (id) => !coveredSet?.has(id) && !videoCacheRef.current[id] && !continueHydrateFailedRef.current.has(id),
    );
    if (!missingIds.length) return;
    let alive = true;
    const generation = accountGeneration();
    const netRev = networkRevision.current;
    void Promise.allSettled(
      missingIds.map((id) =>
        fetchVideoDetail(id).then((detail) => ({ id, detail })).catch(() => {
          if (alive) continueHydrateFailedRef.current.add(id);
          return null;
        }),
      ),
    ).then((results) => {
      if (!alive || !mounted.current || accountGeneration() !== generation || networkRevision.current !== netRev) return;
      const patch: Record<number, Detail> = {};
      let count = 0;
      const now = Date.now();
      for (const settled of results) {
        if (settled.status !== "fulfilled" || !settled.value?.detail) continue;
        const { id, detail } = settled.value;
        videoLoadedAtRef.current.set(id, now);
        patch[id] = detail;
        count += 1;
      }
      if (count > 0) {
        setVideoCache((previous) => ({ ...previous, ...patch }));
        queueSnapshotPatch({ videos: patch });
      }
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sourceReady, continueWatchingHydrateKey, showingPosts, hydrateKey, reload]);

  useEffect(() => {
    wakeTailRef.current?.();
  }, [limits, limitKey, filterUrgent]);

  useEffect(() => {
    if (!favs.length || loading || tailHydrating || pullRefreshing) return;
    const toSeed: Record<number, number> = {};
    let seedCount = 0;
    for (const id of favs) {
      if (favEpCounts[id] !== undefined) continue;
      const detail = videoCache[id];
      if (!detail) continue;
      const latest = detailEpisodeCount(detail);
      if (latest <= 0) continue;
      const unwatched = unwatchedNewEpisodes(detail, historyById.get(id), undefined);
      toSeed[id] = Math.max(1, latest - unwatched);
      seedCount += 1;
    }
    if (seedCount > 0) seedFavoriteEpisodes(toSeed);
  }, [favs, videoCache, historyById, favEpCounts, seedFavoriteEpisodes, loading, tailHydrating, pullRefreshing]);

  useEffect(() => {
    // Keep validated favorite ids across tab switches; returning to Profile must
    // not revalidate every favorite. Pull-to-refresh clears this set explicitly.
    if (!active || !sourceReady) return;
    let alive = true;
    let cancelIdleWait: (() => void) | null = null;
    const waitIdleStep = () => new Promise<void>((resolve) => {
      if (!alive) { resolve(); return; }
      let done = false;
      let timerId: number | undefined;
      let idleId: number | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (timerId !== undefined) window.clearTimeout(timerId);
        if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleId);
        }
        if (wakeTailRef.current === finish) wakeTailRef.current = null;
        if (cancelIdleWait === finish) cancelIdleWait = null;
        resolve();
      };
      wakeTailRef.current = finish;
      cancelIdleWait = finish;
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(finish, { timeout: TAIL_HYDRATE_IDLE_DELAY_MS });
      } else {
        timerId = window.setTimeout(finish, TAIL_HYDRATE_IDLE_DELAY_MS);
      }
    });
    const targetIds = filterNeedsAllDetails ? favs : baseVisibleIds;
    const missing = showingPosts
      ? targetIds.filter(id => !postCacheRef.current[id])
      : targetIds.filter(id => !videoCacheRef.current[id] || (refreshFavorites && !refreshedFavorites.current.has(id)));
    const generation = accountGeneration();
    const netRev = networkRevision.current;
    const canCommit = () => mounted.current && accountGeneration() === generation && networkRevision.current === netRev;
    const initialLimit = limitsRef.current[limitKey];
    const visibleSlice = new Set(targetIds.slice(0, initialLimit));
    const continueId = continueWatchingIdRef.current;
    setFailedIds([]);
    if (!missing.length) {
      setLoading(false);
      setTailHydrating(false);
      return;
    }
    setLoading(true);
    setTailHydrating(false);
    if (showingPosts) {
      void (async () => {
        const failedList: number[] = [];
        let bufferedPosts: Record<number, Post> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiPosts = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedPosts;
          bufferedPosts = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setPostCache(previous => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        for (let offset = 0; offset < missing.length; offset += 6) {
          const batch = missing.slice(offset, offset + 6);
          const results = await Promise.allSettled(batch.map(id => api.post(id)));
          if (!alive) {
            if (canCommit()) flushUiPosts(false);
            return;
          }
          const loaded: Record<number, Post> = {};
          let hasUncachedVisible = false;
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              if (!viewPostCacheRef.current[id] && visibleSlice.has(id)) hasUncachedVisible = true;
              loaded[id] = result.value;
              bufferedPosts[id] = result.value;
              bufferedCount += 1;
            } else if (!viewPostCacheRef.current[id]) failedList.push(id);
          });
          if (Object.keys(loaded).length > 0) {
            queueSnapshotPatch({ posts: loaded });
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (hasUncachedVisible) flushUiPosts(true);
            else if (bufferedCount >= HYDRATE_UI_BATCH_SIZE || now - lastUiFlushAt >= HYDRATE_UI_FLUSH_MS) flushUiPosts(false);
          }
        }
        flushUiPosts(true);
        flushCoalescedSnapshot(true);
        setFailedIds(failedList);
        setLoading(false);
      })();
    } else {
      void (async () => {
        const failedList: number[] = [];
        let bufferedVideos: Record<number, Detail> = {};
        let bufferedCount = 0;
        let lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const flushUiVideos = (urgent: boolean) => {
          if (bufferedCount === 0) return;
          const patch = bufferedVideos;
          bufferedVideos = {};
          bufferedCount = 0;
          lastUiFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const apply = () => setVideoCache(previous => ({ ...previous, ...patch }));
          if (urgent) apply();
          else startTransition(apply);
        };
        // Prioritize currently visible cards (+ continueWatching) immediately; pace any offscreen
        // full-library tail gently when no filter is active to avoid main-thread storms.
        const priorityMissing: number[] = [];
        const tailMissing: number[] = [];
        const targetIndexById = new Map<number, number>();
        for (let i = 0; i < targetIds.length; i += 1) {
          targetIndexById.set(targetIds[i], i);
        }
        for (const id of missing) {
          if (visibleSlice.has(id) || (continueId !== null && id === continueId)) {
            priorityMissing.push(id);
          } else {
            tailMissing.push(id);
          }
        }
        const runVideoBatch = async (batch: number[], isBackgroundTail: boolean) => {
          const results = await Promise.allSettled(batch.map(id => fetchVideoDetail(id)));
          if (!alive) {
            if (canCommit()) flushUiVideos(false);
            return false;
          }
          const loaded: Record<number, Detail> = {};
          let hasUncachedVisible = false;
          const currentLimit = limitsRef.current[limitKey];
          results.forEach((result, index) => {
            const id = batch[index];
            if (result.status === "fulfilled" && result.value) {
              const idx = targetIndexById.get(id);
              const inCurrentWindow = idx !== undefined && idx < currentLimit;
              if (!viewVideoCacheRef.current[id] && (visibleSlice.has(id) || inCurrentWindow)) {
                hasUncachedVisible = true;
              }
              loaded[id] = result.value;
              bufferedVideos[id] = result.value;
              bufferedCount += 1;
              videoLoadedAtRef.current.set(id, Date.now());
              if (refreshFavorites) refreshedFavorites.current.add(id);
            } else if (!viewVideoCacheRef.current[id]) failedList.push(id);
          });
          if (Object.keys(loaded).length > 0) {
            const urgentNow = !isBackgroundTail || urgentHydrateRef.current;
            queueSnapshotPatch({ videos: loaded }, !urgentNow);
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            const batchCap = urgentNow ? HYDRATE_UI_BATCH_SIZE : TAIL_HYDRATE_UI_BATCH_SIZE;
            const flushInterval = urgentNow ? HYDRATE_UI_FLUSH_MS : TAIL_HYDRATE_UI_FLUSH_MS;
            if (hasUncachedVisible) flushUiVideos(true);
            else if (bufferedCount >= batchCap || now - lastUiFlushAt >= flushInterval) flushUiVideos(false);
          }
          return true;
        };
        for (let offset = 0; offset < priorityMissing.length; offset += 6) {
          const ok = await runVideoBatch(priorityMissing.slice(offset, offset + 6), false);
          if (!ok) return;
        }
        if (tailMissing.length === 0) {
          flushUiVideos(true);
          flushCoalescedSnapshot(true);
          setFailedIds(failedList);
          setLoading(false);
          setTailHydrating(false);
          return;
        }
        flushUiVideos(true);
        if (!urgentHydrateRef.current) {
          flushCoalescedSnapshot(false, true);
          setLoading(false);
          setTailHydrating(true);
        }
        for (let offset = 0; offset < tailMissing.length; offset += 6) {
          const batch = tailMissing.slice(offset, offset + 6);
          const currentLimit = limitsRef.current[limitKey];
          const batchVisibleNow = batch.some(id => {
            const idx = targetIndexById.get(id);
            return idx !== undefined && idx < currentLimit;
          });
          if (!urgentHydrateRef.current && !batchVisibleNow) {
            await waitIdleStep();
            if (!alive) {
              if (canCommit()) flushUiVideos(false);
              return;
            }
          }
          const ok = await runVideoBatch(batch, true);
          if (!ok) return;
        }
        flushUiVideos(true);
        flushCoalescedSnapshot(true);
        setFailedIds(failedList);
        setLoading(false);
        setTailHydrating(false);
      })();
    }
    return () => {
      alive = false;
      cancelIdleWait?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sourceReady, hydrateKey, tab, showingPosts, refreshFavorites, filterNeedsAllDetails, reload]);

  // Non-active installed sources: lazily hydrate ONLY visible favorite cards missing from snapshot/memory cache.
  const otherVisibleMissingKey = useMemo(() => {
    if (!active || !sourceReady || !isMultiSource || tab !== "fav") return "";
    return visibleFavEntries
      .filter((entry) => !entry.active && !(entry.kind === "post" ? postOfEntry(entry) : detailOfEntry(entry)))
      .map((entry) => `${entry.kind}:${entry.key}`)
      .join(",");
  }, [active, sourceReady, isMultiSource, tab, visibleFavEntries, postOfEntry, detailOfEntry]);

  useEffect(() => {
    if (!active || !sourceReady || !isMultiSource || tab !== "fav" || !otherVisibleMissingKey) return;
    let alive = true;
    const targets = visibleFavEntries.filter((entry) => {
      if (entry.active) return false;
      const bucket = mergedBucketsById.get(entry.sourceId);
      if (!bucket) return false;
      const cached = entry.kind === "post" ? bucket.postCache[entry.id] : bucket.videoCache[entry.id];
      if (cached) return false;
      return !otherHydrateAttemptedRef.current.has(`${entry.kind}:${entry.key}`);
    });
    if (!targets.length) return;
    for (const entry of targets) {
      otherHydrateAttemptedRef.current.add(`${entry.kind}:${entry.key}`);
    }
    void (async () => {
      for (let offset = 0; offset < targets.length; offset += 3) {
        const batch = targets.slice(offset, offset + 3);
        const results = await Promise.allSettled(
          batch.map((entry) => (
            entry.kind === "post"
              ? api.sourcePostDetail(entry.sourceId, entry.id)
              : api.sourceVideoDetail(entry.sourceId, entry.id)
          )),
        );
        if (!alive || !mounted.current) return;
        const nextVideos: Record<string, Detail> = {};
        const nextPosts: Record<string, Post> = {};
        results.forEach((result, index) => {
          if (result.status !== "fulfilled" || !result.value) return;
          const entry = batch[index];
          const bucket = mergedBucketsById.get(entry.sourceId);
          if (!bucket) return;
          if (entry.kind === "post") {
            const post = result.value as Post;
            if (!post.title?.trim()) return;
            nextPosts[entry.key] = post;
            upsertFavoriteSnapshotEntry({ sourceId: entry.sourceId, userId: bucket.userId }, { post });
          } else {
            const detail = result.value as Detail;
            if (!detail.title?.trim()) return;
            nextVideos[entry.key] = detail;
            upsertFavoriteSnapshotEntry({ sourceId: entry.sourceId, userId: bucket.userId }, { video: detail });
          }
        });
        if (Object.keys(nextVideos).length > 0) {
          startTransition(() => setOtherVideoCache((prev) => ({ ...prev, ...nextVideos })));
        }
        if (Object.keys(nextPosts).length > 0) {
          startTransition(() => setOtherPostCache((prev) => ({ ...prev, ...nextPosts })));
        }
      }
    })();
    return () => { alive = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sourceReady, isMultiSource, tab, otherVisibleMissingKey, otherReloadTick]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const scroller = scrollRef.current;
    if (!active || !hasMore || loading || !cardsCount || !sentinel || !scroller) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries[0]?.isIntersecting) return;
      observer.disconnect();
      setLimits(previous => ({ ...previous, [limitKey]: previous[limitKey] + initialBatch }));
    }, { root: scroller, rootMargin: "300px 0px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [active, cardsCount, hasMore, initialBatch, limitKey, loading, visibleIds.length, visibleFavEntries.length]);

  const confirmLogout = async () => {
    if (logoutPending.current) return;
    logoutPending.current = true;
    setLogoutBusy(true);
    setLogoutError("");
    try {
      await logout();
      if (mounted.current) setLogoutOpen(false);
    } catch (error) {
      if (mounted.current) setLogoutError(error instanceof Error ? error.message : tr("account.signOutFailedPleaseRetry"));
    } finally {
      logoutPending.current = false;
      if (mounted.current) setLogoutBusy(false);
    }
  };

  const toggleSelection = useCallback((id: number) => {
    setSelectedIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  }, []);
  const beginSelection = useCallback((id: number) => {
    setSelectedIds(current => current.includes(id) ? current : [...current, id]);
  }, []);
  const toggleFavSelectionKey = useCallback((key: string) => {
    setSelectedFavKeys(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key]);
  }, []);
  const beginFavSelectionKey = useCallback((key: string) => {
    setSelectedFavKeys(current => current.includes(key) ? current : [...current, key]);
  }, []);
  const cardActionsRef = useRef({
    selectionMode,
    blockReason,
    viewPostCache,
    viewVideoCache,
    ids,
    favEntries,
    mergedBucketsById,
    activeSourceId: activeSource?.id,
    tab,
    favEpCounts,
    historyById,
    ackFavoriteEpisodes,
    push,
    activateSourceAndPush,
    toast,
  });
  cardActionsRef.current = {
    selectionMode,
    blockReason,
    viewPostCache,
    viewVideoCache,
    ids,
    favEntries,
    mergedBucketsById,
    activeSourceId: activeSource?.id,
    tab,
    favEpCounts,
    historyById,
    ackFavoriteEpisodes,
    push,
    activateSourceAndPush,
    toast,
  };
  const handleOpenPostCard = useCallback((id: number) => {
    const state = cardActionsRef.current;
    if (state.selectionMode) { toggleSelection(id); return; }
    const post = state.viewPostCache[id];
    const reason = post ? state.blockReason(post.tags) : null;
    if (reason) setBlockedPrompt({ id, kind: "post", reason, removableFav: true });
    else state.push({ kind: "post", id });
  }, [toggleSelection]);
  const handleOpenVideoCard = useCallback((id: number) => {
    const state = cardActionsRef.current;
    if (state.selectionMode) { toggleSelection(id); return; }
    const card = state.viewVideoCache[id];
    if (!card) return;
    const reason = state.blockReason(card.tags);
    if (reason) {
      setBlockedPrompt({ id, kind: "video", reason, removableFav: state.tab === "fav" });
      return;
    }
    const progress = state.historyById.get(id);
    const latestCount = detailEpisodeCount(card);
    const unwatchedNew = state.tab === "fav" ? unwatchedNewEpisodes(card, progress, state.favEpCounts[id]) : 0;
    if (state.tab === "fav" && unwatchedNew > 0 && latestCount > 0 && (progress?.ep ?? 0) < (state.favEpCounts[id] ?? latestCount)) {
      state.ackFavoriteEpisodes(id, latestCount);
    }
    const playableIds = state.ids.filter(itemId => {
      const cached = state.viewVideoCache[itemId];
      return !cached || !state.blockReason(cached.tags);
    });
    const targetIndex = Math.max(0, playableIds.indexOf(id));
    const resume = resolveResumeTarget(card, progress);
    state.push({
      kind: "feed",
      videoIds: playableIds,
      index: targetIndex,
      title: state.tab === "fav" ? tr("account.favorites") : tr("account.watchHistory"),
      startEp: resume.startEp,
      startTime: resume.startTime,
    });
  }, [toggleSelection]);
  const handleOpenFavoriteEntryKey = useCallback((key: string) => {
    const state = cardActionsRef.current;
    if (state.selectionMode) { toggleFavSelectionKey(key); return; }
    const parsed = parseFavoriteKey(key);
    if (!parsed) return;
    const bucket = state.mergedBucketsById.get(parsed.sourceId);
    const activeFallbackId = state.activeSourceId || "__active__";
    const isActiveBucket = bucket ? bucket.active : parsed.sourceId === activeFallbackId;
    if (!bucket && !isActiveBucket) return;
    const id = parsed.id;
    const isPost = state.tab === "fav" && state.favEntries.some((item) => item.key === key && item.kind === "post");
    if (isActiveBucket) {
      const targetSourceId = bucket?.sourceId ?? parsed.sourceId;
      const targetDisplayName = bucket?.displayName ?? "";
      const activeVideoCache = bucket?.videoCache ?? state.viewVideoCache;
      const activePostCache = bucket?.postCache ?? state.viewPostCache;
      const activeHistoryById = bucket?.historyById ?? state.historyById;
      const activeFavEpCounts = bucket?.favEpCounts ?? state.favEpCounts;
      if (isPost) {
        const post = activePostCache[id];
        const reason = post ? state.blockReason(post.tags) : null;
        if (reason) setBlockedPrompt({ id, kind: "post", reason, removableFav: true, sourceId: targetSourceId, sourceName: targetDisplayName });
        else state.push({ kind: "post", id });
        return;
      }
      const card = activeVideoCache[id];
      if (card) {
        const reason = state.blockReason(card.tags);
        if (reason) {
          setBlockedPrompt({ id, kind: "video", reason, removableFav: true, sourceId: targetSourceId, sourceName: targetDisplayName });
          return;
        }
      }
      const progress = activeHistoryById.get(id);
      if (card) {
        const latestCount = detailEpisodeCount(card);
        const unwatchedNew = unwatchedNewEpisodes(card, progress, activeFavEpCounts[id]);
        if (unwatchedNew > 0 && latestCount > 0 && (progress?.ep ?? 0) < (activeFavEpCounts[id] ?? latestCount)) {
          state.ackFavoriteEpisodes(id, latestCount);
        }
      }
      const playableIds = state.favEntries
        .filter((item) => item.kind === "video" && item.sourceId === targetSourceId)
        .map((item) => item.id)
        .filter((itemId) => {
          const cached = activeVideoCache[itemId];
          return !cached || !state.blockReason(cached.tags);
        });
      const list = playableIds.includes(id) ? playableIds : [id, ...playableIds];
      const resume = card ? resolveResumeTarget(card, progress) : { startEp: progress?.ep, startTime: progress && progress.t > 1 ? progress.t : undefined };
      state.push({
        kind: "feed",
        videoIds: list,
        index: Math.max(0, list.indexOf(id)),
        title: tr("account.favorites"),
        startEp: resume.startEp,
        startTime: resume.startTime,
      });
      return;
    }
    if (!bucket) return;
    if (isPost) {
      const post = bucket.postCache[id];
      const reason = post ? state.blockReason(post.tags) : null;
      if (reason) {
        setBlockedPrompt({
          id, kind: "post", reason, removableFav: !bucket.isCloudAccount,
          sourceId: bucket.sourceId, sourceName: bucket.displayName, switchableCloud: bucket.isCloudAccount,
        });
        return;
      }
      if (switchingFavoriteRef.current) return;
      switchingFavoriteRef.current = true;
      void state.activateSourceAndPush(bucket.sourceId, { kind: "post", id })
        .then(() => state.toast(tr("account.switchedSourceForPlayback", bucket.displayName), "info"))
        .catch((error) => state.toast(error instanceof Error ? error.message : tr("account.failedToSwitchSourceForFavorite"), "info"))
        .finally(() => { switchingFavoriteRef.current = false; });
      return;
    }
    const card = bucket.videoCache[id];
    if (card) {
      const reason = state.blockReason(card.tags);
      if (reason) {
        setBlockedPrompt({
          id, kind: "video", reason, removableFav: !bucket.isCloudAccount,
          sourceId: bucket.sourceId, sourceName: bucket.displayName, switchableCloud: bucket.isCloudAccount,
        });
        return;
      }
    }
    if (switchingFavoriteRef.current) return;
    switchingFavoriteRef.current = true;
    const sourceFilteredIds = state.favEntries
      .filter((item) => item.kind === "video" && item.sourceId === bucket.sourceId)
      .map((item) => item.id)
      .filter((itemId) => {
        const cached = bucket.videoCache[itemId];
        return !cached || !state.blockReason(cached.tags);
      });
    const list = sourceFilteredIds.includes(id) ? sourceFilteredIds : [id, ...sourceFilteredIds];
    const progress = bucket.historyById.get(id);
    const resume = card ? resolveResumeTarget(card, progress) : { startEp: progress?.ep, startTime: progress && progress.t > 1 ? progress.t : undefined };
    void state.activateSourceAndPush(bucket.sourceId, {
      kind: "feed",
      videoIds: list,
      index: Math.max(0, list.indexOf(id)),
      title: bucket.displayName,
      startEp: resume.startEp,
      startTime: resume.startTime,
    })
      .then(() => state.toast(tr("account.switchedSourceForPlayback", bucket.displayName), "info"))
      .catch((error) => state.toast(error instanceof Error ? error.message : tr("account.failedToSwitchSourceForFavorite"), "info"))
      .finally(() => { switchingFavoriteRef.current = false; });
  }, [toggleFavSelectionKey]);

  const renderFavoriteEntry = useCallback((entry: BoundFavoriteEntry) => {
    const bucket = mergedBucketsById.get(entry.sourceId);
    const sourceTag = isMultiSource && favSourceFilter === "all" ? entry.sourceName : undefined;
    if (entry.kind === "post") {
      const cachedPost = entry.active ? viewPostCache[entry.id] : bucket?.postCache[entry.id];
      const p = cachedPost ?? makeFallbackPost(entry);
      const reason = cachedPost ? blockReason(p.tags) : null;
      return <MediaCard itemKey={entry.key} coverSourceId={entry.sourceId} sourceTag={sourceTag}
        blockedReason={reason} title={p.title} cover={p.cover} coverFallbacks={p.cover_fallbacks} coverRole="post"
        subtitle={p.tags?.slice(0, 2).join(" · ") || (p.hot > 0 ? tr("common.views", fmt(p.hot)) : undefined)}
        selectionMode={selectionMode} selected={selectedFavKeySet.has(entry.key)}
        onLongPressKey={beginFavSelectionKey} onOpenKey={handleOpenFavoriteEntryKey} />;
    }
    const cached = entry.active ? viewVideoCache[entry.id] : bucket?.videoCache[entry.id];
    const c = cached ?? makeFallbackVideoDetail(entry);
    const progress = entry.active ? historyById.get(entry.id) : bucket?.historyById.get(entry.id);
    const reason = cached ? blockReason(c.tags) : null;
    const latestCount = detailEpisodeCount(c);
    const unwatchedLeft = cached ? unwatchedEpisodeCount(c, progress) : 0;
    const tagLine = cached ? c.tags?.slice(0, 2).join(" · ") : undefined;
    const episodeTotal = latestCount || c.episode_count;
    const cardBadge = !cached
      ? undefined
      : favFilter === "watching"
        ? tr("account.unwatchedEps", unwatchedLeft)
        : cardEpisodeLabel({ ...c, episode_count: episodeTotal });
    return <MediaCard itemKey={entry.key} coverSourceId={entry.sourceId} sourceTag={sourceTag}
      blockedReason={reason} title={c.title} cover={c.cover} coverFallbacks={c.cover_fallbacks} score={c.score}
      badge={cardBadge} badgeTone={favFilter === "watching" ? "update" : "default"}
      subtitle={tagLine}
      progress={formatWatchProgress(progress, latestCount, c.is_finished)}
      watchRatio={watchProgressRatio(progress, latestCount, c.is_finished)}
      selectionMode={selectionMode} selected={selectedFavKeySet.has(entry.key)}
      onLongPressKey={beginFavSelectionKey} onOpenKey={handleOpenFavoriteEntryKey} />;
  }, [mergedBucketsById, viewPostCache, viewVideoCache, historyById, isMultiSource, favSourceFilter, blockReason, favFilter, selectionMode, selectedFavKeySet, beginFavSelectionKey, handleOpenFavoriteEntryKey]);

  const renderVideoCard = useCallback((c: Detail) => {
    const progress = historyById.get(c.id);
    const reason = blockReason(c.tags);
    const latestCount = detailEpisodeCount(c);
    const unwatchedLeft = tab === "fav" ? unwatchedEpisodeCount(c, progress) : 0;
    const tagLine = c.tags?.slice(0, 2).join(" · ");
    const episodeTotal = latestCount || c.episode_count;
    const cardBadge = tab === "fav" && favFilter === "watching"
      ? tr("account.unwatchedEps", unwatchedLeft)
      : cardEpisodeLabel({ ...c, episode_count: episodeTotal });
    return <MediaCard itemId={c.id} blockedReason={reason} title={c.title} cover={c.cover} coverFallbacks={c.cover_fallbacks} score={c.score}
      badge={cardBadge} badgeTone={tab === "fav" && favFilter === "watching" ? "update" : "default"}
      subtitle={tagLine}
      progress={formatWatchProgress(progress, latestCount, c.is_finished)}
      watchRatio={watchProgressRatio(progress, latestCount, c.is_finished)}
      selectionMode={selectionMode} selected={selectedSet.has(c.id)} onLongPressId={beginSelection}
      onOpenId={handleOpenVideoCard} />;
  }, [historyById, blockReason, tab, favFilter, selectionMode, selectedSet, beginSelection, handleOpenVideoCard]);

  const handleProfileScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 4;
    if (scrolledRef.current !== next) {
      scrolledRef.current = next;
      setScrolled(next);
    }
  }, []);

  const exitSelectionMode = () => {
    setManaging(false);
    setSelectedIds([]);
    setSelectedFavKeys([]);
    setRemoveError("");
  };
  const toggleManaging = () => {
    if (selectionMode) {
      exitSelectionMode();
    } else {
      setFilterMenuOpen(false);
      setManaging(true);
    }
  };
  /* Re-tapping the active Profile tab restores the default favorites landing. */
  useEffect(() => {
    const reset = () => {
      setTab("fav");
      setFavKind("video");
      setFavSourceFilter("all");
      setFavFilter("all");
      setFavSeriesFilter("all");
      setFilterMenuOpen(false);
      setManaging(false);
      setSelectedIds([]);
      setSelectedFavKeys([]);
      setLocalQuery("");
      setRemoveOpen(false);
      setRemoveError("");
      setClearHistoryOpen(false);
      setClearHistoryError("");
      setFailedIds([]);
      scrollRef.current?.scrollTo({ top: 0 });
    };
    window.addEventListener("hg:profile-reset", reset);
    return () => window.removeEventListener("hg:profile-reset", reset);
  }, []);
  const selectedCount = tab === "fav" ? selectedFavKeys.length : selectedIds.length;
  const allSelected = tab === "fav"
    ? (favEntries.length > 0 && favEntries.every((entry) => selectedFavKeySet.has(entry.key)))
    : (ids.length > 0 && ids.every((id) => selectedSet.has(id)));
  const selectAll = () => {
    if (tab === "fav") setSelectedFavKeys(favEntries.map((entry) => entry.key));
    else setSelectedIds([...ids]);
  };
  const confirmRemoveSelected = async () => {
    if (removalPending.current || !selectedCount) return;
    const generation = accountGeneration();
    const revision = actionRevision.current;
    const current = () => mounted.current && accountGeneration() === generation && actionRevision.current === revision;
    removalPending.current = true;
    setRemoving(true); setRemoveError("");
    try {
      if (!current()) return;
      if (tab === "history") {
        const targets = [...selectedIds];
        const targetSet = new Set(targets);
        if (history.length > 0 && history.every((h) => targetSet.has(h.id))) await clearHistory();
        else await removeHistory(targets);
        if (!current()) return;
        setManaging(false);
        setSelectedIds([]);
        setRemoveOpen(false);
        toast(tr("account.deletedWatchHistoryItems", targets.length), "info");
        return;
      }
      const targetKeys = [...selectedFavKeys];
      const remainingKeys: string[] = [];
      const cloudSkippedSources = new Set<string>();
      let removedCount = 0;
      for (const key of targetKeys) {
        if (!current()) return;
        const parsed = parseFavoriteKey(key);
        if (!parsed) continue;
        const bucket = mergedBucketsById.get(parsed.sourceId);
        const kind: "video" | "post" = showingPosts ? "post" : "video";
        if (bucket ? bucket.active : parsed.sourceId === "__active__") {
          try {
            await setCollected(kind, parsed.id, false);
            if (!current()) return;
            removedCount++;
          } catch {
            if (!current()) return;
            remainingKeys.push(key);
          }
        } else if (!bucket) {
          continue;
        } else if (bucket.isCloudAccount) {
          cloudSkippedSources.add(bucket.displayName);
          remainingKeys.push(key);
        } else {
          const srcMeta = installedSources.find((s) => s.id === bucket.sourceId);
          if (removeOtherSourceFavorite(bucket.sourceId, kind, parsed.id, sourceSessions[bucket.sourceId] ?? null, srcMeta?.origins)) {
            removedCount++;
          } else {
            remainingKeys.push(key);
          }
        }
      }
      if (remainingKeys.length > 0) {
        if (!current()) return;
        setSelectedFavKeys(remainingKeys);
        if (cloudSkippedSources.size > 0) {
          throw new Error(tr("account.switchSourceToUnfavoriteCloudItems", formatI18nList([...cloudSkippedSources])));
        }
        throw new Error(remainingKeys.length === targetKeys.length ? tr("account.removeFailedPleaseRetry") : tr("account.removedItemsFailedPleaseRetry", removedCount, remainingKeys.length));
      }
      if (current()) {
        setManaging(false);
        setSelectedFavKeys([]);
        setRemoveOpen(false);
        toast(tr("account.removedItemsFromFavorites", removedCount), "info");
      }
    } catch (error) {
      if (current()) setRemoveError(error instanceof Error ? error.message : tr("account.removeFailedPleaseRetry"));
    } finally {
      removalPending.current = false;
      if (current()) setRemoving(false);
    }
  };
  const confirmClearHistory = async () => {
    if (clearHistoryPending.current || !history.length) return;
    const generation = accountGeneration();
    const revision = actionRevision.current;
    const current = () => mounted.current && accountGeneration() === generation && actionRevision.current === revision;
    clearHistoryPending.current = true;
    setClearingHistory(true);
    setClearHistoryError("");
    try {
      await clearHistory();
      if (current()) {
        setClearHistoryOpen(false);
        setManaging(false);
        setSelectedIds([]);
        setLocalQuery("");
        toast(tr("account.watchHistoryCleared"), "info");
      }
    } catch (error) {
      if (current()) setClearHistoryError(error instanceof Error ? error.message : tr("account.failedToClearPleaseTryAgain"));
    } finally {
      clearHistoryPending.current = false;
      if (current()) setClearingHistory(false);
    }
  };

  const compactDesktop = wide && !isMobile;
  const showFavKindBar = allVideoFavoritesTotal > 0 || (anyPostsSupported && (allPostFavoritesTotal > 0 || favKind === "post"));
  const favSourceSelect = isMultiSource && tab === "fav" && !favoriteStateUnknown && favSourceOptions.length > 1 ? (
    <SourceSelect
      inline
      label={tr("account.filterBySource")}
      value={favSourceFilter}
      groups={[{ options: favSourceOptions }]}
      onChange={(next) => { setFavSourceFilter(next); setSelectedFavKeys([]); setFailedIds([]); }}
      className={compactDesktop ? "shrink-0 max-w-[180px]" : "shrink-0"}
    />
  ) : null;
  const filterPortalHost = !isMobile && filterMenuOpen
    ? (filterButtonRef.current?.closest<HTMLElement>(".ios-overlay") ?? getFullscreenElement() ?? document.body)
    : null;
  const filterMenuStyle: CSSProperties = {
    position: "fixed",
    zIndex: 280,
    right: "auto",
    top: filterMenuPlacement.top,
    left: filterMenuPlacement.left,
    maxHeight: filterMenuPlacement.maxHeight,
    overflowY: "auto",
    overscrollBehavior: "contain",
    visibility: filterMenuPlacement.ready ? "visible" : "hidden",
  };

  const segmentedTabs = (
    <SegmentedControl
      className={`${compactDesktop ? "" : "mt-4"} ${!isMobile ? "is-compact" : ""} shrink-0`.trim()}
      aria-label={tr("account.myLibrary")}
      activeIndex={tabIndex}
    >
      {([["fav", tr("account.favorites")], ["history", tr("account.watchHistory")]] as const).map(([k, l]) => (
        <Button aria-pressed={tab === k} key={k} onClick={() => { setTab(k); setManaging(false); setSelectedIds([]); setSelectedFavKeys([]); setLocalQuery(""); }}>{l}</Button>
      ))}
    </SegmentedControl>
  );

  const favKindPills = (
    <div className={`flex ${compactDesktop ? "items-center shrink-0" : "flex-wrap items-center min-w-0"} gap-2`} role="group" aria-label={tr("account.favoriteContentType")}>
      <Button aria-pressed={favKind === "video"} onClick={() => { setFavKind("video"); setManaging(false); setSelectedIds([]); setSelectedFavKeys([]); setLocalQuery(""); }} className="ios-filter-pill gap-1.5">
        <span>{tr("common.video")}</span>
        <span data-favorite-short-total className="text-[12px] opacity-80 tabular-nums">{isMultiSource ? scopedVideoEntries.length : favoriteFilterData.seriesCounts.all}</span>
      </Button>
      {anyPostsSupported && (
        <Button aria-pressed={favKind === "post"} onClick={() => { setFavKind("post"); setFavFilter("all"); setFavSeriesFilter("all"); setManaging(false); setSelectedIds([]); setSelectedFavKeys([]); setLocalQuery(""); }} className="ios-filter-pill gap-1.5">
          <span>{tr("common.posts")}</span>
          {(isMultiSource ? scopedPostEntries.length : postFavs.length) > 0 && <span className="text-[12px] opacity-80 tabular-nums">{isMultiSource ? scopedPostEntries.length : postFavs.length}</span>}
        </Button>
      )}
    </div>
  );

  const filterControl = favKind === "video" && (isMultiSource ? allVideoFavoritesTotal > 0 : favs.length > 0) ? (
    <div ref={filterWrapRef} className="relative" role="group" aria-label={tr("account.favoriteFilters")}>
      <Button ref={filterButtonRef} data-favorite-filter-trigger
        aria-label={activeFilterCount ? `${tr("account.favoriteFilters")}: ${activeFilterSummary}` : tr("account.favoriteFilters")}
        aria-haspopup="menu" aria-expanded={filterMenuOpen} aria-controls={!isMobile && filterMenuOpen ? filterMenuId : undefined}
        aria-pressed={activeFilterCount > 0}
        className={`ios-filter-pill ${activeFilterCount === 0 ? "is-icon" : "is-labeled"}`}
        onClick={() => setFilterMenuOpen(current => !current)}>
        {activeFilterCount > 0 && (
          <span data-favorite-filter-summary className="ios-filter-active-label">{tr("account.filter")} {activeFilterCount}</span>
        )}
        <IFilter size={19} strokeWidth={1.8} />
      </Button>
      {!isMobile && filterMenuOpen && filterPortalHost && createPortal(
        <div
          ref={filterMenuRef}
          id={filterMenuId}
          data-side={filterMenuPlacement.side}
          style={filterMenuStyle}
          className="ios-filter-menu"
          role="menu"
          aria-label={tr("account.favoriteFilters")}
          onKeyDownCapture={event => {
            const entries = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
            const index = entries.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === "Escape") {
              event.preventDefault(); event.stopPropagation(); setFilterMenuOpen(false);
              filterButtonRef.current?.focus();
            } else if (event.key === "Tab") {
              setFilterMenuOpen(false);
            } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault(); event.stopPropagation();
              const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
              entries[next]?.focus();
            }
          }}
        >
          <div className="ios-filter-menu-section">
            <span className="ios-filter-menu-title">{tr("account.watchStatus")}</span>
            <button type="button" data-favorite-watch-filter-option="all" role="menuitemradio" aria-checked={favFilter === "all"}
              className="ios-filter-menu-any"
              onClick={() => { setFavFilter("all"); setFailedIds([]); setSelectedIds([]); }}>
              {tr("account.any")} {favoriteFilterData.watchCounts.all}
            </button>
          </div>
          {([
            ["watching", tr("account.unwatched"), favoriteFilterData.watchCounts.watching],
            ["watched", tr("account.caughtUp"), favoriteFilterData.watchCounts.watched],
          ] as const).map(([key, label, count]) => (
            <Button key={`watch-${key}`} data-favorite-watch-filter-option={key} role="menuitemradio" aria-checked={favFilter === key}
              onClick={() => { setFavFilter(key); setFailedIds([]); setSelectedIds([]); }}>
              <span>{label}</span>
              <span className="ios-filter-menu-side">
                {favFilter === key && <ICheck size={13} strokeWidth={2.2} aria-hidden="true" />}
                <span className="ios-filter-menu-count">{count}</span>
              </span>
            </Button>
          ))}
          <div className="ios-filter-menu-section" style={{ borderTop: "1px solid var(--ios-edge)", marginTop: 4, paddingTop: 9 }}>
            <span className="ios-filter-menu-title">{tr("account.releaseStatus")}</span>
            <button type="button" data-favorite-series-filter-option="all" role="menuitemradio" aria-checked={favSeriesFilter === "all"}
              className="ios-filter-menu-any"
              onClick={() => { setFavSeriesFilter("all"); setSelectedIds([]); }}>
              {tr("account.any")} {favoriteFilterData.seriesCounts.all}
            </button>
          </div>
          {([
            ["ongoing", tr("account.ongoing"), favoriteFilterData.seriesCounts.ongoing],
            ["finished", tr("account.completed"), favoriteFilterData.seriesCounts.finished],
          ] as const).map(([key, label, count]) => (
            <Button key={`series-${key}`} data-favorite-series-filter-option={key} role="menuitemradio" aria-checked={favSeriesFilter === key}
              onClick={() => { setFavSeriesFilter(key); setSelectedIds([]); }}>
              <span>{label}</span>
              <span className="ios-filter-menu-side">
                {favSeriesFilter === key && <ICheck size={13} strokeWidth={2.2} aria-hidden="true" />}
                <span className="ios-filter-menu-count">{count}</span>
              </span>
            </Button>
          ))}
          <Button onClick={() => { setFilterMenuOpen(false); filterButtonRef.current?.focus(); }}
            className="ios-filter-menu-done">
            {tr("common.done")}
          </Button>
        </div>,
        filterPortalHost,
      )}
    </div>
  ) : null;

  const desktopRefreshButton = !isMobile && tab === "fav" && !favoriteStateUnknown ? (
    <Button
      data-favorite-refresh-button=""
      disabled={pullRefreshing}
      aria-busy={pullRefreshing}
      aria-label={tr("common.refresh")}
      title={tr("common.refresh")}
      onClick={() => void refreshFavoritesForUpdates()}
      className="ios-filter-pill is-toolbar-action gap-1.5 shrink-0"
    >
      {pullRefreshing ? <Loader className="w-3.5 h-3.5" /> : <IRefresh size={14} />}
      <span>{pullRefreshing ? tr("search.refreshing") : tr("common.refresh")}</span>
    </Button>
  ) : null;

  const manageButton = (
    <Button
      data-library-manage=""
      aria-pressed={selectionMode}
      onClick={toggleManaging}
      className="ios-filter-pill is-toolbar-action shrink-0"
    >
      {selectionMode ? tr("common.done") : tr("account.manage")}
    </Button>
  );

  const clearHistoryButton = (
    <Button
      data-history-clear=""
      onClick={() => { setClearHistoryError(""); setClearHistoryOpen(true); }}
      className="ios-filter-pill is-toolbar-action shrink-0"
    >
      {tr("common.clear")}
    </Button>
  );

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className={`ios-page-heading ${isMobile ? "ios-profile-heading" : "flex items-center gap-3"} shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
        {isMobile ? (
          <>
            <h1 className="ios-page-title text-on shrink-0">{tr("nav.profile")}</h1>
            <ActiveSourcePill className="ios-profile-source-pill" />
            <div className="ios-profile-heading-actions ios-profile-action-capsule">
              <Button onClick={() => setScanOpen(true)} aria-label={tr("account.scanQr")}
                className="ios-icon-button">
                <IScan size={17} strokeWidth={1.7} />
              </Button>
              <Button onClick={() => push({ kind: "settings" })} aria-label={tr("nav.settings")} aria-describedby={updateDescription}
                className="ios-icon-button">
                <span className="relative inline-flex"><ISettingsF size={19} /><AppUpdateDot descriptionId={updateDescription} /></span>
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-baseline gap-3 min-w-0">
              <h1 className="ios-page-title text-on">{tr("nav.profile")}</h1>
              {compactDesktop && !user && (
                <span className="text-[13px] font-medium text-mut tabular-nums truncate">
                  {tr("common.favorites")} {favs.length + postFavs.length} · {tr("account.watched")} {history.length}
                </span>
              )}
            </div>
            {compactDesktop && !user && capabilities.account && (
              <Button onClick={() => setLoginOpen(true)}
                className="ml-auto inline-flex items-center gap-0.5 h-9 pl-3.5 pr-2.5 rounded-full bg-primary text-on-primary text-[13px] font-semibold shrink-0 pressable">
                {tr("account.signIn2")}<IChevR size={14} />
              </Button>
            )}
          </>
        )}
      </div>

      <div ref={scrollRef} {...tabSwipe} style={{ touchAction: "pan-y" }}
        onScroll={handleProfileScroll}
        className={`ios-page-body flex-1 scroll-y pt-2 ${isMobile ? "pb-24" : "pb-8"}`}>
        <div className="relative min-h-full flex flex-col">
        {isMobile && (
          <div
            ref={pullIndicatorRef}
            role={pullRefreshing || pullStage !== "idle" ? "status" : undefined}
            aria-hidden={!(pullRefreshing || pullStage !== "idle") || undefined}
            data-favorite-pull-indicator=""
            className="pointer-events-none absolute inset-x-0 opacity-0 flex items-center justify-center gap-2 text-[12px] text-mut overflow-hidden"
            style={{ height: PULL_REFRESHING_HEIGHT, top: -PULL_REFRESHING_HEIGHT }}
          >
            {pullRefreshing
              ? <Loader className="w-4 h-4" />
              : <IRefresh size={14} className={pullStage === "ready" ? "text-primary rotate-180 transition-transform duration-150" : "transition-transform duration-150"} />}
            <span>
              {pullRefreshing
                ? (tab === "fav" ? tr("account.checkingFavoritesForUpdates") : tr("account.refreshing"))
                : pullStage === "ready"
                  ? (tab === "fav" ? tr("account.releaseToCheckUpdates") : tr("account.releaseToRefresh"))
                  : (tab === "fav" ? tr("account.pullDownToCheckUpdates") : tr("account.pullDownToRefresh"))}
            </span>
          </div>
        )}
        <div ref={pullContentRef} className="min-h-full flex flex-1 flex-col">
        <Button className="mb-3 flex w-full shrink-0 items-center gap-3 rounded-(--r-md) bg-s1 px-4 py-3 text-left pressable"
          onClick={() => setLibraryOpen(true)}>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-(--r-ctl) bg-primary/10 text-primary"><ILayers size={21} /></span>
          <span className="shrink-0 text-[15px] font-semibold text-on">{tr("library.title")}</span>
          <span className="ml-auto truncate text-[12px] text-mut">{tr("library.services")}</span>
          <IChevR size={15} className="shrink-0 text-mut" />
        </Button>
        {/* 资料卡：已登录 / 未登录（桌面宽屏未登录不重复侧边栏大卡，改由页头紧凑展示） */}
        {user ? (
          compactDesktop ? (
            <Surface className="ios-account-card shrink-0 flex flex-wrap items-center gap-x-4 gap-y-2.5 !py-3 !px-4 a-rise">
              <div className="flex items-center gap-3 min-w-0">
                <Avatar size={44} name={user.nickname} hue={280} ring />
                <div className="min-w-0">
                  <div className="text-[15.5px] font-bold text-on truncate">{user.nickname}</div>
                  <div className="text-[12px] text-mut mt-0.5 flex flex-wrap items-center gap-x-1.5">
                    <span className="truncate max-w-full">@{user.username}</span>
                    <span className="whitespace-nowrap">· ID {user.id}</span>
                  </div>
                </div>
              </div>
              {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile || accountFeatures.following || typeof user.counts?.collect === "number" || typeof user.counts?.following === "number") && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-mut tabular-nums">
                {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile) && (
                  <span className="whitespace-nowrap">{tr("common.likes")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.like)}</b></span>
                )}
                {(accountFeatures.favorites || typeof user.counts?.collect === "number") && (
                  <span className="whitespace-nowrap">{tr("common.favorites")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.collect)}</b></span>
                )}
                {(accountFeatures.following || typeof user.counts?.following === "number") && (
                  <span className="whitespace-nowrap">{tr("account.following")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.following)}</b></span>
                )}
              </div>
              )}
              <div className="ml-auto flex items-center gap-2 shrink-0">
                {capabilities.account && (
                  <>
                    {accountFeatures.following && (
                      <Button onClick={() => push({ kind: "following" })} className="ios-filter-pill gap-1.5">
                        <IHeart size={14} /><span>{tr("account.following3")}</span>
                      </Button>
                    )}
                    {accountFeatures.profile && (
                      <Button onClick={() => push({ kind: "user", id: user.id, name: user.nickname })} className="ios-filter-pill gap-1.5">
                        <IUser size={14} /><span>{tr("account.myProfile")}</span>
                      </Button>
                    )}
                  </>
                )}
                <Button onClick={() => { setLogoutError(""); setLogoutOpen(true); }}
                  className="ios-icon-button" aria-label={tr("account.signOut2")}>
                  <ILogout size={17} />
                </Button>
              </div>
            </Surface>
          ) : (
            <Surface className="ios-account-card shrink-0 flex flex-col gap-3 a-rise">
              <div className="flex items-center gap-3.5 min-w-0">
                <Avatar size={56} name={user.nickname} hue={280} ring />
                <div className="flex-1 min-w-0">
                  <div className="text-[16px] font-bold text-on truncate">{user.nickname}</div>
                  <div className="text-[12px] text-mut mt-0.5 flex flex-wrap items-center gap-x-1.5">
                    <span className="truncate max-w-full">@{user.username}</span>
                    <span className="whitespace-nowrap">· ID {user.id}</span>
                  </div>
                </div>
                <Button onClick={() => { setLogoutError(""); setLogoutOpen(true); }}
                  className="ios-icon-button" aria-label={tr("account.signOut2")}>
                  <ILogout size={17} />
                </Button>
              </div>
              {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile || accountFeatures.following || typeof user.counts?.collect === "number" || typeof user.counts?.following === "number") && (
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] text-mut tabular-nums">
                {(typeof user.counts?.like === "number" || accountFeatures.favorites || accountFeatures.profile) && (
                  <span className="whitespace-nowrap">{tr("common.likes")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.like)}</b></span>
                )}
                {(accountFeatures.favorites || typeof user.counts?.collect === "number") && (
                  <span className="whitespace-nowrap">{tr("common.favorites")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.collect)}</b></span>
                )}
                {(accountFeatures.following || typeof user.counts?.following === "number") && (
                  <span className="whitespace-nowrap">{tr("account.following")}{" "}<b className="text-on font-semibold">{fmt(user.counts?.following)}</b></span>
                )}
              </div>
              )}
            </Surface>
          )
        ) : !compactDesktop ? (
          capabilities.account ? (
            <Button onClick={() => setLoginOpen(true)}
              className={`ios-account-card shrink-0 w-full text-left flex ${isMobile ? "max-[420px]:flex-col max-[420px]:items-stretch" : "!py-3 !px-4"} items-center gap-3.5 pressable a-rise`}>
              <div className="flex items-center gap-3.5 min-w-0 flex-1">
                <Avatar size={isMobile ? 56 : 42} icon={<IUser size={isMobile ? 26 : 20} />} hue={220} ring />
                <div className="flex-1 min-w-0">
                  <div className="text-[16px] font-bold text-on">{tr("account.notSignedIn")}</div>
                  <div className="text-[12px] text-mut mt-0.5 leading-relaxed">{tr("account.signInToViewAccountFavorites")}</div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1.5 text-[12px] text-mut tabular-nums">
                    <span className="whitespace-nowrap">{tr("common.favorites")}{" "}<b className="text-on">{favs.length + postFavs.length}</b></span>
                    <span className="whitespace-nowrap">{tr("account.watched")}{" "}<b className="text-on">{history.length}</b></span>
                  </div>
                </div>
              </div>
              <span className={`inline-flex items-center justify-center gap-0.5 rounded-full bg-primary text-on-primary text-[13px] font-semibold shrink-0 ${isMobile ? "min-h-10 h-10 pl-4 pr-3 max-[420px]:w-full" : "h-9 pl-3.5 pr-2.5"}`}>{tr("account.signIn2")}<IChevR size={14} />
              </span>
            </Button>
          ) : (
            <Surface className={`ios-account-card shrink-0 w-full text-left flex items-center gap-3.5 a-rise ${!isMobile ? "!py-3 !px-4" : ""}`}>
              <Avatar size={isMobile ? 56 : 42} icon={<IUser size={isMobile ? 26 : 20} />} hue={220} ring />
              <div className="flex-1 min-w-0">
                <div className="text-[16px] font-bold text-on">{tr("account.localLibrary")}</div>
                <div className="text-[12px] text-mut mt-0.5">{tr("account.currentSourceSupportsLocalFavoritesAnd")}</div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1.5 text-[12px] text-mut">
                  <span className="whitespace-nowrap">{tr("common.favorites")}{" "}<b className="text-on">{favs.length + postFavs.length}</b></span>
                  <span className="whitespace-nowrap">{tr("account.watched")}{" "}<b className="text-on">{history.length}</b></span>
                </div>
              </div>
            </Surface>
          )
        ) : null}

        {user && capabilities.account && accountSync.error && <div role="alert" className="mt-3 shrink-0 rounded-(--r-sm) bg-s3 px-3.5 py-3 text-[13px] flex flex-wrap items-center justify-between gap-2">
          <p className={`${accountSync.authError ? "text-on" : "text-danger"} break-words flex-1 min-w-[200px]`}>{accountSync.error}</p>
          <div className="flex items-center gap-2 shrink-0">
            {accountSync.authError && (
              <Button onClick={() => setLoginOpen(true)}
                className="inline-flex items-center min-h-9 px-3 rounded-full bg-primary text-on-primary text-[12px] font-semibold shrink-0">{tr("account.signInAgain")}</Button>
            )}
            <Button disabled={accountSync.busy} onClick={() => { void syncAccount({ manual: true }).catch(() => {}); }}
              className="inline-flex items-center min-h-9 -mx-2 px-2 text-primary font-semibold shrink-0">{accountSync.busy ? tr("account.retrying") : tr("account.retrySync")}</Button>
          </div>
        </div>}

        {/* 关注 / 我的主页（宽屏桌面已收进资料卡同排） */}
        {user && capabilities.account && !compactDesktop && (accountFeatures.following || accountFeatures.profile) && (
          <CollectionLinks className="ios-profile-links mt-4 shrink-0">
            {accountFeatures.following && (
              <CollectionLink icon={<IHeart size={18} />} title={tr("account.following3")}
                onClick={() => push({ kind: "following" })} />
            )}
            {accountFeatures.profile && (
              <CollectionLink icon={<IUser size={18} />} title={tr("account.myProfile")}
                onClick={() => push({ kind: "user", id: user.id, name: user.nickname })} />
            )}
          </CollectionLinks>
        )}

        {/* 继续观看：单条宽卡或多条横向续播轨，一键直达断点 */}
        {continueWatchingItems.length > 0 && (() => {
          const openContinueItem = (item: (typeof continueWatchingItems)[number]) => {
            const { row, ep, t } = item;
            const playableIds = history
              .map((h) => h.id)
              .filter((id) => {
                const cached = viewVideoCache[id];
                return !cached || !blockReason(cached.tags);
              });
            const list = playableIds.includes(row.id) ? playableIds : [row.id, ...playableIds];
            push({
              kind: "feed",
              videoIds: list,
              index: Math.max(0, list.indexOf(row.id)),
              title: tr("feed.continueWatching"),
              startEp: ep,
              startTime: t > 1 ? t : undefined,
            });
          };
          const renderContinueCard = (item: (typeof continueWatchingItems)[number], mode: "single" | "rail") => {
            const coverUrl = item.detail?.cover?.trim() || "";
            const coverKey = coverUrl ? `${item.row.id}:${coverUrl}:${continueCoverRefreshTick}` : "";
            const showCover = Boolean(coverKey) && !continueCoverFailedKeys[coverKey];
            const thumbAspect = continueCoverAspects[coverKey];
            const isSingle = mode === "single";
            return (
              <Button
                key={item.row.id}
                data-card=""
                data-continue-watching=""
                onClick={() => openContinueItem(item)}
                aria-label={item.detail?.title
                  ? `${tr("feed.continueWatching")} ${item.detail.title} ${item.progressText}`
                  : `${tr("feed.continueWatching")} ${item.progressText}`}
                className={`continue-card ${isSingle ? "is-single" : "is-rail"} pressable a-rise`}
              >
                <span className="continue-card-thumb" data-thumb-aspect={thumbAspect}>
                  {showCover ? (
                    <>
                      <Img
                        key={continueCoverRefreshTick}
                        src={coverUrl}
                        fallbacks={item.detail?.cover_fallbacks}
                        alt=""
                        eager
                        onDimensions={(w, h) => handleContinueCoverDimensions(coverKey, w, h)}
                        onError={() => handleContinueCoverError(item.row.id, coverUrl, coverKey)}
                      />
                      <span aria-hidden="true" className="continue-card-play">
                        <IPlayF size={12} />
                      </span>
                    </>
                  ) : (
                    <span aria-hidden="true" className="continue-card-fallback">
                      <IPlayF size={15} />
                    </span>
                  )}
                </span>
                <span className="continue-card-copy">
                  {isSingle && item.detail?.title ? (
                    <>
                      <span className="continue-card-meta-row">
                        <span className="continue-card-tag">{tr("feed.continueWatching")}</span>
                        <span aria-hidden="true" className="continue-card-dot">·</span>
                        <span className="continue-card-progress">{item.progressText}</span>
                      </span>
                      <span className="continue-card-title is-single">{item.detail.title}</span>
                    </>
                  ) : item.detail?.title ? (
                    <>
                      <span className="continue-card-title">{item.detail.title}</span>
                      <span className="continue-card-progress">{item.progressText}</span>
                    </>
                  ) : (
                    <>
                      <span className="continue-card-title">{tr("feed.continueWatching")}</span>
                      <span className="continue-card-progress">{item.progressText}</span>
                    </>
                  )}
                  {item.pct !== null && (
                    <span className="continue-card-bar" aria-hidden="true">
                      <span style={{ width: `${item.pct}%` }} />
                    </span>
                  )}
                </span>
                {isSingle && <IChevR aria-hidden="true" size={16} className="continue-card-chev" />}
              </Button>
            );
          };
          if (continueWatchingItems.length === 1) {
            return (
              <div className={`${compactDesktop ? "mt-2.5" : "mt-4"} shrink-0`}>
                {renderContinueCard(continueWatchingItems[0], "single")}
              </div>
            );
          }
          return (
            <section
              className={`continue-watching-section ${compactDesktop ? "mt-3" : "mt-4"} shrink-0`}
              aria-label={tr("feed.continueWatching")}
            >
              <div className="continue-watching-head">
                <h2 className="continue-watching-title">{tr("feed.continueWatching")}</h2>
                <span className="continue-watching-count">{continueWatchingItems.length}</span>
              </div>
              <HorizontalShelf
                label={tr("feed.continueWatching")}
                active={active}
                itemCount={continueWatchingItems.length}
                bleed={isMobile}
                className="continue-watching-shelf"
                railClassName="continue-watching-rail"
              >
                {continueWatchingItems.map((item) => renderContinueCard(item, "rail"))}
              </HorizontalShelf>
            </section>
          );
        })()}

        {/* 我的内容 */}
        {compactDesktop ? (
          <div className={`${user || continueWatching ? "mt-3" : "mt-1"} shrink-0 flex flex-wrap items-center gap-2.5`}>
            {segmentedTabs}
            {tab === "fav" && !favoriteStateUnknown && showFavKindBar && favKindPills}
            {favSourceSelect}
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {((tab === "fav" && !favoriteStateUnknown && hasActiveFavItems) || (tab === "history" && history.length > 0)) && (
                <LocalSearchInput
                  ref={localSearchRef}
                  value={localQuery}
                  onChange={setLocalQuery}
                  placeholder={tr("account.filterLoadedItemsPending")}
                  ariaLabel={tr("account.filterLoadedItems")}
                  clearLabel={tr("common.clearFilter")}
                  className="w-[220px] xl:w-[260px]"
                  data-library-search=""
                />
              )}
              {tab === "fav" && !favoriteStateUnknown && (
                <>
                  {showFavKindBar && filterControl}
                  {desktopRefreshButton}
                  {showFavKindBar && hasActiveFavItems && manageButton}
                </>
              )}
              {tab === "history" && history.length > 0 && (
                <div className="flex items-center gap-1.5 shrink-0" role="toolbar" aria-label={tr("account.watchHistoryActions")}>
                  {manageButton}
                  {clearHistoryButton}
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {segmentedTabs}

            {tab === "fav" && !favoriteStateUnknown && (showFavKindBar || !isMobile) && (
              <div className="mt-2.5 shrink-0 flex items-center justify-between gap-2">
                {showFavKindBar ? favKindPills : <div />}
                <div className="flex items-center justify-end gap-1.5 shrink-0">
                  {showFavKindBar && filterControl}
                  {desktopRefreshButton}
                  {showFavKindBar && hasActiveFavItems && manageButton}
                </div>
              </div>
            )}
            {tab === "fav" && !favoriteStateUnknown && (hasActiveFavItems || favSourceSelect) && (
              <div className="mt-2.5 shrink-0 flex items-center gap-2">
                {favSourceSelect}
                {hasActiveFavItems && (
                  <LocalSearchInput
                    ref={localSearchRef}
                    value={localQuery}
                    onChange={setLocalQuery}
                    placeholder={tr("account.filterLoadedItemsPending")}
                    ariaLabel={tr("account.filterLoadedItems")}
                    clearLabel={tr("common.clearFilter")}
                    className={favSourceSelect ? "flex-1 min-w-0" : undefined}
                    data-library-search=""
                  />
                )}
              </div>
            )}
            {tab === "history" && history.length > 0 && (
              <div className="mt-2.5 shrink-0 flex flex-wrap items-center gap-2" role="toolbar" aria-label={tr("account.watchHistoryActions")}>
                <LocalSearchInput
                  ref={localSearchRef}
                  value={localQuery}
                  onChange={setLocalQuery}
                  placeholder={tr("account.filterLoadedItemsPending")}
                  ariaLabel={tr("account.filterLoadedItems")}
                  clearLabel={tr("common.clearFilter")}
                  className="flex-1 min-w-[180px]"
                  data-library-search=""
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  {manageButton}
                  {clearHistoryButton}
                </div>
              </div>
            )}
          </>
        )}
        {hasLocalQuery && (favoritesStillUnknown || unhydratedCount > 0) && (
          <span role="status" data-library-filter-note="" className="mt-1.5 shrink-0 block text-[12px] text-mut">
            {favoritesStillUnknown
              ? tr("account.favoritesAreStillSyncingFiltering")
              : tr("account.filteringLoadedItemsOnlyNotYet", unhydratedCount)}
          </span>
        )}
        {filteringHydrating && (
          <span role="status" className="mt-1 shrink-0 block text-[12px] text-mut">{tr("account.loadingFavorites")}</span>
        )}

        {selectionMode && <div role="region" aria-label={tr("common.batchManage")} className="sticky top-0 z-20 -mx-[var(--ios-page-inset)] mt-2 shrink-0 flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-[var(--ios-edge)] bg-bg px-[var(--ios-page-inset)] py-2 text-[13px]">
          <span className="font-semibold text-on tabular-nums min-w-0">{tr("account.selected", selectedCount)}</span>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 min-w-0">
            <Button disabled={allSelected || (tab === "fav" ? !favEntries.length : !ids.length)} className="min-h-11 px-2 text-primary disabled:opacity-40" onClick={selectAll}>{tr("common.selectAll")}</Button>
            <Button className="min-h-11 px-2 text-primary" onClick={exitSelectionMode}>{tr("common.cancel")}</Button>
            <Button variant="danger" disabled={!selectedCount} className="min-h-11 rounded-(--r-ctl) px-3.5" onClick={() => { setRemoveError(""); setRemoveOpen(true); }}>{tr("common.remove")}</Button>
          </div>
        </div>}

        {favoritesUnknownBanner && (
          <div role="status" className="mt-2.5 shrink-0 rounded-(--r-sm) bg-s2 border border-[var(--ios-edge)] px-3 py-2 text-[12.5px] flex flex-wrap items-center justify-between gap-2">
            <span className="text-mut flex-1 min-w-[180px]">
              {accountSync.busy
                ? tr("account.activeSourceFavoritesSyncing")
                : tr("account.activeSourceFavoritesUnknownNotice")}
            </span>
            {!accountSync.busy && (
              <div className="flex items-center gap-2 shrink-0">
                {accountSync.authError && (
                  <Button onClick={() => setLoginOpen(true)} className="min-h-9 px-3 rounded-full bg-primary text-on-primary text-[12px] font-semibold">
                    {tr("account.signInAgain")}
                  </Button>
                )}
                <Button onClick={() => { void syncAccount({ manual: true }).catch(() => {}); }} className="min-h-9 px-2 text-primary font-semibold">
                  {tr("common.retry")}
                </Button>
              </div>
            )}
          </div>
        )}

        <div data-favorite-refresh-region className="mt-3 flex-1" aria-busy={loading || syncingFavorites}>
          {favoriteSyncFailed ? (
            <Empty icon={<IStar size={24} />} title={tr("account.favoriteStatusUnknown")}
              sub={accountSync.authError ? tr("account.sessionExpiredSignInAgainTo") : tr("account.accountSyncIncompleteUnableToConfirm")}
              action={accountSync.authError ? tr("account.signInAgain") : tr("common.retry")}
              onAction={() => { if (accountSync.authError) setLoginOpen(true); else void syncAccount({ manual: true }).catch(() => {}); }} />
          ) : syncingFavorites ? (
            <FavoriteSyncState wide={wide} />
          ) : loading && !cardsCount && !localFilterEmpty ? (
            <PosterGridSkeleton count={isMobile ? 6 : 10} wide={wide} />
          ) : tab === "fav" && displayFavEntries.length ? (
            <VirtualMediaGrid
              items={displayFavEntries}
              wide={wide}
              scopeKey={`profile-fav:${favKind}:${favSourceFilter}:${favFilter}:${favSeriesFilter}:${deferredLocalQuery}`}
              getKey={getBoundEntryKey}
              renderItem={renderFavoriteEntry}
            />
          ) : tab === "history" && videoCards.length ? (
            <VirtualMediaGrid
              items={videoCards}
              wide={wide}
              scopeKey={`profile-videos:${tab}:${favFilter}:${favSeriesFilter}:${deferredLocalQuery}`}
              getKey={getMediaItemKey}
              renderItem={renderVideoCard}
            />
          ) : localFilterEmpty ? (
            <Empty
              icon={<ISearch size={24} />}
              title={tr("account.noMatchingItemsFound")}
              sub={favoritesStillUnknown
                ? tr("account.favoritesAreStillSyncingSearching")
                : unhydratedCount > 0
                  ? tr("account.searchingLoadedItemsOnlyNotYet", unhydratedCount)
                  : tr("account.tryAnotherKeywordOrClearThe")}
              action={tr("common.clearFilter")}
              onAction={() => { setLocalQuery(""); localSearchRef.current?.focus(); }}
            />
          ) : filterFailedIds.length ? (
            <Empty icon={<IStar size={24} />} title={tr("account.failedToLoadFavorites")}
              sub={tr("account.someFavoritesFailedToLoadFiltered")} action={tr("common.retry")} onAction={() => setReload(n => n + 1)} />
          ) : filterEmpty ? (
            <Empty icon={<IStar size={24} />}
              title={favFilter === "watching" ? tr("account.noUnwatchedFavorites")
                : favFilter === "watched" ? tr("account.noCaughtUpFavorites")
                  : favSeriesFilter === "finished" ? tr("account.noCompletedFavorites") : tr("account.noOngoingFavorites")}
              sub={tr("account.noFavoritesMatchTheCurrentFilters")}
              action={tr("account.showAllFavorites")} onAction={() => { setFavFilter("all"); setFavSeriesFilter("all"); setLocalQuery(""); }} />
          ) : failed.length ? (
            <Empty icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
              title={tab === "fav" ? tr("account.failedToLoadFavorites") : tr("account.failedToLoadWatchHistory")}
              sub={tr("account.yourRecordsAreSafeRetryTo")} action={tr("common.retry")} onAction={() => setReload(n => n + 1)} />
          ) : showingPosts ? (
            <Empty icon={<IStar size={24} />} title={tr("account.noFavoritePostsYet")}
              sub={tr("account.bookmarkPostsOnThePostsPage")}
              action={tr("account.browsePosts")} onAction={() => push({ kind: "posts" })} />
          ) : (
            <Empty icon={tab === "fav" ? <IStar size={24} /> : <IClock size={24} />}
              title={tab === "fav" ? tr("account.noFavoritesYet") : tr("account.noWatchHistoryYet")}
              sub={tab === "fav" ? tr("account.bookmarkVideosOnThePlayerPage") : tr("account.videosYouWatchWillAppearHere")}
              action={capabilities.catalog.rankings || capabilities.home || capabilities.search || capabilities.catalog.categories ? tr("account.explore") : undefined}
              onAction={capabilities.catalog.rankings ? () => push({ kind: "ranks" })
                : capabilities.home ? () => setAppTab("home")
                : capabilities.search ? () => setAppTab("search")
                : capabilities.catalog.categories ? () => setAppTab("category")
                : undefined} />
          )}
          {cardsCount > 0 && (filterFailedIds.length > 0 || failed.length > 0) && <div role="status" className="mt-3 flex flex-wrap items-center gap-2 text-[13px] text-mut">
            <span>{filterFailedIds.length > 0
              ? favFilter === "all"
                ? tr("account.favoriteDetailsFailedToLoadCategory", filterFailedIds.length)
                : tr("account.favoritesFailedToLoadFilteredResults", filterFailedIds.length)
              : tr("account.itemsFailedToLoadLoadedItems", failed.length)}</span>
            <Button disabled={loading} onClick={() => setReload(n => n + 1)} className="px-3 text-primary">{tr("account.retryFailedItems")}</Button>
          </div>}
          {cardsCount > 0 && loading && <div className="flex justify-center py-3"><Loader label={tr("account.loadMoreContent")} /></div>}
          {(tab === "fav" ? favEntries.length > 0 : ids.length > 0) && <p role="status" className="mt-3 text-[12px] text-mut">{tr("account.showing", cardsCount, tab === "fav" ? favEntries.length : ids.length, tab === "fav" && isMultiSource ? (favSourceFilter === "all" ? tr("account.allSources") : (mergedBucketsById.get(favSourceFilter)?.displayName ?? tr("account.allSources"))) : user ? tr("account.accountRecords") : tr("account.localRecords"))}</p>}
          {hasMore && <div ref={sentinelRef} className="h-4" aria-hidden="true" />}
        </div>

        {isMobile && <div className="shrink-0 text-center text-[12px] text-dim mt-5">{tr("account.hghubxClient", APP_VERSION, platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "harmony" ? "HarmonyOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows")}</div>}
        </div>
        </div>
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="tab" active={active && !filterMenuOpen && !removeOpen && !clearHistoryOpen && !logoutOpen && !scanOpen && !blockedPrompt} />
      {isMobile && (
        <Sheet open={filterMenuOpen && tab === "fav" && !favoriteStateUnknown && favKind === "video" && (isMultiSource ? allVideoFavoritesTotal > 0 : favs.length > 0)} onClose={() => setFilterMenuOpen(false)} label={tr("account.favoriteFilters")}>
          <div className="px-4 pt-2 pb-5" role="menu" aria-label={tr("account.favoriteFilters")} onKeyDownCapture={event => {
            const entries = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
            const index = entries.indexOf(document.activeElement as HTMLButtonElement);
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault(); event.stopPropagation();
              const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
                : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
              entries[next]?.focus();
            }
          }}>
            <div className="flex items-center justify-between gap-2 pb-3 mb-2 border-b border-[var(--ios-edge)]">
              <h2 className="text-[16px] font-bold text-on">{tr("account.favoriteFilters")}</h2>
            </div>
            <div className="flex items-center justify-between gap-3 py-1">
              <span className="text-[12.5px] font-semibold text-mut">{tr("account.watchStatus")}</span>
              <Button type="button" data-favorite-watch-filter-option="all" role="menuitemradio" aria-checked={favFilter === "all"}
                data-autofocus={favFilter === "all" || undefined}
                style={{ minHeight: 44 }}
                className={`min-h-11 px-3.5 rounded-full text-[13px] tabular-nums ${favFilter === "all" ? "bg-pc text-on-pc font-bold" : "bg-s3 text-mut font-semibold"}`}
                onClick={() => { setFavFilter("all"); setFailedIds([]); setSelectedIds([]); }}>
                {tr("account.any")} {favoriteFilterData.watchCounts.all}
              </Button>
            </div>
            <div className="mt-1 flex flex-col gap-1">
              {([
                ["watching", tr("account.unwatched"), favoriteFilterData.watchCounts.watching],
                ["watched", tr("account.caughtUp"), favoriteFilterData.watchCounts.watched],
              ] as const).map(([key, label, count]) => (
                <Button key={`sheet-watch-${key}`} data-favorite-watch-filter-option={key} role="menuitemradio" aria-checked={favFilter === key}
                  data-autofocus={favFilter === key || undefined}
                  style={{ minHeight: 44 }}
                  className={`w-full min-h-11 px-3 rounded-[12px] flex items-center justify-between gap-3 text-[14px] ${favFilter === key ? "bg-pc text-on-pc font-bold" : "bg-transparent text-on font-semibold"}`}
                  onClick={() => { setFavFilter(key); setFailedIds([]); setSelectedIds([]); }}>
                  <span>{label}</span>
                  <span className={`inline-flex items-center gap-1.5 tabular-nums text-[13px] ${favFilter === key ? "text-current" : "text-mut"}`}>
                    {favFilter === key && <ICheck size={14} strokeWidth={2.2} aria-hidden="true" />}
                    <span>{count}</span>
                  </span>
                </Button>
              ))}
            </div>
            <div className="flex items-center justify-between gap-3 mt-3 pt-3 pb-1 border-t border-[var(--ios-edge)]">
              <span className="text-[12.5px] font-semibold text-mut">{tr("account.releaseStatus")}</span>
              <Button type="button" data-favorite-series-filter-option="all" role="menuitemradio" aria-checked={favSeriesFilter === "all"}
                style={{ minHeight: 44 }}
                className={`min-h-11 px-3.5 rounded-full text-[13px] tabular-nums ${favSeriesFilter === "all" ? "bg-pc text-on-pc font-bold" : "bg-s3 text-mut font-semibold"}`}
                onClick={() => { setFavSeriesFilter("all"); setSelectedIds([]); }}>
                {tr("account.any")} {favoriteFilterData.seriesCounts.all}
              </Button>
            </div>
            <div className="mt-1 flex flex-col gap-1">
              {([
                ["ongoing", tr("account.ongoing"), favoriteFilterData.seriesCounts.ongoing],
                ["finished", tr("account.completed"), favoriteFilterData.seriesCounts.finished],
              ] as const).map(([key, label, count]) => (
                <Button key={`sheet-series-${key}`} data-favorite-series-filter-option={key} role="menuitemradio" aria-checked={favSeriesFilter === key}
                  style={{ minHeight: 44 }}
                  className={`w-full min-h-11 px-3 rounded-[12px] flex items-center justify-between gap-3 text-[14px] ${favSeriesFilter === key ? "bg-pc text-on-pc font-bold" : "bg-transparent text-on font-semibold"}`}
                  onClick={() => { setFavSeriesFilter(key); setSelectedIds([]); }}>
                  <span>{label}</span>
                  <span className={`inline-flex items-center gap-1.5 tabular-nums text-[13px] ${favSeriesFilter === key ? "text-current" : "text-mut"}`}>
                    {favSeriesFilter === key && <ICheck size={14} strokeWidth={2.2} aria-hidden="true" />}
                    <span>{count}</span>
                  </span>
                </Button>
              ))}
            </div>
            <Button variant="primary" style={{ minHeight: 44 }} onClick={() => setFilterMenuOpen(false)}
              className="mt-4 w-full min-h-11 rounded-(--r-ctl) px-4 text-[14px] font-semibold">
              {tr("common.done")}
            </Button>
          </div>
        </Sheet>
      )}
      <ConfirmDialog
        open={clearHistoryOpen}
        onClose={() => { if (!clearHistoryPending.current) setClearHistoryOpen(false); }}
        title={tr("account.clearWatchHistory")}
        body={
          <p className="text-[14px] text-mut">
            {tr("account.clearAllWatchHistoryEntriesFavorites", history.length)}
            {user && accountFeatures.history ? tr("account.bothCloudDataAndLocalCache") : tr("account.thisActionOnlyModifiesLocalRecords")}
          </p>
        }
        confirmLabel={clearingHistory ? tr("account.clearing") : tr("common.clearAll")}
        busy={clearingHistory}
        error={clearHistoryError}
        onConfirm={confirmClearHistory}
      />
      <ConfirmDialog
        open={removeOpen}
        onClose={() => { if (!removalPending.current) setRemoveOpen(false); }}
        title={tab === "history" ? tr("account.deleteSelectedWatchHistory") : tr("account.unfavoriteSelectedItems")}
        label={tr("account.batchRemove")}
        body={
          <p className="text-[14px] text-mut">
            {tab === "history"
              ? tr("account.deleteSelectedWatchHistoryItems", selectedCount)
              : tr("account.removeSelectedItemsFromFavoritesWatch", selectedCount)}
            {user && (tab === "history" ? accountFeatures.history : accountFeatures.favorites) ? tr("account.bothCloudDataAndLocalCache") : tr("account.thisActionOnlyModifiesLocalRecords")}
          </p>
        }
        confirmLabel={removing ? tr("account.removing") : tr("common.remove2")}
        busy={removing}
        error={removeError}
        onConfirm={confirmRemoveSelected}
      />
      <Modal open={!!blockedPrompt} onClose={() => { if (!removingBlocked) setBlockedPrompt(null); }} label={tr("account.contentBlocked")}>
        {blockedPrompt && (
          <div className="p-5">
            <h2 className="text-[18px] font-bold">{tr("account.contentMatchedBlockingRule")}</h2>
            <p className="mt-2 text-[14px] text-mut break-words">
              {tr("account.youCanAdjustBlockedTagsIn", blockedPrompt.reason, blockedPrompt.removableFav ? tr("account.orRemoveThisItemFromFavorites") : "")}
              {blockedPrompt.switchableCloud && blockedPrompt.sourceName && ` ${tr("account.unfavoriteBlockedCloudHint", blockedPrompt.sourceName)}`}
            </p>
            <div className="mt-4 flex flex-wrap gap-2.5">
              <Button variant="secondary" disabled={removingBlocked} onClick={() => setBlockedPrompt(null)} className="flex-1">{tr("common.close")}</Button>
              {blockedPrompt.switchableCloud && blockedPrompt.sourceId && blockedPrompt.sourceName && (
                <Button variant="secondary" disabled={removingBlocked} onClick={() => {
                  const sid = blockedPrompt.sourceId!;
                  const sname = blockedPrompt.sourceName!;
                  setRemovingBlocked(true);
                  void api.sourceActivate(sid)
                    .then((next) => {
                      if (mounted.current) {
                        setBlockedPrompt(null);
                        toast(tr("settings.enabled", sname), "ok");
                      }
                      notifySourceChanged(next);
                    })
                    .catch((e) => {
                      if (mounted.current) toast(e instanceof Error ? e.message : tr("account.failedToSwitchSourceForFavorite"), "info");
                    })
                    .finally(() => { if (mounted.current) setRemovingBlocked(false); });
                }} className="flex-1 rounded-(--r-ctl) px-3">
                  {tr("account.switchToSource", blockedPrompt.sourceName)}
                </Button>
              )}
              {blockedPrompt.removableFav && (
                <Button variant="danger" disabled={removingBlocked} onClick={() => {
                  const targetSourceId = blockedPrompt.sourceId;
                  const targetBucket = targetSourceId ? mergedBucketsById.get(targetSourceId) : undefined;
                  if (targetBucket && !targetBucket.active) {
                    const srcMeta = installedSources.find((s) => s.id === targetBucket.sourceId);
                    const ok = removeOtherSourceFavorite(targetBucket.sourceId, blockedPrompt.kind, blockedPrompt.id, sourceSessions[targetBucket.sourceId] ?? null, srcMeta?.origins);
                    if (mounted.current) {
                      setBlockedPrompt(null);
                      toast(ok ? tr("common.removedFromFavorites") : tr("account.actionFailed"), "info");
                    }
                    return;
                  }
                  setRemovingBlocked(true);
                  void setCollected(blockedPrompt.kind, blockedPrompt.id, false)
                    .then(() => { if (mounted.current) { setBlockedPrompt(null); toast(tr("common.removedFromFavorites"), "info"); } })
                    .catch(e => { if (mounted.current) toast(e instanceof Error ? e.message : tr("account.actionFailed"), "info"); })
                    .finally(() => { if (mounted.current) setRemovingBlocked(false); });
                }} className="flex-1 rounded-(--r-ctl) px-3">
                  {removingBlocked ? tr("account.processing") : tr("account.unfavorite")}
                </Button>
              )}
              <Button variant="primary" disabled={removingBlocked} onClick={() => {
                setBlockedPrompt(null);
                push({ kind: "settings", section: "content" });
              }} className="w-full rounded-(--r-ctl) min-h-11 px-4 font-semibold">{tr("common.manageBlockedTags")}</Button>
            </div>
          </div>
        )}
      </Modal>
      <ConfirmDialog
        open={logoutOpen}
        onClose={() => { if (!logoutPending.current) setLogoutOpen(false); }}
        title={tr("account.signOut2")}
        body={<p className="text-[14px] text-mut">{tr("account.signOutOfCurrentAccountAccount")}</p>}
        confirmLabel={logoutBusy ? tr("account.signingOut") : tr("account.signOut")}
        busy={logoutBusy}
        error={logoutError}
        onConfirm={confirmLogout}
      />
      {libraryOpen && active && <Suspense fallback={<Loader label={tr("common.loading")} />}>
        <LibraryDialog key={accountGeneration()} onClose={() => setLibraryOpen(false)} />
      </Suspense>}
      {isMobile && scanOpen && (
        <Suspense fallback={null}>
          <TvQrSyncModal
            open={scanOpen}
            initialView="scan"
            onClose={() => setScanOpen(false)}
            onLanTarget={(raw) => {
              setScanOpen(false);
              window.dispatchEvent(new CustomEvent("hg:open-lan-interconnect", { detail: { initialTarget: raw } }));
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

function FavoriteSyncState({ wide }: { wide: boolean }) {
  return <>
    <div role="status" aria-live="polite" aria-label={tr("account.syncingFavorites")}
      className="mb-4 flex items-center justify-center gap-2.5 text-[13px] text-mut">
      <span aria-hidden="true" className="ios-loader w-5 h-5" />
      <span>{tr("account.syncingFavoritesPending")}</span>
    </div>
    <PosterGridSkeleton count={isMobile ? 4 : 10} wide={wide} />
  </>;
}
