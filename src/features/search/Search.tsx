import { Button, Form, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { Sheet } from "../../shared/ui/ios/overlays";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from "react";
import { api, fmt, isMobile } from "../../shared/api/api";
import { isPostCard, isPostsOnlyCapabilities, shouldDefaultSearchToPosts } from "../../shared/api/cardKind";
import { isSiteAccessError } from "../../shared/api/errorFormat";
import type { HotSearchVideo, Post, RankItem, VideoCard } from "../../shared/api/types";
import { buildCardOpenPage } from "../../shared/model/cardOpen";
import { useAccountScope, useNavigationActions, useNavigationStack, useSearchHistory, useSourceState, useToast } from "../../shared/model/store";
import {
  blurMobileSearchDockInput,
  clearMobileSearchDockRegistration,
  focusMobileSearchDockInput,
  syncMobileSearchDock,
  useMobileSearchDockHosted,
  type MobileSearchDockActions,
} from "../../shared/model/mobileSearchDock";
import { blockReason as evaluateBlockReason, useContentPreferences } from "../../shared/model/contentPreferences";
import { groupIdsOf, organizationEntry, sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import {
  readRecentSourceIds,
  readSearchScope,
  readSearchViewMode,
  RECENT_SOURCES_CHANGED_EVENT,
  STORAGE_KEYS,
  writeSearchScope,
  writeSearchViewMode,
  type CrossSearchViewMode,
} from "../../shared/storage/storage";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { cardEpisodeLabel } from "../../shared/lib/episodeDisplay";
import { MediaCard, Masonry, RankRow, VirtualMediaGrid, type RankRowItem } from "../../shared/ui/cards";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { DialogHeader, Empty, PosterGridSkeleton } from "../../shared/ui/ui";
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
import { CrossSourceResults } from "./CrossSourceResults";
import { useRankings, type RankKind } from "./useRankings";
import { SearchTags } from "./SearchTags";
import { SearchAuthors } from "../authors/SearchAuthors";
import { SearchHistory } from "./SearchHistory";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { IBack, ICheck, IChevR, IClose, IFilter, IFireF, ILayers, IPin, IPlayF, IRefresh, ISearch, ITag, ITrophy } from "../../shared/ui/icons";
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
const BROWSER_SEARCH_STAY_MS = 450;
const INLINE_GROUP_PILL_LIMIT = 4;

type ScopeOption = {
  value: CrossSearchScope;
  label: string;
  count: number | null;
  kind: "current" | "all" | "pinned" | "group";
};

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
  const [searchScope, setSearchScope] = useState<CrossSearchScope>(() => readSearchScope());
  const [crossViewMode, setCrossViewMode] = useState<CrossSearchViewMode>(() => readSearchViewMode());
  const [groupSheetOpen, setGroupSheetOpen] = useState(false);
  const [resultSourceFilter, setResultSourceFilter] = useState<string>("all");
  const crossSearch = useCrossSourceSearch();
  const switchingSearchRef = useRef(false);
  const handleChangeCrossViewMode = useCallback((mode: CrossSearchViewMode) => {
    setCrossViewMode(mode);
    writeSearchViewMode(mode);
  }, []);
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
  const { scopeOptions, baseScopes, groupScopes } = useMemo(() => {
    if (searchableNonArchived.length < 2) {
      return { scopeOptions: [] as ScopeOption[], baseScopes: [] as ScopeOption[], groupScopes: [] as ScopeOption[] };
    }
    const base: ScopeOption[] = [
      { value: "current", label: tr("search.scopeCurrentSource"), count: null, kind: "current" },
      { value: "all", label: tr("search.scopeAllSources"), count: searchableNonArchived.length, kind: "all" },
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
    if (pinnedCount >= 1 && pinnedCount < searchableNonArchived.length) {
      base.push({ value: "pinned", label: tr("search.scopePinnedSources"), count: pinnedCount, kind: "pinned" });
    }
    const groups: ScopeOption[] = [];
    for (const group of organization.groups) {
      const groupCount = groupCounts.get(group.id) ?? 0;
      if (groupCount >= 1) {
        groups.push({ value: group.id, label: group.name, count: groupCount, kind: "group" });
      }
    }
    return { scopeOptions: [...base, ...groups], baseScopes: base, groupScopes: groups };
  }, [searchableNonArchived, organization]);
  const effectiveSearchScope: CrossSearchScope =
    scopeOptions.some((opt) => opt.value === searchScope) ? searchScope : "current";
  const activeScopeOption = useMemo(
    () => scopeOptions.find((opt) => opt.value === effectiveSearchScope) ?? null,
    [scopeOptions, effectiveSearchScope],
  );
  const visibleInlineGroups = useMemo(() => {
    if (groupScopes.length <= INLINE_GROUP_PILL_LIMIT) return groupScopes;
    const top = groupScopes.slice(0, INLINE_GROUP_PILL_LIMIT);
    if (activeScopeOption?.kind === "group" && !top.some((g) => g.value === activeScopeOption.value)) {
      return [activeScopeOption, ...top.slice(0, INLINE_GROUP_PILL_LIMIT - 1)];
    }
    return top;
  }, [groupScopes, activeScopeOption]);
  const hasMoreGroups = groupScopes.length > INLINE_GROUP_PILL_LIMIT;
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
    if (active && !isMobile) inputRef.current?.focus({ preventScroll: true });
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
    setGroupSheetOpen(false);
    if (nextScope === effectiveSearchScope && nextScope === searchScope) return;
    const nextTab: "video" | "post" = nextScope === "current"
      ? (postsOnlySource ? "post" : !capabilities.posts ? "video" : tab)
      : (hasAnyCrossPostSource ? tab : "video");
    setSearchScope(nextScope);
    writeSearchScope(nextScope);
    setGroupSheetOpen(false);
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

  const dockHosted = isMobile && useMobileSearchDockHosted();
  const resetSearch = (focus = true) => {
    results.clear();
    crossSearch.clear();
    setQ("");
    setSubmitted("");
    setResultSourceFilter("all");
    setTab(isCrossMode ? "video" : defaultTab);
    if (dockHosted) {
      if (focus) focusMobileSearchDockInput();
      else blurMobileSearchDockInput();
    } else {
      if (focus) inputRef.current?.focus({ preventScroll: true });
      else inputRef.current?.blur();
    }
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

  const crossScopedVideos = useMemo(() => {
    if (!isCrossMode) return [];
    return resultSourceFilter === "all"
      ? crossSearch.state.videos
      : crossSearch.state.videos.filter((item) => item.sourceId === resultSourceFilter);
  }, [isCrossMode, crossSearch.state.videos, resultSourceFilter]);
  const crossScopedPosts = useMemo(() => {
    if (!isCrossMode) return [];
    return resultSourceFilter === "all"
      ? crossSearch.state.posts
      : crossSearch.state.posts.filter((item) => item.sourceId === resultSourceFilter);
  }, [isCrossMode, crossSearch.state.posts, resultSourceFilter]);
  const crossVisibleVideos = useMemo(() => {
    if (!isCrossMode) return [];
    return crossScopedVideos.filter((item) => !evaluateBlockReason(item.video.tags, preferences));
  }, [isCrossMode, crossScopedVideos, preferences]);
  const crossVisiblePosts = useMemo(() => {
    if (!isCrossMode) return [];
    return crossScopedPosts.filter((item) => !evaluateBlockReason(item.post.tags, preferences));
  }, [isCrossMode, crossScopedPosts, preferences]);
  const crossVisibleCounts = useMemo(() => {
    if (!isCrossMode) return { total: 0, bySource: new Map<string, number>() };
    const bySource = new Map<string, number>();
    let total = 0;
    if (tab === "post") {
      for (const item of crossSearch.state.posts) {
        if (evaluateBlockReason(item.post.tags, preferences)) continue;
        total += 1;
        bySource.set(item.sourceId, (bySource.get(item.sourceId) ?? 0) + 1);
      }
    } else {
      for (const item of crossSearch.state.videos) {
        if (evaluateBlockReason(item.video.tags, preferences)) continue;
        total += 1;
        bySource.set(item.sourceId, (bySource.get(item.sourceId) ?? 0) + 1);
      }
    }
    return { total, bySource };
  }, [isCrossMode, tab, crossSearch.state.posts, crossSearch.state.videos, preferences]);
  const crossCount = tab === "post" ? crossVisiblePosts.length : crossVisibleVideos.length;
  const crossScopedCount = tab === "post" ? crossScopedPosts.length : crossScopedVideos.length;
  const crossShownVideosRef = useRef<CrossSearchVideoItem[]>(crossVisibleVideos);
  const crossShownPostsRef = useRef<CrossSearchPostItem[]>(crossVisiblePosts);
  const crossStateRef = useRef({ crossScopedVideos, crossScopedPosts, activeSourceId: activeSource?.id, submitted });
  crossStateRef.current = { crossScopedVideos, crossScopedPosts, activeSourceId: activeSource?.id, submitted };
  const handleOpenCrossVideoKey = useCallback((key: string) => {
    const cur = crossStateRef.current;
    const item = cur.crossScopedVideos.find((row) => row.key === key);
    if (!item) return;
    let page: { kind: "post"; id: number } | { kind: "feed"; videoIds: number[]; index: number; title: string };
    if (isPostCard(item.video)) {
      page = { kind: "post" as const, id: item.video.id };
    } else {
      const shownPool = crossShownVideosRef.current.length ? crossShownVideosRef.current : cur.crossScopedVideos;
      const sameSourceIds = shownPool
        .filter((row) => row.sourceId === item.sourceId && !isPostCard(row.video))
        .map((row) => row.video.id);
      const list = sameSourceIds.includes(item.video.id) ? sameSourceIds : [item.video.id, ...sameSourceIds];
      const index = Math.max(0, list.indexOf(item.video.id));
      page = { kind: "feed" as const, videoIds: list, index, title: tr("common.searchWithValue", cur.submitted) };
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
    const item = cur.crossScopedPosts.find((row) => row.key === key);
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
  const renderCrossVideoCardNoTag = useCallback((item: CrossSearchVideoItem) => {
    if (isPostCard(item.video)) {
      return (
        <MediaCard
          itemKey={item.key}
          coverSourceId={item.sourceId}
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
        title={item.video.title}
        cover={item.video.cover}
        coverFallbacks={item.video.cover_fallbacks}
        score={item.video.score}
        badge={cardEpisodeLabel(item.video)}
        subtitle={item.video.tags?.slice(0, 2).join(" · ")}
        onOpenKey={handleOpenCrossVideoKey}
      />
    );
  }, [handleOpenCrossVideoKey]);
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
  const renderCrossPostCardNoTag = useCallback((item: CrossSearchPostItem) => (
    <MediaCard
      itemKey={item.key}
      coverSourceId={item.sourceId}
      title={item.post.title}
      cover={item.post.cover}
      coverFallbacks={item.post.cover_fallbacks}
      coverRole="post"
      subtitle={tr("common.views", fmt(item.post.hot))}
      onOpenKey={handleOpenCrossPostKey}
    />
  ), [handleOpenCrossPostKey]);

  const searchPlaceholder = useMemo(() => {
    if (isCrossMode && activeScopeOption) {
      if (activeScopeOption.kind === "all") {
        return tr("search.placeholderAllSources", activeScopeOption.count ?? searchableNonArchived.length);
      }
      if (activeScopeOption.kind === "pinned") {
        return tr("search.placeholderPinnedSources", activeScopeOption.count ?? 0);
      }
      if (activeScopeOption.kind === "group") {
        return tr("search.placeholderGroupSources", activeScopeOption.label, activeScopeOption.count ?? 0);
      }
    }
    return postsOnlySource && !isCrossMode
      ? tr("search.searchWithValue", tr("common.posts"))
      : capabilities.posts
        ? tr("search.searchVideosPostsTags")
        : tr("search.searchVideosTags");
  }, [isCrossMode, activeScopeOption, searchableNonArchived.length, postsOnlySource, capabilities.posts]);

  const activeSourceLabel = activeSource ? sourceDisplayName(activeSource, organization) : "";
  const dockHandlersRef = useRef({
    onChange: (_value: string) => {},
    onSubmit: (_value: string) => {},
    onClear: () => {},
  });
  dockHandlersRef.current = {
    onChange: (next: string) => {
      setQ(next);
      if (!next && submitted) {
        setSubmitted("");
        setResultSourceFilter("all");
        results.clear();
        crossSearch.clear();
      }
    },
    onSubmit: (value: string) => submit(value),
    onClear: () => resetSearch(true),
  };
  const dockActions = useMemo<MobileSearchDockActions>(() => ({
    onChange: (value) => dockHandlersRef.current.onChange(value),
    onSubmit: (value) => dockHandlersRef.current.onSubmit(value),
    onClear: () => dockHandlersRef.current.onClear(),
  }), []);
  useLayoutEffect(() => {
    if (!dockHosted) {
      clearMobileSearchDockRegistration(dockActions);
      return;
    }
    syncMobileSearchDock({ query: q, submitted, placeholder: searchPlaceholder }, dockActions);
  }, [dockHosted, q, submitted, searchPlaceholder, dockActions]);
  useEffect(() => () => clearMobileSearchDockRegistration(dockActions), [dockActions]);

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

  const minimalDockedQueryHeading = dockHosted && querying && scopeOptions.length <= 1;

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""} ${minimalDockedQueryHeading ? "is-dock-query-minimal" : ""}`}>
        {!(isMobile && querying) && (
          <div className="flex items-center justify-between gap-3">
            <h1 className="ios-page-title">{tr("common.search")}</h1>
            {isMobile && (
              <div className="flex items-center gap-2 shrink-0">
                {dockHosted && capabilities.catalog.rankings && (
                  <Button onClick={() => push({ kind: "ranks" })} aria-label={tr("app.rankings")}
                    className="ios-icon-button ios-search-shortcut is-header-action">
                    <ITrophy size={18} />
                  </Button>
                )}
                <ActiveSourcePill />
              </div>
            )}
          </div>
        )}
        {/* 搜索栏（直板移动端由底部变形液态玻璃搜索胶囊承接，避免顶底双搜索栏重复） */}
        {!dockHosted && (
          <div className={`${isMobile && querying ? "mt-1" : "mt-3.5"} flex items-center gap-2.5`}>
            <Form className="ios-search-form flex-1 min-w-0 flex items-center gap-2"
              onSubmit={(e) => { e.preventDefault(); submit(q); }}>
              <ISearch size={17} className="text-mut shrink-0" />
              <Input aria-label={searchPlaceholder} ref={inputRef} value={q}
                onChange={(e) => {
                  const next = e.target.value;
                  setQ(next);
                  if (!next && submitted) { setSubmitted(""); setResultSourceFilter("all"); results.clear(); crossSearch.clear(); }
                }}
                placeholder={searchPlaceholder}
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
        )}
        {scopeOptions.length > 1 && (
          <div
            role="group"
            aria-label={tr("search.searchScope")}
            data-tab-swipe-ignore=""
            className={`ios-search-scope-strip ${dockHosted ? (querying ? "mt-1" : "mt-2.5") : "mt-2"} flex items-center gap-1.5 scroll-x pb-0.5`}
          >
            {baseScopes.map((opt) => (
              <Button
                key={opt.value}
                type="button"
                title={opt.label}
                aria-pressed={effectiveSearchScope === opt.value}
                onClick={() => selectSearchScope(opt.value)}
                className={
                  isMobile
                    ? "ios-filter-pill ios-scope-pill is-toolbar-action px-3 text-[12.5px] shrink-0 whitespace-nowrap"
                    : "ios-filter-pill ios-scope-pill is-compact shrink-0 whitespace-nowrap"
                }
              >
                {opt.kind === "all" && <ILayers size={13} className="shrink-0" />}
                {opt.kind === "pinned" && <IPin size={13} className="shrink-0" />}
                <span>{opt.label}</span>
                {opt.count !== null && <span className="ios-scope-count">{opt.count}</span>}
              </Button>
            ))}
            {groupScopes.length > 0 && <span className="ios-scope-divider" aria-hidden="true" />}
            {visibleInlineGroups.map((opt) => (
              <Button
                key={opt.value}
                type="button"
                title={opt.label}
                aria-pressed={effectiveSearchScope === opt.value}
                onClick={() => selectSearchScope(opt.value)}
                className={
                  isMobile
                    ? "ios-filter-pill ios-scope-pill is-toolbar-action px-3 text-[12.5px] shrink-0 whitespace-nowrap"
                    : "ios-filter-pill ios-scope-pill is-compact shrink-0 whitespace-nowrap"
                }
              >
                <ITag size={12} className="shrink-0" />
                <span className="max-w-[9rem] truncate">{opt.label}</span>
                {opt.count !== null && <span className="ios-scope-count">{opt.count}</span>}
              </Button>
            ))}
            {hasMoreGroups && (
              <Button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={groupSheetOpen}
                onClick={() => setGroupSheetOpen(true)}
                className={
                  isMobile
                    ? "ios-filter-pill ios-scope-pill is-toolbar-action px-3 text-[12.5px] shrink-0 whitespace-nowrap"
                    : "ios-filter-pill ios-scope-pill is-compact shrink-0 whitespace-nowrap"
                }
              >
                <IFilter size={12} className="shrink-0" />
                <span>{tr("search.allGroups", groupScopes.length)}</span>
              </Button>
            )}
          </div>
        )}
      </div>

      <div ref={scrollRef} {...tabSwipe} style={{ touchAction: "pan-y" }} onScroll={handleSearchScroll} className={`flex-1 scroll-y pt-2 ${isMobile ? "pb-24" : "pb-8"}`}>
        {!querying ? (
          <>
            {capabilities.catalog.rankings && (
              <Surface role="region" aria-label={tr("search.trendingSearches")} className="mt-1 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-on/90 shrink-0"><IFireF size={15} className="text-primary" />{tr("search.trendingSearches")}</h2>
                    {isCrossMode && activeSourceLabel && (
                      <span className="ios-search-discovery-source truncate">{tr("search.discoveryFromSource", activeSourceLabel)}</span>
                    )}
                  </div>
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

            {/* Sibling keys must differ; a shared key leaks the old card on every remount. */}
            {capabilities.catalog.tags && <SearchTags key={JSON.stringify(["tags", lineEpoch, accountScope])} active={discoveryActive} />}

            {capabilities.catalog.authors && <SearchAuthors key={JSON.stringify(["authors", lineEpoch, accountScope])} active={discoveryActive} />}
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
              <CrossSourceResults
                active={active}
                wide={wide}
                tab={tab}
                submitted={submitted}
                effectiveSearchScope={effectiveSearchScope}
                state={crossSearch.state}
                resultSourceFilter={resultSourceFilter}
                onSelectSourceFilter={setResultSourceFilter}
                viewMode={crossViewMode}
                onChangeViewMode={handleChangeCrossViewMode}
                onStop={crossSearch.stop}
                onRetrySource={crossSearch.retrySource}
                onRetryFailed={crossSearch.retryFailed}
                crossScopedVideos={crossScopedVideos}
                crossScopedPosts={crossScopedPosts}
                crossVisibleCounts={crossVisibleCounts}
                crossCount={crossCount}
                crossScopedCount={crossScopedCount}
                crossShownVideosRef={crossShownVideosRef}
                crossShownPostsRef={crossShownPostsRef}
                renderCrossVideoCard={renderCrossVideoCard}
                renderCrossPostCard={renderCrossPostCard}
                renderCrossVideoCardNoTag={renderCrossVideoCardNoTag}
                renderCrossPostCardNoTag={renderCrossPostCardNoTag}
              />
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
      {groupSheetOpen && (
        <Sheet open={groupSheetOpen} onClose={() => setGroupSheetOpen(false)} label={tr("search.searchScope")}>
          <DialogHeader title={tr("search.chooseGroupScope")} onClose={() => setGroupSheetOpen(false)} />
          <div
            className="ios-scope-sheet-list"
            role="listbox"
            aria-label={tr("search.searchScope")}
            onKeyDown={(e) => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
              const options = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
              if (!options.length) return;
              e.preventDefault();
              const idx = options.indexOf(document.activeElement as HTMLButtonElement);
              const next = e.key === "Home"
                ? 0
                : e.key === "End"
                  ? options.length - 1
                  : (idx + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
              options[next]?.focus();
            }}
          >
            {scopeOptions.map((opt) => {
              const selected = effectiveSearchScope === opt.value;
              return (
                <Button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ios-scope-sheet-item ${selected ? "is-selected" : ""}`}
                  onClick={() => selectSearchScope(opt.value)}
                >
                  <span className="ios-scope-sheet-item-lead">
                    {opt.kind === "all" ? <ILayers size={16} /> : opt.kind === "pinned" ? <IPin size={16} /> : opt.kind === "group" ? <ITag size={15} /> : <ISearch size={15} />}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  <span className="ios-scope-sheet-item-trail">
                    {opt.count !== null && <span className="ios-scope-sheet-count">{tr("search.sourceCountUnit", opt.count)}</span>}
                    {selected && <ICheck size={16} className="shrink-0" />}
                  </span>
                </Button>
              );
            })}
          </div>
        </Sheet>
      )}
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
