import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  hostOf,
  type InstalledSourceSummary,
  type LineItem,
  type LineState,
  type SourceStateSnapshot,
} from "../shared/api/api";
import { classifyApiError, formatSourceImportError } from "../shared/api/errorFormat";
import { tr, trDynamic } from "../shared/i18n";
import { buildDemoOfflinePackageJson, isDemoOfflineSource } from "../shared/lib/demoSource";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import {
  EMPTY_ORGANIZATION,
  normalizeSourceAlias,
  organizationEntry,
  readSourceOrganization,
  sortSourcesWithPinned,
  SOURCE_ALIAS_LIMIT,
  sourceDisplayName,
  type SourceOrganization,
  updateOrganizationEntry,
  updateSourceOrganization,
} from "../shared/model/sourceOrganization";
import { pickLine, setAutoLine } from "../shared/network/autoLine";
import { STORAGE_KEYS } from "../shared/storage/storage";
import { focusElement, useRemoteScope, type RemoteKey } from "./remote";
import { TV_COOKIES_UPDATED_DOM_EVENT } from "./siteAccessError";
import { TvModal } from "./ui";

const ALIAS_KEYS = [
  "A", "B", "C", "D", "E", "F", "G", "H", "I",
  "J", "K", "L", "M", "N", "O", "P", "Q", "R",
  "S", "T", "U", "V", "W", "X", "Y", "Z", "0",
  "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "-", "_", " ", "del", "clear",
] as const;

const isDigitKey = (key: RemoteKey): key is "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" =>
  key.length === 1 && key >= "0" && key <= "9";

export type SourceCardStatus = { text: string; isError?: boolean };

type Props = {
  active: boolean;
  isSettingsVisible: () => boolean;
  allowLines: boolean;
  busy: boolean;
  sources: SourceStateSnapshot | null;
  setSources: (next: SourceStateSnapshot) => void;
  lines: LineState | null;
  setLines: (next: LineState | null) => void;
  auto: boolean;
  setAuto: (next: boolean) => void;
  mirrors: LineItem[];
  mirrorError: string;
  readMirrors: () => Promise<void>;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  showInfo: (text: string) => void;
  showError: (text: string) => void;
  onGoSync: () => void;
  formatError: (error: unknown, fallback?: string) => string;
};

export default function SettingsSourcesPanel({
  active,
  isSettingsVisible,
  allowLines,
  busy,
  sources,
  setSources,
  lines,
  setLines,
  auto,
  setAuto,
  mirrors,
  mirrorError,
  readMirrors,
  run,
  showInfo,
  showError,
  onGoSync,
  formatError,
}: Props) {
  const [managingSources, setManagingSources] = useState(false);
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<string>>(() => new Set());
  const [batchRemoveConfirm, setBatchRemoveConfirm] = useState(false);
  const [pendingRemoveSource, setPendingRemoveSource] = useState<InstalledSourceSummary | null>(null);
  const [editingAliasSource, setEditingAliasSource] = useState<InstalledSourceSummary | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");
  const [sourceStatuses, setSourceStatuses] = useState<Record<string, SourceCardStatus>>({});
  const [cookieCounts, setCookieCounts] = useState<Record<string, number>>({});
  const [organization, setOrganization] = useState<SourceOrganization>(() => {
    try { return readSourceOrganization(); } catch { return EMPTY_ORGANIZATION; }
  });
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const refreshOrg = () => {
      try { setOrganization(readSourceOrganization()); } catch { /* 保留当前内存排序，绝不覆写损坏存储 */ }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.sourceOrganization || event.key === null) refreshOrg();
    };
    refreshOrg();
    window.addEventListener("hg:source-org-changed", refreshOrg);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("hg:source-org-changed", refreshOrg);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const refreshCookies = () => {
      void api
        .sourceCookieListAll()
        .then((items) => {
          if (!alive) return;
          const next: Record<string, number> = {};
          for (const item of items) {
            next[item.sourceId] = item.status.cookieCount;
          }
          setCookieCounts(next);
        })
        .catch(() => {});
    };
    refreshCookies();
    window.addEventListener(TV_COOKIES_UPDATED_DOM_EVENT, refreshCookies);
    window.addEventListener("hg:source-changed", refreshCookies);
    return () => {
      alive = false;
      window.removeEventListener(TV_COOKIES_UPDATED_DOM_EVENT, refreshCookies);
      window.removeEventListener("hg:source-changed", refreshCookies);
    };
  }, [active, sources]);

  const resetBatchState = () => {
    setManagingSources(false);
    setSelectedSourceIds(new Set());
    setBatchRemoveConfirm(false);
  };

  useEffect(() => {
    if (!active) {
      resetBatchState();
      setPendingRemoveSource(null);
      setEditingAliasSource(null);
    }
  }, [active]);

  // Reset batch-manage state if the Settings tab or main shell becomes hidden.
  useEffect(() => {
    if (!active || !managingSources) return;
    const checkHidden = () => {
      if (!isSettingsVisible()) {
        resetBatchState();
        setPendingRemoveSource(null);
        setEditingAliasSource(null);
      }
    };
    checkHidden();
    const targets: HTMLElement[] = [];
    let el = panelRef.current?.parentElement ?? null;
    while (el && el !== document.body) {
      targets.push(el);
      el = el.parentElement;
    }
    if (!targets.length || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(checkHidden);
    targets.forEach((node) => observer.observe(node, { attributes: true, attributeFilter: ["hidden"] }));
    return () => observer.disconnect();
  }, [active, managingSources, isSettingsVisible]);

  // Pressing Back while in batch-manage mode exits batch mode instead of leaving Settings.
  useRemoteScope({
    id: "settings-source-batch",
    priority: 50,
    onKey: (key) => {
      if (
        key !== "back" ||
        !active ||
        !managingSources ||
        batchRemoveConfirm ||
        pendingRemoveSource ||
        editingAliasSource ||
        !isSettingsVisible()
      ) {
        return false;
      }
      resetBatchState();
      requestAnimationFrame(() => {
        focusElement(document.querySelector<HTMLElement>('[data-tv-focus="src-batch-toggle"]'));
      });
      return true;
    },
  });

  const setCardStatus = (id: string, status: SourceCardStatus) => {
    setSourceStatuses((prev) => ({ ...prev, [id]: status }));
  };

  const clearCardStatuses = (ids: readonly string[]) => {
    setSourceStatuses((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of ids) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const installedSources = sources?.sources || [];
  const orderedSources = useMemo(
    () => sortSourcesWithPinned(installedSources, organization),
    [installedSources, organization],
  );
  const validSelectedIds = orderedSources.filter((s) => selectedSourceIds.has(s.id)).map((s) => s.id);
  const selectedCount = validSelectedIds.length;
  const availableLines = [...new Map([...(lines?.fixed || []), ...mirrors].map((line) => [line.url, line])).values()];

  const togglePin = (src: InstalledSourceSummary) => {
    if (busy) return;
    const wasPinned = organizationEntry(organization, src.id).pinned;
    try {
      const next = updateSourceOrganization((prev) =>
        updateOrganizationEntry(prev, src.id, { pinned: !wasPinned }),
      );
      setOrganization(next);
      const focusId = `src-pin-${src.id}`;
      requestAnimationFrame(() => {
        const root = panelRef.current;
        if (!root) return;
        const buttons = root.querySelectorAll<HTMLElement>("[data-tv-focus]");
        for (let i = 0; i < buttons.length; i++) {
          if (buttons[i].dataset.tvFocus === focusId) {
            focusElement(buttons[i]);
            return;
          }
        }
      });
    } catch {
      showError(tr("source.couldNotSaveVideoSourcePreferences"));
    }
  };
  const toggleArchive = (src: InstalledSourceSummary) => {
    if (busy) return;
    const wasArchived = organizationEntry(organization, src.id).archived;
    try {
      const next = updateSourceOrganization((prev) =>
        updateOrganizationEntry(prev, src.id, { archived: !wasArchived }),
      );
      setOrganization(next);
      showInfo(wasArchived ? tr("source.unarchivedSource") : tr("source.archivedSource"));
    } catch {
      showError(tr("source.couldNotSaveVideoSourcePreferences"));
    }
  };

  useRemoteScope({
    id: "settings-source-alias",
    priority: 120,
    onKey: (key) => {
      if (!active || !editingAliasSource || busy || !isDigitKey(key)) return false;
      setAliasDraft((prev) => (prev.length < SOURCE_ALIAS_LIMIT ? prev + key : prev));
      return true;
    },
  });

  const handleAliasKey = (token: (typeof ALIAS_KEYS)[number]) => {
    if (token === "clear") {
      setAliasDraft("");
      return;
    }
    if (token === "del") {
      setAliasDraft((prev) => Array.from(prev).slice(0, -1).join(""));
      return;
    }
    setAliasDraft((prev) => (prev.length < SOURCE_ALIAS_LIMIT ? prev + token : prev));
  };

  const openAliasEditor = (src: InstalledSourceSummary) => {
    if (busy) return;
    setAliasDraft(organizationEntry(organization, src.id).alias);
    setEditingAliasSource(src);
  };

  const saveAlias = (rawAlias: string) => {
    const target = editingAliasSource;
    if (!target || busy) return;
    try {
      const next = updateSourceOrganization((prev) =>
        updateOrganizationEntry(prev, target.id, { alias: normalizeSourceAlias(rawAlias) }),
      );
      setOrganization(next);
      setEditingAliasSource(null);
      const focusId = `src-alias-${target.id}`;
      requestAnimationFrame(() => {
        const root = panelRef.current;
        if (!root) return;
        const buttons = root.querySelectorAll<HTMLElement>("[data-tv-focus]");
        for (let i = 0; i < buttons.length; i++) {
          if (buttons[i].dataset.tvFocus === focusId) {
            focusElement(buttons[i]);
            return;
          }
        }
      });
    } catch {
      showError(tr("source.couldNotSaveVideoSourcePreferences"));
    }
  };

  if (!active) return null;

  const activeInstalledSource = sources?.activeSourceId
    ? installedSources.find((s) => s.id === sources.activeSourceId)
    : undefined;

  return (
    <div ref={panelRef}>
      <p>
        {tr(
          "tv.sourcesInstalledActive",
          installedSources.length,
          activeInstalledSource
            ? sourceDisplayName(activeInstalledSource, organization)
            : (sources?.activeSourceId || tr("common.notSet")),
        )}
      </p>
      <div className="tv-options" data-tv-region={managingSources ? "source-batch-actions" : "source-actions"}>
        {managingSources ? (
          <>
            <button
              key="sel-all"
              data-tv-focus="src-sel-all"
              disabled={busy}
              onClick={() => setSelectedSourceIds(new Set(installedSources.map((s) => s.id)))}
            >
              {tr("common.selectAll")}
            </button>
            <button
              key="sel-inactive"
              data-tv-focus="src-sel-inactive"
              disabled={busy}
              onClick={() => setSelectedSourceIds(new Set(installedSources.filter((s) => !s.active).map((s) => s.id)))}
            >
              {tr("source.inactive")}
            </button>
            <button
              key="sel-clear"
              data-tv-focus="src-sel-clear"
              disabled={busy}
              onClick={() => setSelectedSourceIds(new Set())}
            >
              {tr("common.clearShort")}
            </button>
            <button
              key="rm-batch"
              className="tv-danger-btn"
              data-tv-focus="src-rm-batch"
              disabled={busy || selectedCount === 0}
              onClick={() => setBatchRemoveConfirm(true)}
            >
              {tr("tv.remove", selectedCount)}
            </button>
          </>
        ) : (
          <>
            <button key="go-sync" data-tv-focus="src-go-sync" onClick={onGoSync}>
              {tr("lan.quickTransfer")}
            </button>
            {!installedSources.some((s) => isDemoOfflineSource(s)) && (
              <button
                key="try-demo"
                data-tv-focus="src-try-demo"
                disabled={busy}
                onClick={() => void run(async () => {
                  await api.sourceImport(buildDemoOfflinePackageJson(), true);
                  const next = await api.sourceState();
                  setSources(next);
                  notifySourceChanged(next);
                }, tr("source.offlineDemoSourceEnabled"))}
              >
                {tr("source.tryOfflineDemoSource")}
              </button>
            )}
          </>
        )}
        {(managingSources || installedSources.length >= 2) && (
          <button
            key="batch-toggle"
            data-tv-focus="src-batch-toggle"
            disabled={busy}
            onClick={() => {
              setManagingSources((v) => {
                if (v) setSelectedSourceIds(new Set());
                return !v;
              });
            }}
          >
            {managingSources ? tr("common.done") : tr("common.batchManage")}
          </button>
        )}
      </div>

      <div
        className="tv-source-list"
        data-tv-region={managingSources ? "source-batch-list" : undefined}
        data-tv-columns={managingSources ? "1" : undefined}
      >
        {orderedSources.map((src) => {
          const entry = organizationEntry(organization, src.id);
          const pinned = entry.pinned;
          const displayName = sourceDisplayName(src, organization);
          if (managingSources) {
            const metaParts = [`v${src.version}`];
            if (entry.alias && entry.alias !== src.name) metaParts.unshift(src.name);
            if (pinned) metaParts.push(tr("source.pinned"));
            if (src.active) metaParts.push(tr("common.active"));
            return (
              <button
                key={src.id}
                className="tv-source-pick"
                role="checkbox"
                aria-checked={selectedSourceIds.has(src.id)}
                data-tv-focus={`src-pick-${src.id}`}
                disabled={busy}
                onClick={() => setSelectedSourceIds((prev) => {
                  const next = new Set(prev);
                  if (next.has(src.id)) next.delete(src.id);
                  else next.add(src.id);
                  return next;
                })}
              >
                <span className="tv-source-name">{displayName}</span>
                <span className="tv-source-meta">{metaParts.join(" · ")}</span>
              </button>
            );
          }
          const cardStatus = sourceStatuses[src.id];
          const isDemo = isDemoOfflineSource(src);
          const cookieCount = cookieCounts[src.id] ?? 0;
          return (
            <div key={src.id} className={`tv-source-card${src.active ? " is-active" : ""}${pinned ? " is-pinned" : ""}`}>
              <div className="tv-source-head">
                <span className="tv-source-name">{displayName}</span>
                {entry.alias && entry.alias !== src.name && (
                  <span className="tv-source-ver">{src.name}</span>
                )}
                <span className="tv-source-ver">v{src.version}</span>
                {pinned && <span className="tv-badge tv-badge-pin">{tr("source.pinned")}</span>}
                {organizationEntry(organization, src.id).archived && <span className="tv-badge">{tr("source.archived")}</span>}
                {isDemo && <span className="tv-badge">{tr("common.demo")}</span>}
                {src.active && <span className="tv-badge">{tr("common.active")}</span>}
                {!isDemo && cookieCount > 0 && (
                  <span className="tv-badge tv-badge-cookie">{tr("tv.cookieCountBadge", cookieCount)}</span>
                )}
              </div>
              <div className="tv-source-actions-row" data-tv-region={`source-row-${src.id}`}>
                {src.active ? (
                  <button
                    data-tv-focus={`src-off-${src.id}`}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      const next = await api.sourceActivate(null);
                      setSources(next);
                      notifySourceChanged(next);
                    }, tr("source.disabled"))}
                  >
                    {tr("common.disable")}
                  </button>
                ) : (
                  <button
                    data-tv-focus={`src-act-${src.id}`}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      const next = await api.sourceActivate(src.id);
                      setSources(next);
                      notifySourceChanged(next);
                    }, tr("tv.enabled", displayName))}
                  >
                    {tr("common.enable")}
                  </button>
                )}
                <button
                  data-tv-focus={`src-pin-${src.id}`}
                  aria-pressed={pinned}
                  disabled={busy}
                  onClick={() => togglePin(src)}
                >
                  {pinned ? tr("source.unpin") : tr("source.pin")}
                </button>
                <button
                  data-tv-focus={`src-archive-${src.id}`}
                  aria-pressed={organizationEntry(organization, src.id).archived}
                  disabled={busy}
                  onClick={() => toggleArchive(src)}
                >
                  {organizationEntry(organization, src.id).archived ? tr("source.unarchive") : tr("source.archive")}
                </button>
                <button
                  data-tv-focus={`src-alias-${src.id}`}
                  disabled={busy}
                  onClick={() => openAliasEditor(src)}
                >
                  {tr("settings.sourceAlias")}
                </button>
                <button
                  data-tv-focus={`src-test-${src.id}`}
                  disabled={busy}
                  onClick={() => void run(async () => {
                    try {
                      const r = await api.sourceTest(src.id);
                      const text = r.ok
                        ? tr("source.okMsItems", r.ms, r.itemCount)
                        : tr("tv.testFailed", r.error ? classifyApiError(r.error).message : tr("common.failed"));
                      setCardStatus(src.id, { text, isError: !r.ok });
                      if (r.ok) showInfo(text);
                      else showError(text);
                    } catch (e) {
                      const text = tr("tv.testFailed", formatError(e));
                      setCardStatus(src.id, { text, isError: true });
                      showError(text);
                    }
                  }, "")}
                >
                  {tr("source.test")}
                </button>
                {src.updateUrls.length > 0 && (
                  <button
                    data-tv-focus={`src-upd-${src.id}`}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      try {
                        const r = await api.sourceCheckUpdate(src.id);
                        const next = await api.sourceState();
                        setSources(next);
                        if (r.updated) {
                          notifySourceChanged(next);
                        }
                        const text = r.updated
                          ? tr("source.updatedToV", r.toVersion)
                          : tr("source.upToDateV", r.fromVersion);
                        setCardStatus(src.id, { text, isError: false });
                        showInfo(text);
                      } catch (e) {
                        const rawMsg = formatSourceImportError(e).message.replace(/^Error:\s*/i, "").trim();
                        const text = rawMsg ? trDynamic(rawMsg) : tr("common.failed");
                        setCardStatus(src.id, { text, isError: true });
                        showError(text);
                      }
                    }, "")}
                  >
                    {tr("i18n.update")}
                  </button>
                )}
                {src.previousVersion && (
                  <button
                    data-tv-focus={`src-rb-${src.id}`}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      const r = await api.sourceRollback(src.id);
                      const next = await api.sourceState();
                      setSources(next);
                      notifySourceChanged(next);
                      const text = tr("source.rolledBackToV", r.version);
                      setCardStatus(src.id, { text, isError: false });
                      showInfo(text);
                    }, "")}
                  >
                    {tr("source.rollback")}
                  </button>
                )}
                {!isDemo && (
                  <button
                    data-tv-focus={`src-cookie-lan-${src.id}`}
                    disabled={busy}
                    onClick={onGoSync}
                  >
                    {tr("tv.receiveCookiesViaLan")}
                  </button>
                )}
                {!isDemo && cookieCount > 0 && (
                  <button
                    data-tv-focus={`src-cookie-clear-${src.id}`}
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await api.sourceClearCookies(src.id);
                      setCookieCounts((prev) => ({ ...prev, [src.id]: 0 }));
                      setCardStatus(src.id, { text: tr("source.siteAccessCleared"), isError: false });
                    }, tr("source.siteAccessCleared"))}
                  >
                    {tr("source.siteAccessClearCookies")}
                  </button>
                )}
                <button
                  className="tv-danger-btn"
                  data-tv-focus={`src-rm-${src.id}`}
                  disabled={busy}
                  onClick={() => setPendingRemoveSource(src)}
                >
                  {tr("common.remove")}
                </button>
              </div>
              {cardStatus && (
                <p
                  className={`tv-source-card-status${cardStatus.isError ? " is-error" : ""}`}
                  role={cardStatus.isError ? "alert" : "status"}
                >
                  {cardStatus.text}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {allowLines && (
        <>
          <h3 id="tv-lines-label">{tr("network.line")}</h3>
          <p>{tr("network.current", lines ? (hostOf(lines.base) || tr("common.notSet")) : tr("tv.loading2"))}</p>
          <div className="tv-options tv-settings-stack-gap" data-tv-region="line-controls">
            <button
              disabled={busy}
              role="switch"
              aria-checked={auto}
              data-tv-focus="auto-line"
              onClick={() => void run(async () => {
                await setAutoLine(!auto);
                setAuto(!auto);
              })}
            >
              {auto ? tr("tv.autoLineSelectionOn") : tr("tv.autoLineSelectionOff")}
            </button>
            <button
              data-tv-focus="pick-line"
              disabled={busy || !auto}
              onClick={() => void run(async () => {
                await pickLine("tv-settings", true);
                setLines(await api.lineState());
              })}
            >
              {tr("tv.recheckAvailableLines")}
            </button>
            <button
              data-tv-focus="refresh-mirrors"
              disabled={busy}
              onClick={() => void run(readMirrors, tr("tv.mirrorLinesUpdated"))}
            >
              {tr("tv.refreshMirrorLines")}
            </button>
          </div>
          {mirrorError && <p role="alert" className="tv-lan-error">{mirrorError}</p>}
          {availableLines.length > 0 && (
            <div role="radiogroup" aria-labelledby="tv-lines-label" data-tv-region="line-options" data-tv-columns="1">
              {availableLines.map((line) => (
                <button
                  key={line.url}
                  data-tv-focus={`line-${line.url}`}
                  role="radio"
                  aria-checked={lines?.base === line.url}
                  disabled={busy}
                  onClick={() => void run(async () => {
                    await setAutoLine(false);
                    setAuto(false);
                    await api.lineSet(line.url);
                    window.dispatchEvent(new Event("hg:line-changed"));
                    setLines(await api.lineState());
                  })}
                >
                  {line.name ? trDynamic(line.name) : hostOf(line.url)}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {editingAliasSource && (
        <TvModal
          id="tv-edit-source-alias"
          title={tr("settings.sourceAlias")}
          onClose={() => { if (!busy) setEditingAliasSource(null); }}
          footer={
            <div className="tv-options" data-tv-region="edit-source-alias-actions">
              <button
                type="button"
                data-tv-focus="alias-cancel"
                disabled={busy}
                onClick={() => setEditingAliasSource(null)}
              >
                {tr("common.cancel")}
              </button>
              {(aliasDraft.trim() || organizationEntry(organization, editingAliasSource.id).alias) && (
                <button
                  type="button"
                  data-tv-focus="alias-clear"
                  disabled={busy}
                  onClick={() => saveAlias("")}
                >
                  {tr("settings.sourceAliasClear")}
                </button>
              )}
              <button
                type="button"
                className="tv-primary"
                data-tv-initial=""
                data-tv-focus="alias-save"
                disabled={busy}
                onClick={() => saveAlias(aliasDraft)}
              >
                {tr("common.save")}
              </button>
            </div>
          }
        >
          <p>{tr("settings.sourceAliasHint")}</p>
          <div className="tv-lan-name-preview" role="status">
            {aliasDraft || "—"}
          </div>
          <div className="tv-lan-name-keypad" data-tv-region="source-alias-keypad" data-tv-columns="9">
            {ALIAS_KEYS.map((token) => (
              <button
                key={token === " " ? "space" : token}
                type="button"
                data-tv-focus={`alias-key-${token === " " ? "space" : token}`}
                disabled={busy}
                onClick={() => handleAliasKey(token)}
              >
                {token === "del"
                  ? tr("common.delete")
                  : token === "clear"
                    ? tr("common.clearShort")
                    : token === " "
                      ? "␣"
                      : token}
              </button>
            ))}
          </div>
        </TvModal>
      )}

      {pendingRemoveSource && (
        <TvModal
          id="tv-remove-source-confirm"
          title={tr("tv.confirmRemoveSourceTitle", sourceDisplayName(pendingRemoveSource, organization))}
          hideClose
          compact
          onClose={() => { if (!busy) setPendingRemoveSource(null); }}
        >
          <p>{tr("tv.confirmRemoveSourceBody")}</p>
          <div className="tv-options" data-tv-region="remove-source-confirm">
            <button
              data-tv-initial=""
              data-tv-focus="remove-source-cancel"
              disabled={busy}
              onClick={() => setPendingRemoveSource(null)}
            >
              {tr("common.cancel")}
            </button>
            <button
              className="tv-danger-btn"
              data-tv-focus="remove-source-ok"
              disabled={busy}
              onClick={() => {
                const target = pendingRemoveSource;
                void run(async () => {
                  let next: SourceStateSnapshot;
                  try {
                    next = await api.sourceRemove(target.id);
                  } catch (e) {
                    setPendingRemoveSource(null);
                    throw e;
                  }
                  setSources(next);
                  clearCardStatuses([target.id]);
                  setPendingRemoveSource(null);
                  notifySourceChanged(next);
                }, tr("common.removed"));
              }}
            >
              {tr("common.remove2")}
            </button>
          </div>
        </TvModal>
      )}

      {batchRemoveConfirm && (
        <TvModal
          id="tv-batch-remove-sources"
          title={tr("tv.removeVideoSources", selectedCount)}
          hideClose
          compact
          onClose={() => { if (!busy) setBatchRemoveConfirm(false); }}
        >
          <p>{tr("tv.selectedSourcesWillBeUninstalledFrom")}</p>
          <div className="tv-options" data-tv-region="batch-remove-confirm">
            <button
              data-tv-initial=""
              data-tv-focus="batch-remove-cancel"
              disabled={busy}
              onClick={() => setBatchRemoveConfirm(false)}
            >
              {tr("common.cancel")}
            </button>
            <button
              className="tv-danger-btn"
              data-tv-focus="batch-remove-ok"
              disabled={busy}
              onClick={() => void run(async () => {
                const ids = (sources?.sources || []).filter((s) => selectedSourceIds.has(s.id)).map((s) => s.id);
                if (!ids.length) {
                  setBatchRemoveConfirm(false);
                  return;
                }
                let next: SourceStateSnapshot;
                try {
                  next = await api.sourceRemoveMany(ids);
                } catch (e) {
                  setBatchRemoveConfirm(false);
                  throw e;
                }
                setSources(next);
                clearCardStatuses(ids);
                resetBatchState();
                notifySourceChanged(next);
                showInfo(tr("source.removedVideoSources", ids.length));
              }, "")}
            >
              {tr("common.remove2")}
            </button>
          </div>
        </TvModal>
      )}
    </div>
  );
}
