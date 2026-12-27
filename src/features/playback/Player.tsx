import { LibraryChrome } from "./LibraryChrome";
import PlayerControls from "./PlayerControls";
import { useLibraryRetry } from "./useLibraryRetry";
import { TrackMenu } from "./TrackMenu";
import { Button, Input } from "../../shared/ui/ios/controls";
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { fmtTime, isMobile } from "../../shared/api/api";
import type { EnhanceStrength } from "../../shared/model/store";
import { BufferingIndicator } from "./BufferingIndicator";
import { createPlaybackClock, type PlaybackClock } from "./playbackClock";
import { useSeekInput } from "./useSeekInput";
import PlaybackLock from "./PlaybackLock";
import VideoSurface, { type VideoHandle } from "./VideoSurface";
import { useMediaSession, getActivePlaybackControlsSnapshot } from "./mediaSession";
import { useInlinePlayerFullscreen } from "./useInlinePlayerFullscreen";
import { useVideoFit } from "./videoFit";
import { VideoFitButton } from "./VideoFitButton";
import { nextQuickRate, stepPlaybackRate } from "./playbackRates";
import { isManualPipSupported, toggleUniversalPip } from "./pip";
import { exitDesktopMiniPip, isDesktopMiniPipActive } from "../../shared/model/desktopMiniPip";
import "../../styles/post-player.css";
import { ICompress, IExpand, ILockF, IPauseF, IPip, IPlayF, IVol, IVolMute } from "../../shared/ui/icons";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { tr } from "../../shared/i18n";

type Props = {
  src: string;              // 原始 m3u8 地址
  preferDirect?: boolean;
  preferFlv?: boolean;
  scopeKey?: string | number;
  poster?: string;          // 已处理好的封面地址（本地协议）
  autoPlay?: boolean;
  chapters?: import("./native/tracks").Chapter[];
  libraryControls?: { setVolume: (value: number) => void; idleSecs: number };
  onBackToLibrary?: () => void;
  onMediaDuration?: (time: number) => void;
  initialStartTime?: number;
  onProgress?: (time: number) => void;
  active?: boolean;
  backgroundPlay?: boolean;
  autoPip?: boolean;
  muted?: boolean;
  volume?: number;
  rate?: number;
  onRateChange?: (rate: number) => void;
  loop?: boolean;
  ambientGlow?: boolean;
  pictureEnhancement?: { enabled: boolean; strength?: EnhanceStrength };
  mediaMeta?: {
    title?: string;
    artist?: string;
    album?: string;
    posterUrl?: string;
    canPrev?: boolean;
    canNext?: boolean;
    onPrev?: () => void;
    onNext?: () => void;
  };
  onEnded?: () => void;
  onPlaying?: () => void;
  onTogglePlay?: (playing: boolean) => void;
  onToggleMute?: () => void;
  balanceVolume?: boolean;
  controls?: boolean;
  className?: string;
  diagnosticContext?: Record<string, unknown>;
};

const noopSubscribe = () => () => {};
const subscribeDocVisible = (listener: () => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const getDocVisible = () => (typeof document === "undefined" ? true : !document.hidden);

/** Isolated 4 Hz playback clock & seekbar subscriber so Player/VideoSurface never re-render on timeupdate. */
function InlineSeekRow({
  clock, duration, visible, enabled, resetKey, onInteraction, onSeek, onScrubbingChange,
}: {
  clock: PlaybackClock;
  duration: number;
  visible: boolean;
  enabled: boolean;
  resetKey: string;
  onInteraction: (phase: string, input: string, target: number, pointerTarget?: number) => void;
  onSeek: (target: number, input: string) => void;
  onScrubbingChange: (scrubbing: boolean) => void;
}) {
  const docVisible = useSyncExternalStore(subscribeDocVisible, getDocVisible, getDocVisible);
  const live = visible && docVisible;
  const clockTime = useSyncExternalStore(live ? clock.subscribe : noopSubscribe, clock.getSnapshot, clock.getSnapshot);
  const seek = useSeekInput({ time: clockTime, duration, enabled, resetKey, onInteraction, onSeek });
  const pct = duration > 0 ? (seek.time / duration) * 100 : 0;

  useEffect(() => {
    onScrubbingChange(seek.scrubbing);
    return () => onScrubbingChange(false);
  }, [seek.scrubbing, onScrubbingChange]);

  return (
    <div className="post-player-seek-row">
      <div className="post-player-seek-wrap">
        {seek.scrubbing && (
          <span className="post-player-seek-pill" style={{ left: `${Math.max(10, Math.min(90, pct))}%` }}>
            <strong>{fmtTime(seek.time)}</strong><span> / {fmtTime(duration)}</span>
          </span>
        )}
        <Input aria-label={tr("player.playbackProgress")} type="range" {...seek.inputProps}
          className="hg-range" style={{ ...seek.inputProps.style, "--fill": `${pct}%` } as React.CSSProperties} />
      </div>
      <span className="post-player-time">{fmtTime(seek.time)} / {fmtTime(duration)}</span>
    </div>
  );
}

export default function Player({
  src, preferDirect = false, preferFlv = false, scopeKey, poster, autoPlay, active = true, backgroundPlay = false, autoPip = false, muted = false, volume = 1, rate: rateProp, onRateChange, loop = false,
  chapters, libraryControls, onBackToLibrary, onMediaDuration, initialStartTime, onProgress, ambientGlow = false, pictureEnhancement, mediaMeta, balanceVolume = false, onEnded, onPlaying,
  onTogglePlay, onToggleMute, controls = true, className = "", diagnosticContext = {},
}: Props) {
  const surfaceRef = useRef<VideoHandle>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activity = useMemo(() => ({
    play: (source: string, automatic?: boolean) => surfaceRef.current?.play(source, automatic),
    isActive: () => surfaceRef.current?.isActive() ?? active,
    isPlayWanted: () => surfaceRef.current?.isPlayWanted() ?? !!autoPlay,
  }), [active, autoPlay]);
  const { slotRef, wrapRef, host, full, fallback, toggleFull } = useInlinePlayerFullscreen({
    active, src, scopeKey, videoRef, activity,
  });
  const handleToggleFull = useCallback(() => {
    if (isDesktopMiniPipActive()) {
      void exitDesktopMiniPip({ restoreMaximized: false, restoreBounds: false });
    }
    toggleFull();
  }, [toggleFull]);
  const pipSupported = isManualPipSupported();
  const handleTogglePip = useCallback(() => {
    toggleUniversalPip(videoRef.current);
  }, []);
  const [videoFit, setVideoFit] = useVideoFit(scopeKey ?? src);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  /* 短暂 HLS 缓冲（waiting→playing 几百毫秒内结束）不闪整屏转圈（issue #165）：
     媒体事件进入 waiting 延迟 300ms 再显示；seek/重试是用户动作，立即显示；
     退出 waiting 立即取消。 */
  const [showWaiting, setShowWaiting] = useState(false);
  const waitingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearWaitingTimer = () => { if (waitingTimer.current) { clearTimeout(waitingTimer.current); waitingTimer.current = null; } };
  const enterWaiting = useCallback((delayed: boolean) => {
    clearWaitingTimer();
    if (delayed) {
      waitingTimer.current = setTimeout(() => { waitingTimer.current = null; setShowWaiting(true); }, 300);
    } else {
      setShowWaiting(true);
    }
    setWaiting(true);
  }, []);
  const leaveWaiting = useCallback(() => { clearWaitingTimer(); setShowWaiting(false); setWaiting(false); }, []);
  useEffect(() => clearWaitingTimer, []);
  const playbackClock = useMemo(() => createPlaybackClock(), []);
  const libraryAttempt = useLibraryRetry(playbackClock, initialStartTime);
  const [duration, setDuration] = useState(0);
  const [scrubbing, setScrubbing] = useState(false);
  const [controlsHidden, setControlsHidden] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  useEffect(() => { playbackClock.publish(0); setDuration(0); setControlsHidden(false); }, [src, playbackClock]);
  const [localRate, setLocalRate] = useState(1);
  const rate = rateProp ?? localRate;
  const applyRate = useCallback((next: number) => {
    surfaceRef.current?.rate(next);
    if (onRateChange) onRateChange(next);
    else setLocalRate(next);
  }, [onRateChange]);
  const [errMsg, setErrMsg] = useState<string>("");
  const libraryFailed = !!onBackToLibrary && !!errMsg;
  const [controlsLocked, setControlsLocked] = useState(false);
  useEffect(() => {
    if (!playing || waiting || errMsg || !active || controlsLocked) setControlsHidden(false);
  }, [playing, waiting, errMsg, active, controlsLocked]);

  const handleSeekInteraction = useCallback((phase: string, input: string, target: number, pointerTarget?: number) => {
    surfaceRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget });
  }, []);

  const handleSeekCommit = useCallback((rawTarget: number, input: string) => {
    const handle = surfaceRef.current;
    const video = videoRef.current;
    if (!handle || !video || !handle.isActive()) return;
    const rawDur = video.duration && Number.isFinite(video.duration) ? video.duration : 0;
    const dur = rawDur > 0 && rawDur >= video.currentTime - 0.5 ? rawDur : 0;
    const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, rawTarget)) : Math.max(0, rawTarget);
    if (Math.abs(video.currentTime - target) > 0.01) enterWaiting(false);
    handle.seek(target, `legacy_${input}`);
    playbackClock.publish(video.currentTime);
  }, [enterWaiting, playbackClock]);

  const toggle = () => surfaceRef.current?.toggle();

  useMediaSession({
    active: active && Boolean(src) && !errMsg,
    getVideo: () => videoRef.current,
    backgroundPlay,
    autoPip,
    title: mediaMeta?.title || "",
    artist: mediaMeta?.artist || "",
    album: mediaMeta?.album || "",
    posterUrl: mediaMeta?.posterUrl ?? poster,
    mediaKey: `${scopeKey ?? ""}:${src}`,
    playing,
    muted,
    duration,
    playbackRate: rate,
    canPrev: mediaMeta?.canPrev,
    canNext: mediaMeta?.canNext,
    onPlay: () => surfaceRef.current?.play("media_session"),
    onPause: () => surfaceRef.current?.pause("media_session"),
    onToggle: toggle,
    onPrev: mediaMeta?.onPrev,
    onNext: mediaMeta?.onNext,
    onSeekTo: (t) => { surfaceRef.current?.seek(t, "media_session"); playbackClock.publish(t); },
  });

  const retry = () => {
    if (!surfaceRef.current?.isActive()) return;
    setErrMsg("");
    enterWaiting(false);
    setPlaying(false);
    if (onBackToLibrary) libraryAttempt.retry(surfaceRef.current);
    else surfaceRef.current.retry();
  };

  const cycleRate = () => {
    applyRate(nextQuickRate(rate));
  };

  useEffect(() => {
    if (!active || !onToggleMute) return undefined;
    const onMiniMute = (e: Event) => {
      const video = videoRef.current;
      if (!video || getActivePlaybackControlsSnapshot().video !== video) return;
      e.preventDefault();
      onToggleMute();
    };
    window.addEventListener("hg:mini-pip-toggle-mute", onMiniMute);
    return () => window.removeEventListener("hg:mini-pip-toggle-mute", onMiniMute);
  }, [active, onToggleMute]);

  const shortcutState = useRef({ rate, applyRate, duration, onToggleMute, toggleFull: handleToggleFull, togglePip: handleTogglePip, pipSupported });
  shortcutState.current = { rate, applyRate, duration, onToggleMute, toggleFull: handleToggleFull, togglePip: handleTogglePip, pipSupported };
  useEffect(() => {
    if (!active || controlsLocked || libraryFailed) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.isComposing) return;
      const root = wrapRef.current;
      if (!root || root.closest("[inert]")) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT"
        || target.isContentEditable || target.closest('[contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"]'))) {
        return;
      }
      const { rate: curRate, applyRate: updateRate, duration: curDur, onToggleMute: muteCb, toggleFull: fullCb, togglePip: pipCb, pipSupported: canPip } = shortcutState.current;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (target?.closest?.('[role="slider"]')) return;
        e.preventDefault();
        const delta = e.key === "ArrowLeft" ? -5 : 5;
        const video = videoRef.current;
        const curTime = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
        const dur = curDur > 0 ? curDur : (video?.duration && Number.isFinite(video.duration) ? video.duration : 0);
        const next = Math.max(0, dur > 0 ? Math.min(dur - 0.15, curTime + delta) : curTime + delta);
        surfaceRef.current?.seek(next, "keyboard_shortcut");
        playbackClock.publish(next);
        return;
      }
      if (e.repeat) return;
      if (e.key === " ") {
        if (target?.closest?.('button, summary, [role="button"], a[href], select, [role="switch"], [role="menuitemradio"]')) return;
        e.preventDefault();
        surfaceRef.current?.toggle();
        return;
      }
      if (e.key === "[" || e.key === "]") {
        e.preventDefault();
        updateRate(stepPlaybackRate(curRate, e.key === "]" ? 1 : -1));
        return;
      }
      switch (e.key.toLowerCase()) {
        case "k":
          e.preventDefault();
          surfaceRef.current?.toggle();
          break;
        case "m":
          if (muteCb) {
            e.preventDefault();
            muteCb();
          }
          break;
        case "f":
          e.preventDefault();
          fullCb();
          break;
        case "p":
          if (!isMobile && canPip) {
            e.preventDefault();
            pipCb();
          }
          break;
        case "r":
          e.preventDefault();
          surfaceRef.current?.seek(0, "keyboard_replay");
          playbackClock.publish(0);
          surfaceRef.current?.play("keyboard_replay");
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, controlsLocked, libraryFailed, wrapRef, playbackClock]);

  const hideInlineControls = isMobile && controls && controlsHidden && playing && !waiting && !errMsg && !scrubbing && !controlsLocked;
  const fineHover = !isMobile && typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  const inlineSeekVisible = active && !controlsLocked && (isMobile
    ? !hideInlineControls
    : (!fineHover || !playing || scrubbing || hovered || focusWithin));
  const onSurfaceClick = () => {
    if (isMobile && controls && playing) {
      setControlsHidden((hidden) => !hidden);
      return;
    }
    toggle();
  };
  const surfaceDiagnosticContext = useMemo(
    () => ({ view: "post_detail", ...diagnosticContext }),
    [diagnosticContext],
  );

  return (
    <div ref={slotRef} className={`post-player-slot ${className}`}>
      {createPortal(<div ref={wrapRef} className="post-player relative bg-black overflow-hidden"
        data-playing={playing} data-fullscreen={full} data-fullscreen-fallback={fallback} data-scrubbing={scrubbing || undefined} data-controls-hidden={hideInlineControls || undefined}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocusWithin(true)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false); }}>
        <div className="absolute inset-0" inert={controlsLocked}>
          <VideoSurface
            key={onBackToLibrary ? libraryAttempt.key : undefined}
            ref={surfaceRef}
            videoElementRef={videoRef}
            src={src}
            fit={videoFit}
            preferDirect={preferDirect}
            preferFlv={preferFlv}
            poster={poster}
            autoPlay={!!autoPlay}
            initialStartTime={onBackToLibrary ? libraryAttempt.start : initialStartTime}
            active={active}
            backgroundPlay={backgroundPlay}
            fadeIn={false}
            muted={muted}
            volume={volume}
            rate={rate}
            loop={loop}
            ambientGlow={ambientGlow}
            pictureEnhancement={pictureEnhancement}
            balanceVolume={balanceVolume}
            diagnosticContext={surfaceDiagnosticContext}
            onClick={libraryFailed ? undefined : onSurfaceClick}
            onTime={time => { playbackClock.publish(time); onProgress?.(time); }}
            onDuration={value => { setDuration(value); onMediaDuration?.(value); }}
            onPlay={() => { setPlaying(true); onTogglePlay?.(true); }}
            onPlaying={() => { setPlaying(true); leaveWaiting(); setErrMsg(""); onPlaying?.(); }}
            onPause={() => { setPlaying(false); onTogglePlay?.(false); }}
            onWaiting={() => enterWaiting(true)}
            onSeeked={() => leaveWaiting()}
            onEnded={onEnded}
            onClearError={() => { setErrMsg(""); leaveWaiting(); }}
            onError={(m) => {
              if (onBackToLibrary) setControlsLocked(false);
              setErrMsg(m);
              leaveWaiting();
              setPlaying(false);
            }}
          />

          {errMsg && (
            <div role="alert" style={libraryFailed ? { top: "50%", marginInline: "auto", transform: "translateY(-50%)" } : undefined} className="absolute left-2 top-2 right-2 z-30 max-w-[min(360px,calc(100%-16px))] rounded-xl bg-black/88 px-3 py-2 text-[12px] leading-snug text-red-300 border border-white/15">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all flex-1 min-w-0">{onBackToLibrary ? tr("library.playFailed") : errMsg}</span>
                <Button onClick={retry} disabled={!active} className="shrink-0 min-h-8 px-3 rounded-full bg-white text-[#191919] text-[12px] font-semibold pressable">{tr("common.retry")}</Button>
                {onBackToLibrary && (
                  <Button onClick={onBackToLibrary} disabled={!active} className="shrink-0 min-h-8 px-3 rounded-full bg-white/15 text-white font-semibold pressable">{tr("common.back")}</Button>
                )}
              </div>
              {!onBackToLibrary && <ErrorRecoveryActions variant="overlay" compact disabled={!active} error={errMsg} onRetry={retry} className="mt-2 justify-start" />}
            </div>
          )}

          {active && showWaiting && !errMsg && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <BufferingIndicator active={active} />
            </div>
          )}

          {!playing && !waiting && !errMsg && !controlsLocked && (
            <Button onClick={toggle} aria-label={tr("settings.group.playback")}
              className="absolute inset-0 flex items-center justify-center">
              <span className="w-16 h-16 rounded-full bg-black/60 flex items-center justify-center elev-2 pressable">
                <IPlayF size={26} className="text-white ml-0.5" />
              </span>
            </Button>
          )}

          {controls && !controlsLocked && !libraryFailed && onBackToLibrary && libraryControls && (
            <LibraryChrome root={wrapRef} title={mediaMeta?.title} onBack={full ? handleToggleFull : onBackToLibrary}
              hidden={hideInlineControls} idleSecs={playing && !waiting && !scrubbing ? libraryControls.idleSecs : 0}>
              {(visible, setMenuOpen) => !isMobile && (
                <PlayerControls videoFit={videoFit} onVideoFit={setVideoFit} paused={!playing}
                  clock={playbackClock} duration={duration} rate={rate} muted={muted} volume={volume}
                  fullscreen={full} visible={visible} seekEnabled={active} seekKey={src}
                  onToggle={toggle} onSeek={(time, input) => handleSeekCommit(time, input ?? "desktop")}
                  onSeekInteraction={handleSeekInteraction} onScrubbingChange={setScrubbing}
                  onRate={applyRate} onMute={() => onToggleMute?.()} onVolume={libraryControls.setVolume}
                  onLock={() => setControlsLocked(true)} onMenuOpenChange={setMenuOpen}
                  pipVisible={pipSupported} onTogglePip={handleTogglePip} onFullscreen={handleToggleFull}
                  tracks={<TrackMenu key={src} video={surfaceRef} chapters={chapters} />} />
              )}
            </LibraryChrome>
          )}
          {controls && !controlsLocked && !libraryFailed && (isMobile || !onBackToLibrary || !libraryControls) && (
            <div className="player-inline-controls" role="group" aria-label={tr("feed.playbackControls")}
              style={onBackToLibrary ? {
                paddingLeft: "max(12px,var(--sal,0px),env(safe-area-inset-left,0px))",
                paddingRight: "max(12px,var(--sar,0px),env(safe-area-inset-right,0px))",
                paddingBottom: "max(10px,var(--sab,0px),var(--native-sab,0px),env(safe-area-inset-bottom,0px))",
              } : undefined}
              inert={hideInlineControls || undefined} aria-hidden={hideInlineControls || undefined}>
              <InlineSeekRow
                clock={playbackClock}
                duration={duration}
                visible={inlineSeekVisible}
                enabled={active && !controlsLocked}
                resetKey={src}
                onInteraction={handleSeekInteraction}
                onSeek={handleSeekCommit}
                onScrubbingChange={setScrubbing}
              />
              <div className="post-player-actions">
                <Button onClick={toggle} aria-label={playing ? tr("common.pause") : tr("settings.group.playback")} className="pressable">
                  {playing ? <IPauseF size={16} /> : <IPlayF size={16} />}
                </Button>
                <Button onClick={() => onToggleMute?.()} aria-label={muted ? tr("feed.unmute") : tr("common.mute")} className="pressable">
                  {muted ? <IVolMute size={16} /> : <IVol size={16} />}
                </Button>
                <Button onClick={() => setControlsLocked(true)} aria-label={tr("player.lockPlaybackControls")} title={tr("player.lockPlaybackControls")} aria-pressed={false} className="pressable">
                  <ILockF size={16} />
                </Button>
                <TrackMenu key={src} video={surfaceRef} chapters={chapters} />
                <Button onClick={cycleRate} aria-label={tr("player.playbackSpeedX", rate)} className="text-[12px] font-bold text-white/85 pressable tabular-nums">{rate}x</Button>
                <VideoFitButton inline fit={videoFit} onChange={setVideoFit} />
                {pipSupported && (
                  <Button onClick={handleTogglePip} aria-label={tr("player.pip")} title={tr("player.pip")} className="pressable">
                    <IPip size={16} />
                  </Button>
                )}
                <Button onClick={handleToggleFull} aria-label={full ? tr("feed.exitFullscreen") : tr("common.fullscreen")} aria-pressed={full} className="pressable">
                  {full ? <ICompress size={16} /> : <IExpand size={16} />}
                </Button>
              </div>
            </div>
          )}
        </div>
        {controlsLocked && <PlaybackLock active={active} immersive={full} onUnlock={() => setControlsLocked(false)} />}
      </div>, host)}
    </div>
  );
}
