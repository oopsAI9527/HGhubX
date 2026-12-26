import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cover, isMobile } from "../../shared/api/api";
import { useAccount, useNavigationActions, usePlaybackAudio, usePlaybackChrome, usePreferences, useSourceState, useStickyToast, useToast } from "../../shared/model/store";
import { Img, registerRotatedToastHost } from "../../shared/ui/ui";
import { registerOverlayBack } from "../../shared/lib/back";
import { PlaybackLock, VideoSurface, createPlaybackClock, preloadHls, useMediaSession, useVideoFit, type VideoHandle } from "../playback";
import { LandscapeBrightnessOverlay, LandscapeGestureHud, usePlaybackQuality } from "../playback/LandscapeGestureHud";
import { useLandscapeGestures } from "../playback/useLandscapeGestures";
import { computeFeedWindow, useFeedMediaCache } from "./feedCache";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { useFsIdle, useHomeNavIdle } from "./fsIdle";
import { useMobileHoldGuide } from "./useMobileHoldGuide";
import { useFeedDetails } from "./useFeedDetails";
import { useFeedEpisodeState, useFeedResume, useFeedResumeToast } from "./useFeedResume";
import { useFeedViewport, type FeedPanel, type PinchState } from "./useFeedViewport";
import { useFeedTouchGestures } from "./useFeedTouchGestures";
import { useFeedActions } from "./useFeedActions";
import { buildFeedMeta, useFeedMediaLoader } from "./useFeedMediaLoader";
import { useFeedKeyboard } from "./useFeedKeyboard";
import FeedItemChrome, { FeedEmpty, FeedSkippingBlocked, FeedTagGatePending } from "./FeedItemChrome";
import { FeedMobileTopTools, FeedPlayerShellChrome } from "./FeedPlayerShellChrome";
import { tr } from "../../shared/i18n";

const InplaceSearch = lazy(() => import("../search/InplaceSearch").then((m) => ({ default: m.InplaceSearch })));
const TagBlockMenu = lazy(() => import("../../shared/ui/TagBlockMenu").then((m) => ({ default: m.TagBlockMenu })));
const KeyboardShortcutsModal = lazy(() => import("./KeyboardShortcutsModal"));
const MobileHoldGuide = lazy(() => import("./MobileHoldGuide"));

type Props = {
  videoIds: number[];
  startIndex?: number;
  title?: string;
  mode: "home" | "context";
  kind?: "video" | "post";
  active: boolean;
  bottomInset: number;
  onBack?: () => void;
  onNearEnd?: () => void;
  onBlocked?: (id: number) => void;
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
};

export default function Feed({
  videoIds, startIndex = 0, title = "", mode, kind = "video", active, bottomInset,
  onBack, onNearEnd, onBlocked, startEp, startTime,
}: Props) {
  const { isLiked, isFav, setLiked, setCollected, setFollowing, toggleFollowLocal, actionPending, accountScope, accountGeneration, addHistory, user, history, follows } = useAccount();
  const { muted, setMuted, volume, setVolume } = usePlaybackAudio();
  const { theater, setTheater, fs: storeFs, setFs, clean, setClean, setLocked } = usePlaybackChrome();
  const { lineEpoch, capabilities, activeSource } = useSourceState();
  const activeSourceRev = activeSource ? `${activeSource.id}@${activeSource.version}@${activeSource.installedAt}` : "";
  const sourceOrganization = useSourceOrganization();
  const { push } = useNavigationActions();
  const prefs = usePreferences();
  const { swipeEp, setSwipeEp, preferHevc, setPreferHevc, ambientGlow, playbackRate: rate, setPlaybackRate: setRate } = prefs;
  const toast = useToast();
  const isDesktop = !isMobile;
  const holdGuide = useMobileHoldGuide();
  const contentPreferences = useContentPreferences();
  const { preferences, revision, blockReason } = contentPreferences;
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [tagMenu, setTagMenu] = useState(false);
  const [searching, setSearching] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const tagMenuMounted = useRef(false);
  const shortcutsMounted = useRef(false);
  if (tagMenu) tagMenuMounted.current = true;
  if (shortcutsOpen) shortcutsMounted.current = true;
  const [tagSelection, setTagSelection] = useState<string[]>([]);
  const [originEpoch, setOriginEpoch] = useState(0);
  const canPlayMedia = Boolean(capabilities.playback.hls || capabilities.playback.mp4 || capabilities.playback.flv);
  const preferDirect = Boolean(capabilities.playback.mp4 && !capabilities.playback.hls && !capabilities.playback.flv);
  const preferFlv = Boolean(capabilities.playback.flv && !capabilities.playback.hls && !capabilities.playback.mp4);
  useEffect(() => { if (active && !preferDirect && !preferFlv) preloadHls(); }, [active, preferDirect, preferFlv]);

  const cacheIdsRef = useRef<number[]>(videoIds);
  const cacheIndexRef = useRef(startIndex);
  const activeCacheKeysRef = useRef({ tagKey: "", playKey: "", relatedKey: "" });
  const {
    checked, checkedRef, markChecked, tagErrors, tagErrorsRef, setTagError, clearTagError,
    playUrls, playUrlsRef, putPlayUrl, clearPlayUrl, clearAllPlayUrls, keepOnlyPlayUrl, isPlayUrlFresh, hasPlayUrl, hevcUrls, putHevcUrl,
    relatedByVideo, relatedByVideoRef, putRelated, pinnedIds,
  } = useFeedMediaCache(cacheIdsRef, cacheIndexRef, activeCacheKeysRef);

  const { details, putDetail, detailsRef, posts, putPost, postsRef, tagsByKey, requestDetail, effectiveVideoIds } = useFeedDetails({
    videoIds, mode, kind, activeSourceRev, accountScope, accountGeneration: accountGeneration(), lineEpoch, originEpoch, filtering, revision,
    blockReason, checked, tagErrors,
  });

  const playerRootRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const zoomStageRef = useRef<HTMLDivElement>(null);
  const surfaceItemKeyRef = useRef("");

  const episodeState = useFeedEpisodeState(accountScope, videoIds[startIndex], startEp, startTime);
  const [playingKey, setPlayingKey] = useState("");
  const [proxyRetry, setProxyRetry] = useState(0);

  const playbackClock = useMemo(() => createPlaybackClock(), []);
  const [duration, setDuration] = useState(0);
  const [vsize, setVsize] = useState({ key: "", scope: "", w: 0, h: 0 });
  const [endedKey, setEndedKey] = useState("");
  const [paused, setPaused] = useState(false);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");
  const [panel, setPanel] = useState<FeedPanel>(null);
  const [seatedDetail, setSeatedDetail] = useState(false);
  const [quickMenu, setQuickMenu] = useState<"quality" | "line" | "desktop" | null>(null);
  const [selectedQualityId, setSelectedQualityId] = useState<string | null>(null);

  const fs = active && storeFs;

  const [barScrubbing, setBarScrubbing] = useState(false);
  const [desktopScrubbing, setDesktopScrubbing] = useState(false);
  const { idle, setIdle, wake, arm, phase, fadeOpacity, stageProps } = useFsIdle(isDesktop, fs, prefs.fsIdleSecs, prefs.idleControlsTransparency,
    playerRootRef, !active || paused || waiting || !duration || !!err || controlsLocked || barScrubbing || desktopScrubbing || !!panel || !!quickMenu || tagMenu || searching || shortcutsOpen);
  useHomeNavIdle(!isDesktop && mode === "home" && active && effectiveVideoIds.length > 0, phase, fadeOpacity, arm);
  const chromeIdle = idle || phase === "hidden" || controlsLocked;

  const isItemAllowed = useCallback((id: number | undefined) => {
    if (!filtering) return true;
    const key = `${accountScope}:${lineEpoch}:${kind}:${id}`;
    if (!checked[key] && !(key in tagsByKey)) return false;
    const tags = key in tagsByKey ? tagsByKey[key] : (id !== undefined ? (kind === "post" ? posts[id]?.tags : details[id]?.tags) : undefined);
    return !blockReason(tags);
  }, [filtering, accountScope, lineEpoch, kind, checked, tagsByKey, posts, details, blockReason]);

  const {
    idsRef, index, renderIndex, fullscreen, vpLandscape, duo, orientTransition,
    onScroll, go, dragFeed, settleDrag, stepDir, canStep, desktopNext, toggleFull, enterFs, exitFs, requestLandscapeOrientation,
  } = useFeedViewport({
    playerRootRef, boxRef, videoRef, pinchRef, videoIds, effectiveVideoIds, startIndex, mode, kind, active,
    isItemAllowed, isDesktop, fs, setFs, setClean, paused, wake, swipeEp, epMap: episodeState.epMap, setEpMap: episodeState.setEpMap,
    details, canSelectEpisodes: capabilities.detail.episodes, setPanel, onNearEnd, toast,
  });

  const curId = effectiveVideoIds[index];
  const nextVideoId = effectiveVideoIds[index + 1];
  const relatedKey = `${lineEpoch}:${curId}`;
  const related = relatedByVideo[relatedKey] || [];
  const detail = details[curId];
  const tagKey = `${accountScope}:${lineEpoch}:${kind}:${curId}`;
  const permissionKey = `${tagKey}:${revision}`;
  const [videoFit, setVideoFit] = useVideoFit(permissionKey);
  const currentTags = tagKey in tagsByKey ? tagsByKey[tagKey] : (kind === "post" ? posts[curId]?.tags : detail?.tags);
  const tagsReady = !!checked[tagKey] || tagKey in tagsByKey;
  const blocked = filtering && tagsReady ? blockReason(currentTags) : null;
  const allowed = !filtering || (tagsReady && !blocked);
  const closePanels = useCallback(() => { setPanel(null); setQuickMenu(null); setTagMenu(false); setShortcutsOpen(false); }, [setPanel]);
  const openPreferences = () => { closePanels(); push({ kind: "settings", section: "content" }); };
  const openTagMenu = (selected: string[] = []) => { setTagSelection(selected); setPanel(null); setTagMenu(true); };
  const openTag = (tag: string) => { closePanels(); push({ kind: "tag", tag, name: tag }); };
  const notifyLocked = useCallback(() => toast(tr("feed.tapButtonToUnlock"), "info", "playback-hint"), [toast]);
  const togglePlayback = useCallback(() => {
    if (canPlayMedia) videoRef.current?.toggle();
  }, [canPlayMedia]);

  const toggleSwipeEp = () => {
    const next = !swipeEp;
    setSwipeEp(next);
    toast(next ? tr("feed.verticalSwipeForEpisodesOn") : tr("feed.verticalSwipeForEpisodesOff"), "info", "playback-hint");
  };

  useEffect(() => { setTagMenu(false); setTagSelection([]); }, [curId, lineEpoch, accountScope]);
  useEffect(() => { if (!active) { setSearching(false); setShortcutsOpen(false); setQuickMenu(null); } }, [active]);
  useEffect(() => {
    setLocked(active && controlsLocked);
    return () => { if (active) setLocked(false); };
  }, [active, controlsLocked, setLocked]);
  useEffect(() => { if (blocked && mode === "home" && active) onBlocked?.(curId); }, [blocked, mode, active, curId, onBlocked]);
  useEffect(() => { if (!allowed) { setPanel(null); setTagMenu(false); } }, [allowed]);

  const actionContext = useRef({ accountScope, lineEpoch, id: curId, ep: 1, kind });
  const playGuard = useRef({ allowed, id: curId, permissionKey, playKey: "" });
  const { curEp, epMap, playKey, initialStart, isCurrentPlayback, recordPlayStart, onTimeTick, onDurationTick, pickEp, hasHistoryFor, resolvePrefetchEp } = useFeedResume({
    episodeState, kind, active, allowed, accountScope, history, addHistory,
    curId, detail, initialVideoId: videoIds[startIndex], startEp, permissionKey, duration, setDuration,
    videoRef, playbackClock, playGuard, actionContext, setPanel,
  });
  actionContext.current = { accountScope, lineEpoch, id: curId, ep: curEp, kind };
  playGuard.current = { allowed, id: curId, permissionKey, playKey };
  cacheIdsRef.current = effectiveVideoIds;
  cacheIndexRef.current = index;
  activeCacheKeysRef.current = { tagKey, playKey, relatedKey };

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(wake, [playKey, fullscreen, wake]);

  const post = posts[curId];
  const episodes = detail?.episodes || [];
  const mainUrl = kind === "post" ? (post?.video_url || "") : (playUrls[playKey] || "");
  const hevcUrl = kind === "post" ? "" : (hevcUrls[playKey] || "");
  const { currentEpisode, nextEpisodeNum, retryStream, retryStreamInteractive, allowInteractivePlayback, handleStreamError, markStreamHealthy, playQualities, danmaku } = useFeedMediaLoader({
    active, interactiveOnOpen: mode === "context" && curId === videoIds[startIndex],
    mounted, mode, kind, index, effectiveVideoIds, curId, curEp, nextVideoId, episodes,
    accountScope, lineEpoch, activeSourceRev, browserMode: activeSource?.networkMode === "browser", proxyRetry, setProxyRetry, setOriginEpoch, filtering, allowed, blockReason, onBlocked,
    canPlayHls: capabilities.playback.hls, canPlayMp4: capabilities.playback.mp4, canPlayFlv: Boolean(capabilities.playback.flv), canRelated: capabilities.detail.related,
    preferDirect, preferFlv, preferHevc, selectedQualityId, skipIntroSecs: prefs.skipIntroSecs, skipOutroSecs: prefs.skipOutroSecs, panel, seatedDetail, relatedKey, permissionKey,
    playKey, playingKey, setPlayingKey, playUrl: (preferHevc && hevcUrl ? hevcUrl : mainUrl), paused, duration, err, setErr, setWaiting, videoRef, playbackClock,
    actionContext, playGuard, idsRef, details, detailsRef, postsRef, checkedRef, tagErrorsRef,
    playUrls, playUrlsRef, hevcUrls, relatedByVideoRef, pinnedIds,
    requestDetail, putDetail, putPost, markChecked, setTagError, clearTagError,
    putPlayUrl, putHevcUrl, clearPlayUrl, clearAllPlayUrls, keepOnlyPlayUrl, isPlayUrlFresh, hasPlayUrl, putRelated, isCurrentPlayback, recordPlayStart, hasHistoryFor, resolvePrefetchEp,
  });
  const pickEpisodeFromControls = (ep: number) => {
    if (ep !== curEp) allowInteractivePlayback(ep, proxyRetry);
    pickEp(ep);
  };
  const quality = usePlaybackQuality({
    kind, scopeKey: `${playKey}:${lineEpoch}:${proxyRetry}`, qualities: playQualities[playKey], mainUrl, hevcUrl, preferHevc, setPreferHevc,
    selectedQualityId, setSelectedQualityId, videoRef, toast,
  });
  const playUrl = quality.plan.url;
  const measurementKey = JSON.stringify([accountScope, lineEpoch, permissionKey, playKey, playUrl]);
  // Same-series episode swaps keep the last confirmed series aspect ratio until the new
  // episode reports its own size so .fs-landscape and active toasts never drop to portrait.
  const videoSize = vsize.key === measurementKey || (vsize.scope === permissionKey && vsize.w > 0 && vsize.h > 0)
    ? vsize
    : { key: measurementKey, scope: permissionKey, w: 0, h: 0 };
  /* Keep playback hints in one slot ("playback-hint"), and in fullscreen wait when the
     current series has no confirmed aspect ratio yet so landscape rotation settles first. */
  const [pendingEpisodeToast, setPendingEpisodeToast] = useState<string | null>(null);
  const showEpisodeToast = useCallback((msg: string, immediate = false) => {
    if (immediate || isDesktop || !fs) { toast(msg, "info", "playback-hint"); return; }
    setPendingEpisodeToast(msg);
  }, [fs, isDesktop, toast]);
  useEffect(() => {
    if (!pendingEpisodeToast) return;
    if (err) { setPendingEpisodeToast(null); return; }
    if (!fs || isDesktop) {
      setPendingEpisodeToast(null);
      toast(pendingEpisodeToast, "info", "playback-hint");
      return;
    }
    if (videoSize.h <= 0 || videoSize.w <= 0) return;
    setPendingEpisodeToast(null);
    toast(pendingEpisodeToast, "info", "playback-hint");
  }, [err, fs, isDesktop, pendingEpisodeToast, toast, videoSize]);
  useFeedResumeToast(episodeState, { active, allowed, kind, curId, curEp, accountScope, playUrl, err, showEpisodeToast });
  // 等播放画面就绪再提示，启动动画/协议、加载失败和其他面板不叠加教程。
  const showHoldGuide = !isDesktop && !holdGuide.seen && active && allowed
    && !!playUrl && duration > 0 && !err && !panel && !tagMenu && !controlsLocked && !shortcutsOpen;
  const mediaActive = active && !tagMenu && !showHoldGuide && !searching && !shortcutsOpen;

  useEffect(() => { videoRef.current?.trace("page.active", { active, view: mode, video_id: curId, episode: curEp }); }, [active, mode, curId, curEp]);
  const meta = buildFeedMeta(kind, detail, post, currentEpisode);

  const posterUrl = cover(meta.cover, 900);
  const articleHtml = kind === "post" && !post?.video_url ? (post?.content || "") : "";

  /* 沉浸全屏 + 横屏视频 → 舞台旋转 90°，看起来就是横屏 */
  const rotated = !isDesktop && fs && videoSize.w > videoSize.h && videoSize.h > 0 && !vpLandscape;
  const landscapeVideo = videoSize.w > 0 && videoSize.h > 0 && videoSize.w > videoSize.h;
  useLayoutEffect(() => (rotated ? registerRotatedToastHost(playerRootRef.current) : undefined), [rotated, allowed, blocked, effectiveVideoIds.length]);

  const {
    liked, collected, likePending, collectPending, followPending, heartBurst,
    likeCount, collectCount, onLike, onFav, onFollow,
  } = useFeedActions({
    videoRef, mounted, actionContext, accountScope, lineEpoch,
    curId, curEp, kind, meta, detail, posts, user, follows,
    isLiked, isFav, setLiked, setCollected, setFollowing, toggleFollowLocal, actionPending, toast,
  });

  const {
    zoom, liveZoomRef, setZoom, holdSpeed, lockedRate, cue, unlockSpeed, lockControls,
    scrubbing, scrubPreview, barRef, onDown, onMove, onUp, onBarDown, onBarMove, onBarUp, chromeSwipeProps,
  } = useFeedTouchGestures({
    videoRef, pinchRef, zoomStageRef, playbackClock, isDesktop, active, controlsLocked, setControlsLocked, showHoldGuide, rate,
    rotated, fs, clean, setClean, idle, autoIdle: phase !== "visible", setIdle, arm, wake, swipeEp, kind, curId, epMap, setEpMap: episodeState.setEpMap,
    episodesLength: episodes.length, go, dragFeed, settleDrag, duration, playUrl, playKey, setPanel, setTagMenu, toast, episodeToast: showEpisodeToast,
    holdEnabled: !isDesktop && allowed && !panel && !tagMenu && !searching && orientTransition === "idle",
  });
  const landscapeGestures = useLandscapeGestures({
    enabled: active && ((!isDesktop && fs && (rotated || vpLandscape)) || fullscreen) && !controlsLocked && !panel && !quickMenu && !tagMenu && !searching && !shortcutsOpen && !showHoldGuide && holdSpeed === 0 && orientTransition === "idle",
    rotated, isDesktop, volume, muted, setVolume, setMuted, onWake: wake, touchHandlers: { onDown, onMove, onUp },
  });
  const pauseEpisodeHintVisible = !isDesktop && fs && active && kind === "video" && paused && !err && !scrubbing && !controlsLocked && episodes.length > 1;
  useStickyToast(pauseEpisodeHintVisible, tr("feed.ep2", curEp, ` / ${episodes.length}`), "playback-hint", "info");
  useEffect(() => { setBarScrubbing(scrubbing || holdSpeed > 0 || showHoldGuide || landscapeGestures.dragging); }, [scrubbing, holdSpeed, showHoldGuide, landscapeGestures.dragging]);

  const effRate = holdSpeed || lockedRate || rate;
  /* The pinch-zoom reset capsule fades in place without unmounting (issue #19). */
  const capsuleOn = !fs && !clean && !isDesktop && zoom.s > 1.05;

  /* 若用户在视频首帧宽高解析出来前已点进全屏，解析出横屏后自动补发横屏方向请求 */
  useEffect(() => {
    if (!active || isDesktop || !fs || !landscapeVideo || vpLandscape) return;
    requestLandscapeOrientation();
  }, [active, isDesktop, fs, landscapeVideo, vpLandscape, requestLandscapeOrientation]);

  /* 切换条目/集数时重置播放状态 */
  useEffect(() => {
    setDuration(0); setErr(""); setWaiting(kind === "video" && canPlayMedia); setPaused(false);
    setPlayingKey(""); setQuickMenu(null);
    playbackClock.publish(0);
  }, [playKey, kind, playbackClock, canPlayMedia]);

  /* 音量/静音同步（移动端未手调前固定 1.0 增益，横屏右滑调音量后实时同步） */
  const effectiveVolume = landscapeGestures.effectiveVolume;
  useEffect(() => { videoRef.current?.mute(muted); }, [muted]);
  useEffect(() => { videoRef.current?.volume(effectiveVolume); }, [effectiveVolume]);
  /* 倍速同步（长按 2x / 锁定 2x / 基准倍速） */
  useEffect(() => { videoRef.current?.rate(effRate); }, [effRate, playKey]);

  /* 键盘（面板打开时仍保留播控与面板切换快捷键） */
  useFeedKeyboard({
    active, allowed, controlsLocked, showHoldGuide, tagMenu, searching, shortcutsOpen, setShortcutsOpen,
    isDesktop, mode, kind, hasVideoUrl: Boolean(post?.video_url), canPlay: canPlayMedia,
    canSearch: capabilities.search, canComments: capabilities.detail.comments, canEpisodes: capabilities.detail.episodes,
    panel, setPanel, closePanels, setSearching, videoRef, playbackClock, duration, effRate, setRate, onUnlockSpeed: unlockSpeed,
    muted, setMuted, volume, setVolume, fs, landscapeVideo, toggleFull, enterFs, exitFs, setTheater,
    togglePlayback, stepDir, onLike, onFav, toast,
  });

  useMediaSession({
    active: active && allowed && (Boolean(playUrl) || (kind === "video" && canPlayMedia && curId !== undefined)) && !err && !tagMenu && !showHoldGuide && !searching && !shortcutsOpen,
    getVideo: () => videoRef.current?.el() ?? null,
    backgroundPlay: prefs.backgroundPlay,
    autoPip: prefs.autoPip,
    title: meta.episodeTitle || (meta.title && episodes.length > 1 ? `${meta.title}${tr("feed.ep", curEp)}` : meta.title),
    artist: meta.author,
    album: activeSource ? sourceDisplayName(activeSource, sourceOrganization) : "",
    posterUrl,
    mediaKey: `${playKey}:${playUrl ? "1" : "0"}`,
    playing: !paused && !waiting && !err && playingKey === playKey,
    muted,
    duration,
    playbackRate: effRate,
    canPrev: canStep(-1),
    canNext: canStep(1),
    onPlay: () => videoRef.current?.play("media_session"),
    onPause: () => videoRef.current?.pause("media_session"),
    onToggle: togglePlayback,
    onPrev: () => stepDir(-1),
    onNext: () => stepDir(1),
    onSeekTo: (t) => { videoRef.current?.seek(t, "media_session"); playbackClock.publish(t); },
  });

  /* 安卓返回键：面板打开时先关面板（按活跃实例栈式注册，不覆盖其他页面拦截器） */
  useEffect(() => {
    if (!active || !panel) return undefined;
    return registerOverlayBack(() => { setPanel(null); return true; });
  }, [active, panel]);

  const pictureEnhancement = useMemo(
    () => ({ enabled: prefs.enhanceMode === "detail", strength: prefs.enhanceStrength }),
    [prefs.enhanceMode, prefs.enhanceStrength],
  );
  const srTestOptions = useMemo(() => ({
    scale: prefs.srTestScale,
    detailGain: prefs.srTestDetailGain,
    portraitContrast: prefs.srTestPortraitContrast,
    deblock: prefs.srTestDeblock,
    grain: prefs.srTestGrain,
    faceMask: prefs.srTestFaceMask,
  }), [prefs.srTestScale, prefs.srTestDetailGain, prefs.srTestPortraitContrast, prefs.srTestDeblock, prefs.srTestGrain, prefs.srTestFaceMask]);

  if (curId && mode === "home" && blocked) return <FeedSkippingBlocked active={active} />;

  if (curId && filtering && !tagsReady) {
    return <FeedTagGatePending active={active} error={tagErrors[tagKey]} recoveryKey={tagKey} onRetry={() => {
      clearTagError(tagKey);
      setProxyRetry(value => value + 1);
    }} />;
  }

  if (!effectiveVideoIds.length) return <FeedEmpty active={active} onBack={onBack} />;

  const itemSurfaceKey = `${accountScope}:${lineEpoch}:${kind}:${curId}`;
  if (playUrl) surfaceItemKeyRef.current = itemSurfaceKey;
  const keepVideoSurface = Boolean(playUrl) || (kind === "video" && surfaceItemKeyRef.current === itemSurfaceKey);
  const feedWindow = computeFeedWindow(effectiveVideoIds.length, index, renderIndex, fs || fullscreen);
  const activeZoom = pinchRef.current ? liveZoomRef.current : zoom;

  const duoDocked = !isDesktop && !fs && (duo.splitMode === "side-third" || duo.splitMode === "side-half") && !!panel && panel !== "more";
  const duoSeated = !isDesktop && !fs && duo.splitMode === "seated";
  const inlineTopTools = !isDesktop && (fs || mode === "context");
  const mobileTopTools = !isDesktop ? (
    <FeedMobileTopTools inline={inlineTopTools}
      isDesktop={isDesktop} controlsLocked={controlsLocked} active={active && !searching} fs={fs} idle={chromeIdle}
      rotated={rotated} vpLandscape={vpLandscape} clean={clean} currentQuality={playUrl ? (preferHevc && hevcUrl && playUrl === hevcUrl ? "HD" : "SD") : null}
      qualityPlan={quality.plan} onSelectQuality={quality.plan.canSwitch ? quality.onSelectQuality : undefined}
      qualityMenuOpen={quickMenu === "quality"} onOpenQualityMenu={() => setQuickMenu((m) => (m === "quality" ? null : "quality"))}
      muted={muted} onToggleMuted={() => setMuted(value => !value)}
      onLock={kind === "video" || post?.video_url ? lockControls : undefined}
      onOpenMore={() => setPanel("more")}
      playbackDisabled={kind === "video" && !canPlayMedia}
      searchLabel={kind === "post" ? tr("feed.searchPosts") : tr("feed.searchVideos")}
      onSearch={mode === "context" && capabilities.search ? () => { closePanels(); setSearching(true); } : undefined}
    />
  ) : null;
  return (
    <div
      ref={playerRootRef}
      className={`hg-player-ui ${rotated ? "fs-landscape" : (!isDesktop && fs ? "fs-immersive" : "absolute inset-0")} overflow-hidden bg-black player-root ${controlsLocked ? "is-locked" : ""} ${isDesktop ? "player-surface" : ""} ${theater ? "is-theater" : ""} ${isDesktop && chromeIdle && !controlsLocked ? "is-idle" : ""}`}
      data-clean={clean}
      data-scrubbing={desktopScrubbing ? "true" : undefined}
      data-duo-docked={duoDocked || undefined}
      data-duo-seated={duoSeated || undefined}
      data-orient-transition={orientTransition !== "idle" ? orientTransition : undefined}
      inert={mode === "home" ? undefined : (!active || undefined)}
      aria-hidden={!active || undefined}
      {...stageProps}>
      <div className="absolute inset-0" inert={controlsLocked}>
        {/* 移动端全系 WebView（Android / HarmonyOS / iOS）均不叠加全屏 blur-3xl 封面背景，
            避免在视频解码与快速上下切滑期间额外占用 GPU 合成与离屏模糊管线。 */}

        <div ref={boxRef} onScroll={onScroll} {...chromeSwipeProps}
          className={`feed-left-stage absolute inset-y-0 left-0 no-bar ${!isDesktop || fs || fullscreen ? "overflow-hidden" : orientTransition !== "idle" ? "overflow-y-scroll overscroll-y-contain" : "overflow-y-scroll snap-y snap-mandatory overscroll-y-contain"}`}
          style={{ right: isDesktop && panel ? "var(--desktop-dock-w, 372px)" : duoDocked ? (duo.hingeGap > 0 ? `calc(${duo.dockWidth} + ${duo.hingeGap}px)` : duo.dockWidth) : 0, bottom: duoSeated ? `calc(100% - ${duo.topStageHeight})` : 0, touchAction: isDesktop ? undefined : "pan-x", transition: orientTransition !== "idle" ? "none" : "right var(--duo-dock-motion, .3s cubic-bezier(.2,0,0,1)), bottom .28s cubic-bezier(.22,1,.36,1)" }}>
          {feedWindow.virtualized && feedWindow.start > 0 && (
            <div aria-hidden="true" style={{ height: `${feedWindow.start * 100}%` }} />
          )}
          {effectiveVideoIds.slice(feedWindow.start, feedWindow.end + 1).map((vid, offset) => {
            const i = feedWindow.start + offset;
            const isActive = i === index;
            const sectionClass = `${(fs || fullscreen) && !isActive ? "hidden" : "relative w-full h-full"} ${isDesktop ? "snap-start snap-always " : ""}overflow-hidden`;
            // Preserve snap geometry while keeping only the active item and its
            // neighbours mounted; distant cards otherwise create many idle controls.
            if (Math.abs(i - index) > 1 && Math.abs(i - renderIndex) > 1) {
              return <section key={vid} data-feed-index={i} className={sectionClass} aria-hidden="true" />;
            }
            const itemTagKey = `${accountScope}:${lineEpoch}:${kind}:${vid}`;
            if (filtering && !isActive && ((!checked[itemTagKey] && !(itemTagKey in tagsByKey)) || tagErrors[itemTagKey] || blockReason(itemTagKey in tagsByKey ? tagsByKey[itemTagKey] : (kind === "post" ? posts[vid]?.tags : details[vid]?.tags)))) {
              return <section key={vid} data-feed-index={i} className={sectionClass} aria-hidden="true" />;
            }
            return (
              <section key={vid} data-feed-index={i} className={sectionClass} inert={!isActive || undefined} aria-hidden={!isActive || undefined}>
                {isActive ? (
                  <div data-playback-surface="" data-mobile-hold-target={!isDesktop || undefined}
                    className="absolute inset-0" style={{ touchAction: !isDesktop || fs || swipeEp ? "none" : "pan-y" }}
                    {...landscapeGestures.surfaceProps}>
                    {keepVideoSurface && (
                      /* 老 WebView 不认识 inset 简写；四边写法保证缩放舞台铺满（#138）。 */
                      <div ref={zoomStageRef} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, transform: isDesktop || (activeZoom.s === 1 && activeZoom.x === 0 && activeZoom.y === 0) ? undefined : `translate3d(${activeZoom.x}px, ${activeZoom.y}px, 0) scale(${activeZoom.s})`, transformOrigin: "center center", transition: isDesktop || pinchRef.current || zoom.g ? "none" : "transform .18s ease-out" }}>
                        <VideoSurface ref={videoRef} src={playUrl} preferDirect={preferDirect} preferFlv={preferFlv} poster={posterUrl} autoPlay active={mediaActive} reportPortraitDock={isDesktop} backgroundPlay={prefs.backgroundPlay} muted={muted} balanceVolume={prefs.balanceVolume}
                          hlsLevel={quality.plan.hlsLevel} onHlsLevelsChange={quality.setHlsLevels}
                          pictureEnhancement={pictureEnhancement} srTestOptions={srTestOptions} danmaku={danmaku.canvasProps} onToast={toast}
                          skipTiming={kind === "video" ? (nextEpisodeNum !== undefined ? "both" : "intro") : undefined}
                          skipIntroSecs={prefs.skipIntroSecs} skipOutroSecs={prefs.skipOutroSecs}
                          initialStartTime={initialStart?.time} initialStartKey={initialStart?.key} initialStartDuration={initialStart?.duration}
                          diagnosticContext={{ active: mediaActive, view: mode, kind, video_id: curId, episode: curEp }}
                          volume={effectiveVolume} rate={effRate}
                          ambientGlow={ambientGlow}
                          measurementKey={measurementKey}
                          enhancementKey={permissionKey}
                          streamKey={playKey}
                          fit={videoFit}
                          onClick={() => { if (isDesktop) videoRef.current?.toggle(); }}
                          onTime={onTimeTick}
                          onDuration={onDurationTick}
                          onSize={(w, h, key) => {
                            if (key !== measurementKey || !isCurrentPlayback()) return false;
                            setVsize((prev) => (prev.key === key && prev.scope === permissionKey && prev.w === w && prev.h === h ? prev : { key, scope: permissionKey, w, h }));
                            return true;
                          }}
                          onPlay={() => { if (isCurrentPlayback()) { setEndedKey(""); setPaused(false); } }}
                          onPlaying={() => { if (isCurrentPlayback()) { setPaused(false); setWaiting(false); setErr(""); setPlayingKey(playKey); markStreamHealthy(); } }}
                          onPause={() => { if (isCurrentPlayback()) setPaused(true); }}
                          onWaiting={() => { if (isCurrentPlayback()) setWaiting(true); }}
                          onSeekWaitResolved={() => { if (playingKey === playKey && isCurrentPlayback()) setWaiting(false); }}
                          onEnded={() => { if (!isCurrentPlayback()) return; if (nextEpisodeNum !== undefined) pickEp(nextEpisodeNum); else if (currentEpisode) setEndedKey(playKey); }}
                          onClearError={() => { if (isCurrentPlayback()) setErr(""); }}
                          onError={(m, nativeErrorCode) => {
                            if (!isCurrentPlayback()) return;
                            if (mediaActive && handleStreamError(nativeErrorCode)) return;
                            if (quality.tryFallback()) return;
                            setErr(m); setWaiting(false);
                          }} />
                      </div>
                    )}
                    <LandscapeBrightnessOverlay brightness={landscapeGestures.brightness} />
                    {!playUrl && (
                      <div className="absolute inset-0 pointer-events-none">
                        {(!filtering || checked[itemTagKey] || itemTagKey in tagsByKey) &&
                          <Img src={details[vid]?.cover || posts[vid]?.cover || ""} fallbacks={details[vid]?.cover_fallbacks || posts[vid]?.cover_fallbacks} eager />}
                        <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="absolute inset-0">
                    {(!filtering || checked[itemTagKey] || itemTagKey in tagsByKey) &&
                      <Img src={details[vid]?.cover || posts[vid]?.cover || ""} fallbacks={details[vid]?.cover_fallbacks || posts[vid]?.cover_fallbacks} eager={Math.abs(i - index) <= 1} shimmer={false} />}
                    <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                  </div>
                )}

                {isActive && <FeedItemChrome
                  isActive={isActive} pageActive={active} isDesktop={isDesktop} fs={fs} clean={clean} controlsLocked={controlsLocked} idle={chromeIdle} rotated={rotated} mode={mode} kind={kind}
                  title={title} index={index} effectiveLength={effectiveVideoIds.length} bottomInset={bottomInset}
                  curEp={curEp} duration={duration} meta={meta} post={post} desktopScrubbing={desktopScrubbing}
                  landscapeVideo={landscapeVideo} capsuleOn={capsuleOn} zoom={zoom} setZoom={setZoom}
                  liked={liked} collected={collected} likePending={likePending} collectPending={collectPending}
                  heartBurst={heartBurst} likeCount={likeCount} collectCount={collectCount}
                  paused={paused} onTogglePlay={togglePlayback} waiting={waiting} err={err} scrubbing={scrubbing} scrubPreview={scrubPreview} barRef={barRef}
                  playbackClock={playbackClock} onBack={onBack} enterFs={enterFs} stepDir={stepDir} canStep={canStep}
                  onLike={onLike} onFav={onFav} setPanel={setPanel} openTag={openTag} openTagMenu={openTagMenu}
                  onOpenAuthor={() => { if (capabilities.catalog.authors && meta.authorId > 0) { closePanels(); push({ kind: "user", id: meta.authorId, name: meta.author }); } }}
                  muted={muted} onToggleMuted={() => setMuted(value => !value)}
                  swipeEnabled={kind === "video"} swipeEp={swipeEp} onToggleSwipe={toggleSwipeEp}
                  onLock={lockControls}
                  onBarDown={onBarDown} onBarMove={onBarMove} onBarUp={onBarUp}
                  onRetryStream={retryStreamInteractive}
                  onSiteAccessResolved={retryStream}
                  recoveryKey={JSON.stringify([lineEpoch, permissionKey, playKey, proxyRetry])}
                  topTools={!fs && mode === "context" ? mobileTopTools : undefined}
                />}
              </section>
            );
          })}
          {feedWindow.virtualized && feedWindow.end < effectiveVideoIds.length - 1 && (
            <div aria-hidden="true" style={{ height: `${(effectiveVideoIds.length - 1 - feedWindow.end) * 100}%` }} />
          )}
        </div>

        <FeedPlayerShellChrome
          videoRef={videoRef} barRef={barRef} playbackClock={playbackClock} danmaku={danmaku}
          isDesktop={isDesktop} active={active && !searching} fs={fs} idle={chromeIdle} rotated={rotated} vpLandscape={vpLandscape}
          theater={theater} setTheater={setTheater} fullscreen={fullscreen} controlsLocked={controlsLocked}
          paused={paused} duration={duration} rate={rate} setRate={setRate} effRate={effRate} gestureCue={cue} lockedRate={lockedRate} onUnlockSpeed={unlockSpeed}
          muted={muted} setMuted={setMuted} volume={volume} setVolume={setVolume} swipeEp={swipeEp} setSwipeEp={setSwipeEp}
          preferHevc={preferHevc} setPreferHevc={quality.onPreferHevcChange} hasHevc={Boolean(hevcUrl)} hasQuality={Boolean(playUrl)}
          qualityPlan={quality.plan} onSelectQuality={quality.plan.canSwitch ? quality.onSelectQuality : undefined} onLineSwitched={retryStream} quickMenu={quickMenu} setQuickMenu={setQuickMenu}
          onScrubbingChange={setDesktopScrubbing} videoFit={videoFit} onVideoFit={value => { setZoom({ s: 1, x: 0, y: 0, g: false }); setVideoFit(value); }}
          playKey={playKey} curId={curId} curEp={curEp}
          kind={kind} meta={meta} liked={liked} collected={collected} likePending={likePending} collectPending={collectPending} onLike={onLike} onFav={onFav} likeCount={likeCount} collectCount={collectCount}
          seasonContext={allowed && kind === "video" && detail?.id === curId ? {
            detail, ended: endedKey === playKey, scope: JSON.stringify([activeSource?.id, user?.id]),
            sourceKey: JSON.stringify([activeSourceRev, accountScope, accountGeneration(), lineEpoch, originEpoch, revision]),
          } : undefined}
          episodes={episodes} related={related} follows={follows} followPending={followPending}
          post={post} articleHtml={articleHtml} panel={panel} setPanel={setPanel} onSeatedDetailChange={setSeatedDetail}
          scrubbing={scrubbing} scrubPreview={scrubPreview} onBarDown={onBarDown} onBarMove={onBarMove} onBarUp={onBarUp}
          pickEp={pickEpisodeFromControls} desktopNext={desktopNext} onNext={() => stepDir(1)} lockControls={lockControls} landscapeVideo={landscapeVideo} enterFs={enterFs} toggleFull={toggleFull} exitFs={exitFs}
          onFollow={onFollow} openTag={openTag} openTagMenu={openTagMenu} closePanels={closePanels} pushPage={push} toast={toast}
          topTools={fs ? mobileTopTools : undefined}
        />
      </div>

      {active && !controlsLocked && <LandscapeGestureHud hud={landscapeGestures.hud} />}
      {!inlineTopTools && mobileTopTools}
      {searching && mode === "context" && active && capabilities.search && (
        <Suspense fallback={null}>
          <InplaceSearch kind={kind} wide={isDesktop} onClose={() => setSearching(false)}
            onOpenVideo={(v, list, kw) => push({ kind: "feed", videoIds: list.map(x => x.id), index: list.findIndex(x => x.id === v.id), title: kw ? tr("common.searchWithValue", kw) : tr("common.search") })}
            onOpenPost={(p) => push({ kind: "post", id: p.id })} />
        </Suspense>
      )}
      {tagMenuMounted.current && (
        <Suspense fallback={null}>
          <TagBlockMenu open={active && tagMenu} tags={meta.tags} initialSelected={tagSelection} onClose={() => setTagMenu(false)} onSettings={openPreferences} />
        </Suspense>
      )}
      {shortcutsMounted.current && (
        <Suspense fallback={null}>
          <KeyboardShortcutsModal open={active && shortcutsOpen} onClose={() => setShortcutsOpen(false)}
            isDesktop={isDesktop} mode={mode} kind={kind} hasVideoUrl={Boolean(post?.video_url)}
            canPlay={canPlayMedia} canSearch={capabilities.search}
            canComments={capabilities.detail.comments} canEpisodes={capabilities.detail.episodes} />
        </Suspense>
      )}
      {!isDesktop && showHoldGuide && (
        <Suspense fallback={null}>
          <MobileHoldGuide open onClose={holdGuide.dismiss} bottomInset={bottomInset} />
        </Suspense>
      )}
      {controlsLocked && <PlaybackLock active={active} rotated={rotated} immersive={!isDesktop && fs && !rotated} hideUnlockUntilTapped={!isDesktop} onBlocked={notifyLocked}
        onUnlock={() => {
          setControlsLocked(false);
          setClean(false);
          wake();
          toast(tr("feed.unlocked"), "info", "playback-hint");
        }} />}
    </div>
  );
}
