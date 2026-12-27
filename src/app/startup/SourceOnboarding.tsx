import { lazy, Suspense, useId, useRef, useState } from "react";
import {
  api, isMobile,
  type SourceStateSnapshot, type SubscriptionPreview, type SubscriptionSiteInput,
} from "../../shared/api/api";
import { formatSourceImportError, formatUserError } from "../../shared/api/errorFormat";
import { selectLibrary } from "../../shared/model/librarySource";
import { useNavigationActions, useToast } from "../../shared/model/store";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { Button, Surface, TextArea } from "../../shared/ui/ios/controls";
import ProjectFeedbackButton from "../../shared/ui/ProjectFeedbackButton";
import AppUpdateDot from "../../shared/ui/AppUpdateDot";
import { IClipboard, IFileText, ILink, IScan, ISettings, Logo } from "../../shared/ui/icons";
import { LanInterconnectIcon } from "../../features/settings/lan/lanIcons";
import { formatI18nList, formatNamedError, N_, tr } from "../../shared/i18n";
import { pasteText } from "../../shared/lib/clipboard";
import { buildDemoOfflinePackageJson } from "../../shared/lib/demoSource";
import { notifySourceChanged } from "../../shared/lib/sourceEvents";
import { LiveSourceTransferProgress, SourceTransferSpinner } from "../../shared/ui/SourceTransferProgressCard";

const DIRECT_PASTE_IMPORT_BYTES = 64 * 1024;

const SubscriptionPicker = lazy(() => import("../../features/settings/SubscriptionPicker"));
const TvQrSyncModal = lazy(() => import("../../features/settings/TvQrSyncModal"));
const LanInterconnect = lazy(() => import("../../features/settings/LanInterconnect"));

export default function SourceOnboarding({
  state,
  onChanged,
  onOpenSettings,
}: {
  state: SourceStateSnapshot;
  onChanged: () => void;
  onOpenSettings: () => void;
}) {
  const toast = useToast();
  const { setTab } = useNavigationActions();
  const openLibrary = (adding: boolean) => {
    setTab("library", "root");
    selectLibrary("", "", adding);
  };
  const sourceOrganization = useSourceOrganization();
  const updateDescription = useId();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorNetwork, setErrorNetwork] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [lanOpen, setLanOpen] = useState(false);
  const [lanTarget, setLanTarget] = useState<string | null>(null);
  const [subscription, setSubscription] = useState<SubscriptionPreview | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const notify = () => {
    notifySourceChanged();
    onChanged();
  };

  const doImport = async (inputOverride?: string, alreadyBusy = false) => {
    const fromOverride = typeof inputOverride === "string";
    const raw = (fromOverride ? inputOverride : draft).trim();
    if (!raw || (!alreadyBusy && busy)) return;
    if (!alreadyBusy) setBusy(true);
    setError("");
    setErrorNetwork(false);
    try {
      const res = await api.sourceResolveImport(raw, true);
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
        if (!fromOverride) setDraft("");
        toast(
          res.failed.length > 0
            ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
            : tr("app.importedVideoSources", res.imported.length),
          res.failed.length > 0 ? "info" : "ok",
        );
        notify();
        return;
      }
      if (!fromOverride) setDraft("");
      toast(tr("common.importedV", res.summary.name, res.summary.version), "ok");
      notify();
    } catch (e) {
      const formatted = formatSourceImportError(e);
      setError(formatted.message);
      setErrorNetwork(formatted.networkish);
    } finally {
      setBusy(false);
    }
  };

  const confirmSubscription = async (items: SubscriptionSiteInput[]) => {
    if (busy || !items.length) return;
    setBusy(true);
    setError("");
    try {
      const res = await api.sourceImportSubscription(items, true);
      if (!res.imported.length) {
        // 全部失败：留在订阅清单并展示失败原因，便于调整勾选后重试。
        setError(res.failed.length > 0
          ? tr(
              "app.sitesFailedToImport",
              res.failed.length,
              formatI18nList(res.failed.map((f) => formatNamedError(f.name, formatSourceImportError(f.error).message))),
            )
          : tr("common.failed"));
        return;
      }
      setSubscription(null);
      setDraft("");
      toast(
        res.failed.length > 0
          ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
          : tr("app.importedVideoSources", res.imported.length),
        res.failed.length > 0 ? "info" : "ok",
      );
      notify();
    } catch (e) {
      setError(formatUserError(e, N_("common.failed")));
    } finally {
      setBusy(false);
    }
  };

  const pasteClipboard = async () => {
    try {
      const text = (await pasteText()).trim();
      if (!text) {
        toast(tr("source.clipboardIsEmpty"), "info");
      } else if (text.length > DIRECT_PASTE_IMPORT_BYTES) {
        void doImport(text);
      } else {
        setDraft(text);
      }
    } catch {
      toast(tr("source.failedToReadClipboardPleasePaste"), "info");
    }
  };

  const onFilePick = async (file: File | undefined) => {
    if (!file || busy) return;
    setBusy(true);
    setError("");
    setErrorNetwork(false);
    let raw = "";
    try {
      raw = (await file.text()).trim();
    } catch {
      setErrorNetwork(false);
      setError(tr("app.failedToReadFile"));
      setBusy(false);
      return;
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
    if (!raw) {
      setErrorNetwork(false);
      setError(tr("app.theSourceFileIsEmpty"));
      setBusy(false);
      return;
    }
    await doImport(raw, true);
  };

  const activateExisting = async (id: string, name: string) => {
    setBusy(true);
    setError("");
    setErrorNetwork(false);
    try {
      await api.sourceActivate(id);
      toast(tr("source.enabled", name), "ok");
      notify();
    } catch (e) {
      setError(formatUserError(e, N_("common.failed")));
    } finally {
      setBusy(false);
    }
  };

  const tryDemoOffline = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setErrorNetwork(false);
    try {
      await api.sourceImport(buildDemoOfflinePackageJson(), true);
      toast(tr("source.offlineDemoSourceEnabled"), "ok");
      notify();
    } catch (e) {
      setError(formatUserError(e, N_("common.failed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="absolute inset-0 bg-bg flex flex-col overflow-hidden">
      <div
        className={`hg-onboarding-topbar shrink-0 flex items-center ${isMobile ? "is-mobile justify-between" : "justify-end"}`}
      >
        {isMobile && (
          <div className="flex items-center gap-2">
            <Logo size={24} />
            <span className="text-[15px] font-bold text-on">HGhubX</span>
          </div>
        )}
        <Button
          variant={isMobile ? "secondary" : undefined}
          onClick={onOpenSettings}
          aria-describedby={updateDescription}
          className={isMobile ? "min-h-11 px-3.5 rounded-(--r-ctl) text-[13px] inline-flex items-center gap-1.5 pressable" : "h-9 px-3.5 rounded-(--r-ctl) bg-s2 text-[13px] text-on inline-flex items-center gap-1.5 pressable"}
        >
          <span className="relative inline-flex"><ISettings size={15} /><AppUpdateDot descriptionId={updateDescription} /></span>
          <span>{tr("nav.settings")}</span>
        </Button>
      </div>

      <div className={`hg-onboarding-body flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col items-center ${isMobile ? "is-mobile" : ""}`}>
        <div className="hg-onboarding-inner w-full my-auto shrink-0">
          <div className="hg-onboarding-hero">
            <div className="hg-onboarding-hero-icon rounded-(--r-md) bg-s2 flex items-center justify-center text-primary shrink-0">
              <ILink size={22} />
            </div>
            <h1 className="text-[20px] font-bold text-on">{tr("common.importSource")}</h1>
          </div>

          <Surface className="rounded-(--r-lg) bg-s2 p-4 space-y-3">
            {subscription ? (
              <>
                {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
                <LiveSourceTransferProgress kind="import" active={busy} />
                <Suspense fallback={null}>
                  <SubscriptionPicker
                    preview={subscription}
                    busy={busy}
                    onCancel={() => { setSubscription(null); setError(""); }}
                    onConfirm={confirmSubscription}
                  />
                </Suspense>
              </>
            ) : (
              <>
                <div className={`hg-onboarding-actions ${isMobile ? "is-mobile" : ""}`} data-count={isMobile ? 4 : 3}>
                  <Button
                    variant={isMobile ? "secondary" : undefined}
                    onClick={() => { setLanTarget(null); setLanOpen(true); }}
                    className={isMobile ? "hg-onboarding-action rounded-(--r-ctl) text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 pressable" : "hg-onboarding-action h-8 min-h-0 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on inline-flex items-center justify-center gap-1.5 pressable"}
                  >
                    <LanInterconnectIcon size={14} />
                    <span>{tr("lan.quickReceive")}</span>
                  </Button>
                  {isMobile && (
                    <Button variant="secondary" onClick={() => setScanOpen(true)} className="hg-onboarding-action rounded-(--r-ctl) text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 pressable">
                      <IScan size={14} />
                      <span>{tr("source.scan")}</span>
                    </Button>
                  )}
                  <Button variant={isMobile ? "secondary" : undefined} onClick={pasteClipboard} className={isMobile ? "hg-onboarding-action rounded-(--r-ctl) text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 pressable" : "hg-onboarding-action h-8 min-h-0 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on inline-flex items-center justify-center gap-1.5 pressable"}>
                    <IClipboard size={14} />
                    <span>{tr("source.paste")}</span>
                  </Button>
                  <Button variant={isMobile ? "secondary" : undefined} disabled={busy} onClick={() => fileRef.current?.click()} className={isMobile ? "hg-onboarding-action rounded-(--r-ctl) text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 pressable" : "hg-onboarding-action h-8 min-h-0 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on inline-flex items-center justify-center gap-1.5 pressable"}>
                    <IFileText size={14} />
                    <span>{tr("source.file")}</span>
                  </Button>
                  <input ref={fileRef} type="file" accept=".json,.hgsrc,.txt" className="hidden" onChange={(e) => void onFilePick(e.target.files?.[0])} />
                </div>
                <TextArea
                  aria-label={tr("common.importSource")}
                  placeholder={tr("source.importPlaceholder")}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="hg-onboarding-textarea w-full p-3 rounded-(--r-sm) bg-s1 text-[13px] text-on font-mono resize-none"
                />
                {error && (
                  <div role="alert" className="text-[12px] text-danger break-words space-y-2">
                    <p>{error}</p>
                    {errorNetwork && (
                      <Button
                        variant="secondary"
                        onClick={onOpenSettings}
                        className={isMobile ? "min-h-11 px-3.5 py-2 rounded-(--r-ctl) text-[12.5px] font-medium inline-flex items-center gap-1.5 pressable" : "h-8 min-h-0 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on inline-flex items-center gap-1 pressable"}
                      >
                        <ISettings size={14} />
                        <span>{tr("source.networkAndProxySettings")}</span>
                      </Button>
                    )}
                  </div>
                )}
                <LiveSourceTransferProgress kind="import" active={busy} />
                <Button
                  disabled={busy || !draft.trim()}
                  aria-busy={busy || undefined}
                  onClick={() => void doImport()}
                  className="w-full min-h-11 rounded-(--r-ctl) brand-grad text-[14px] font-semibold pressable"
                >
                  {busy ? (
                    <span className="inline-flex items-center justify-center gap-2">
                      <SourceTransferSpinner size="sm" tone="on-primary" />
                      <span>{tr("common.importing")}</span>
                    </span>
                  ) : tr("common.import")}
                </Button>
              </>
            )}
          </Surface>

          {"__TAURI_INTERNALS__" in window && (
            <Surface className="rounded-(--r-lg) bg-s2 p-3.5 flex flex-wrap items-center gap-3">
              <span className="flex-1 text-[13px] font-medium text-on">{tr("library.title")}</span>
              <Button variant="secondary" disabled={busy} className="min-h-11 px-3" onClick={() => openLibrary(false)}>{tr("account.manage")}</Button>
              <Button variant="secondary" disabled={busy} className="min-h-11 px-3" onClick={() => openLibrary(true)}>{tr("library.addServer")}</Button>
            </Surface>
          )}

          <Surface className="rounded-(--r-lg) bg-s2 p-3.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-on">{tr("source.tryOfflineDemoSource")}</div>
            </div>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void tryDemoOffline()}
              className={isMobile ? "shrink-0 min-h-11 px-3.5 py-2 rounded-(--r-ctl) text-[12.5px] font-medium pressable disabled:opacity-50" : "shrink-0 h-8 min-h-0 px-3.5 rounded-(--r-ctl) bg-s3 text-[12px] font-medium text-on pressable disabled:opacity-50"}
            >
              {tr("source.tryDemo")}
            </Button>
          </Surface>

          <Surface className="rounded-(--r-lg) bg-s2 p-2 space-y-2">
            <ProjectFeedbackButton channel="issues" />
            <ProjectFeedbackButton channel="telegram" className="px-2.5" />
          </Surface>

          {state.sources.length > 0 && (
            <Surface className="rounded-(--r-lg) bg-s2 p-3.5 space-y-2">
              <div className="text-[12px] font-semibold text-dim">{tr("i18n.installed")}</div>
              {state.sources.map((src) => {
                const displayName = sourceDisplayName(src, sourceOrganization);
                return (
                  <div key={src.id} className="flex items-center gap-2 py-1">
                    <div className="flex-1 min-w-0 text-[13px] font-medium text-on truncate">
                      {displayName} <span className="text-[11px] text-mut font-mono">v{src.version}</span>
                    </div>
                    <Button disabled={busy} onClick={() => void activateExisting(src.id, displayName)} className={isMobile ? "min-h-11 px-3.5 py-2 rounded-(--r-ctl) bg-primary text-[12.5px] font-medium text-on-primary pressable" : "h-8 min-h-0 px-3.5 rounded-(--r-ctl) bg-primary text-[12px] font-medium text-on-primary pressable"}>
                      {tr("common.enable")}
                    </Button>
                  </div>
                );
              })}
            </Surface>
          )}
        </div>
      </div>
      {isMobile && scanOpen && (
        <Suspense fallback={null}>
          <TvQrSyncModal
            open={scanOpen}
            initialView="scan"
            onClose={() => setScanOpen(false)}
            onLanTarget={(raw) => {
              setScanOpen(false);
              setLanTarget(raw);
              setLanOpen(true);
            }}
            onSuccess={notify}
            onSubscription={(p) => { setError(""); setSubscription(p); }}
          />
        </Suspense>
      )}
      {lanOpen && (
        <Suspense fallback={null}>
          <LanInterconnect
            open={lanOpen}
            initialTarget={lanTarget}
            onClose={() => { setLanOpen(false); setLanTarget(null); }}
            onSourcesChanged={notify}
          />
        </Suspense>
      )}
    </div>
  );
}
