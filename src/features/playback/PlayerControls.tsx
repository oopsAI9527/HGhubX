import { Button, Input } from "../../shared/ui/ios/controls";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fmtTime } from "../../shared/api/api";
import { useSeekInput } from "./useSeekInput";
import { ICheck, ICompress, IExpand, IGlobe, ILockF, INext, IPauseF, IPip, IPlayF, IPortraitDock, IPortraitDockExit, IRefresh, ITheater, IVertSwap, IVol, IVolMute } from "../../shared/ui/icons";
import type { PlaybackClock } from "./playbackClock";
import { PLAYBACK_RATES } from "./playbackRates";
import { registerOverlayBack } from "../../shared/lib/back";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import type { QualitySourceMode, ResolvedQualityOption } from "./qualityPolicy";
import { QuickLineMenuContent, QuickQualityMenuContent, type QuickLinesController } from "./LandscapeGestureHud";

function IHelpCircle({ size = 18, strokeWidth = 1.7 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.5a2.6 2.6 0 0 1 5 .8c0 1.7-2.6 2.2-2.6 3.5" />
      <circle cx="12" cy="16.8" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

type Props = {
  paused: boolean;
  clock: PlaybackClock;
  duration: number;
  buffered?: number;
  rate: number;
  muted: boolean;
  volume: number;
  theater?: boolean;
  fullscreen?: boolean;
  portraitDockVisible?: boolean;
  portraitDocked?: boolean;
  portraitDockBusy?: boolean;
  pipVisible?: boolean;
  pipActive?: boolean;
  hasDock?: boolean;
  dockInset?: number;
  visible?: boolean;
  seekEnabled?: boolean;
  seekKey?: string;
  nextDisabled?: boolean;
  nextTitle?: string;
  swipeEp?: boolean;
  preferHevc?: boolean;
  qualityOptions?: readonly ResolvedQualityOption[];
  activeQuality?: ResolvedQualityOption | null;
  qualityMode?: QualitySourceMode;
  qualityPillLabel?: string;
  onSelectQuality?: (option: ResolvedQualityOption) => void;
  quickLines?: QuickLinesController;
  onMenuOpenChange?: (open: boolean) => void;
  onToggle: () => void;
  onSeek: (t: number, source?: string) => void;
  onSeekInteraction?: (phase: string, input: string, target: number, pointerTarget?: number) => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
  onRate: (r: number) => void;
  onMute: () => void;
  onVolume: (v: number) => void;
  onLock: () => void;
  onTheater?: () => void;
  onPortraitDock?: () => void;
  onTogglePip?: () => void;
  onFullscreen: () => void;
  onNext?: () => void;
  onReplay?: () => void;
  onToggleSwipe?: () => void;
  onToggleQuality?: () => void;
  onOpenLines?: () => void;
  onOpenShortcuts?: () => void;
};

const formatClock = (s: number) => fmtTime(Math.max(0, s || 0)).padStart(5, "0");
const noopSubscribe = () => () => {};
const subscribeDocVisible = (listener: () => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const getDocVisible = () => (typeof document === "undefined" ? true : !document.hidden);

type PreviewTimeStore = {
  getSnapshot: () => number | null;
  subscribe: (listener: () => void) => () => void;
  set: (next: number | null) => void;
};

function createPreviewTimeStore(): PreviewTimeStore {
  let value: number | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next) => {
      if (next === value) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
  };
}

/** Isolated 4 Hz clock + drag subscriber so PlayerControls buttons do not re-render on timeupdate. */
function DesktopSeekBar({
  clock, previewStore, duration, buffered, active, seekEnabled, seekKey, onSeek, onSeekInteraction, onScrubbingChange,
}: {
  clock: PlaybackClock;
  previewStore: PreviewTimeStore;
  duration: number;
  buffered: number;
  active: boolean;
  seekEnabled: boolean;
  seekKey?: string;
  onSeek: (t: number, source?: string) => void;
  onSeekInteraction?: (phase: string, input: string, target: number, pointerTarget?: number) => void;
  onScrubbingChange?: (scrubbing: boolean) => void;
}) {
  const clockTime = useSyncExternalStore(active ? clock.subscribe : noopSubscribe, clock.getSnapshot, clock.getSnapshot);
  const seek = useSeekInput({
    time: clockTime,
    duration,
    enabled: seekEnabled,
    resetKey: seekKey,
    onInteraction: onSeekInteraction,
    onSeek: (target, input) => onSeek(target, `desktop_${input}`),
  });
  const frac = duration > 0 ? Math.max(0, Math.min(1, seek.time / duration)) : 0;
  const pct = frac * 100;

  useEffect(() => {
    previewStore.set(seek.scrubbing ? seek.time : null);
  }, [previewStore, seek.scrubbing, seek.time]);

  useEffect(() => () => previewStore.set(null), [previewStore]);

  useEffect(() => {
    onScrubbingChange?.(seek.scrubbing);
    return () => onScrubbingChange?.(false);
  }, [seek.scrubbing, onScrubbingChange]);

  return (
    <div className={`desktop-seek ${seekEnabled ? "is-seekable" : ""} ${seek.scrubbing ? "is-scrubbing" : ""}`}>
      <div className="desktop-seek-track">
        <span
          className="desktop-seek-buffer"
          style={{ width: "100%", transformOrigin: "left center", transform: `scaleX(${Math.max(0, Math.min(1, buffered))})` }}
        />
        <span
          className="desktop-seek-played"
          style={{ width: "100%", transformOrigin: "left center", transform: `scaleX(${frac})` }}
        />
      </div>
      {/* Wrap the thumb in a 100%-width track child so % translate tracks width and preserves CSS hover/scrub scale. */}
      <span style={{ position: "absolute", inset: 0, pointerEvents: "none", transform: `translate3d(${pct}%, 0, 0)` }}>
        <span className="desktop-seek-thumb" style={{ left: 0 }} />
      </span>
      {seek.scrubbing && (
        <span className="desktop-seek-preview" style={{ left: `${Math.max(6, Math.min(94, pct))}%` }}>
          <strong>{formatClock(seek.time)}</strong><span> / {formatClock(duration)}</span>
        </span>
      )}
      <Input aria-label={tr("player.playbackProgress")} type="range" {...seek.inputProps} />
    </div>
  );
}

function DesktopTimecode({ clock, previewStore, duration, active }: {
  clock: PlaybackClock;
  previewStore: PreviewTimeStore;
  duration: number;
  active: boolean;
}) {
  const getClockSecond = () => {
    const value = clock.getSnapshot();
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  const getPreviewSecond = () => {
    const value = previewStore.getSnapshot();
    if (value === null) return null;
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  const clockTime = useSyncExternalStore(active ? clock.subscribe : noopSubscribe, getClockSecond, getClockSecond);
  const previewTime = useSyncExternalStore(previewStore.subscribe, getPreviewSecond, getPreviewSecond);
  return (
    <span className="player-timecode">
      <span>{formatClock(previewTime ?? clockTime)}</span>
      <span className="player-time-separator">/</span>
      {formatClock(duration)}
    </span>
  );
}

export default function PlayerControls({
  paused, clock, duration, buffered = 0, rate, muted, volume, theater = false, fullscreen = false,
  portraitDockVisible = false, portraitDocked = false, portraitDockBusy = false, pipVisible = false, pipActive = false, hasDock = false, dockInset = 0,
  visible = true, seekEnabled = true, seekKey, nextDisabled = false, nextTitle = tr("feed.next"), swipeEp = false, preferHevc = false,
  qualityOptions, activeQuality = null, qualityMode, qualityPillLabel, onSelectQuality, quickLines, onMenuOpenChange,
  onToggle, onSeek, onSeekInteraction, onScrubbingChange, onRate, onMute, onVolume, onLock, onTheater, onPortraitDock, onTogglePip, onFullscreen,
  onNext, onReplay, onToggleSwipe, onToggleQuality, onOpenLines, onOpenShortcuts,
}: Props) {
  const [openMenu, setOpenMenu] = useState<"speed" | "quality" | "line" | null>(null);
  const speedOpen = openMenu === "speed";
  const qualityOpen = openMenu === "quality";
  const lineOpen = openMenu === "line";
  const boxRef = useRef<HTMLDivElement>(null);
  const quickLinesRef = useRef(quickLines);
  quickLinesRef.current = quickLines;
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;
  const menuOpen = openMenu !== null;
  const previewStore = useMemo(() => createPreviewTimeStore(), []);
  const docVisible = useSyncExternalStore(subscribeDocVisible, getDocVisible, getDocVisible);
  const clockActive = visible && docVisible;

  useEffect(() => {
    onMenuOpenChangeRef.current?.(menuOpen);
    return () => onMenuOpenChangeRef.current?.(false);
  }, [menuOpen]);

  useEffect(() => {
    if (!openMenu) return;
    if (openMenu === "line") quickLinesRef.current?.loadOnOpen();
    const triggerSelector = openMenu === "speed"
      ? ".player-speed"
      : openMenu === "quality"
        ? ".player-quality-btn"
        : ".player-line-btn";
    const closeMenu = () => {
      setOpenMenu(null);
      boxRef.current?.querySelector<HTMLButtonElement>(triggerSelector)?.focus();
    };
    const frame = requestAnimationFrame(() => boxRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus());
    const outside = (e: PointerEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpenMenu(null); };
    const isCovered = () => !boxRef.current || Boolean(boxRef.current.closest("[inert]"));
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || isCovered()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMenu();
    };
    const removeBack = registerOverlayBack(() => {
      if (isCovered()) return false;
      closeMenu();
      return true;
    });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      cancelAnimationFrame(frame);
      removeBack();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [openMenu]);

  const hasDynamicQualities = Boolean(qualityOptions && qualityOptions.length >= 2 && onSelectQuality);
  const isLegacyTwoQuality = hasDynamicQualities && qualityMode === "legacy" && qualityOptions!.length === 2;
  const activeQualityLabel = qualityPillLabel || activeQuality?.label || (preferHevc ? tr("feed.hd") : tr("feed.sd"));
  const showQuickLinePopover = Boolean(quickLines?.canShow);
  const showFallbackLineBtn = !quickLines && Boolean(onOpenLines);

  useEffect(() => {
    if (
      !visible
      || (openMenu === "line" && !showQuickLinePopover)
      || (openMenu === "quality" && (!hasDynamicQualities || isLegacyTwoQuality))
    ) {
      setOpenMenu(null);
    }
  }, [visible, openMenu, showQuickLinePopover, hasDynamicQualities, isLegacyTwoQuality]);

  return (
    <div ref={boxRef} className={`desktop-controls ${fullscreen ? "is-fullscreen" : ""} ${hasDock ? "has-dock" : ""} ${visible ? "" : "is-hidden"}`}
      style={hasDock ? undefined : dockInset ? { right: dockInset } : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={event => {
        // Native button activation must not also toggle Feed's playback shortcut.
        if ([" ", "Enter"].includes(event.key) && (event.target as HTMLElement).closest("button")) event.stopPropagation();
      }}>
      <DesktopSeekBar
        clock={clock}
        previewStore={previewStore}
        duration={duration}
        buffered={buffered}
        active={clockActive}
        seekEnabled={seekEnabled}
        seekKey={seekKey}
        onSeek={onSeek}
        onSeekInteraction={onSeekInteraction}
        onScrubbingChange={onScrubbingChange}
      />

      <div className="desktop-control-row">
        <Button className="player-control primary-play" aria-label={paused ? tr("settings.group.playback") : tr("common.pause")} data-tooltip={paused ? tr("player.playSpace") : tr("player.pauseSpace")} onClick={onToggle}>
          {paused ? <IPlayF size={19} /> : <IPauseF size={18} />}
        </Button>
        {onReplay && (
          <Button className="player-control player-replay-btn" aria-label={tr("player.replay")} data-tooltip={`${tr("player.replay")} R`} onClick={onReplay}>
            <IRefresh size={17} strokeWidth={1.7} />
          </Button>
        )}
        {onNext && (
          <Button className="player-control player-next-btn" aria-label={nextTitle} data-tooltip={nextTitle} disabled={nextDisabled} onClick={onNext}>
            <INext size={18} strokeWidth={1.7} />
          </Button>
        )}
        {onToggleSwipe && (
          <Button className={`player-control player-swipe-btn ${swipeEp ? "is-on" : ""}`} aria-label={tr("player.swipeForEpisodes")} aria-pressed={swipeEp}
            data-tooltip={`${tr("player.wheelOrKeyEpisodeSwitch")} · ${swipeEp ? tr("common.enabled") : tr("common.disabled")}`} onClick={onToggleSwipe}>
            <IVertSwap size={19} strokeWidth={1.7} />
          </Button>
        )}
        <DesktopTimecode clock={clock} previewStore={previewStore} duration={duration} active={clockActive} />
        <div className="player-control-spacer" />
        {hasDynamicQualities ? (
          isLegacyTwoQuality ? (
            <Button
              className={`player-control player-quality-btn text-[12px] font-bold tracking-[0.02em] ${preferHevc ? "is-on" : ""}`}
              aria-pressed={preferHevc}
              aria-label={tr("feed.switchQualityCurrent", activeQualityLabel)}
              data-tooltip={activeQualityLabel}
              onClick={() => {
                const next = qualityOptions!.find((opt) => opt.id !== activeQuality?.id) ?? qualityOptions![0];
                if (!next) return;
                triggerHaptic("tap");
                onSelectQuality!(next);
              }}
            >
              {activeQualityLabel}
            </Button>
          ) : (
            <div className="player-speed-slot">
              <Button
                className={`player-control player-quality-btn text-[12px] font-bold tracking-[0.02em] ${qualityOpen || (activeQuality && !activeQuality.isAuto) ? "is-on" : ""}`}
                aria-label={tr("feed.switchQualityCurrent", activeQualityLabel)}
                aria-haspopup="menu"
                aria-expanded={qualityOpen}
                data-tooltip={tr("player.quality")}
                onClick={() => setOpenMenu((m) => (m === "quality" ? null : "quality"))}
              >
                {activeQualityLabel}
              </Button>
              {qualityOpen && (
                <div className="player-speed-menu player-popover-menu player-quality-menu">
                  <QuickQualityMenuContent
                    options={qualityOptions!}
                    activeId={activeQuality?.id ?? null}
                    onPick={onSelectQuality!}
                    onClose={() => {
                      setOpenMenu(null);
                      boxRef.current?.querySelector<HTMLButtonElement>(".player-quality-btn")?.focus();
                    }}
                  />
                </div>
              )}
            </div>
          )
        ) : onToggleQuality && (
          <Button
            className={`player-control text-[12px] font-bold tracking-[0.02em] ${preferHevc ? "is-on" : ""}`}
            aria-pressed={preferHevc}
            aria-label={tr("feed.switchQualityCurrent", preferHevc ? tr("feed.hd") : tr("feed.sd"))}
            data-tooltip={preferHevc ? tr("feed.hd") : tr("feed.sd")}
            onClick={onToggleQuality}
          >
            {preferHevc ? tr("feed.hd") : tr("feed.sd")}
          </Button>
        )}
        {showQuickLinePopover ? (
          <div className="player-speed-slot">
            <Button
              className={`player-control player-line-btn ${lineOpen ? "is-on" : ""}`}
              aria-label={tr("common.switchLine")}
              aria-haspopup="menu"
              aria-expanded={lineOpen}
              data-tooltip={tr("common.switchLine")}
              onClick={() => setOpenMenu((m) => (m === "line" ? null : "line"))}
            >
              <IGlobe size={16} strokeWidth={1.7} />
              <span className="player-line-btn-label">{tr("network.line")}</span>
            </Button>
            {lineOpen && quickLines && (
              <div className="player-speed-menu player-popover-menu player-line-menu">
                <QuickLineMenuContent
                  lines={quickLines}
                  onClose={() => {
                    setOpenMenu(null);
                    boxRef.current?.querySelector<HTMLButtonElement>(".player-line-btn")?.focus();
                  }}
                  onOpenFullPicker={onOpenLines}
                />
              </div>
            )}
          </div>
        ) : showFallbackLineBtn && (
          <Button className="player-control" aria-label={tr("common.switchLine")} data-tooltip={tr("common.switchLine")} onClick={onOpenLines}>
            <IGlobe size={18} strokeWidth={1.7} />
          </Button>
        )}
        <div className="player-speed-slot">
          <Button className={`player-control player-speed ${rate !== 1 ? "is-on" : ""}`} aria-label={tr("common.speed")} aria-haspopup="menu" aria-expanded={speedOpen}
            data-tooltip={tr("player.playbackSpeed")} onClick={() => setOpenMenu((m) => (m === "speed" ? null : "speed"))}>
            {Number.isInteger(rate) ? rate.toFixed(1) : rate}x
          </Button>
          {speedOpen && (
            <div className="player-speed-menu" role="menu" aria-label={tr("player.playbackSpeed")} onKeyDownCapture={event => {
              const entries = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
              const index = entries.indexOf(document.activeElement as HTMLButtonElement);
              if (event.key === "Escape") {
                event.preventDefault(); event.stopPropagation(); setOpenMenu(null);
                boxRef.current?.querySelector<HTMLButtonElement>('.player-speed')?.focus();
              } else if (event.key === "Tab") {
                setOpenMenu(null);
                boxRef.current?.querySelector<HTMLButtonElement>('.player-speed')?.focus();
              } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                event.preventDefault(); event.stopPropagation();
                const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
                  : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
                entries[next]?.focus();
              }
            }}>
              <span className="player-menu-title">{tr("player.playbackSpeed")}</span>
              {PLAYBACK_RATES.map((v) => (
                <Button key={v} role="menuitemradio" aria-checked={rate === v} onClick={() => {
                  onRate(v); setOpenMenu(null);
                  boxRef.current?.querySelector<HTMLButtonElement>('.player-speed')?.focus();
                }}>
                  <span>{v === 1 ? tr("player.normal") : `${v}x`}</span>{rate === v && <ICheck size={14} />}
                </Button>
              ))}
            </div>
          )}
        </div>
        <div className="player-volume">
          <Button className="player-control" aria-label={muted ? tr("player.unmuteAudio") : tr("common.mute")} data-tooltip={tr("player.muteM")} onClick={onMute}>
            {muted || volume === 0 ? <IVolMute size={20} strokeWidth={1.6} /> : <IVol size={20} strokeWidth={1.6} />}
          </Button>
          <div className="player-volume-slider">
            <Input aria-label={tr("player.volume")} type="range" min={0} max={1} step={0.01} value={muted ? 0 : volume}
              style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
              onChange={(e) => onVolume(Number(e.target.value))} />
          </div>
        </div>
        <Button className="player-control player-lock-btn" aria-label={tr("player.lockPlaybackControls")} aria-pressed={false} data-tooltip={tr("player.lockPlaybackControls")} onClick={onLock}><ILockF size={18} /></Button>
        {onOpenShortcuts && (
          <Button className="player-control player-shortcuts-btn" aria-label={tr("common.keyboardShortcuts")} data-tooltip={`${tr("common.keyboardShortcuts")} ?`} onClick={onOpenShortcuts}>
            <IHelpCircle size={18} strokeWidth={1.7} />
          </Button>
        )}
        {!fullscreen && !portraitDocked && onTheater && (
          <Button className={`player-control ${theater ? "is-on" : ""}`} aria-label={tr("feed.theaterMode")} aria-pressed={theater}
            data-tooltip={tr("player.theaterModeT")} onClick={onTheater}><ITheater size={20} strokeWidth={1.6} /></Button>
        )}
        {!fullscreen && portraitDockVisible && onPortraitDock && (
          <Button
            className={`player-control player-portrait-btn ${portraitDocked ? "is-on" : ""}`}
            aria-label={portraitDocked ? tr("app.exitPortraitDock") : tr("app.portraitDock")}
            aria-pressed={portraitDocked}
            aria-keyshortcuts="Shift+F"
            data-tooltip={portraitDocked ? tr("player.exitPortraitDockShortcut") : tr("player.portraitDockShortcut")}
            disabled={portraitDockBusy}
            onClick={onPortraitDock}
          >
            {portraitDocked ? <IPortraitDockExit size={19} strokeWidth={1.65} /> : <IPortraitDock size={19} strokeWidth={1.65} />}
          </Button>
        )}
        {pipVisible && onTogglePip && (
          <Button
            className={`player-control player-pip-btn ${pipActive ? "is-on" : ""}`}
            aria-label={pipActive ? tr("player.exitPip") : tr("player.pip")}
            aria-pressed={pipActive}
            aria-keyshortcuts="P"
            data-tooltip={pipActive ? tr("player.exitPipShortcut") : tr("player.pipShortcut")}
            onClick={onTogglePip}
          >
            <IPip size={18} strokeWidth={1.7} />
          </Button>
        )}
        <Button className="player-control player-fullscreen-btn" aria-label={fullscreen ? tr("feed.exitFullscreen") : tr("common.fullscreen")} data-tooltip={fullscreen ? tr("player.exitFullscreenEsc") : tr("player.fullscreenF")} onClick={onFullscreen}>
          {fullscreen ? <ICompress size={19} strokeWidth={1.6} /> : <IExpand size={19} strokeWidth={1.6} />}
        </Button>
      </div>
    </div>
  );
}
