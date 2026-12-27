import { useLibrarySource } from "../model/librarySource";
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "../api/api";
import { triggerHaptic } from "../lib/haptics";
import { notifySourceChanged } from "../lib/sourceEvents";
import { Button } from "./ios/controls";
import { useNavigation, useSourceState, useToast } from "../model/store";
import { openSourceSwitcher } from "../model/quickOverlays";
import { organizationEntry, quickSwitchCandidates, sourceDisplayName } from "../model/sourceOrganization";
import { useSourceOrganization } from "../model/useSourceOrganization";
import { readRecentSourceIds, RECENT_SOURCES_CHANGED_EVENT, STORAGE_KEYS } from "../storage/storage";
import { IChevronDown, ILayers } from "./icons";
import { SourceIconBadge } from "./SourceIconBadge";
import { tr } from "../i18n";

export function ActiveSourcePill({
  variant = "pill",
  collapsed = false,
  onClick,
  className = "",
}: {
  variant?: "pill" | "sidebar";
  collapsed?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const library = useLibrarySource();
  const tab = useNavigation()?.tab;
  const source = useSourceState() as ReturnType<typeof useSourceState> | null;
  const toast = useToast() as ReturnType<typeof useToast> | null;
  const organization = useSourceOrganization();
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSourceIds());
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);
  const switchingRef = useRef(false);

  useEffect(() => {
    if (variant !== "pill") return;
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
  }, [variant]);

  const installed = source && source.sourceState && source.sourceState !== "unsupported"
    ? source.sourceState.sources
    : [];
  const cycleList = useMemo(() => {
    if (variant !== "pill" || installed.length < 2) return [];
    const primary = quickSwitchCandidates(installed, organization, recentIds, 8);
    if (primary.length >= 2) return primary;
    return installed
      .filter((src) => src.active || !organizationEntry(organization, src.id).archived)
      .slice(0, 8);
  }, [variant, installed, organization, recentIds]);

  if (library.id || tab === "library" || (source?.sourceStateStatus === "ready" && !source.activeSource)) {
    const name = library.name || tr("library.title");
    const rail = variant === "sidebar";
    return <Button type="button" data-active-source-pill={rail ? "sidebar" : "header"}
      className={[(rail ? "win-source-pill" : "ios-source-pill"), "pressable", collapsed ? "is-compact" : "", className].join(" ")}
      aria-keyshortcuts={rail ? "Control+Shift+S Meta+Shift+S" : undefined}
      onClick={onClick ?? openSourceSwitcher} aria-label={tr("source.switchSourceCurrent", name)} title={name}>
      <span className={rail ? "win-nav-symbol" : "shrink-0"}><ILayers size={16} /></span>
      <span className={rail ? "win-nav-copy" : "truncate"}>{name}</span>
      <IChevronDown size={14} className={rail ? "win-source-chevron" : "shrink-0"} />
    </Button>;
  }
  if (!source || source.sourceStateStatus !== "ready" || !source.activeSource) return null;

  const activeSource = source.activeSource;
  const sourceName = sourceDisplayName(activeSource, organization);
  const label = tr("source.switchSourceCurrent", sourceName);
  const handleClick = onClick ?? openSourceSwitcher;

  if (variant === "sidebar") {
    return (
      <Button
        type="button"
        data-active-source-pill="sidebar"
        aria-label={label}
        aria-keyshortcuts="Control+Shift+S Meta+Shift+S"
        title={label}
        onClick={handleClick}
        className={`win-source-pill pressable ${collapsed ? "is-compact" : ""} ${className}`.trim()}
      >
        <span className="win-nav-symbol">
          <SourceIconBadge
            source={activeSource}
            displayName={sourceName}
            size="xs"
            fallbackIcon={<ILayers size={17} strokeWidth={1.7} />}
          />
        </span>
        <span className="win-nav-copy">{sourceName}</span>
        <IChevronDown size={14} className="win-source-chevron shrink-0" />
      </Button>
    );
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (cycleList.length < 2 || !event.isPrimary) return;
    suppressClickRef.current = false;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragRef.current;
    if (!start || start.id !== event.pointerId) return;
    dragRef.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 36 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
    suppressClickRef.current = true;
    if (switchingRef.current || cycleList.length < 2) return;
    const currentIndex = Math.max(0, cycleList.findIndex((src) => src.id === activeSource.id));
    const step = dx < 0 ? 1 : -1;
    const target = cycleList[(currentIndex + step + cycleList.length) % cycleList.length];
    if (!target || target.id === activeSource.id) return;
    const targetName = sourceDisplayName(target, organization);
    switchingRef.current = true;
    triggerHaptic("tap");
    void api.sourceActivate(target.id)
      .then((next) => {
        notifySourceChanged(next);
        toast?.(tr("settings.enabled", targetName), "ok");
      })
      .catch((error) => {
        toast?.(error instanceof Error ? error.message : tr("network.switchFailed"), "info");
      })
      .finally(() => {
        switchingRef.current = false;
      });
  };
  const onPointerCancel = () => {
    dragRef.current = null;
  };
  const onPillClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    handleClick();
  };

  return (
    <Button
      type="button"
      data-active-source-pill="header"
      aria-label={label}
      title={sourceName}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClick={onPillClick}
      style={{ touchAction: cycleList.length >= 2 ? "pan-y" : undefined }}
      className={`ios-source-pill pressable ${className}`.trim()}
    >
      <SourceIconBadge
        source={activeSource}
        displayName={sourceName}
        size="xs"
        fallbackIcon={<ILayers size={14} strokeWidth={1.9} className="shrink-0 text-mut" />}
      />
      <span className="truncate">{sourceName}</span>
      <IChevronDown size={13} className="shrink-0 text-mut" />
    </Button>
  );
}
