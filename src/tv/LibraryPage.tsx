import { memo, useEffect, useMemo, useRef, useState } from "react";
import { tr, trDynamic, useLocale } from "../shared/i18n";
import { sourceDisplayName } from "../shared/model/sourceOrganization";
import { useSourceOrganization } from "../shared/model/useSourceOrganization";
import { tvGridColumnsForAspect, useCoverAspect } from "../shared/ui/coverFit";
import { listAllSourceFavorites, subscribeLibrary, type TvCrossSourceLibraryEntry } from "./library";
import type { TvContent } from "./model";
import { useTvActions, useTvLibrary, useTvSource } from "./TvProvider";
import { TvModal } from "./ui";
import { computeProgressRatio, formatLibraryProgress, LibraryCard } from "./LibraryCard";
import { useGridWindow } from "./useGridWindow";

const LIBRARY_WINDOW_SIZE = 40;

function formatError(cause: unknown, fallback: string): string {
  const raw = (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "").trim();
  const cleaned = raw.replace(/^Error:\s*/i, "").trim();
  return cleaned ? trDynamic(cleaned) : fallback;
}

export default memo(function LibraryPage({
  onOpen,
  onOpenFavorite,
  onGoHome,
  active = true,
}: {
  onOpen: (content: TvContent) => void;
  onOpenFavorite?: (entry: TvCrossSourceLibraryEntry) => void;
  onGoHome?: () => void;
  active?: boolean;
}) {
  useLocale();
  const { activeSource, sourceKey, sourceState } = useTvSource();
  const sourceOrganization = useSourceOrganization();
  const { clearHistory } = useTvActions();
  const library = useTvLibrary(active);
  const [tab, setTab] = useState("favorites");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [sourceFilterOpen, setSourceFilterOpen] = useState(false);
  const [mergedFavorites, setMergedFavorites] = useState<TvCrossSourceLibraryEntry[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const clearBusyRef = useRef(false);

  const installedSources = useMemo(
    () => (sourceState && sourceState !== "unsupported" ? sourceState.sources : []),
    [sourceState],
  );
  const isMultiSource = installedSources.length > 1;
  const installedIdsKey = useMemo(() => installedSources.map((s) => s.id).join("\n"), [installedSources]);
  const sourceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const src of installedSources) {
      map.set(src.id, sourceDisplayName(src, sourceOrganization));
    }
    return map;
  }, [installedSources, sourceOrganization]);

  useEffect(() => {
    if (!isMultiSource || !active || tab !== "favorites") return;
    let alive = true;
    const allowedIds = installedSources.map((s) => s.id);
    const load = () => {
      void listAllSourceFavorites(allowedIds)
        .then((rows) => { if (alive) setMergedFavorites(rows); })
        .catch(() => { /* keep previous snapshot on transient read failure */ });
    };
    load();
    const unsub = subscribeLibrary(() => load());
    return () => {
      alive = false;
      unsub();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMultiSource, active, tab, installedIdsKey, activeSource?.id]);

  useEffect(() => {
    if (sourceFilter !== "all" && !installedSources.some((s) => s.id === sourceFilter)) {
      setSourceFilter("all");
    }
  }, [sourceFilter, installedSources]);

  const favoriteSourceOptions = useMemo(() => {
    if (!isMultiSource) return [];
    const counts = new Map<string, number>();
    for (const row of mergedFavorites) {
      if (row.sourceId) counts.set(row.sourceId, (counts.get(row.sourceId) ?? 0) + 1);
    }
    const opts = [{ value: "all", label: tr("account.allSourcesWithCount", mergedFavorites.length) }];
    for (const src of installedSources) {
      const count = counts.get(src.id) ?? 0;
      if (src.id === activeSource?.id || count > 0 || src.id === sourceFilter) {
        opts.push({ value: src.id, label: `${sourceDisplayName(src, sourceOrganization)} (${count})` });
      }
    }
    return opts;
  }, [isMultiSource, mergedFavorites, installedSources, activeSource?.id, sourceFilter, sourceOrganization]);

  const items = useMemo<TvCrossSourceLibraryEntry[]>(() => {
    if (tab === "favorites" && isMultiSource) {
      return mergedFavorites
        .filter((item) => sourceFilter === "all" || item.sourceId === sourceFilter)
        .sort((a, b) => (b.progress?.updatedAt || 0) - (a.progress?.updatedAt || 0));
    }
    return library
      .filter((item) => (tab === "favorites" ? item.favorite : !!item.progress))
      .sort((a, b) => (b.progress?.updatedAt || 0) - (a.progress?.updatedAt || 0))
      .map((item) => ({ ...item, sourceId: activeSource?.id ?? null }));
  }, [library, mergedFavorites, tab, isMultiSource, sourceFilter, activeSource?.id]);
  const coverAspect = useCoverAspect();
  const gridColumns = tvGridColumnsForAspect(coverAspect);
  const { gridRef, start, end, gridStyle, onFocusCapture } = useGridWindow({
    total: items.length,
    columns: gridColumns,
    windowSize: LIBRARY_WINDOW_SIZE,
    resetKey: `${sourceKey}:${tab}:${sourceFilter}`,
    active,
  });
  const windowedItems = items.length > LIBRARY_WINDOW_SIZE ? items.slice(start, end) : items;

  const canGoHome = !activeSource || activeSource.capabilities.home;

  const goHome = () => {
    if (onGoHome) {
      onGoHome();
      return;
    }
    const homeBtn = document.querySelector<HTMLButtonElement>('[data-tv-focus="nav-home"]:not(:disabled)');
    if (homeBtn) {
      homeBtn.click();
      return;
    }
    const fallbackNav = document.querySelector<HTMLButtonElement>('.tv-sidebar button[data-tv-focus]:not(:disabled)');
    fallbackNav?.click();
  };

  const closeConfirm = () => {
    if (clearBusyRef.current || busy) return;
    setError("");
    setConfirm(false);
  };

  const handleClearHistory = async () => {
    if (clearBusyRef.current) return;
    clearBusyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await clearHistory();
      setError("");
      setConfirm(false);
    } catch (e) {
      setError(formatError(e, tr("account.failedToClearPleaseTryAgain")));
    } finally {
      clearBusyRef.current = false;
      setBusy(false);
    }
  };

  const currentSourceFilterLabel = sourceFilter === "all"
    ? tr("account.allSources")
    : (sourceNameById.get(sourceFilter) ?? sourceFilter);

  return (
    <>
      <header className="tv-page-heading">
        <h1>{tr("tv.myLibrary")}</h1>
      </header>
      <div className="tv-library-head" data-tv-region="library-tabs">
        <div className="tv-tabs">
          <button data-tv-focus="favorites" aria-pressed={tab === "favorites"} onClick={() => setTab("favorites")}>
            {tr("tv.favorites2")}
          </button>
          <button data-tv-focus="history" aria-pressed={tab === "history"} onClick={() => setTab("history")}>
            {tr("tv.watchHistory")}
          </button>
        </div>
        {tab === "favorites" && isMultiSource && favoriteSourceOptions.length > 1 && (
          <button
            data-tv-focus="library-source-filter"
            aria-label={`${tr("account.filterBySource")}: ${currentSourceFilterLabel}`}
            onClick={() => setSourceFilterOpen(true)}
          >
            {currentSourceFilterLabel}
          </button>
        )}
        {tab === "history" && items.length > 0 && (
          <button
            className="tv-danger-btn"
            data-tv-focus="clear-history"
            onClick={() => { setError(""); setConfirm(true); }}
          >
            {tr("tv.clearHistory")}
          </button>
        )}
      </div>
      {items.length > 0 && (
        <div
          ref={gridRef}
          className="tv-grid"
          data-tv-region="library-grid"
          data-tv-columns={gridColumns}
          style={gridStyle}
          onFocusCapture={onFocusCapture}
        >
          {windowedItems.map((item, offset) => {
            const isCross = Boolean(item.sourceId && item.sourceId !== activeSource?.id);
            const focusKey = isCross && item.sourceId ? `${item.sourceId}:${item.key}` : item.key;
            const sourceLabel = tab === "favorites" && isMultiSource && sourceFilter === "all" && item.sourceId
              ? (sourceNameById.get(item.sourceId) ?? item.sourceId)
              : undefined;
            return (
              <LibraryCard
                key={item.sourceId ? `${item.sourceId}::${item.key}` : item.key}
                content={item.content}
                sourceId={item.sourceId}
                sourceLabel={sourceLabel}
                focusKey={focusKey}
                onOpen={onOpen}
                onOpenEntry={tab === "favorites" && onOpenFavorite ? () => onOpenFavorite(item) : undefined}
                active={active}
                itemIndex={start + offset}
                progress={computeProgressRatio(item.progress)}
                resumeText={item.progress ? formatLibraryProgress(item.content, item.progress, tab === "favorites") : undefined}
              />
            );
          })}
        </div>
      )}
      {!items.length && (
        <div className="tv-empty-state" data-tv-region="library-empty">
          <p className="tv-status">
            {tab === "favorites"
              ? (isMultiSource && sourceFilter === "all"
                ? tr("account.noFavoritesYet")
                : tr("tv.noFavoritesForTheCurrentSource"))
              : tr("tv.watchProgressForTheCurrentSource")}
          </p>
          {canGoHome && (
            <button className="tv-empty-cta" data-tv-focus="library-go-home" onClick={goHome}>
              {tr("tv.goHomeBrowse")}
            </button>
          )}
        </div>
      )}
      {sourceFilterOpen && isMultiSource && (
        <TvModal id="library-source-filter" title={tr("account.filterBySource")} onClose={() => setSourceFilterOpen(false)}>
          <div className="tv-options" data-tv-region="library-source-filter-options">
            {favoriteSourceOptions.map((option) => (
              <button
                key={option.value}
                data-tv-initial={option.value === sourceFilter ? "" : undefined}
                data-tv-focus={`library-source-${option.value}`}
                aria-pressed={option.value === sourceFilter}
                onClick={() => {
                  setSourceFilter(option.value);
                  setSourceFilterOpen(false);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
        </TvModal>
      )}
      {confirm && (
        <TvModal id="clear-history" title={tr("tv.clearWatchHistoryForCurrentSource")} onClose={closeConfirm}>
          <p>{tr("tv.onlyWatchHistoryForTheCurrent")}</p>
          {error && <p role="alert">{error}</p>}
          <div className="tv-options" data-tv-region="clear-history-actions">
            <button data-tv-initial="" data-tv-focus="cancel-clear-history" disabled={busy} onClick={closeConfirm}>
              {tr("common.cancel")}
            </button>
            <button
              className="tv-danger-btn"
              data-tv-focus="confirm-clear-history"
              disabled={busy}
              onClick={() => void handleClearHistory()}
            >
              {busy ? tr("account.clearing") : tr("common.clearAll")}
            </button>
          </div>
        </TvModal>
      )}
    </>
  );
});
