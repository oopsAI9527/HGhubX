import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useState, type CSSProperties, type Dispatch, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type SetStateAction } from "react";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { useSeasons } from "../../shared/model/useSeasons";
import type { SeasonItem } from "../../shared/model/seasonMatch";
import type { Detail, Episode, Post, VideoCard } from "../../shared/api/types";
import { buildCardOpenPage } from "../../shared/model/cardOpen";
import { usePreferences, useSourceState, useToast, type PageInput, type Toast } from "../../shared/model/store";
import { openLinePicker } from "../../shared/model/quickOverlays";
import { exitDesktopMiniPip, isDesktopMiniPipActive, useDesktopMiniPip } from "../../shared/model/desktopMiniPip";
import { isDesktopPortraitDockSupported, togglePortraitDock, usePortraitDock } from "../../shared/model/portraitDock";
import { isPlaybackButtonAlwaysVisible, type PlaybackButton } from "../../shared/model/playbackControls";
import { Sheet } from "../../shared/ui/ui";
import { registerOverlayBack } from "../../shared/lib/back";
import { useViewportLayout } from "../../shared/lib/viewportLayout";
import {
  getActivePipTargetVideo,
  getActivePlaybackControlsSnapshot,
  isManualPipSupported,
  PlaybackProgress,
  PlaybackTime,
  PlayerControls,
  toggleUniversalPip,
  type PlaybackClock,
  type VideoHandle,
} from "../playback";
import type { VideoFit } from "../playback/videoFit";
import { nextQuickRate } from "../playback/playbackRates";
import { DanmakuQuickPanel } from "../danmaku/DanmakuQuickPanel";
import type { DanmakuController } from "../danmaku/useDanmakuSession";
import type { FeedMeta } from "./useFeedActions";
import type { FeedPanel } from "./useFeedViewport";
import { PlaybackSettingsPanel } from "./PlaybackSettingsPanel";
import { PanelSwipeArea } from "./PanelSwipeArea";
import { DuoSeatedDeck, type SeatedTab } from "./DuoSeatedDeck";
import { ScrubTimePill, type ScrubPreviewStore } from "./scrubPreviewStore";
import type { MobileGestureCue } from "./mobileHold";
import MobileGestureFeedback from "./MobileGestureFeedback";
import {
  IBack, IBoltF, IClose, ICompress, IDanmaku, IGlobe, IList, ILockF, IMore, INext, IPauseF, IPip, IPlayF, ISearch, IVol, IVolMute,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import { hasPlaybackCapability, isDemoOfflineSource } from "../../shared/lib/demoSource";
import type { LanHandoffPayload } from "../../shared/lan/types";
import type { QualitySourceMode, ResolvedQualityOption, ResolvedQualityPlan } from "../playback/qualityPolicy";
import {
  MobilePlayerPopover,
  QuickLineMenuContent,
  QuickQualityMenuContent,
  useQuickLines,
} from "../playback/LandscapeGestureHud";

const LanHandoffModal = lazy(() => import("../settings/LanHandoffModal"));
const VideoDetailsPanel = lazy(() => import("./VideoDetailsPanel"));
const EpisodesPanel = lazy(() => import("./Panels").then(m => ({ default: m.EpisodesPanel })));
const CommentsPanel = lazy(() => import("./Panels").then(m => ({ default: m.CommentsPanel })));
const ArticlePanel = lazy(() => import("./Panels").then(m => ({ default: m.ArticlePanel })));

function PanelFallback() {
  return <div className="flex-1 grid place-items-center py-10"><Loader className="w-6 h-6 spinner" /></div>;
}

type DuoDockPanel = Exclude<FeedPanel, "more" | null>;

type Props = {
  videoRef: RefObject<VideoHandle | null>;
  barRef: MutableRefObject<HTMLDivElement | null>;
  playbackClock: PlaybackClock;
  isDesktop: boolean;
  active: boolean;
  fs: boolean;
  clean: boolean;
  idle: boolean;
  rotated: boolean;
  vpLandscape: boolean;
  theater: boolean;
  setTheater: Dispatch<SetStateAction<boolean>>;
  fullscreen: boolean;
  controlsLocked: boolean;
  paused: boolean;
  duration: number;
  rate: number;
  setRate: (rate: number) => void;
  effRate: number;
  gestureCue: MobileGestureCue | null;
  lockedRate: number;
  onUnlockSpeed: () => void;
  muted: boolean;
  setMuted: Dispatch<SetStateAction<boolean>>;
  volume: number;
  setVolume: (v: number) => void;
  swipeEp: boolean;
  setSwipeEp: (v: boolean) => void;
  preferHevc: boolean;
  setPreferHevc: (v: boolean) => void;
  hasHevc?: boolean;
  hasQuality?: boolean;
  qualityPlan?: ResolvedQualityPlan;
  qualityOptions?: readonly ResolvedQualityOption[];
  activeQuality?: ResolvedQualityOption | null;
  qualityMode?: QualitySourceMode;
  qualityPillLabel?: string;
  onSelectQuality?: (option: ResolvedQualityOption) => void;
  onLineSwitched?: () => void;
  quickMenu?: "quality" | "line" | "desktop" | null;
  setQuickMenu?: Dispatch<SetStateAction<"quality" | "line" | "desktop" | null>>;
  onScrubbingChange?: (scrubbing: boolean) => void;
  videoFit: VideoFit;
  onVideoFit: (fit: VideoFit) => void;
  playKey: string;
  curId: number;
  curEp: number;
  kind: "video" | "post";
  meta: FeedMeta;
  liked?: boolean;
  collected?: boolean;
  likePending?: boolean;
  collectPending?: boolean;
  onLike?: () => Promise<void>;
  onFav?: () => Promise<void>;
  likeCount: number;
  collectCount: number;
  episodes: Episode[];
  related: VideoCard[];
  seasonContext?: { detail: Detail; ended: boolean; scope: string; sourceKey: string };
  follows: number[];
  followPending: boolean;
  post?: Post;
  articleHtml: string;
  panel: FeedPanel;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  onSeatedDetailChange?: (open: boolean) => void;
  scrubbing?: boolean;
  scrubPreview?: ScrubPreviewStore;
  scrub?: { pct: number; target: number } | null;
  barPct?: number | null;
  onBarDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarUp: (e: ReactPointerEvent<HTMLDivElement>, cancelled?: boolean) => void;
  pickEp: (ep: number) => void;
  desktopNext: { disabled: boolean; title: string };
  onNext: () => void;
  lockControls: () => void;
  landscapeVideo?: boolean;
  enterFs?: (landscape: boolean) => void;
  toggleFull: () => void;
  exitFs: () => void;
  onFollow: () => Promise<void>;
  openTag: (tag: string) => void;
  openTagMenu: (selected?: string[]) => void;
  closePanels: () => void;
  pushPage: (page: PageInput) => void;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
  topTools?: ReactNode;
  danmaku?: DanmakuController;
};

export function FeedPlayerShellChrome({
  videoRef, barRef, playbackClock,
  isDesktop, active, fs, idle, rotated, vpLandscape, theater, setTheater, fullscreen, controlsLocked,
  paused, duration, rate, setRate, effRate, gestureCue, lockedRate, onUnlockSpeed,
  muted, setMuted, volume, setVolume, swipeEp, setSwipeEp, preferHevc, setPreferHevc, hasHevc = false, hasQuality = true,
  qualityPlan, qualityOptions: rawQualityOptions, activeQuality: rawActiveQuality = null, qualityMode: rawQualityMode, qualityPillLabel: rawQualityPillLabel,
  onSelectQuality, onLineSwitched, quickMenu = null, setQuickMenu,
  onScrubbingChange, videoFit, onVideoFit,
  playKey, curId, curEp, seasonContext, kind, meta, liked = false, collected = false, likePending = false, collectPending = false, onLike, onFav, likeCount, collectCount, episodes, related,
  follows, followPending, post, articleHtml, panel, setPanel, onSeatedDetailChange,
  scrubbing: isScrubbing, scrubPreview, scrub = null, barPct = null, onBarDown, onBarMove, onBarUp,
  pickEp, desktopNext, onNext, lockControls, landscapeVideo = false, enterFs, toggleFull, exitFs,
  onFollow, openTag, openTagMenu, closePanels, pushPage, toast, topTools, danmaku,
}: Omit<Props, "clean">) {
  const [danmakuOpen, setDanmakuOpen] = useState(false);
  const { capabilities, lineEpoch, activeSource } = useSourceState();
  const { hiddenPlaybackButtons } = usePreferences();
  const portraitDock = usePortraitDock();
  const portraitDockSupported = isDesktop && isDesktopPortraitDockSupported();
  const miniPip = useDesktopMiniPip();
  const pipSupported = isManualPipSupported();
  useEffect(() => {
    if (!active) return undefined;
    const onMiniMute = (e: Event) => {
      const video = videoRef.current?.el() ?? null;
      if (!video || getActivePlaybackControlsSnapshot().video !== video) return;
      e.preventDefault();
      setMuted((m) => !m);
    };
    window.addEventListener("hg:mini-pip-toggle-mute", onMiniMute);
    return () => window.removeEventListener("hg:mini-pip-toggle-mute", onMiniMute);
  }, [active, videoRef, setMuted]);
  const qualityOptions = rawQualityOptions ?? qualityPlan?.options;
  const activeQuality = rawActiveQuality ?? qualityPlan?.active ?? null;
  const qualityMode = rawQualityMode ?? qualityPlan?.mode;
  const qualityPillLabel = rawQualityPillLabel ?? qualityPlan?.pillLabel;
  const sourceRev = activeSource ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}` : "";
  const quickLines = useQuickLines({
    enabled: active && (isDesktop || fs),
    capabilitiesLines: capabilities.lines,
    sourceRev,
    lineEpoch,
    onSwitched: onLineSwitched,
    toast,
  });
  const hasDynamicQualities = Boolean(qualityOptions && qualityOptions.length >= 2 && onSelectQuality);
  const closeQuickMenu = useCallback(() => setQuickMenu?.(null), [setQuickMenu]);
  useEffect(() => {
    if (
      !active
      || controlsLocked
      || !!panel
      || (quickMenu === "line" && (!fs || !quickLines.canShow))
      || (quickMenu === "quality" && !hasDynamicQualities)
    ) {
      setQuickMenu?.((cur) => (cur === "quality" || cur === "line" ? null : cur));
    }
  }, [active, controlsLocked, panel, fs, quickMenu, quickLines.canShow, hasDynamicQualities, setQuickMenu]);
  const [handoffPayload, setHandoffPayload] = useState<LanHandoffPayload | null>(null);
  const canHandoff = Boolean(activeSource?.id && !isDemoOfflineSource(activeSource) && curId > 0);
  const openHandoff = useCallback(() => {
    if (!activeSource?.id || isDemoOfflineSource(activeSource) || curId <= 0) return;
    const rawPos = playbackClock.getSnapshot();
    const positionSecs = Number.isFinite(rawPos) && rawPos > 0 ? Math.floor(rawPos) : null;
    setPanel(null);
    setHandoffPayload({
      sourceId: activeSource.id,
      kind,
      id: curId,
      title: meta.title || null,
      ep: kind === "video" ? curEp : null,
      positionSecs,
    });
  }, [activeSource, curId, curEp, kind, meta.title, playbackClock, setPanel]);
  useEffect(() => {
    if (!active) {
      setHandoffPayload(null);
      return undefined;
    }
    const onRequest = () => openHandoff();
    window.addEventListener("hg:feed-handoff", onRequest);
    return () => window.removeEventListener("hg:feed-handoff", onRequest);
  }, [active, openHandoff]);
  const isHidden = (button: PlaybackButton) => !isDesktop
    && !isPlaybackButtonAlwaysVisible(button)
    && hiddenPlaybackButtons.includes(button);
  const duo = useViewportLayout(!isDesktop);
  const duoSideDockCapable = !isDesktop && !fs && (duo.splitMode === "side-third" || duo.splitMode === "side-half");
  const openDockPanel = duoSideDockCapable && active && panel !== "more" ? panel : null;
  const duoDockedPanelOpen = openDockPanel !== null;
  const dockScope = `${playKey}:${lineEpoch}:${kind}:${duo.splitMode}`;
  const [lastDockPanel, setLastDockPanel] = useState<{ scope: string; panel: DuoDockPanel } | null>(null);
  const visibleDockPanel = openDockPanel ?? (active && duoSideDockCapable && lastDockPanel?.scope === dockScope ? lastDockPanel.panel : null);
  useLayoutEffect(() => {
    if (openDockPanel) {
      setLastDockPanel({ scope: dockScope, panel: openDockPanel });
      return;
    }
    if (!active || !duoSideDockCapable || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setLastDockPanel(null);
      return;
    }
    // Keep the outgoing DOM until the .26s slide completes; reopening cancels this cleanup.
    const timeout = window.setTimeout(() => setLastDockPanel(null), 300);
    return () => window.clearTimeout(timeout);
  }, [active, dockScope, duoSideDockCapable, openDockPanel]);
  const duoSeatedActive = !isDesktop && !fs && active && duo.splitMode === "seated";
  const [seatedTab, setSeatedTab] = useState<SeatedTab>("episodes");
  const seatedDetailOpen = duoSeatedActive && seatedTab === "detail";
  useEffect(() => {
    onSeatedDetailChange?.(seatedDetailOpen);
    return () => onSeatedDetailChange?.(false);
  }, [seatedDetailOpen, onSeatedDetailChange]);
  const canArticle = kind === "post" && !post?.video_url;
  const hasMedia = kind === "video" || !!post?.video_url;
  const requestedSeatedTab: SeatedTab | null = panel && panel !== "more" ? panel : null;
  const clearPanel = useCallback(() => setPanel(null), [setPanel]);
  useLayoutEffect(() => {
    if (!duoDockedPanelOpen) return undefined;
    return registerOverlayBack(() => {
      setPanel(null);
      return true;
    });
  }, [duoDockedPanelOpen, setPanel]);
  const playbackDisabled = kind === "video" && !hasPlaybackCapability(capabilities);
  // Resolve the next episode strictly by the source's episode array order (#361), never ep + 1 arithmetic.
  const curEpIndex = episodes.findIndex((ep) => ep.ep_num === curEp);
  const nextEpisode = curEpIndex >= 0 ? episodes[curEpIndex + 1] : undefined;
  const desktopTabs: readonly (readonly [DuoDockPanel, string])[] = [
    ...(canArticle ? ([["article", tr("feed.articleDetails")]] as const) : []),
    ["detail", tr("feed.details")],
    ...(kind === "video" && capabilities.detail.episodes ? ([["episodes", tr("common.episodes")]] as const) : []),
    ...(capabilities.detail.comments ? ([["comments", tr("common.comments")]] as const) : []),
  ];
  const desktopPanelOpen = isDesktop && !!panel && panel !== "more";
  const playbackTitle = meta.episodeTitle || meta.title;
  const liveMeta = { ...meta, like: likeCount, collect: collectCount };
  const landscapeStage = rotated || vpLandscape;
  const useSideDrawer = landscapeStage || duo.sheetMode !== "bottom";
  const edgePad = landscapeStage ? 24 : 16;
  const fsSafeLeft = rotated
    ? `calc(max(var(--sat, 0px), var(--native-sat, 0px), env(safe-area-inset-top, 0px)) + ${edgePad}px)`
    : `calc(max(var(--sal, 0px), var(--native-sal, 0px), env(safe-area-inset-left, 0px)) + ${edgePad}px)`;
  const fsSafeRight = rotated
    ? `calc(max(var(--sab, 0px), var(--native-sab, 0px), env(safe-area-inset-bottom, 0px)) + ${edgePad}px)`
    : `calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + ${edgePad}px)`;
  const fsHeaderRightEdge = rotated
    ? "calc(max(var(--sab, 0px), var(--native-sab, 0px), env(safe-area-inset-bottom, 0px)) + 12px)"
    : "calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + 12px)";
  const fsBottomBase = rotated
    ? "calc(max(var(--sal, 0px), var(--native-sal, 0px), env(safe-area-inset-left, 0px)) + 12px)"
    : vpLandscape
      ? "max(10px, var(--native-sab, 0px), env(safe-area-inset-bottom, 0px))"
      : "calc(var(--sab, 0px) + 12px)";
  const fsTopBase = rotated
    ? "calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + 6px)"
    : vpLandscape
      ? "max(8px, var(--native-sat, 0px), env(safe-area-inset-top, 0px))"
      : "calc(var(--sat, 0px) + 6px)";
  const fsHeaderRightPad = 24 + (hasQuality ? 50 : 0) + (!isHidden("mute") ? 42 : 0) + (hasMedia && !isHidden("lockControls") ? 42 : 0) + (pipSupported && !playbackDisabled && !isHidden("pip") ? 42 : 0) + 36;
  const fsHeaderRightPadNarrow = 20 + (hasQuality ? 40 : 0) + (!isHidden("mute") ? 36 : 0) + (hasMedia && !isHidden("lockControls") ? 36 : 0) + (pipSupported && !playbackDisabled && !isHidden("pip") ? 36 : 0) + 32;
  const legacyPct = barPct ?? (scrub ? scrub.pct / 100 : null);
  const scrubbing = isScrubbing ?? legacyPct !== null;
  const ended = !!seasonContext?.ended;
  const browsing = active && (panel === "episodes" || (duoSeatedActive && seatedTab === "episodes"));
  const series = useSeasons({
    detail: seasonContext?.detail, related, scope: seasonContext?.scope ?? "", sourceKey: seasonContext?.sourceKey ?? "",
    canSearch: capabilities.search,
    enabled: active && (ended || browsing), browsing,
  });
  const switchSeason = (target: SeasonItem) => {
    if (!active || !seasonContext || target.id === curId || !series.seasons.some(v => v.id === target.id)) return;
    closePanels();
    pushPage({ kind: "feed", source: "season", videoIds: [target.id], index: 0, title: target.title });
  };
  const seasonPicker = seasonContext ? { model: series, currentId: curId, onPick: switchSeason } : undefined;
  const detailBody = (onClose?: () => void) => (
    <VideoDetailsPanel meta={liveMeta} videoId={curId} episodeCount={episodes.length}
      related={capabilities.detail.related ? related : []} following={follows.includes(meta.authorId)} followPending={followPending}
      onFollow={() => void onFollow()} onTag={openTag} onBlockTag={tag => openTagMenu([tag])} onClose={onClose}
      onAuthor={() => { if (capabilities.catalog.authors && meta.authorId > 0) { closePanels(); pushPage({ kind: "user", id: meta.authorId, name: meta.author }); } }}
      onRelated={(video, visible) => { closePanels(); pushPage(buildCardOpenPage(video, visible, tr("feed.relatedVideos"))); }} />
  );

  return (
    <>
      {active && ended && series.next && !panel && !controlsLocked && (
        <Button className="absolute left-1/2 top-1/2 z-30 -translate-x-1/2 -translate-y-1/2 rounded-full bg-s2 px-5 py-3 text-on shadow-lg pointer-events-auto"
          onClick={() => { if (series.next) switchSeason(series.next); }}>
          {tr("series.next")} · {series.next.title}
        </Button>
      )}
      {/* 桌面控制条 */}
      {isDesktop && !playbackDisabled && (
        <PlayerControls
          videoFit={videoFit} onVideoFit={onVideoFit}
          paused={paused} duration={duration} rate={rate}
          clock={playbackClock}
          muted={muted} volume={volume} theater={theater} fullscreen={fullscreen}
          portraitDockVisible={portraitDockSupported && (portraitDock.isPortrait || portraitDock.active)}
          portraitDocked={portraitDockSupported && portraitDock.active}
          portraitDockBusy={portraitDock.busy}
          pipVisible={pipSupported}
          pipActive={miniPip.active}
          visible={active && !idle}
          seekEnabled={active && !controlsLocked}
          seekKey={playKey}
          hasDock={desktopPanelOpen}
          nextDisabled={desktopNext.disabled}
          nextTitle={desktopNext.title}
          swipeEp={swipeEp}
          preferHevc={preferHevc}
          qualityOptions={qualityOptions}
          activeQuality={activeQuality}
          qualityMode={qualityMode}
          qualityPillLabel={qualityPillLabel}
          onSelectQuality={onSelectQuality}
          quickLines={quickLines}
          onMenuOpenChange={setQuickMenu ? (open) => setQuickMenu((cur) => (open ? "desktop" : cur === "desktop" ? null : cur)) : undefined}
          onToggleSwipe={() => { const next = !swipeEp; setSwipeEp(next); toast(next ? tr("feed.verticalSwipeForEpisodesOn") : tr("feed.verticalSwipeForEpisodesOff"), "info", "playback-hint"); }}
          onToggleQuality={!qualityOptions?.length && hasHevc ? () => {
            const next = !preferHevc;
            setPreferHevc(next);
            toast(next ? tr("feed.switchedToHdHevc") : tr("feed.switchedBackToStandardQuality"), "ok", "playback-hint");
          } : undefined}
          onReplay={() => {
            videoRef.current?.seek(0, "desktop_replay");
            playbackClock.publish(0);
            videoRef.current?.play("desktop_replay");
            toast(tr("feed.replayingFromStart"), "info", "playback-hint");
          }}
          onOpenLines={capabilities.lines ? openLinePicker : undefined}
          onOpenShortcuts={() => window.dispatchEvent(new Event("hg:open-shortcuts"))}
          danmakuOn={danmaku?.enabled}
          onOpenDanmaku={danmaku && kind === "video" ? () => setDanmakuOpen(true) : undefined}
          onScrubbingChange={onScrubbingChange}
          onToggle={() => videoRef.current?.toggle()}
          onSeek={(t, source) => { videoRef.current?.seek(t, source); playbackClock.publish(t); }}
          onSeekInteraction={(phase, input, target, pointerTarget) => videoRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget })}
          onRate={(r) => { onUnlockSpeed(); setRate(r); videoRef.current?.rate(r); }}
          onMute={() => setMuted((m) => !m)}
          onVolume={(v) => setVolume(v)}
          onLock={lockControls}
          onTheater={() => setTheater((v) => !v)}
          onPortraitDock={portraitDockSupported ? () => { void togglePortraitDock(); } : undefined}
          onTogglePip={pipSupported ? () => toggleUniversalPip(videoRef.current?.el() ?? null, {
            onNotice: (msg) => toast(msg, "info", "playback-hint"),
          }) : undefined}
          onFullscreen={() => {
            if (isDesktopMiniPipActive()) {
              void exitDesktopMiniPip({ restoreMaximized: false, restoreBounds: false });
            }
            toggleFull();
          }}
          onNext={onNext}
        />
      )}

      {!isDesktop && active && !controlsLocked &&
        <MobileGestureFeedback cue={gestureCue} lockedRate={lockedRate} onUnlock={onUnlockSpeed} />}

      {/* 移动端全屏顶部/底部柔光渐变底衬（无 backdrop-filter，保证亮画面控件清晰且不闪烁） */}
      {!isDesktop && fs && !idle && (
        <>
          <div className="mobile-idle-chrome mobile-fs-top-scrim" aria-hidden="true" />
          <div className={`mobile-idle-chrome mobile-fs-header${topTools ? " has-inline-tools" : ""}`}
            data-rotated={rotated || undefined}
            style={{
              top: fsTopBase,
              paddingLeft: fsSafeLeft,
              paddingRight: topTools
                ? fsHeaderRightEdge
                : rotated
                  ? `calc(max(var(--sab, 0px), var(--native-sab, 0px), env(safe-area-inset-bottom, 0px)) + ${fsHeaderRightPad}px)`
                  : `calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + ${fsHeaderRightPad}px)`,
              "--fs-hdr-pad-narrow": `${fsHeaderRightPadNarrow}px`,
            } as CSSProperties}>
            <div className="mobile-fs-header-main">
              <Button onClick={exitFs} aria-label={tr("common.back")}
                className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
                <IBack size={19} />
              </Button>
              <Button type="button" onClick={() => setPanel("detail")}
                aria-label={playbackTitle ? tr("feed.viewDetails", playbackTitle) : tr("feed.videoDetails")}
                className="mobile-fs-title-btn pressable">
                <span className="mobile-fs-title">{playbackTitle}</span>
              </Button>
              {kind === "video" && episodes.length > 0 && (
                capabilities.detail.episodes ? (
                  <Button type="button" onClick={() => setPanel("episodes")}
                    aria-label={tr("feed.episodesCurrentlyEp", curEp, episodes.length)}
                    className="mobile-fs-ep-pill mobile-fs-ep-btn pressable">
                    <span className="truncate">{tr("feed.epWithValue", curEp, episodes.length)}</span>
                  </Button>
                ) : (
                  <span className="mobile-fs-ep-pill">{tr("feed.epWithValue", curEp, episodes.length)}</span>
                )
              )}
            </div>
            {topTools}
          </div>
          <div className="mobile-idle-chrome mobile-fs-bottom-scrim" aria-hidden="true" />
        </>
      )}

      {/* 移动端全屏进度条（位于控制行上方，无重叠，闲置横拖画面可自动唤起） */}
      {!isDesktop && fs && (!idle || scrubbing) && (
        <div
          className={`absolute inset-x-0 z-30 ${scrubbing ? "" : "mobile-idle-chrome"}`}
          style={{
            bottom: fsBottomBase,
            paddingLeft: fsSafeLeft,
            paddingRight: fsSafeRight,
            height: 36,
            transform: idle ? "translate3d(0, 0, 0)" : "translate3d(0, -50px, 0)",
            transition: "transform .2s cubic-bezier(.2,0,0,1), opacity .25s ease",
          }}>
          <div ref={barRef} data-seek-bar data-scrubbing={scrubbing || undefined} className="relative h-full" style={{ touchAction: "none" }}
            onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={(e) => onBarUp(e, false)} onPointerCancel={(e) => onBarUp(e, true)} onLostPointerCapture={(e) => onBarUp(e, true)}>
            <div className="absolute inset-x-0 top-1/2 rounded-full overflow-hidden"
              style={{
                height: 7,
                transform: scrubbing ? "translate3d(0, -50%, 0) scaleY(1)" : "translate3d(0, -50%, 0) scaleY(0.43)",
                background: scrubbing ? "rgba(255,255,255,.32)" : "rgba(255,255,255,.26)",
                boxShadow: scrubbing ? "0 2px 12px rgba(0,0,0,.5)" : "none",
                transition: "transform .16s cubic-bezier(.2,0,0,1), background-color .16s ease",
              }}>
              <PlaybackProgress clock={playbackClock} duration={duration} preview={legacyPct} previewStore={scrubPreview} active={active && fs && (!idle || scrubbing)} className="h-full rounded-full"
                style={{
                  background: "var(--dyn-video-accent, #fff)",
                  boxShadow: scrubbing ? "0 0 12px var(--dyn-video-accent-glow, rgba(255,255,255,.55))" : "none",
                  transition: scrubbing ? "none" : "background-color .16s ease",
                }} />
            </div>
            <PlaybackProgress clock={playbackClock} duration={duration} preview={legacyPct} previewStore={scrubPreview} active={active && fs && (!idle || scrubbing)} position
              className="absolute top-1/2 rounded-full pointer-events-none"
              style={{
                width: 15,
                height: 15,
                background: "var(--dyn-video-accent, #fff)",
                transform: scrubbing ? "translate(-50%, -50%) scale(1)" : "translate(-50%, -50%) scale(0.6)",
                boxShadow: scrubbing ? "0 0 0 4px var(--dyn-video-accent-ring, rgba(255,255,255,.26)), 0 2px 8px rgba(0,0,0,.6)" : "0 0 8px rgba(0,0,0,.55)",
                transition: "transform .14s ease, background-color .16s ease",
              }} />
            {scrubbing && <ScrubTimePill previewStore={scrubPreview} fallbackPct={legacyPct} duration={duration} />}
          </div>
        </div>
      )}

      {/* 移动端：沉浸全屏（安卓 WebView 不支持 Fullscreen API，改用应用内沉浸层） */}
      {!isDesktop && fs && !idle && (
        <>
          <div className="mobile-idle-chrome mobile-fs-controls absolute inset-x-0 z-40 flex items-center"
            style={{
              bottom: fsBottomBase,
              paddingLeft: fsSafeLeft,
              paddingRight: fsSafeRight,
            }}>
            <Button onClick={() => videoRef.current?.toggle()} aria-label={paused ? tr("settings.group.playback") : tr("common.pause")}
              className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
              {paused ? <IPlayF size={18} /> : <IPauseF size={17} />}
            </Button>
            {landscapeStage && kind === "video" && capabilities.detail.episodes && episodes.length > 1 && nextEpisode && !playbackDisabled && (
              <Button onClick={() => {
                pickEp(nextEpisode.ep_num);
                toast(tr("feed.ep2", nextEpisode.ep_num, ` / ${episodes.length}`), "info", "playback-hint");
              }} aria-label={tr("feed.nextEpisode")} title={tr("feed.nextEpisode")}
                className="mobile-fs-btn mobile-fs-next hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
                <INext size={16} />
              </Button>
            )}
            <PlaybackTime clock={playbackClock} duration={duration} padMinutes active={active && fs && !idle} className="mobile-fs-time flex-1 min-w-0 truncate text-[12px] font-semibold hg-ink-2 tabular-nums" />
            <div className="ml-auto flex items-center gap-2 shrink-0">
              {landscapeStage && kind === "video" && capabilities.detail.episodes && episodes.length > 1 && !isHidden("episodePicker") && (
                <Button onClick={() => setPanel("episodes")} aria-label={tr("common.episodes")}
                  className="mobile-fs-pill hg-chip shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[12.5px] font-semibold hg-ink-2 pressable">
                  <IList size={15} /><span>{tr("common.episodes")}</span>
                </Button>
              )}
              {landscapeStage && quickLines.canShow && !playbackDisabled && (
                <Button
                  type="button"
                  aria-label={tr("common.switchLine")}
                  aria-haspopup="menu"
                  aria-expanded={quickMenu === "line"}
                  onClick={() => {
                    triggerHaptic("tap");
                    setQuickMenu?.((cur) => {
                      const next = cur === "line" ? null : "line";
                      if (next === "line") quickLines.loadOnOpen();
                      return next;
                    });
                  }}
                  className={`mobile-fs-pill mobile-fs-line-pill shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[12.5px] font-semibold pressable ${quickMenu === "line" ? "bg-white text-[#191919]" : "hg-chip hg-ink-2"}`}
                >
                  <IGlobe size={14} strokeWidth={1.8} />
                  <span>{tr("network.line")}</span>
                </Button>
              )}
              {!isHidden("rate") && <Button
                aria-label={tr("feed.switchSpeedCurrentX", effRate)}
                onClick={() => {
                  onUnlockSpeed();
                  const next = nextQuickRate(effRate);
                  setRate(next);
                  videoRef.current?.rate(next);
                }}
                className={`mobile-fs-pill shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[13px] font-bold pressable ${effRate !== 1 ? "bg-white text-[#191919]" : "hg-chip hg-ink-2"}`}>
                <IBoltF size={12} />{effRate}x
              </Button>}
              {!landscapeStage && kind === "video" && capabilities.detail.episodes && episodes.length > 1 && !isHidden("episodePicker") && (
                <Button onClick={() => setPanel("episodes")} aria-label={tr("common.episodes")} title={tr("common.episodes")}
                  className="mobile-fs-btn mobile-fs-ep-icon hg-chip shrink-0 rounded-full flex items-center justify-center pressable">
                  <IList size={17} />
                </Button>
              )}
              {danmaku && kind === "video" && !playbackDisabled && (
                <Button
                  type="button"
                  aria-label={tr("danmaku.title")}
                  aria-pressed={danmaku.enabled}
                  onClick={() => { triggerHaptic("tap"); setDanmakuOpen(true); }}
                  className={`mobile-fs-btn hg-chip shrink-0 rounded-full flex items-center justify-center pressable${danmaku.enabled ? " is-on" : " opacity-75"}`}
                >
                  <IDanmaku size={16} />
                </Button>
              )}
              {!isHidden("fullscreen") && <Button onClick={exitFs} aria-label={tr("feed.exitFullscreen")}
                className="mobile-fs-exit mobile-fs-btn hg-chip shrink-0 rounded-full flex items-center justify-center pressable">
                <ICompress size={17} />
              </Button>}
            </div>
          </div>
        </>
      )}

      {/* 选集 / 评论：桌面停靠在右侧（画面让位），iPhone Duo 展开停靠右侧或半折下方，普通移动端底部弹层 */}
      {isDesktop ? (
        <div className={`desktop-dock-panel ${desktopPanelOpen ? "is-open" : ""}`} aria-hidden={!desktopPanelOpen || undefined} inert={!desktopPanelOpen || undefined}>
          <div className="desktop-dock-inner">
            {desktopPanelOpen && (
              <>
                <div className="shrink-0 flex items-center gap-2 px-4 pt-3 pb-2.5 border-b border-[var(--ios-edge)]">
                  {desktopTabs.length > 1 ? (
                    <SegmentedControl className="flex-1 min-w-0" aria-label={tr("feed.episodesPanel")}
                      activeIndex={Math.max(0, desktopTabs.findIndex(([k]) => k === panel))}>
                      {desktopTabs.map(([k, l]) => (
                        <Button key={k} type="button" aria-pressed={panel === k} onClick={() => setPanel(k)}>{l}</Button>
                      ))}
                    </SegmentedControl>
                  ) : (
                    <span className="flex-1 text-[15px] font-bold text-on">{tr("feed.videoDetails")}</span>
                  )}
                  <Button type="button" onClick={() => setPanel(null)} aria-label={tr("common.close")} className="ios-icon-button">
                    <IClose size={15} />
                  </Button>
                </div>
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                  <Suspense fallback={<PanelFallback />}>
                    {panel === "detail" ? detailBody() : panel === "episodes" && kind === "video" && capabilities.detail.episodes ? (
                      <EpisodesPanel bare seasonPicker={seasonPicker} videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                    ) : panel === "comments" && capabilities.detail.comments ? (
                      <CommentsPanel bare videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                    ) : panel === "article" && canArticle ? (
                      <ArticlePanel bare title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                    ) : null}
                  </Suspense>
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        <>
          {duoSideDockCapable && (
            <div className={`duo-dock-panel ${duoDockedPanelOpen ? "is-open" : ""}`} style={{ width: duo.dockWidth }} aria-hidden={!duoDockedPanelOpen || undefined} inert={!duoDockedPanelOpen || undefined}>
              <div className="duo-dock-inner">
                {visibleDockPanel && (
                  <>
                    {(visibleDockPanel === "detail" || visibleDockPanel === "episodes") && (
                      <div className="shrink-0 flex items-center gap-2 px-4 pt-3 pb-2">
                        {capabilities.detail.episodes ? (
                          <SegmentedControl className="flex-1" aria-label={tr("feed.episodesPanel")} activeIndex={visibleDockPanel === "detail" ? 0 : 1}>
                            {([["detail", tr("feed.details")], ["episodes", tr("common.episodes")]] as const).map(([k, l]) => (
                              <Button aria-pressed={visibleDockPanel === k} key={k} onClick={() => setPanel(k)}>{l}</Button>
                            ))}
                          </SegmentedControl>
                        ) : (
                          <span className="flex-1 text-[15px] font-bold text-on">{tr("feed.videoDetails")}</span>
                        )}
                        <Button onClick={() => setPanel(null)} aria-label={tr("common.close")} className="ios-icon-button">
                          <IClose size={15} />
                        </Button>
                      </div>
                    )}
                    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                      <Suspense fallback={<PanelFallback />}>
                        {visibleDockPanel === "detail" ? detailBody()
                          : visibleDockPanel === "episodes" && capabilities.detail.episodes ? (
                            <EpisodesPanel bare seasonPicker={seasonPicker} videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                          ) : visibleDockPanel === "comments" && capabilities.detail.comments ? (
                            <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                          ) : visibleDockPanel === "article" ? (
                            <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                          ) : null}
                      </Suspense>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {duoSeatedActive && (
            <DuoSeatedDeck
              active={duoSeatedActive}
              topStageHeight={duo.topStageHeight} hingeGap={duo.hingeGap}
              videoRef={videoRef} barRef={barRef} playbackClock={playbackClock}
              paused={paused} duration={duration} effRate={effRate}
              setRate={setRate} onUnlockSpeed={onUnlockSpeed}
              muted={muted} setMuted={setMuted} onOpenMore={() => setPanel("more")}
              scrubPreview={scrubPreview} activePct={legacyPct} scrubbing={scrubbing}
              onBarDown={onBarDown} onBarMove={onBarMove} onBarUp={onBarUp}
              canEpisodes={kind === "video" && capabilities.detail.episodes}
              canComments={capabilities.detail.comments}
              canArticle={canArticle}
              hasMedia={hasMedia}
              requestedTab={requestedSeatedTab}
              onRequestConsumed={clearPanel}
              onTabChange={setSeatedTab}
              renderDetail={() => detailBody()}
              renderEpisodes={() => <EpisodesPanel bare seasonPicker={seasonPicker} videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={clearPanel} />}
              renderComments={() => <CommentsPanel bare videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={clearPanel} />}
              renderArticle={() => <ArticlePanel bare title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={clearPanel} />}
            />
          )}

          <Sheet open={active && panel === "more"} label={tr("feed.playbackSettings")} z={`playback-settings-overlay feed-panel-overlay${useSideDrawer ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <PlaybackSettingsPanel
              rate={effRate} onRate={(value) => { onUnlockSpeed(); setRate(value); videoRef.current?.rate(value); }}
              preferHevc={preferHevc} onPreferHevc={setPreferHevc}
              qualityOptions={qualityOptions} activeQualityId={activeQuality?.id ?? null} onSelectQuality={onSelectQuality}
              videoFit={videoFit} onVideoFit={onVideoFit}
              hasMedia={hasMedia}
              playbackDisabled={playbackDisabled}
              muted={muted} onToggleMuted={() => setMuted(value => !value)}
              onLock={lockControls}
              collected={collected} collectPending={collectPending} onFav={onFav}
              liked={liked} likePending={likePending} onLike={onLike}
              canComments={capabilities.detail.comments} onOpenComments={() => setPanel("comments")}
              canSwipeEpisode={kind === "video" && capabilities.detail.episodes}
              swipeEp={swipeEp}
              onToggleSwipe={() => { const next = !swipeEp; setSwipeEp(next); toast(next ? tr("feed.verticalSwipeForEpisodesOn") : tr("feed.verticalSwipeForEpisodesOff"), "info", "playback-hint"); }}
              canEpisodes={kind === "video" && capabilities.detail.episodes}
              onOpenEpisodes={() => setPanel("episodes")}
              canLines={capabilities.lines}
              onOpenLines={() => { setPanel(null); openLinePicker(); }}
              onReplay={() => {
                videoRef.current?.seek(0, "mobile_replay");
                playbackClock.publish(0);
                videoRef.current?.play("mobile_replay");
                setPanel(null);
                toast(tr("feed.replayingFromStart"), "info", "playback-hint");
              }}
              onEnterPip={pipSupported ? () => toggleUniversalPip(videoRef.current?.el() ?? null, {
                onBeforeEnter: () => setPanel(null),
                onNotice: (msg) => toast(msg, "info", "playback-hint"),
              }) : undefined}
              fs={fs}
              fullscreenHidden={!duoSeatedActive && isHidden("fullscreen")}
              onToggleFullscreen={enterFs ? () => { setPanel(null); if (fs) exitFs(); else enterFs(landscapeVideo); } : undefined}
              onOpenHandoff={canHandoff ? openHandoff : undefined}
              danmakuOn={danmaku?.enabled}
              onOpenDanmaku={danmaku && kind === "video" ? () => { setPanel(null); setDanmakuOpen(true); } : undefined}
              onClose={() => setPanel(null)} />
          </Sheet>

          {/* 评论：移动端底部弹层（横屏全屏或中大屏切右侧抽屉） */}
          <Sheet open={!duoSideDockCapable && !duoSeatedActive && active && panel === "comments" && capabilities.detail.comments} z={`feed-panel-overlay${useSideDrawer ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <div className="feed-comments-sheet">
              {!duoSideDockCapable && !duoSeatedActive && panel === "comments" && capabilities.detail.comments && (
                <Suspense fallback={<PanelFallback />}>
                  <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                </Suspense>
              )}
            </div>
          </Sheet>

          {/* 图文正文 */}
          <Sheet open={!duoSideDockCapable && !duoSeatedActive && active && panel === "article"} z={`feed-panel-overlay${useSideDrawer ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <div className="feed-article-sheet">
              {!duoSideDockCapable && !duoSeatedActive && panel === "article" && (
                <Suspense fallback={<PanelFallback />}>
                  <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                </Suspense>
              )}
            </div>
          </Sheet>

          <Sheet open={!duoSideDockCapable && !duoSeatedActive && active && (panel === "detail" || (panel === "episodes" && capabilities.detail.episodes))} z={`feed-panel-overlay${useSideDrawer ? " is-landscape-drawer" : ""}`} label={panel === "detail" ? tr("feed.videoDetails") : tr("common.episodes")} onClose={() => setPanel(null)}>
            <div className="video-details-sheet">
              {/* 双栏抽屉：详情 / 选集 */}
              <div className="shrink-0 flex items-center gap-2 px-4 pb-2">
                {capabilities.detail.episodes ? (
                  <SegmentedControl className="flex-1" aria-label={tr("feed.episodesPanel")} activeIndex={panel === "detail" ? 0 : 1}>
                    {([["detail", tr("feed.details")], ["episodes", tr("common.episodes")]] as const).map(([k, l]) => (
                      <Button aria-pressed={panel === k} key={k} onClick={() => setPanel(k)}>{l}</Button>
                    ))}
                  </SegmentedControl>
                ) : (
                  <span className="flex-1 text-[15px] font-bold text-on">{tr("feed.videoDetails")}</span>
                )}
                <Button onClick={() => setPanel(null)} aria-label={tr("common.close")}
                  className="ios-icon-button">
                  <IClose size={15} />
                </Button>
              </div>

              {panel === "detail" || (panel === "episodes" && capabilities.detail.episodes) ? (
                capabilities.detail.episodes ? (
                  <PanelSwipeArea panel={panel} onChange={setPanel} rotated={rotated} allowPullDownClose={!useSideDrawer}>
                    <Suspense fallback={<PanelFallback />}>
                      {panel === "episodes" ? (
                        <EpisodesPanel bare seasonPicker={seasonPicker} videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                      ) : detailBody()}
                    </Suspense>
                  </PanelSwipeArea>
                ) : (
                  <Suspense fallback={<PanelFallback />}>{detailBody()}</Suspense>
                )
              ) : null}
            </div>
          </Sheet>
        </>
      )}

      {!isDesktop && active && !controlsLocked && qualityOptions && qualityOptions.length >= 2 && onSelectQuality && (
        <MobilePlayerPopover
          open={quickMenu === "quality"}
          anchor="top-right"
          rotated={rotated}
          onClose={closeQuickMenu}
        >
          <QuickQualityMenuContent
            options={qualityOptions}
            activeId={activeQuality?.id ?? null}
            onPick={onSelectQuality}
            onClose={closeQuickMenu}
          />
        </MobilePlayerPopover>
      )}
      {!isDesktop && active && fs && !controlsLocked && quickLines.canShow && (
        <MobilePlayerPopover
          open={quickMenu === "line"}
          anchor="bottom-right"
          rotated={rotated}
          onClose={closeQuickMenu}
        >
          <QuickLineMenuContent
            lines={quickLines}
            onClose={closeQuickMenu}
            onOpenFullPicker={capabilities.lines ? openLinePicker : undefined}
          />
        </MobilePlayerPopover>
      )}

      {handoffPayload && !isDemoOfflineSource(activeSource) && (
        <Suspense fallback={null}>
          <LanHandoffModal
            open={active && handoffPayload !== null}
            onClose={() => setHandoffPayload(null)}
            payload={handoffPayload}
            useSideDrawer={useSideDrawer}
          />
        </Suspense>
      )}
      {danmaku && danmakuOpen && kind === "video" && (
        <DanmakuQuickPanel open={active && danmakuOpen} onClose={() => setDanmakuOpen(false)} controller={danmaku} useSideDrawer={useSideDrawer} />
      )}
    </>
  );
}

export function FeedMobileTopTools({
  isDesktop, controlsLocked, active, fs, idle, rotated, vpLandscape = false, clean, inline = false,
  currentQuality, onToggleQuality, qualityPlan, qualityOptions: rawQualityOptions, activeQuality: rawActiveQuality = null,
  qualityMode: rawQualityMode, qualityPillLabel: rawQualityPillLabel,
  onSelectQuality, qualityMenuOpen = false, onOpenQualityMenu,
  muted = false, onToggleMuted, onLock, onOpenMore,
  playbackDisabled = false, searchLabel, onSearch,
}: {
  isDesktop: boolean;
  controlsLocked: boolean;
  active: boolean;
  fs: boolean;
  idle: boolean;
  rotated: boolean;
  vpLandscape?: boolean;
  clean: boolean;
  inline?: boolean;
  currentQuality: "HD" | "SD" | null;
  onToggleQuality?: () => void;
  qualityPlan?: ResolvedQualityPlan;
  qualityOptions?: readonly ResolvedQualityOption[];
  activeQuality?: ResolvedQualityOption | null;
  qualityMode?: QualitySourceMode;
  qualityPillLabel?: string;
  onSelectQuality?: (option: ResolvedQualityOption) => void;
  qualityMenuOpen?: boolean;
  onOpenQualityMenu?: () => void;
  muted?: boolean;
  onToggleMuted?: () => void;
  onLock?: () => void;
  onOpenMore?: () => void;
  playbackDisabled?: boolean;
  searchLabel?: string;
  onSearch?: () => void;
}) {
  const { hiddenPlaybackButtons } = usePreferences();
  const toast = useToast();
  if (isDesktop || controlsLocked || !active || (fs && idle) || (!fs && clean)) return null;
  const qualityOptions = rawQualityOptions ?? qualityPlan?.options;
  const activeQuality = rawActiveQuality ?? qualityPlan?.active ?? null;
  const qualityMode = rawQualityMode ?? qualityPlan?.mode;
  const qualityPillLabel = rawQualityPillLabel ?? qualityPlan?.pillLabel;
  const isHidden = (button: PlaybackButton) => !isPlaybackButtonAlwaysVisible(button)
    && hiddenPlaybackButtons.includes(button);
  const showFsMute = fs && !!onToggleMuted && !isHidden("mute");
  const showFsLock = fs && !!onLock && !isHidden("lockControls");
  const showFsPip = fs && isManualPipSupported() && !playbackDisabled && !isHidden("pip");
  const showFsMore = fs && !!onOpenMore;
  const hasDynamicQualities = Boolean(qualityOptions && qualityOptions.length >= 2 && onSelectQuality);
  const isLegacyTwoQuality = hasDynamicQualities && qualityMode === "legacy" && qualityOptions!.length === 2;
  const qualityText = qualityPillLabel || activeQuality?.label || currentQuality;
  const qualityAriaName = activeQuality?.label
    || (currentQuality === "HD" ? tr("feed.hd") : currentQuality === "SD" ? tr("feed.sd") : qualityText || "");
  const isAccentQuality = Boolean(
    qualityMenuOpen
    || (hasDynamicQualities ? (activeQuality && !activeQuality.isAuto) : currentQuality === "HD"),
  );
  return (
    <div className={`${inline ? "feed-mobile-top-tools is-inline shrink-0 pointer-events-auto" : "mobile-idle-chrome feed-mobile-top-tools absolute z-40"} flex items-center ${fs ? "gap-1.5" : "gap-2"}`}
      data-rotated={rotated || undefined}
      style={inline ? undefined : {
        top: rotated
          ? "calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + 8px)"
          : fs && vpLandscape
            ? "max(10px, var(--native-sat, 0px), env(safe-area-inset-top, 0px))"
            : fs
              ? "calc(var(--sat, 0px) + 8px)"
              : "calc(var(--sat, 0px) + 6px)",
        right: rotated
          ? "calc(max(var(--sab, 0px), var(--native-sab, 0px), env(safe-area-inset-bottom, 0px)) + 12px)"
          : "calc(max(var(--sar, 0px), var(--native-sar, 0px), env(safe-area-inset-right, 0px)) + 12px)",
      }}>
      {onSearch && !fs && <Button type="button" aria-label={searchLabel ?? tr("common.search")} onClick={onSearch} className="feed-context-search pressable">
        <ISearch size={14} /><span>{searchLabel ?? tr("common.search")}</span>
      </Button>}
      {qualityText && (hasDynamicQualities ? (
        isLegacyTwoQuality ? (
          <Button type="button"
            className={`feed-current-quality pressable${currentQuality === "HD" ? " is-hd" : ""}`}
            aria-pressed={currentQuality === "HD"}
            aria-label={tr("feed.switchQualityCurrent", qualityAriaName)}
            onClick={() => {
              const next = qualityOptions!.find((opt) => opt.id !== activeQuality?.id) ?? qualityOptions![0];
              if (!next) return;
              triggerHaptic("tap");
              onSelectQuality!(next);
            }}>
            <span className="truncate">{qualityText}</span>
          </Button>
        ) : (
          <Button type="button"
            className={`feed-current-quality pressable${isAccentQuality ? " is-hd" : ""}${qualityMenuOpen ? " is-open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={qualityMenuOpen}
            aria-label={tr("feed.switchQualityCurrent", qualityAriaName)}
            onClick={() => {
              triggerHaptic("tap");
              onOpenQualityMenu?.();
            }}>
            <span className="truncate">{qualityText}</span>
          </Button>
        )
      ) : onToggleQuality ? (
        <Button type="button"
          className={`feed-current-quality pressable${currentQuality === "HD" ? " is-hd" : ""}`}
          aria-pressed={currentQuality === "HD"}
          aria-label={tr("feed.switchQualityCurrent", qualityAriaName)}
          onClick={onToggleQuality}>
          <span className="truncate">{qualityText}</span>
        </Button>
      ) : (
        <span className="feed-current-quality is-static" aria-label={tr("feed.currentQuality", qualityAriaName)}><span className="truncate">{qualityText}</span></span>
      ))}
      {showFsMute && (
        <Button type="button" disabled={playbackDisabled}
          aria-label={muted ? tr("feed.unmute") : tr("common.mute")} aria-pressed={muted}
          onClick={onToggleMuted}
          className={`feed-top-tool-btn pressable${muted ? " is-active" : ""}`}>
          {muted ? <IVolMute size={16} /> : <IVol size={16} />}
        </Button>
      )}
      {showFsLock && (
        <Button type="button"
          aria-label={tr("feed.lockScreen")} title={tr("feed.lockScreen")}
          onClick={onLock}
          className="feed-top-tool-btn pressable">
          <ILockF size={16} />
        </Button>
      )}
      {showFsPip && (
        <Button type="button"
          aria-label={tr("player.pip")} title={tr("player.pip")}
          onClick={() => toggleUniversalPip(getActivePipTargetVideo(), {
            onNotice: (msg) => toast(msg, "info", "playback-hint"),
          })}
          className="feed-top-tool-btn pressable">
          <IPip size={16} />
        </Button>
      )}
      {showFsMore && (
        <Button type="button"
          aria-label={tr("feed.morePlaybackSettings")}
          onClick={onOpenMore}
          className="feed-top-tool-btn pressable">
          <IMore size={17} />
        </Button>
      )}
    </div>
  );
}
