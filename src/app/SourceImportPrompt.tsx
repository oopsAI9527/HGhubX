import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isMobile,
  type SourceImportPreview,
  type SourcePreviewItem,
  type SourceResolveResult,
  type SubscriptionPreview,
  type SubscriptionSiteInput,
} from "../shared/api/api";
import { formatSourceImportError, formatUserError } from "../shared/api/errorFormat";
import { copyText } from "../shared/lib/clipboard";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import type { PendingSourceFile } from "../shared/lib/sourceFileImport";
import {
  collectPreviewCapabilities,
  extractPreviewInputHost,
  formatOriginDisplay,
  formatPackageBytes,
  previewInstallStatusMeta,
  previewSignatureMeta,
  previewSingleActionLabel,
  sourcePreviewMonogram,
  summarizeBundlePreview,
} from "../shared/lib/sourceImportPreview";
import { LiveSourceTransferProgress, SourceTransferSpinner } from "../shared/ui/SourceTransferProgressCard";
import { useToast } from "../shared/model/store";
import { formatI18nList, formatNamedError, N_, tr, useLocale } from "../shared/i18n";
import {
  IChevronDown,
  IChevronUp,
  IClose,
  IGlobe,
  IInfo,
  ILayers,
  ILockF,
  IRefresh,
} from "../shared/ui/icons";
import { Button } from "../shared/ui/ios/controls";
import { DialogHeader, Modal, Sheet } from "../shared/ui/ui";
import SourceCheckbox from "../features/settings/SourceCheckbox";
import {
  assignImportGroups,
  EMPTY_GROUP_SELECTION,
  type GroupSelection,
  SourceGroupPicker,
} from "../features/settings/SourceGroupPicker";
import "./source-import-preview.css";

const SubscriptionPicker = lazy(() => import("../features/settings/SubscriptionPicker"));
const MAX_VISIBLE_DOMAINS = 5;

function ImportAlertIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4.5" />
      <circle cx="12" cy="16" r=".9" fill="currentColor" stroke="none" />
    </svg>
  );
}

function isPreviewExpiredError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return raw.includes("error.sourceImportPreviewExpired");
}

function RawSourceDisclosure({ input, toast }: { input: string; toast: (msg: string, tone?: "ok" | "info") => void }) {
  const [expanded, setExpanded] = useState(false);
  const onCopy = () => {
    void copyText(input)
      .then(() => toast(tr("common.linkCopied"), "ok"))
      .catch(() => toast(tr("common.copyFailed"), "info"));
  };
  return (
    <div className="hg-imp-footnote">
      <div className="hg-imp-footnote-row">
        <span className="hg-imp-footnote-note">
          <IInfo size={13} />
          <span>{tr("source.previewNoRunBeforeConfirm")}</span>
        </span>
        <button
          type="button"
          className="hg-imp-link-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span>{expanded ? tr("source.previewHideSourceLink") : tr("source.previewViewSourceLink")}</span>
          {expanded ? <IChevronUp size={13} /> : <IChevronDown size={13} />}
        </button>
      </div>
      {expanded && (
        <div className="hg-imp-raw-box">
          <div className="hg-imp-raw-code">{input}</div>
          <button type="button" className="hg-imp-copy-btn pressable" onClick={onCopy}>
            {tr("lan.copyAddress")}
          </button>
        </div>
      )}
    </div>
  );
}

function SinglePreviewDetails({
  item,
  input,
  toast,
}: {
  item: SourcePreviewItem;
  input: string;
  toast: (msg: string, tone?: "ok" | "info") => void;
}) {
  const [showAllDomains, setShowAllDomains] = useState(false);
  const sig = previewSignatureMeta(item.signature);
  const capabilities = useMemo(() => collectPreviewCapabilities(item), [item]);
  const domains = useMemo(
    () => item.origins.map(formatOriginDisplay).filter(Boolean),
    [item.origins],
  );
  const visibleDomains = showAllDomains ? domains : domains.slice(0, MAX_VISIBLE_DOMAINS);
  const hiddenDomainCount = Math.max(0, domains.length - visibleDomains.length);
  const description = item.description.trim();

  return (
    <>
      {description && <p className="hg-imp-desc">{description}</p>}

      <div className="hg-imp-meta-grid">
        <span className={`hg-imp-meta-chip ${sig.verified ? "is-verified" : "is-muted"}`}>
          {sig.verified ? <ILockF size={12} /> : <IInfo size={12} />}
          <span>{sig.label}</span>
          {sig.fingerprint && <span className="hg-imp-fp">{sig.fingerprint}</span>}
        </span>
        {item.networkMode === "browser" && (
          <span className="hg-imp-meta-chip is-accent">
            <IGlobe size={12} />
            <span>{tr("source.previewBrowserMode")}</span>
          </span>
        )}
        {item.hasUpdateUrls && (
          <span className="hg-imp-meta-chip is-muted">
            <IRefresh size={12} />
            <span>{tr("source.previewAutoUpdateSupported")}</span>
          </span>
        )}
      </div>

      {capabilities.length > 0 && (
        <section className="hg-imp-section">
          <div className="hg-imp-eyebrow">{tr("source.previewCapabilities")}</div>
          <div className="hg-imp-chips">
            {capabilities.map((label) => (
              <span key={label} className="hg-imp-chip">{label}</span>
            ))}
          </div>
        </section>
      )}

      {domains.length > 0 && (
        <section className="hg-imp-section">
          <div className="hg-imp-eyebrow">{tr("source.previewDomains")}</div>
          <div className="hg-imp-chips">
            {visibleDomains.map((host) => (
              <span key={host} className="hg-imp-chip is-domain" title={host}>{host}</span>
            ))}
            {hiddenDomainCount > 0 && (
              <button
                type="button"
                className="hg-imp-chip-more pressable"
                onClick={() => setShowAllDomains(true)}
              >
                +{hiddenDomainCount}
              </button>
            )}
          </div>
        </section>
      )}

      <RawSourceDisclosure input={input} toast={toast} />
    </>
  );
}

export default function SourceImportPrompt({ input, file, onClose, onImported }: {
  input: string;
  file?: PendingSourceFile;
  onClose: () => void;
  onImported: () => void;
}) {
  useLocale();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [groupSelection, setGroupSelection] = useState<GroupSelection>(EMPTY_GROUP_SELECTION);
  const [error, setError] = useState("");
  const [subscription, setSubscription] = useState<SubscriptionPreview | null>(null);

  // Deep-link preview state (only active when `!file`).
  const isDeepLink = !file;
  const [previewLoading, setPreviewLoading] = useState(isDeepLink);
  const [previewError, setPreviewError] = useState("");
  const [preview, setPreview] = useState<SourceImportPreview | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const previewReqRef = useRef(0);
  const activePreviewIdRef = useRef<string | null>(null);
  const bundleItems = useMemo(
    () => (preview?.kind === "bundle" ? preview.items : []),
    [preview],
  );
  const bundleSummary = useMemo(() => summarizeBundlePreview(bundleItems), [bundleItems]);

  const readError = !file?.error ? "" : file.error === "too_large"
    ? tr("app.theSourceFileExceedsTheSize")
    : file.error === "empty" ? tr("app.theSourceFileIsEmpty")
    : file.error === "invalid_json" ? tr("app.theFileIsNotAValid")
    : tr("app.failedToReadFile");
  const canImportFile = Boolean(file && !readError && (file.hasPayload || input));

  const discardStagedPreview = useCallback((id?: string | null) => {
    const target = id ?? activePreviewIdRef.current;
    if (!target) return;
    if (activePreviewIdRef.current === target) {
      activePreviewIdRef.current = null;
    }
    void api.sourceDiscardPreview(target).catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewReqRef.current += 1;
      discardStagedPreview();
    };
  }, [discardStagedPreview]);

  const close = useCallback(() => {
    previewReqRef.current += 1;
    discardStagedPreview();
    setGroupSelection(EMPTY_GROUP_SELECTION);
    setSubscription(null);
    setError("");
    setPreviewError("");
    onClose();
  }, [discardStagedPreview, onClose]);

  const loadPreview = useCallback(async () => {
    if (!isDeepLink || !input) return;
    const reqId = ++previewReqRef.current;
    discardStagedPreview();
    setPreviewLoading(true);
    setPreviewError("");
    setError("");
    setPreview(null);
    setGroupSelection(EMPTY_GROUP_SELECTION);
    setSelectedIds(new Set());
    try {
      const res = await api.sourcePreviewImport(input);
      if (!mountedRef.current || previewReqRef.current !== reqId) {
        if (res.kind !== "subscription") {
          void api.sourceDiscardPreview(res.previewId).catch(() => {});
        }
        return;
      }
      if (res.kind === "subscription") {
        setSubscription(res.preview);
        return;
      }
      activePreviewIdRef.current = res.previewId;
      setPreview(res);
      if (res.kind === "bundle") {
        setSelectedIds(new Set(res.items.map((item) => item.id)));
      }
    } catch (e) {
      if (!mountedRef.current || previewReqRef.current !== reqId) return;
      setPreviewError(formatSourceImportError(e).message);
    } finally {
      if (mountedRef.current && previewReqRef.current === reqId) {
        setPreviewLoading(false);
      }
    }
  }, [isDeepLink, input, discardStagedPreview]);

  useEffect(() => {
    if (!isDeepLink) return;
    void loadPreview();
  }, [isDeepLink, loadPreview]);

  const handleResolveOutcome = (res: SourceResolveResult) => {
    if (res.kind === "subscription") {
      setSubscription(res.preview);
      return;
    }
    if (res.kind === "bundleImported") {
      const failedNote = res.failed.length > 0
        ? tr(
            "app.sitesFailedToImport",
            res.failed.length,
            formatI18nList(res.failed.map((f) => formatNamedError(f.name, formatSourceImportError(f.error).message))),
          )
        : "";
      if (!res.imported.length) {
        setError(failedNote || tr("common.failed"));
        return;
      }
      const groupWarning = assignImportGroups(res.imported.map((source) => source.id), groupSelection);
      activePreviewIdRef.current = null;
      close();
      notifySourceChanged();
      toast(
        groupWarning || (res.failed.length > 0
          ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
          : tr("app.importedVideoSources", res.imported.length)),
        groupWarning || res.failed.length > 0 ? "info" : "ok",
      );
      onImported();
      return;
    }
    const groupWarning = assignImportGroups([res.summary.id], groupSelection);
    activePreviewIdRef.current = null;
    close();
    notifySourceChanged();
    toast(groupWarning || tr("common.importedV", res.summary.name, res.summary.version), groupWarning ? "info" : "ok");
    onImported();
  };

  const confirmImport = async () => {
    if (busyRef.current || readError) return;
    if (file) {
      if (!file.hasPayload && !input) return;
      busyRef.current = true;
      setBusy(true);
      setError("");
      try {
        const res = file.hasPayload
          ? await api.sourceResolveFileImport(file.id, true)
          : await api.sourceResolveImport(input, true);
        if (mountedRef.current) handleResolveOutcome(res);
      } catch (e) {
        setError(formatSourceImportError(e).message);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
      return;
    }

    if (!preview || preview.kind === "subscription" || preview.previewId !== activePreviewIdRef.current) return;
    const ids = preview.kind === "bundle" ? Array.from(selectedIds) : null;
    if (preview.kind === "bundle" && (!ids || ids.length === 0)) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api.sourceCommitPreview(preview.previewId, ids, true);
      if (!mountedRef.current || activePreviewIdRef.current !== preview.previewId) return;
      handleResolveOutcome(res);
    } catch (e) {
      if (!mountedRef.current || activePreviewIdRef.current !== preview.previewId) return;
      if (isPreviewExpiredError(e)) {
        activePreviewIdRef.current = null;
        setGroupSelection(EMPTY_GROUP_SELECTION);
        setPreview(null);
        setPreviewError(formatSourceImportError(e).message);
      } else {
        setError(formatSourceImportError(e).message);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const confirmSubscription = async (items: SubscriptionSiteInput[]) => {
    if (busyRef.current || !items.length) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api.sourceImportSubscription(items, true);
      if (!mountedRef.current) return;
      if (!res.imported.length) {
        setError(res.failed.length > 0
          ? tr(
              "app.sitesFailedToImport",
              res.failed.length,
              formatI18nList(res.failed.map((f) => formatNamedError(f.name, formatSourceImportError(f.error).message))),
            )
          : tr("common.failed"));
        return;
      }
      const groupWarning = assignImportGroups(res.imported.map((source) => source.id), groupSelection);
      close();
      notifySourceChanged();
      toast(
        groupWarning || (res.failed.length > 0
          ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
          : tr("app.importedVideoSources", res.imported.length)),
        groupWarning || res.failed.length > 0 ? "info" : "ok",
      );
      onImported();
    } catch (e) {
      setError(formatUserError(e, N_("common.failed")));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleClose = () => {
    if (!busyRef.current) close();
  };

  const groupPicker = (
    <div className="min-w-0 shrink-0">
      <SourceGroupPicker value={groupSelection} onChange={setGroupSelection} disabled={busy} />
    </div>
  );

  // External file import & subscription picker retain their existing compact Modal flow.
  if (file || subscription) {
    return (
      <Modal open onClose={handleClose} label={tr("common.importSource")} width={subscription ? 480 : 420} dismissible={!busy}>
        {subscription ? (
          <div className="min-w-0 min-h-0 scroll-y p-4 space-y-3">
            {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
            <LiveSourceTransferProgress kind="import" active={busy} />
            {groupPicker}
            <Suspense fallback={null}>
              <SubscriptionPicker
                preview={subscription}
                busy={busy}
                onCancel={handleClose}
                onConfirm={confirmSubscription}
              />
            </Suspense>
          </div>
        ) : (
          <>
            <DialogHeader title={tr("common.importSource")} onClose={handleClose} closeDisabled={busy} />
            <div className="min-w-0 min-h-0 scroll-y p-5 pt-4 space-y-3">
              <div className="select-text p-2.5 rounded-(--r-sm) bg-s3 text-[12px] text-on font-mono break-all max-h-28 overflow-y-auto">
                {file ? file.name : input}
              </div>
              {readError && <p role="alert" className="text-[12px] text-danger break-words">{readError}</p>}
              {canImportFile && groupPicker}
              {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
              <LiveSourceTransferProgress kind="import" active={busy} />
              <div className="flex gap-2 pt-1">
                <Button variant="secondary" disabled={busy} onClick={handleClose} className="flex-1 h-9 rounded-(--r-ctl) text-[13px] pressable">
                  {tr("common.close")}
                </Button>
                {canImportFile && (
                  <Button variant="primary" disabled={busy || !!readError} aria-busy={busy || undefined} onClick={() => void confirmImport()} className="flex-1 h-9 rounded-(--r-ctl) brand-grad text-[13px] font-semibold pressable">
                    {busy ? (
                      <span className="inline-flex items-center justify-center gap-1.5">
                        <SourceTransferSpinner size="sm" tone="on-primary" />
                        <span>{tr("common.importing")}</span>
                      </span>
                    ) : error ? tr("common.retry") : tr("common.import")}
                  </Button>
                )}
              </div>
            </div>
          </>
        )}
      </Modal>
    );
  }

  // Deep-link preview card (Desktop Modal / Mobile Sheet)
  const fallbackHost = extractPreviewInputHost(input);
  const displayHost = (preview && preview.sourceHost) || fallbackHost;
  const hostBadgeLabel = displayHost
    ? tr("source.previewFromHost", displayHost)
    : tr("source.previewFromShareCode");

  const selectedCount = preview?.kind === "bundle" ? selectedIds.size : 0;
  const allSelected = preview?.kind === "bundle" && bundleItems.length > 0 && selectedCount === bundleItems.length;

  const toggleBundleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectActionableOnly = () => {
    setSelectedIds(
      new Set(
        bundleItems
          .filter((item) => item.installStatus === "new" || item.installStatus === "upgrade")
          .map((item) => item.id),
      ),
    );
  };

  const toggleAllBundleItems = () => {
    if (allSelected) setSelectedIds(new Set());
    else setSelectedIds(new Set(bundleItems.map((item) => item.id)));
  };

  const dialogWidth = preview?.kind === "bundle" ? 500 : 460;

  const dialogBody = (
    <div data-sheet-body="" className={`hg-imp-dialog ${isMobile ? "is-mobile" : ""}`}>
      {!isMobile && (
        <DialogHeader
          title={tr("common.importSource")}
          onClose={handleClose}
          closeDisabled={busy}
        />
      )}

      {previewLoading ? (
        <>
          <header className="hg-imp-hero">
            <div className="hg-imp-hero-main">
              <div className="hg-imp-hero-left">
                <div className="hg-imp-emblem is-loading" aria-hidden="true">
                  <SourceTransferSpinner size="md" tone="primary" />
                </div>
                <div className="hg-imp-hero-copy">
                  <div className="hg-imp-hero-name">{tr("source.previewLoadingTitle")}</div>
                  <div className="hg-imp-hero-sub">
                    <span>{hostBadgeLabel}</span>
                  </div>
                </div>
              </div>
            </div>
            {isMobile && (
              <Button
                className="hg-imp-hero-close ios-icon-button"
                aria-label={tr("common.close")}
                onClick={handleClose}
              >
                <IClose size={18} />
              </Button>
            )}
          </header>

          <div className="hg-imp-body scroll-y" tabIndex={0}>
            <LiveSourceTransferProgress kind="import" active />
            <div className="hg-imp-skel-bar" style={{ height: 54 }} aria-hidden="true" />
            <div className="hg-imp-skel-chips" aria-hidden="true">
              <span className="hg-imp-skel-bar" style={{ width: 64, height: 26 }} />
              <span className="hg-imp-skel-bar" style={{ width: 78, height: 26 }} />
              <span className="hg-imp-skel-bar" style={{ width: 58, height: 26 }} />
              <span className="hg-imp-skel-bar" style={{ width: 92, height: 26 }} />
            </div>
          </div>

          <footer className="hg-imp-footer">
            <Button variant="secondary" onClick={handleClose} className="hg-imp-action-btn">
              {tr("common.cancel")}
            </Button>
          </footer>
        </>
      ) : previewError ? (
        <>
          <header className="hg-imp-hero is-error">
            <div className="hg-imp-hero-main">
              <div className="hg-imp-hero-left">
                <div className="hg-imp-emblem is-error" aria-hidden="true">
                  <ImportAlertIcon size={20} />
                </div>
                <div className="hg-imp-hero-copy">
                  <div className="hg-imp-hero-name">{tr("source.previewFailedTitle")}</div>
                  <div className="hg-imp-hero-sub">
                    <span>{hostBadgeLabel}</span>
                  </div>
                </div>
              </div>
            </div>
            {isMobile && (
              <Button
                className="hg-imp-hero-close ios-icon-button"
                aria-label={tr("common.close")}
                onClick={handleClose}
              >
                <IClose size={18} />
              </Button>
            )}
          </header>

          <div className="hg-imp-body scroll-y" tabIndex={0}>
            <div className="hg-imp-error-card" role="alert">
              <span className="hg-imp-error-icon" aria-hidden="true">
                <ImportAlertIcon size={16} />
              </span>
              <span>{previewError}</span>
            </div>
            <RawSourceDisclosure input={input} toast={toast} />
          </div>

          <footer className="hg-imp-footer">
            <Button variant="secondary" onClick={handleClose} className="hg-imp-action-btn">
              {tr("common.close")}
            </Button>
            <Button variant="primary" onClick={() => void loadPreview()} className="hg-imp-action-btn">
              {tr("common.retry")}
            </Button>
          </footer>
        </>
      ) : preview?.kind === "single" ? (() => {
        const item = preview.item;
        const statusMeta = previewInstallStatusMeta(item.installStatus);
        const sizeLabel = formatPackageBytes(item.codeBytes);
        const author = item.author.trim();
        return (
          <>
            <header className="hg-imp-hero">
              <div className="hg-imp-hero-main">
                <div className="hg-imp-hero-left">
                  <div className="hg-imp-emblem" aria-hidden="true">
                    {sourcePreviewMonogram(item.name, item.id)}
                  </div>
                  <div className="hg-imp-hero-copy">
                    <div className="hg-imp-hero-title-row">
                      <span className="hg-imp-hero-name">{item.name}</span>
                      <span className="hg-imp-ver-badge hg-imp-tnum">v{item.version}</span>
                    </div>
                    <div className="hg-imp-hero-sub">
                      <span className="hg-imp-status-pill is-hero">{statusMeta.label}</span>
                      {item.installedVersion && (
                        <span className="hg-imp-tnum">
                          {tr("update.currentV", item.installedVersion)}
                        </span>
                      )}
                      {author && (
                        <>
                          <span className="hg-imp-sep" aria-hidden="true">·</span>
                          <span>{author}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
                <div className="hg-imp-hero-right hg-imp-tnum">
                  <span className="hg-imp-host-pill" title={displayHost || undefined}>
                    <IGlobe size={11} />
                    <span>{hostBadgeLabel}</span>
                  </span>
                  {sizeLabel && <span className="hg-imp-hero-size">{sizeLabel}</span>}
                </div>
              </div>
              {isMobile && (
                <Button
                  className="hg-imp-hero-close ios-icon-button"
                  aria-label={tr("common.close")}
                  disabled={busy}
                  onClick={handleClose}
                >
                  <IClose size={18} />
                </Button>
              )}
            </header>

            <div className="hg-imp-body scroll-y" tabIndex={0}>
              {busy && <LiveSourceTransferProgress kind="import" active />}
              {error && (
                <div className="hg-imp-error-card" role="alert">
                  <span className="hg-imp-error-icon" aria-hidden="true">
                    <ImportAlertIcon size={16} />
                  </span>
                  <span>{error}</span>
                </div>
              )}
              {groupPicker}
              <SinglePreviewDetails item={item} input={input} toast={toast} />
            </div>

            <footer className="hg-imp-footer">
              <Button variant="secondary" disabled={busy} onClick={handleClose} className="hg-imp-action-btn">
                {tr("common.cancel")}
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void confirmImport()}
                className="hg-imp-action-btn"
              >
                {busy ? (
                  <>
                    <SourceTransferSpinner size="sm" tone="on-primary" />
                    <span>{tr("common.importing")}</span>
                  </>
                ) : previewSingleActionLabel(item.installStatus)}
              </Button>
            </footer>
          </>
        );
      })() : preview?.kind === "bundle" ? (
        <>
          <header className="hg-imp-hero">
            <div className="hg-imp-hero-main">
              <div className="hg-imp-hero-left">
                <div className="hg-imp-emblem" aria-hidden="true">
                  <ILayers size={21} />
                </div>
                <div className="hg-imp-hero-copy">
                  <div className="hg-imp-hero-title-row">
                    <span className="hg-imp-hero-name">
                      {tr("source.previewBundleTitle", bundleSummary.total)}
                    </span>
                  </div>
                  <div className="hg-imp-hero-sub hg-imp-tnum">
                    {bundleSummary.newCount > 0 && (
                      <span className="hg-imp-status-pill is-hero">
                        {tr("source.previewCountNew", bundleSummary.newCount)}
                      </span>
                    )}
                    {bundleSummary.upgradeCount > 0 && (
                      <span className="hg-imp-status-pill is-hero">
                        {tr("source.previewCountUpgrade", bundleSummary.upgradeCount)}
                      </span>
                    )}
                    {bundleSummary.otherInstalledCount > 0 && (
                      <span>{tr("source.previewCountInstalled", bundleSummary.otherInstalledCount)}</span>
                    )}
                  </div>
                </div>
              </div>
              <div className="hg-imp-hero-right">
                <span className="hg-imp-host-pill" title={displayHost || undefined}>
                  <IGlobe size={11} />
                  <span>{hostBadgeLabel}</span>
                </span>
              </div>
            </div>
            {isMobile && (
              <Button
                className="hg-imp-hero-close ios-icon-button"
                aria-label={tr("common.close")}
                disabled={busy}
                onClick={handleClose}
              >
                <IClose size={18} />
              </Button>
            )}
          </header>

          <div className="hg-imp-body scroll-y" tabIndex={0}>
            {busy && <LiveSourceTransferProgress kind="import" active />}
            {error && (
              <div className="hg-imp-error-card" role="alert">
                <span className="hg-imp-error-icon" aria-hidden="true">
                  <ImportAlertIcon size={16} />
                </span>
                <span>{error}</span>
              </div>
            )}

            {groupPicker}
            <div className="hg-imp-bundle-bar">
              <span className="hg-imp-bundle-count hg-imp-tnum">
                {tr("source.previewSelectedCount", selectedCount, bundleSummary.total)}
              </span>
              <div className="hg-imp-bundle-actions">
                {bundleSummary.actionableCount > 0 && bundleSummary.actionableCount < bundleSummary.total && (
                  <button
                    type="button"
                    disabled={busy}
                    className="hg-imp-mini-btn pressable"
                    onClick={selectActionableOnly}
                  >
                    {tr("source.previewSelectActionable")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  className="hg-imp-mini-btn pressable"
                  onClick={toggleAllBundleItems}
                >
                  {allSelected ? tr("lan.deselectAll") : tr("common.selectAll")}
                </button>
              </div>
            </div>

            <div className="hg-imp-bundle-list">
              {bundleItems.map((item) => {
                const checked = selectedIds.has(item.id);
                const statusMeta = previewInstallStatusMeta(item.installStatus);
                const sig = previewSignatureMeta(item.signature);
                const primaryDomain = item.origins.length > 0 ? formatOriginDisplay(item.origins[0]) : "";
                const author = item.author.trim();
                return (
                  <label
                    key={item.id}
                    className={`hg-imp-bundle-row ${checked ? "is-selected" : ""}`}
                  >
                    <SourceCheckbox
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleBundleItem(item.id)}
                    />
                    <div className="hg-imp-bundle-row-main">
                      <div className="hg-imp-bundle-row-top">
                        <span className="hg-imp-bundle-row-name">{item.name}</span>
                        <span className="hg-imp-bundle-ver hg-imp-tnum">
                          {item.installStatus === "upgrade" && item.installedVersion
                            ? `v${item.installedVersion} → v${item.version}`
                            : `v${item.version}`}
                        </span>
                        <span className={`hg-imp-status-pill is-${statusMeta.tone}`}>
                          {statusMeta.shortLabel}
                        </span>
                      </div>
                      <div className="hg-imp-bundle-row-meta">
                        {primaryDomain && (
                          <span className="hg-imp-bundle-domain" title={primaryDomain}>
                            {primaryDomain}
                          </span>
                        )}
                        {author && (
                          <>
                            {primaryDomain && <span className="hg-imp-sep" aria-hidden="true">·</span>}
                            <span>{author}</span>
                          </>
                        )}
                        {item.networkMode === "browser" && (
                          <>
                            {(primaryDomain || author) && <span className="hg-imp-sep" aria-hidden="true">·</span>}
                            <span>{tr("source.previewBrowserMode")}</span>
                          </>
                        )}
                        {sig.verified && (
                          <>
                            {(primaryDomain || author || item.networkMode === "browser") && (
                              <span className="hg-imp-sep" aria-hidden="true">·</span>
                            )}
                            <span className="inline-flex items-center gap-0.5">
                              <ILockF size={10} />
                              <span>{sig.label}</span>
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>

            {preview.invalid.length > 0 && (
              <div className="hg-imp-invalid-note" role="status">
                {tr(
                  "source.previewInvalidSkipped",
                  preview.invalid.length,
                  formatI18nList(preview.invalid.map((inv) => inv.name)),
                )}
              </div>
            )}

            <RawSourceDisclosure input={input} toast={toast} />
          </div>

          <footer className="hg-imp-footer">
            <Button variant="secondary" disabled={busy} onClick={handleClose} className="hg-imp-action-btn">
              {tr("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || selectedCount === 0}
              onClick={() => void confirmImport()}
              className="hg-imp-action-btn"
            >
              {busy ? (
                <>
                  <SourceTransferSpinner size="sm" tone="on-primary" />
                  <span>{tr("common.importing")}</span>
                </>
              ) : tr("source.importSelected", selectedCount)}
            </Button>
          </footer>
        </>
      ) : null}
    </div>
  );

  return isMobile
    ? <Sheet label={tr("common.importSource")} open onClose={handleClose} dismissible={!busy} avoidNativeKeyboard>{dialogBody}</Sheet>
    : <Modal label={tr("common.importSource")} open onClose={handleClose} width={dialogWidth} dismissible={!busy}>{dialogBody}</Modal>;
}
