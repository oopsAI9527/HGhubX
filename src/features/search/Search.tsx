import { Button, Form, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { api, fmt, isMobile } from "../../shared/api/api";
import { isPostCard, isPostsOnlyCapabilities, shouldDefaultSearchToPosts } from "../../shared/api/cardKind";
import { isSiteAccessError } from "../../shared/api/errorFormat";
import type { HotSearchVideo, Post, RankItem, VideoCard } from "../../shared/api/types";
import { buildCardOpenPage } from "../../shared/model/cardOpen";
import { useAccountScope, useNavigationActions, useNavigationStack, useSearchHistory, useSourceState, useToast } from "../../shared/model/store";
import { blockReason as evaluateBlockReason, useContentPreferences } from "../../shared/model/contentPreferences";
import { groupIdsOf, organizationEntry } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { readRecentSourceIds, RECENT_SOURCES_CHANGED_EVENT, STORAGE_KEYS } from "../../shared/storage/storage";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { cardEpisodeLabel } from "../../shared/lib/episodeDisplay";
import { MediaCard, Masonry, RankRow, VirtualMediaGrid, type RankRowItem } from "../../shared/ui/cards";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { Empty, PosterGridSkeleton } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { useSearchResults } from "./useSearchResults";
import {
  resolveCrossSearchTargets,
  useCrossSourceSearch,
  type CrossSearchPostItem,
  type CrossSearchScope,
  type CrossSearchVideoItem,
} from "./useCrossSourceSearch";
import { useRankings, type RankKind } from "./useRankings";
import { SearchTags } from "./SearchTags";
import { SearchAuthors } from "../authors/SearchAuthors";
import { SearchHistory } from "./SearchHistory";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { IBack, IChevR, IClose, IFireF, IPlayF, IRefresh, ISearch, ITrophy } from "../../shared/ui/icons";
import { tr, N_ } from "../../shared/i18n";

const SEARCH_COUNT_SENTINEL = "\x1e__HG_COUNT__\x1e";
function renderSearchLoadedSummary(keyword: string, count: number, total: number | null, kindLabel: string) {
  const countText = `${count}${total !== null ? ` / ${total}` : ""}`;
  const template = tr("search.loadedSummary", keyword, SEARCH_COUNT_SENTINEL, kindLabel);
  const parts = template.split(SEARCH_COUNT_SENTINEL);
  if (parts.length !== 2) return tr("search.loadedSummary", keyword, countText, kindLabel);
  return <>{parts[0]}<span className="text-primary font-bold tabular-nums">{countText}</span>{parts[1]}</>;
}

const getSearchPostKey = (post: Post) => post.id;
const getCrossVideoKey = (item: CrossSearchVideoItem) => item.key;
const getCrossPostKey = (item: CrossSearchPostItem) => item.key;
const BROWSER_SEARCH_STAY_MS = 450;

export default function Search({ active, wide }: { active: boolean; wide: boolean }) {
  const { push, activateSourceAndPush } = useNavigationActions();
  const toast = useToast();
  const handleOpenPost = useCallback((id: number) => push({ kind: "post", id }), [push]);
  const renderSearchPostCard = useCallback((post: Post) => (
    <MediaCard itemId={post.id} title={post.title} cover={post.cover} coverFallbacks={post.cover_fallbacks} coverRole="post" subtitle={tr("common.views", fmt(post.hot))} onOpenId={handleOpenPost} />
  ), [handleOpenPost]);
  const { searchHist, addSearch, removeSearch, clearSearchHist } = useSearchHistory();
  const { lineEpoch, capabilities, activeSource, sourceState, sourceStateStatus } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const { preferences } = useContentPreferences();
  const organization = useSourceOrganization();
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSourceIds());
  const [searchScope, setSearchScope] = useState<CrossSearchScope>("current");
  const [resultSourceFilter, setResultSourceFilter] = useState<string>("all");
  const crossSearch = useCrossSourceSearch();
  const switchingSearchRef = useRef(false);
  useEffect(() => {
    const refresh = () => setRecentIds(readRecentSourceIds());
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.recentSources || event.key === null) refresh();
    };
    window.addEventListener(RECENT_SOURCES_CHANGED_EVENT, refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(RECENT_SOURCES_CHANGED_EVENT, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const installedSources = useMemo(
    () => (sourceState && sourceState !== "unsupported" ? sourceState.sources : []),
    [sourceState],
  );
  const searchableNonArchived = useMemo(
    () => installedSources.filter((src) => src.capabilities.search && (src.id === activeSource?.id || !organizationEntry(organization, src.id).archived)),
    [installedSources, organization, activeSource?.id],
  );
  const scopeOptions = useMemo(() => {
    if (searchableNonArchived.length < 2) return [];
    const options: { value: CrossSearchScope; label: string }[] = [
      { value: "current", label: tr("search.scopeCurrentSource") },
      { value: "frequent", label: tr("search.scopeFrequentSources") },
    ];
    let pinnedCount = 0;
    const groupCounts = new Map<string, number>();
    for (const src of searchableNonArchived) {
      const entry = organizationEntry(organization, src.id);
      if (entry.pinned) pinnedCount++;
      for (const id of groupIdsOf(entry)) {
        groupCounts.set(id, (groupCounts.get(id) ?? 0) + 1);
      }
    }
    if (pinnedCount >= 2) {
      options.push({ value: "pinned", label: tr("search.scopePinnedSources") });
    }
    for (const group of organization.groups) {
      if ((groupCounts.get(group.id) ?? 0) >= 2) {
        options.push({ value: group.id, label: group.name });
      }
    }
    return options;
  }, [searchableNonArchived, organization]);
  const effectiveSearchScope: CrossSearchScope =
    scopeOptions.some((opt) => opt.value === searchScope) ? searchScope : "current";
  const isCrossMode = effectiveSearchScope !== "current";
  const postsOnlySource = isPostsOnlyCapabilities(capabilities);
  const defaultTab: "video" | "post" = shouldDefaultSearchToPosts(capabilities, activeSource) ? "post" : "video";
  const hasAnyCrossPostSource = useMemo(
    () => searchableNonArchived.some((src) => src.capabilities.posts),
    [searchableNonArchived],
  );
  const canSwitchResultType = isCrossMode ? hasAnyCrossPostSource : (capabilities.posts && !postsOnlySource);
  const sourceIdentity = activeSource ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}` : "";
  const prevSourceIdentityRef = useRef(sourceIdentity);
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [tab, setTab] = useState<"video" | "post">(() => defaultTab);
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const handleSearchScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 4;
    if (scrolledRef.current !== next) {
      scrolledRef.current = next;
      setScrolled(next);
    }
  }, []);
  const results = useSearchResults();
  const { result, request, loading, error: err } = results;
  const items = result?.kind === "video" ? result.items as VideoCard[] : [];
  const posts = result?.kind === "post" ? result.items as Post[] : [];
  const count = result?.items.length ?? 0;
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const resetSearchRef = useRef<(focus?: boolean) => void>(() => {});
  const deferDiscovery = activeSource?.networkMode === "browser";
  const accountRevision = accountGeneration();
  const hotScope = JSON.stringify([
    activeSource?.id, activeSource?.version, activeSource?.installedAt, lineEpoch, accountScope, accountRevision,
  ]);
  // A dedicated token prevents a previous visit from enabling auto-load on rapid return.
  const discoveryVisit = useMemo(() => ({}), [active, submitted, deferDiscovery, hotScope]);
  const [settledDiscoveryVisit, setSettledDiscoveryVisit] = useState<object | null>(null);
  const waitingForSource = sourceStateStatus === "loading";
  const discoveryScheduled = deferDiscovery && active && !submitted && settledDiscoveryVisit !== discoveryVisit;
  const discoveryActive = active && !submitted && !discoveryScheduled && !waitingForSource;
  const discoveryTimerRef = useRef<number | undefined>(undefined);
  const cancelDiscoveryTimer = useCallback(() => {
    window.clearTimeout(discoveryTimerRef.current);
    discoveryTimerRef.current = undefined;
  }, []);
  useEffect(() => {
    if (!deferDiscovery || !active || submitted) return;
    discoveryTimerRef.current = window.setTimeout(() => {
      discoveryTimerRef.current = undefined;
      if (accountGeneration() === accountRevision) setSettledDiscoveryVisit(discoveryVisit);
    }, BROWSER_SEARCH_STAY_MS);
    return cancelDiscoveryTimer;
  }, [active, submitted, deferDiscovery, discoveryVisit, accountGeneration, accountRevision, cancelDiscoveryTimer]);
  const [hotVideos, setHotVideos] = useState<HotSearchVideo[]>([]);
  const [hotLoading, setHotLoading] = useState(false);
  const [hotError, setHotError] = useState<string | null>(null);
  const [hotTagState, setHotTagState] = useState<{
    scope: string;
    tags: Record<number, readonly string[]>;
    failed: number[];
    retry: number;
  }>({ scope: hotScope, tags: {}, failed: [], retry: 0 });
  const hotBusy = useRef(false);
  const hotSeq = useRef(0);
  const hotScopeRef = useRef(hotScope);
  hotScopeRef.current = hotScope;
  const hotLoadedScope = useRef(hotScope);
  const hotNeedsVerification = useRef(false);
  const hotLoadedAt = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
  useEffect(() => {
    const reset = () => resetSearchRef.current(false);
    window.addEventListener("hg:search-reset", reset);
    return () => window.removeEventListener("hg:search-reset", reset);
  }, []);

  /* 移动端进入搜索页不自动聚焦：iOS 会立刻弹键盘遮住内容（#20）。
     桌面端没有软键盘，聚焦便于直接打字。 */
  useEffect(() => {
    if (active && !isMobile) inputRef.current?.focus();
  }, [active]);

  const refreshHot = useCallback(async () => {
    if (hotBusy.current || hotScopeRef.current !== hotScope || accountGeneration() !== accountRevision) return;
    const seq = ++hotSeq.current;
    const reqScope = hotScope;
    hotNeedsVerification.current = false;
    hotBusy.current = true;
    setHotLoading(true);
    setHotError(null);
    try {
      const res = await api.searchHot();
      if (!aliveRef.current || seq !== hotSeq.current || reqScope !== hotScopeRef.current || accountGeneration() !== accountRevision) return;
      setHotVideos(res.items);
      hotLoadedAt.current = Date.now();
    } catch (e) {
      if (!aliveRef.current || seq !== hotSeq.current || reqScope !== hotScopeRef.current || accountGeneration() !== accountRevision) return;
      hotNeedsVerification.current = isSiteAccessError(e);
      setHotError(e instanceof Error ? e.message : tr("search.failedToLoadTrendingSearchesPlease"));
    } finally {
      if (seq === hotSeq.current) {
        hotBusy.current = false;
        if (aliveRef.current) setHotLoading(false);
      }
    }
  }, [hotScope, accountGeneration, accountRevision]);
  useEffect(() => {
    const scopeChanged = hotLoadedScope.current !== hotScope;
    if (scopeChanged) {
      hotLoadedScope.current = hotScope;
      hotLoadedAt.current = 0;
      hotSeq.current++;
      hotBusy.current = false;
      hotNeedsVerification.current = false;
      setHotLoading(false);
      setHotVideos([]);
      setHotError(null);
    }
    if (!capabilities.catalog.rankings) return;
    // Covering and uncovering Search should not retry an uncompleted verification.
    if (discoveryActive && !hotNeedsVerification.current
      && Date.now() - hotLoadedAt.current > 60_000) void refreshHot();
  }, [discoveryActive, hotScope, capabilities.catalog.rankings, refreshHot]);

  useEffect(() => {
    const sourceChanged = prevSourceIdentityRef.current !== sourceIdentity;
    if (sourceChanged) {
      prevSourceIdentityRef.current = sourceIdentity;
      if (!submitted) {
        setTab(isCrossMode ? "video" : defaultTab);
        return;
      }
    }
    if (!isCrossMode && postsOnlySource && tab !== "post") {
      setTab("post");
    } else if (!isCrossMode && !capabilities.posts && tab === "post") {
      setTab("video");
    } else if (isCrossMode && !hasAnyCrossPostSource && tab === "post") {
      setTab("video");
    }
  }, [sourceIdentity, submitted, isCrossMode, defaultTab, postsOnlySource, capabilities.posts, hasAnyCrossPostSource, tab]);

  const changeTab = (next: "video" | "post") => {
    if (next === tab) return;
    if (!isCrossMode && postsOnlySource && next === "video") return;
    if (next === "post" && !(isCrossMode ? hasAnyCrossPostSource : capabilities.posts)) return;
    setTab(next);
    setResultSourceFilter("all");
    if (!submitted) return;
    if (isCrossMode) {
      const targets = resolveCrossSearchTargets(effectiveSearchScope, installedSources, activeSource?.id, organization, recentIds, next);
      crossSearch.search(submitted, next, targets);
    } else {
      results.search(submitted, next, true);
    }
  };

  const selectSearchScope = (nextScope: CrossSearchScope) => {
    const nextTab: "video" | "post" = nextScope === "current"
      ? (postsOnlySource ? "post" : !capabilities.posts ? "video" : tab)
      : (hasAnyCrossPostSource ? tab : "video");
    setSearchScope(nextScope);
    if (nextTab !== tab) setTab(nextTab);
    setResultSourceFilter("all");
    if (!submitted) return;
    if (nextScope === "current") {
      crossSearch.clear();
      results.search(submitted, nextTab, true);
    } else {
      const targets = resolveCrossSearchTargets(nextScope, installedSources, activeSource?.id, organization, recentIds, nextTab);
      crossSearch.search(submitted, nextTab, targets);
    }
  };

  const submit = (keyword: string) => {
    const k = keyword.trim();
    if (!k) return;
    cancelDiscoveryTimer();
    setQ(k);
    setSubmitted(k);
    setResultSourceFilter("all");
    addSearch(k);
    if (isCrossMode) {
      const targets = resolveCrossSearchTargets(effectiveSearchScope, installedSources, activeSource?.id, organization, recentIds, tab);
      crossSearch.search(k, tab, targets);
    } else {
      crossSearch.clear();
      results.search(k, tab);
    }
  };

  const resetSearch = (focus = true) => {
    results.clear();
    crossSearch.clear();
    setQ("");
    setSubmitted("");
    setResultSourceFilter("all");
    setTab(isCrossMode ? "video" : defaultTab);
    if (focus) inputRef.current?.focus();
    else inputRef.current?.blur();
    scrollRef.current?.scrollTo({ top: 0 });
  };
  resetSearchRef.current = resetSearch;

  const querying = submitted.length > 0;
  const tabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollRef,
    tabIndex: querying && canSwitchResultType && tab === "post" ? 1 : 0,
    tabCount: querying && canSwitchResultType ? 2 : 1,
    onTabChange: index => { if (canSwitchResultType) changeTab(index === 0 ? "video" : "post"); },
  });
  const currentHotTags = hotTagState.scope === hotScope ? hotTagState.tags : {};
  const currentHotFailed = hotTagState.scope === hotScope ? hotTagState.failed : [];
  const hotFailedSet = new Set(currentHotFailed);
  const missingHotIds = filtering
    ? hotVideos.map(v => v.video_id).filter(id => !(id in currentHotTags) && !hotFailedSet.has(id))
    : [];
  const missingHotKey = missingHotIds.join(",");
  const hotTagPending = filtering && missingHotIds.length > 0;

  /* 热搜榜不含标签；仅在开启屏蔽规则时按当前线路并发补查详情标签，未核验前不提前展示。 */
  useEffect(() => {
    if (!discoveryActive || !filtering || !missingHotIds.length) return;
    let cancelled = false;
    const reqScope = hotScope;
    const queue = [...missingHotIds];
    const loaded: Record<number, readonly string[]> = {};
    const failed: number[] = [];
    const worker = async () => {
      while (!cancelled && hotScopeRef.current === reqScope && accountGeneration() === accountRevision && queue.length > 0) {
        const id = queue.shift()!;
        try {
          const detail = await api.video(id);
          if (detail && typeof detail === "object") loaded[id] = Array.isArray(detail.tags) ? detail.tags : [];
          else failed.push(id);
        } catch {
          failed.push(id);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker())).then(() => {
      if (cancelled || !aliveRef.current || hotScopeRef.current !== reqScope) return;
      setHotTagState(prev => {
        const baseTags = prev.scope === reqScope ? prev.tags : {};
        const baseFailed = prev.scope === reqScope ? prev.failed : [];
        const nextTags = { ...baseTags, ...loaded };
        const nextFailed = [...new Set([...baseFailed.filter(id => !(id in nextTags)), ...failed])];
        return { scope: reqScope, tags: nextTags, failed: nextFailed, retry: prev.retry };
      });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [discoveryActive, filtering, hotScope, missingHotKey, hotTagState.retry, accountGeneration, accountRevision]);

  const verifiedHotVideos = filtering
    ? hotVideos.filter(v => v.video_id in currentHotTags).map(v => ({ ...v, tags: currentHotTags[v.video_id] }))
    : hotVideos.map(v => ({ ...v, tags: undefined as readonly string[] | undefined }));

  const renderHotList = (list: typeof verifiedHotVideos) => list.length > 0 ? (
    <ol className="ios-search-hot-grid mt-2.5" aria-busy={hotLoading || hotTagPending}>
      {list.map((video, i) => (
        <li key={video.video_id} className="min-w-0">
          <Button aria-label={tr("search.play", video.title)} title={video.title} className="ios-search-hot-item"
            onClick={() => push({ kind: "feed", videoIds: list.map(item => item.video_id), index: i, title: tr("search.trendingSearches") })}>
            <span aria-hidden="true" className={`ios-search-hot-rank ${i < 3 ? "text-primary" : "text-mut"}`}>{String(i + 1).padStart(2, "0")}</span>
            <span className="ios-search-hot-title">{video.title}</span>
            {video.plays && <span className="ios-search-hot-plays"><IPlayF size={9} />{video.plays}</span>}
            <IChevR size={14} className="ios-search-hot-arrow text-mut" />
          </Button>
        </li>
      ))}
    </ol>
  ) : null;

  const crossVisibleVideos = useMemo(() => {
    if (!isCrossMode) return [];
    return crossSearch.state.videos.filter((item) =>
      (resultSourceFilter === "all" || item.sourceId === resultSourceFilter)
      && !evaluateBlockReason(item.video.tags, preferences),
    );
  }, [isCrossMode, crossSearch.state.videos, resultSourceFilter, preferences]);
  const crossVisiblePosts = useMemo(() => {
    if (!isCrossMode) return [];
    return crossSearch.state.posts.filter((item) =>
      (resultSourceFilter === "all" || item.sourceId === resultSourceFilter)
      && !evaluateBlockReason(item.post.tags, preferences),
    );
  }, [isCrossMode, crossSearch.state.posts, resultSourceFilter, preferences]);
  const crossCount = tab === "post" ? crossVisiblePosts.length : crossVisibleVideos.length;
  const crossStateRef = useRef({ crossVisibleVideos, crossVisiblePosts, activeSourceId: activeSource?.id, submitted });
  crossStateRef.current = { crossVisibleVideos, crossVisiblePosts, activeSourceId: activeSource?.id, submitted };
  const handleOpenCrossVideoKey = useCallback((key: string) => {
    const cur = crossStateRef.current;
    const item = cur.crossVisibleVideos.find((row) => row.key === key);
    if (!item) return;
    let page: { kind: "post"; id: number } | { kind: "feed"; videoIds: number[]; index: number; title: string };
    if (isPostCard(item.video)) {
      page = { kind: "post" as const, id: item.video.id };
    } else {
      const sameSourceIds = cur.crossVisibleVideos
        .filter((row) => row.sourceId === item.sourceId && !isPostCard(row.video))
        .map((row) => row.video.id);
      const index = Math.max(0, sameSourceIds.indexOf(item.video.id));
      page = { kind: "feed" as const, videoIds: sameSourceIds, index, title: tr("common.searchWithValue", cur.submitted) };
    }
    if (item.sourceId === cur.activeSourceId) {
      push(page);
      return;
    }
    if (switchingSearchRef.current) return;
    switchingSearchRef.current = true;
    void activateSourceAndPush(item.sourceId, page)
      .then(() => toast(tr("account.switchedSourceForPlayback", item.sourceName), "info"))
      .catch((error) => toast(error instanceof Error ? error.message : tr("account.failedToSwitchSourceForFavorite"), "info"))
      .finally(() => { switchingSearchRef.current = false; });
  }, [push, activateSourceAndPush, toast]);
  const handleOpenCrossPostKey = useCallback((key: string) => {
    const cur = crossStateRef.current;
    const item = cur.crossVisiblePosts.find((row) => row.key === key);
    if (!item) return;
    const page = { kind: "post" as const, id: item.post.id };
    if (item.sourceId === cur.activeSourceId) {
      push(page);
      return;
    }
    if (switchingSearchRef.current) return;
    switchingSearchRef.current = true;
    void activateSourceAndPush(item.sourceId, page)
      .then(() => toast(tr("account.switchedSourceForPlayback", item.sourceName), "info"))
      .catch((error) => toast(error instanceof Error ? error.message : tr("account.failedToSwitchSourceForFavorite"), "info"))
      .finally(() => { switchingSearchRef.current = false; });
  }, [push, activateSourceAndPush, toast]);
  const renderCrossVideoCard = useCallback((item: CrossSearchVideoItem) => {
    if (isPostCard(item.video)) {
      return (
        <MediaCard
          itemKey={item.key}
          coverSourceId={item.sourceId}
          sourceTag={resultSourceFilter === "all" ? item.sourceName : undefined}
          title={item.video.title}
          cover={item.video.cover}
          coverFallbacks={item.video.cover_fallbacks}
          coverRole="post"
          badge={tr("common.posts")}
          subtitle={item.video.tags?.slice(0, 2).join(" · ") || tr("common.views", fmt(item.video.hot))}
          onOpenKey={handleOpenCrossVideoKey}
        />
      );
    }
    return (
      <MediaCard
        itemKey={item.key}
        coverSourceId={item.sourceId}
        sourceTag={resultSourceFilter === "all" ? item.sourceName : undefined}
        title={item.video.title}
        cover={item.video.cover}
        coverFallbacks={item.video.cover_fallbacks}
        score={item.video.score}
        badge={cardEpisodeLabel(item.video)}
        subtitle={item.video.tags?.slice(0, 2).join(" · ")}
        onOpenKey={handleOpenCrossVideoKey}
      />
    );
  }, [resultSourceFilter, handleOpenCrossVideoKey]);
  const renderCrossPostCard = useCallback((item: CrossSearchPostItem) => (
    <MediaCard
      itemKey={item.key}
      coverSourceId={item.sourceId}
      sourceTag={resultSourceFilter === "all" ? item.sourceName : undefined}
      title={item.post.title}
      cover={item.post.cover}
      coverFallbacks={item.post.cover_fallbacks}
      coverRole="post"
      subtitle={tr("common.views", fmt(item.post.hot))}
      onOpenKey={handleOpenCrossPostKey}
    />
  ), [resultSourceFilter, handleOpenCrossPostKey]);

  const canAutoLoad = Boolean(
    !isCrossMode && active && submitted && result && result.keyword === submitted && result.kind === tab
    && result.page < result.pages && !loading && !err && !results.autoLoadPaused,
  );
  useAutoLoadMore({
    scrollRef,
    sentinelRef,
    enabled: canAutoLoad,
    watchKey: `${result?.page ?? 0}:${result?.pages ?? 0}:${count}`,
    onLoadMore: () => results.loadMore(),
    rootMargin: "300px",
  });

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
        <div className="flex items-center justify-between gap-3">
          <h1 className="ios-page-title">{tr("common.search")}</h1>
          {isMobile && <ActiveSourcePill />}
        </div>
        {/* 搜索栏 */}
        <div className="mt-3.5 flex items-center gap-2.5">
          <Form className="ios-search-form flex-1 min-w-0 flex items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); submit(q); }}>
            <ISearch size={17} className="text-mut shrink-0" />
            <Input aria-label={postsOnlySource && !isCrossMode ? tr("search.searchWithValue", tr("common.posts")) : capabilities.posts ? tr("search.searchVideosPostsTags") : tr("search.searchVideosTags")} ref={inputRef} value={q}
              onChange={(e) => {
                const next = e.target.value;
                setQ(next);
                if (!next && submitted) { setSubmitted(""); setResultSourceFilter("all"); results.clear(); crossSearch.clear(); }
              }}
              placeholder={postsOnlySource && !isCrossMode ? tr("search.searchWithValue", tr("common.posts")) : capabilities.posts ? tr("search.searchVideosPostsTags") : tr("search.searchVideosTags")}
              className={`flex-1 min-w-0 bg-transparent ${isMobile ? "text-[16px]" : "text-[16px] sm:text-[14px]"} text-on placeholder-dim outline-none`} />
            {(q || submitted) && <Button aria-label={tr("common.clearSearch")} type="button" onClick={() => resetSearch()} className="ios-icon-button ios-search-clear"><IClose size={16} /></Button>}
          </Form>
          {isMobile && capabilities.catalog.rankings && (
            <Button onClick={() => push({ kind: "ranks" })} aria-label={tr("app.rankings")}
              className="ios-icon-button ios-search-shortcut">
              <ITrophy size={19} />
            </Button>
          )}
        </div>
        {scopeOptions.length > 1 && (
          <div role="group" aria-label={tr("search.searchScope")} className="mt-2.5 flex items-center gap-1.5 scroll-x pb-0.5">
            {scopeOptions.map((opt) => (
              <Button
                key={opt.value}
                type="button"
                title={opt.label}
                aria-pressed={effectiveSearchScope === opt.value}
                onClick={() => selectSearchScope(opt.value)}
                className={
                  isMobile
                    ? "ios-filter-pill is-toolbar-action min-h-9 px-3.5 text-[12.5px] shrink-0 max-w-full"
                    : "ios-filter-pill !min-h-8 !px-3 !py-1 !text-[12px] shrink-0 max-w-full"
                }
              >
                <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{opt.label}</span>
              </Button>
            ))}
          </div>
        )}
      </div>

      <div ref={scrollRef} {...tabSwipe} style={{ touchAction: "pan-y" }} onScroll={handleSearchScroll} className={`flex-1 scroll-y pt-2 ${isMobile ? "pb-24" : "pb-8"}`}>
        {!querying ? (
          <>
            {capabilities.catalog.rankings && (
              <Surface role="region" aria-label={tr("search.trendingSearches")} className="mt-1 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-on/90"><IFireF size={15} className="text-primary" />{tr("search.trendingSearches")}</h2>
                  <Button onClick={() => void refreshHot()} disabled={hotLoading} aria-label={tr("search.refreshTrendingSearches")}
                    className="-mr-2 px-2 inline-flex items-center justify-end gap-1 text-[12px] text-mut pressable">
                    {hotLoading ? <Loader className="w-3 h-3" /> : <IRefresh size={12} />}{hotLoading ? tr("search.refreshing") : tr("common.refresh")}
                  </Button>
                </div>
                {hotError && <p role="status" className="mt-2 text-[12px] text-mut leading-relaxed">
                  {hotVideos.length > 0 ? tr("search.refreshFailedKeepingPreviousRankings") : tr("search.trendingSearchesUnavailable")}{hotError}
                </p>}
                {hotError && (
                  <ErrorRecoveryActions siteAccessOnly compact disabled={hotLoading} error={hotError}
                    onRetry={() => void refreshHot()} recoveryKey={hotScope} className="mt-2 justify-start" />
                )}
                {hotVideos.length > 0 ? (
                  filtering ? (
                    <>
                      {hotTagPending && !verifiedHotVideos.length && (
                        <p role="status" className="mt-3 text-[12px] text-mut">{tr("search.checkingTrendingItemsAgainstBlocked")}</p>
                      )}
                      {verifiedHotVideos.length > 0 && (
                        <FilteredContent items={verifiedHotVideos} scopeKey={hotScope} className="mt-3 mb-0 bg-s3/80">
                          {visible => renderHotList(visible)}
                        </FilteredContent>
                      )}
                      {!hotTagPending && currentHotFailed.length > 0 && (
                        <div role="status" className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px] text-mut">
                          <span>{tr("search.trendingItemsHeldBackDueTo", currentHotFailed.length)}</span>
                          <Button onClick={() => setHotTagState(prev => ({
                            scope: hotScope,
                            tags: prev.scope === hotScope ? prev.tags : {},
                            failed: [],
                            retry: prev.retry + 1,
                          }))} className="-mr-2 px-2 min-h-9 inline-flex items-center text-primary">{tr("search.retryVerification")}</Button>
                        </div>
                      )}
                    </>
                  ) : renderHotList(verifiedHotVideos)
                ) : !hotError && <p role="status" className="mt-3 text-[12px] text-mut">{hotLoading || waitingForSource || discoveryScheduled ? tr("common.loading") : tr("search.noTrendingVideos")}</p>}
              </Surface>
            )}

            {searchHist.length > 0 && (
              <Surface className="mt-4 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <SearchHistory items={searchHist} onPick={(h) => { setQ(h); submit(h); }} onRemove={removeSearch} onClear={clearSearchHist} />
              </Surface>
            )}

            {capabilities.catalog.tags && <SearchTags key={JSON.stringify([lineEpoch, accountScope])} active={discoveryActive} />}

            {capabilities.catalog.authors && <SearchAuthors key={lineEpoch} active={discoveryActive} />}
          </>
        ) : (
          <>
            {canSwitchResultType && (
              <SegmentedControl className={`mt-1 mb-3 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.searchResultType")} activeIndex={tab === "video" ? 0 : 1}>
                {([["video", tr("common.video")], ["post", tr("common.posts")]] as const).map(([k, label]) => (
                  <Button aria-pressed={tab === k} key={k} onClick={() => changeTab(k)}>{label}</Button>
                ))}
              </SegmentedControl>
            )}
            {isCrossMode ? (
              <>
                <div role="status" className="text-[12px] text-mut mb-2.5" aria-live="polite">
                  {crossSearch.state.loading
                    ? tr("search.crossSourceSearching", crossSearch.state.statuses.filter((s) => s.status !== "loading").length, crossSearch.state.statuses.length)
                    : tr("search.crossSourceSummary", crossCount, crossSearch.state.statuses.length)}
                </div>
                {crossSearch.state.statuses.length > 0 && (
                  <div role="group" aria-label={tr("account.filterBySource")} data-tab-swipe-ignore="" className="mb-3 flex items-center gap-1.5 scroll-x pb-0.5">
                    <Button
                      type="button"
                      aria-pressed={resultSourceFilter === "all"}
                      onClick={() => setResultSourceFilter("all")}
                      className={
                        isMobile
                          ? "ios-filter-pill is-toolbar-action min-h-9 px-3.5 text-[12.5px] shrink-0 whitespace-nowrap"
                          : "ios-filter-pill !min-h-8 !px-3 !py-1 !text-[12px] shrink-0 whitespace-nowrap"
                      }
                    >
                      {tr("account.allSourcesWithCount", tab === "post" ? crossSearch.state.posts.length : crossSearch.state.videos.length)}
                    </Button>
                    {crossSearch.state.statuses.map((st) => (
                      <Button
                        key={st.sourceId}
                        type="button"
                        aria-pressed={resultSourceFilter === st.sourceId}
                        onClick={() => {
                          if (st.status === "error") crossSearch.retrySource(st.sourceId);
                          else setResultSourceFilter((prev) => (prev === st.sourceId ? "all" : st.sourceId));
                        }}
                        className={
                          isMobile
                            ? "ios-filter-pill is-toolbar-action min-h-9 px-3.5 text-[12.5px] shrink-0 whitespace-nowrap"
                            : "ios-filter-pill !min-h-8 !px-3 !py-1 !text-[12px] shrink-0 whitespace-nowrap"
                        }
                      >
                        {st.status === "loading"
                          ? `${st.sourceName} · …`
                          : st.status === "error"
                            ? `${st.sourceName} · ${tr("common.retry")}`
                            : `${st.sourceName} (${st.count})`}
                      </Button>
                    ))}
                  </div>
                )}
                <section aria-label={tr("search.searchResults")} aria-busy={crossSearch.state.loading}>
                  {crossCount > 0 ? (
                    tab === "post" ? (
                      <VirtualMediaGrid
                        items={crossVisiblePosts}
                        wide={wide}
                        scopeKey={JSON.stringify(["cross-post", submitted, effectiveSearchScope, resultSourceFilter])}
                        getKey={getCrossPostKey}
                        renderItem={renderCrossPostCard}
                      />
                    ) : (
                      <VirtualMediaGrid
                        items={crossVisibleVideos}
                        wide={wide}
                        scopeKey={JSON.stringify(["cross-video", submitted, effectiveSearchScope, resultSourceFilter])}
                        getKey={getCrossVideoKey}
                        renderItem={renderCrossVideoCard}
                      />
                    )
                  ) : crossSearch.state.loading ? (
                    <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
                  ) : (
                    <Empty icon={<ISearch size={26} />} title={tr("search.noMatchingContentFound")} sub={tr("search.tryAnotherKeyword")} />
                  )}
                </section>
              </>
            ) : (
              <>
                <div role="status" className="text-[12px] text-mut mb-2.5" aria-live="polite">
                  {loading && <span className="block">{request?.page === 1 ? tr("search.searchingWithValue", submitted) : tr("search.loadingMore")}</span>}
                  {result && renderSearchLoadedSummary(result.keyword, count, result.total, result.kind === "post" ? tr("common.posts") : tr("common.video"))}
                </div>
                {err && (
                  <div role="alert" className="mb-3 space-y-2 text-[13px] text-danger">
                    <div className="flex flex-wrap items-center gap-2">
                      <span>{tr("search.failedSummary", submitted, request?.page && request.page > 1 ? tr("account.failedToLoadMore") : tr("search.searchFailed"), err)}</span>
                      <Button onClick={results.retry} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
                    </div>
                    <ErrorRecoveryActions variant="surface" siteAccessOnly={count > 0} compact disabled={loading}
                      error={err} onRetry={results.retry} recoveryKey={JSON.stringify([submitted, tab, request?.page])}
                      className="justify-start" />
                  </div>
                )}
                <section aria-label={tr("search.searchResults")} aria-busy={loading}>
                  {result && count > 0 ? <>
                    {result.kind === "video" ? (
                      <Masonry videos={items} scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])} wide={wide} onOpen={(v, visible) => push(buildCardOpenPage(v, visible, tr("common.searchWithValue", result.keyword)))} />
                    ) : (
                      <FilteredContent items={posts} scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])}>{visible => (
                        <VirtualMediaGrid
                          items={visible}
                          wide={wide}
                          scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])}
                          getKey={getSearchPostKey}
                          renderItem={renderSearchPostCard}
                        />
                      )}</FilteredContent>
                    )}
                    <div ref={sentinelRef} className="h-6" aria-hidden="true" />
                    <div className="flex justify-center py-4">
                      {loading ? <Loader label={tr("search.updatingSearchResults")} className="w-6 h-6" />
                        : !err && result.keyword === submitted && (result.page < result.pages ? (
                          results.autoLoadPaused && <Button variant="secondary" onClick={() => results.loadMore(true)} className="text-[13px]">{tr("common.loadMore")}</Button>
                        ) : <span className="text-[12px] text-dim">{tr("category.youveReachedTheEnd")}</span>)}
                    </div>
                  </> : loading ? (
                    <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
                  ) : !err && (
                    <Empty icon={<ISearch size={26} />} title={tr("search.noMatchingContentFound")} sub={tr("search.tryAnotherKeyword")}
                      action={capabilities.catalog.rankings ? tr("search.viewRankings") : undefined}
                      onAction={capabilities.catalog.rankings ? () => push({ kind: "ranks" }) : undefined} />
                  )}
                </section>
              </>
            )}
          </>
        )}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="tab" active={active && querying && (isCrossMode ? crossCount : count) > 0} />
    </div>
  );
}

/* ================= 排行榜 ================= */
const RANK_TABS = [
  { k: "hot", label: N_("search.topHits") },
  { k: "recommend", label: N_("search.recommended") },
  { k: "potential", label: N_("search.rising") },
] as const;

const RankGrid = memo(function RankGrid({ visible, metricMax, title, push }: {
  visible: RankItem[];
  metricMax: number;
  title: string;
  push: ReturnType<typeof useNavigationStack>["push"];
}) {
  const latestRef = useRef({ visible, title, push });
  latestRef.current = { visible, title, push };
  const handleOpenRank = useCallback((it: RankRowItem) => {
    const { visible: list, title: feedTitle, push: navPush } = latestRef.current;
    navPush({
      kind: "feed",
      videoIds: list.map((x) => x.video_id),
      index: list.findIndex((x) => x.video_id === it.video_id),
      title: feedTitle,
    });
  }, []);
  return (
    <div className="ios-rank-grid">
      {visible.map((it, index) => (
        <RankRow key={`${it.video_id}-${it.rank}`} item={it} metricMax={metricMax} priority={index < 4} onOpenRank={handleOpenRank} />
      ))}
    </div>
  );
});

export function RankPage({ active, onBack, wide }: { active: boolean; onBack: () => void; wide: boolean }) {
  const { push, stack } = useNavigationStack();
  const { lineEpoch, activeSource, sourceStateStatus } = useSourceState();
  const { accountScope, accountGeneration } = useAccountScope();
  const rankScope = sourceStateStatus === "loading" ? null : JSON.stringify([
    activeSource?.id, activeSource?.version, activeSource?.installedAt, accountScope, accountGeneration(), lineEpoch,
  ]);
  const showBack = isMobile || stack.length > 1;
  const [tab, setTab] = useState<RankKind>("hot");
  const [scrolled, setScrolled] = useState(false);
  const rankScrolledRef = useRef(false);
  const handleRankScroll = useCallback((e: UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop > 4;
    if (rankScrolledRef.current !== next) {
      rankScrolledRef.current = next;
      setScrolled(next);
    }
  }, []);
  const pageRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { state: { items, loading, error: err }, refresh } = useRankings(rankScope, tab, active);
  const max = items.reduce((value, item) => Math.max(value, item.metric_value || 0), 1);
  const meta = RANK_TABS.find((t) => t.k === tab)!;
  const tabIndex = RANK_TABS.findIndex(item => item.k === tab);
  const rankSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: pageRef,
    tabIndex,
    tabCount: RANK_TABS.length,
    onTabChange: index => setTab(RANK_TABS[index].k),
    ignoreSelector: "input, textarea, select, [role=dialog], [data-tab-swipe-ignore], [data-rank-swipe-ignore]",
  });

  return (
    <div ref={pageRef} {...rankSwipe} style={{ touchAction: "pan-y" }}
      className="ios-page is-rank-page absolute inset-0 bg-bg flex flex-col">
      {showBack ? (
        <div className="ios-subpage-header shrink-0 relative overflow-hidden" style={{ paddingTop: "var(--sat, 0px)" }}>
          <div className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(90% 120% at 100% 0%, var(--p-pc) 0%, transparent 60%)", opacity: 0.32 }} />
          <div className="ios-subpage-inner relative">
            <div className="ios-subpage-bar">
              <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
              <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><ITrophy size={19} /></span>
              <div className="flex-1 min-w-0">
                <h1 className="text-[17px] font-bold text-on leading-tight">{tr("app.rankings")}</h1>
                <div className="text-[12px] text-mut leading-tight mt-0.5">{tr(meta.label)}{items.length ? ` · TOP ${items.length}` : ""}</div>
              </div>
              <Button aria-label={tr("search.refreshRankings")} disabled={loading} onClick={refresh} className="ios-nav-btn">
                {loading ? <Loader label={tr("search.updatingRankings")} className="w-4 h-4" /> : <IRefresh size={18} />}
              </Button>
            </div>
            <SegmentedControl className={`mb-3 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.rankingType")} activeIndex={tabIndex}>
              {RANK_TABS.map((t) => (
                <Button aria-pressed={tab === t.k} key={t.k} onClick={() => setTab(t.k)}>{tr(t.label)}</Button>
              ))}
            </SegmentedControl>
          </div>
        </div>
      ) : (
        <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className="flex items-center justify-between gap-3">
            <h1 className="ios-page-title text-on">{tr("app.rankings")}</h1>
            <Button aria-label={tr("search.refreshRankings")} disabled={loading} onClick={refresh} className="ios-nav-btn">
              {loading ? <Loader label={tr("search.updatingRankings")} className="w-4 h-4" /> : <IRefresh size={18} />}
            </Button>
          </div>
          <SegmentedControl className={`mt-3.5 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.rankingType")} activeIndex={tabIndex}>
            {RANK_TABS.map((t) => (
              <Button aria-pressed={tab === t.k} key={t.k} onClick={() => setTab(t.k)}>{tr(t.label)}</Button>
            ))}
          </SegmentedControl>
        </div>
      )}

      <div ref={scrollRef} onScroll={handleRankScroll} className="flex-1 scroll-y pt-3.5 pb-8">
        {err && (
          <div role="alert" className="mb-3 space-y-2 text-[13px] text-danger">
            <div className="flex flex-wrap items-center gap-2">
              <span>{tr("search.failedToLoadRankings", err, items.length > 0 ? tr("search.previousRankingsRetained") : "")}</span>
              <Button onClick={refresh} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
            </div>
            <ErrorRecoveryActions variant="surface" siteAccessOnly={items.length > 0} compact disabled={loading}
              error={err} onRetry={refresh} recoveryKey={tab} className="justify-start" />
          </div>
        )}
        <section aria-label={tr(meta.label)} aria-busy={loading}>
          {items.length > 0 ? <>
            {loading && <p role="status" className="text-[12px] text-mut mb-2">{tr("search.refreshingShowingPreviousRankings")}</p>}
            <FilteredContent items={items} scopeKey={`${rankScope}:${tab}`}>{visible => (
              <RankGrid visible={visible} metricMax={max} title={tr(meta.label)} push={push} />
            )}</FilteredContent>
          </> : loading ? (
            <div className="flex justify-center py-12"><Loader label={tr("search.loadingRankings")} className="w-8 h-8" /></div>
          ) : !err && (
            <Empty icon={<ITrophy size={26} />} title={tr("search.rankingsAreCurrentlyEmpty")} action={tr("common.refresh")} onAction={refresh} />
          )}
        </section>
        {wide && <div className="h-2" />}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" />
    </div>
  );
}
