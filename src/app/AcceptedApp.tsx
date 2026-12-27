import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useLibrarySource } from "../shared/model/librarySource";
import App from "./App";
import { isMobile, platform, type SourceStateSnapshot } from "../shared/api/api";
import { exitApp } from "../shared/lib/appLifecycle";
import { runBack, subscribeNativeBack, syncOhosBackIntercept, useHasBackConsumer } from "../shared/lib/back";
import { useEdgeSwipeBack } from "../shared/ui/hooks/useEdgeSwipeBack";
import { usePendingDeepLink } from "../shared/lib/deepLink";
import { installAndroidBrowserFetchBridge } from "../shared/lib/sourceBrowserFetch";
import { usePendingSourceFile, type PendingSourceFile } from "../shared/lib/sourceFileImport";
import { AppProvider, useNavigation, usePreferences, useSourceState } from "../shared/model/store";
import { checkAppUpdateInBackground, useAppUpdateDialog } from "../shared/model/appUpdater";
import { watchUpdateChecks } from "../shared/lib/updateSchedule";
import { tr, useLocale } from "../shared/i18n";
import { syncNativeVerifyTitle } from "../shared/lib/systemTheme";
import SleepTimerHost from "../shared/ui/SleepTimerHost";
import { ToastHost } from "../shared/ui/ui";
import ErrorBoundary from "../shared/ui/ErrorBoundary";
import { initAutoLine, setAutoLineSupported } from "../shared/network/autoLine";

const DesktopWindowBar = lazy(() => import("./shell/DesktopWindowBar").then((module) => ({ default: module.DesktopWindowBar })));
const ResizeHandles = lazy(() => import("./shell/ResizeHandles"));
const QuickLanguageBar = lazy(() => import("../shared/ui/QuickLanguageBar"));
const Settings = lazy(() => import("../features/settings/Settings"));
const SourceOnboarding = lazy(() => import("./startup/SourceOnboarding"));
const SourceImportPrompt = lazy(() => import("./SourceImportPrompt"));
const UpdateDialogHost = lazy(() => import("../features/settings/UpdateDialog"));
const OledBurnInGuard = lazy(() => import("../shared/ui/OledBurnInGuard"));
const BrowserVerifyOverlay = lazy(() => import("../shared/ui/BrowserVerifyOverlay"));

const supportsCssMax = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("top", "max(1px, 2px)");
function preSourceShellStyle(): CSSProperties | undefined {
  if (!isMobile) return undefined;
  const minBottom = platform === "android" ? "24px" : "16px";
  return (supportsCssMax
    ? {
        "--sat": "max(var(--native-sat, 0px), env(safe-area-inset-top, 0px), 12px)",
        "--sab": `max(var(--native-sab, 0px), env(safe-area-inset-bottom, 0px), ${minBottom})`,
        "--sal": "max(var(--native-sal, 0px), env(safe-area-inset-left, 0px))",
        "--sar": "max(var(--native-sar, 0px), env(safe-area-inset-right, 0px))",
      }
    : {
        "--sat": "var(--native-sat, 12px)",
        "--sab": `var(--native-sab, ${minBottom})`,
        "--sal": "var(--native-sal, 0px)",
        "--sar": "var(--native-sar, 0px)",
      }) as CSSProperties;
}

type ImportRequest = { kind: "link"; input: string } | { kind: "file"; file: PendingSourceFile };

function DeepLinkImportPrompt({
  link,
  clearLink,
  file,
  clearFile,
  onImported,
}: {
  link: string | null;
  clearLink: () => void;
  file: PendingSourceFile | null;
  clearFile: (id: string) => void;
  onImported: () => void;
}) {
  const [request, setRequest] = useState<ImportRequest | null>(null);
  useEffect(() => {
    if (request) return;
    if (link) setRequest({ kind: "link", input: link });
    else if (file) setRequest({ kind: "file", file });
  }, [request, link, file]);
  if (!request) return null;
  const clear = () => {
    if (request.kind === "file") clearFile(request.file.id);
    else clearLink();
    setRequest(null);
  };
  return (
    <Suspense fallback={null}>
      <SourceImportPrompt
        key={request.kind === "file" ? `file:${request.file.id}` : `link:${request.input}`}
        input={request.kind === "file" ? request.file.input : request.input}
        file={request.kind === "file" ? request.file : undefined}
        onClose={clear} onImported={onImported}
      />
    </Suspense>
  );
}

function LazyUpdateDialogHost() {
  const open = useAppUpdateDialog() !== null;
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <UpdateDialogHost />
    </Suspense>
  );
}

function LazyOledBurnInGuard() {
  const { oledGuard } = usePreferences();
  if (!oledGuard) return null;
  return (
    <Suspense fallback={null}>
      <OledBurnInGuard enabled />
    </Suspense>
  );
}

function NativeVerifyTitleSync() {
  const locale = useLocale();
  useEffect(() => {
    syncNativeVerifyTitle(tr("source.browserVerifyTitle"), {
      saveLabel: tr("source.browserCaptureSave"),
      reloadLabel: tr("common.refresh"),
      cancelLabel: tr("common.cancel"),
    });
  }, [locale]);
  return null;
}

function PreSourceShell({
  sourceState,
  readyForApp,
  settingsOpen,
  setSettingsOpen,
  refreshSourceState,
  hasPendingImport,
}: {
  sourceState: SourceStateSnapshot;
  readyForApp: boolean;
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  refreshSourceState: () => void;
  hasPendingImport: boolean;
}) {
  const [wide, setWide] = useState(() => window.innerWidth >= 600);
  const updateDialogOpen = useAppUpdateDialog() !== null;
  const hasBackConsumer = useHasBackConsumer();
  const settingsLayerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onResize = () => setWide(window.innerWidth >= 600);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const closePreSourceSettings = useCallback(() => {
    setSettingsOpen(false);
    refreshSourceState();
  }, [setSettingsOpen, refreshSourceState]);

  useEdgeSwipeBack(settingsLayerRef, isMobile && settingsOpen, closePreSourceSettings);

  const preSourceBackRef = useRef<() => void>(() => {});
  preSourceBackRef.current = () => {
    if (runBack()) return;
    if (settingsOpen) {
      closePreSourceSettings();
      return;
    }
    if (platform === "android") {
      exitApp().catch(() => {});
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) {
        if (e.key === "Escape") t.blur();
        return;
      }
      if (e.key === "Escape") preSourceBackRef.current();
    };
    window.addEventListener("keydown", onKey);
    const unsubNative = subscribeNativeBack(platform, () => preSourceBackRef.current());
    return () => {
      window.removeEventListener("keydown", onKey);
      unsubNative();
    };
  }, []);

  useEffect(() => {
    syncOhosBackIntercept(platform, hasBackConsumer || settingsOpen);
  }, [hasBackConsumer, settingsOpen]);

  return (
    <div className={`fixed inset-0 ${isMobile ? "bg-bg" : "flex flex-col bg-canvas win-root"} plat-${platform}`} style={preSourceShellStyle()}>
      {!isMobile && (
        <Suspense fallback={<div className="win-titlebar shrink-0 w-full" aria-hidden />}>
          <DesktopWindowBar />
        </Suspense>
      )}
      <div className={isMobile ? "absolute inset-0" : "relative flex-1 min-h-0 overflow-hidden bg-bg"}>
        {!readyForApp && (
          <div
            className={`hg-onboarding-shell absolute inset-0 flex flex-col bg-bg ${isMobile ? "is-mobile" : ""} ${settingsOpen ? "ios-layer-hidden" : ""}`}
            aria-hidden={settingsOpen || undefined}
            inert={settingsOpen || undefined}
          >
            <div className="relative flex-1 min-h-0">
              <Suspense fallback={null}>
                <SourceOnboarding
                  state={sourceState}
                  onChanged={refreshSourceState}
                  onOpenSettings={() => setSettingsOpen(true)}
                />
              </Suspense>
            </div>
            {!(settingsOpen || updateDialogOpen || hasPendingImport) && (
              <Suspense fallback={null}>
                <QuickLanguageBar surface="launch" docked />
              </Suspense>
            )}
          </div>
        )}
        {settingsOpen && (
          <div ref={settingsLayerRef} className="absolute inset-0 bg-bg z-10">
            <Suspense fallback={null}>
              <Settings wide={wide} onBack={closePreSourceSettings} />
            </Suspense>
          </div>
        )}
        <ToastHost />
      </div>
      {!isMobile && (platform === "windows" || platform === "linux") && (
        <Suspense fallback={null}>
          <ResizeHandles />
        </Suspense>
      )}
    </div>
  );
}

function SourceGate() {
  const { sourceState, activeSource, refreshSourceState } = useSourceState();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pendingDeepLink, clearPendingDeepLink] = usePendingDeepLink();
  const [pendingSourceFile, clearPendingSourceFile] = usePendingSourceFile();

  useEffect(() => watchUpdateChecks(checkAppUpdateInBackground), []);

  useEffect(() => installAndroidBrowserFetchBridge(), []);

  const library = useLibrarySource();
  const { tab, setTab } = useNavigation();
  useLayoutEffect(() => {
    if (library.id) setTab("home", "root");
  }, [library.id, setTab]);
  const libraryEntry = !!library.id || tab === "library";
  const readyForApp = libraryEntry ||
    sourceState === "unsupported" ||
    (sourceState !== null && Boolean(sourceState.activeSourceId));
  const showPreSource = sourceState !== null && sourceState !== "unsupported" && (!readyForApp || settingsOpen);

  const autoLineSupported =
    !libraryEntry && readyForApp && (sourceState === "unsupported" || Boolean(activeSource?.capabilities.lines));

  useEffect(() => {
    setAutoLineSupported(autoLineSupported);
    if (autoLineSupported) {
      initAutoLine();
    }
  }, [autoLineSupported]);

  if (sourceState === null) return null;
  return (
    <>
      <NativeVerifyTitleSync />
      {showPreSource ? (
        <PreSourceShell
          sourceState={sourceState}
          readyForApp={readyForApp}
          settingsOpen={settingsOpen}
          setSettingsOpen={setSettingsOpen}
          refreshSourceState={refreshSourceState}
          hasPendingImport={Boolean(pendingDeepLink || pendingSourceFile)}
        />
      ) : (
        <ErrorBoundary name="app-shell" edition="standard">
          <App />
        </ErrorBoundary>
      )}
      <LazyUpdateDialogHost />
      <DeepLinkImportPrompt
        link={pendingDeepLink}
        clearLink={clearPendingDeepLink}
        file={pendingSourceFile}
        clearFile={clearPendingSourceFile}
        onImported={refreshSourceState}
      />
      <SleepTimerHost />
      <LazyOledBurnInGuard />
      {!isMobile && (
        <Suspense fallback={null}>
          <BrowserVerifyOverlay />
        </Suspense>
      )}
    </>
  );
}

/** Account restore, line probes and content requests begin only after agreement and source activation. */
export default function AcceptedApp() {
  return <AppProvider><SourceGate /></AppProvider>;
}
