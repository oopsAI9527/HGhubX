import TrackModal from "../../tv/player/TrackModal";
import { useLibraryProgress, type PlaybackInfo } from "./progress";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { fmtTime } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { IBack, IPauseF, IPlayF } from "../../shared/ui/icons";
import { usePlaybackPreferences } from "../../tv/preferences";
import { focusElement, useRemoteScope } from "../../tv/remote";
import { TvModal } from "../../tv/ui";
import "../../tv/player/player.css";
import { createPlaybackClock, type PlaybackClock } from "../playback/playbackClock";
import { nextQuickRate } from "../playback/playbackRates";
import { useLibraryRetry } from "../playback/useLibraryRetry";
import VideoSurface, { type VideoHandle } from "../playback/VideoSurface";
import { librarySrc, type LibraryItem } from "./useLibrary";

const ID = "library-playback";

function Progress({ clock, duration, toggle }: { clock: PlaybackClock; duration: number; toggle: () => void }) {
  const time = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  const ratio = Math.max(0, Math.min(1, time / duration));
  return (
    <div className="tv-player-progress-row" data-tv-region="library-progress">
      <button className="tv-player-progress" data-tv-focus="library-progress" onClick={toggle}
        role="slider" aria-label={tr("library.seek")} aria-valuemin={0} aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(Math.min(duration, time))} aria-valuetext={fmtTime(time)}>
        <span className="tv-player-progress-track">
          <span className="tv-player-progress-fill" style={{ transform: `scaleX(${ratio})` }} />
          <span className="tv-player-progress-knob-track" style={{ transform: `translate3d(${ratio * 100}%,0,0)` }}>
            <span className="tv-player-progress-knob" />
          </span>
        </span>
        <span className="tv-player-progress-meta">
          <span className="tv-player-seek-hint">{tr("library.seek")}</span>
          <span className="tv-player-progress-time">{fmtTime(time)} / {fmtTime(duration)}</span>
        </span>
      </button>
    </div>
  );
}

type Props = { item: LibraryItem & { info: PlaybackInfo }; onBack: () => void };

export default function TvLibraryPlayer(props: Props) {
  return <PlaybackSession key={props.item.id} {...props} />;
}

function PlaybackSession({ item, onBack }: Props) {
  const report = useLibraryProgress(item);
  const video = useRef<VideoHandle>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const [clock] = useState(createPlaybackClock);
  const attempt = useLibraryRetry(clock, item.info.resume);
  const prefs = usePlaybackPreferences();
  const [rate, setRate] = useState(prefs.rate);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(true);
  const [failed, setFailed] = useState(false);
  const [visible, setVisible] = useState(true);
  const [activity, setActivity] = useState(0);
  const [tracks, setTracks] = useState(false);
  const show = tracks || visible || waiting || !playing || failed;
  const title = item.title || tr("library.untitled");

  function wake() {
    setVisible(true);
    setActivity(value => value + 1);
  }

  useEffect(() => {
    if (!visible || waiting || !playing || failed) return;
    const timer = window.setTimeout(() => setVisible(false), 4000);
    return () => window.clearTimeout(timer);
  }, [activity, visible, waiting, playing, failed]);

  useLayoutEffect(() => {
    if (show) focusElement(primary.current);
  }, [show, failed]);

  function toggle() {
    wake();
    video.current?.toggle();
  }

  useRemoteScope({
    id: ID, priority: 110,
    onKey(key) {
      if (tracks) return false;
      if (key === "back") { onBack(); return true; }
      if (failed) return false;
      wake();
      if (key === "playPause") { toggle(); return true; }
      if (key === "play") { video.current?.play(); return true; }
      if (key === "pause") { video.current?.pause(); return true; }
      if ((key === "left" || key === "right") && (!show || document.activeElement?.getAttribute("data-tv-focus") === "library-progress")) {
        if (duration > 0) {
          const target = Math.max(0, Math.min(duration - .15, clock.getSnapshot() + (key === "left" ? -10 : 10)));
          video.current?.seek(target, "tv_remote");
          clock.publish(target);
          setSeekFocus();
        }
        return true;
      }
      if (!show) return true;
    },
  });

  function setSeekFocus() {
    focusElement(primary.current?.closest(".tv-player")?.querySelector<HTMLElement>('[data-tv-focus="library-progress"]'));
  }

  return (
    <TvModal id={ID} title={title} hideClose onClose={onBack}>
      <div className="tv-player" onPointerMove={wake}>
        <VideoSurface key={attempt.key} ref={video} src={librarySrc(item)} preferDirect autoPlay active rate={rate}
          className="tv-player-surface" pictureEnhancement={{ enabled: prefs.pictureEnhancement }}
          diagnosticContext={{ view: "library" }} initialStartTime={attempt.start}
          onTime={time => { clock.publish(time); report.time(time); }}
          onDuration={value => { setDuration(value); report.duration(value); }}
          onPlaying={() => { report.play(); setPlaying(true); setWaiting(false); setFailed(false); }}
          onPause={() => { report.pause(); setPlaying(false); setWaiting(false); }}
          onEnded={() => { report.finish(true); setPlaying(false); setWaiting(false); }}
          onWaiting={() => setWaiting(true)} onSeekWaitResolved={() => setWaiting(false)}
          onClick={failed ? undefined : toggle} onError={() => { setTracks(false); setFailed(true); setWaiting(false); setPlaying(false); }} />
        {waiting && !failed && <div className="tv-player-loading" role="status">{tr("common.loadingPending")}</div>}
        {failed ? (
          <div className="tv-player-message" role="alert">
            <p>{tr("library.playFailed")}</p>
            <div className="tv-player-error-actions" data-tv-region="library-error">
              <button ref={primary} data-tv-focus="library-retry-play" data-tv-initial onClick={() => {
                if (!video.current?.isActive()) return;
                attempt.retry(video.current);
                setFailed(false);
                setWaiting(true);
              }}>{tr("common.retry")}</button>
              <button data-tv-focus="library-return" onClick={onBack}>{tr("common.back")}</button>
            </div>
          </div>
        ) : (
          <div className="tv-player-controls" hidden={!show}>
            <div className="tv-player-heading"><h1>{title}</h1></div>
            {show && duration > 0 && <Progress clock={clock} duration={duration} toggle={toggle} />}
            <div className="tv-player-control-row" data-tv-region="library-controls">
              <button ref={primary} data-tv-focus="library-toggle" data-tv-initial onClick={toggle}>
                {playing ? <IPauseF size={20} /> : <IPlayF size={20} />}
                {playing ? tr("common.pause") : tr("common.play")}
              </button>
              <button data-tv-focus="library-tracks" onClick={() => setTracks(true)}>{tr("player.tracks")}</button>
              <button data-tv-focus="library-rate" onClick={() => setRate(nextQuickRate(rate))}>{rate}×</button>
              <button data-tv-focus="library-return" onClick={onBack}><IBack size={20} />{tr("common.back")}</button>
            </div>
          </div>
        )}
      </div>
      {tracks && <TrackModal video={video} chapters={item.info.chapters}
        onSeek={time => { video.current?.seek(time); setTracks(false); wake(); }}
        onClose={() => { setTracks(false); wake(); }} />}
    </TvModal>
  );
}
