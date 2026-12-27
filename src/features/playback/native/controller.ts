import { tracePlayback } from "../../../shared/diagnostics/playbackDiagnostics";
import type { VideoHandle, VideoSurfaceProps } from "../VideoSurface";
import { consumeSleepTimerEpisodeEnd, SLEEP_TIMER_FIRED_EVENT } from "../../../shared/model/sleepTimer";
import { clearDesktopVideoDimensions, reportDesktopVideoDimensions } from "../../../shared/model/portraitDock";
import { isAndroid } from "../../../shared/api/api";
import { isNativePipActive, subscribeNativePip } from "../nativePip";
import { registerVideoPlayWanted } from "../mediaSession";
import { connect, exposeTexture, renderFrames, type Clock } from "./transport";

export type NativeProps = VideoSurfaceProps & {
  route: string; startAt: number; wanted: boolean;
  remember: (time: number, wanted: boolean) => void;
  fallback: (time: number, wanted: boolean) => void;
};

// A detached playback clock for the existing controls. No URL, MediaStream,
// network or audio is attached to this element. Only this instance is adapted.
export function startNative(
  read: () => NativeProps, host: HTMLDivElement, video: HTMLVideoElement, canvas: HTMLCanvasElement | null,
) {
  const initial = read();
  const owner = Symbol("native-surface");
  const clock: Clock = { time: initial.startAt, duration: 0, paused: true, ended: false,
    ready: false, error: false, width: 0, height: 0 };
  let rate = initial.rate ?? 1, muted = !!initial.muted, volume = initial.volume ?? 1;
  let wanted = initial.wanted, sentPlay = false, stopped = false, failed = false;
  let poll = 0, seekTarget = initial.startAt > 0 ? initial.startAt : null;
  let seeking = false, reportedSize = "", reachedEnd = false, introDone = false;
  let waitingSince = 0, buffering = true;
  const event = (type: string) => video.dispatchEvent(new Event(type));
  const abort = () => {
    if (stopped || failed) return;
    failed = true;
    if (initial.route.startsWith("/seg?library=")) tracePlayback("library.native_fallback", { ready: clock.ready });
    void player.close().then(() => {
      if (!stopped) initial.fallback(clock.time, wanted);
    });
  };
  const player = connect(initial.route, abort);
  const visible = () => !document.hidden || isNativePipActive() || !!read().backgroundPlay;
  const applyPlay = () => {
    if (stopped || failed) return;
    // Both backends prepare paused. Queue the resume seek before the first
    // play command so a decoder swap never plays audio from the beginning.
    const shouldPlay = clock.ready && wanted && visible();
    if (sentPlay === shouldPlay) return;
    sentPlay = shouldPlay;
    waitingSince = 0;
    if (shouldPlay) buffering = true;
    void player.send(shouldPlay ? "play" : "pause");
    if (!shouldPlay && !clock.paused) {
      clock.paused = true;
      event("pause");
      read().onPause?.();
    }
  };
  const play = () => {
    if (clock.ended) { clock.ended = false; reachedEnd = false; sentPlay = false; }
    wanted = true;
    applyPlay();
  };
  const pause = () => { wanted = false; applyPlay(); };
  const seek = (seconds: number) => {
    if (stopped || !Number.isFinite(seconds)) return;
    clock.time = Math.max(0, clock.duration > 0 ? Math.min(seconds, clock.duration) : seconds);
    seekTarget = clock.time;
    reachedEnd = false;
    clock.ended = false;
    seeking = true;
    event("seeking");
  };
  const setVolume = (value: number) => {
    if (!Number.isFinite(value)) return;
    volume = Math.max(0, Math.min(value, 1));
    void player.send("volume", muted ? 0 : volume);
    event("volumechange");
  };
  const setRate = (value: number) => {
    if (!Number.isFinite(value)) return;
    rate = Math.max(.1, Math.min(value, 8));
    void player.send("rate", rate);
    event("ratechange");
  };
  const mute = (value: boolean) => { muted = value; setVolume(volume); };
  const properties: PropertyDescriptorMap = {
    currentTime: { get: () => clock.time, set: seek },
    duration: { get: () => clock.duration },
    videoWidth: { get: () => clock.width }, videoHeight: { get: () => clock.height },
    readyState: { get: () => clock.ready ? 4 : 0 }, seeking: { get: () => seeking },
    paused: { get: () => clock.paused }, ended: { get: () => clock.ended },
    volume: { get: () => volume, set: setVolume }, muted: { get: () => muted, set: mute },
    playbackRate: { get: () => rate, set: setRate },
    play: { value: async () => play() }, pause: { value: pause },
  };
  for (const descriptor of Object.values(properties)) descriptor.configurable = true;
  Object.defineProperties(video, properties);
  const handle: VideoHandle = {
    el: () => video, play, pause, seek, volume: setVolume, rate: setRate, mute,
    tracks: () => player.trackCommand<import("./tracks").TrackList>("tracks"),
    selectTrack: (kind, id) => player.trackCommand<void>(kind, id),
    retry: abort, toggle: () => wanted ? pause() : play(),
    isActive: () => !stopped && !failed && visible(), isPlayWanted: () => wanted,
    stash: (_, desire) => { if (desire !== undefined) { wanted = desire; applyPlay(); } },
    trace: () => {},
  };
  const unbind = registerVideoPlayWanted(video, () => wanted);
  const stopRendering = isAndroid ? exposeTexture(player, host)
    : canvas ? renderFrames(player, canvas, clock, abort) : () => {};
  const unpip = subscribeNativePip(applyPlay);
  const began = performance.now();
  const end = () => {
    if (reachedEnd) return;
    reachedEnd = true;
    if (read().loop) { seek(0); sentPlay = false; play(); return; }
    clock.ended = true;
    clock.paused = true;
    sentPlay = false;
    wanted = false;
    event("ended");
    if (consumeSleepTimerEpisodeEnd()) read().onPause?.();
    else read().onEnded?.();
  };
  const sync = (next: Clock) => {
    const p = read();
    if (next.ended && !next.error && seekTarget === null && !seeking) {
      if (!next.ready) abort();
      else end();
      return;
    }
    if (next.error || (!next.ready && performance.now() - began > 18000 && visible())) { abort(); return; }
    if (!next.ready) return;
    const first = !clock.ready;
    clock.ready = true;
    if (first && initial.route.startsWith("/seg?library=")) tracePlayback("library.native_ready");
    if (first) { p.onClearError?.(); event("loadeddata"); }
    if (next.width && next.height && reportedSize !== `${next.width}x${next.height}`) {
      clock.width = next.width; clock.height = next.height;
      reportedSize = `${next.width}x${next.height}`;
      p.onSize?.(next.width, next.height, p.measurementKey ?? p.src);
      if (p.reportPortraitDock) reportDesktopVideoDimensions(next.width, next.height, owner);
    }
    if (next.duration > 0 && clock.duration !== next.duration) {
      clock.duration = next.duration;
      event("durationchange"); p.onDuration?.(clock.duration);
    }
    const intro = p.skipIntroSecs ?? 0, outro = p.skipTiming === "both" ? p.skipOutroSecs ?? 0 : 0;
    const canSkip = !!p.skipTiming && clock.duration > intro + outro + 15;
    if (!introDone && clock.duration) {
      if (canSkip && intro && seekTarget === null && clock.time < .5) seek(intro);
      introDone = true;
    }
    if (seekTarget !== null) {
      const target = seekTarget;
      seekTarget = null;
      void player.send("seek", target);
      if (first) applyPlay();
      waitingSince = 0;
      return;
    }
    if (first) applyPlay();
    if (seeking) { seeking = false; event("seeked"); p.onSeeked?.(); p.onSeekWaitResolved?.(); }
    if (next.ended) { end(); return; }
    const advanced = next.time !== clock.time;
    clock.time = next.time;
    if (advanced || first) { p.onTime?.(clock.time); event("timeupdate"); }
    if (!next.paused && sentPlay) {
      if (clock.paused) { clock.paused = false; p.onPlay?.(); event("play"); }
      if (buffering && (advanced || first)) { buffering = false; p.onPlaying?.(); event("playing"); }
      if (advanced) waitingSince = 0;
      else if (!waitingSince) waitingSince = performance.now();
      else if (!buffering && performance.now() - waitingSince > 1200) {
        buffering = true; p.onWaiting?.(); event("waiting");
      }
      if (canSkip && outro && clock.time >= clock.duration - outro) {
        void player.send("pause");
        end();
      }
    }
  };
  const tick = async () => {
    if (failed || stopped) return;
    const next = await player.send("status");
    if (!next || failed || stopped) return;
    sync(next);
    if (!failed && !stopped) {
      const interval = document.hidden ? 450 : !clock.ready ? 120 : sentPlay || seeking ? 200 : 450;
      poll = window.setTimeout(tick, interval);
    }
  };
  window.addEventListener(SLEEP_TIMER_FIRED_EVENT, pause);
  document.addEventListener("visibilitychange", applyPlay);
  initial.onWaiting?.();
  setVolume(volume); setRate(rate); applyPlay();
  void tick();
  return {
    handle, applyPlay,
    adjustFit() {
      const fit = read().fit;
      if (isAndroid) void player.send("fit", fit === "fill" ? 2 : fit === "cover" ? 1 : 0);
    },
    cleanup() {
      initial.remember(clock.time, wanted);
      stopped = true;
      window.clearTimeout(poll);
      window.removeEventListener(SLEEP_TIMER_FIRED_EVENT, pause);
      document.removeEventListener("visibilitychange", applyPlay);
      stopRendering(); unbind(); unpip();
      clearDesktopVideoDimensions(owner);
      void player.close();
      for (const name of Object.keys(properties)) Reflect.deleteProperty(video, name);
    },
  };
}
