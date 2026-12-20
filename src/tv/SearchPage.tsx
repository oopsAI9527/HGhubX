import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../shared/api/api";
import type { VideoCard } from "../shared/api/types";
import { tr, trDynamic, useLocale } from "../shared/i18n";
import { organizationEntry, sourceDisplayName } from "../shared/model/sourceOrganization";
import { useSourceOrganization } from "../shared/model/useSourceOrganization";
import { readRecentSourceIds, RECENT_SOURCES_CHANGED_EVENT, STORAGE_KEYS } from "../shared/storage/storage";
import { TvCoverImg, useTvLanCookieSync } from "./ui";
import { blockReason, useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, type TvContent } from "./model";
import { qualifyVisiblePosts } from "./postEligibility";
import { queryCatalog, retryCatalog, startCatalog, useCatalogStatus } from "./search/catalog";
import { formatTvDisplayError, isTvSiteAccessError, TvSiteAccessContext, useTvAutoRetryOnCookies } from "./siteAccessError";
import { useTvSource } from "./TvProvider";
import { useGridWindow } from "./useGridWindow";
import "./search/search.css";

const KEYS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
const SEARCH_GRID_COLUMNS = 3;
const SEARCH_WINDOW_SIZE = 36;
const CATALOG_REFRESH_THROTTLE_MS = 4000;
const EMPTY_ITEMS: TvContent[] = [];
type Results = { identity: string; items: TvContent[]; offset: number; hasMore: boolean; total: number; retryable: number; loading: boolean; error: string; needsSiteAccess: boolean; retryAppend?: boolean };
type CookieRecovery = { operation: "catalog"; error: string } | { operation: "results"; failure: Results };
const initial = (identity: string): Results => ({ identity, items: EMPTY_ITEMS, offset: 0, hasMore: false, total: 0, retryable: 0, loading: false, error: "", needsSiteAccess: false });

const SearchKeyboard = memo(function SearchKeyboard({
  onAppend,
  onDelete,
  onClear,
}: {
  onAppend: (key: string) => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  useLocale();
  return (
    <>
      <div className="tv-search-keyboard" data-tv-region="search-keyboard" data-tv-columns="6">
        {KEYS.map(key => (
          <button
            key={key}
            data-tv-focus={`search:key:${key}`}
            type="button"
            onClick={() => onAppend(key)}
          >
            {key}
          </button>
        ))}
      </div>
      <div className="tv-search-actions" data-tv-region="search-edit" data-tv-columns="2">
        <button data-tv-focus="search:delete" type="button" onClick={onDelete}>
          {tr("common.delete")}
        </button>
        <button data-tv-focus="search:clear" type="button" onClick={onClear}>
          {tr("common.clearShort")}
        </button>
      </div>
    </>
  );
});

const SearchResultCard = memo(function SearchResultCard({
  item,
  itemIndex,
  sourceId,
  sourceLabel,
  focusPrefix,
  onOpen,
}: {
  item: TvContent;
  itemIndex: number;
  sourceId?: string;
  sourceLabel?: string;
  focusPrefix?: string;
  onOpen: (content: TvContent) => void;
}) {
  useLocale();
  const key = contentKey(item);
  return (
    <button
      type="button"
      className={`tv-card ${item.kind === "post" ? "tv-card-wide" : ""}`}
      data-tv-focus={focusPrefix ? `${focusPrefix}:${key}` : `search:${key}`}
      data-tv-item-index={itemIndex}
      aria-label={item.title}
      onClick={() => onOpen(item)}
    >
      <div className="tv-card-art">
        <TvCoverImg
          src={item.cover}
          fallbacks={item.coverFallbacks}
          sourceId={sourceId}
          loading="lazy"
          adaptive={item.kind !== "post"}
          fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>}
        />
        {sourceLabel && <span className="tv-card-source">{sourceLabel}</span>}
        {!!item.score && <span className="tv-score">{item.score.toFixed(1)}</span>}
      </div>
      <strong>{item.title}</strong>
      <small>
        {item.kind === "post"
          ? tr("common.posts")
          : item.episodeCount
            ? tr("tv.eps", item.episodeCount)
            : tr("tv.viewDetails")}
      </small>
    </button>
  );
});

const SearchResultsGrid = memo(function SearchResultsGrid({
  items,
  loading,
  resetKey,
  active,
  revealTick,
  onOpen,
}: {
  items: TvContent[];
  loading: boolean;
  resetKey: string;
  active: boolean;
  revealTick: number;
  onOpen: (content: TvContent) => void;
}) {
  const { gridRef, start, end, gridStyle, onFocusCapture, revealEnd } = useGridWindow({
    total: items.length,
    columns: SEARCH_GRID_COLUMNS,
    windowSize: SEARCH_WINDOW_SIZE,
    resetKey,
    active,
  });
  const revealEndRef = useRef(revealEnd);
  revealEndRef.current = revealEnd;
  const totalRef = useRef(items.length);
  totalRef.current = items.length;
  const prevRevealTickRef = useRef(revealTick);
  useEffect(() => {
    if (revealTick > prevRevealTickRef.current) {
      prevRevealTickRef.current = revealTick;
      revealEndRef.current(totalRef.current);
    } else {
      prevRevealTickRef.current = revealTick;
    }
  }, [revealTick]);
  const windowedItems = items.length > SEARCH_WINDOW_SIZE ? items.slice(start, end) : items;
  return (
    <div
      ref={gridRef}
      className="tv-search-grid"
      data-tv-region="search-results"
      data-tv-columns={SEARCH_GRID_COLUMNS}
      aria-busy={loading}
      style={gridStyle}
      onFocusCapture={onFocusCapture}
    >
      {windowedItems.map((item, offset) => (
        <SearchResultCard
          key={contentKey(item)}
          item={item}
          itemIndex={start + offset}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
});

type CrossTvItem = { key: string; sourceId: string; sourceLabel: string; content: TvContent };

export default memo(function SearchPage({ source, paused, allowVideos = true, allowPosts = true, onOpen, onOpenCrossSource }: {
  source: string; paused: boolean; allowVideos?: boolean; allowPosts?: boolean; onOpen: (content: TvContent) => void;
  onOpenCrossSource?: (sourceId: string, content: TvContent) => void;
}) {
  useLocale();
  const { activeSource, sourceState } = useTvSource();
  const organization = useSourceOrganization();
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSourceIds());
  const [searchScope, setSearchScope] = useState<"current" | "multi">("current");
  const [crossItems, setCrossItems] = useState<CrossTvItem[]>([]);
  const [crossLoading, setCrossLoading] = useState(false);
  const [crossDone, setCrossDone] = useState(0);
  const [crossTotal, setCrossTotal] = useState(0);
  const crossSeqRef = useRef(0);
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
  const multiTargets = useMemo(() => {
    const eligible = installedSources.filter((src) =>
      src.capabilities.search && (src.id === activeSource?.id || !organizationEntry(organization, src.id).archived),
    );
    const byId = new Map(eligible.map((src) => [src.id, src]));
    const picked: typeof eligible = [];
    const seen = new Set<string>();
    const add = (src?: (typeof eligible)[number]) => {
      if (!src || seen.has(src.id) || picked.length >= 5) return;
      seen.add(src.id);
      picked.push(src);
    };
    if (activeSource?.id) add(byId.get(activeSource.id));
    for (const src of eligible) if (organizationEntry(organization, src.id).pinned) add(src);
    for (const id of recentIds) add(byId.get(id));
    for (const src of eligible) add(src);
    return picked;
  }, [installedSources, activeSource?.id, organization, recentIds]);
  const canMultiSearch = Boolean(onOpenCrossSource && multiTargets.length >= 2);
  const multiMode = canMultiSearch && searchScope === "multi";
  const openLanCookieSync = useTvLanCookieSync();
  const { syncing } = useContext(TvSiteAccessContext);
  const [selectedRecovery, setSelectedRecovery] = useState<CookieRecovery | null>(null);
  const canSearch = sourceState === "unsupported" || Boolean(activeSource?.capabilities.search);
  const searchOnly = !allowVideos && !allowPosts && canSearch;
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const preferences = useContentPreferences();
  const status = useCatalogStatus(source);
  const identity = `${source}|${term}|${preferences.revision}`;
  const [results, setResults] = useState<Results>(() => initial(identity));
  const state = useRef(results); state.current = results;
  const context = useRef({ identity, source, paused, searchOnly, preferences: preferences.preferences });
  context.current = { identity, source, paused, searchOnly, preferences: preferences.preferences };
  const sequence = useRef(0);
  const busy = useRef(false);
  const loadedCount = useRef(-1);
  const lastCatalogRefreshAt = useRef(0);
  const pendingRevealEndRef = useRef(false);
  const [revealTick, setRevealTick] = useState(0);

  const handleAppendKey = useCallback((key: string) => {
    setQuery(value => `${value}${key}`.slice(0, 48));
  }, []);
  const handleDeleteKey = useCallback(() => {
    setQuery(value => value.slice(0, -1));
  }, []);
  const handleClearKey = useCallback(() => {
    setQuery("");
  }, []);

  useEffect(() => {
    if (source) startCatalog(source, { videos: allowVideos, posts: allowPosts, search: canSearch });
  }, [source, allowVideos, allowPosts, canSearch]);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(query), 220);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(async (append = false, retry = false) => {
    if (busy.current || !source || paused) return;
    if (context.current.searchOnly && !term.trim()) {
      setResults(initial(identity));
      return;
    }
    const token = ++sequence.current;
    const key = identity;
    const current = () => token === sequence.current && context.current.identity === key && !context.current.paused;
    const allowed = (content: TvContent) => !blockReason(content.tags, context.current.preferences);
    busy.current = true;
    const previous = append && state.current.identity === key ? state.current : initial(key);
    const retained = state.current.identity === key ? state.current : initial(key);
    setResults({ ...retained, loading: true, error: "", needsSiteAccess: false });
    let offset = previous.offset, found = [...previous.items], retryable = previous.retryable, hasMore = false, total = previous.total;
    try {
      // One current page plus at most two extra pages. The next step is explicit.
      for (let extra = 0; extra <= 2; extra++) {
        const page = await queryCatalog(source, term, offset, context.current.preferences);
        if (!current()) return;
        const eligible = await qualifyVisiblePosts(page.items, { source, isCurrent: current, allowed }, retry);
        if (!current()) return;
        const playable = new Set(eligible.items.map(contentKey));
        const seen = new Set(found.map(contentKey));
        found = [
          ...found,
          ...page.items.filter(item => allowed(item) && (item.kind === "video" || playable.has(contentKey(item))) && !seen.has(contentKey(item))),
        ];
        retryable += eligible.retryable;
        offset = page.nextOffset; hasMore = page.hasMore; total = page.total;
        if (found.length >= previous.items.length + 20 || !hasMore) break;
        if (context.current.searchOnly && found.length > previous.items.length) break;
      }
      if (current()) {
        if (append && found.length > previous.items.length && pendingRevealEndRef.current) {
          pendingRevealEndRef.current = false;
          setRevealTick(t => t + 1);
        } else if (append) {
          pendingRevealEndRef.current = false;
        }
        setResults({ identity: key, items: found, offset, hasMore, total, retryable, loading: false, error: "", needsSiteAccess: false });
      }
    } catch (error) {
      if (current()) {
        pendingRevealEndRef.current = false;
        const formatted = formatTvDisplayError(error);
        setResults({ ...retained, loading: false, error: formatted.message, needsSiteAccess: formatted.needsSiteAccess, retryAppend: append });
      }
    } finally { if (token === sequence.current) busy.current = false; }
  }, [source, paused, identity, term]);

  useEffect(() => {
    sequence.current++; busy.current = false;
    pendingRevealEndRef.current = false;
    if (paused) {
      setResults(previous => previous.loading ? { ...previous, loading: false } : previous);
      return;
    }
    if (state.current.identity !== identity) {
      setRevealTick(0);
      setResults(initial(identity));
    }
    loadedCount.current = status.count;
    lastCatalogRefreshAt.current = Date.now();
    void load();
    return () => { sequence.current++; busy.current = false; };
  }, [load]);

  useEffect(() => {
    if (searchOnly || paused || !status.initialized || busy.current || loadedCount.current === status.count) return;
    const sameIdentity = state.current.identity === identity;
    const hasItems = sameIdentity && state.current.items.length > 0;
    // Once a full unfiltered first page is already rendered, wait for catalog completion
    // instead of re-scanning the entire IndexedDB store on every 1.2s crawl page.
    if (!status.complete && hasItems && !term.trim() && state.current.items.length >= 20) {
      return;
    }
    const refreshNow = () => {
      if (busy.current || context.current.paused || context.current.identity !== identity) return;
      loadedCount.current = status.count;
      lastCatalogRefreshAt.current = Date.now();
      // Metadata updates only replace results; they never move the keyboard focus.
      void load();
    };
    const elapsed = Date.now() - lastCatalogRefreshAt.current;
    if (status.complete || !hasItems || elapsed >= CATALOG_REFRESH_THROTTLE_MS) {
      refreshNow();
      return;
    }
    const timer = setTimeout(refreshNow, CATALOG_REFRESH_THROTTLE_MS - elapsed);
    return () => clearTimeout(timer);
  }, [searchOnly, paused, status.count, status.complete, status.initialized, term, identity, results.loading, load]);

  const visible = results.identity === identity ? results : initial(identity);
  const rawItems = results.identity === identity ? results.items : EMPTY_ITEMS;
  const visibleItems = useMemo(
    () => rawItems.filter(item => !blockReason(item.tags, preferences.preferences)),
    [rawItems, preferences.preferences],
  );
  const catalogNeedsSiteAccess = Boolean(!searchOnly && !status.syncing && status.error && isTvSiteAccessError(status.error));
  const resultsNeedSiteAccess = !visible.loading && Boolean(visible.error) && visible.needsSiteAccess && query === term;
  const recovery = syncing && selectedRecovery
    ? selectedRecovery.operation === "catalog"
      ? (catalogNeedsSiteAccess && selectedRecovery.error === status.error ? "catalog" : null)
      : (resultsNeedSiteAccess && selectedRecovery.failure === visible ? "results" : null)
    : resultsNeedSiteAccess ? "results" : catalogNeedsSiteAccess ? "catalog" : null;
  const retryIndex = () => void retryCatalog(source, false, { videos: allowVideos, posts: allowPosts, search: canSearch });
  const showCookieSync = (target: CookieRecovery) => {
    setSelectedRecovery(target);
    openLanCookieSync?.();
  };
  const showLoadActions = visible.hasMore || visible.retryable > 0 || Boolean(visible.error);

  useTvAutoRetryOnCookies({
    enabled: !paused && recovery !== null,
    activeSourceId: activeSource?.id ?? null,
    onRetry: () => {
      if (recovery === "catalog") retryIndex();
      else if (recovery === "results") void load(visible.retryAppend, true);
    },
  });

  useEffect(() => {
    if (!multiMode || paused) return;
    const kw = term.trim();
    const seq = ++crossSeqRef.current;
    if (!kw) {
      setCrossItems([]);
      setCrossLoading(false);
      setCrossDone(0);
      setCrossTotal(0);
      return;
    }
    const targets = [...multiTargets];
    setCrossItems([]);
    setCrossLoading(true);
    setCrossDone(0);
    setCrossTotal(targets.length);
    const queue = [...targets];
    const workerCount = Math.min(3, queue.length);
    for (let i = 0; i < workerCount; i++) {
      void (async () => {
        while (crossSeqRef.current === seq && queue.length > 0) {
          const target = queue.shift();
          if (!target) break;
          const label = sourceDisplayName(target, organization);
          try {
            const res = await api.sourceSearch<VideoCard>(target.id, kw, 1, 12, "video");
            if (crossSeqRef.current !== seq) return;
            const raw = Array.isArray(res?.items) ? res.items : [];
            const mapped: CrossTvItem[] = [];
            const seen = new Set<number>();
            for (const video of raw) {
              if (!video || !Number.isSafeInteger(video.id) || seen.has(video.id)) continue;
              seen.add(video.id);
              const content: TvContent = {
                id: video.id,
                kind: "video",
                title: video.title,
                cover: video.cover,
                coverFallbacks: video.cover_fallbacks,
                tags: Array.isArray(video.tags) ? video.tags : [],
                score: video.score,
                episodeCount: video.episode_count,
                hot: video.hot ?? 0,
              };
              if (blockReason(content.tags, context.current.preferences)) continue;
              mapped.push({ key: `${target.id}::${contentKey(content)}`, sourceId: target.id, sourceLabel: label, content });
            }
            if (mapped.length) {
              setCrossItems((prev) => [...prev, ...mapped]);
            }
          } catch {
            /* skip failed source in multi-search */
          } finally {
            if (crossSeqRef.current === seq) {
              setCrossDone((done) => {
                const next = done + 1;
                if (next >= targets.length) setCrossLoading(false);
                return next;
              });
            }
          }
        }
      })();
    }
    return () => { crossSeqRef.current += 1; };
  }, [multiMode, paused, term, multiTargets, organization, preferences.revision]);

  return (
    <section className="tv-search" aria-label={tr("tv.initialsSearch")}>
      <header className="tv-search-head">
        <h1>{tr("common.search")}</h1>
        {canMultiSearch && (
          <button
            data-tv-focus="search:scope"
            type="button"
            aria-pressed={multiMode}
            onClick={() => setSearchScope((prev) => (prev === "multi" ? "current" : "multi"))}
          >
            {multiMode ? tr("search.scopeFrequentSources") : tr("search.scopeCurrentSource")}
          </button>
        )}
        {!multiMode && !searchOnly && status.error ? (
          <div className="tv-search-sync-error" role="alert" data-tv-region="search-catalog-actions">
            <span className="tv-search-sync-badge is-error">{tr("tv.syncStopped", trDynamic(status.error))}</span>
            {catalogNeedsSiteAccess && openLanCookieSync && (
              <button
                className="tv-primary"
                data-tv-focus="search:sync-cookies-catalog"
                type="button"
                onClick={() => showCookieSync({ operation: "catalog", error: status.error })}
              >
                {tr("tv.syncCookiesFromPhoneOrPc")}
              </button>
            )}
            <button
              data-tv-focus="search:retry-catalog"
              type="button"
              onClick={retryIndex}
            >
              {tr("tv.retrySync")}
            </button>
          </div>
        ) : !searchOnly && !status.complete ? (
          <span className="tv-search-sync-badge" role="status">
            {tr("tv.catalogIndexingSimple", status.count)}
          </span>
        ) : null}
      </header>
      <div className="tv-search-layout">
        <div className="tv-search-input">
          <output className="tv-search-query" aria-live="polite" aria-label={tr("tv.currentSearch")}>
            {query || tr("tv.pickLettersToSearch")}
          </output>
          <p className="tv-search-hint">{tr("tv.pinyinHint")}</p>
          <SearchKeyboard
            onAppend={handleAppendKey}
            onDelete={handleDeleteKey}
            onClear={handleClearKey}
          />
        </div>
        <div className="tv-search-results">
          {multiMode ? (
            <>
              {crossLoading && (
                <p className="tv-status" role="status">
                  {tr("search.crossSourceSearching", crossDone, crossTotal)}
                </p>
              )}
              {crossItems.length > 0 && (
                <div className="tv-search-grid" data-tv-region="search-results" data-tv-columns={SEARCH_GRID_COLUMNS} aria-busy={crossLoading}>
                  {crossItems.map((item, idx) => (
                    <SearchResultCard
                      key={item.key}
                      item={item.content}
                      itemIndex={idx}
                      sourceId={item.sourceId}
                      sourceLabel={item.sourceLabel}
                      focusPrefix={`search:${item.sourceId}`}
                      onOpen={(content) => onOpenCrossSource?.(item.sourceId, content)}
                    />
                  ))}
                </div>
              )}
              {!crossLoading && !crossItems.length && (
                <p className="tv-status">
                  {term.trim() ? tr("tv.noMatchingTitlesInTheIndexed") : tr("tv.pickLettersToSearch")}
                </p>
              )}
            </>
          ) : (
            <>
          {visible.error && <p role="alert">{visible.error}</p>}
          {visibleItems.length > 0 && (
            <SearchResultsGrid
              items={visibleItems}
              loading={visible.loading}
              resetKey={identity}
              active={!paused}
              revealTick={revealTick}
              onOpen={onOpen}
            />
          )}
          {visible.loading && <p className="tv-status" role="status">{tr("tv.searchingAndVerifyingVideos")}</p>}
          {!visible.loading && !visibleItems.length && !visible.error && (
            <p className="tv-status">
              {searchOnly
                ? (term.trim() ? tr("tv.noMatchingTitlesInTheIndexed") : tr("tv.pickLettersToSearch"))
                : status.error
                  ? tr("tv.catalogSyncFailed")
                  : status.complete
                    ? tr("tv.noMatchingTitlesInTheIndexed")
                    : tr("tv.noMatchesYetCatalogSyncIs")}
            </p>
          )}
          {visible.retryable > 0 && <p className="tv-status">{tr("tv.itemsCouldNotBeVerifiedRetry", visible.retryable)}</p>}
          {showLoadActions && (
            <div className="tv-search-actions" data-tv-region="search-load" data-tv-columns="2">
              {visible.error && visible.needsSiteAccess && openLanCookieSync && (
                <button
                  className="tv-primary"
                  data-tv-focus="search:sync-cookies"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => showCookieSync({ operation: "results", failure: visible })}
                >
                  {tr("tv.syncCookiesFromPhoneOrPc")}
                </button>
              )}
              {visible.hasMore && (
                <button
                  data-tv-focus="search:load-more"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => {
                    pendingRevealEndRef.current = true;
                    void load(true);
                  }}
                >
                  {tr("feed.loadMore")}
                </button>
              )}
              {(visible.retryable > 0 || visible.error) && (
                <button
                  data-tv-focus="search:retry-results"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => void load(false, true)}
                >
                  {tr("tv.retryResults")}
                </button>
              )}
            </div>
          )}
            </>
          )}
        </div>
      </div>
    </section>
  );
});
