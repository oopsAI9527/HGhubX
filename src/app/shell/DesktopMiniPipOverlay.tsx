import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { fmtTime } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import {
  exitDesktopMiniPip,
  toggleDesktopMiniPipPin,
  useDesktopMiniPip,
} from "../../shared/model/desktopMiniPip";
import { Button } from "../../shared/ui/ios/controls";
import { IExpand, INext, IPauseF, IPin, IPinF, IPlayF, IPrev, IVol, IVolMute } from "../../shared/ui/icons";
import {
  getActivePlaybackControlsSnapshot,
  subscribeActivePlaybackControls,
  triggerActivePlaybackNext,
  triggerActivePlaybackPrev,
  triggerActivePlaybackSeek,
  triggerActivePlaybackToggle,
  triggerActivePlaybackToggleMute,
} from "../../features/playback/mediaSession";

const DRAG_THRESHOLD_PX = 5;

export default function DesktopMiniPipOverlay() {
  const miniPip = useDesktopMiniPip();
  const controls = useSyncExternalStore(
    subscribeActivePlaybackControls,
    getActivePlaybackControlsSnapshot,
    getActivePlaybackControlsSnapshot,
  );
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [scrubPct, setScrubPct] = useState<number | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; dragged: boolean } | null>(null);
  const seekBarRef = useRef<HTMLDivElement>(null);
  const seekRectRef = useRef<{ left: number; width: number } | null>(null);

  useEffect(() => {
    if (!miniPip.active) return undefined;
    const video = controls.video;
    if (!video) {
      setTime(0);
      setDuration(controls.duration);
      setPlaying(controls.playing);
      setMuted(controls.muted);
      return undefined;
    }
    const sync = () => {
      const nextTime = Number.isFinite(video.currentTime) && video.currentTime >= 0 ? video.currentTime : 0;
      const rawDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : controls.duration;
      setTime(nextTime);
      setDuration(rawDur > 0 ? rawDur : 0);
      setPlaying(!video.paused && !video.ended);
      setMuted(Boolean(video.muted || video.volume <= 0.001));
    };
    sync();
    video.addEventListener("timeupdate", sync);
    video.addEventListener("durationchange", sync);
    video.addEventListener("loadedmetadata", sync);
    video.addEventListener("play", sync);
    video.addEventListener("playing", sync);
    video.addEventListener("pause", sync);
    video.addEventListener("ended", sync);
    video.addEventListener("volumechange", sync);
    return () => {
      video.removeEventListener("timeupdate", sync);
      video.removeEventListener("durationchange", sync);
      video.removeEventListener("loadedmetadata", sync);
      video.removeEventListener("play", sync);
      video.removeEventListener("playing", sync);
      video.removeEventListener("pause", sync);
      video.removeEventListener("ended", sync);
      video.removeEventListener("volumechange", sync);
    };
  }, [miniPip.active, controls.video, controls.duration, controls.playing, controls.muted]);

  if (!miniPip.active) return null;

  const pct = scrubPct !== null ? scrubPct : (duration > 0 ? Math.max(0, Math.min(1, time / duration)) : 0);
  const displayTime = scrubPct !== null && duration > 0 ? scrubPct * duration : time;

  const computePct = (clientX: number): number => {
    const rect = seekRectRef.current ?? seekBarRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  const onSeekDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || duration <= 0) return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    seekRectRef.current = { left: rect.left, width: rect.width };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    setScrubPct(computePct(e.clientX));
  };

  const onSeekMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubPct === null) return;
    e.stopPropagation();
    setScrubPct(computePct(e.clientX));
  };

  const onSeekUp = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    if (scrubPct === null) return;
    e.stopPropagation();
    const nextPct = computePct(e.clientX);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch { /* ignore */ }
    seekRectRef.current = null;
    setScrubPct(null);
    if (!cancelled && duration > 0) {
      const target = Math.max(0, Math.min(Math.max(0, duration - 0.15), nextPct * duration));
      triggerActivePlaybackSeek(target);
      setTime(target);
    }
  };

  const onDragAreaDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, dragged: false };
  };

  const onDragAreaMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || drag.dragged) return;
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) >= DRAG_THRESHOLD_PX) {
      drag.dragged = true;
      void getCurrentWindow().startDragging().catch(() => {});
    }
  };

  const onDragAreaUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (!drag.dragged) {
      triggerActivePlaybackToggle();
    }
  };

  return (
    <div
      className="desktop-mini-pip-overlay"
      data-paused={!playing || undefined}
      data-scrubbing={scrubPct !== null || undefined}
    >
      <div className="desktop-mini-pip-top" data-tauri-drag-region>
        <span className="desktop-mini-pip-title">{controls.title || "HGhubX"}</span>
        <Button
          type="button"
          className={`desktop-mini-pip-btn${miniPip.pinned ? " is-on" : ""}`}
          aria-label={miniPip.pinned ? tr("app.unpinWindow") : tr("app.alwaysOnTop")}
          aria-pressed={miniPip.pinned}
          title={miniPip.pinned ? tr("app.unpinWindow") : tr("app.alwaysOnTop")}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => { void toggleDesktopMiniPipPin(); }}
        >
          {miniPip.pinned ? <IPinF size={13} /> : <IPin size={13} strokeWidth={1.7} />}
        </Button>
        <Button
          type="button"
          className="desktop-mini-pip-btn"
          aria-label={tr("player.restoreFullWindow")}
          title={tr("player.restoreFullWindow")}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => { void exitDesktopMiniPip(); }}
        >
          <IExpand size={13} strokeWidth={1.8} />
        </Button>
      </div>

      <div
        className="desktop-mini-pip-drag"
        onPointerDown={onDragAreaDown}
        onPointerMove={onDragAreaMove}
        onPointerUp={onDragAreaUp}
        onPointerCancel={() => { dragRef.current = null; }}
        onDoubleClick={() => { void exitDesktopMiniPip(); }}
      />

      <div className="desktop-mini-pip-bottom">
        {duration > 0 && (
          <div
            ref={seekBarRef}
            className="desktop-mini-pip-progress"
            role="slider"
            aria-label={tr("player.playbackProgress")}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(displayTime)}
            tabIndex={0}
            onPointerDown={onSeekDown}
            onPointerMove={onSeekMove}
            onPointerUp={(e) => onSeekUp(e, false)}
            onPointerCancel={(e) => onSeekUp(e, true)}
            onLostPointerCapture={(e) => onSeekUp(e, true)}
          >
            <div className="desktop-mini-pip-track">
              <div className="desktop-mini-pip-fill" style={{ transform: `scaleX(${pct})` }} />
            </div>
          </div>
        )}
        <div className="desktop-mini-pip-row">
          {controls.canPrev && (
            <Button
              type="button"
              className="desktop-mini-pip-btn"
              aria-label={tr("feed.previous")}
              title={tr("feed.previous")}
              onClick={triggerActivePlaybackPrev}
            >
              <IPrev size={13} />
            </Button>
          )}
          <Button
            type="button"
            className="desktop-mini-pip-btn"
            aria-label={playing ? tr("common.pause") : tr("common.play")}
            title={playing ? tr("common.pause") : tr("common.play")}
            onClick={triggerActivePlaybackToggle}
          >
            {playing ? <IPauseF size={13} /> : <IPlayF size={13} />}
          </Button>
          {controls.canNext && (
            <Button
              type="button"
              className="desktop-mini-pip-btn"
              aria-label={tr("feed.next")}
              title={tr("feed.next")}
              onClick={triggerActivePlaybackNext}
            >
              <INext size={13} />
            </Button>
          )}
          <Button
            type="button"
            className="desktop-mini-pip-btn"
            aria-label={muted ? tr("feed.unmute") : tr("common.mute")}
            aria-pressed={muted}
            title={muted ? tr("feed.unmute") : tr("common.mute")}
            onClick={triggerActivePlaybackToggleMute}
          >
            {muted ? <IVolMute size={13} /> : <IVol size={13} />}
          </Button>
          <span className="desktop-mini-pip-time">
            {fmtTime(displayTime)}{duration > 0 ? ` / ${fmtTime(duration)}` : ""}
          </span>
        </div>
      </div>
    </div>
  );
}
