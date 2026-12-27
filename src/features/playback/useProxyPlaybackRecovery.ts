import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { LOCAL } from "../../shared/api/api";

type Activity = {
  isActive: () => boolean;
  isPlayWanted: () => boolean;
  play: (source: string, automatic?: boolean) => void;
  pause: (source?: string) => void;
  setPlayWanted: (on: boolean) => void;
};
type Resume = { key: string; time: number; playing: boolean; rate: number };

/** Reload the same media through a changed Rust proxy or refreshed signed URL without replacing the page. */
export function useProxyPlaybackRecovery(
  videoRef: RefObject<HTMLVideoElement | null>, src: string, activity: Activity,
  trace: (event: string, data?: Record<string, unknown>) => void,
  recoveryKey?: string,
) {
  const [revision, setRevision] = useState(0);
  const pending = useRef<Resume | null>(null);
  const key = recoveryKey || src;
  const latest = useRef({ key, src, activity, trace });
  latest.current = { key, src, activity, trace };

  const stash = useCallback((source = "suspend", playWanted?: boolean) => {
    const video = videoRef.current;
    const { key, src, activity, trace } = latest.current;
    if (!key || !video) return;
    const previous = pending.current?.key === key ? pending.current : null;
    if (!src && !previous) return;
    const playing = playWanted ?? previous?.playing
      ?? (activity.isActive() && video.readyState >= 2 && !video.error ? !video.paused : activity.isPlayWanted());
    pending.current = {
      key,
      time: previous?.time ?? (Number.isFinite(video.currentTime) ? video.currentTime : 0),
      playing,
      rate: previous?.rate ?? video.playbackRate,
    };
    activity.setPlayWanted(playing);
    trace("media.suspended", { source, time: pending.current.time, play_wanted: playing });
  }, [videoRef]);

  const retry = useCallback((source = "manual", playWanted?: boolean) => {
    const video = videoRef.current;
    const { key, src, activity, trace } = latest.current;
    if (!src || !key || !video) return;
    // Repeated retries must not replace the saved position with a reset clock.
    const previous = pending.current?.key === key ? pending.current : null;
    const playing = playWanted ?? previous?.playing
      ?? (activity.isActive() && video.readyState >= 2 && !video.error ? !video.paused : activity.isPlayWanted());
    pending.current = {
      key,
      time: previous?.time ?? (Number.isFinite(video.currentTime) ? video.currentTime : 0),
      playing,
      rate: previous?.rate ?? video.playbackRate,
    };
    activity.setPlayWanted(playing);
    trace("proxy.retry", { source, time: pending.current.time, play_wanted: playing });
    setRevision(value => value + 1);
  }, [videoRef]);

  useEffect(() => {
    const onProxyChanged = () => {
      // 媒体库使用独立的无代理连接，普通源代理变更不应重载直放流。
      if (latest.current.src.startsWith(`${LOCAL}/seg?library=`)) return;
      retry("proxy_changed");
    };
    window.addEventListener("hg:proxy-changed", onProxyChanged);
    return () => window.removeEventListener("hg:proxy-changed", onProxyChanged);
  }, [retry]);

  const resume = useCallback(() => {
    if (pending.current?.key !== latest.current.key) pending.current = null;
    return pending.current;
  }, []);

  const restore = useCallback(() => {
    const snapshot = resume();
    const video = videoRef.current;
    if (!snapshot || !video || video.readyState < 1) return;
    const duration = video.duration;
    const time = Number.isFinite(duration) && duration > 0
      ? Math.min(snapshot.time, Math.max(0, duration - 0.15)) : snapshot.time;
    try { video.currentTime = time; } catch { return; }
    pending.current = null;
    if (Number.isFinite(snapshot.rate) && snapshot.rate > 0 && Math.abs(video.playbackRate - snapshot.rate) > 0.001) {
      video.playbackRate = snapshot.rate;
    }
    const { activity, trace } = latest.current;
    // Respect a pause/play made while the replacement source was loading.
    trace("proxy.restored", { time, play_wanted: activity.isPlayWanted() });
    if (!activity.isPlayWanted()) activity.pause("proxy_restore");
    else if (activity.isActive()) activity.play("proxy_restore", true);
  }, [resume, videoRef]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.addEventListener("loadedmetadata", restore);
    video.addEventListener("loadeddata", restore);
    return () => {
      video.removeEventListener("loadedmetadata", restore);
      video.removeEventListener("loadeddata", restore);
    };
  }, [restore, videoRef]);

  return { revision, resume, retry, stash };
}
