import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { api, hasBrowsableSourceOrigin, isMobile, type SourceStateSnapshot } from "../../shared/api/api";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { openSiteAccess } from "../../shared/model/quickOverlays";
import { useSourceState, useToast } from "../../shared/model/store";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { SourceIconBadge } from "../../shared/ui/SourceIconBadge";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { primeCachedSourceIcons } from "../../shared/model/sourceIcons";
import { ICheck, ILink, IPin } from "../../shared/ui/icons";
import { formatI18nList, tr } from "../../shared/i18n";
import { isDemoOfflineSource } from "../../shared/lib/demoSource";
import { applySourceCatalogChange, extractSourceChangedSnapshot, mergeSourceCatalogSnapshot, notifySourceChanged, SOURCE_CATALOG_CHANGED_EVENT } from "../../shared/lib/sourceEvents";
import { readRecentSourceIds, RECENT_SOURCES_CHANGED_EVENT, STORAGE_KEYS } from "../../shared/storage/storage";
import {
  EMPTY_ORGANIZATION, filterOrganizedSources, groupIdsOf, organizationEntry, readSourceOrganization, sourceDisplayName,
} from "../../shared/model/sourceOrganization";
import { readSourceChecks, sourceCheckFor, type SourceCheckSnapshot } from "./useSourceChecks";

function IShield({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />
      <path d="m9.5 12.2 1.8 1.8 3.5-3.8" />
    </svg>
  );
}

const SWITCHER_BATCH = 40;

export default function SourceQuickSwitcher({ open, onClose, onManage }: {
  open: boolean;
  onClose: () => void;
  onManage: () => void;
}) {
  const { sourceState } = useSourceState();
  const toast = useToast();
  const providerSnapshot = sourceState === "unsupported" ? null : sourceState;
  const providerSnapshotRef = useRef(providerSnapshot);
  providerSnapshotRef.current = providerSnapshot;
  const [fallbackSnapshot, setFallbackSnapshot] = useState<SourceStateSnapshot | null>(null);
  const state = providerSnapshot ?? fallbackSnapshot;
  const [organization, setOrganization] = useState(EMPTY_ORGANIZATION);
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSourceIds());
  const [checks, setChecks] = useState<ReadonlyMap<string, SourceCheckSnapshot>>(() => new Map());
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [showArchived, setShowArchived] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(SWITCHER_BATCH);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const scrollListRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [focusedId, setFocusedId] = useState("");
  const openRef = useRef(open);
  openRef.current = open;
  const loadSeqRef = useRef(0);
  const activationRef = useRef(false);
  const groupBarRef = useRef<HTMLDivElement | null>(null);
  const groupDefaultAppliedRef = useRef(false);

  const load = useCallback(async (showError: boolean) => {
    const seq = ++loadSeqRef.current;
    if (showError) setLoading(true);
    try {
      const next = await api.sourceState();
      if (!openRef.current || loadSeqRef.current !== seq || providerSnapshotRef.current) return;
      setFallbackSnapshot(prev => mergeSourceCatalogSnapshot(prev, next));
      if (showError) setError("");
    } catch (e) {
      if (!openRef.current || loadSeqRef.current !== seq || providerSnapshotRef.current) return;
      if (showError) {
        const msg = e instanceof Error ? e.message : String(e || "");
        setError(msg.trim() || tr("common.loadFailed"));
      }
    } finally {
      if (openRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  const reload = useCallback(() => {
    setError("");
    void load(true);
  }, [load]);

  useEffect(() => {
    if (!open) {
      loadSeqRef.current += 1;
      setFallbackSnapshot(null);
      setError("");
      setLoading(false);
      setFocusedId("");
      setQuery("");
      setGroupFilter("all");
      groupDefaultAppliedRef.current = false;
      setShowArchived(false);
      setVisibleLimit(SWITCHER_BATCH);
      return;
    }
    const refreshOrg = () => {
      try { setOrganization(readSourceOrganization()); } catch { /* 保留默认排序 */ }
    };
    const refreshRecent = () => {
      setRecentIds(readRecentSourceIds());
    };
    const refreshChecks = () => {
      try { setChecks(readSourceChecks()); } catch { /* 忽略损坏的检测缓存，绝不发网络探测 */ }
    };
    const onSourceChanged = (event: Event) => {
      const snapshot = extractSourceChangedSnapshot(event);
      if (snapshot) {
        loadSeqRef.current += 1;
        setFallbackSnapshot(providerSnapshotRef.current ? null : snapshot);
        setLoading(false);
        setError("");
        return;
      }
      // AppProvider refreshes its snapshot in response to the same event.
      if (!providerSnapshotRef.current) void load(false);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.sourceOrganization || event.key === null) refreshOrg();
      if (event.key === STORAGE_KEYS.sourceChecks || event.key === null) refreshChecks();
      if (event.key === STORAGE_KEYS.recentSources || event.key === null) refreshRecent();
    };
    refreshOrg();
    refreshRecent();
    refreshChecks();
    const onCatalogChanged = (event: Event) => setFallbackSnapshot(prev => applySourceCatalogChange(prev, event));
    window.addEventListener("hg:source-changed", onSourceChanged);
    window.addEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    window.addEventListener("storage", onStorage);
    window.addEventListener("hg:source-org-changed", refreshOrg);
    window.addEventListener(RECENT_SOURCES_CHANGED_EVENT, refreshRecent);
    if (!providerSnapshotRef.current) void load(true);
    return () => {
      loadSeqRef.current += 1;
      window.removeEventListener("hg:source-changed", onSourceChanged);
      window.removeEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("hg:source-org-changed", refreshOrg);
      window.removeEventListener(RECENT_SOURCES_CHANGED_EVENT, refreshRecent);
    };
  }, [open, load]);

  const installed = state?.sources ?? [];
  useEffect(() => {
    if (open && installed.length > 0) primeCachedSourceIcons(installed);
  }, [open, installed]);
  const showDiscovery = installed.length > 6 || (installed.length > 0 && organization.groups.length > 0);
  const groupNames = useMemo(
    () => new Map(organization.groups.map((group) => [group.id, group.name])),
    [organization.groups],
  );
  const activeGroupFilter = showDiscovery && groupNames.has(groupFilter) ? groupFilter : "all";
  // 打开时默认选中当前启用源的首个有效分组，没有则保持「全部」；
  // 每次打开只应用一次，之后用户手动切换不再被覆盖，关闭重开时按当时的启用源重算。
  useLayoutEffect(() => {
    if (!open || groupDefaultAppliedRef.current) return;
    if (!showDiscovery || !organization.groups.length) return;
    const active = installed.find((src) => src.active);
    if (!active) return;
    groupDefaultAppliedRef.current = true;
    const groupIds = groupIdsOf(organizationEntry(organization, active.id));
    setGroupFilter(groupIds.find((id) => groupNames.has(id)) ?? "all");
  }, [open, showDiscovery, installed, organization, groupNames]);
  // 选中的分组胶囊自动滚到可视中间，靠后的分组不必手动滑去找。
  useLayoutEffect(() => {
    if (!open || !showDiscovery) return;
    const pill = groupBarRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    pill?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [open, showDiscovery, activeGroupFilter]);
  const effectiveQuery = showDiscovery ? query : "";
  const archivedCount = useMemo(
    () => installed.filter((src) => organizationEntry(organization, src.id).archived && !src.active).length,
    [installed, organization],
  );
  const orderedSources = useMemo(() => {
    const filtered = filterOrganizedSources(installed, organization, activeGroupFilter, effectiveQuery);
    if (showArchived || effectiveQuery.trim()) return filtered;
    return filtered.filter((src) => src.active || !organizationEntry(organization, src.id).archived);
  }, [installed, organization, activeGroupFilter, effectiveQuery, showArchived]);
  const recentQuickSources = useMemo(() => {
    if (installed.length <= 3 || effectiveQuery.trim()) return [];
    const byId = new Map(installed.map((src) => [src.id, src]));
    const picked: typeof installed = [];
    for (const id of recentIds) {
      const src = byId.get(id);
      if (!src || src.active || organizationEntry(organization, src.id).archived) continue;
      picked.push(src);
      if (picked.length >= 4) break;
    }
    return picked;
  }, [installed, recentIds, effectiveQuery, organization]);
  useEffect(() => {
    setVisibleLimit(SWITCHER_BATCH);
  }, [query, activeGroupFilter, showArchived]);
  const renderedSources = useMemo(
    () => (orderedSources.length > visibleLimit ? orderedSources.slice(0, visibleLimit) : orderedSources),
    [orderedSources, visibleLimit],
  );
  const hasMoreSources = orderedSources.length > visibleLimit;
  useEffect(() => {
    if (!open || !hasMoreSources) return;
    const sentinel = sentinelRef.current;
    const root = scrollListRef.current;
    if (!sentinel || !root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) setVisibleLimit((prev) => prev + SWITCHER_BATCH);
      },
      { root, rootMargin: "160px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [open, hasMoreSources, renderedSources.length]);
  const activeSourceId = renderedSources.find((src) => src.active)?.id ?? renderedSources[0]?.id ?? "";
  const tabStopId = renderedSources.some((src) => src.id === focusedId) ? focusedId : activeSourceId;

  const onRadioGroupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    if (!radios.length) return;
    const currentIndex = radios.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = 0;
    if (event.key === "ArrowDown") {
      nextIndex = currentIndex >= 0 ? (currentIndex + 1) % radios.length : 0;
    } else if (event.key === "ArrowUp") {
      nextIndex = currentIndex >= 0 ? (currentIndex - 1 + radios.length) % radios.length : radios.length - 1;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = radios.length - 1;
    }
    event.preventDefault();
    const target = radios[nextIndex];
    if (target) {
      setFocusedId(target.dataset.sourceSwitchId || "");
      target.focus();
    }
  };

  const handleClose = () => {
    if (!activationRef.current) onClose();
  };

  const selectSource = async (id: string, name: string, active: boolean) => {
    if (activationRef.current) return;
    if (active) {
      onClose();
      return;
    }
    activationRef.current = true;
    setBusyId(id);
    setError("");
    const started = performance.now();
    let outcome = "error";
    try {
      const next = await api.sourceActivate(id);
      notifySourceChanged(next);
      toast(tr("settings.enabled", name), "ok");
      onClose();
      outcome = "ok";
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e || tr("common.failed")));
    } finally {
      activationRef.current = false;
      setBusyId("");
      tracePlayback("source.switch", { outcome, elapsed_ms: Math.round(performance.now() - started) });
    }
  };

  const content = (
    <div data-sheet-body="" data-source-quick-switcher className={`flex flex-col min-h-0 ${isMobile ? "max-h-full" : "max-h-[82dvh]"}`}>
      <DialogHeader
        title={tr("common.switchSource")}
        onClose={handleClose}
        closeDisabled={!!busyId}
      />

      {loading && !state ? (
        <div className="flex justify-center px-4 py-6"><Loader /></div>
      ) : error && installed.length === 0 ? (
        <div className="px-4 pt-3 pb-1">
          <Surface className="rounded-(--r-md) bg-s2 p-4 text-center space-y-2.5">
            <p role="alert" className="text-[13px] text-danger break-words">{error}</p>
            <Button type="button" variant="secondary" disabled={loading} onClick={reload} className="min-h-11 px-4 text-[13px]">
              {tr("common.retry")}
            </Button>
          </Surface>
        </div>
      ) : !state ? (
        <div className="flex justify-center px-4 py-6"><Loader /></div>
      ) : installed.length === 0 ? (
        <div className="px-4 pt-3 pb-1">
          <Surface className="rounded-(--r-md) bg-s2 p-4 text-center space-y-2">
            <div className="text-[13px] text-mut">{tr("common.noSourcesYet")}</div>
          </Surface>
        </div>
      ) : (
        <>
          {(error || showDiscovery || recentQuickSources.length > 0 || (archivedCount > 0 && !effectiveQuery.trim())) && (
            <div className="shrink-0 px-4 pt-3 pb-1.5 space-y-2.5">
              {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
              {recentQuickSources.length > 0 && (
                <div role="group" aria-label={tr("source.recentSources")} className="space-y-1.5">
                  <div className="text-[11px] font-medium text-mut">{tr("source.recentSources")}</div>
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                    {recentQuickSources.map((src) => {
                      const label = sourceDisplayName(src, organization);
                      return (
                        <Button
                          key={src.id}
                          type="button"
                          disabled={!!busyId}
                          onClick={() => void selectSource(src.id, label, src.active)}
                          className={
                            isMobile
                              ? "ios-filter-pill is-toolbar-action min-h-10 shrink-0 whitespace-nowrap max-w-[160px] truncate"
                              : "ios-filter-pill !min-h-8 !px-3 !py-1 !text-[12px] shrink-0 whitespace-nowrap max-w-[160px] truncate"
                          }
                        >
                          {label}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              )}
              {showDiscovery && (
                <>
                  <LocalSearchInput
                    value={query}
                    onChange={setQuery}
                    placeholder={tr("settings.searchSourcesPending")}
                    ariaLabel={tr("settings.searchSources")}
                    clearLabel={tr("common.clearSearch")}
                  />
                  {organization.groups.length > 0 && (
                    <div
                      ref={groupBarRef}
                      role="group"
                      aria-label={tr("settings.filterByGroup")}
                      className={isMobile ? "flex items-center gap-2 overflow-x-auto pb-0.5" : "flex flex-wrap items-center gap-1.5 max-h-28 overflow-y-auto"}
                    >
                      <Button
                        type="button"
                        aria-pressed={activeGroupFilter === "all"}
                        onClick={() => setGroupFilter("all")}
                        className={
                          isMobile
                            ? "ios-filter-pill is-toolbar-action min-h-11 shrink-0 whitespace-nowrap"
                            : "ios-filter-pill !min-h-8 !px-3 !py-1 !text-[12px] shrink-0 whitespace-nowrap"
                        }
                      >
                        {tr("common.all")}
                      </Button>
                      {organization.groups.map((group) => (
                        <Button
                          key={group.id}
                          type="button"
                          title={group.name}
                          aria-pressed={activeGroupFilter === group.id}
                          onClick={() => setGroupFilter(group.id)}
                          className={
                            isMobile
                              ? "ios-filter-pill is-toolbar-action min-h-11 shrink-0 max-w-full"
                              : "ios-filter-pill !min-h-8 !px-3 !py-1 !text-[12px] shrink-0 max-w-full"
                          }
                        >
                          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{group.name}</span>
                        </Button>
                      ))}
                    </div>
                  )}
                </>
              )}
              {archivedCount > 0 && !effectiveQuery.trim() && (
                <div className="flex items-center justify-end">
                  <Button
                    type="button"
                    aria-pressed={showArchived}
                    onClick={() => setShowArchived((prev) => !prev)}
                    className="min-h-8 px-2 text-[12px] text-mut hover:text-on"
                  >
                    {showArchived ? tr("source.hideArchived") : tr("source.showArchivedCount", archivedCount)}
                  </Button>
                </div>
              )}
            </div>
          )}
          {orderedSources.length === 0 ? (
            <div className={`px-4 ${error || showDiscovery || recentQuickSources.length > 0 || (archivedCount > 0 && !effectiveQuery.trim()) ? "pt-1.5 " : "pt-3 "}pb-2`}>
              <Surface className="rounded-(--r-md) bg-s2 p-4 text-center text-[13px] text-mut">
                {tr("settings.noMatchingSourcesFound")}
              </Surface>
            </div>
          ) : (
            <div
              ref={scrollListRef}
              role="radiogroup"
              aria-label={tr("common.switchSource")}
              onKeyDown={onRadioGroupKeyDown}
              className={`flex-1 min-h-0 scroll-y overflow-y-auto px-4 ${error || showDiscovery || recentQuickSources.length > 0 || (archivedCount > 0 && !effectiveQuery.trim()) ? "pt-1.5 " : "pt-3 "}pb-2 space-y-1.5`}
            >
              {renderedSources.map((src) => {
                const entry = organizationEntry(organization, src.id);
                const displayName = sourceDisplayName(src, organization);
                const origName = entry.alias && entry.alias !== src.name ? src.name : "";
                const groupLabel = formatI18nList(groupIdsOf(entry).map((id) => groupNames.get(id) ?? ""));
                const checkResult = sourceCheckFor(checks, src);
                const healthLabel = checkResult
                  ? checkResult.result === "passed"
                    ? tr("settings.checkPassed")
                    : checkResult.result === "unreachable"
                      ? tr("settings.couldNotConnectThisTime")
                      : tr("settings.checkDidNotPass")
                  : "";
                const switching = busyId === src.id;
                const showSiteAccessShortcut =
                  src.active && !isDemoOfflineSource(src) && hasBrowsableSourceOrigin(src.origins);
                const rowButton = (
                  <Button
                    key={showSiteAccessShortcut ? undefined : src.id}
                    type="button"
                    role="radio"
                    aria-checked={src.active}
                    tabIndex={src.id === tabStopId ? 0 : -1}
                    data-source-switch-id={src.id}
                    data-autofocus={src.active ? "" : undefined}
                    disabled={!!busyId}
                    onFocus={() => setFocusedId(src.id)}
                    onClick={() => void selectSource(src.id, displayName, src.active)}
                    className={`source-switch-row ${showSiteAccessShortcut ? "flex-1 min-w-0" : "w-full"} min-h-12 px-3 py-2.5 rounded-(--r-md) text-left flex items-center justify-between gap-2.5 transition-colors pressable ${
                      src.active
                        ? "is-active bg-pc text-on-pc inset-ring inset-ring-accent"
                        : "bg-s2 text-on"
                    }`}
                  >
                    <SourceIconBadge
                      source={src}
                      displayName={displayName}
                      active={src.active}
                      size="md"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {entry.pinned && <IPin size={12} className="shrink-0 text-primary" aria-hidden="true" />}
                        {checkResult && (
                          <>
                            <span
                              data-source-health={checkResult.result}
                              title={healthLabel}
                              aria-hidden="true"
                              className={`shrink-0 inline-block w-2 h-2 rounded-full ${
                                checkResult.result === "passed"
                                  ? "bg-mint"
                                  : checkResult.result === "unreachable"
                                    ? "bg-amber"
                                    : "bg-danger"
                              }`}
                            />
                            <span className="sr-only">{healthLabel}</span>
                          </>
                        )}
                        <span className="text-[14px] font-semibold truncate">{displayName}</span>
                        <span className={`shrink-0 text-[11px] font-mono ${src.active ? "text-on-pc" : "text-dim"}`}>v{src.version}</span>
                        {isDemoOfflineSource(src) && (
                          <span className="shrink-0 px-1.5 py-0.5 rounded-full bg-s3 text-[10px] font-medium text-mut">{tr("common.demo")}</span>
                        )}
                      </div>
                      {(groupLabel || origName || entry.note) && (
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 text-[12px] text-mut">
                          {groupLabel && (
                            <span className="min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere] px-1.5 py-px rounded-md bg-s3 text-[11px]">
                              {groupLabel}
                            </span>
                          )}
                          {origName && <span className="shrink-0 truncate max-w-[45%]">{origName}</span>}
                          {entry.note && <span className="truncate">{entry.note}</span>}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 flex items-center gap-1 text-[12px] font-medium">
                      {switching ? (
                        <span className="text-mut">{tr("settings.switching")}</span>
                      ) : src.active ? (
                        <span className="inline-flex items-center gap-1">
                          <ICheck size={15} aria-hidden="true" />
                          <span>{tr("common.active")}</span>
                        </span>
                      ) : null}
                    </div>
                  </Button>
                );
                if (!showSiteAccessShortcut) return rowButton;
                return (
                  <div key={src.id} className="flex items-stretch gap-1.5">
                    {rowButton}
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!!busyId}
                      aria-label={tr("source.siteAccess")}
                      title={tr("source.siteAccess")}
                      onClick={() => openSiteAccess(src.id)}
                      className="shrink-0 min-h-12 px-3 rounded-(--r-md) bg-s2 text-mut hover:text-on inline-flex items-center justify-center gap-1.5 text-[12px] font-medium pressable"
                    >
                      <IShield size={15} />
                      {!isMobile && <span>{tr("source.cookieManagerButton")}</span>}
                    </Button>
                  </div>
                );
              })}
              {hasMoreSources && (
                <div ref={sentinelRef} className="flex justify-center pt-1 pb-1">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setVisibleLimit((prev) => prev + SWITCHER_BATCH)}
                    className="min-h-9 px-4 text-[12px]"
                  >
                    {tr("common.loadMore")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      <div className="shrink-0 px-4 pt-2 pb-4">
        <Button
          type="button"
          variant="secondary"
          disabled={!!busyId}
          onClick={() => { if (!activationRef.current) { onClose(); onManage(); } }}
          className="w-full min-h-11 text-[13px] font-medium inline-flex items-center justify-center gap-1.5"
        >
          <ILink size={15} aria-hidden="true" />
          <span>{tr("common.manageSources")}</span>
        </Button>
      </div>
    </div>
  );

  return isMobile ? (
    <Sheet open={open} onClose={handleClose} label={tr("common.switchSource")} avoidNativeKeyboard dismissible={!busyId}>{content}</Sheet>
  ) : (
    <Modal open={open} onClose={handleClose} label={tr("common.switchSource")} width={520} dismissible={!busyId}>{content}</Modal>
  );
}
