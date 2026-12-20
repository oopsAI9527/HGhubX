import { useEffect, useMemo, useState } from "react";
import { api, type SourceStateSnapshot } from "../shared/api/api";
import { formatUserError } from "../shared/api/errorFormat";
import { N_, tr } from "../shared/i18n";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { applySourceCatalogChange, extractSourceChangedSnapshot, mergeSourceCatalogSnapshot, notifySourceChanged, SOURCE_CATALOG_CHANGED_EVENT } from "../shared/lib/sourceEvents";
import {
  EMPTY_ORGANIZATION,
  organizationEntry,
  readSourceOrganization,
  sortSourcesWithPinned,
  sourceDisplayName,
  type SourceOrganization,
} from "../shared/model/sourceOrganization";
import { readRecentSourceIds, RECENT_SOURCES_CHANGED_EVENT, STORAGE_KEYS } from "../shared/storage/storage";
import { useTvSource } from "./TvProvider";
import { TvModal } from "./ui";

export default function TvSourceSwitcher({ onClose, onManage }: {
  onClose: () => void;
  onManage: () => void;
}) {
  const { sourceState } = useTvSource();
  const initialState = sourceState && sourceState !== "unsupported" ? sourceState : null;
  const [state, setState] = useState<SourceStateSnapshot | null>(initialState);
  const [organization, setOrganization] = useState<SourceOrganization>(() => {
    try { return readSourceOrganization(); } catch { return EMPTY_ORGANIZATION; }
  });
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSourceIds());
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retryTick, setRetryTick] = useState(0);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = async (showError: boolean) => {
      if (showError) {
        setLoading(true);
        setError("");
      }
      try {
        const next = await api.sourceState();
        if (!alive) return;
        setState(prev => mergeSourceCatalogSnapshot(prev, next));
        if (showError) setError("");
      } catch (e) {
        if (alive && showError) {
          setError(formatUserError(e, N_("common.loadFailed")));
        }
      } finally {
        if (alive && showError) setLoading(false);
      }
    };
    const onSourceChanged = (event: Event) => {
      const snapshot = extractSourceChangedSnapshot(event);
      if (snapshot) {
        setState(snapshot);
        setLoading(false);
        setError("");
        return;
      }
      void load(false);
    };
    const refreshOrg = () => {
      try { setOrganization(readSourceOrganization()); } catch { /* 保留当前内存排序 */ }
    };
    const refreshRecent = () => {
      setRecentIds(readRecentSourceIds());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.sourceOrganization || event.key === null) refreshOrg();
      if (event.key === STORAGE_KEYS.recentSources || event.key === null) refreshRecent();
    };
    refreshOrg();
    refreshRecent();
    void load(true);
    const onCatalogChanged = (event: Event) => setState(prev => applySourceCatalogChange(prev, event));
    window.addEventListener("hg:source-changed", onSourceChanged);
    window.addEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
    window.addEventListener("hg:source-org-changed", refreshOrg);
    window.addEventListener(RECENT_SOURCES_CHANGED_EVENT, refreshRecent);
    window.addEventListener("storage", onStorage);
    return () => {
      alive = false;
      window.removeEventListener("hg:source-changed", onSourceChanged);
      window.removeEventListener(SOURCE_CATALOG_CHANGED_EVENT, onCatalogChanged);
      window.removeEventListener("hg:source-org-changed", refreshOrg);
      window.removeEventListener(RECENT_SOURCES_CHANGED_EVENT, refreshRecent);
      window.removeEventListener("storage", onStorage);
    };
  }, [retryTick]);

  const sources = state?.sources ?? [];
  const archivedCount = useMemo(
    () => sources.filter((src) => organizationEntry(organization, src.id).archived && !src.active).length,
    [sources, organization],
  );
  const orderedSources = useMemo(() => {
    const sorted = sortSourcesWithPinned(sources, organization);
    if (showArchived) return sorted;
    return sorted.filter((src) => src.active || !organizationEntry(organization, src.id).archived);
  }, [sources, organization, showArchived]);
  const recentQuickSources = useMemo(() => {
    if (orderedSources.length <= 3) return [];
    const byId = new Map(sources.map((src) => [src.id, src]));
    const picked: typeof sources = [];
    for (const id of recentIds) {
      const src = byId.get(id);
      if (!src || src.active || organizationEntry(organization, src.id).archived) continue;
      picked.push(src);
      if (picked.length >= 4) break;
    }
    return picked;
  }, [orderedSources.length, sources, recentIds, organization]);
  const handleClose = () => { if (!busyId) onClose(); };

  const activate = async (id: string, active: boolean) => {
    if (busyId) return;
    if (active) {
      onClose();
      return;
    }
    setBusyId(id);
    setError("");
    try {
      const next = await api.sourceActivate(id);
      setState(next);
      notifySourceChanged(next);
      onClose();
    } catch (e) {
      setError(formatUserError(e, N_("network.switchFailed")));
    } finally {
      setBusyId("");
    }
  };

  return (
    <TvModal
      id="tv-source-switcher"
      title={tr("common.switchSource")}
      onClose={handleClose}
      footer={
        <div className="tv-options tv-source-switch-footer" data-tv-region="tv-source-switcher-actions">
          {archivedCount > 0 && (
            <button data-tv-focus="switch-src-archived" aria-pressed={showArchived} disabled={!!busyId} onClick={() => setShowArchived((prev) => !prev)}>
              {showArchived ? tr("source.hideArchived") : tr("source.showArchivedCount", archivedCount)}
            </button>
          )}
          <button data-tv-focus="switch-src-manage" disabled={!!busyId} onClick={() => { onClose(); onManage(); }}>
            {tr("common.manageSources")}
          </button>
        </div>
      }
    >
      {loading && sources.length === 0 ? (
        <p className="tv-source-switch-empty" role="status">{tr("common.loadingPending")}</p>
      ) : error && sources.length === 0 ? (
        <>
          <p role="alert" className="tv-lan-error">{error}</p>
          <div className="tv-options" data-tv-region="tv-source-switcher-retry">
            <button data-tv-focus="switch-src-retry" data-tv-initial="" onClick={() => setRetryTick((n) => n + 1)}>
              {tr("common.retry")}
            </button>
          </div>
        </>
      ) : sources.length === 0 ? (
        <p className="tv-source-switch-empty">{tr("source.noInstalledVideoSources")}</p>
      ) : (
        <>
          {error && <p role="alert" className="tv-lan-error">{error}</p>}
          {recentQuickSources.length > 0 && (
            <div className="tv-options" role="group" aria-label={tr("source.recentSources")} data-tv-region="tv-source-switcher-recent">
              {recentQuickSources.map((src) => {
                const displayName = sourceDisplayName(src, organization);
                return (
                  <button
                    key={src.id}
                    data-tv-focus={`switch-src-recent-${src.id}`}
                    disabled={!!busyId}
                    onClick={() => void activate(src.id, src.active)}
                  >
                    {displayName}
                  </button>
                );
              })}
            </div>
          )}
          <div className="tv-source-list" role="radiogroup" aria-label={tr("common.switchSource")} data-tv-region="tv-source-switcher-list" data-tv-columns="1">
            {orderedSources.map((src) => {
              const switching = busyId === src.id;
              const entry = organizationEntry(organization, src.id);
              const pinned = entry.pinned;
              const displayName = sourceDisplayName(src, organization);
              return (
                <button
                  key={src.id}
                  className={`tv-source-switch-item${src.active ? " is-active" : ""}${pinned ? " is-pinned" : ""}`}
                  role="radio"
                  aria-checked={src.active}
                  data-tv-focus={`switch-src-${src.id}`}
                  data-tv-initial={src.active ? "" : undefined}
                  disabled={!!busyId}
                  onClick={() => void activate(src.id, src.active)}
                >
                  <span className="tv-source-head">
                    <span className="tv-source-name">{displayName}</span>
                    {entry.alias && entry.alias !== src.name && (
                      <span className="tv-source-ver">{src.name}</span>
                    )}
                    <span className="tv-source-ver">v{src.version}</span>
                    {pinned && <span className="tv-badge tv-badge-pin">{tr("source.pinned")}</span>}
                    {entry.archived && <span className="tv-badge">{tr("source.archived")}</span>}
                    {isDemoOfflineSource(src) && <span className="tv-badge">{tr("common.demo")}</span>}
                  </span>
                  <span className="tv-source-switch-status">
                    {switching ? tr("settings.switching") : src.active ? tr("common.active") : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </TvModal>
  );
}
